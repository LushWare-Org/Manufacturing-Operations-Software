/**
 * Approval tasks (plan §4.2): decide (approve, reject, return, abstain), request information,
 * recommend (agents), delegate, reassign, bulk approve. Every decision is authorized on the server
 * (authority.ts), recorded as an immutable decision row and then moves the stage on (engine).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  WfBulkApproveBody,
  WfDecisionBody,
  WfDelegateTaskBody,
  WfInformationBody,
  WfReassignBody,
  WfRecommendBody,
  WfFinalDecision,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { WorkflowRecord } from '../domain/record';
import { one, rows } from '../infrastructure/sql';
import { assignmentOf, evaluateDecision, type Verdict } from './authority';
import {
  authorize,
  checkVersion,
  conflict,
  denied,
  invalid,
  logActivity,
  notFound,
  PERMISSIONS as P,
  userRefs,
  withConflicts,
} from './common';
import { isActiveMember, usersWithRole } from './directory';
import { afterActivate, insertTask, loadRequest, settleStage, taskRecord } from './engine';
import { commandEnv, type Env } from './events';
import { resolveEscalationsOf } from './exception-core';
import { notify } from './notifications';
import { loadPolicy } from './policies';
import type { RequestRow, StageRow, TaskRow } from './types';
import { requestDetail, taskDetail } from './views';

/** Lock the request first, then the task: every change to one request serializes on its row. */
async function lockTask(
  ctx: CommandContext,
  id: string,
): Promise<{ task: TaskRow; request: RequestRow }> {
  const peek = await one<{ request_id: string }>(
    ctx.tx,
    sql`SELECT request_id FROM workflow.approval_task WHERE id = ${id}`,
  );
  if (!peek) throw notFound('TASK_NOT_FOUND', 'Approval task not found');
  const request = (await loadRequest(ctx.tx, peek.request_id, true))!;
  const task = (await one<TaskRow>(
    ctx.tx,
    sql`SELECT * FROM workflow.approval_task WHERE id = ${id} FOR UPDATE`,
  ))!;
  return { task, request };
}

async function stageOf(db: Queryable, task: TaskRow) {
  return (await one<StageRow>(
    db,
    sql`SELECT * FROM workflow.workflow_instance_node WHERE id = ${task.instance_node_id}`,
  ))!;
}

/** Turn a refused verdict into the most specific error. */
function refuse(v: Verdict): never {
  const details = { codes: v.codes, reasons: v.reasons };
  const message = v.reasons.join('; ');
  const first = (codes: string[]) => v.codes.find((c) => codes.includes(c));
  if (first(['AGENT_CANNOT_DECIDE'])) throw denied('AGENT_CANNOT_DECIDE', message, details);
  if (first(['TASK_NOT_PENDING', 'REQUEST_NOT_ACTIVE']))
    throw conflict('TASK_NOT_PENDING', message, details);
  if (first(['ABSTAIN_NOT_ALLOWED'])) throw conflict('ABSTAIN_NOT_ALLOWED', message, details);
  const sod = first(['SOD_REQUESTER', 'SOD_CREATOR', 'SOD_APPROVER_ONCE', 'SOD_DELEGATE_OWN']);
  if (sod) throw denied('SOD_VIOLATION', message, details);
  if (first(['AUTHORITY_EXCEEDED', 'NO_AUTHORITY_LIMIT', 'DELEGATION_LIMIT_EXCEEDED'])) {
    throw denied('AUTHORITY_EXCEEDED', message, details);
  }
  if (first(['NOT_ASSIGNED'])) throw denied('NOT_ASSIGNED', message, details);
  throw denied('DECISION_NOT_ALLOWED', message, details);
}

interface DecisionInput {
  comment?: string | null;
  reason?: string | null;
  attachments?: unknown[];
}

async function insertDecision(
  env: Env,
  principal: Principal,
  task: TaskRow,
  request: RequestRow,
  type: string,
  input: DecisionInput & {
    onBehalfOf?: string | null;
    delegationId?: string | null;
    targetUser?: string | null;
    targetRole?: string | null;
    authority?: Record<string, unknown> | null;
    sodOverride?: Record<string, unknown> | null;
  },
) {
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO workflow.approval_decision (id, tenant_id, site_id, request_id, task_id, instance_id, version_id,
        decision_type, decided_by, actor_kind, on_behalf_of, delegation_id, target_user_id, target_role_code, comment,
        reason, attachments, authority, sod_override, decided_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${task.site_id}, ${request.id}, ${task.id}, ${task.instance_id},
        ${request.version_id}, ${type}, ${principal.id}, ${principal.kind}, ${input.onBehalfOf ?? null},
        ${input.delegationId ?? null}, ${input.targetUser ?? null}, ${input.targetRole ?? null}, ${input.comment ?? null},
        ${input.reason ?? null}, ${JSON.stringify(input.attachments ?? [])}::jsonb,
        ${input.authority ? JSON.stringify(input.authority) : null}::jsonb,
        ${input.sodOverride ? JSON.stringify(input.sodOverride) : null}::jsonb, ${env.now})`),
  );
}

/** Record a final decision on an authorized task and move the stage on. */
async function decide(
  ctx: CommandContext,
  task: TaskRow,
  request: RequestRow,
  decision: WfFinalDecision,
  body: DecisionInput,
  v: Verdict,
): Promise<RequestRow> {
  const env = commandEnv(ctx);
  const reason = body.reason?.trim() || null;
  if ((decision === 'reject' || decision === 'return') && !reason && !body.comment?.trim()) {
    throw invalid('REASON_REQUIRED', `A reason is required to ${decision}`, 'reason');
  }
  await insertDecision(env, ctx.principal, task, request, decision, {
    ...body,
    reason:
      reason ??
      (decision === 'approve' || decision === 'abstain' ? null : (body.comment?.trim() ?? null)),
    onBehalfOf: v.onBehalfOf,
    delegationId: v.delegation?.id ?? null,
    authority: v.authority,
    sodOverride: v.sodOverride,
  });
  const updated = await one<TaskRow>(
    ctx.tx,
    sql`UPDATE workflow.approval_task SET status = 'completed', decision = ${decision}, decided_by = ${ctx.principal.id},
          decided_at = ${ctx.now}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${task.id} AND status = 'pending' RETURNING *`,
  );
  if (!updated) throw conflict('TASK_ALREADY_DECIDED', 'The task has already been decided');
  await resolveEscalationsOf(env, task.id);
  env.sink(
    taskRecord(updated)
      .event(
        'decided',
        ctx.now,
        {
          task_id: task.id,
          request_id: request.id,
          request_number: request.request_number,
          site_id: request.site_id,
          stage_key: task.stage_key,
          decision,
          decided_by: ctx.principal.id,
          on_behalf_of: v.onBehalfOf,
          reason,
        },
        request.site_id,
      )
      .transition(decision, 'pending', 'completed', ctx.now, reason),
  );
  if (v.sodOverride) {
    env.sink(
      WorkflowRecord.of('Authorization', 'authorization', {
        id: task.id,
        tenant_id: env.tenantId,
      }).event(
        'granted',
        ctx.now,
        {
          task_id: task.id,
          request_id: request.id,
          user_id: ctx.principal.id,
          override: v.sodOverride,
        },
        request.site_id,
      ),
    );
  }
  const refs = await userRefs(ctx.tx, [v.onBehalfOf]);
  await logActivity(env, {
    site_id: request.site_id,
    subject_kind: 'task',
    subject_id: task.id,
    request_id: request.id,
    activity_type: `task.${decision}`,
    summary: `${task.stage_name}: ${decision}${v.onBehalfOf ? ` on behalf of ${refs(v.onBehalfOf)?.name}` : ''}${reason ? ` — ${reason}` : ''}`,
    on_behalf_of: v.onBehalfOf,
    details: { decision, sod_override: v.sodOverride, authority: v.authority },
  });
  return settleStage(env, request, task.instance_node_id);
}

export const DecideTask = defineCommand({
  type: 'workflow.DecideTask.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), decision: WfFinalDecision }).extend(WfDecisionBody.shape),
  async handle({ id, decision, ...body }, ctx) {
    const { task, request } = await lockTask(ctx, id);
    checkVersion(ctx, task.version, 'The task');
    const stage = await stageOf(ctx.tx, task);
    const v = await evaluateDecision(ctx.tx, ctx.principal, task, request, decision, ctx.now, {
      sodOverrideReason: body.sod_override_reason,
      stageType: stage.node_type,
    });
    if (!v.allowed) refuse(v);
    await decide(ctx, task, request, decision, body, v);
    ctx.audit({
      resourceType: 'workflow_approval_task',
      resourceId: id,
      changes: { decision: { from: null, to: decision } },
    });
    return requestDetail(ctx.tx, request.id, ctx.principal, ctx.now);
  },
});

export const BulkApprove = defineCommand({
  type: 'workflow.BulkApprove.v1',
  permission: null,
  schema: WfBulkApproveBody,
  async handle({ task_ids, comment }, ctx) {
    // lock in a stable order so two bulk approvals cannot deadlock
    const ids = [...new Set(task_ids)].sort();
    const peeks = await rows<{ id: string; request_id: string }>(
      ctx.tx,
      sql`SELECT id, request_id FROM workflow.approval_task WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`,
    );
    if (peeks.length !== ids.length)
      throw notFound('TASK_NOT_FOUND', 'One or more tasks were not found');
    const byRequest = [...new Set(peeks.map((p) => p.request_id))].sort();
    for (const rid of byRequest) await loadRequest(ctx.tx, rid, true);
    const failures: { task_id: string; reasons: string[] }[] = [];
    const ready: { task: TaskRow; request: RequestRow; v: Verdict }[] = [];
    for (const id of ids) {
      const task = (await one<TaskRow>(
        ctx.tx,
        sql`SELECT * FROM workflow.approval_task WHERE id = ${id} FOR UPDATE`,
      ))!;
      const request = (await loadRequest(ctx.tx, task.request_id))!;
      if (!task.allow_bulk) {
        failures.push({ task_id: id, reasons: ['This step does not allow bulk approval'] });
        continue;
      }
      const stage = await stageOf(ctx.tx, task);
      const v = await evaluateDecision(ctx.tx, ctx.principal, task, request, 'approve', ctx.now, {
        stageType: stage.node_type,
      });
      if (!v.allowed) failures.push({ task_id: id, reasons: v.reasons });
      else ready.push({ task, request, v });
    }
    if (failures.length > 0) {
      throw denied('BULK_NOT_ALLOWED', 'Some tasks cannot be approved; nothing was approved', {
        failures,
      });
    }
    for (const x of ready) {
      const request = (await loadRequest(ctx.tx, x.request.id))!;
      await decide(ctx, x.task, request, 'approve', { comment }, x.v);
    }
    ctx.audit({
      resourceType: 'workflow_approval_task',
      resourceId: null,
      changes: { approved: { from: null, to: ids } },
    });
    return { approved: ready.length, task_ids: ids, request_ids: byRequest };
  },
});

export const RequestInformation = defineCommand({
  type: 'workflow.RequestInformation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfInformationBody.shape),
  async handle({ id, question }, ctx) {
    const { task, request } = await lockTask(ctx, id);
    if (task.status !== 'pending')
      throw conflict('TASK_NOT_PENDING', 'The task is not awaiting a decision');
    const a = await assignmentOf(ctx.tx, ctx.principal.id, task, request, ctx.now);
    if (!a.ok) {
      if (!(ctx.principal.kind === 'agent' && ctx.principal.can(P.REQUEST_READ, task.site_id))) {
        throw denied('NOT_ASSIGNED', 'Only an approver of this task can ask for information');
      }
    } else {
      authorize(
        ctx.principal,
        ctx.principal.kind === 'agent' ? P.REQUEST_READ : P.TASK_DECIDE,
        task.site_id,
      );
    }
    const env = commandEnv(ctx);
    await ctx.tx.execute(sql`
      INSERT INTO workflow.approval_comment (id, tenant_id, site_id, request_id, task_id, kind, author_id, author_kind,
        body, created_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${task.site_id}, ${request.id}, ${task.id}, 'information_request',
        ${ctx.principal.id}, ${ctx.principal.kind}, ${question}, ${ctx.now})`);
    await insertDecision(env, ctx.principal, task, request, 'request_information', {
      comment: question,
      onBehalfOf: a.onBehalfOf,
    });
    await logActivity(env, {
      site_id: request.site_id,
      subject_kind: 'task',
      subject_id: task.id,
      request_id: request.id,
      activity_type: 'task.information_requested',
      summary: `${task.stage_name}: information requested`,
      details: { question },
    });
    await notify(env, {
      recipients: [request.requester_id],
      type: 'workflow.request.information_requested',
      title: `${request.request_number}: an approver needs more information`,
      body: question,
      subject_kind: 'request',
      subject_id: request.id,
      site_id: request.site_id,
    });
    ctx.track(taskRecord(task));
    ctx.audit({ resourceType: 'workflow_approval_task', resourceId: id });
    return taskDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

/** Recommendations (typically from AI agents) are advisory comments: they never decide. */
export const RecommendDecision = defineCommand({
  type: 'workflow.RecommendDecision.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfRecommendBody.shape),
  async handle({ id, recommendation, rationale }, ctx) {
    const { task, request } = await lockTask(ctx, id);
    authorize(ctx.principal, P.REQUEST_READ, task.site_id);
    if (task.status !== 'pending')
      throw conflict('TASK_NOT_PENDING', 'The task is not awaiting a decision');
    const env = commandEnv(ctx);
    await ctx.tx.execute(sql`
      INSERT INTO workflow.approval_comment (id, tenant_id, site_id, request_id, task_id, kind, author_id, author_kind,
        body, details, created_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${task.site_id}, ${request.id}, ${task.id}, 'recommendation',
        ${ctx.principal.id}, ${ctx.principal.kind}, ${rationale}, ${JSON.stringify({ recommendation })}::jsonb, ${ctx.now})`);
    await logActivity(env, {
      site_id: request.site_id,
      subject_kind: 'task',
      subject_id: task.id,
      request_id: request.id,
      activity_type: 'task.recommendation',
      summary: `${task.stage_name}: ${ctx.principal.kind === 'agent' ? 'agent ' : ''}recommends ${recommendation}`,
      details: { recommendation },
    });
    await notify(env, {
      recipients: task.assignee_user_id ? [task.assignee_user_id] : task.candidate_user_ids,
      type: 'workflow.task.recommendation',
      title: `${request.request_number}: recommendation to ${recommendation}`,
      body: rationale,
      subject_kind: 'task',
      subject_id: task.id,
      site_id: request.site_id,
    });
    ctx.track(taskRecord(task));
    ctx.audit({ resourceType: 'workflow_approval_task', resourceId: id });
    return taskDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

/** Replace a task by a new one for another approver (delegation or reassignment). */
async function replaceTask(
  env: Env,
  task: TaskRow,
  request: RequestRow,
  to: { user?: string | null; role?: string | null },
  status: 'delegated' | 'reassigned',
  delegatedFrom: string | null,
): Promise<TaskRow> {
  await env.tx.execute(sql`
    UPDATE workflow.approval_task SET status = ${status}, version = version + 1, updated_at = ${env.now},
      updated_by = ${env.userId}
    WHERE id = ${task.id}`);
  await resolveEscalationsOf(env, task.id, 'cancelled');
  const stage = await stageOf(env.tx, task);
  const candidates = to.user ? [to.user] : await usersWithRole(env.tx, to.role!, request.site_id);
  const replacement = await insertTask(env, {
    request,
    instance: { id: task.instance_id },
    stage,
    sequence: task.sequence,
    slot: {
      type: to.user ? 'user' : 'role',
      user_id: to.user ?? null,
      role_code: to.user ? null : to.role!,
      candidates,
    },
    status: task.status === 'waiting' ? 'waiting' : 'pending',
    due: task.status === 'waiting' ? null : (task.due_at as Date | null),
    delegatedFrom,
    replaces: task,
  });
  if (replacement.status === 'pending') {
    const policy = await loadPolicy(
      env.tx,
      (stage.details.escalation_policy as string | null) ?? null,
    );
    await afterActivate(env, request, replacement, policy);
  }
  return replacement;
}

export const DelegateTask = defineCommand({
  type: 'workflow.DelegateTask.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(WfDelegateTaskBody.shape),
  async handle({ id, to_user_id, comment }, ctx) {
    const { task, request } = await lockTask(ctx, id);
    checkVersion(ctx, task.version, 'The task');
    if (ctx.principal.kind === 'agent')
      throw denied('AGENT_CANNOT_DECIDE', 'AI agents cannot delegate approval tasks');
    authorize(ctx.principal, P.TASK_DECIDE, task.site_id);
    if (task.status !== 'pending')
      throw conflict('TASK_NOT_PENDING', 'Only a pending task can be delegated');
    if (!task.allow_delegate)
      throw conflict('DELEGATION_NOT_ALLOWED', 'This step does not allow delegation');
    const a = await assignmentOf(ctx.tx, ctx.principal.id, task, request, ctx.now);
    if (!a.ok || a.onBehalfOf)
      throw denied('NOT_ASSIGNED', 'Only the approver of this task can delegate it');
    if (to_user_id === ctx.principal.id)
      throw invalid('SELF_DELEGATION', 'You cannot delegate to yourself', 'to_user_id');
    if (to_user_id === request.requester_id) {
      throw invalid(
        'DELEGATE_IS_REQUESTER',
        'A task cannot be delegated to the requester',
        'to_user_id',
      );
    }
    if (!(await isActiveMember(ctx.tx, to_user_id))) {
      throw invalid('USER_NOT_FOUND', 'The delegate is not an active member', 'to_user_id');
    }
    const env = commandEnv(ctx);
    await insertDecision(env, ctx.principal, task, request, 'delegate', {
      comment,
      targetUser: to_user_id,
    });
    const replacement = await replaceTask(
      env,
      task,
      request,
      { user: to_user_id },
      'delegated',
      ctx.principal.id,
    );
    env.sink(
      taskRecord(task)
        .event(
          'delegated',
          ctx.now,
          {
            task_id: task.id,
            new_task_id: replacement.id,
            request_id: request.id,
            from_user_id: ctx.principal.id,
            to_user_id,
          },
          request.site_id,
        )
        .transition('delegate', 'pending', 'delegated', ctx.now, comment ?? null),
    );
    const refs = await userRefs(ctx.tx, [to_user_id]);
    await logActivity(env, {
      site_id: request.site_id,
      subject_kind: 'task',
      subject_id: task.id,
      request_id: request.id,
      activity_type: 'task.delegated',
      summary: `${task.stage_name}: delegated to ${refs(to_user_id)?.name}`,
      details: { new_task_id: replacement.id, comment: comment ?? null },
    });
    ctx.audit({ resourceType: 'workflow_approval_task', resourceId: id });
    return taskDetail(ctx.tx, replacement.id, ctx.principal, ctx.now);
  },
});

export const ReassignTask = defineCommand({
  type: 'workflow.ReassignTask.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).and(WfReassignBody),
  async handle(b, ctx) {
    const { task, request } = await lockTask(ctx, b.id);
    checkVersion(ctx, task.version, 'The task');
    if (ctx.principal.kind === 'agent')
      throw denied('AGENT_CANNOT_DECIDE', 'AI agents cannot reassign approval tasks');
    authorize(ctx.principal, P.TASK_REASSIGN, task.site_id);
    if (!['pending', 'waiting'].includes(task.status)) {
      throw conflict('TASK_NOT_OPEN', 'Only an open task can be reassigned');
    }
    if (b.to_user_id) {
      if (b.to_user_id === request.requester_id) {
        throw invalid(
          'ASSIGNEE_IS_REQUESTER',
          'A task cannot be assigned to the requester',
          'to_user_id',
        );
      }
      if (!(await isActiveMember(ctx.tx, b.to_user_id))) {
        throw invalid('USER_NOT_FOUND', 'The new approver is not an active member', 'to_user_id');
      }
    }
    const env = commandEnv(ctx);
    await insertDecision(env, ctx.principal, task, request, 'reassign', {
      reason: b.reason,
      targetUser: b.to_user_id ?? null,
      targetRole: b.to_role_code ?? null,
    });
    const replacement = await replaceTask(
      env,
      task,
      request,
      { user: b.to_user_id, role: b.to_role_code },
      'reassigned',
      null,
    );
    env.sink(
      taskRecord(task)
        .event(
          'reassigned',
          ctx.now,
          {
            task_id: task.id,
            new_task_id: replacement.id,
            request_id: request.id,
            to_user_id: b.to_user_id ?? null,
            to_role_code: b.to_role_code ?? null,
            reason: b.reason,
          },
          request.site_id,
        )
        .transition('reassign', task.status, 'reassigned', ctx.now, b.reason),
    );
    await logActivity(env, {
      site_id: request.site_id,
      subject_kind: 'task',
      subject_id: task.id,
      request_id: request.id,
      activity_type: 'task.reassigned',
      summary: `${task.stage_name}: reassigned${b.to_role_code ? ` to role ${b.to_role_code}` : ''} — ${b.reason}`,
      details: { new_task_id: replacement.id },
    });
    ctx.audit({
      resourceType: 'workflow_approval_task',
      resourceId: b.id,
      changes: { reason: { from: null, to: b.reason } },
    });
    return taskDetail(ctx.tx, replacement.id, ctx.principal, ctx.now);
  },
});

/** "Could I decide this?" — the same evaluation as a decision, without recording anything. */
export async function authorizationCheck(
  db: Queryable,
  principal: Principal,
  taskId: string,
  decision: WfFinalDecision,
  now: Date,
) {
  const task = await one<TaskRow>(
    db,
    sql`SELECT * FROM workflow.approval_task WHERE id = ${taskId}`,
  );
  if (!task) throw notFound('TASK_NOT_FOUND', 'Approval task not found');
  const request = (await loadRequest(db, task.request_id))!;
  const stage = await stageOf(db, task);
  const v = await evaluateDecision(db, principal, task, request, decision, now, {
    stageType: stage.node_type,
  });
  const refs = await userRefs(db, [v.onBehalfOf]);
  return {
    allowed: v.allowed,
    reasons: v.reasons,
    acting_as: refs(v.onBehalfOf),
    authority: v.authority,
  };
}
