/**
 * Shared application helpers: permission catalog, errors, version checks, number sequences,
 * user references from the member directory, activity timeline and constraint-violation mapping.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { WfUserRef } from '@mom/contracts';
import {
  Conflict,
  DomainError,
  NotFound,
  PermissionDenied,
  ValidationFailed,
  VersionConflict,
  uuid7,
} from '@mom/kernel';
import { pgError, type CommandContext, type Principal, type Queryable } from '@mom/service-kit';
import { iso, one, rows, uuidArray } from '../infrastructure/sql';
import { SYSTEM_USER, type Env } from './events';

export const PERMISSIONS = {
  DEFINITION_READ: 'workflow.definition.read',
  DEFINITION_MANAGE: 'workflow.definition.manage',
  DEFINITION_PUBLISH: 'workflow.definition.publish',
  REQUEST_READ: 'workflow.request.read',
  REQUEST_CREATE: 'workflow.request.create',
  REQUEST_MANAGE: 'workflow.request.manage',
  TASK_DECIDE: 'workflow.task.decide',
  TASK_REASSIGN: 'workflow.task.reassign',
  SOD_OVERRIDE: 'workflow.sod.override',
  RULE_READ: 'workflow.rule.read',
  RULE_MANAGE: 'workflow.rule.manage',
  DELEGATION_MANAGE: 'workflow.delegation.manage',
  DELEGATION_ADMIN: 'workflow.delegation.admin',
  EXCEPTION_READ: 'workflow.exception.read',
  EXCEPTION_CREATE: 'workflow.exception.create',
  EXCEPTION_MANAGE: 'workflow.exception.manage',
  ESCALATION_READ: 'workflow.escalation.read',
  CHANGE_READ: 'workflow.change.read',
  CHANGE_CREATE: 'workflow.change.create',
  CHANGE_EXECUTE: 'workflow.change.execute',
  CONFIG_MANAGE: 'workflow.config.manage',
  REPORT_READ: 'workflow.report.read',
  AUDIT_READ: 'workflow.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

export const invalid = (
  code: string,
  message: string,
  field?: string,
  details?: Record<string, unknown>,
) =>
  new ValidationFailed(message, {
    code,
    violations: field ? [{ field, message, code }] : [],
    ...(details ? { details } : {}),
  });

export const conflict = (code: string, message: string, details?: Record<string, unknown>) =>
  new Conflict(message, { code, ...(details ? { details } : {}) });

export const notFound = (code: string, message: string) => new NotFound(message, { code });

export const denied = (code: string, message: string, details?: Record<string, unknown>) =>
  new PermissionDenied(message, { code, ...(details ? { details } : {}) });

export const reasonRequired = (reason: string | null | undefined, field = 'reason'): string => {
  const r = reason?.trim();
  if (!r) throw invalid('REASON_REQUIRED', 'A reason is required', field);
  return r;
};

export function checkVersion(ctx: CommandContext, version: number, label: string): void {
  const expected = ctx.meta.expectedVersion;
  if (expected !== null && expected !== version) {
    throw new VersionConflict(
      `${label} was modified (expected version ${expected}, current ${version})`,
      { details: { expected_version: expected, current_version: version } },
    );
  }
}

/** Next number of a per-tenant sequence, e.g. AR-000001. */
export async function nextNumber(db: Queryable, tenantId: string, key: string, prefix: string) {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO workflow.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = workflow.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

// -- people --------------------------------------------------------------------------------------
export const ids = (values: readonly (string | null | undefined)[]) => [
  ...new Set(values.filter((x): x is string => Boolean(x))),
];

/** Resolver of {id, name} from the member directory (system and unknown users get a label). */
export async function userRefs(
  db: Queryable,
  values: readonly (string | null | undefined)[],
): Promise<(id: string | null | undefined) => WfUserRef | null> {
  const unique = ids(values).filter((v) => v !== SYSTEM_USER);
  const list = unique.length
    ? await rows<{ user_id: string; display_name: string }>(
        db,
        sql`SELECT user_id, display_name FROM workflow.member_directory WHERE user_id = ANY(${uuidArray(unique)})`,
      )
    : [];
  const map = new Map(list.map((u) => [u.user_id, u.display_name]));
  return (id) =>
    id
      ? id === SYSTEM_USER
        ? { id, name: 'System' }
        : { id, name: map.get(id) ?? 'Unknown user' }
      : null;
}

/** Like userRefs but never null (for required references). */
export async function userRefsStrict(
  db: Queryable,
  values: readonly (string | null | undefined)[],
) {
  const r = await userRefs(db, values);
  return (id: string) => r(id)!;
}

// -- activity timeline ---------------------------------------------------------------------------
export interface ActivityInput {
  site_id: string | null;
  subject_kind:
    | 'request'
    | 'instance'
    | 'task'
    | 'exception'
    | 'change_request'
    | 'escalation'
    | 'definition'
    | 'delegation'
    | 'rule';
  subject_id: string;
  request_id?: string | null;
  activity_type: string;
  summary: string;
  details?: Record<string, unknown>;
  actor_id?: string | null;
  actor_kind?: string;
  on_behalf_of?: string | null;
}

/** Append one entry to the workflow timeline (append-only table). */
export async function logActivity(env: Env, a: ActivityInput): Promise<void> {
  await env.tx.execute(sql`
    INSERT INTO workflow.workflow_activity (id, tenant_id, site_id, subject_kind, subject_id, request_id,
      activity_type, actor_id, actor_kind, on_behalf_of, summary, details, occurred_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${a.site_id}, ${a.subject_kind}, ${a.subject_id}, ${a.request_id ?? null},
      ${a.activity_type}, ${a.actor_id === undefined ? env.userId : a.actor_id}, ${a.actor_kind ?? env.actorKind},
      ${a.on_behalf_of ?? null}, ${a.summary.slice(0, 500)}, ${JSON.stringify(a.details ?? {})}::jsonb, ${env.now})`);
}

// -- persistence helpers -------------------------------------------------------------------------
export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_workflow_definition_code: {
    code: 'DEFINITION_EXISTS',
    message: 'A workflow definition with this code exists',
  },
  uq_workflow_definition_version_draft: {
    code: 'DRAFT_EXISTS',
    message: 'The definition already has a draft version',
  },
  uq_workflow_definition_version_published: {
    code: 'ALREADY_PUBLISHED',
    message: 'Another version was published at the same time',
  },
  uq_workflow_node_key: { code: 'DUPLICATE_NODE', message: 'A node key is used twice' },
  ck_workflow_version_immutable: {
    code: 'VERSION_IMMUTABLE',
    message: 'A published workflow version cannot be changed; create a new version',
  },
  uq_approval_request_source_key: {
    code: 'REQUEST_EXISTS',
    message: 'An approval request already exists for this source request key',
  },
  uq_workflow_instance_node_active: {
    code: 'CONCURRENT_TRANSITION',
    message: 'The workflow step was activated concurrently; retry',
  },
  uq_approval_decision_final: {
    code: 'TASK_ALREADY_DECIDED',
    message: 'The task has already been decided',
  },
  uq_sod_rule: { code: 'RULE_DUPLICATE', message: 'A rule is listed twice' },
  uq_escalation_policy_code: {
    code: 'POLICY_EXISTS',
    message: 'An escalation policy with this code exists',
  },
  uq_exception_type_code: {
    code: 'TYPE_EXISTS',
    message: 'An exception type with this code exists',
  },
  fk_operational_exception_type: {
    code: 'EXCEPTION_TYPE_UNKNOWN',
    message: 'The exception type does not exist',
  },
  uq_exception_link: { code: 'LINK_EXISTS', message: 'The link already exists' },
  ck_delegation_people: { code: 'SELF_DELEGATION', message: 'You cannot delegate to yourself' },
  ck_delegation_period: {
    code: 'PERIOD_INVALID',
    message: 'The delegation must end after it starts',
  },
  ck_approval_decision_actor: {
    code: 'AGENT_CANNOT_DECIDE',
    message: 'AI agents cannot record approval decisions',
  },
};

export async function withConflicts<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapDbError(error);
  }
}

export function mapDbError(error: unknown): unknown {
  if (error instanceof DomainError) return error;
  const pg = pgError(error);
  if (pg?.code === '40P01' || pg?.code === '40001') {
    return new Conflict('Another change to the same record ran at the same time; retry', {
      code: 'CONCURRENT_UPDATE',
    });
  }
  if (pg && ['23505', '23P01', '23514', '23503'].includes(pg.code ?? '')) {
    const mapped = pg.constraint ? CONFLICT_CODES[pg.constraint] : undefined;
    if (mapped) {
      return new Conflict(mapped.message, {
        code: mapped.code,
        details: { constraint: pg.constraint ?? null },
      });
    }
    if (pg.code === '23514') {
      return invalid('CONSTRAINT_VIOLATION', 'The change violates a data rule', undefined, {
        constraint: pg.constraint ?? null,
      });
    }
  }
  return error;
}

export async function guardedUpdate(
  db: Queryable,
  table: string,
  id: string,
  expectedVersion: number,
  set: SQL,
): Promise<void> {
  const result = await db.execute(
    sql`UPDATE ${sql.raw(`workflow.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

export const inList = (column: SQL, values: readonly string[]): SQL =>
  sql`${column} IN (${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;

export function patchSet(
  body: Record<string, unknown>,
  columns: readonly string[],
  json: readonly string[] = [],
): SQL[] {
  const out: SQL[] = [];
  for (const k of columns) {
    if (body[k] === undefined) continue;
    const v = body[k];
    if (json.includes(k))
      out.push(sql`${sql.raw(k)} = ${v === null ? null : JSON.stringify(v)}::jsonb`);
    else out.push(sql`${sql.raw(k)} = ${(v as never) ?? null}`);
  }
  return out;
}

export const touch = (env: { now: Date; userId: string }) =>
  sql`version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}`;

/** Keyset cursor (created_at|id) for newest-first lists. */
export const cursorOf = (createdAt: unknown, id: string) =>
  Buffer.from(`${iso(createdAt)}|${id}`).toString('base64url');
export function cursorWhere(
  cursor: string | undefined,
  column = 'created_at',
  alias = '',
): SQL | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!at || !id) return null;
  return sql`(${sql.raw(`${alias}${column}`)}, ${sql.raw(`${alias}id`)}) < (${new Date(at)}, ${id})`;
}
export function page<T extends { id: string }>(
  items: T[],
  limit: number,
  createdAt: (t: T) => unknown,
) {
  const more = items.length > limit;
  const list = more ? items.slice(0, limit) : items;
  const last = list[list.length - 1];
  return { items: list, next_cursor: more && last ? cursorOf(createdAt(last), last.id) : null };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** Read a site's time zone from the projection ('UTC' when unknown). */
export async function siteZone(db: Queryable, siteId: string | null): Promise<string> {
  if (!siteId) return 'UTC';
  const r = await one<{ time_zone: string }>(
    db,
    sql`SELECT time_zone FROM workflow.site_ref WHERE id = ${siteId}`,
  );
  return r?.time_zone ?? 'UTC';
}

/** A plant the request / exception belongs to must exist and be active (when projected). */
export async function requireSite(db: Queryable, siteId: string, field = 'site_id') {
  const s = await one<{ status: string }>(
    db,
    sql`SELECT status FROM workflow.site_ref WHERE id = ${siteId}`,
  );
  if (!s) throw invalid('SITE_NOT_FOUND', 'Plant not found', field);
  if (s.status !== 'active') throw invalid('SITE_INACTIVE', 'The plant is inactive', field);
}
