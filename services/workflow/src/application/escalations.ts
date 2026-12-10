/**
 * Escalation (plan §4.7, §6.5): durable jobs fire when an approval task or an exception passes
 * its response time. Each level notifies, adds an approver or reassigns per the policy; the next
 * level is scheduled `escalation_minutes` later (in working time when the policy uses business
 * hours). After the final level a task may expire (when the policy says so) — it never approves.
 * A decision, resolution or cancellation resolves the active escalations of its target.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { WfEscalationPolicyBody, type WfEscalationAction } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand } from '@mom/service-kit';
import { addMinutes } from '../domain/calendar';
import { WorkflowRecord } from '../domain/record';
import { one, rows, toDate } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  invalid,
  logActivity,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  siteZone,
} from './common';
import { ensureDefaults } from './defaults';
import { usersWithRole } from './directory';
import {
  insertTask,
  afterActivate,
  loadRequest,
  refreshRequestStatus,
  requestRecord,
  settleStage,
  taskRecord,
} from './engine';
import { commandEnv, type Env } from './events';
import {
  exceptionEventData,
  exceptionPolicy,
  exceptionRecipients,
  exceptionRecord,
  exceptionType,
} from './exception-core';
import { schedule } from './jobs';
import { notify } from './notifications';
import { listPolicies, loadPolicy, policyView, type Policy, type PolicyLevel } from './policies';
import type { ExceptionRow, StageRow, TaskRow } from './types';
import { escalationViews } from './views';

const escalationRecord = (
  r: { id: string; tenant_id: string; version?: number },
  created = false,
) => WorkflowRecord.of('Escalation', 'escalation', r, { created });

async function recipientsOf(env: Env, level: PolicyLevel, siteId: string) {
  return level.recipient_type === 'user' && level.user_id
    ? [level.user_id]
    : await usersWithRole(env.tx, level.role_code!, siteId);
}

async function insertEscalation(
  env: Env,
  e: {
    site_id: string;
    policy: Policy | null;
    target_kind: 'approval_task' | 'exception';
    target_id: string;
    request_id?: string | null;
    exception_id?: string | null;
    level: number;
    action: WfEscalationAction;
    reason: string;
    recipients: string[];
    role_code: string | null;
  },
) {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'escalation', 'ESC-');
  const row = await one<{ id: string; tenant_id: string; version: number }>(
    env.tx,
    sql`INSERT INTO workflow.escalation (id, tenant_id, site_id, escalation_number, policy_id, target_kind, target_id,
          request_id, exception_id, level, status, action, reason, recipient_user_ids, recipient_role_code, triggered_at,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${env.tenantId}, ${e.site_id}, ${number}, ${e.policy?.id ?? null}, ${e.target_kind}, ${e.target_id},
          ${e.request_id ?? null}, ${e.exception_id ?? null}, ${e.level}, 'active', ${e.action}, ${e.reason},
          ${`{${e.recipients.join(',')}}`}::uuid[], ${e.role_code}, ${env.now}, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
        ON CONFLICT (target_kind, target_id, level) DO NOTHING
        RETURNING id, tenant_id, version`,
  );
  if (!row) return null;
  env.sink(
    escalationRecord(row, true)
      .event(
        'triggered',
        env.now,
        {
          escalation_id: id,
          escalation_number: number,
          site_id: e.site_id,
          target_kind: e.target_kind,
          target_id: e.target_id,
          request_id: e.request_id ?? null,
          exception_id: e.exception_id ?? null,
          level: e.level,
          action: e.action,
          recipient_user_ids: e.recipients,
          recipient_role_code: e.role_code,
          reason: e.reason,
        },
        e.site_id,
      )
      .transition('trigger', null, 'active', env.now, e.reason),
  );
  return { id, number };
}

// -- approval tasks ------------------------------------------------------------------------------
/** A pending task's response time (or the previous level's) passed. */
export async function escalateTask(env: Env, taskId: string, level: number): Promise<string> {
  const peek = await one<{ request_id: string }>(
    env.tx,
    sql`SELECT request_id FROM workflow.approval_task WHERE id = ${taskId}`,
  );
  if (!peek) return 'missing';
  const request = (await loadRequest(env.tx, peek.request_id, true))!;
  const task = (await one<TaskRow>(
    env.tx,
    sql`SELECT * FROM workflow.approval_task WHERE id = ${taskId} FOR UPDATE`,
  ))!;
  if (task.status !== 'pending') return 'not_pending';
  const stage = (await one<StageRow>(
    env.tx,
    sql`SELECT * FROM workflow.workflow_instance_node WHERE id = ${task.instance_node_id}`,
  ))!;
  const policy = await loadPolicy(
    env.tx,
    (stage.details.escalation_policy as string | null) ?? null,
  );
  const tz = await siteZone(env.tx, task.site_id);
  if (level === 1) {
    env.sink(
      taskRecord(task).event(
        'overdue',
        env.now,
        {
          task_id: task.id,
          request_id: request.id,
          request_number: request.request_number,
          site_id: task.site_id,
          stage_key: task.stage_key,
          due_at: task.due_at ? toDate(task.due_at).toISOString() : null,
        },
        task.site_id,
      ),
    );
  }
  if (!policy || level > policy.max_levels || !policy.levels.find((l) => l.level === level)) {
    if (policy?.expire_on_final && level > policy.max_levels)
      return expireTask(env, task, request.id);
    if (level === 1) {
      // overdue without a policy: remind the approvers once
      await notify(env, {
        recipients: task.assignee_user_id ? [task.assignee_user_id] : task.candidate_user_ids,
        type: 'workflow.task.overdue',
        title: `Overdue approval: ${request.request_number} ${request.title}`.slice(0, 200),
        body: `Step "${task.stage_name}" is past its due time.`,
        subject_kind: 'task',
        subject_id: task.id,
        site_id: task.site_id,
      });
    }
    return 'no_level';
  }
  const lvl = policy.levels.find((l) => l.level === level)!;
  const recipients = await recipientsOf(env, lvl, task.site_id);
  const reason = `${task.stage_name} not decided in time (level ${level})`;
  const created = await insertEscalation(env, {
    site_id: task.site_id,
    policy,
    target_kind: 'approval_task',
    target_id: task.id,
    request_id: request.id,
    level,
    action: lvl.action,
    reason,
    recipients,
    role_code: lvl.role_code,
  });
  if (!created) return 'duplicate';
  await env.tx.execute(sql`
    UPDATE workflow.approval_task SET escalation_level = ${level}, version = version + 1, updated_at = ${env.now}
    WHERE id = ${task.id}`);
  const r = await one<{ escalation_level: number }>(
    env.tx,
    sql`UPDATE workflow.approval_request SET escalation_level = GREATEST(escalation_level, ${level}), version = version + 1,
          updated_at = ${env.now}
        WHERE id = ${request.id} RETURNING escalation_level`,
  );
  env.sink(
    requestRecord(request).event(
      'escalated',
      env.now,
      {
        request_id: request.id,
        request_number: request.request_number,
        task_id: task.id,
        level: r!.escalation_level,
        escalation_id: created.id,
        reason,
      },
      request.site_id,
    ),
  );
  if (lvl.action === 'add_approver' || lvl.action === 'reassign') {
    const extra =
      lvl.recipient_type === 'user'
        ? { user: lvl.user_id!, role: null }
        : { user: null, role: lvl.role_code! };
    if (lvl.action === 'reassign') {
      await env.tx.execute(sql`
        UPDATE workflow.approval_task SET status = 'reassigned', version = version + 1, updated_at = ${env.now}
        WHERE id = ${task.id}`);
      env.sink(
        taskRecord(task).transition(
          'escalation_reassign',
          'pending',
          'reassigned',
          env.now,
          reason,
        ),
      );
    }
    const added = await insertTask(env, {
      request,
      instance: { id: task.instance_id },
      stage,
      sequence: task.sequence,
      slot: {
        type: extra.user ? 'user' : 'role',
        user_id: extra.user,
        role_code: extra.role,
        candidates: extra.user ? [extra.user] : recipients,
      },
      status: 'pending',
      due: addMinutes(env.now, policy.escalation_minutes, policy, tz),
      replaces: lvl.action === 'reassign' ? task : null,
    });
    if (lvl.action === 'add_approver') {
      // the added approver inherits the step's rules, not the overdue task's identity
      await env.tx.execute(sql`
        UPDATE workflow.approval_task SET required_permission = ${task.required_permission},
          authority_category = ${task.authority_category}, allow_abstain = ${task.allow_abstain},
          allow_bulk = ${task.allow_bulk}, allow_delegate = ${task.allow_delegate}, instructions = ${task.instructions},
          escalation_level = ${level}
        WHERE id = ${added.id}`);
    }
    await afterActivate(env, request, { ...added, escalation_level: level }, null, tz);
  }
  await notify(env, {
    recipients,
    type: 'workflow.escalation.triggered',
    title: `Escalation ${created.number}: ${request.request_number} is overdue`,
    body: `${reason}. ${lvl.action === 'notify' ? 'Please follow up.' : lvl.action === 'add_approver' ? 'You were added as an approver.' : 'The task was reassigned to you.'}`,
    subject_kind: 'escalation',
    subject_id: created.id,
    site_id: task.site_id,
  });
  await logActivity(env, {
    site_id: task.site_id,
    subject_kind: 'task',
    subject_id: task.id,
    request_id: request.id,
    activity_type: 'task.escalated',
    summary: `${task.stage_name}: escalated (level ${level}, ${lvl.action.replace('_', ' ')})`,
    details: { escalation_id: created.id, recipients: recipients.length },
  });
  if (lvl.action !== 'reassign') {
    const next = addMinutes(env.now, policy.escalation_minutes, policy, tz);
    await schedule(
      env,
      'task_due',
      task.id,
      next,
      { level: level + 1 },
      `task_due:${task.id}:${level + 1}`,
    );
  } else {
    await settleStage(env, request, task.instance_node_id);
  }
  await refreshRequestStatus(env, request);
  return 'escalated';
}

/** After the final escalation level, the policy expires the task (counts as no approval). */
async function expireTask(env: Env, task: TaskRow, requestId: string): Promise<string> {
  await env.tx.execute(sql`
    UPDATE workflow.approval_task SET status = 'expired', version = version + 1, updated_at = ${env.now}
    WHERE id = ${task.id}`);
  env.sink(
    taskRecord(task).transition(
      'expire',
      'pending',
      'expired',
      env.now,
      'No decision after the final escalation',
    ),
  );
  await logActivity(env, {
    site_id: task.site_id,
    subject_kind: 'task',
    subject_id: task.id,
    request_id: requestId,
    activity_type: 'task.expired',
    summary: `${task.stage_name}: expired without a decision`,
  });
  const request = (await loadRequest(env.tx, requestId))!;
  await settleStage(env, request, task.instance_node_id);
  return 'expired';
}

export async function remindTask(env: Env, taskId: string): Promise<string> {
  const task = await one<TaskRow>(
    env.tx,
    sql`SELECT * FROM workflow.approval_task WHERE id = ${taskId} FOR UPDATE`,
  );
  if (!task || task.status !== 'pending') return 'not_pending';
  const r = (await loadRequest(env.tx, task.request_id))!;
  await env.tx.execute(
    sql`UPDATE workflow.approval_task SET reminders_sent = reminders_sent + 1 WHERE id = ${taskId}`,
  );
  await notify(env, {
    recipients: task.assignee_user_id
      ? [task.assignee_user_id, ...task.candidate_user_ids]
      : task.candidate_user_ids,
    type: 'workflow.task.reminder',
    title: `Reminder: ${r.request_number} awaits your approval`,
    body: `Step "${task.stage_name}" is due ${task.due_at ? toDate(task.due_at).toISOString() : 'soon'}.`,
    subject_kind: 'task',
    subject_id: task.id,
    site_id: task.site_id,
  });
  return 'reminded';
}

// -- exceptions ----------------------------------------------------------------------------------
const OPEN_FOR_SLA = [
  'detected',
  'open',
  'acknowledged',
  'under_investigation',
  'action_required',
  'reopened',
  'escalated',
];

export async function escalateException(
  env: Env,
  exceptionId: string,
  level: number,
): Promise<string> {
  const e = await one<ExceptionRow>(
    env.tx,
    sql`SELECT * FROM workflow.operational_exception WHERE id = ${exceptionId} FOR UPDATE`,
  );
  if (!e || !OPEN_FOR_SLA.includes(e.status)) return 'closed';
  const unanswered = ['detected', 'open', 'reopened'].includes(e.status);
  const overdue = e.due_at !== null && toDate(e.due_at) <= env.now;
  const type = await exceptionType(env, e.type_code);
  const policy = await exceptionPolicy(env, e.severity, type?.escalation_policy_code ?? null);
  if (!unanswered && !overdue) {
    // answered in time: watch the resolution due date instead
    if (e.due_at)
      await schedule(
        env,
        'exception_sla',
        e.id,
        toDate(e.due_at),
        { level },
        `exception_sla:${e.id}:${level}:due`,
      );
    return 'answered';
  }
  if (!policy || level > policy.max_levels) return 'no_level';
  const lvl = policy.levels.find((l) => l.level === level);
  if (!lvl) return 'no_level';
  const recipients = await recipientsOf(env, lvl, e.site_id);
  const reason = unanswered
    ? `Not acknowledged within ${policy.response_minutes} minutes`
    : 'Past its resolution due time';
  const created = await insertEscalation(env, {
    site_id: e.site_id,
    policy,
    target_kind: 'exception',
    target_id: e.id,
    exception_id: e.id,
    level,
    action: 'notify',
    reason,
    recipients,
    role_code: lvl.role_code,
  });
  if (!created) return 'duplicate';
  const updated = await one<ExceptionRow>(
    env.tx,
    sql`UPDATE workflow.operational_exception SET status = 'escalated', escalation_level = ${level}, version = version + 1,
          updated_at = ${env.now}
        WHERE id = ${e.id} RETURNING *`,
  );
  const rec = exceptionRecord(updated!).event(
    'escalated',
    env.now,
    { ...exceptionEventData(updated!), reason, level },
    e.site_id,
  );
  if (e.status !== 'escalated') rec.transition('escalate', e.status, 'escalated', env.now, reason);
  env.sink(rec);
  await notify(env, {
    recipients: [...recipients, ...(await exceptionRecipients(env, e))],
    type: 'workflow.exception.escalated',
    title: `Escalation ${created.number}: exception ${e.exception_number} (${e.severity})`,
    body: `${e.title}. ${reason}.`,
    subject_kind: 'exception',
    subject_id: e.id,
    site_id: e.site_id,
  });
  await logActivity(env, {
    site_id: e.site_id,
    subject_kind: 'exception',
    subject_id: e.id,
    activity_type: 'exception.escalated',
    summary: `${e.exception_number} escalated (level ${level}): ${reason}`,
  });
  const tz = await siteZone(env.tx, e.site_id);
  await schedule(
    env,
    'exception_sla',
    e.id,
    addMinutes(env.now, policy.escalation_minutes, policy, tz),
    { level: level + 1 },
    `exception_sla:${e.id}:${level + 1}`,
  );
  return 'escalated';
}

// -- commands ------------------------------------------------------------------------------------
export const AcknowledgeEscalation = defineCommand({
  type: 'workflow.AcknowledgeEscalation.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const e = await one<{
      id: string;
      tenant_id: string;
      site_id: string;
      status: string;
      version: number;
      recipient_user_ids: string[];
    }>(
      ctx.tx,
      sql`SELECT id, tenant_id, site_id, status, version, recipient_user_ids FROM workflow.escalation WHERE id = ${id} FOR UPDATE`,
    );
    if (!e) throw notFound('ESCALATION_NOT_FOUND', 'Escalation not found');
    if (!e.recipient_user_ids.includes(ctx.principal.id))
      authorize(ctx.principal, P.ESCALATION_READ, e.site_id);
    checkVersion(ctx, e.version, 'The escalation');
    if (e.status !== 'active')
      throw conflict('ESCALATION_NOT_ACTIVE', 'Only an active escalation can be acknowledged');
    await ctx.tx.execute(sql`
      UPDATE workflow.escalation SET status = 'acknowledged', acknowledged_by = ${ctx.principal.id},
        acknowledged_at = ${ctx.now}, version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.track(escalationRecord(e).transition('acknowledge', 'active', 'acknowledged', ctx.now));
    ctx.audit({ resourceType: 'workflow_escalation', resourceId: id });
    const [view] = await escalationViews(
      ctx.tx,
      await rows(ctx.tx, sql`SELECT * FROM workflow.escalation WHERE id = ${id}`),
    );
    return view!;
  },
});

export const PutEscalationPolicy = defineCommand({
  type: 'workflow.PutEscalationPolicy.v1',
  permission: null,
  schema: WfEscalationPolicyBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, null);
    await ensureDefaults(ctx.tx, ctx.tenantId, ctx.now);
    const levels = [...b.levels].sort((x, y) => x.level - y.level);
    levels.forEach((l, i) => {
      if (l.level !== i + 1)
        throw invalid('LEVELS_NOT_CONSECUTIVE', 'Levels must be numbered 1, 2, 3 …', 'levels');
      if (l.recipient_type === 'role' && !l.role_code)
        throw invalid('ROLE_REQUIRED', `Level ${l.level} needs a role`, 'levels');
      if (l.recipient_type === 'user' && !l.user_id)
        throw invalid('USER_REQUIRED', `Level ${l.level} needs a user`, 'levels');
      if (b.applies_to === 'exception' && l.action !== 'notify') {
        throw invalid('ACTION_NOT_SUPPORTED', 'Exception escalations only notify', 'levels');
      }
    });
    if (levels.length < b.max_levels) {
      throw invalid(
        'LEVELS_MISSING',
        `Define ${b.max_levels} levels or lower max_levels`,
        'max_levels',
      );
    }
    const before = await one<{ id: string; version: number }>(
      ctx.tx,
      sql`SELECT id, version FROM workflow.escalation_policy WHERE code = ${b.code} FOR UPDATE`,
    );
    const id = before?.id ?? uuid7();
    if (before) {
      checkVersion(ctx, before.version, 'The escalation policy');
      await ctx.tx.execute(sql`
        UPDATE workflow.escalation_policy SET name = ${b.name}, applies_to = ${b.applies_to},
          response_minutes = ${b.response_minutes}, reminder_minutes = ${b.reminder_minutes ?? null},
          escalation_minutes = ${b.escalation_minutes}, max_levels = ${b.max_levels}, expire_on_final = ${b.expire_on_final},
          use_business_hours = ${b.use_business_hours}, calendar = ${JSON.stringify(b.calendar)}::jsonb, active = ${b.active},
          version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${id}`);
      await ctx.tx.execute(
        sql`DELETE FROM workflow.escalation_policy_level WHERE policy_id = ${id}`,
      );
    } else {
      await ctx.tx.execute(sql`
        INSERT INTO workflow.escalation_policy (id, tenant_id, code, name, applies_to, response_minutes, reminder_minutes,
          escalation_minutes, max_levels, expire_on_final, use_business_hours, calendar, active, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code}, ${b.name}, ${b.applies_to}, ${b.response_minutes}, ${b.reminder_minutes ?? null},
          ${b.escalation_minutes}, ${b.max_levels}, ${b.expire_on_final}, ${b.use_business_hours},
          ${JSON.stringify(b.calendar)}::jsonb, ${b.active}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
    }
    for (const l of levels) {
      await ctx.tx.execute(sql`
        INSERT INTO workflow.escalation_policy_level (id, tenant_id, policy_id, level, recipient_type, role_code, user_id, action)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${id}, ${l.level}, ${l.recipient_type}, ${l.role_code ?? null}, ${l.user_id ?? null}, ${l.action})`);
    }
    await logActivity(commandEnv(ctx), {
      site_id: null,
      subject_kind: 'rule',
      subject_id: id,
      activity_type: 'config.escalation_policy',
      summary: `Escalation policy ${b.code} ${before ? 'updated' : 'created'}`,
    });
    ctx.audit({ resourceType: 'workflow_escalation_policy', resourceId: id });
    return policyView((await loadPolicy(ctx.tx, b.code, { activeOnly: false }))!);
  },
});

export { listPolicies };
