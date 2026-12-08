/**
 * Procurement lifecycles (plan §4) and the event-recording aggregate that procurement commands hand
 * to the command bus. Each lifecycle is a table of allowed source states per action plus a target,
 * so a refused action always answers INVALID_STATE_TRANSITION with the allowed source states.
 */
import type {
  DeliveryStatus,
  GoodsReceiptStatus,
  PurchaseOrderStatus,
  RequisitionStatus,
  RfqStatus,
  SupplierAction,
  SupplierStatus,
} from '@mom/contracts';
import {
  AggregateRoot,
  InvalidStateTransition,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

/** Refuse `action` unless `from` is one of `allowed`. */
export function guard<S extends string>(
  entity: string,
  action: string,
  from: S,
  allowed: readonly S[],
): void {
  if (!allowed.includes(from)) {
    throw new InvalidStateTransition(
      `Cannot ${action.replace(/[_-]/g, ' ')} a ${entity.replace(/_/g, ' ')} in state ${from.replace(/_/g, ' ')}`,
      { details: { entity, action, from, allowed_from: [...allowed].sort() } },
    );
  }
}

const actionsOf = <A extends string, S extends string>(
  table: Record<A, readonly S[]>,
  status: S,
): A[] => (Object.keys(table) as A[]).filter((a) => table[a].includes(status));

// -- suppliers -----------------------------------------------------------------------------------
export const SUPPLIER_FROM: Record<SupplierAction, readonly SupplierStatus[]> = {
  'start-evaluation': ['prospect'],
  submit: ['under_evaluation'],
  activate: ['approved'],
  hold: ['approved', 'active'],
  'release-hold': ['on_hold'],
  suspend: ['approved', 'active', 'on_hold'],
  requalify: ['suspended'],
  deactivate: ['prospect', 'under_evaluation', 'approved', 'active', 'on_hold', 'suspended'],
  reactivate: ['inactive'],
};
export const SUPPLIER_TARGET: Record<
  Exclude<SupplierAction, 'submit' | 'release-hold'>,
  SupplierStatus
> = {
  'start-evaluation': 'under_evaluation',
  activate: 'active',
  hold: 'on_hold',
  suspend: 'suspended',
  requalify: 'under_evaluation',
  deactivate: 'inactive',
  reactivate: 'prospect',
};
export const supplierActions = (s: SupplierStatus) => actionsOf(SUPPLIER_FROM, s);
/** Actions that need a reason. */
export const SUPPLIER_REASON: readonly SupplierAction[] = ['hold', 'suspend', 'deactivate'];
export const RFQ_BLOCKED_SUPPLIER: readonly SupplierStatus[] = ['suspended', 'inactive'];

// -- requisitions --------------------------------------------------------------------------------
export type RequisitionAction = 'edit' | 'submit' | 'withdraw' | 'cancel' | 'close';
export const REQUISITION_FROM: Record<RequisitionAction, readonly RequisitionStatus[]> = {
  edit: ['draft', 'returned'],
  submit: ['draft', 'returned'],
  withdraw: ['pending_approval'],
  cancel: ['draft', 'returned', 'pending_approval', 'approved'],
  close: ['approved', 'partially_ordered', 'fully_ordered'],
};
export const requisitionActions = (s: RequisitionStatus) => actionsOf(REQUISITION_FROM, s);
/** Requisitions whose lines may be ordered or sourced. */
export const ORDERABLE_REQUISITION: readonly RequisitionStatus[] = [
  'approved',
  'partially_ordered',
];

// -- RFQs ----------------------------------------------------------------------------------------
export type RfqAction = 'edit' | 'invite' | 'send' | 'quote' | 'close' | 'award' | 'cancel';
export const RFQ_FROM: Record<RfqAction, readonly RfqStatus[]> = {
  edit: ['draft'],
  invite: ['draft', 'sent'],
  send: ['draft'],
  quote: ['sent', 'closed'],
  close: ['sent'],
  award: ['sent', 'closed', 'awarded'],
  cancel: ['draft', 'sent', 'closed'],
};
export const rfqActions = (s: RfqStatus) => actionsOf(RFQ_FROM, s);

// -- purchase orders -----------------------------------------------------------------------------
export type PoAction =
  | 'edit'
  | 'submit'
  | 'issue'
  | 'acknowledge'
  | 'confirm'
  | 'amend'
  | 'cancel'
  | 'request-cancellation'
  | 'hold'
  | 'release-hold'
  | 'close'
  | 'receive'
  | 'deliver';

const AFTER_ISSUE: readonly PurchaseOrderStatus[] = [
  'issued',
  'acknowledged',
  'partially_confirmed',
  'confirmed',
];
export const RECEIVABLE_PO: readonly PurchaseOrderStatus[] = [...AFTER_ISSUE, 'partially_received'];

export const PO_FROM: Record<PoAction, readonly PurchaseOrderStatus[]> = {
  edit: ['draft'],
  submit: ['draft'],
  issue: ['approved', ...RECEIVABLE_PO],
  acknowledge: ['issued'],
  confirm: ['issued', 'acknowledged', 'partially_confirmed', 'confirmed', 'partially_received'],
  amend: RECEIVABLE_PO,
  cancel: ['draft', 'pending_approval', 'approved'],
  'request-cancellation': RECEIVABLE_PO,
  hold: ['approved', ...RECEIVABLE_PO],
  'release-hold': ['on_hold'],
  close: ['received', 'partially_received'],
  receive: RECEIVABLE_PO,
  deliver: RECEIVABLE_PO,
};
export const poActions = (s: PurchaseOrderStatus, reissueRequired: boolean): PoAction[] =>
  actionsOf(PO_FROM, s).filter((a) => a !== 'issue' || s === 'approved' || reissueRequired);
export const OPEN_PO: readonly PurchaseOrderStatus[] = [
  'draft',
  'pending_approval',
  'approved',
  ...RECEIVABLE_PO,
  'on_hold',
];

// -- deliveries ----------------------------------------------------------------------------------
/** Milestones move a delivery forward only. */
export const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  expected: 0,
  shipped: 1,
  in_transit: 2,
  arrived: 3,
  partially_received: 4,
  received: 5,
  cancelled: 9,
};
export const MILESTONE_STATUS: Partial<Record<string, DeliveryStatus>> = {
  shipped: 'shipped',
  in_transit: 'in_transit',
  customs: 'in_transit',
  out_for_delivery: 'in_transit',
  arrived: 'arrived',
};
export const OPEN_DELIVERY: readonly DeliveryStatus[] = [
  'expected',
  'shipped',
  'in_transit',
  'arrived',
  'partially_received',
];

// -- goods receipts ------------------------------------------------------------------------------
export type ReceiptAction =
  'edit' | 'validate' | 'reopen' | 'post' | 'resend' | 'cancel' | 'reverse';
export const RECEIPT_FROM: Record<ReceiptAction, readonly GoodsReceiptStatus[]> = {
  edit: ['draft'],
  validate: ['draft'],
  reopen: ['validated'],
  post: ['validated'],
  resend: ['posting', 'posting_failed', 'reversal_pending'],
  cancel: ['draft', 'validated', 'posting_failed'],
  reverse: ['posted'],
};
export const receiptActions = (s: GoodsReceiptStatus) => actionsOf(RECEIPT_FROM, s);
/** Receipts whose quantities are reserved against the PO line until posted or cancelled. */
export const PENDING_RECEIPT: readonly GoodsReceiptStatus[] = [
  'validated',
  'posting',
  'posting_failed',
];

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string, publishesState: boolean): AggregateMeta {
  const key = `${aggregateType}|${entity}|${publishesState}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.procurement.${entity}`, publishesState };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a procurement row: `entity` is the event entity (requisition, supplier,
 * rfq, quotation, purchase_order, delivery, goods_receipt, approval). Rows are persisted with SQL
 * by the application layer; this records events and transitions for the command bus (or an
 * OutboxSink in consumers and jobs).
 */
export class ProcurementRecord extends AggregateRoot {
  readonly meta: AggregateMeta;
  private stateData: JsonObject | null = null;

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
    options: { created?: boolean; state?: JsonObject } = {},
  ): ProcurementRecord {
    const r = new ProcurementRecord(
      aggregateType,
      entity,
      row.id,
      row.tenant_id,
      row.version ?? 1,
      options.state !== undefined,
    );
    if (options.state !== undefined) r.stateData = options.state;
    if (options.created) r.markNew();
    return r;
  }

  /** Compacted state snapshot (suppliers): published after the record's events. */
  override stateSnapshot(): JsonObject {
    if (!this.stateData) return super.stateSnapshot();
    return this.stateData;
  }

  /** `type` is a full event type of this record's entity or its short name. */
  event(type: string, at: Date, data: unknown, siteId: string | null = null): this {
    let name = type;
    if (type.startsWith('mom.')) {
      const prefix = `${this.meta.eventPrefix}.`;
      const m = /^(.*)\.v(\d+)$/.exec(type);
      if (!type.startsWith(prefix) || !m) {
        throw new Error(`Event ${type} does not belong to ${this.meta.eventPrefix}`);
      }
      name = m[1]!.slice(prefix.length);
    }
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
}
