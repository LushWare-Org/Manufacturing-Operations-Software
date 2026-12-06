/**
 * Movement type rules (plan §5.2), lifecycles (§5.7, §5.10) and the event-recording aggregate
 * that inventory commands hand to the command bus.
 */
import {
  MOVEMENT_DIRECTION,
  type MovementAction,
  type MovementStatus,
  type MovementType,
  type ReservationAction,
  type ReservationStatus,
  type SerialStatus,
  type StockStatus,
  type AdjustmentAction,
  type AdjustmentStatus,
  type InventoryReferenceType,
} from '@mom/contracts';
import {
  AggregateRoot,
  StateMachine,
  ValidationFailed,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

// -- movement types ------------------------------------------------------------------------------
export const direction = (type: MovementType) => MOVEMENT_DIRECTION[type];
export const isInbound = (type: MovementType) => direction(type) === 'in';
export const isOutbound = (type: MovementType) => direction(type) === 'out';

/** Outbound types that may take stock in any status (others need `available`). */
export const ANY_STATUS_OUTBOUND = new Set<MovementType>(['scrap', 'write_off', 'supplier_return']);

/** Where a serial goes when it leaves stock with this movement type. */
export const SERIAL_EXIT_STATUS: Partial<Record<MovementType, SerialStatus>> = {
  production_issue: 'issued',
  material_issue: 'issued',
  sales_dispatch: 'dispatched',
  supplier_return: 'returned_to_supplier',
  scrap: 'scrapped',
  write_off: 'written_off',
  adjustment: 'written_off',
};

/** Reference rules per type: required reference type(s), if any. */
export function checkReference(
  type: MovementType,
  referenceType: InventoryReferenceType | null | undefined,
  productionOrderId: string | null | undefined,
): void {
  const fail = (message: string) =>
    new ValidationFailed(message, {
      code: 'REFERENCE_REQUIRED',
      violations: [{ field: 'production_order_id', message, code: 'REFERENCE_REQUIRED' }],
    });
  if ((type === 'production_receipt' || type === 'production_issue') && !productionOrderId) {
    throw fail(`A ${type.replace('_', ' ')} must reference a production order`);
  }
  if (productionOrderId && referenceType && referenceType !== 'production_order') {
    throw fail('production_order_id requires reference_type production_order');
  }
}

export interface ReceiptStatusInput {
  type: MovementType;
  inspectionOnReceipt: boolean;
  warehouseType: string;
  lotStatus: StockStatus | null;
}

/** Status of inbound stock when the caller does not choose one (plan §5.2). */
export function defaultReceiptStatus(input: ReceiptStatusInput): StockStatus {
  if (input.lotStatus) return input.lotStatus;
  if (input.warehouseType === 'quarantine') return 'quarantine';
  if (
    input.inspectionOnReceipt &&
    (input.type === 'purchase_receipt' || input.type === 'customer_return')
  ) {
    return 'inspection';
  }
  return 'available';
}

export function movementActions(
  status: MovementStatus,
  isReversal: boolean,
  reversed: boolean,
): MovementAction[] {
  if (status === 'draft') return ['cancel', 'post'];
  if (status === 'posted' && !isReversal && !reversed) return ['reverse'];
  return [];
}

// -- lifecycles ----------------------------------------------------------------------------------
export const RESERVATION_LIFECYCLE = new StateMachine<ReservationStatus, string>('reservation', [
  { action: 'submit', from: ['draft'], to: 'reserved' },
  { action: 'request_approval', from: ['draft'], to: 'pending_approval' },
  { action: 'approve', from: ['pending_approval'], to: 'reserved' },
  { action: 'reject', from: ['pending_approval'], to: 'cancelled' },
  { action: 'issue', from: ['reserved', 'partially_issued'], to: 'partially_issued' },
  { action: 'complete', from: ['reserved', 'partially_issued'], to: 'fully_issued' },
  { action: 'release', from: ['reserved', 'partially_issued'], to: 'released' },
  { action: 'cancel', from: ['draft', 'pending_approval', 'reserved'], to: 'cancelled' },
  { action: 'expire', from: ['reserved', 'partially_issued'], to: 'expired' },
]);

export function reservationActions(
  status: ReservationStatus,
  state: { issued: boolean; unallocated: boolean; open: boolean },
): ReservationAction[] {
  const actions: ReservationAction[] = [];
  if (status === 'draft') actions.push('submit', 'cancel');
  if (status === 'pending_approval') actions.push('approve', 'reject', 'cancel');
  if (status === 'reserved' || status === 'partially_issued') {
    if (state.unallocated) actions.push('allocate');
    if (state.open) actions.push('issue');
    actions.push('release');
    if (!state.issued) actions.push('cancel');
  }
  return [...new Set(actions)].sort();
}

export const ADJUSTMENT_LIFECYCLE = new StateMachine<AdjustmentStatus, string>('stock adjustment', [
  { action: 'submit', from: ['draft'], to: 'approved' },
  { action: 'request_approval', from: ['draft'], to: 'pending_approval' },
  { action: 'approve', from: ['pending_approval'], to: 'approved' },
  { action: 'reject', from: ['pending_approval'], to: 'rejected' },
  { action: 'post', from: ['approved'], to: 'posted' },
  { action: 'cancel', from: ['draft', 'pending_approval', 'approved'], to: 'cancelled' },
]);

export function adjustmentActions(status: AdjustmentStatus): AdjustmentAction[] {
  switch (status) {
    case 'draft':
      return ['cancel', 'submit'];
    case 'pending_approval':
      return ['approve', 'cancel', 'reject'];
    case 'approved':
      return ['cancel', 'post'];
    default:
      return [];
  }
}

export const CATALOG_LIFECYCLE = new StateMachine<'active' | 'inactive', 'activate' | 'deactivate'>(
  'catalog entry',
  [
    { action: 'activate', from: ['inactive'], to: 'active' },
    { action: 'deactivate', from: ['active'], to: 'inactive' },
  ],
);

export const LOCATION_LIFECYCLE = new StateMachine<
  'active' | 'inactive' | 'blocked',
  'activate' | 'deactivate' | 'block'
>('location', [
  { action: 'activate', from: ['inactive', 'blocked'], to: 'active' },
  { action: 'deactivate', from: ['active', 'blocked'], to: 'inactive' },
  { action: 'block', from: ['active'], to: 'blocked' },
]);

/** Location types from top to bottom; a child ranks strictly below its parent. */
export const LOCATION_RANK = { zone: 1, aisle: 2, rack: 3, shelf: 4, bin: 5 } as const;

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string, publishesState: boolean): AggregateMeta {
  const key = `${aggregateType}|${entity}|${publishesState}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.inventory.${entity}`, publishesState };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for an inventory row: `entity` is the event entity (stock, reservation,
 * lot, …). Rows are persisted with SQL by the application layer; this records events,
 * transitions and (for warehouses) the state snapshot for the command bus.
 */
export class InventoryRecord extends AggregateRoot {
  readonly meta: AggregateMeta;
  private snapshot: JsonObject | null = null;

  private constructor(
    aggregateType: string,
    entity: string,
    id: string,
    tenantId: string,
    version: number,
    publishesState: boolean,
  ) {
    super(id, tenantId, version);
    this.meta = meta(aggregateType, entity, publishesState);
  }

  static of(
    aggregateType: string,
    entity: string,
    row: { id: string; tenant_id: string; version?: number },
    options: { publishesState?: boolean; created?: boolean } = {},
  ): InventoryRecord {
    const r = new InventoryRecord(
      aggregateType,
      entity,
      row.id,
      row.tenant_id,
      row.version ?? 1,
      options.publishesState ?? false,
    );
    if (options.created) r.markNew();
    return r;
  }

  event(name: string, at: Date, data: unknown, siteId: string | null = null): this {
    this.recordEvent(name, at, data, { siteId });
    return this;
  }

  transition(
    action: string,
    from: string | null,
    to: string,
    at: Date,
    reason: string | null = null,
  ): this {
    this.recordTransition(action, from, to, at, reason);
    return this;
  }

  withSnapshot(snapshot: JsonObject): this {
    this.snapshot = snapshot;
    return this;
  }

  override stateSnapshot(): JsonObject {
    if (!this.snapshot) throw new Error(`${this.meta.aggregateType} has no snapshot`);
    return this.snapshot;
  }
}
