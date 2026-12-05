/**
 * Lifecycles (plan §4.1, §4.10) and the event-recording aggregate used by workforce commands.
 *
 * Workforce records are persisted with SQL by the application layer; `WorkforceRecord` carries
 * the optimistic-lock version and records the domain events, transitions and (for employees)
 * the state snapshot that the command bus writes to the outbox in the same transaction.
 */
import type {
  EmployeeAction,
  EmploymentStatus,
  TaskAssignmentAction,
  TaskAssignmentStatus,
} from '@mom/contracts';
import { AggregateRoot, StateMachine, type AggregateMeta, type JsonObject } from '@mom/kernel';

export const EMPLOYEE_LIFECYCLE = new StateMachine<EmploymentStatus, EmployeeAction>('employee', [
  { action: 'activate', from: ['onboarding', 'inactive'], to: 'active' },
  { action: 'deactivate', from: ['active', 'onboarding'], to: 'inactive' },
  { action: 'terminate', from: ['onboarding', 'active', 'inactive'], to: 'terminated' },
  { action: 'rehire', from: ['terminated'], to: 'active' },
  { action: 'archive', from: ['terminated'], to: 'archived' },
]);

export const TASK_LIFECYCLE = new StateMachine<
  TaskAssignmentStatus,
  Exclude<TaskAssignmentAction, 'reassign'>
>('task assignment', [
  { action: 'start', from: ['planned', 'paused'], to: 'in_progress' },
  { action: 'pause', from: ['in_progress'], to: 'paused' },
  { action: 'complete', from: ['in_progress', 'paused'], to: 'completed' },
  { action: 'cancel', from: ['planned', 'paused'], to: 'cancelled' },
]);

export function taskAllowedActions(status: TaskAssignmentStatus): TaskAssignmentAction[] {
  const actions: TaskAssignmentAction[] = TASK_LIFECYCLE.allowedActions(status);
  if (status === 'planned' || status === 'paused') actions.push('reassign');
  return actions.sort();
}

export const AVAILABILITY_LIFECYCLE = new StateMachine<
  'requested' | 'approved' | 'rejected' | 'cancelled',
  'approve' | 'reject' | 'cancel'
>('availability period', [
  { action: 'approve', from: ['requested'], to: 'approved' },
  { action: 'reject', from: ['requested'], to: 'rejected' },
  { action: 'cancel', from: ['requested', 'approved'], to: 'cancelled' },
]);

export const DEVICE_LIFECYCLE = new StateMachine<
  'active' | 'inactive' | 'retired',
  'activate' | 'deactivate' | 'retire'
>('attendance device', [
  { action: 'activate', from: ['inactive'], to: 'active' },
  { action: 'deactivate', from: ['active'], to: 'inactive' },
  { action: 'retire', from: ['active', 'inactive'], to: 'retired' },
]);

export const CATALOG_LIFECYCLE = new StateMachine<'active' | 'inactive', 'activate' | 'deactivate'>(
  'catalog entry',
  [
    { action: 'activate', from: ['inactive'], to: 'active' },
    { action: 'deactivate', from: ['active'], to: 'inactive' },
  ],
);

export const displayName = (e: {
  first_name: string;
  last_name: string;
  preferred_name?: string | null;
}) => `${e.preferred_name || e.first_name} ${e.last_name}`;

const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string, publishesState: boolean): AggregateMeta {
  const key = `${aggregateType}|${entity}|${publishesState}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.workforce.${entity}`, publishesState };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a workforce row: `entity` is the event entity (employee,
 * task_assignment, attendance, …). The first `event()` of a unit of work bumps `version`;
 * repositories update with `WHERE version = persistedVersion`.
 */
export class WorkforceRecord extends AggregateRoot {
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

  static existing(
    aggregateType: string,
    entity: string,
    row: { id: string; tenant_id: string; version: number },
    options: { publishesState?: boolean } = {},
  ): WorkforceRecord {
    return new WorkforceRecord(
      aggregateType,
      entity,
      row.id,
      row.tenant_id,
      row.version,
      options.publishesState ?? false,
    );
  }

  static created(
    aggregateType: string,
    entity: string,
    id: string,
    tenantId: string,
    options: { publishesState?: boolean } = {},
  ): WorkforceRecord {
    const r = new WorkforceRecord(
      aggregateType,
      entity,
      id,
      tenantId,
      1,
      options.publishesState ?? false,
    );
    r.markNew();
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

  /** Snapshot published to the compacted state topic (employees). */
  withSnapshot(snapshot: JsonObject): this {
    this.snapshot = snapshot;
    return this;
  }

  override stateSnapshot(): JsonObject {
    if (!this.snapshot) throw new Error(`${this.meta.aggregateType} has no snapshot`);
    return this.snapshot;
  }
}
