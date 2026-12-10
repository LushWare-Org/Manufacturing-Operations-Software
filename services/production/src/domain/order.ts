/**
 * Production order (docs/DEV_SECTIONS/B §4.4).
 *
 *   draft → confirmed (snapshot) → planned (work orders) → released → in_progress
 *         → completed → closed;  hold/resume between released/in_progress and on_hold;
 *   reopen (confirmed → draft), reject (draft/confirmed), unrelease (released → planned),
 *   cancel (before execution, no records).
 *
 * Quantities are derived from production records (see execution.ts); the order only
 * stores the totals, maintained in the same transaction as each record.
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import Decimal from 'decimal.js';
import type { OrderAction, OrderStatus, ProductionOrderStateData } from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

export const ORDER_LIFECYCLE = new StateMachine<OrderStatus, OrderAction>('ProductionOrder', [
  { action: 'confirm', from: ['draft'], to: 'confirmed' },
  { action: 'reopen', from: ['confirmed'], to: 'draft' },
  { action: 'reject', from: ['draft', 'confirmed'], to: 'rejected' },
  { action: 'plan', from: ['confirmed'], to: 'planned' },
  { action: 'release', from: ['planned'], to: 'released' },
  { action: 'unrelease', from: ['released'], to: 'planned' },
  { action: 'start', from: ['released'], to: 'in_progress' },
  { action: 'hold', from: ['released', 'in_progress'], to: 'on_hold' },
  // Target is the status held from; the machine only checks the source.
  { action: 'resume', from: ['on_hold'], to: 'released' },
  { action: 'complete', from: ['in_progress'], to: 'completed' },
  { action: 'close', from: ['completed'], to: 'closed' },
  { action: 'cancel', from: ['draft', 'confirmed', 'planned', 'released'], to: 'cancelled' },
]);

export const ORDER_EVENT: Record<OrderAction, string> = {
  confirm: 'confirmed',
  reopen: 'reopened',
  reject: 'rejected',
  plan: 'planned',
  release: 'released',
  unrelease: 'unreleased',
  start: 'started',
  hold: 'held',
  resume: 'resumed',
  complete: 'completed',
  close: 'closed',
  cancel: 'cancelled',
};

/** Orders whose units are on the shop floor. */
export const EXECUTING: OrderStatus[] = ['released', 'in_progress'];
export const ACTIVE: OrderStatus[] = ['released', 'in_progress', 'on_hold'];
export const FINISHED: OrderStatus[] = ['completed', 'closed', 'cancelled', 'rejected'];

const META: AggregateMeta = {
  aggregateType: 'ProductionOrder',
  eventPrefix: 'mom.production.production_order',
  // Inventory, quality, costing and planning keep projections of orders.
  publishesState: true,
};

export interface DefinitionChoice {
  id: string;
  number: string;
  revision: number;
}

/** Where the last published planning schedule puts the order (a projection; never saved here). */
export interface OrderSchedule {
  scheduleId: string;
  scheduleNumber: string;
  versionId: string;
  versionNo: number;
  startAt: Date | null;
  endAt: Date | null;
  publishedAt: Date;
}

export interface OrderState {
  id: string;
  tenantId: string;
  siteId: string;
  orderNumber: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  uom: string;
  bomId: string | null;
  bomNumber: string | null;
  bomRevision: number | null;
  routingId: string | null;
  routingNumber: string | null;
  routingRevision: number | null;
  plannedQuantity: Decimal;
  releasedQuantity: Decimal | null;
  finishedGoodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkPendingQuantity: Decimal;
  priority: number;
  status: OrderStatus;
  heldFromStatus: OrderStatus | null;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  snapshotAt: Date | null;
  notes: string | null;
  /** Read-only projection of the published schedule; repositories never write it back. */
  schedule?: OrderSchedule | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export type ChangeSet = Record<string, { from: unknown; to: unknown }>;

const fmt = (value: unknown) =>
  value instanceof Decimal ? value.toFixed() : value instanceof Date ? value.toISOString() : value;

function checkQuantity(errors: ErrorCollector, raw: string): Decimal {
  const value = new Decimal(raw);
  if (!value.gt(0))
    errors.add('planned_quantity', 'Planned quantity must be greater than zero', 'OUT_OF_RANGE');
  return value;
}

function checkDates(errors: ErrorCollector, start: Date | null, end: Date | null): void {
  if (start && end && end < start) {
    errors.add('planned_end_at', 'Planned end must not be before planned start', 'OUT_OF_RANGE');
  }
}

export class ProductionOrder extends AggregateRoot {
  readonly meta = META;
  readonly siteId: string;
  readonly orderNumber: string;
  readonly itemId: string;
  readonly itemCode: string;
  readonly itemName: string;
  readonly uom: string;
  bomId: string | null;
  bomNumber: string | null;
  bomRevision: number | null;
  routingId: string | null;
  routingNumber: string | null;
  routingRevision: number | null;
  plannedQuantity: Decimal;
  releasedQuantity: Decimal | null;
  finishedGoodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkPendingQuantity: Decimal;
  priority: number;
  status: OrderStatus;
  heldFromStatus: OrderStatus | null;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  snapshotAt: Date | null;
  notes: string | null;
  readonly schedule: OrderSchedule | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: OrderState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.orderNumber = s.orderNumber;
    this.itemId = s.itemId;
    this.itemCode = s.itemCode;
    this.itemName = s.itemName;
    this.uom = s.uom;
    this.bomId = s.bomId;
    this.bomNumber = s.bomNumber;
    this.bomRevision = s.bomRevision;
    this.routingId = s.routingId;
    this.routingNumber = s.routingNumber;
    this.routingRevision = s.routingRevision;
    this.plannedQuantity = s.plannedQuantity;
    this.releasedQuantity = s.releasedQuantity;
    this.finishedGoodQuantity = s.finishedGoodQuantity;
    this.scrapQuantity = s.scrapQuantity;
    this.reworkPendingQuantity = s.reworkPendingQuantity;
    this.priority = s.priority;
    this.status = s.status;
    this.heldFromStatus = s.heldFromStatus;
    this.plannedStartAt = s.plannedStartAt;
    this.plannedEndAt = s.plannedEndAt;
    this.actualStartAt = s.actualStartAt;
    this.actualEndAt = s.actualEndAt;
    this.snapshotAt = s.snapshotAt;
    this.notes = s.notes;
    this.schedule = s.schedule ?? null;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(state: OrderState): ProductionOrder {
    return new ProductionOrder(state);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    orderNumber: string;
    item: { id: string; code: string; name: string; uom: string };
    bom: DefinitionChoice | null;
    routing: DefinitionChoice | null;
    plannedQuantity: string;
    plannedStartAt: Date | null;
    plannedEndAt: Date | null;
    priority: number;
    notes: string | null;
    now: Date;
    actorId: string | null;
  }): ProductionOrder {
    const errors = new ErrorCollector();
    const plannedQuantity = checkQuantity(errors, input.plannedQuantity);
    checkDates(errors, input.plannedStartAt, input.plannedEndAt);
    errors.throwIfAny('Invalid production order');
    const zero = new Decimal(0);
    const order = new ProductionOrder({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      orderNumber: input.orderNumber,
      itemId: input.item.id,
      itemCode: input.item.code,
      itemName: input.item.name,
      uom: input.item.uom,
      bomId: input.bom?.id ?? null,
      bomNumber: input.bom?.number ?? null,
      bomRevision: input.bom?.revision ?? null,
      routingId: input.routing?.id ?? null,
      routingNumber: input.routing?.number ?? null,
      routingRevision: input.routing?.revision ?? null,
      plannedQuantity,
      releasedQuantity: null,
      finishedGoodQuantity: zero,
      scrapQuantity: zero,
      reworkPendingQuantity: zero,
      priority: input.priority,
      status: 'draft',
      heldFromStatus: null,
      plannedStartAt: input.plannedStartAt,
      plannedEndAt: input.plannedEndAt,
      actualStartAt: null,
      actualEndAt: null,
      snapshotAt: null,
      notes: input.notes,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    order.markNew();
    order.recordTransition('create', null, 'draft', input.now);
    order.event('created', input.now, {
      ...order.reference(),
      item_id: order.itemId,
      planned_quantity: plannedQuantity.toFixed(),
      bom_id: order.bomId,
      routing_id: order.routingId,
    });
    return order;
  }

  private reference() {
    return { order_id: this.id, order_number: this.orderNumber, site_id: this.siteId };
  }

  private event(name: string, now: Date, data: Record<string, unknown>): void {
    this.recordEvent(name, now, data, { siteId: this.siteId });
  }

  private touchBy(now: Date, actorId: string | null): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
  }

  requireEditable(): void {
    if (this.status !== 'draft') {
      throw new InvalidStateTransition(
        `Order ${this.orderNumber} is ${this.status}; only draft orders can be edited`,
        {
          code: 'ORDER_NOT_EDITABLE',
          details: { status: this.status },
        },
      );
    }
  }

  /** Draft changes. Planned dates and priority/notes stay editable until execution ends. */
  update(
    input: {
      plannedQuantity?: string;
      bom?: DefinitionChoice | null;
      routing?: DefinitionChoice | null;
      plannedStartAt?: Date | null;
      plannedEndAt?: Date | null;
      priority?: number;
      notes?: string | null;
    },
    now: Date,
    actorId: string | null,
  ): ChangeSet {
    const definitional =
      input.plannedQuantity !== undefined || input.bom !== undefined || input.routing !== undefined;
    if (definitional) this.requireEditable();
    if (FINISHED.includes(this.status)) {
      throw new InvalidStateTransition(`Order ${this.orderNumber} is ${this.status}`, {
        code: 'ORDER_NOT_EDITABLE',
      });
    }
    const errors = new ErrorCollector();
    const next: Record<string, unknown> = {};
    if (input.plannedQuantity !== undefined)
      next.plannedQuantity = checkQuantity(errors, input.plannedQuantity);
    if (input.plannedStartAt !== undefined) next.plannedStartAt = input.plannedStartAt;
    if (input.plannedEndAt !== undefined) next.plannedEndAt = input.plannedEndAt;
    if (input.priority !== undefined) next.priority = input.priority;
    if (input.notes !== undefined) next.notes = input.notes;
    if (input.bom !== undefined) {
      next.bomId = input.bom?.id ?? null;
      next.bomNumber = input.bom?.number ?? null;
      next.bomRevision = input.bom?.revision ?? null;
    }
    if (input.routing !== undefined) {
      next.routingId = input.routing?.id ?? null;
      next.routingNumber = input.routing?.number ?? null;
      next.routingRevision = input.routing?.revision ?? null;
    }
    checkDates(
      errors,
      'plannedStartAt' in next ? (next.plannedStartAt as Date | null) : this.plannedStartAt,
      'plannedEndAt' in next ? (next.plannedEndAt as Date | null) : this.plannedEndAt,
    );
    errors.throwIfAny('Invalid production order');

    const changes: ChangeSet = {};
    const self = this as unknown as Record<string, unknown>;
    for (const [field, value] of Object.entries(next)) {
      if (JSON.stringify(fmt(self[field])) !== JSON.stringify(fmt(value))) {
        const wire = field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
        changes[wire] = { from: fmt(self[field]), to: fmt(value) };
        self[field] = value;
      }
    }
    if (Object.keys(changes).length > 0) {
      this.touchBy(now, actorId);
      this.event('updated', now, { ...this.reference(), changes });
    }
    return changes;
  }

  /** Apply a lifecycle action (guards that need other aggregates run in the application layer). */
  apply(
    action: OrderAction,
    now: Date,
    actorId: string | null,
    reason: string | null = null,
    extra: Record<string, unknown> = {},
  ): void {
    const previous = this.status;
    let target = ORDER_LIFECYCLE.target(previous, action);
    if (action === 'hold') this.heldFromStatus = previous;
    if (action === 'resume') {
      target = this.heldFromStatus ?? 'released';
      this.heldFromStatus = null;
    }
    if ((action === 'reject' || action === 'cancel' || action === 'hold') && !reason?.trim()) {
      throw new ValidationFailed(`A reason is required to ${action} an order`, {
        code: 'REASON_REQUIRED',
        violations: [{ field: 'reason', message: 'A reason is required', code: 'REQUIRED' }],
      });
    }
    this.status = target;
    if (action === 'confirm') this.snapshotAt = now;
    if (action === 'reopen') this.snapshotAt = null;
    if (action === 'release') this.releasedQuantity = this.plannedQuantity;
    if (action === 'unrelease') this.releasedQuantity = null;
    if (action === 'start' && !this.actualStartAt) this.actualStartAt = now;
    if (action === 'complete' || action === 'cancel') this.actualEndAt = now;
    this.touchBy(now, actorId);
    this.recordTransition(action, previous, target, now, reason);
    this.event(ORDER_EVENT[action], now, {
      ...this.reference(),
      item_id: this.itemId,
      action,
      from: previous,
      to: target,
      reason,
      ...extra,
    });
  }

  /** Totals derived from the operations (execution.ts); recorded only when they change. */
  setTotals(
    totals: { finishedGood: Decimal; scrap: Decimal; reworkPending: Decimal },
    now: Date,
  ): void {
    if (
      totals.finishedGood.equals(this.finishedGoodQuantity) &&
      totals.scrap.equals(this.scrapQuantity) &&
      totals.reworkPending.equals(this.reworkPendingQuantity)
    ) {
      return;
    }
    this.finishedGoodQuantity = totals.finishedGood;
    this.scrapQuantity = totals.scrap;
    this.reworkPendingQuantity = totals.reworkPending;
    this.updatedAt = now;
    this.event('progress_changed', now, {
      ...this.reference(),
      finished_good_quantity: totals.finishedGood.toFixed(),
      scrap_quantity: totals.scrap.toFixed(),
      rework_pending_quantity: totals.reworkPending.toFixed(),
    });
  }

  get allowedActions(): OrderAction[] {
    return ORDER_LIFECYCLE.allowedActions(this.status);
  }

  isDelayed(now: Date): boolean {
    return !FINISHED.includes(this.status) && this.plannedEndAt !== null && now > this.plannedEndAt;
  }

  /** Still open after the end of its window in the published planning schedule. */
  isBehindSchedule(now: Date): boolean {
    const end = this.schedule?.endAt;
    return !FINISHED.includes(this.status) && end != null && now > end;
  }

  /** Finished good ÷ planned × 100, two decimals. */
  get quantityProgressPct(): string {
    return this.finishedGoodQuantity
      .div(this.plannedQuantity)
      .times(100)
      .toDecimalPlaces(2)
      .toFixed();
  }

  override stateSnapshot(): JsonObject {
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const data: ProductionOrderStateData = {
      order_id: this.id,
      site_id: this.siteId,
      order_number: this.orderNumber,
      item_id: this.itemId,
      uom: this.uom,
      status: this.status,
      planned_quantity: this.plannedQuantity.toFixed(),
      released_quantity: this.releasedQuantity?.toFixed() ?? null,
      finished_good_quantity: this.finishedGoodQuantity.toFixed(),
      scrap_quantity: this.scrapQuantity.toFixed(),
      bom_id: this.bomId,
      routing_id: this.routingId,
      planned_start_at: iso(this.plannedStartAt),
      planned_end_at: iso(this.plannedEndAt),
      actual_start_at: iso(this.actualStartAt),
      actual_end_at: iso(this.actualEndAt),
    };
    return data as unknown as JsonObject;
  }
}
