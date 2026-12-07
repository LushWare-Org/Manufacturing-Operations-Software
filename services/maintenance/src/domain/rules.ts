/**
 * Maintenance lifecycles (plan §4.1, §4.3) and the event-recording aggregate that maintenance
 * commands hand to the command bus.
 *
 * The work order lifecycle has actions whose target depends on the work order (submit → submitted
 * or approved by the type's approval flag, complete → awaiting_inspection or completed, inspect →
 * completed or back to in_progress, resume → the status before the hold), so it is a table of
 * allowed source states plus a target function rather than a fixed one-target state machine.
 */
import type {
  BreakdownStatus,
  DefectStatus,
  MaintenanceWorkOrderAction,
  MaintenanceWorkOrderStatus,
  WorkOrderCategory,
} from '@mom/contracts';
import { AggregateRoot, InvalidStateTransition, type AggregateMeta } from '@mom/kernel';

type Status = MaintenanceWorkOrderStatus;

/** System transitions driven by events (workforce, inventory), never by a user action. */
export type SystemWorkOrderAction = 'assign' | 'task_started' | 'parts_short' | 'parts_ready';
export type AnyWorkOrderAction = MaintenanceWorkOrderAction | SystemWorkOrderAction;

const BEFORE_WORK: Status[] = ['approved', 'planned', 'scheduled', 'assigned'];

/** Allowed source states per action. */
export const WORK_ORDER_FROM: Record<AnyWorkOrderAction, readonly Status[]> = {
  submit: ['draft'],
  approve: ['submitted'],
  reject: ['submitted'],
  plan: ['approved', 'planned'],
  schedule: ['approved', 'planned', 'scheduled'],
  start: BEFORE_WORK,
  hold: ['in_progress'],
  resume: ['on_hold', 'awaiting_parts'],
  await_parts: ['in_progress', ...BEFORE_WORK],
  complete: ['in_progress'],
  inspect: ['awaiting_inspection'],
  close: ['completed'],
  reopen: ['closed'],
  cancel: ['draft', 'submitted', ...BEFORE_WORK, 'on_hold', 'awaiting_parts'],
  assign: ['approved', 'planned', 'scheduled'],
  task_started: BEFORE_WORK,
  parts_short: ['in_progress', ...BEFORE_WORK],
  parts_ready: ['awaiting_parts'],
};

export interface WorkOrderFacts {
  status: Status;
  status_before_hold: Status | null;
  requires_approval: boolean;
  requires_inspection: boolean;
}

/** Target status of `action`, or INVALID_STATE_TRANSITION. */
export function workOrderTarget(
  wo: WorkOrderFacts,
  action: AnyWorkOrderAction,
  options: { passed?: boolean } = {},
): Status {
  const from = WORK_ORDER_FROM[action];
  if (!from.includes(wo.status)) {
    throw new InvalidStateTransition(
      `Cannot ${action.replace('_', ' ')} a work order in state ${wo.status}`,
      {
        details: { entity: 'work order', action, from: wo.status, allowed_from: [...from].sort() },
      },
    );
  }
  switch (action) {
    case 'submit':
      return wo.requires_approval ? 'submitted' : 'approved';
    case 'approve':
      return 'approved';
    case 'reject':
      return 'draft';
    case 'plan':
      return 'planned';
    case 'schedule':
      return 'scheduled';
    case 'start':
    case 'task_started':
      return 'in_progress';
    case 'hold':
      return 'on_hold';
    case 'resume':
    case 'parts_ready':
      return wo.status_before_hold ?? 'in_progress';
    case 'await_parts':
    case 'parts_short':
      return 'awaiting_parts';
    case 'complete':
      return wo.requires_inspection ? 'awaiting_inspection' : 'completed';
    case 'inspect':
      return options.passed === false ? 'in_progress' : 'completed';
    case 'close':
      return 'closed';
    case 'reopen':
      return 'in_progress';
    case 'cancel':
      return 'cancelled';
    case 'assign':
      return 'assigned';
  }
}

/** Status remembered across a hold, so resume / parts-ready returns to it. */
export function holdMemory(
  wo: WorkOrderFacts,
  action: AnyWorkOrderAction,
): Status | null | undefined {
  if (action === 'hold' || action === 'await_parts' || action === 'parts_short') {
    // A work order already waiting keeps the status from before the first hold.
    return wo.status === 'on_hold' || wo.status === 'awaiting_parts'
      ? wo.status_before_hold
      : wo.status;
  }
  if (action === 'resume' || action === 'parts_ready') return null;
  return undefined;
}

export const USER_ACTIONS: readonly MaintenanceWorkOrderAction[] = [
  'submit',
  'approve',
  'reject',
  'plan',
  'schedule',
  'start',
  'hold',
  'resume',
  'await_parts',
  'complete',
  'inspect',
  'close',
  'reopen',
  'cancel',
];

/** Permission per user action (plan §4.1). */
export const ACTION_PERMISSION: Record<MaintenanceWorkOrderAction, string> = {
  submit: 'maintenance.work_order.create',
  approve: 'maintenance.work_order.approve',
  reject: 'maintenance.work_order.approve',
  plan: 'maintenance.work_order.plan',
  schedule: 'maintenance.work_order.plan',
  start: 'maintenance.work_order.execute',
  hold: 'maintenance.work_order.execute',
  resume: 'maintenance.work_order.execute',
  await_parts: 'maintenance.work_order.execute',
  complete: 'maintenance.work_order.execute',
  inspect: 'maintenance.work_order.inspect',
  close: 'maintenance.work_order.close',
  reopen: 'maintenance.work_order.reopen',
  cancel: 'maintenance.work_order.plan',
};

/** Actions available in the work order's state (permissions are checked by the caller). */
export function workOrderActions(wo: WorkOrderFacts): MaintenanceWorkOrderAction[] {
  return USER_ACTIONS.filter((a) => WORK_ORDER_FROM[a].includes(wo.status));
}

export const OPEN_STATUSES: readonly Status[] = [
  'submitted',
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
  'awaiting_inspection',
];
export const FINAL_STATUSES: readonly Status[] = ['closed', 'cancelled'];
/** Work orders that accept labour and cost entries. */
export const isBookable = (status: Status) => !FINAL_STATUSES.includes(status);

/** Corrective work needs failure coding at completion. */
export const needsFailureCodes = (category: WorkOrderCategory) =>
  category === 'corrective' || category === 'breakdown';

export interface CompletionInput {
  category: WorkOrderCategory;
  completion_notes: string | null | undefined;
  problem_code_id: string | null | undefined;
  remedy_code_id: string | null | undefined;
  open_mandatory_tasks: number;
}

/** Missing completion data (plan §2.4 #3); empty when the work order may be completed. */
export function completionGaps(input: CompletionInput): { field: string; message: string }[] {
  const gaps: { field: string; message: string }[] = [];
  if (!input.completion_notes?.trim()) {
    gaps.push({ field: 'completion_notes', message: 'Completion notes are required' });
  }
  if (input.open_mandatory_tasks > 0) {
    gaps.push({
      field: 'tasks',
      message: `${input.open_mandatory_tasks} mandatory task(s) are not done`,
    });
  }
  if (needsFailureCodes(input.category)) {
    if (!input.problem_code_id) {
      gaps.push({ field: 'problem_code_id', message: 'A problem code is required' });
    }
    if (!input.remedy_code_id) {
      gaps.push({ field: 'remedy_code_id', message: 'A remedy code is required' });
    }
  }
  return gaps;
}

/** A measurement task records a value; outside min/max it fails unless the caller decided. */
export function measurementResult(
  value: string | null | undefined,
  min: string | null,
  max: string | null,
): 'pass' | 'fail' | null {
  if (value === null || value === undefined) return null;
  const v = Number(value);
  if (min !== null && v < Number(min)) return 'fail';
  if (max !== null && v > Number(max)) return 'fail';
  return 'pass';
}

// -- breakdowns ----------------------------------------------------------------------------------
export const OPEN_BREAKDOWN: readonly BreakdownStatus[] = ['reported', 'in_progress', 'restored'];

export interface BreakdownTimes {
  occurred_at: Date;
  detected_at: Date;
  reported_at: Date;
  production_interrupted_at: Date | null;
  response_at: Date | null;
  repair_started_at: Date | null;
  restored_at: Date | null;
  returned_to_operation_at: Date | null;
}

/**
 * Milestone order (plan §2.4 #8): occurred ≤ detected ≤ reported, response/repair/restored ≥
 * occurred, restored ≥ repair started, returned ≥ restored. Returns the first violation.
 */
export function milestoneViolation(t: BreakdownTimes): { field: string; message: string } | null {
  const o = t.occurred_at.getTime();
  if (t.detected_at.getTime() < o) {
    return { field: 'detected_at', message: 'Detection cannot be before the failure occurred' };
  }
  if (t.reported_at.getTime() < t.detected_at.getTime()) {
    return { field: 'detected_at', message: 'Detection cannot be after the report' };
  }
  for (const [field, value] of [
    ['production_interrupted_at', t.production_interrupted_at],
    ['response_at', t.response_at],
    ['repair_started_at', t.repair_started_at],
    ['restored_at', t.restored_at],
  ] as const) {
    if (value && value.getTime() < o) {
      return {
        field,
        message: `${field.replace(/_at$/, '').replace(/_/g, ' ')} cannot be before the failure`,
      };
    }
  }
  if (t.restored_at && t.repair_started_at && t.restored_at < t.repair_started_at) {
    return { field: 'restored_at', message: 'Restoration cannot be before the repair started' };
  }
  if (t.returned_to_operation_at) {
    if (!t.restored_at) {
      return {
        field: 'returned_to_operation_at',
        message: 'The machine must be restored before it returns to operation',
      };
    }
    if (t.returned_to_operation_at < t.restored_at) {
      return {
        field: 'returned_to_operation_at',
        message: 'Return to operation cannot be before restoration',
      };
    }
  }
  return null;
}

/** Breakdown status after a milestone (only ever forward). */
export function breakdownStatusAfter(status: BreakdownStatus, milestone: string): BreakdownStatus {
  if (status === 'reported' && (milestone === 'repair_started' || milestone === 'response')) {
    return 'in_progress';
  }
  if ((status === 'reported' || status === 'in_progress') && milestone === 'restored') {
    return 'restored';
  }
  return status;
}

export type BreakdownAction =
  'milestone' | 'create_work_order' | 'verify' | 'resolve' | 'close' | 'cancel';

export function breakdownActions(b: {
  status: BreakdownStatus;
  verified_at: unknown;
  open_work_orders: number;
}): BreakdownAction[] {
  const out: BreakdownAction[] = [];
  if (OPEN_BREAKDOWN.includes(b.status)) out.push('milestone', 'create_work_order');
  if (b.status === 'restored' && !b.verified_at) out.push('verify');
  if (b.status === 'restored' && b.verified_at) out.push('resolve');
  if (b.status === 'resolved' && b.open_work_orders === 0) out.push('close');
  if (b.status === 'reported') out.push('cancel');
  return out;
}

export const OPEN_DEFECT: readonly DefectStatus[] = ['open', 'deferred'];

/** Minutes between two instants (rounded), null when either is missing. */
export const minutesBetween = (a: Date | null, b: Date | null): number | null =>
  a && b ? Math.round((b.getTime() - a.getTime()) / 60000) : null;

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string): AggregateMeta {
  const key = `${aggregateType}|${entity}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.maintenance.${entity}`, publishesState: false };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a maintenance row: `entity` is the event entity (work_order,
 * breakdown, downtime, …). Rows are persisted with SQL by the application layer; this records
 * events and transitions for the command bus (or an OutboxSink in consumers and jobs).
 */
export class MaintenanceRecord extends AggregateRoot {
  readonly meta: AggregateMeta;

  private constructor(
    aggregateType: string,
    entity: string,
    id: string,
    tenantId: string,
    version: number,
  ) {
    super(id, tenantId, version);
    this.meta = meta(aggregateType, entity);
  }

  static of(
    aggregateType: string,
    entity: string,
    row: { id: string; tenant_id: string; version?: number },
    options: { created?: boolean } = {},
  ): MaintenanceRecord {
    const r = new MaintenanceRecord(aggregateType, entity, row.id, row.tenant_id, row.version ?? 1);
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
}
