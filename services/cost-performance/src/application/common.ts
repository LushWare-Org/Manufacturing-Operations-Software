/**
 * Shared application helpers: permission catalog, errors, the cost policy, plant and reference
 * lookups, number sequences, data-quality issues, the recalculation queue and the mapping of
 * constraint violations to stable error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { CostPolicy, IssueSeverity, Ref } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  Conflict,
  DomainError,
  NotFound,
  PermissionDenied,
  ValidationFailed,
  VersionConflict,
} from '@mom/kernel';
import {
  pgError,
  type ChangeSet,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { CostRecord } from '../domain/rules';
import { localDay as tzDay, zoned } from '../domain/time';
import { inSequence, isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';
import type { Env } from './events';

export const S = 'cost_performance';

export const PERMISSIONS = {
  COST_READ: 'cost_performance.cost.read',
  BREAKDOWN_READ: 'cost_performance.cost_breakdown.read',
  LABOR_READ: 'cost_performance.labor_cost.read',
  COMPENSATION_VIEW: 'cost_performance.compensation.view',
  PERFORMANCE_READ: 'cost_performance.performance.read',
  DOWNTIME_RECORD: 'cost_performance.downtime.record',
  DOWNTIME_VERIFY: 'cost_performance.downtime.verify',
  RATE_READ: 'cost_performance.rate.read',
  RATE_MANAGE: 'cost_performance.rate.manage',
  RATE_APPROVE: 'cost_performance.rate.approve',
  CALCULATION_RUN: 'cost_performance.calculation.run',
  ADJUSTMENT_CREATE: 'cost_performance.adjustment.create',
  ADJUSTMENT_APPROVE: 'cost_performance.adjustment.approve',
  ALLOCATION_MANAGE: 'cost_performance.allocation.manage',
  PERIOD_MANAGE: 'cost_performance.period.manage',
  PERIOD_RECALCULATE_CLOSED: 'cost_performance.period.recalculate_closed',
  CONFIG_MANAGE: 'cost_performance.config.manage',
  REPORT_READ: 'cost_performance.report.read',
  REPORT_EXPORT: 'cost_performance.report.export',
  AUDIT_READ: 'cost_performance.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

/** Approvals are human decisions (plan §9.3). */
export function refuseAgent(principal: Principal): void {
  if (principal.kind === 'agent') {
    throw new PermissionDenied('Agents cannot approve or verify', { code: 'AGENT_CANNOT_APPROVE' });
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

export function checkVersion(ctx: CommandContext, version: number, label: string): void {
  const expected = ctx.meta.expectedVersion;
  if (expected !== null && expected !== version) {
    throw new VersionConflict(
      `${label} was modified (expected version ${expected}, current ${version})`,
      { details: { expected_version: expected, current_version: version } },
    );
  }
}

/** Separation of duties (policy `sod_enabled`): the submitter / reporter may not decide. */
export function checkSod(policy: CostPolicy, by: string | null, userId: string, what: string) {
  if (policy.sod_enabled && by && by === userId) {
    throw conflict('SOD_VIOLATION', `The person who ${what} cannot approve or verify it`);
  }
}

// -- policy ------------------------------------------------------------------------------------------
export type PolicySettings = Omit<CostPolicy, 'version' | 'updated_at'>;

/** Configuration defaults until an administrator saves the policy (settings screen shows them). */
export const DEFAULT_POLICY: PolicySettings = {
  base_currency: 'USD',
  inventory_currency: 'USD',
  money_scale: 2,
  variance_threshold_pct: '10',
  oee_target_pct: '85',
  utilization_target_pct: '75',
  planned_time_basis: 'calendar',
  utilization_basis: 'scheduled',
  charge_setup_time: false,
  sod_enabled: true,
  overtime_premium_enabled: true,
};

interface PolicyRow {
  base_currency: string;
  inventory_currency: string;
  money_scale: number;
  variance_threshold_pct: string;
  oee_target_pct: string;
  utilization_target_pct: string;
  planned_time_basis: CostPolicy['planned_time_basis'];
  utilization_basis: CostPolicy['utilization_basis'];
  charge_setup_time: boolean;
  sod_enabled: boolean;
  overtime_premium_enabled: boolean;
  version: number;
  updated_at: unknown;
}

const trim = (v: string) => (v.includes('.') ? v.replace(/0+$/, '').replace(/\.$/, '') : v);

export async function loadPolicy(db: Queryable): Promise<CostPolicy> {
  const r = await one<PolicyRow>(
    db,
    sql`SELECT base_currency, inventory_currency, money_scale, variance_threshold_pct::text,
          oee_target_pct::text, utilization_target_pct::text, planned_time_basis, utilization_basis,
          charge_setup_time, sod_enabled, overtime_premium_enabled, version, updated_at
        FROM cost_performance.cost_policy LIMIT 1`,
  );
  if (!r) return { ...DEFAULT_POLICY, version: 0, updated_at: null };
  return {
    base_currency: r.base_currency,
    inventory_currency: r.inventory_currency,
    money_scale: Number(r.money_scale),
    variance_threshold_pct: trim(r.variance_threshold_pct),
    oee_target_pct: trim(r.oee_target_pct),
    utilization_target_pct: trim(r.utilization_target_pct),
    planned_time_basis: r.planned_time_basis,
    utilization_basis: r.utilization_basis,
    charge_setup_time: r.charge_setup_time,
    sod_enabled: r.sod_enabled,
    overtime_premium_enabled: r.overtime_premium_enabled,
    version: r.version,
    updated_at: isoOrNull(r.updated_at),
  };
}

// -- plants ------------------------------------------------------------------------------------------
export interface SiteRow {
  id: string;
  code: string;
  name: string;
  time_zone: string;
  status: string;
}

export const getSite = (db: Queryable, siteId: string) =>
  one<SiteRow>(
    db,
    sql`SELECT id, code, name, time_zone, status FROM cost_performance.site_ref WHERE id = ${siteId}`,
  );

export async function requireSite(db: Queryable, siteId: string, field = 'site_id') {
  const site = await getSite(db, siteId);
  if (!site) throw invalid('SITE_NOT_FOUND', 'Plant not found', field);
  return site;
}

export async function siteZone(db: Queryable, siteId: string): Promise<string> {
  return (await getSite(db, siteId))?.time_zone ?? 'UTC';
}

export const localDay = (now: Date | number, timeZone: string) =>
  tzDay(typeof now === 'number' ? now : now.getTime(), timeZone);

/** Plant-local [start of `from`, start of the day after `to`) in epoch ms. */
export const dayRange = (from: string, to: string, timeZone: string): [number, number] => [
  zoned(from, '00:00', timeZone),
  zoned(to, '00:00', timeZone) + 86_400_000,
];

// -- reference lookups -------------------------------------------------------------------------------
export const ids = (values: readonly (string | null | undefined)[]) => [
  ...new Set(values.filter((x): x is string => Boolean(x))),
];

export async function byId<T extends { id: string }>(
  db: Queryable,
  table: string,
  columns: string,
  values: readonly (string | null | undefined)[],
): Promise<Map<string, T>> {
  const unique = ids(values);
  if (unique.length === 0) return new Map();
  const r = await rows<T>(
    db,
    sql`SELECT ${sql.raw(columns)} FROM ${sql.raw(`${S}.${table}`)} WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((x) => [x.id, x]));
}

export type RefTable =
  | 'item_ref'
  | 'work_center_ref'
  | 'workstation_ref'
  | 'machine_ref'
  | 'employee_ref'
  | 'downtime_reason'
  | 'production_order_ref';
const REF_COLUMNS: Record<RefTable, string> = {
  item_ref: 'id, code, name',
  work_center_ref: 'id, code, name',
  workstation_ref: 'id, code, name',
  machine_ref: 'id, machine_code AS code, name',
  employee_ref: 'id, employee_number AS code, display_name AS name',
  downtime_reason: 'id, code, name',
  production_order_ref: 'id, order_number AS code, order_number AS name',
};

/** Resolver of {id, code, name}; unknown ids resolve to a visible placeholder, never dropped. */
export async function refs(
  db: Queryable,
  table: RefTable,
  values: readonly (string | null | undefined)[],
): Promise<(id: string | null | undefined) => Ref | null> {
  const map = await byId<Ref>(db, table, REF_COLUMNS[table], values);
  return (id) => (id ? (map.get(id) ?? { id, code: '?', name: '(not synchronized)' }) : null);
}

export const refOf = (r: (id: string) => Ref | null, id: string): Ref =>
  r(id) ?? { id, code: '?', name: '(not synchronized)' };

export async function manyRefs(
  db: Queryable,
  values: {
    items?: (string | null)[];
    machines?: (string | null)[];
    employees?: (string | null)[];
  },
) {
  const [item, machine, employee] = await inSequence([
    () => refs(db, 'item_ref', values.items ?? []),
    () => refs(db, 'machine_ref', values.machines ?? []),
    () => refs(db, 'employee_ref', values.employees ?? []),
  ]);
  return { item, machine, employee };
}

// -- numbering ---------------------------------------------------------------------------------------
export async function nextNumber(db: Queryable, tenantId: string, kind: string, prefix: string) {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO cost_performance.number_sequence (tenant_id, kind, next_value)
        VALUES (${tenantId}, ${kind}, 2)
        ON CONFLICT (tenant_id, kind)
        DO UPDATE SET next_value = cost_performance.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

// -- data-quality issues -----------------------------------------------------------------------------
export interface IssueInput {
  code: string;
  severity: IssueSeverity;
  message: string;
  details?: Record<string, unknown>;
}

/** Issues raised outside a subject's calculation; a recalculation does not resolve them. */
const EXTERNAL_CODES = ['CLOSED_PERIOD_CHANGE', 'DOWNTIME_OVERLAP', 'NO_ALLOCATION_BASIS'];

/**
 * Upsert the subject's current issues (one open row per code, occurrences counted) and resolve
 * the open ones the calculation no longer finds. New error-severity issues publish an event.
 */
export async function syncIssues(
  env: Env,
  subject: { siteId: string; type: string; id: string; runId: string | null; day?: string | null },
  issues: readonly IssueInput[],
  options: { resolveMissing?: boolean } = {},
): Promise<number> {
  const subjectDay = subject.day ?? '1970-01-01';
  const byCode = new Map<string, IssueInput>();
  for (const i of issues) if (!byCode.has(i.code)) byCode.set(i.code, i);
  for (const i of byCode.values()) {
    const r = await one<{ id: string; inserted: boolean }>(
      env.tx,
      sql`INSERT INTO cost_performance.data_quality_issue (id, tenant_id, site_id, run_id, subject_type,
            subject_id, subject_day, code, severity, message, details, status, occurrences, first_seen_at, last_seen_at)
          VALUES (${uuid7()}, ${env.tenantId}, ${subject.siteId}, ${subject.runId}, ${subject.type},
            ${subject.id}, ${subjectDay}, ${i.code}, ${i.severity}, ${i.message}, ${JSON.stringify(i.details ?? {})}::jsonb,
            'open', 1, ${env.now}, ${env.now})
          ON CONFLICT (tenant_id, subject_type, subject_id, subject_day, code) WHERE status = 'open'
          DO UPDATE SET occurrences = cost_performance.data_quality_issue.occurrences + 1,
            last_seen_at = EXCLUDED.last_seen_at, message = EXCLUDED.message, details = EXCLUDED.details,
            severity = EXCLUDED.severity, run_id = COALESCE(EXCLUDED.run_id, cost_performance.data_quality_issue.run_id)
          RETURNING id, (xmax = 0) AS inserted`,
    );
    if (r?.inserted && i.severity === 'error') {
      env.sink(
        CostRecord.of('DataQualityIssue', 'data_quality', {
          id: r.id,
          tenant_id: env.tenantId,
        }).event(
          'issue_detected',
          env.now,
          {
            issue_id: r.id,
            subject_type: subject.type,
            subject_id: subject.id,
            code: i.code,
            message: i.message,
          },
          subject.siteId,
        ),
      );
    }
  }
  if (options.resolveMissing !== false) {
    const keep = [...byCode.keys(), ...EXTERNAL_CODES];
    await env.tx.execute(sql`
      UPDATE cost_performance.data_quality_issue
         SET status = 'resolved', resolved_at = ${env.now}, resolved_by = ${env.userId}
       WHERE subject_type = ${subject.type} AND subject_id = ${subject.id} AND subject_day = ${subjectDay}
         AND status = 'open'
         AND NOT (code = ANY(${`{${keep.join(',')}}`}::text[]))`);
  }
  return byCode.size;
}

// -- recalculation queue -----------------------------------------------------------------------------
export type QueueSubject = 'production_order' | 'machine_day';
const NO_DAY = '1970-01-01';

/** Queue a subject for recalculation (deduplicated; an existing request is made due again). */
export async function enqueue(
  env: Pick<Env, 'tx' | 'tenantId' | 'now'>,
  type: QueueSubject,
  subjectId: string,
  reason: string,
  options: { day?: string | null; siteId?: string | null; delayMs?: number } = {},
): Promise<void> {
  const notBefore = new Date(env.now.getTime() + (options.delayMs ?? 0));
  await env.tx.execute(sql`
    INSERT INTO cost_performance.recalculation_request (id, tenant_id, site_id, subject_type, subject_id, day,
      reason, requested_at, attempts, not_before)
    VALUES (${uuid7()}, ${env.tenantId}, ${options.siteId ?? null}, ${type}, ${subjectId},
      ${options.day ?? NO_DAY}, ${reason.slice(0, 200)}, ${env.now}, 0, ${notBefore})
    ON CONFLICT (tenant_id, subject_type, subject_id, day) DO UPDATE SET
      reason = EXCLUDED.reason, requested_at = EXCLUDED.requested_at, attempts = 0, last_error = NULL,
      not_before = LEAST(cost_performance.recalculation_request.not_before, EXCLUDED.not_before)`);
}

/** Queue every machine-day touched by [from, to) of a machine in its plant's time zone. */
export async function enqueueMachineDays(
  env: Pick<Env, 'tx' | 'tenantId' | 'now'>,
  machineId: string,
  from: Date,
  to: Date,
  reason: string,
): Promise<void> {
  const m = await one<{ site_id: string; time_zone: string | null }>(
    env.tx,
    sql`SELECT m.site_id, s.time_zone FROM cost_performance.machine_ref m
        LEFT JOIN cost_performance.site_ref s ON s.id = m.site_id WHERE m.id = ${machineId}`,
  );
  const tz = m?.time_zone ?? 'UTC';
  const end = Math.max(from.getTime(), Math.min(to.getTime(), env.now.getTime() + 86_400_000));
  let d = localDay(from.getTime(), tz);
  const last = localDay(end, tz);
  for (let n = 0; n < 62 && d <= last; n += 1) {
    await enqueue(env, 'machine_day', machineId, reason, { day: d, siteId: m?.site_id ?? null });
    d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  }
}

// -- errors from constraints -------------------------------------------------------------------------
export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  ex_labor_cost_rate_active_range: {
    code: 'RATE_OVERLAP',
    message: 'An active labor rate for the same scope already covers part of this period',
  },
  ex_machine_cost_rate_active_range: {
    code: 'RATE_OVERLAP',
    message: 'An active machine rate for the same scope already covers part of this period',
  },
  ex_standard_cost_active_range: {
    code: 'RATE_OVERLAP',
    message: 'An active standard cost for the item already covers part of this period',
  },
  uq_exchange_rate: {
    code: 'EXCHANGE_RATE_EXISTS',
    message: 'A rate for this currency pair and date exists',
  },
  uq_downtime_reason_code: { code: 'REASON_EXISTS', message: 'A reason with this code exists' },
  uq_cost_period: { code: 'PERIOD_EXISTS', message: 'The period already exists for this plant' },
  uq_allocation_rule_code: { code: 'RULE_EXISTS', message: 'A rule with this code exists' },
  uq_downtime_event_machine_start: {
    code: 'DOWNTIME_EXISTS',
    message: 'The machine already has a downtime incident starting at this time',
  },
  uq_cost_adjustment_reverses: {
    code: 'ALREADY_REVERSED',
    message: 'The adjustment is already reversed',
  },
  uq_performance_calendar_site: {
    code: 'CALENDAR_EXISTS',
    message: 'The plant already has a performance calendar',
  },
  ck_ideal_cycle_time_range: {
    code: 'RANGE_INVALID',
    message: 'The end must not be before the start',
  },
  ck_labor_cost_rate_range: {
    code: 'RANGE_INVALID',
    message: 'The end must not be before the start',
  },
  ck_machine_cost_rate_range: {
    code: 'RANGE_INVALID',
    message: 'The end must not be before the start',
  },
  ck_standard_cost_range: {
    code: 'RANGE_INVALID',
    message: 'The end must not be before the start',
  },
  ck_cost_pool_amount: {
    code: 'POOL_INVALID',
    message: 'The amount must not be negative and the period must end on or after its start',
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
  if (pg && ['23505', '23P01', '23514'].includes(pg.code ?? '')) {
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

// -- persistence and paging helpers ------------------------------------------------------------------
export async function guardedUpdate(
  db: Queryable,
  table: string,
  id: string,
  expectedVersion: number,
  set: SQL,
): Promise<void> {
  const result = await db.execute(
    sql`UPDATE ${sql.raw(`${S}.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

export const touch = (env: { now: Date; userId: string }) =>
  sql`version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}`;

export const changed = (values: object): ChangeSet =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, { from: null, to: v as never }]),
  );

export function diff(before: Record<string, unknown>, after: Record<string, unknown>): ChangeSet {
  const out: ChangeSet = {};
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    const old = before[k] ?? null;
    if (JSON.stringify(old) !== JSON.stringify(v ?? null))
      out[k] = { from: old as never, to: (v ?? null) as never };
  }
  return out;
}

export const csv = (value: string | undefined) =>
  value
    ? value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

export const textList = (values: readonly string[]) =>
  sql`${`{${values.map((v) => `"${v.replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[]`;

/** Keyset cursor (sort timestamp|id) for newest-first lists. */
export const cursorOf = (at: unknown, id: string) =>
  Buffer.from(`${new Date(at as string).toISOString()}|${id}`).toString('base64url');
export function cursorWhere(cursor: string | undefined, column: string): SQL | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!at || !id || Number.isNaN(Date.parse(at))) return null;
  return sql`(${sql.raw(column)}, id) < (${new Date(at)}, ${id})`;
}
export function page<T extends { id: string }>(items: T[], limit: number, at: (t: T) => unknown) {
  const more = items.length > limit;
  const list = more ? items.slice(0, limit) : items;
  const last = list[list.length - 1];
  return { items: list, next_cursor: more && last ? cursorOf(at(last), last.id) : null };
}

/** The caller's plants for `permission` (null = every plant). */
export const sitesOf = (principal: Principal, permission: string): Set<string> | null =>
  principal.sitesWith(permission);
