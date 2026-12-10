/**
 * Raising operational exceptions (plan §4.5) — shared by the exception API, the engine's exception
 * nodes, workflow failures and the module event consumers. Exceptions from events dedupe by key:
 * a redelivered or repeated event updates nothing and returns the open exception.
 */
import { sql } from 'drizzle-orm';
import type { WfPriority, WfSeverity, WfSourceModule } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { addMinutes } from '../domain/calendar';
import { WorkflowRecord } from '../domain/record';
import { one, rows } from '../infrastructure/sql';
import { logActivity, nextNumber, siteZone } from './common';
import { usersWithRole } from './directory';
import type { Env } from './events';
import { schedule } from './jobs';
import { notify } from './notifications';
import { loadPolicy } from './policies';
import type { ExceptionRow } from './types';

export interface RaiseInput {
  site_id: string;
  type_code: string;
  title: string;
  description?: string | null;
  severity?: WfSeverity;
  priority?: WfPriority;
  source_module: WfSourceModule;
  source_event_type?: string | null;
  source_event_id?: string | null;
  source_type?: string | null;
  source_id?: string | null;
  source_reference?: string | null;
  dedupe_key?: string | null;
  owner_user_id?: string | null;
  owner_role_code?: string | null;
  department_id?: string | null;
  due_at?: Date | null;
  attachments?: unknown[];
  /** 'open' for people, 'detected' for events and the engine. */
  status?: 'open' | 'detected';
  link?: {
    link_type: 'approval_request' | 'change_request' | 'exception' | 'record';
    target_id: string;
    target_reference?: string | null;
    target_module?: string | null;
    target_type?: string | null;
  };
}

interface TypeRow {
  code: string;
  name: string;
  category: string;
  default_severity: WfSeverity;
  default_priority: WfPriority;
  default_owner_role: string | null;
  escalation_policy_code: string | null;
  resolution_hours: string | null;
  active: boolean;
}

export const exceptionRecord = (
  row: { id: string; tenant_id: string; version?: number },
  created = false,
) => WorkflowRecord.of('OperationalException', 'exception', row, { created });

export const exceptionEventData = (e: ExceptionRow) => ({
  exception_id: e.id,
  exception_number: e.exception_number,
  site_id: e.site_id,
  type_code: e.type_code,
  category: e.category,
  severity: e.severity,
  priority: e.priority,
  status: e.status,
  title: e.title,
  source_module: e.source_module,
  source_type: e.source_type,
  source_id: e.source_id,
  source_reference: e.source_reference,
  owner_user_id: e.owner_user_id,
  owner_role_code: e.owner_role_code,
  escalation_level: e.escalation_level,
});

export async function exceptionType(env: Env, code: string): Promise<TypeRow | null> {
  return one<TypeRow>(env.tx, sql`SELECT * FROM workflow.exception_type WHERE code = ${code}`);
}

/** The escalation policy of an exception: critical ones use CRITICAL_EXCEPTION when it exists. */
export async function exceptionPolicy(env: Env, severity: string, typePolicy: string | null) {
  if (severity === 'critical') {
    const critical = await loadPolicy(env.tx, 'CRITICAL_EXCEPTION');
    if (critical) return critical;
  }
  return loadPolicy(env.tx, typePolicy ?? 'STANDARD_EXCEPTION');
}

/** Recipients of an exception: its owner, or the holders of its owner role in the plant. */
export async function exceptionRecipients(
  env: Env,
  e: Pick<ExceptionRow, 'owner_user_id' | 'owner_role_code' | 'site_id'>,
) {
  if (e.owner_user_id) return [e.owner_user_id];
  if (e.owner_role_code) return usersWithRole(env.tx, e.owner_role_code, e.site_id);
  return [];
}

export async function raiseException(
  env: Env,
  input: RaiseInput,
): Promise<{ id: string; created: boolean }> {
  if (input.dedupe_key) {
    const open = await one<{ id: string }>(
      env.tx,
      sql`SELECT id FROM workflow.operational_exception WHERE dedupe_key = ${input.dedupe_key}`,
    );
    if (open) return { id: open.id, created: false };
  }
  let type = await exceptionType(env, input.type_code);
  if (!type || !type.active) {
    // an unknown or inactive type from an event still gets recorded, as "other"
    type = (await exceptionType(env, 'OPERATIONAL_OTHER')) ?? type;
    if (!type) throw new Error(`exception type ${input.type_code} is not configured`);
  }
  const severity = input.severity ?? type.default_severity;
  const priority = input.priority ?? type.default_priority;
  const ownerRole = input.owner_user_id
    ? (input.owner_role_code ?? null)
    : (input.owner_role_code ?? type.default_owner_role);
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'exception', 'EX-');
  const tz = await siteZone(env.tx, input.site_id);
  const policy = await exceptionPolicy(env, severity, type.escalation_policy_code);
  const responseDue = policy ? addMinutes(env.now, policy.response_minutes, policy, tz) : null;
  const due =
    input.due_at ??
    (type.resolution_hours
      ? new Date(env.now.getTime() + Number(type.resolution_hours) * 3_600_000)
      : null);
  const status = input.status ?? 'open';
  const inserted = await one<ExceptionRow>(
    env.tx,
    sql`INSERT INTO workflow.operational_exception (id, tenant_id, site_id, exception_number, type_code, category, title,
          description, severity, priority, status, source_module, source_event_type, source_event_id, source_type,
          source_id, source_reference, dedupe_key, owner_user_id, owner_role_code, department_id, attachments,
          detected_at, response_due_at, due_at, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${type.code}, ${type.category},
          ${input.title.slice(0, 200)}, ${input.description ?? null}, ${severity}, ${priority}, ${status},
          ${input.source_module}, ${input.source_event_type ?? null}, ${input.source_event_id ?? null},
          ${input.source_type ?? null}, ${input.source_id ?? null}, ${input.source_reference ?? null},
          ${input.dedupe_key ?? null}, ${input.owner_user_id ?? null}, ${ownerRole}, ${input.department_id ?? null},
          ${JSON.stringify(input.attachments ?? [])}::jsonb, ${env.now}, ${responseDue}, ${due}, 1, ${env.now}, ${env.now},
          ${env.userId}, ${env.userId})
        ON CONFLICT (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
        RETURNING *`,
  );
  if (!inserted) {
    const existing = await one<{ id: string }>(
      env.tx,
      sql`SELECT id FROM workflow.operational_exception WHERE dedupe_key = ${input.dedupe_key ?? ''}`,
    );
    return { id: existing!.id, created: false };
  }
  if (input.link) {
    await env.tx.execute(sql`
      INSERT INTO workflow.exception_link (id, tenant_id, site_id, exception_id, link_type, target_id, target_module,
        target_type, target_reference, created_at, created_by)
      VALUES (${uuid7()}, ${env.tenantId}, ${input.site_id}, ${id}, ${input.link.link_type}, ${input.link.target_id},
        ${input.link.target_module ?? null}, ${input.link.target_type ?? null}, ${input.link.target_reference ?? null},
        ${env.now}, ${env.userId})
      ON CONFLICT DO NOTHING`);
  }
  env.sink(
    exceptionRecord(inserted, true)
      .event('created', env.now, exceptionEventData(inserted), input.site_id)
      .transition('create', null, status, env.now),
  );
  await logActivity(env, {
    site_id: input.site_id,
    subject_kind: 'exception',
    subject_id: id,
    activity_type: 'exception.created',
    summary: `${number} raised: ${inserted.title}`,
    details: { severity, type_code: type.code, source_module: input.source_module },
  });
  await notify(env, {
    recipients: await exceptionRecipients(env, inserted),
    type: 'workflow.exception.assigned',
    title: `${severity === 'critical' ? 'Critical exception' : 'Exception'} ${number}: ${inserted.title}`,
    body: input.description ?? null,
    subject_kind: 'exception',
    subject_id: id,
    site_id: input.site_id,
  });
  if (responseDue) {
    await schedule(env, 'exception_sla', id, responseDue, { level: 1 }, `exception_sla:${id}:1`);
  }
  return { id, created: true };
}

/** Resolve open exceptions raised for a dedupe key (prefix) when the source condition clears. */
export async function resolveByKey(
  env: Env,
  keyPrefix: string,
  resolution: string,
): Promise<number> {
  const open = await rows<ExceptionRow>(
    env.tx,
    sql`SELECT * FROM workflow.operational_exception
        WHERE dedupe_key LIKE ${`${keyPrefix.replace(/[%_\\]/g, '\\$&')}%`}
          AND status IN ('detected', 'open', 'acknowledged', 'under_investigation', 'action_required', 'escalated', 'reopened')
        FOR UPDATE`,
  );
  for (const e of open) {
    const updated = await one<ExceptionRow>(
      env.tx,
      sql`UPDATE workflow.operational_exception SET status = 'resolved', resolved_at = ${env.now},
            resolved_by = ${env.userId}, resolution = ${resolution}, version = version + 1, updated_at = ${env.now},
            updated_by = ${env.userId}
          WHERE id = ${e.id} RETURNING *`,
    );
    await resolveEscalationsOf(env, e.id);
    env.sink(
      exceptionRecord(updated!)
        .event('resolved', env.now, { ...exceptionEventData(updated!), resolution }, e.site_id)
        .transition('resolve', e.status, 'resolved', env.now, resolution),
    );
    await logActivity(env, {
      site_id: e.site_id,
      subject_kind: 'exception',
      subject_id: e.id,
      activity_type: 'exception.resolved',
      summary: `${e.exception_number} resolved: ${resolution}`,
    });
  }
  return open.length;
}

/** Resolve the active escalations of a target and stop its timers. */
export async function resolveEscalationsOf(
  env: Env,
  targetId: string,
  status: 'resolved' | 'cancelled' = 'resolved',
) {
  const list = await rows<{
    id: string;
    tenant_id: string;
    site_id: string;
    escalation_number: string;
    version: number;
    level: number;
    target_kind: string;
  }>(
    env.tx,
    sql`UPDATE workflow.escalation SET status = ${status}, resolved_at = ${env.now}, version = version + 1,
          updated_at = ${env.now}, updated_by = ${env.userId}
        WHERE target_id = ${targetId} AND status IN ('active', 'acknowledged')
        RETURNING id, tenant_id, site_id, escalation_number, version, level, target_kind`,
  );
  for (const e of list) {
    env.sink(
      WorkflowRecord.of('Escalation', 'escalation', e)
        .event(
          'resolved',
          env.now,
          {
            escalation_id: e.id,
            escalation_number: e.escalation_number,
            target_kind: e.target_kind,
            target_id: targetId,
            level: e.level,
            status,
          },
          e.site_id,
        )
        .transition(status === 'resolved' ? 'resolve' : 'cancel', 'active', status, env.now),
    );
  }
  await env.tx.execute(sql`
    UPDATE workflow.workflow_job SET status = 'cancelled', completed_at = ${env.now}
    WHERE target_id = ${targetId} AND status = 'pending'
      AND job_type IN ('task_due', 'task_reminder', 'exception_sla')`);
  return list.length;
}
