/**
 * Planning lifecycles (plan §4) and the event-recording aggregate planning commands hand to the
 * command bus. A refused action answers INVALID_STATE_TRANSITION with the allowed source states.
 */
import type {
  ExceptionAction,
  ExceptionStatus,
  PlanAction,
  ProductionPlanStatus,
  ProductionScheduleStatus,
  RevisionAction,
  ScheduleAction,
  ScheduleRevisionStatus,
  VersionAction,
  VersionStatus,
} from '@mom/contracts';
import { AggregateRoot, InvalidStateTransition, type AggregateMeta } from '@mom/kernel';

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

// -- plans ---------------------------------------------------------------------------------------
export const PLAN_FROM: Record<PlanAction | 'edit', readonly ProductionPlanStatus[]> = {
  edit: ['draft', 'approved'],
  submit: ['draft'],
  return: ['submitted'],
  approve: ['submitted'],
  release: ['approved'],
  suspend: ['released', 'active'],
  resume: ['suspended'],
  complete: ['released', 'active'],
  cancel: ['draft', 'submitted', 'approved', 'released', 'suspended'],
};
export const PLAN_TARGET: Record<PlanAction, ProductionPlanStatus> = {
  submit: 'submitted',
  return: 'draft',
  approve: 'approved',
  release: 'released',
  suspend: 'suspended',
  resume: 'released',
  complete: 'completed',
  cancel: 'cancelled',
};
export const planActions = (s: ProductionPlanStatus, isScenario: boolean): PlanAction[] =>
  actionsOf(PLAN_FROM, s).filter(
    (a): a is PlanAction => a !== 'edit' && (!isScenario || a === 'cancel'),
  );
/** Plans that may be scheduled. */
export const SCHEDULABLE_PLAN: readonly ProductionPlanStatus[] = ['approved', 'released', 'active'];
/** Plans that commit their orders (an order is in at most one). */
export const COMMITTED_PLAN: readonly ProductionPlanStatus[] = [
  'submitted',
  'approved',
  'released',
  'active',
  'suspended',
];
export const PLAN_REASON: readonly PlanAction[] = ['return', 'suspend', 'cancel'];

// -- schedules and versions ----------------------------------------------------------------------
export const SCHEDULE_FROM: Record<ScheduleAction, readonly ProductionScheduleStatus[]> = {
  lock: ['draft', 'published'],
  unlock: ['draft', 'published'],
  archive: ['published'],
  cancel: ['draft'],
};
export const scheduleActions = (s: ProductionScheduleStatus, locked: boolean): ScheduleAction[] =>
  actionsOf(SCHEDULE_FROM, s).filter((a) =>
    a === 'lock' ? !locked : a === 'unlock' ? locked : true,
  );

export const VERSION_FROM: Record<VersionAction | 'edit', readonly VersionStatus[]> = {
  edit: ['draft'],
  simulate: ['draft', 'pending_approval', 'approved'],
  submit: ['draft'],
  return: ['pending_approval', 'approved'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  publish: ['approved'],
  discard: ['draft', 'pending_approval', 'approved'],
};
export const versionActions = (s: VersionStatus): VersionAction[] =>
  actionsOf(VERSION_FROM, s).filter((a): a is VersionAction => a !== 'edit');

// -- revisions -----------------------------------------------------------------------------------
export const REVISION_FROM: Record<RevisionAction, readonly ScheduleRevisionStatus[]> = {
  reschedule: ['draft'],
  simulate: ['draft', 'pending_approval', 'approved'],
  submit: ['draft'],
  approve: ['pending_approval'],
  reject: ['pending_approval'],
  publish: ['approved'],
  cancel: ['draft', 'pending_approval', 'approved'],
};
export const revisionActions = (s: ScheduleRevisionStatus): RevisionAction[] =>
  actionsOf(REVISION_FROM, s);
export const OPEN_REVISION: readonly ScheduleRevisionStatus[] = [
  'draft',
  'pending_approval',
  'approved',
];

// -- exceptions ----------------------------------------------------------------------------------
export const EXCEPTION_FROM: Record<ExceptionAction, readonly ExceptionStatus[]> = {
  acknowledge: ['open'],
  resolve: ['open', 'acknowledged', 'revision_created'],
  dismiss: ['open', 'acknowledged'],
};
export const exceptionActions = (s: ExceptionStatus): ExceptionAction[] =>
  actionsOf(EXCEPTION_FROM, s);
export const OPEN_EXCEPTION: readonly ExceptionStatus[] = [
  'open',
  'acknowledged',
  'revision_created',
];

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string): AggregateMeta {
  const key = `${aggregateType}|${entity}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.planning.${entity}`, publishesState: false };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a planning row: `entity` is the event entity (production_plan,
 * scheduling_run, schedule, priority, capacity, material, resource, exception). Rows are persisted
 * with SQL by the application layer; this records events and transitions for the command bus (or an
 * OutboxSink in consumers and jobs).
 */
export class PlanningRecord extends AggregateRoot {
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
  ): PlanningRecord {
    const r = new PlanningRecord(aggregateType, entity, row.id, row.tenant_id, row.version ?? 1);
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
