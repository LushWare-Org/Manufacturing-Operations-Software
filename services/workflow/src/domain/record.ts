/**
 * Lifecycles (plan §4) and the event-recording aggregate workflow commands hand to the command
 * bus. Rows are persisted with SQL by the application layer; a WorkflowRecord carries the events
 * (`mom.workflow.<entity>.<name>.v1`) and the status transitions of one row, so the bus (or an
 * OutboxSink in consumers and jobs) writes them to the outbox and the transition log in the same
 * transaction.
 */
import type {
  WfChangeAction,
  WfChangeStatus,
  WfExceptionAction,
  WfExceptionStatus,
  WfRequestAction,
  WfRequestStatus,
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

// -- approval requests ---------------------------------------------------------------------------
export const REQUEST_FROM: Record<WfRequestAction | 'edit', readonly WfRequestStatus[]> = {
  edit: ['draft', 'returned'],
  submit: ['draft', 'returned'],
  withdraw: ['draft', 'submitted', 'pending', 'in_progress', 'escalated', 'returned'],
  cancel: ['draft', 'submitted', 'pending', 'in_progress', 'escalated', 'returned'],
};
export const requestActions = (s: WfRequestStatus): WfRequestAction[] =>
  actionsOf(REQUEST_FROM, s).filter((a): a is WfRequestAction => a !== 'edit');
/** Requests whose workflow is running (tasks may be decided). */
export const ACTIVE_REQUEST: readonly WfRequestStatus[] = ['pending', 'in_progress', 'escalated'];
export const FINAL_REQUEST: readonly WfRequestStatus[] = [
  'approved',
  'rejected',
  'cancelled',
  'withdrawn',
  'expired',
];

// -- exceptions ----------------------------------------------------------------------------------
export const EXCEPTION_FROM: Record<WfExceptionAction, readonly WfExceptionStatus[]> = {
  acknowledge: ['detected', 'open', 'reopened', 'escalated'],
  investigate: ['open', 'acknowledged', 'reopened', 'escalated', 'action_required'],
  'require-action': ['acknowledged', 'under_investigation', 'escalated', 'pending_approval'],
  resolve: [
    'open',
    'acknowledged',
    'under_investigation',
    'action_required',
    'pending_approval',
    'escalated',
    'reopened',
  ],
  close: ['resolved'],
  reopen: ['resolved', 'closed'],
  cancel: [
    'detected',
    'open',
    'acknowledged',
    'under_investigation',
    'action_required',
    'reopened',
  ],
};
export const EXCEPTION_TARGET: Record<WfExceptionAction, WfExceptionStatus> = {
  acknowledge: 'acknowledged',
  investigate: 'under_investigation',
  'require-action': 'action_required',
  resolve: 'resolved',
  close: 'closed',
  reopen: 'reopened',
  cancel: 'cancelled',
};
export const exceptionActions = (s: WfExceptionStatus): WfExceptionAction[] =>
  actionsOf(EXCEPTION_FROM, s);

// -- production change requests ------------------------------------------------------------------
export const CHANGE_FROM: Record<WfChangeAction | 'edit', readonly WfChangeStatus[]> = {
  edit: ['draft', 'returned'],
  submit: ['draft', 'returned'],
  cancel: ['draft', 'under_review', 'returned', 'execution_failed'],
  execute: ['approved', 'execution_failed', 'executing'],
  close: ['executed', 'execution_failed', 'rejected'],
};
export const changeActions = (s: WfChangeStatus): WfChangeAction[] =>
  actionsOf(CHANGE_FROM, s).filter((a): a is WfChangeAction => a !== 'edit');

// -- aggregate -----------------------------------------------------------------------------------
const metas = new Map<string, AggregateMeta>();
function meta(aggregateType: string, entity: string): AggregateMeta {
  const key = `${aggregateType}|${entity}`;
  let m = metas.get(key);
  if (!m) {
    m = { aggregateType, eventPrefix: `mom.workflow.${entity}`, publishesState: false };
    metas.set(key, m);
  }
  return m;
}

/**
 * Generic aggregate for a workflow row: `entity` is the event entity (definition, instance,
 * approval_request, approval_task, exception, production_change, escalation, notification,
 * authorization).
 */
export class WorkflowRecord extends AggregateRoot {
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
  ): WorkflowRecord {
    const r = new WorkflowRecord(aggregateType, entity, row.id, row.tenant_id, row.version ?? 1);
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
