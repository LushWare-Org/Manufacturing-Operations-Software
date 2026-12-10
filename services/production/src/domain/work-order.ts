/**
 * Work order: the dispatchable unit of execution of (part of) an operation's quantity
 * at one workstation (docs/DEV_SECTIONS/B §3.4, §4.4).
 *
 *   pending → ready (order release) → in_progress (start) ⇄ partially_completed (pause/resume)
 *   → completed;  on_hold ⇄ (ready | in_progress | partially_completed);
 *   cancelled (no records) and rejected (pending/ready, reason) are terminal.
 */
import Decimal from 'decimal.js';
import type { PlannedDatesSource, WorkOrderAction, WorkOrderStatus } from '@mom/contracts';
import {
  AggregateRoot,
  InvalidStateTransition,
  StateMachine,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import type { Quantities } from './operation';

type InternalAction = WorkOrderAction | 'release' | 'unrelease';

export const WORK_ORDER_LIFECYCLE = new StateMachine<WorkOrderStatus, InternalAction>('WorkOrder', [
  { action: 'release', from: ['pending'], to: 'ready' },
  { action: 'unrelease', from: ['ready'], to: 'pending' },
  { action: 'start', from: ['ready'], to: 'in_progress' },
  { action: 'pause', from: ['in_progress'], to: 'partially_completed' },
  { action: 'resume', from: ['partially_completed'], to: 'in_progress' },
  { action: 'complete', from: ['in_progress', 'partially_completed'], to: 'completed' },
  { action: 'hold', from: ['ready', 'in_progress', 'partially_completed'], to: 'on_hold' },
  // Target is the status held from.
  { action: 'release_hold', from: ['on_hold'], to: 'ready' },
  {
    action: 'cancel',
    from: ['pending', 'ready', 'partially_completed', 'on_hold'],
    to: 'cancelled',
  },
  { action: 'reject', from: ['pending', 'ready'], to: 'rejected' },
]);

const PUBLIC_ACTIONS: WorkOrderAction[] = [
  'start',
  'pause',
  'resume',
  'complete',
  'hold',
  'release_hold',
  'cancel',
  'reject',
];

const EVENT: Record<InternalAction, string> = {
  release: 'released',
  unrelease: 'unreleased',
  start: 'started',
  pause: 'paused',
  resume: 'resumed',
  complete: 'completed',
  hold: 'held',
  release_hold: 'released_hold',
  cancel: 'cancelled',
  reject: 'rejected',
};

export const OPEN_WORK_ORDER: WorkOrderStatus[] = [
  'pending',
  'ready',
  'in_progress',
  'partially_completed',
  'on_hold',
];
/** Started and not finished: blocks operation completion. */
export const ACTIVE_WORK_ORDER: WorkOrderStatus[] = [
  'in_progress',
  'partially_completed',
  'on_hold',
];
export const TERMINAL_WORK_ORDER: WorkOrderStatus[] = ['completed', 'cancelled', 'rejected'];

const META: AggregateMeta = {
  aggregateType: 'WorkOrder',
  eventPrefix: 'mom.production.work_order',
  // Reference data for workforce (task assignments) and future planning: compacted
  // mom.production.work_order.state.v1 (docs/DEV_SECTIONS/D §7.2).
  publishesState: true,
};

export interface WorkOrderState {
  id: string;
  tenantId: string;
  siteId: string;
  orderId: string;
  operationId: string;
  workOrderNumber: string;
  workCenterId: string;
  workstationId: string | null;
  plannedQuantity: Decimal;
  processedQuantity: Decimal;
  goodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkQuantity: Decimal;
  status: WorkOrderStatus;
  heldFromStatus: WorkOrderStatus | null;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  assignedBy: string | null;
  assignedAt: Date | null;
  notes: string | null;
  plannedDatesSource: PlannedDatesSource;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class WorkOrder extends AggregateRoot {
  readonly meta = META;
  readonly siteId: string;
  readonly orderId: string;
  readonly operationId: string;
  readonly workOrderNumber: string;
  readonly workCenterId: string;
  workstationId: string | null;
  plannedQuantity: Decimal;
  processedQuantity: Decimal;
  goodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkQuantity: Decimal;
  status: WorkOrderStatus;
  heldFromStatus: WorkOrderStatus | null;
  plannedStartAt: Date | null;
  plannedEndAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  assignedBy: string | null;
  assignedAt: Date | null;
  notes: string | null;
  plannedDatesSource: PlannedDatesSource;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: WorkOrderState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.orderId = s.orderId;
    this.operationId = s.operationId;
    this.workOrderNumber = s.workOrderNumber;
    this.workCenterId = s.workCenterId;
    this.workstationId = s.workstationId;
    this.plannedQuantity = s.plannedQuantity;
    this.processedQuantity = s.processedQuantity;
    this.goodQuantity = s.goodQuantity;
    this.scrapQuantity = s.scrapQuantity;
    this.reworkQuantity = s.reworkQuantity;
    this.status = s.status;
    this.heldFromStatus = s.heldFromStatus;
    this.plannedStartAt = s.plannedStartAt;
    this.plannedEndAt = s.plannedEndAt;
    this.actualStartAt = s.actualStartAt;
    this.actualEndAt = s.actualEndAt;
    this.assignedBy = s.assignedBy;
    this.assignedAt = s.assignedAt;
    this.notes = s.notes;
    this.plannedDatesSource = s.plannedDatesSource;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(state: WorkOrderState): WorkOrder {
    return new WorkOrder(state);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    orderId: string;
    operationId: string;
    workOrderNumber: string;
    workCenterId: string;
    workstationId: string | null;
    plannedQuantity: Decimal;
    status: 'pending' | 'ready';
    plannedStartAt: Date | null;
    plannedEndAt: Date | null;
    /** Where the dates come from (default: copied from the order). */
    plannedDatesSource?: PlannedDatesSource;
    notes: string | null;
    now: Date;
    actorId: string | null;
  }): WorkOrder {
    if (!input.plannedQuantity.gt(0)) {
      throw new ValidationFailed('Planned quantity must be greater than zero', {
        code: 'VALIDATION_FAILED',
        violations: [
          { field: 'planned_quantity', message: 'Must be greater than zero', code: 'OUT_OF_RANGE' },
        ],
      });
    }
    const zero = new Decimal(0);
    const wo = new WorkOrder({
      ...input,
      plannedDatesSource: input.plannedDatesSource ?? 'order',
      id: uuid7(),
      processedQuantity: zero,
      goodQuantity: zero,
      scrapQuantity: zero,
      reworkQuantity: zero,
      heldFromStatus: null,
      actualStartAt: null,
      actualEndAt: null,
      assignedBy: input.workstationId ? input.actorId : null,
      assignedAt: input.workstationId ? input.now : null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    wo.markNew();
    wo.recordTransition('create', null, wo.status, input.now);
    wo.event('created', input.now, {
      operation_id: wo.operationId,
      planned_quantity: wo.plannedQuantity.toFixed(),
      workstation_id: wo.workstationId,
    });
    return wo;
  }

  get isOpen(): boolean {
    return OPEN_WORK_ORDER.includes(this.status);
  }

  get remaining(): Decimal {
    return Decimal.max(0, this.plannedQuantity.minus(this.processedQuantity));
  }

  /** Quantity this work order claims of its operation (for split / over-allocation checks). */
  get allocation(): Decimal {
    if (this.status === 'cancelled' || this.status === 'rejected' || this.status === 'completed') {
      return this.processedQuantity;
    }
    return Decimal.max(this.plannedQuantity, this.processedQuantity);
  }

  private event(name: string, now: Date, data: Record<string, unknown> = {}): void {
    this.updatedAt = now;
    this.recordEvent(
      name,
      now,
      {
        work_order_id: this.id,
        work_order_number: this.workOrderNumber,
        order_id: this.orderId,
        ...data,
      },
      { siteId: this.siteId },
    );
  }

  /** Snapshot for mom.production.work_order.state.v1 (contract: WorkOrderStateData). */
  override stateSnapshot(): JsonObject {
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      work_order_id: this.id,
      site_id: this.siteId,
      order_id: this.orderId,
      operation_id: this.operationId,
      work_order_number: this.workOrderNumber,
      work_center_id: this.workCenterId,
      workstation_id: this.workstationId,
      status: this.status,
      planned_quantity: this.plannedQuantity.toFixed(),
      planned_start_at: iso(this.plannedStartAt),
      planned_end_at: iso(this.plannedEndAt),
      actual_start_at: iso(this.actualStartAt),
      actual_end_at: iso(this.actualEndAt),
    };
  }

  get allowedActions(): WorkOrderAction[] {
    const actions = WORK_ORDER_LIFECYCLE.allowedActions(this.status).filter(
      (a): a is WorkOrderAction => (PUBLIC_ACTIONS as string[]).includes(a),
    );
    // Only work orders without records can be cancelled.
    return this.processedQuantity.isZero() && this.goodQuantity.isZero()
      ? actions
      : actions.filter((a) => a !== 'cancel');
  }

  apply(
    action: InternalAction,
    now: Date,
    actorId: string | null,
    reason: string | null = null,
  ): void {
    const previous = this.status;
    let target = WORK_ORDER_LIFECYCLE.target(previous, action);
    if ((action === 'reject' || action === 'hold') && !reason?.trim()) {
      throw new ValidationFailed(
        `A reason is required to ${action.replace('_', ' ')} a work order`,
        {
          code: 'REASON_REQUIRED',
          violations: [{ field: 'reason', message: 'A reason is required', code: 'REQUIRED' }],
        },
      );
    }
    if (action === 'cancel' && !(this.processedQuantity.isZero() && this.goodQuantity.isZero())) {
      throw new InvalidStateTransition(
        'A work order with production records cannot be cancelled; complete it',
        {
          code: 'WORK_ORDER_HAS_RECORDS',
        },
      );
    }
    if (action === 'hold') this.heldFromStatus = previous;
    if (action === 'release_hold') {
      target = this.heldFromStatus ?? 'ready';
      this.heldFromStatus = null;
    }
    if (action === 'cancel' && previous === 'on_hold') this.heldFromStatus = null;
    this.status = target;
    if (action === 'start' && !this.actualStartAt) this.actualStartAt = now;
    if (action === 'complete') this.actualEndAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, previous, target, now, reason);
    this.event(EVENT[action], now, {
      operation_id: this.operationId,
      workstation_id: this.workstationId,
      from: previous,
      to: target,
      reason,
    });
  }

  update(
    input: {
      workstationId?: string | null;
      plannedQuantity?: Decimal;
      plannedStartAt?: Date | null;
      plannedEndAt?: Date | null;
      notes?: string | null;
    },
    now: Date,
    actorId: string | null,
  ): Record<string, { from: unknown; to: unknown }> {
    if (!this.isOpen) {
      throw new InvalidStateTransition(`Work order ${this.workOrderNumber} is ${this.status}`, {
        code: 'WORK_ORDER_NOT_EDITABLE',
      });
    }
    if (input.workstationId !== undefined && this.status === 'in_progress') {
      throw new InvalidStateTransition(
        'Pause the work order before moving it to another workstation',
        {
          code: 'WORK_ORDER_NOT_EDITABLE',
        },
      );
    }
    if (input.plannedQuantity !== undefined && !input.plannedQuantity.gt(0)) {
      throw new ValidationFailed('Planned quantity must be greater than zero', {
        violations: [
          { field: 'planned_quantity', message: 'Must be greater than zero', code: 'OUT_OF_RANGE' },
        ],
      });
    }
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const set = <K extends 'workstationId' | 'plannedStartAt' | 'plannedEndAt' | 'notes'>(
      key: K,
      wire: string,
      value: WorkOrder[K] | undefined,
    ) => {
      if (value === undefined) return;
      const from = this[key] instanceof Date ? (this[key] as Date).toISOString() : this[key];
      const to = value instanceof Date ? value.toISOString() : value;
      if (from !== to) {
        changes[wire] = { from, to };
        (this as WorkOrder)[key] = value as WorkOrder[K];
      }
    };
    set('workstationId', 'workstation_id', input.workstationId);
    set('plannedStartAt', 'planned_start_at', input.plannedStartAt);
    set('plannedEndAt', 'planned_end_at', input.plannedEndAt);
    set('notes', 'notes', input.notes);
    if (input.plannedQuantity && !input.plannedQuantity.equals(this.plannedQuantity)) {
      changes.planned_quantity = {
        from: this.plannedQuantity.toFixed(),
        to: input.plannedQuantity.toFixed(),
      };
      this.plannedQuantity = input.plannedQuantity;
    }
    if (changes.workstation_id) {
      this.assignedBy = this.workstationId ? actorId : null;
      this.assignedAt = this.workstationId ? now : null;
    }
    if (this.plannedStartAt && this.plannedEndAt && this.plannedEndAt < this.plannedStartAt) {
      throw new ValidationFailed('Planned end must not be before planned start', {
        violations: [
          { field: 'planned_end_at', message: 'Before planned start', code: 'OUT_OF_RANGE' },
        ],
      });
    }
    // Dates set by hand are the user's: the published schedule no longer moves them.
    if (changes.planned_start_at || changes.planned_end_at) this.plannedDatesSource = 'user';
    if (Object.keys(changes).length > 0) {
      this.updatedBy = actorId;
      this.event('updated', now, { changes });
    }
    return changes;
  }

  /** Not started, and its dates are not the user's: it may follow the planning schedule. */
  get followsPlanning(): boolean {
    return ['pending', 'ready'].includes(this.status) && this.plannedDatesSource !== 'user';
  }

  /**
   * Move to the slot of its operation in the published schedule. Only work orders that have not
   * started and whose dates were not set by a user follow it. Returns whether anything changed.
   */
  followSchedule(start: Date, end: Date, now: Date): boolean {
    if (!this.followsPlanning) return false;
    return this.setPlannedDates(start, end, 'schedule', now);
  }

  /** Back to the order's dates when the schedule no longer places its operation. */
  followOrder(start: Date | null, end: Date | null, now: Date): boolean {
    if (!this.followsPlanning || this.plannedDatesSource !== 'schedule') return false;
    return this.setPlannedDates(start, end, 'order', now);
  }

  /**
   * A user hands the dates back to planning: the operation's scheduled slot when there is one,
   * otherwise the order's dates. Only before the work order starts.
   */
  followPlanning(
    slot: { startAt: Date; endAt: Date } | null,
    order: { start: Date | null; end: Date | null },
    now: Date,
    actorId: string | null,
  ): boolean {
    if (!['pending', 'ready'].includes(this.status)) {
      throw new InvalidStateTransition(
        `Work order ${this.workOrderNumber} is ${this.status}; only a work order that has not started follows planning`,
        { code: 'WORK_ORDER_STARTED' },
      );
    }
    return slot
      ? this.setPlannedDates(slot.startAt, slot.endAt, 'schedule', now, actorId)
      : this.setPlannedDates(order.start, order.end, 'order', now, actorId);
  }

  private setPlannedDates(
    start: Date | null,
    end: Date | null,
    source: PlannedDatesSource,
    now: Date,
    actorId: string | null = null,
  ): boolean {
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (iso(this.plannedStartAt) !== iso(start))
      changes.planned_start_at = { from: iso(this.plannedStartAt), to: iso(start) };
    if (iso(this.plannedEndAt) !== iso(end))
      changes.planned_end_at = { from: iso(this.plannedEndAt), to: iso(end) };
    const sourceChanged = this.plannedDatesSource !== source;
    if (Object.keys(changes).length === 0 && !sourceChanged) return false;
    this.plannedStartAt = start;
    this.plannedEndAt = end;
    this.plannedDatesSource = source;
    this.updatedBy = actorId;
    this.updatedAt = now;
    this.event('updated', now, { changes, planned_dates_source: source });
    return true;
  }

  addQuantities(q: Quantities, now: Date): void {
    this.goodQuantity = this.goodQuantity.plus(q.good);
    this.scrapQuantity = this.scrapQuantity.plus(q.scrap);
    this.reworkQuantity = this.reworkQuantity.plus(q.rework);
    this.processedQuantity = this.goodQuantity.plus(this.scrapQuantity).plus(this.reworkQuantity);
    this.event('quantities_changed', now, {
      processed_quantity: this.processedQuantity.toFixed(),
      good_quantity: this.goodQuantity.toFixed(),
      scrap_quantity: this.scrapQuantity.toFixed(),
      rework_quantity: this.reworkQuantity.toFixed(),
    });
  }

  isDelayed(now: Date): boolean {
    return this.isOpen && this.plannedEndAt !== null && now > this.plannedEndAt;
  }
}
