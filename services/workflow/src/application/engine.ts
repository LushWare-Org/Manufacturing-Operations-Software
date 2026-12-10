/**
 * Workflow engine (plan §6): runs a request's pinned definition version.
 *
 * - Every state change happens in the caller's transaction (command, consumer or job), after the
 *   request row is locked FOR UPDATE: decisions, timers and withdrawals on one request serialize.
 * - Nodes that complete at once (start, condition, split, action, notification, escalation,
 *   exception) are recorded as completed activations and followed; approval / review nodes become
 *   stages with tasks; wait nodes become timers; joins count arriving branches.
 * - Approval never executes the change: the request's outcome is published and the originating
 *   module (or the change-request service) executes it.
 * - A broken definition or unresolvable data fails the instance (recorded, an exception raised)
 *   instead of guessing; it never approves anything on its own. A step guard stops runaway loops.
 */
import { sql } from 'drizzle-orm';
import type {
  WfAssignee,
  WfCondition,
  WfNodeType,
  WfOutcome,
  WfRequestOutcomeData,
  WfStageMode,
  WfTransitionOn,
  WfVersionSettings,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { addMinutes } from '../domain/calendar';
import { evaluate, type Facts } from '../domain/conditions';
import {
  approvalConfig,
  incoming,
  nodeOf,
  normalizeConfig,
  selectTransitions,
  type Graph,
  type GraphNode,
} from '../domain/graph';
import { ACTIVE_REQUEST, WorkflowRecord } from '../domain/record';
import { nextSequential, stageCounters, stageOutcome } from '../domain/stage';
import { one, rows, toDate } from '../infrastructure/sql';
import { delegatesOf } from './authority';
import { conflict, invalid, isUuid, logActivity, siteZone } from './common';
import { usersWithRole } from './directory';
import type { Env } from './events';
import { raiseException, resolveEscalationsOf } from './exception-core';
import { cancelJobs, schedule } from './jobs';
import { notify } from './notifications';
import { onRequestOutcome } from './outcomes';
import { loadPolicy, type Policy } from './policies';
import type { InstanceRow, RequestRow, StageRow, TaskRow } from './types';

const MAX_STEPS = 200;

// -- graph loading -------------------------------------------------------------------------------
const graphCache = new Map<string, Graph>();

/** Nodes and transitions of a version (published versions are immutable: cached). */
export async function loadGraph(db: Queryable, versionId: string): Promise<Graph> {
  const cached = graphCache.get(versionId);
  if (cached) return cached;
  const v = await one<{ status: string }>(
    db,
    sql`SELECT status FROM workflow.workflow_definition_version WHERE id = ${versionId}`,
  );
  const nodes = await rows<{
    node_key: string;
    node_type: WfNodeType;
    name: string | null;
    config: Record<string, unknown>;
    position: { x: number; y: number } | null;
  }>(
    db,
    sql`SELECT node_key, node_type, name, config, position FROM workflow.workflow_node
        WHERE version_id = ${versionId} ORDER BY node_key`,
  );
  const transitions = await rows<{
    from_key: string;
    to_key: string;
    on_outcome: WfTransitionOn | null;
    condition: WfCondition | null;
    priority: number;
  }>(
    db,
    sql`SELECT from_key, to_key, on_outcome, condition, priority FROM workflow.workflow_transition
        WHERE version_id = ${versionId} ORDER BY priority, to_key`,
  );
  const graph: Graph = {
    nodes: nodes.map((n) => ({
      key: n.node_key,
      type: n.node_type,
      name: n.name,
      config: normalizeConfig(n.node_type, n.config).config,
      position: n.position,
    })),
    transitions: transitions.map((t) => ({
      from: t.from_key,
      to: t.to_key,
      on: t.on_outcome,
      condition: t.condition,
      priority: t.priority,
    })),
  };
  if (v?.status !== 'draft') graphCache.set(versionId, graph);
  return graph;
}

export async function versionSettings(
  db: Queryable,
  versionId: string,
): Promise<WfVersionSettings> {
  const v = await one<{ settings: WfVersionSettings }>(
    db,
    sql`SELECT settings FROM workflow.workflow_definition_version WHERE id = ${versionId}`,
  );
  return {
    default_due_hours: 48,
    require_execution: false,
    allow_withdraw: true,
    ...(v?.settings ?? {}),
  };
}

export const factsOf = (r: RequestRow): Facts => ({
  amount: r.amount,
  currency: r.currency,
  priority: r.priority,
  category: r.category,
  request_type: r.request_type,
  emergency: r.emergency,
  site_id: r.site_id,
  source_module: r.source_module,
  source_type: r.source_type,
  department_id: r.department_id,
  requester_kind: r.requester_kind,
  context: r.context ?? {},
});

// -- records -------------------------------------------------------------------------------------
export const requestRecord = (
  r: { id: string; tenant_id: string; version?: number },
  created = false,
) => WorkflowRecord.of('ApprovalRequest', 'approval_request', r, { created });
export const instanceRecord = (
  r: { id: string; tenant_id: string; version?: number },
  created = false,
) => WorkflowRecord.of('WorkflowInstance', 'instance', r, { created });
export const taskRecord = (
  r: { id: string; tenant_id: string; version?: number },
  created = false,
) => WorkflowRecord.of('ApprovalTask', 'approval_task', r, { created });

export function outcomeData(
  r: RequestRow,
  outcome: WfOutcome | 'returned',
  reason: string | null,
  at: Date,
  decidedBy: string | null = null,
): WfRequestOutcomeData {
  return {
    request_id: r.id,
    request_number: r.request_number,
    site_id: r.site_id,
    source_module: r.source_module,
    source_type: r.source_type,
    source_id: r.source_id,
    source_reference: r.source_reference,
    source_request_key: r.source_request_key,
    category: r.category,
    request_type: r.request_type,
    outcome,
    reason,
    decided_by: decidedBy,
    decided_at: at.toISOString(),
    execution_required: r.execution_required,
  };
}

export async function loadRequest(
  db: Queryable,
  id: string,
  lock = false,
): Promise<RequestRow | null> {
  return one<RequestRow>(
    db,
    sql`SELECT * FROM workflow.approval_request WHERE id = ${id} ${lock ? sql`FOR UPDATE` : sql``}`,
  );
}

async function updateRequest(
  env: Env,
  id: string,
  set: ReturnType<typeof sql>,
): Promise<RequestRow> {
  const r = await one<RequestRow>(
    env.tx,
    sql`UPDATE workflow.approval_request SET ${set}, version = version + 1, updated_at = ${env.now},
          updated_by = ${env.userId}
        WHERE id = ${id} RETURNING *`,
  );
  return r!;
}

// -- definition selection ------------------------------------------------------------------------
export interface Selected {
  definition_id: string;
  version_id: string;
  code: string;
}

/**
 * The definition a request runs: the named one, else the best active match by category — plant
 * specific before organization-wide, a subject (request type) match before a generic one — whose
 * trigger conditions hold. Only published versions run.
 */
export async function selectDefinition(
  db: Queryable,
  r: RequestRow,
  code: string | null | undefined,
): Promise<Selected> {
  if (code) {
    const d = await one<{
      id: string;
      code: string;
      status: string;
      current_version_id: string | null;
      site_id: string | null;
    }>(
      db,
      sql`SELECT id, code, status, current_version_id, site_id FROM workflow.workflow_definition WHERE code = ${code}`,
    );
    if (!d)
      throw invalid('DEFINITION_NOT_FOUND', `Workflow ${code} does not exist`, 'definition_code');
    if (d.status !== 'active' || !d.current_version_id) {
      throw conflict(
        'DEFINITION_INACTIVE',
        `Workflow ${code} is not active or has no published version`,
      );
    }
    if (d.site_id && d.site_id !== r.site_id) {
      throw invalid(
        'DEFINITION_OTHER_PLANT',
        `Workflow ${code} belongs to another plant`,
        'definition_code',
      );
    }
    return { definition_id: d.id, version_id: d.current_version_id, code: d.code };
  }
  const candidates = await rows<{
    id: string;
    code: string;
    current_version_id: string;
    trigger_conditions: WfCondition | null;
  }>(
    db,
    sql`SELECT d.id, d.code, d.current_version_id, v.trigger_conditions
        FROM workflow.workflow_definition d
        JOIN workflow.workflow_definition_version v ON v.id = d.current_version_id
        WHERE d.status = 'active' AND d.category = ${r.category}
          AND (d.site_id IS NULL OR d.site_id = ${r.site_id})
          AND (d.subject_type IS NULL OR d.subject_type = ${r.request_type})
        ORDER BY (d.site_id IS NULL), (d.subject_type IS NULL), d.code`,
  );
  const facts = factsOf(r);
  const hit = candidates.find(
    (c) => !c.trigger_conditions || evaluate(c.trigger_conditions, facts),
  );
  if (!hit) {
    throw conflict(
      'NO_WORKFLOW',
      `No active workflow matches a ${r.category.replace(/_/g, ' ')} request of type ${r.request_type}`,
      { category: r.category, request_type: r.request_type },
    );
  }
  return { definition_id: hit.id, version_id: hit.current_version_id, code: hit.code };
}

// -- run context ---------------------------------------------------------------------------------
class EngineFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly nodeKey: string | null = null,
  ) {
    super(message);
  }
}

interface Run {
  env: Env;
  request: RequestRow;
  instance: InstanceRow;
  graph: Graph;
  settings: WfVersionSettings;
  facts: Facts;
  steps: number;
  finished: boolean;
  current: string | null;
}

async function runOf(env: Env, request: RequestRow, instance: InstanceRow): Promise<Run> {
  return {
    env,
    request,
    instance,
    graph: await loadGraph(env.tx, instance.version_id),
    settings: await versionSettings(env.tx, instance.version_id),
    facts: factsOf(request),
    steps: 0,
    finished: false,
    current: null,
  };
}

async function loadInstance(db: Queryable, id: string): Promise<InstanceRow> {
  const i = await one<InstanceRow>(
    db,
    sql`SELECT * FROM workflow.workflow_instance WHERE id = ${id} FOR UPDATE`,
  );
  if (!i) throw new Error(`workflow instance ${id} not found`);
  return i;
}

/** Follow the given node keys until every branch waits or the instance finishes. */
async function drive(run: Run, keys: string[]): Promise<void> {
  const queue = [...keys];
  try {
    while (queue.length > 0 && !run.finished) {
      run.steps += 1;
      if (run.steps > MAX_STEPS) {
        throw new EngineFailure(
          'STEP_LIMIT',
          `The workflow exceeded ${MAX_STEPS} steps without waiting`,
          run.current,
        );
      }
      const key = queue.shift()!;
      run.current = key;
      const node = nodeOf(run.graph, key);
      if (!node) throw new EngineFailure('UNKNOWN_NODE', `Node ${key} does not exist`, key);
      queue.push(...(await enter(run, node)));
    }
    if (!run.finished) await settleInstanceStatus(run);
  } catch (error) {
    if (!(error instanceof EngineFailure)) throw error;
    await failInstance(run, error);
  }
}

async function settleInstanceStatus(run: Run) {
  const active = await rows<{ node_type: string }>(
    run.env.tx,
    sql`SELECT node_type FROM workflow.workflow_instance_node WHERE instance_id = ${run.instance.id} AND status = 'active'`,
  );
  if (active.length === 0) {
    throw new EngineFailure(
      'NO_ACTIVE_STEP',
      'The workflow stopped without reaching an end',
      run.current,
    );
  }
  const status = active.every((a) => a.node_type === 'wait') ? 'waiting' : 'running';
  if (status !== run.instance.status) {
    await run.env.tx.execute(sql`
      UPDATE workflow.workflow_instance SET status = ${status}, version = version + 1, updated_at = ${run.env.now}
      WHERE id = ${run.instance.id}`);
    run.instance.status = status;
  }
}

async function recordNode(
  run: Run,
  node: GraphNode,
  status: 'active' | 'completed',
  extra: {
    outcome?: string | null;
    mode?: WfStageMode | null;
    min?: number | null;
    due?: Date | null;
    details?: Record<string, unknown>;
    arrivals?: number;
  } = {},
): Promise<StageRow> {
  const row = await one<StageRow>(
    run.env.tx,
    sql`INSERT INTO workflow.workflow_instance_node (id, tenant_id, site_id, instance_id, round, node_key, node_type, name,
          status, outcome, mode, min_approvals, branch_arrivals, entered_at, completed_at, due_at, details)
        VALUES (${uuid7()}, ${run.env.tenantId}, ${run.request.site_id}, ${run.instance.id}, ${run.instance.round},
          ${node.key}, ${node.type}, ${node.name}, ${status}, ${extra.outcome ?? null}, ${extra.mode ?? null},
          ${extra.min ?? null}, ${extra.arrivals ?? 0}, ${run.env.now}, ${status === 'completed' ? run.env.now : null},
          ${extra.due ?? null}, ${JSON.stringify(extra.details ?? {})}::jsonb)
        RETURNING *`,
  );
  return row!;
}

const targets = (run: Run, node: GraphNode, outcome: string | null) =>
  selectTransitions(run.graph, node, outcome, run.facts).map((t) => t.to);

/** Enter a node; returns the keys to continue with (empty = this branch waits or ended). */
async function enter(run: Run, node: GraphNode): Promise<string[]> {
  const env = run.env;
  switch (node.type) {
    case 'start':
    case 'parallel_split':
      await recordNode(run, node, 'completed', { outcome: 'completed' });
      return targets(run, node, null);
    case 'condition': {
      const next = targets(run, node, null);
      if (next.length === 0) {
        throw new EngineFailure(
          'NO_MATCHING_BRANCH',
          `No branch of ${node.name ?? node.key} matches and there is no default`,
          node.key,
        );
      }
      await recordNode(run, node, 'completed', {
        outcome: 'completed',
        details: { chosen: next[0] },
      });
      return next;
    }
    case 'parallel_join': {
      const required = incoming(run.graph, node.key).length;
      const open = await one<StageRow>(
        env.tx,
        sql`SELECT * FROM workflow.workflow_instance_node
            WHERE instance_id = ${run.instance.id} AND node_key = ${node.key} AND status = 'active' FOR UPDATE`,
      );
      const arrivals = (open?.branch_arrivals ?? 0) + 1;
      if (arrivals < required) {
        if (open) {
          await env.tx.execute(
            sql`UPDATE workflow.workflow_instance_node SET branch_arrivals = ${arrivals} WHERE id = ${open.id}`,
          );
        } else {
          await recordNode(run, node, 'active', { arrivals });
        }
        return [];
      }
      if (open) {
        await env.tx.execute(sql`
          UPDATE workflow.workflow_instance_node SET branch_arrivals = ${arrivals}, status = 'completed',
            outcome = 'completed', completed_at = ${env.now}
          WHERE id = ${open.id}`);
      } else {
        await recordNode(run, node, 'completed', { outcome: 'completed', arrivals });
      }
      return targets(run, node, null);
    }
    case 'action':
      await runAction(run, node);
      await recordNode(run, node, 'completed', { outcome: 'completed' });
      return targets(run, node, null);
    case 'notification': {
      const cfg = node.config as { recipients: WfAssignee[]; message: string };
      const people = await resolvePeople(run, cfg.recipients);
      await notify(env, {
        recipients: people,
        type: 'workflow.request.notification',
        title: `${run.request.request_number}: ${cfg.message}`.slice(0, 200),
        body: run.request.title,
        subject_kind: 'request',
        subject_id: run.request.id,
        site_id: run.request.site_id,
      });
      await recordNode(run, node, 'completed', {
        outcome: 'completed',
        details: { recipients: people.length },
      });
      return targets(run, node, null);
    }
    case 'escalation': {
      const cfg = node.config as { role_code: string; message: string };
      const people = await usersWithRole(env.tx, cfg.role_code, run.request.site_id);
      await notify(env, {
        recipients: people,
        type: 'workflow.request.escalated',
        title: `${run.request.request_number} escalated: ${cfg.message}`.slice(0, 200),
        body: run.request.title,
        subject_kind: 'request',
        subject_id: run.request.id,
        site_id: run.request.site_id,
      });
      const level = run.request.escalation_level + 1;
      run.request = await updateRequest(env, run.request.id, sql`escalation_level = ${level}`);
      env.sink(
        requestRecord(run.request).event(
          'escalated',
          env.now,
          {
            request_id: run.request.id,
            request_number: run.request.request_number,
            level,
            role_code: cfg.role_code,
            reason: cfg.message,
          },
          run.request.site_id,
        ),
      );
      await recordNode(run, node, 'completed', {
        outcome: 'completed',
        details: { role_code: cfg.role_code },
      });
      await logActivity(
        env,
        activity(run, 'request.escalated', `Escalated to ${cfg.role_code}: ${cfg.message}`),
      );
      return targets(run, node, null);
    }
    case 'exception': {
      const cfg = node.config as {
        type_code: string;
        severity: 'critical' | 'high' | 'medium' | 'low';
        title: string;
      };
      const raised = await raiseException(env, {
        site_id: run.request.site_id,
        type_code: cfg.type_code,
        title: `${cfg.title} (${run.request.request_number})`,
        description: run.request.title,
        severity: cfg.severity,
        source_module: 'workflow',
        source_type: 'approval_request',
        source_id: run.request.id,
        source_reference: run.request.request_number,
        dedupe_key: `request:${run.request.id}:${node.key}:${run.instance.round}`,
        status: 'detected',
        link: {
          link_type: 'approval_request',
          target_id: run.request.id,
          target_reference: run.request.request_number,
          target_module: 'workflow',
        },
      });
      await recordNode(run, node, 'completed', {
        outcome: 'completed',
        details: { exception_id: raised.id },
      });
      return targets(run, node, null);
    }
    case 'wait': {
      const minutes = Number((node.config as { minutes: number }).minutes);
      const due = new Date(env.now.getTime() + minutes * 60_000);
      const row = await recordNode(run, node, 'active', { due });
      await schedule(
        env,
        'wait_timer',
        row.id,
        due,
        { instance_id: run.instance.id },
        `wait:${row.id}`,
      );
      return [];
    }
    case 'approval':
    case 'review':
      await activateStage(run, node);
      return [];
    case 'end': {
      const outcome = (node.config as { outcome?: string }).outcome ?? 'approved';
      await recordNode(run, node, 'completed', { outcome });
      if (outcome === 'rejected') {
        // The rejection that led here gives the request its reason.
        const d = await one<{ reason: string | null; comment: string | null }>(
          run.env.tx,
          sql`SELECT d.reason, d.comment FROM workflow.approval_decision d
              JOIN workflow.approval_task t ON t.id = d.task_id
              WHERE t.instance_id = ${run.instance.id} AND d.decision_type = 'reject'
              ORDER BY d.decided_at DESC LIMIT 1`,
        );
        await finish(run, 'rejected', d?.reason ?? d?.comment ?? null);
      } else {
        await finish(run, outcome === 'cancelled' ? 'cancelled' : 'approved', null);
      }
      return [];
    }
  }
}

async function runAction(run: Run, node: GraphNode) {
  const cfg = node.config as { action: string; priority?: string; signal?: string };
  const env = run.env;
  if (cfg.action === 'set_priority' && cfg.priority) {
    run.request = await updateRequest(env, run.request.id, sql`priority = ${cfg.priority}`);
    run.facts = factsOf(run.request);
  } else if (cfg.action === 'require_execution') {
    run.request = await updateRequest(env, run.request.id, sql`execution_required = true`);
  } else if (cfg.action === 'emit_signal' && cfg.signal) {
    env.sink(
      instanceRecord(run.instance).event(
        'signal',
        env.now,
        {
          instance_id: run.instance.id,
          request_id: run.request.id,
          request_number: run.request.request_number,
          signal: cfg.signal,
          source_module: run.request.source_module,
          source_id: run.request.source_id,
        },
        run.request.site_id,
      ),
    );
  }
}

const activity = (
  run: Run,
  type: string,
  summary: string,
  details: Record<string, unknown> = {},
) => ({
  site_id: run.request.site_id,
  subject_kind: 'request' as const,
  subject_id: run.request.id,
  request_id: run.request.id,
  activity_type: type,
  summary,
  details: { round: run.instance.round, ...details },
});

// -- people --------------------------------------------------------------------------------------
async function resolvePeople(run: Run, assignees: readonly WfAssignee[]): Promise<string[]> {
  const out: string[] = [];
  for (const a of assignees) {
    if (a.type === 'user') out.push(a.user_id);
    else if (a.type === 'requester') out.push(run.request.requester_id);
    else if (a.type === 'context_user') {
      const v = contextValue(run.request.context, a.field);
      if (isUuid(v)) out.push(v);
    } else
      out.push(
        ...(await usersWithRole(run.env.tx, a.role_code, run.request.site_id, a.scope ?? 'site')),
      );
  }
  return [...new Set(out)];
}

function contextValue(context: Record<string, unknown>, field: string): unknown {
  let v: unknown = context;
  for (const part of field.replace(/^context\./, '').split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    v = (v as Record<string, unknown>)[part];
  }
  return v;
}

interface Slot {
  type: 'user' | 'role';
  user_id: string | null;
  role_code: string | null;
  candidates: string[];
}

/**
 * Tasks of a stage. A role assignee is one shared task (any holder may decide) in 'any' and
 * 'sequential' stages, and one task per holder in 'all' and 'threshold' stages (each must count).
 */
async function slotsOf(
  run: Run,
  mode: WfStageMode,
  assignees: readonly WfAssignee[],
): Promise<Slot[]> {
  const slots: Slot[] = [];
  const seen = new Set<string>();
  const addUser = (id: string, role: string | null = null) => {
    if (seen.has(`u:${id}`)) return;
    seen.add(`u:${id}`);
    slots.push({ type: 'user', user_id: id, role_code: role, candidates: [id] });
  };
  for (const a of assignees) {
    if (a.type === 'user') addUser(a.user_id);
    else if (a.type === 'requester') addUser(run.request.requester_id);
    else if (a.type === 'context_user') {
      const v = contextValue(run.request.context, a.field);
      if (!isUuid(v)) {
        throw new EngineFailure(
          'ASSIGNEE_UNRESOLVED',
          `${a.field} does not name a user`,
          run.current,
        );
      }
      addUser(v);
    } else {
      const holders = await usersWithRole(
        run.env.tx,
        a.role_code,
        run.request.site_id,
        a.scope ?? 'site',
      );
      if ((mode === 'all' || mode === 'threshold') && holders.length > 0) {
        for (const h of holders) addUser(h, a.role_code);
      } else if (!seen.has(`r:${a.role_code}`)) {
        seen.add(`r:${a.role_code}`);
        slots.push({ type: 'role', user_id: null, role_code: a.role_code, candidates: holders });
      }
    }
  }
  return slots;
}

// -- stages and tasks ----------------------------------------------------------------------------
async function activateStage(run: Run, node: GraphNode) {
  const env = run.env;
  const cfg = approvalConfig(node);
  const mode: WfStageMode = cfg.mode ?? 'any';
  const policyCode = cfg.escalation_policy ?? run.settings.escalation_policy ?? null;
  const policy = await loadPolicy(env.tx, policyCode);
  const tz = await siteZone(env.tx, run.request.site_id);
  const due = stageDue(run, cfg.due_hours, policy, tz);
  const slots = await slotsOf(run, mode, cfg.assignees);
  if (slots.length === 0)
    throw new EngineFailure('NO_APPROVERS', `${node.name ?? node.key} has no approvers`, node.key);
  const needed = mode === 'threshold' ? (cfg.min_approvals ?? 1) : null;
  if (needed !== null && slots.length < needed) {
    throw new EngineFailure(
      'UNREACHABLE_THRESHOLD',
      `${node.name ?? node.key} needs ${needed} approvals but only ${slots.length} approvers resolve`,
      node.key,
    );
  }
  const stage = await recordNode(run, node, 'active', {
    mode,
    min: needed,
    due,
    details: { escalation_policy: policy?.code ?? null, approvers: slots.length },
  });
  const delegates = await delegatesOf(
    env.tx,
    slots.flatMap((s) => s.candidates),
    run.request,
    env.now,
  );
  let sequence = 0;
  for (const s of slots) {
    sequence += 1;
    const candidates = [
      ...new Set([...s.candidates, ...s.candidates.flatMap((c) => delegates.get(c) ?? [])]),
    ];
    const pending = mode !== 'sequential' || sequence === 1;
    const task = await insertTask(env, {
      request: run.request,
      instance: run.instance,
      stage,
      node,
      sequence,
      slot: { ...s, candidates },
      status: pending ? 'pending' : 'waiting',
      due: pending ? due : null,
    });
    if (pending) await afterActivate(env, run.request, task, policy, tz);
  }
  await logActivity(
    env,
    activity(
      run,
      'stage.entered',
      `Step "${node.name ?? node.key}" started (${slots.length} approver${slots.length === 1 ? '' : 's'}, ${mode})`,
      {
        node_key: node.key,
      },
    ),
  );
}

function stageDue(run: Run, dueHours: number | undefined, policy: Policy | null, tz: string): Date {
  const hours =
    dueHours ?? (policy ? policy.response_minutes / 60 : run.settings.default_due_hours);
  let due = addMinutes(run.env.now, Math.round(hours * 60), policy, tz);
  const requestDue = run.request.due_at ? toDate(run.request.due_at) : null;
  if (requestDue && requestDue > run.env.now && requestDue < due) due = requestDue;
  return due;
}

export async function insertTask(
  env: Env,
  t: {
    request: RequestRow;
    instance: { id: string };
    stage: StageRow;
    node?: GraphNode | null;
    sequence: number;
    slot: Slot;
    status: 'pending' | 'waiting';
    due: Date | null;
    delegatedFrom?: string | null;
    delegationId?: string | null;
    replaces?: TaskRow | null;
  },
): Promise<TaskRow> {
  const base = t.replaces;
  const cfg = t.node ? approvalConfig(t.node) : null;
  const row = await one<TaskRow>(
    env.tx,
    sql`INSERT INTO workflow.approval_task (id, tenant_id, site_id, request_id, instance_id, instance_node_id, stage_key,
          stage_name, sequence, assignee_type, assignee_user_id, assignee_role_code, candidate_user_ids,
          delegated_from_user_id, delegation_id, replaces_task_id, required_permission, authority_category,
          allow_abstain, allow_bulk, allow_delegate, instructions, status, due_at, version, created_at, updated_at,
          created_by, updated_by)
        VALUES (${uuid7()}, ${env.tenantId}, ${t.request.site_id}, ${t.request.id}, ${t.instance.id}, ${t.stage.id},
          ${t.stage.node_key}, ${t.stage.name ?? t.stage.node_key}, ${t.sequence}, ${t.slot.type}, ${t.slot.user_id},
          ${t.slot.role_code}, ${`{${t.slot.candidates.join(',')}}`}::uuid[], ${t.delegatedFrom ?? null},
          ${t.delegationId ?? null}, ${base?.id ?? null},
          ${base ? base.required_permission : (cfg?.required_permission ?? null)},
          ${base ? base.authority_category : (cfg?.authority_category ?? null)},
          ${base ? base.allow_abstain : (cfg?.allow_abstain ?? false)},
          ${base ? base.allow_bulk : (cfg?.allow_bulk ?? false)},
          ${base ? base.allow_delegate : (cfg?.allow_delegate ?? true)},
          ${base ? base.instructions : (cfg?.instructions ?? null)},
          ${t.status}, ${t.due}, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
        RETURNING *`,
  );
  return row!;
}

/** A task became pending: timers, the assigned event and the approvers' notifications. */
export async function afterActivate(
  env: Env,
  request: RequestRow,
  task: TaskRow,
  policy: Policy | null,
  tz?: string,
) {
  if (task.due_at) {
    const due = toDate(task.due_at);
    await schedule(env, 'task_due', task.id, due, { level: 1 }, `task_due:${task.id}:1`);
    if (policy?.reminder_minutes) {
      const remindAt = new Date(due.getTime() - policy.reminder_minutes * 60_000);
      if (remindAt > env.now) {
        await schedule(env, 'task_reminder', task.id, remindAt, {}, `task_reminder:${task.id}`);
      }
    }
  }
  void tz;
  env.sink(
    taskRecord(task, true)
      .event(
        'assigned',
        env.now,
        {
          task_id: task.id,
          request_id: request.id,
          request_number: request.request_number,
          site_id: request.site_id,
          stage_key: task.stage_key,
          stage_name: task.stage_name,
          assignee_type: task.assignee_type,
          assignee_user_id: task.assignee_user_id,
          assignee_role_code: task.assignee_role_code,
          candidate_user_ids: task.candidate_user_ids,
          due_at: task.due_at ? toDate(task.due_at).toISOString() : null,
        },
        request.site_id,
      )
      .transition('assign', null, 'pending', env.now),
  );
  await notify(env, {
    recipients: task.assignee_user_id
      ? [task.assignee_user_id, ...task.candidate_user_ids]
      : task.candidate_user_ids,
    type: 'workflow.task.assigned',
    title: `Approval needed: ${request.request_number} ${request.title}`.slice(0, 200),
    body: `Step: ${task.stage_name}${task.instructions ? `\n${task.instructions}` : ''}`,
    subject_kind: 'task',
    subject_id: task.id,
    site_id: request.site_id,
  });
  if (task.assignee_type === 'role' && task.candidate_user_ids.length === 0) {
    // nobody holds the role here: tell the workflow administrators instead of waiting silently
    const admins = await usersWithRole(env.tx, 'workflow_administrator', request.site_id);
    await notify(env, {
      recipients: admins,
      type: 'workflow.task.unassigned',
      title: `No approver holds ${task.assignee_role_code} for ${request.request_number}`,
      body: `Step "${task.stage_name}" waits for someone with the role, a delegation or a reassignment.`,
      subject_kind: 'task',
      subject_id: task.id,
      site_id: request.site_id,
    });
    await logActivity(env, {
      site_id: request.site_id,
      subject_kind: 'task',
      subject_id: task.id,
      request_id: request.id,
      activity_type: 'task.unassigned',
      summary: `Nobody holds role ${task.assignee_role_code} for step "${task.stage_name}"`,
    });
  }
}

/** Cancel the open tasks (and timers, escalations) of a stage or a whole instance. */
async function cancelOpenTasks(env: Env, filter: { stageId?: string; instanceId?: string }) {
  const list = await rows<TaskRow>(
    env.tx,
    sql`UPDATE workflow.approval_task SET status = 'cancelled', version = version + 1, updated_at = ${env.now},
          updated_by = ${env.userId}
        WHERE status IN ('waiting', 'pending')
          ${filter.stageId ? sql`AND instance_node_id = ${filter.stageId}` : sql``}
          ${filter.instanceId ? sql`AND instance_id = ${filter.instanceId}` : sql``}
        RETURNING *`,
  );
  for (const t of list) {
    await cancelJobs(env.tx, t.id);
    await resolveEscalationsOf(env, t.id, 'cancelled');
    env.sink(taskRecord(t).transition('cancel', 'pending', 'cancelled', env.now));
  }
  return list;
}

/**
 * Re-evaluate a stage after one of its tasks changed (decided, expired, replaced). Completes the
 * stage and moves on when its rule is met; activates the next approver of a sequential stage.
 */
export async function settleStage(
  env: Env,
  request: RequestRow,
  stageId: string,
): Promise<RequestRow> {
  const stage = await one<StageRow>(
    env.tx,
    sql`SELECT * FROM workflow.workflow_instance_node WHERE id = ${stageId} FOR UPDATE`,
  );
  if (!stage || stage.status !== 'active') return request;
  const tasks = await rows<TaskRow>(
    env.tx,
    sql`SELECT * FROM workflow.approval_task WHERE instance_node_id = ${stageId} ORDER BY sequence, created_at`,
  );
  const counters = stageCounters(tasks);
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance_node SET approvals = ${counters.approvals}, rejections = ${counters.rejections}
    WHERE id = ${stageId}`);
  const outcome = stageOutcome(stage.mode ?? 'any', stage.min_approvals, tasks);
  const instance = await loadInstance(env.tx, stage.instance_id);
  const run = await runOf(env, request, instance);
  if (!outcome) {
    if (stage.mode === 'sequential') {
      const next = nextSequential(tasks);
      if (next) {
        const node = nodeOf(run.graph, stage.node_key);
        const policy = await loadPolicy(
          env.tx,
          (stage.details.escalation_policy as string | null) ?? null,
        );
        const tz = await siteZone(env.tx, request.site_id);
        const due = stageDue(run, node ? approvalConfig(node).due_hours : undefined, policy, tz);
        const activated = await one<TaskRow>(
          env.tx,
          sql`UPDATE workflow.approval_task SET status = 'pending', due_at = ${due}, version = version + 1,
                updated_at = ${env.now}
              WHERE id = ${next.id} RETURNING *`,
        );
        await afterActivate(env, request, activated!, policy, tz);
      }
    }
    return refreshRequestStatus(env, run.request);
  }
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance_node SET status = 'completed', outcome = ${outcome}, completed_at = ${env.now}
    WHERE id = ${stageId}`);
  await cancelOpenTasks(env, { stageId });
  const expiredOnly =
    outcome === 'rejected' &&
    counters.rejections === 0 &&
    tasks.some((t) => t.status === 'expired');
  await logActivity(
    env,
    activity(
      run,
      'stage.completed',
      `Step "${stage.name ?? stage.node_key}" ${expiredOnly ? 'expired' : outcome}`,
      {
        node_key: stage.node_key,
        outcome,
      },
    ),
  );
  if (expiredOnly) {
    await finish(run, 'expired', 'No decision before the final escalation');
    return run.request;
  }
  const node = nodeOf(run.graph, stage.node_key);
  const next = node ? targets(run, node, outcome) : [];
  if (next.length > 0) {
    await drive(run, next);
  } else if (outcome === 'rejected') {
    await finish(run, 'rejected', await lastReason(env, stageId, 'reject'));
  } else if (outcome === 'returned') {
    await returnRequest(run, await lastReason(env, stageId, 'return'));
  } else {
    await failInstance(
      run,
      new EngineFailure(
        'NO_TRANSITION',
        `No transition after "${stage.name ?? stage.node_key}" was ${outcome}`,
        stage.node_key,
      ),
    );
  }
  if (!run.finished && ACTIVE_REQUEST.includes(run.request.status)) {
    return refreshRequestStatus(env, run.request);
  }
  return run.request;
}

/** Who made the latest decision of a type in an instance (the final decider of its outcome). */
async function lastDecider(env: Env, instanceId: string, decision: string): Promise<string | null> {
  const d = await one<{ decided_by: string }>(
    env.tx,
    sql`SELECT d.decided_by FROM workflow.approval_decision d
        WHERE d.instance_id = ${instanceId} AND d.decision_type = ${decision}
        ORDER BY d.decided_at DESC, d.id DESC LIMIT 1`,
  );
  return d?.decided_by ?? null;
}

async function lastReason(env: Env, stageId: string, decision: string): Promise<string | null> {
  const d = await one<{ reason: string | null; comment: string | null }>(
    env.tx,
    sql`SELECT d.reason, d.comment FROM workflow.approval_decision d
        JOIN workflow.approval_task t ON t.id = d.task_id
        WHERE t.instance_node_id = ${stageId} AND d.decision_type = ${decision}
        ORDER BY d.decided_at DESC LIMIT 1`,
  );
  return d?.reason ?? d?.comment ?? null;
}

/** pending → in_progress after the first decision; escalated while an escalation is active. */
export async function refreshRequestStatus(env: Env, r: RequestRow): Promise<RequestRow> {
  const fresh = (await loadRequest(env.tx, r.id))!;
  if (!ACTIVE_REQUEST.includes(fresh.status)) return fresh;
  const escalated = await one(
    env.tx,
    sql`SELECT 1 FROM workflow.escalation WHERE request_id = ${r.id} AND status IN ('active', 'acknowledged') LIMIT 1`,
  );
  const decided = await one(
    env.tx,
    sql`SELECT 1 FROM workflow.approval_decision WHERE request_id = ${r.id}
          AND decision_type IN ('approve', 'reject', 'return', 'abstain') LIMIT 1`,
  );
  const status = escalated ? 'escalated' : decided ? 'in_progress' : 'pending';
  if (status === fresh.status) return fresh;
  const updated = await updateRequest(env, r.id, sql`status = ${status}`);
  env.sink(requestRecord(updated).transition('progress', fresh.status, status, env.now));
  return updated;
}

// -- ends ----------------------------------------------------------------------------------------
async function closeActive(run: Run) {
  await run.env.tx.execute(sql`
    UPDATE workflow.workflow_instance_node SET status = 'cancelled', completed_at = ${run.env.now}
    WHERE instance_id = ${run.instance.id} AND status = 'active'`);
  await cancelOpenTasks(run.env, { instanceId: run.instance.id });
  await run.env.tx.execute(sql`
    UPDATE workflow.workflow_job SET status = 'cancelled', completed_at = ${run.env.now}
    WHERE status = 'pending' AND job_type = 'wait_timer' AND payload->>'instance_id' = ${run.instance.id}`);
}

async function finish(
  run: Run,
  outcome: 'approved' | 'rejected' | 'expired' | 'cancelled',
  reason: string | null,
) {
  const env = run.env;
  run.finished = true;
  await closeActive(run);
  const instanceStatus = outcome === 'cancelled' ? 'cancelled' : 'completed';
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance SET status = ${instanceStatus}, completed_at = ${env.now}, version = version + 1,
      updated_at = ${env.now}
    WHERE id = ${run.instance.id}`);
  const before = run.request.status;
  const execution =
    outcome === 'approved' && run.request.execution_required ? 'pending' : 'not_required';
  const decidedBy =
    outcome === 'approved' || outcome === 'rejected'
      ? await lastDecider(env, run.instance.id, outcome === 'approved' ? 'approve' : 'reject')
      : null;
  run.request = await updateRequest(
    env,
    run.request.id,
    sql`status = ${outcome}, outcome = ${outcome}, outcome_at = ${env.now}, outcome_reason = ${reason},
        execution_status = ${execution}`,
  );
  env.sink(
    requestRecord(run.request)
      .event(
        outcome,
        env.now,
        outcomeData(run.request, outcome, reason, env.now, decidedBy),
        run.request.site_id,
      )
      .transition(
        outcome === 'approved'
          ? 'approve'
          : outcome === 'rejected'
            ? 'reject'
            : outcome === 'expired'
              ? 'expire'
              : 'cancel',
        before,
        outcome,
        env.now,
        reason,
      ),
  );
  env.sink(
    instanceRecord(run.instance).event(
      instanceStatus,
      env.now,
      {
        instance_id: run.instance.id,
        request_id: run.request.id,
        outcome,
        round: run.instance.round,
      },
      run.request.site_id,
    ),
  );
  await logActivity(
    env,
    activity(
      run,
      `request.${outcome}`,
      `${run.request.request_number} ${outcome}${reason ? `: ${reason}` : ''}`,
    ),
  );
  await notify(env, {
    recipients: [run.request.requester_id],
    type: `workflow.request.${outcome}`,
    title: `${run.request.request_number} ${outcome}: ${run.request.title}`.slice(0, 200),
    body: reason,
    subject_kind: 'request',
    subject_id: run.request.id,
    site_id: run.request.site_id,
  });
  await onRequestOutcome(env, run.request, outcome, reason);
}

async function returnRequest(run: Run, reason: string | null) {
  const env = run.env;
  run.finished = true;
  await closeActive(run);
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance SET status = 'waiting', version = version + 1, updated_at = ${env.now}
    WHERE id = ${run.instance.id}`);
  const before = run.request.status;
  run.request = await updateRequest(
    env,
    run.request.id,
    sql`status = 'returned', outcome_reason = ${reason}`,
  );
  env.sink(
    requestRecord(run.request)
      .event(
        'returned',
        env.now,
        outcomeData(
          run.request,
          'returned',
          reason,
          env.now,
          await lastDecider(env, run.instance.id, 'return'),
        ),
        run.request.site_id,
      )
      .transition('return', before, 'returned', env.now, reason),
  );
  await logActivity(
    env,
    activity(
      run,
      'request.returned',
      `${run.request.request_number} returned for rework${reason ? `: ${reason}` : ''}`,
    ),
  );
  await notify(env, {
    recipients: [run.request.requester_id],
    type: 'workflow.request.returned',
    title: `${run.request.request_number} returned: ${run.request.title}`.slice(0, 200),
    body: reason,
    subject_kind: 'request',
    subject_id: run.request.id,
    site_id: run.request.site_id,
  });
  await onRequestOutcome(env, run.request, 'returned', reason);
}

async function failInstance(run: Run, error: EngineFailure) {
  const env = run.env;
  run.finished = true;
  const detail = {
    code: error.code,
    message: error.message,
    node_key: error.nodeKey,
    at: env.now.toISOString(),
  };
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance SET status = 'failed', error = ${JSON.stringify(detail)}::jsonb,
      version = version + 1, updated_at = ${env.now}
    WHERE id = ${run.instance.id}`);
  run.instance.status = 'failed';
  env.sink(
    instanceRecord(run.instance).event(
      'failed',
      env.now,
      {
        instance_id: run.instance.id,
        request_id: run.request.id,
        request_number: run.request.request_number,
        error: detail,
      },
      run.request.site_id,
    ),
  );
  await logActivity(
    env,
    activity(run, 'instance.failed', `Workflow failed: ${error.message}`, detail),
  );
  await raiseException(env, {
    site_id: run.request.site_id,
    type_code: 'WORKFLOW_FAILURE',
    title: `Workflow failed for ${run.request.request_number}`,
    description: `${error.code}: ${error.message}`,
    source_module: 'workflow',
    source_type: 'workflow_instance',
    source_id: run.instance.id,
    source_reference: run.request.request_number,
    dedupe_key: `instance-failure:${run.instance.id}:${run.instance.retry_count}`,
    status: 'detected',
    link: {
      link_type: 'approval_request',
      target_id: run.request.id,
      target_reference: run.request.request_number,
      target_module: 'workflow',
    },
  });
}

// -- entry points --------------------------------------------------------------------------------
/**
 * Start (first submission) or restart (resubmission after a return: a new round of the same
 * instance and pinned version) the workflow of a request. The request row must be locked.
 */
export async function startWorkflow(
  env: Env,
  request: RequestRow,
  definitionCode?: string | null,
): Promise<RequestRow> {
  let instance: InstanceRow;
  let r = request;
  const before = request.status;
  if (r.instance_id) {
    instance = await loadInstance(env.tx, r.instance_id);
    const updated = await one<InstanceRow>(
      env.tx,
      sql`UPDATE workflow.workflow_instance SET status = 'running', round = round + 1, error = NULL,
            version = version + 1, updated_at = ${env.now}
          WHERE id = ${instance.id} RETURNING *`,
    );
    instance = updated!;
    r = await updateRequest(
      env,
      r.id,
      sql`status = 'pending', submitted_at = ${env.now}, outcome_reason = NULL`,
    );
  } else {
    const selected = await selectDefinition(env.tx, r, definitionCode);
    const settings = await versionSettings(env.tx, selected.version_id);
    const created = await one<InstanceRow>(
      env.tx,
      sql`INSERT INTO workflow.workflow_instance (id, tenant_id, site_id, request_id, definition_id, version_id, status,
            round, context, started_at, version, created_at, updated_at, created_by, updated_by)
          VALUES (${uuid7()}, ${env.tenantId}, ${r.site_id}, ${r.id}, ${selected.definition_id}, ${selected.version_id},
            'running', 1, ${JSON.stringify(r.context ?? {})}::jsonb, ${env.now}, 1, ${env.now}, ${env.now}, ${env.userId},
            ${env.userId})
          RETURNING *`,
    );
    instance = created!;
    r = await updateRequest(
      env,
      r.id,
      sql`status = 'pending', submitted_at = ${env.now}, definition_id = ${selected.definition_id},
          version_id = ${selected.version_id}, instance_id = ${instance.id},
          execution_required = execution_required OR ${settings.require_execution}`,
    );
    env.sink(
      instanceRecord(instance, true).event(
        'created',
        env.now,
        {
          instance_id: instance.id,
          request_id: r.id,
          request_number: r.request_number,
          definition_id: selected.definition_id,
          definition_code: selected.code,
          version_id: selected.version_id,
        },
        r.site_id,
      ),
    );
  }
  env.sink(
    requestRecord(r)
      .event(
        'submitted',
        env.now,
        {
          request_id: r.id,
          request_number: r.request_number,
          site_id: r.site_id,
          category: r.category,
          request_type: r.request_type,
          source_module: r.source_module,
          source_id: r.source_id,
          source_request_key: r.source_request_key,
          requester_id: r.requester_id,
          instance_id: instance.id,
          round: instance.round,
        },
        r.site_id,
      )
      .transition('submit', before, 'pending', env.now),
  );
  const run = await runOf(env, r, instance);
  await logActivity(
    env,
    activity(
      run,
      'request.submitted',
      `${r.request_number} submitted${instance.round > 1 ? ` (round ${instance.round})` : ''}`,
    ),
  );
  const start = run.graph.nodes.find((n) => n.type === 'start');
  if (!start) {
    await failInstance(
      run,
      new EngineFailure('START_MISSING', 'The workflow version has no start node'),
    );
    return run.request;
  }
  await drive(run, [start.key]);
  return (await loadRequest(env.tx, r.id))!;
}

/** Withdraw or cancel a request: its instance, stages, tasks and timers stop. */
export async function stopWorkflow(
  env: Env,
  request: RequestRow,
  to: 'withdrawn' | 'cancelled',
  reason: string | null,
): Promise<RequestRow> {
  let notifyList: string[] = [];
  if (request.instance_id) {
    const instance = await loadInstance(env.tx, request.instance_id);
    const open = await rows<{ assignee_user_id: string | null; candidate_user_ids: string[] }>(
      env.tx,
      sql`SELECT assignee_user_id, candidate_user_ids FROM workflow.approval_task
          WHERE instance_id = ${instance.id} AND status = 'pending'`,
    );
    notifyList = open.flatMap((t) => [
      ...(t.assignee_user_id ? [t.assignee_user_id] : []),
      ...t.candidate_user_ids,
    ]);
    const run = await runOf(env, request, instance);
    await closeActive(run);
    if (!['completed', 'cancelled'].includes(instance.status)) {
      await env.tx.execute(sql`
        UPDATE workflow.workflow_instance SET status = 'cancelled', cancel_reason = ${reason}, completed_at = ${env.now},
          version = version + 1, updated_at = ${env.now}
        WHERE id = ${instance.id}`);
      env.sink(
        instanceRecord(instance).event(
          'cancelled',
          env.now,
          { instance_id: instance.id, request_id: request.id, reason },
          request.site_id,
        ),
      );
    }
  }
  const r = await updateRequest(
    env,
    request.id,
    sql`status = ${to}, outcome = ${to}, outcome_at = ${env.now}, outcome_reason = ${reason}, execution_status = 'not_required'`,
  );
  env.sink(
    requestRecord(r)
      .event(to, env.now, outcomeData(r, to, reason, env.now), r.site_id)
      .transition(to === 'withdrawn' ? 'withdraw' : 'cancel', request.status, to, env.now, reason),
  );
  await logActivity(env, {
    site_id: r.site_id,
    subject_kind: 'request',
    subject_id: r.id,
    request_id: r.id,
    activity_type: `request.${to}`,
    summary: `${r.request_number} ${to}${reason ? `: ${reason}` : ''}`,
  });
  await notify(env, {
    recipients: [...notifyList, r.requester_id],
    type: `workflow.request.${to}`,
    title: `${r.request_number} ${to}: ${r.title}`.slice(0, 200),
    body: reason,
    subject_kind: 'request',
    subject_id: r.id,
    site_id: r.site_id,
  });
  await onRequestOutcome(env, r, to, reason);
  return r;
}

/** A wait node's timer fired: complete it and continue. */
export async function resumeWait(env: Env, nodeId: string): Promise<boolean> {
  const node = await one<StageRow>(
    env.tx,
    sql`SELECT * FROM workflow.workflow_instance_node WHERE id = ${nodeId}`,
  );
  if (!node || node.status !== 'active') return false;
  const instance = await one<InstanceRow>(
    env.tx,
    sql`SELECT * FROM workflow.workflow_instance WHERE id = ${node.instance_id}`,
  );
  if (!instance) return false;
  const request = (await loadRequest(env.tx, instance.request_id, true))!;
  const locked = await loadInstance(env.tx, instance.id);
  if (!['running', 'waiting'].includes(locked.status)) return false;
  await env.tx.execute(sql`
    UPDATE workflow.workflow_instance_node SET status = 'completed', outcome = 'completed', completed_at = ${env.now}
    WHERE id = ${nodeId} AND status = 'active'`);
  const run = await runOf(env, request, locked);
  const g = nodeOf(run.graph, node.node_key);
  await drive(run, g ? targets(run, g, null) : []);
  return true;
}

/** Retry a failed instance from the node that failed (after the definition data was fixed). */
export async function retryInstance(env: Env, request: RequestRow): Promise<RequestRow> {
  if (!request.instance_id) throw conflict('NO_INSTANCE', 'The request has no workflow instance');
  const instance = await loadInstance(env.tx, request.instance_id);
  if (instance.status !== 'failed')
    throw conflict('INSTANCE_NOT_FAILED', 'Only a failed workflow can be retried');
  const key = (instance.error?.node_key as string | null) ?? null;
  const updated = await one<InstanceRow>(
    env.tx,
    sql`UPDATE workflow.workflow_instance SET status = 'running', error = NULL, retry_count = retry_count + 1,
          version = version + 1, updated_at = ${env.now}
        WHERE id = ${instance.id} RETURNING *`,
  );
  const run = await runOf(env, request, updated!);
  const start = key ?? run.graph.nodes.find((n) => n.type === 'start')?.key ?? null;
  await logActivity(
    env,
    activity(run, 'instance.retried', `Workflow retried${key ? ` from ${key}` : ''}`),
  );
  if (!start) {
    await failInstance(
      run,
      new EngineFailure('START_MISSING', 'The workflow version has no start node'),
    );
  } else {
    // a failed approval stage left no active row: entering the node again recreates it
    await drive(run, [start]);
  }
  return (await loadRequest(env.tx, request.id))!;
}
