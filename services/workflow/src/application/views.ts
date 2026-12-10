/** Read models of requests, tasks, decisions, escalations and the timeline (plan §7). */
import { sql } from 'drizzle-orm';
import type {
  WfActivity,
  WfComment,
  WfDecision,
  WfEscalation,
  WfInstance,
  WfRequest,
  WfRequestDetail,
  WfStage,
  WfTask,
  WfTaskAction,
  WfUserRef,
} from '@mom/contracts';
import type { Principal, Queryable } from '@mom/service-kit';
import { ACTIVE_REQUEST, requestActions } from '../domain/record';
import {
  csv,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  uuidArray,
  where,
} from '../infrastructure/sql';
import { roleMatches } from './directory';
import { assignmentOf, evaluateDecision } from './authority';
import { cursorWhere, inList, notFound, page, PERMISSIONS as P, userRefs } from './common';
import { loadGraph } from './engine';
import type { RequestRow, StageRow, TaskRow } from './types';

type Refs = (id: string | null | undefined) => WfUserRef | null;

// -- requests ------------------------------------------------------------------------------------
interface DefRef {
  id: string;
  code: string;
  name: string;
  version_no: number;
  version_id: string;
}

async function definitionRefs(db: Queryable, versionIds: (string | null)[]) {
  const ids = [...new Set(versionIds.filter((v): v is string => Boolean(v)))];
  const list = ids.length
    ? await rows<DefRef>(
        db,
        sql`SELECT d.id, d.code, d.name, v.version_no, v.id AS version_id
            FROM workflow.workflow_definition_version v JOIN workflow.workflow_definition d ON d.id = v.definition_id
            WHERE v.id = ANY(${uuidArray(ids)})`,
      )
    : [];
  return new Map(list.map((d) => [d.version_id, d]));
}

async function currentStages(db: Queryable, instanceIds: (string | null)[]) {
  const ids = [...new Set(instanceIds.filter((v): v is string => Boolean(v)))];
  const list = ids.length
    ? await rows<{ instance_id: string; name: string | null; node_key: string }>(
        db,
        sql`SELECT instance_id, name, node_key FROM workflow.workflow_instance_node
            WHERE instance_id = ANY(${uuidArray(ids)}) AND status = 'active' AND node_type IN ('approval', 'review', 'wait')
            ORDER BY entered_at`,
      )
    : [];
  const map = new Map<string, string>();
  for (const s of list) {
    const label = s.name ?? s.node_key;
    map.set(s.instance_id, map.has(s.instance_id) ? `${map.get(s.instance_id)}, ${label}` : label);
  }
  return map;
}

export function requestView(
  r: RequestRow,
  refs: Refs,
  def: DefRef | undefined,
  stage: string | null,
): WfRequest {
  return {
    id: r.id,
    request_number: r.request_number,
    site_id: r.site_id,
    title: r.title,
    description: r.description,
    category: r.category,
    request_type: r.request_type,
    priority: r.priority,
    source: {
      module: r.source_module,
      type: r.source_type,
      id: r.source_id,
      reference: r.source_reference,
    },
    source_request_key: r.source_request_key,
    requester: refs(r.requester_id) ?? { id: r.requester_id, name: 'Unknown user' },
    requester_kind: r.requester_kind,
    department_id: r.department_id,
    amount: r.amount,
    currency: r.currency,
    emergency: r.emergency,
    context: r.context ?? {},
    attachments: r.attachments ?? [],
    definition: def
      ? { id: def.id, code: def.code, name: def.name, version_no: def.version_no }
      : null,
    instance_id: r.instance_id,
    status: r.status,
    outcome: r.outcome,
    outcome_at: isoOrNull(r.outcome_at),
    outcome_reason: r.outcome_reason,
    submitted_at: isoOrNull(r.submitted_at),
    due_at: isoOrNull(r.due_at),
    escalation_level: r.escalation_level,
    current_stage: stage,
    execution_status: r.execution_status,
    execution_reference: r.execution_reference,
    execution_details: r.execution_details,
    executed_at: isoOrNull(r.executed_at),
    allowed_actions: requestActions(r.status),
    version: r.version,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

export async function requestViews(db: Queryable, list: RequestRow[]): Promise<WfRequest[]> {
  const refs = await userRefs(
    db,
    list.map((r) => r.requester_id),
  );
  const defs = await definitionRefs(
    db,
    list.map((r) => r.version_id),
  );
  const stages = await currentStages(
    db,
    list.map((r) => r.instance_id),
  );
  return list.map((r) =>
    requestView(
      r,
      refs,
      r.version_id ? defs.get(r.version_id) : undefined,
      r.instance_id ? (stages.get(r.instance_id) ?? null) : null,
    ),
  );
}

export async function listRequests(
  db: Queryable,
  q: {
    status?: string;
    site_id?: string;
    category?: string;
    source_module?: string;
    mine?: boolean;
    q?: string;
    cursor?: string;
    limit: number;
  },
  principal: Principal,
) {
  const statuses = csv(q.status);
  const list = await rows<RequestRow>(
    db,
    sql`SELECT * FROM workflow.approval_request r WHERE ${where([
      statuses.length ? inList(sql`r.status`, statuses) : null,
      q.site_id ? sql`r.site_id = ${q.site_id}` : null,
      q.category ? inList(sql`r.category`, csv(q.category)) : null,
      q.source_module ? inList(sql`r.source_module`, csv(q.source_module)) : null,
      q.mine ? sql`r.requester_id = ${principal.id}` : null,
      q.q
        ? sql`(r.request_number ILIKE ${`%${escapeLike(q.q)}%`} OR r.title ILIKE ${`%${escapeLike(q.q)}%`}
              OR r.source_reference ILIKE ${`%${escapeLike(q.q)}%`})`
        : null,
      cursorWhere(q.cursor, 'created_at', 'r.'),
    ])}
    ORDER BY r.created_at DESC, r.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (r) => r.created_at);
  return { items: await requestViews(db, p.items), next_cursor: p.next_cursor };
}

export async function requestDetail(
  db: Queryable,
  id: string,
  principal: Principal,
  now: Date,
): Promise<WfRequestDetail> {
  const r = await one<RequestRow>(
    db,
    sql`SELECT * FROM workflow.approval_request WHERE id = ${id}`,
  );
  if (!r) throw notFound('REQUEST_NOT_FOUND', 'Approval request not found');
  const [base] = await requestViews(db, [r]);
  const instance = r.instance_id ? await instanceView(db, r.instance_id) : null;
  const stages = r.instance_id
    ? await rows<StageRow>(
        db,
        sql`SELECT * FROM workflow.workflow_instance_node WHERE instance_id = ${r.instance_id}
            ORDER BY entered_at, node_key`,
      )
    : [];
  const tasks = await rows<TaskRow>(
    db,
    sql`SELECT * FROM workflow.approval_task WHERE request_id = ${id} ORDER BY created_at, sequence`,
  );
  const graph = r.version_id ? await loadGraph(db, r.version_id) : null;
  return {
    ...base!,
    instance,
    stages: stages.map(stageView),
    tasks: await taskViews(db, tasks, principal, now, [r]),
    decisions: await decisionsOf(db, id),
    comments: await commentsOf(db, id),
    escalations: await escalationViews(
      db,
      await rows(
        db,
        sql`SELECT * FROM workflow.escalation WHERE request_id = ${id} ORDER BY triggered_at`,
      ),
    ),
    graph: graph ? { nodes: graph.nodes, transitions: graph.transitions } : null,
  };
}

export const stageView = (s: StageRow): WfStage => ({
  id: s.id,
  round: s.round,
  node_key: s.node_key,
  node_type: s.node_type as WfStage['node_type'],
  name: s.name,
  status: s.status,
  outcome: s.outcome,
  mode: s.mode,
  min_approvals: s.min_approvals,
  approvals: s.approvals,
  rejections: s.rejections,
  entered_at: iso(s.entered_at),
  completed_at: isoOrNull(s.completed_at),
  due_at: isoOrNull(s.due_at),
});

export async function instanceView(db: Queryable, id: string): Promise<WfInstance | null> {
  const i = await one<{
    id: string;
    request_id: string;
    request_number: string;
    site_id: string;
    definition_id: string;
    code: string;
    name: string;
    version_id: string;
    version_no: number;
    status: WfInstance['status'];
    round: number;
    started_at: unknown;
    completed_at: unknown;
    error: Record<string, unknown> | null;
    retry_count: number;
    version: number;
  }>(
    db,
    sql`SELECT i.id, i.request_id, r.request_number, i.site_id, i.definition_id, d.code, d.name, i.version_id,
          v.version_no, i.status, i.round, i.started_at, i.completed_at, i.error, i.retry_count, i.version
        FROM workflow.workflow_instance i
        JOIN workflow.approval_request r ON r.id = i.request_id
        JOIN workflow.workflow_definition d ON d.id = i.definition_id
        JOIN workflow.workflow_definition_version v ON v.id = i.version_id
        WHERE i.id = ${id}`,
  );
  if (!i) return null;
  const active = await rows<{ node_key: string }>(
    db,
    sql`SELECT node_key FROM workflow.workflow_instance_node WHERE instance_id = ${id} AND status = 'active' ORDER BY node_key`,
  );
  return {
    id: i.id,
    request_id: i.request_id,
    request_number: i.request_number,
    site_id: i.site_id,
    definition: { id: i.definition_id, code: i.code, name: i.name },
    version_id: i.version_id,
    version_no: i.version_no,
    status: i.status,
    round: i.round,
    started_at: iso(i.started_at),
    completed_at: isoOrNull(i.completed_at),
    error: i.error,
    retry_count: i.retry_count,
    active_nodes: active.map((a) => a.node_key),
    version: i.version,
  };
}

// -- tasks ---------------------------------------------------------------------------------------
/** Actions the viewer may take on each task, explained (server-side authority checks). */
export async function taskViews(
  db: Queryable,
  tasks: TaskRow[],
  principal: Principal,
  now: Date,
  knownRequests: RequestRow[] = [],
): Promise<WfTask[]> {
  if (tasks.length === 0) return [];
  const missing = [...new Set(tasks.map((t) => t.request_id))].filter(
    (id) => !knownRequests.some((r) => r.id === id),
  );
  const requests = [
    ...knownRequests,
    ...(missing.length
      ? await rows<RequestRow>(
          db,
          sql`SELECT * FROM workflow.approval_request WHERE id = ANY(${uuidArray(missing)})`,
        )
      : []),
  ];
  const byId = new Map(requests.map((r) => [r.id, r]));
  const stages = await rows<{ id: string; mode: WfTask['stage_mode']; node_type: string }>(
    db,
    sql`SELECT id, mode, node_type FROM workflow.workflow_instance_node
        WHERE id = ANY(${uuidArray([...new Set(tasks.map((t) => t.instance_node_id))])})`,
  );
  const stageById = new Map(stages.map((s) => [s.id, s]));
  const refs = await userRefs(db, [
    ...tasks.flatMap((t) => [
      t.assignee_user_id,
      t.decided_by,
      t.delegated_from_user_id,
      ...t.candidate_user_ids,
    ]),
    ...requests.map((r) => r.requester_id),
  ]);
  const out: WfTask[] = [];
  for (const t of tasks) {
    const r = byId.get(t.request_id)!;
    const stage = stageById.get(t.instance_node_id);
    const { actions, blocked } = await taskActions(db, t, r, principal, now, stage?.node_type);
    out.push({
      id: t.id,
      request_id: t.request_id,
      request_number: r.request_number,
      request_title: r.title,
      request_priority: r.priority,
      request_category: r.category,
      source: {
        module: r.source_module,
        type: r.source_type,
        id: r.source_id,
        reference: r.source_reference,
      },
      requester: refs(r.requester_id)!,
      site_id: t.site_id,
      amount: r.amount,
      currency: r.currency,
      stage_key: t.stage_key,
      stage_name: t.stage_name,
      stage_mode: stage?.mode ?? null,
      sequence: t.sequence,
      assignee_type: t.assignee_type,
      assignee: refs(t.assignee_user_id),
      assignee_role_code: t.assignee_role_code,
      candidates: t.candidate_user_ids.map((c) => refs(c)!),
      delegated_from: refs(t.delegated_from_user_id),
      status: t.status,
      decision: t.decision,
      decided_by: refs(t.decided_by),
      decided_at: isoOrNull(t.decided_at),
      due_at: isoOrNull(t.due_at),
      overdue: t.status === 'pending' && t.due_at !== null && toDate(t.due_at) < now,
      escalation_level: t.escalation_level,
      allow_abstain: t.allow_abstain,
      allow_bulk: t.allow_bulk,
      allow_delegate: t.allow_delegate,
      instructions: t.instructions,
      allowed_actions: actions,
      blocked_reasons: blocked,
      version: t.version,
      created_at: iso(t.created_at),
    });
  }
  return out;
}

async function taskActions(
  db: Queryable,
  t: TaskRow,
  r: RequestRow,
  principal: Principal,
  now: Date,
  stageType: string | undefined,
): Promise<{ actions: WfTaskAction[]; blocked: string[] }> {
  if (t.status !== 'pending' || !ACTIVE_REQUEST.includes(r.status)) {
    return { actions: [], blocked: [] };
  }
  const actions: WfTaskAction[] = [];
  const blocked: string[] = [];
  const canReassign = principal.kind !== 'agent' && principal.can(P.TASK_REASSIGN, t.site_id);
  const assignment = await assignmentOf(db, principal.id, t, r, now);
  if (!assignment.ok) {
    if (canReassign) actions.push('reassign');
    if (principal.kind === 'agent' && principal.can(P.REQUEST_READ, t.site_id))
      actions.push('recommend');
    return { actions, blocked };
  }
  const approve = await evaluateDecision(db, principal, t, r, 'approve', now, { stageType });
  const reject = await evaluateDecision(db, principal, t, r, 'reject', now, { stageType });
  if (approve.allowed) actions.push('approve');
  if (reject.allowed) actions.push('reject');
  const base = await evaluateDecision(db, principal, t, r, 'return', now, { stageType });
  if (base.allowed) actions.push('return');
  if (base.allowed && t.allow_abstain) actions.push('abstain');
  if (principal.kind !== 'agent' || principal.can(P.REQUEST_READ, t.site_id))
    actions.push('request-information');
  if (base.allowed && t.allow_delegate && !assignment.onBehalfOf) actions.push('delegate');
  if (canReassign) actions.push('reassign');
  if (principal.kind === 'agent') actions.push('recommend');
  blocked.push(...new Set([...approve.reasons, ...reject.reasons]));
  return { actions, blocked };
}

export async function listTasks(
  db: Queryable,
  q: {
    status?: string;
    scope: 'mine' | 'all';
    site_id?: string;
    request_id?: string;
    overdue?: boolean;
    cursor?: string;
    limit: number;
  },
  principal: Principal,
  now: Date,
) {
  const statuses = csv(q.status ?? (q.scope === 'mine' ? 'pending' : ''));
  // "mine": assigned to me, to a role I hold (live) in the task's plant, or to someone I stand in for
  const mine = sql`(t.assignee_user_id = ${principal.id}
      OR ${principal.id} = ANY(t.candidate_user_ids)
      OR (t.assignee_type = 'role' AND EXISTS (
            SELECT 1 FROM workflow.member_role mr JOIN workflow.member_directory md ON md.id = mr.member_id AND md.status = 'active'
            WHERE mr.user_id = ${principal.id} AND ${roleMatches(sql.raw('mr.role_code'), sql.raw('t.assignee_role_code'))}
              AND (mr.site_id IS NULL OR mr.site_id = t.site_id)))
      OR EXISTS (SELECT 1 FROM workflow.delegation dg WHERE dg.delegate_id = ${principal.id} AND dg.status = 'active'
            AND dg.starts_at <= ${now} AND dg.ends_at > ${now} AND dg.delegator_id = t.assignee_user_id))`;
  const list = await rows<TaskRow>(
    db,
    sql`SELECT t.* FROM workflow.approval_task t WHERE ${where([
      statuses.length ? inList(sql`t.status`, statuses) : null,
      q.scope === 'mine' ? mine : null,
      q.site_id ? sql`t.site_id = ${q.site_id}` : null,
      q.request_id ? sql`t.request_id = ${q.request_id}` : null,
      q.overdue ? sql`t.status = 'pending' AND t.due_at < ${now}` : null,
      cursorWhere(q.cursor, 'created_at', 't.'),
    ])}
    ORDER BY t.created_at DESC, t.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (t) => t.created_at);
  return { items: await taskViews(db, p.items, principal, now), next_cursor: p.next_cursor };
}

export async function taskDetail(
  db: Queryable,
  id: string,
  principal: Principal,
  now: Date,
): Promise<WfTask> {
  const t = await one<TaskRow>(db, sql`SELECT * FROM workflow.approval_task WHERE id = ${id}`);
  if (!t) throw notFound('TASK_NOT_FOUND', 'Approval task not found');
  return (await taskViews(db, [t], principal, now))[0]!;
}

// -- decisions, comments -------------------------------------------------------------------------
export async function decisionsOf(db: Queryable, requestId: string): Promise<WfDecision[]> {
  const list = await rows<{
    id: string;
    task_id: string;
    decision_type: WfDecision['decision_type'];
    decided_by: string;
    actor_kind: string;
    on_behalf_of: string | null;
    target_user_id: string | null;
    comment: string | null;
    reason: string | null;
    attachments: WfDecision['attachments'];
    authority: Record<string, unknown> | null;
    sod_override: Record<string, unknown> | null;
    decided_at: unknown;
  }>(
    db,
    sql`SELECT * FROM workflow.approval_decision WHERE request_id = ${requestId} ORDER BY decided_at, id`,
  );
  const refs = await userRefs(
    db,
    list.flatMap((d) => [d.decided_by, d.on_behalf_of, d.target_user_id]),
  );
  return list.map((d) => ({
    id: d.id,
    task_id: d.task_id,
    decision_type: d.decision_type,
    decided_by: refs(d.decided_by)!,
    actor_kind: d.actor_kind,
    on_behalf_of: refs(d.on_behalf_of),
    target_user: refs(d.target_user_id),
    comment: d.comment,
    reason: d.reason,
    attachments: d.attachments ?? [],
    authority: d.authority,
    sod_override: d.sod_override,
    decided_at: iso(d.decided_at),
  }));
}

export async function commentsOf(db: Queryable, requestId: string): Promise<WfComment[]> {
  const list = await rows<{
    id: string;
    task_id: string | null;
    kind: WfComment['kind'];
    author_id: string;
    author_kind: string;
    body: string;
    created_at: unknown;
  }>(
    db,
    sql`SELECT * FROM workflow.approval_comment WHERE request_id = ${requestId} ORDER BY created_at, id`,
  );
  const refs = await userRefs(
    db,
    list.map((c) => c.author_id),
  );
  return list.map((c) => ({
    id: c.id,
    task_id: c.task_id,
    kind: c.kind,
    author: refs(c.author_id)!,
    author_kind: c.author_kind,
    body: c.body,
    created_at: iso(c.created_at),
  }));
}

// -- escalations ---------------------------------------------------------------------------------
interface EscalationRow {
  id: string;
  escalation_number: string;
  site_id: string;
  policy_id: string | null;
  target_kind: 'approval_task' | 'exception';
  target_id: string;
  request_id: string | null;
  exception_id: string | null;
  level: number;
  status: WfEscalation['status'];
  action: WfEscalation['action'];
  reason: string;
  recipient_user_ids: string[];
  recipient_role_code: string | null;
  triggered_at: unknown;
  acknowledged_by: string | null;
  acknowledged_at: unknown;
  resolved_at: unknown;
  version: number;
  created_at: unknown;
}

export async function escalationViews(db: Queryable, raw: unknown[]): Promise<WfEscalation[]> {
  const list = raw as EscalationRow[];
  if (list.length === 0) return [];
  const refs = await userRefs(
    db,
    list.flatMap((e) => [...e.recipient_user_ids, e.acknowledged_by]),
  );
  const reqIds = [...new Set(list.map((e) => e.request_id).filter((x): x is string => Boolean(x)))];
  const excIds = [
    ...new Set(list.map((e) => e.exception_id).filter((x): x is string => Boolean(x))),
  ];
  const polIds = [...new Set(list.map((e) => e.policy_id).filter((x): x is string => Boolean(x)))];
  const reqs = reqIds.length
    ? await rows<{ id: string; n: string }>(
        db,
        sql`SELECT id, request_number AS n FROM workflow.approval_request WHERE id = ANY(${uuidArray(reqIds)})`,
      )
    : [];
  const excs = excIds.length
    ? await rows<{ id: string; n: string }>(
        db,
        sql`SELECT id, exception_number AS n FROM workflow.operational_exception WHERE id = ANY(${uuidArray(excIds)})`,
      )
    : [];
  const pols = polIds.length
    ? await rows<{ id: string; n: string }>(
        db,
        sql`SELECT id, code AS n FROM workflow.escalation_policy WHERE id = ANY(${uuidArray(polIds)})`,
      )
    : [];
  const name = (l: { id: string; n: string }[], id: string | null) =>
    id ? (l.find((x) => x.id === id)?.n ?? null) : null;
  return list.map((e) => ({
    id: e.id,
    escalation_number: e.escalation_number,
    site_id: e.site_id,
    policy_code: name(pols, e.policy_id),
    target_kind: e.target_kind,
    target_id: e.target_id,
    request_id: e.request_id,
    request_number: name(reqs, e.request_id),
    exception_id: e.exception_id,
    exception_number: name(excs, e.exception_id),
    level: e.level,
    status: e.status,
    action: e.action,
    reason: e.reason,
    recipients: e.recipient_user_ids.map((u) => refs(u)!),
    recipient_role_code: e.recipient_role_code,
    triggered_at: iso(e.triggered_at),
    acknowledged_by: refs(e.acknowledged_by),
    acknowledged_at: isoOrNull(e.acknowledged_at),
    resolved_at: isoOrNull(e.resolved_at),
    version: e.version,
  }));
}

export async function listEscalations(
  db: Queryable,
  q: { status?: string; site_id?: string; target_kind?: string; cursor?: string; limit: number },
) {
  const statuses = csv(q.status);
  const list = await rows<EscalationRow>(
    db,
    sql`SELECT * FROM workflow.escalation e WHERE ${where([
      statuses.length ? inList(sql`e.status`, statuses) : null,
      q.site_id ? sql`e.site_id = ${q.site_id}` : null,
      q.target_kind ? sql`e.target_kind = ${q.target_kind}` : null,
      cursorWhere(q.cursor, 'created_at', 'e.'),
    ])} ORDER BY e.created_at DESC, e.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (e) => e.created_at);
  return { items: await escalationViews(db, p.items), next_cursor: p.next_cursor };
}

// -- timeline ------------------------------------------------------------------------------------
export async function listActivity(
  db: Queryable,
  q: { subject_id?: string; request_id?: string; type?: string; cursor?: string; limit: number },
) {
  const list = await rows<{
    id: string;
    subject_kind: string;
    subject_id: string;
    request_id: string | null;
    activity_type: string;
    actor_id: string | null;
    actor_kind: string;
    on_behalf_of: string | null;
    summary: string;
    details: Record<string, unknown>;
    occurred_at: unknown;
  }>(
    db,
    sql`SELECT * FROM workflow.workflow_activity a WHERE ${where([
      q.subject_id ? sql`(a.subject_id = ${q.subject_id} OR a.request_id = ${q.subject_id})` : null,
      q.request_id ? sql`a.request_id = ${q.request_id}` : null,
      q.type ? sql`a.activity_type LIKE ${`${escapeLike(q.type)}%`}` : null,
      cursorWhere(q.cursor, 'occurred_at', 'a.'),
    ])} ORDER BY a.occurred_at DESC, a.id DESC LIMIT ${q.limit + 1}`,
  );
  const p = page(list, q.limit, (a) => a.occurred_at);
  const refs = await userRefs(
    db,
    p.items.flatMap((a) => [a.actor_id, a.on_behalf_of]),
  );
  const items: WfActivity[] = p.items.map((a) => ({
    id: a.id,
    subject_kind: a.subject_kind,
    subject_id: a.subject_id,
    request_id: a.request_id,
    activity_type: a.activity_type,
    actor: refs(a.actor_id),
    actor_kind: a.actor_kind,
    on_behalf_of: refs(a.on_behalf_of),
    summary: a.summary,
    details: a.details ?? {},
    occurred_at: iso(a.occurred_at),
  }));
  return { items, next_cursor: p.next_cursor };
}
