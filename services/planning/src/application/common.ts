/**
 * Shared application helpers: permission catalog, errors, plant and reference lookups, the
 * planning policy, number sequences, version-guarded updates and the mapping of constraint
 * violations (unique, exclusion, check) to stable error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  PlanningPolicyBody,
  SchedulingStrategy,
  type PlanningPolicy,
  type Ref,
} from '@mom/contracts';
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
import { localDay as tzDay, zoned } from '../domain/time';
import { inSequence, isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';

export const PERMISSIONS = {
  PLAN_READ: 'planning.plan.read',
  PLAN_MANAGE: 'planning.plan.manage',
  PLAN_APPROVE: 'planning.plan.approve',
  CAPACITY_READ: 'planning.capacity.read',
  CAPACITY_CALCULATE: 'planning.capacity.calculate',
  RESOURCE_READ: 'planning.resource.read',
  MATERIAL_READ: 'planning.material.read',
  MATERIAL_REQUEST: 'planning.material.request_procurement',
  SCHEDULE_READ: 'planning.schedule.read',
  SCHEDULE_CREATE: 'planning.schedule.create',
  SCHEDULE_APPROVE: 'planning.schedule.approve',
  SCHEDULE_PUBLISH: 'planning.schedule.publish',
  SCHEDULE_LOCK: 'planning.schedule.lock',
  REVISION_CREATE: 'planning.revision.create',
  REVISION_APPROVE: 'planning.revision.approve',
  PRIORITY_CHANGE: 'planning.priority.change',
  PRIORITY_OVERRIDE: 'planning.priority.override',
  EXCEPTION_MANAGE: 'planning.exception.manage',
  REPORT_READ: 'planning.report.read',
  CONFIG_MANAGE: 'planning.config.manage',
  AUDIT_READ: 'planning.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

export function authorizeAny(principal: Principal, permission: string): void {
  if (!principal.hasAnyPermission(permission)) {
    throw new PermissionDenied(`Missing permission ${permission}`, { details: { permission } });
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

/** Segregation of duties: the submitter may not approve (policy). */
export function checkSod(policy: PlanningPolicy, submittedBy: string | null, userId: string) {
  if (policy.sod_submitter_cannot_approve && submittedBy && submittedBy === userId) {
    throw conflict('SOD_VIOLATION', 'The person who submitted cannot approve');
  }
}

// -- plants --------------------------------------------------------------------------------------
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
    sql`SELECT id, code, name, time_zone, status FROM planning.site_ref WHERE id = ${siteId}`,
  );

export async function requireActiveSite(db: Queryable, siteId: string, field = 'site_id') {
  const site = await getSite(db, siteId);
  if (!site) throw invalid('SITE_NOT_FOUND', 'Plant not found', field);
  if (site.status !== 'active') throw invalid('SITE_INACTIVE', 'The plant is inactive', field);
  return site;
}

export async function siteZone(db: Queryable, siteId: string): Promise<string> {
  return (await getSite(db, siteId))?.time_zone ?? 'UTC';
}

/** Plant-local calendar date. */
export const localDay = (now: Date | number, timeZone: string) =>
  tzDay(typeof now === 'number' ? now : now.getTime(), timeZone);

/** Plant-local end of a date (start of the next day). */
export const endOfDay = (day: string, timeZone: string) =>
  zoned(day, '00:00', timeZone) + 86_400_000;

// -- reference lookups ---------------------------------------------------------------------------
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
    sql`SELECT ${sql.raw(columns)} FROM ${sql.raw(`planning.${table}`)} WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((x) => [x.id, x]));
}

type RefTable =
  | 'item_ref'
  | 'work_center_ref'
  | 'workstation_ref'
  | 'machine_ref'
  | 'planning_calendar'
  | 'employee_ref';
const REF_COLUMNS: Record<RefTable, string> = {
  item_ref: 'id, code, name',
  work_center_ref: 'id, code, name',
  workstation_ref: 'id, code, name',
  machine_ref: 'id, machine_code AS code, name',
  planning_calendar: 'id, code, name',
  employee_ref: 'id, employee_number AS code, display_name AS name',
};

/** Resolver of {id, code, name} for ids of one reference table. */
export async function refs(
  db: Queryable,
  table: RefTable,
  values: readonly (string | null | undefined)[],
): Promise<(id: string | null | undefined) => Ref | null> {
  const map = await byId<Ref>(db, table, REF_COLUMNS[table], values);
  return (id) => (id ? (map.get(id) ?? { id, code: '?', name: '(unknown)' }) : null);
}

/** Resolver of any planning resource (machine, workstation, work center) by id. */
export async function resourceRefs(db: Queryable, values: readonly (string | null | undefined)[]) {
  const [m, w, c, e] = await inSequence([
    () => byId<Ref>(db, 'machine_ref', REF_COLUMNS.machine_ref, values),
    () => byId<Ref>(db, 'workstation_ref', REF_COLUMNS.workstation_ref, values),
    () => byId<Ref>(db, 'work_center_ref', REF_COLUMNS.work_center_ref, values),
    () => byId<Ref>(db, 'employee_ref', REF_COLUMNS.employee_ref, values),
  ]);
  return (id: string | null | undefined): Ref | null =>
    id
      ? (m.get(id) ??
        w.get(id) ??
        c.get(id) ??
        e.get(id) ?? { id, code: '?', name: '(unknown resource)' })
      : null;
}

export interface OrderRow {
  id: string;
  site_id: string;
  order_number: string;
  item_id: string;
  uom: string;
  status: string;
  planned_quantity: string;
  released_quantity: string | null;
  finished_good_quantity: string;
  scrap_quantity: string;
  bom_id: string | null;
  routing_id: string | null;
  planned_start_at: unknown;
  planned_end_at: unknown;
  actual_start_at: unknown;
  actual_end_at: unknown;
  synced_at: unknown;
}

export const ORDER_COLUMNS = `id, site_id, order_number, item_id, uom, status, planned_quantity::text,
  released_quantity::text, finished_good_quantity::text, scrap_quantity::text, bom_id, routing_id,
  planned_start_at, planned_end_at, actual_start_at, actual_end_at, synced_at`;

export const findOrders = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<OrderRow>(db, 'production_order_ref', ORDER_COLUMNS, values);

/** Orders planning may plan and schedule (not finished, cancelled or rejected). */
export const PLANNABLE_ORDER: readonly string[] = [
  'draft',
  'confirmed',
  'planned',
  'released',
  'in_progress',
  'on_hold',
];
export const CLOSED_ORDER: readonly string[] = ['completed', 'closed', 'cancelled', 'rejected'];

/** Order references {id, order_number, item, status}. */
export async function orderRefs(db: Queryable, values: readonly (string | null | undefined)[]) {
  const orders = await findOrders(db, values);
  const item = await refs(
    db,
    'item_ref',
    [...orders.values()].map((o) => o.item_id),
  );
  return (id: string) => {
    const o = orders.get(id);
    return o
      ? { id, order_number: o.order_number, item: item(o.item_id), status: o.status }
      : { id, order_number: '?', item: null, status: 'unknown' };
  };
}

// -- policy --------------------------------------------------------------------------------------
export type PolicySettings = Omit<PlanningPolicy, 'version' | 'updated_at'>;

export const DEFAULT_POLICY: PolicySettings = {
  default_strategy: SchedulingStrategy.parse({}),
  default_horizon_days: 14,
  frozen_window_hours: 0,
  require_plan_approval: true,
  require_version_approval: true,
  revision_types_requiring_approval: [
    'manual',
    'urgent_order',
    'priority_change',
    'quantity_change',
    'other',
  ],
  sod_submitter_cannot_approve: false,
  assumed_repair_hours: 4,
  priority_weights: {
    level: 40,
    due_date: 25,
    critical_ratio: 15,
    progress: 5,
    age: 5,
    material: 5,
    customer: 5,
  },
  escalation_days: 2,
  escalation_progress_below_pct: 50,
  bottleneck_threshold_pct: 95,
  underutilized_threshold_pct: 40,
  adherence_tolerance_minutes: 30,
  stale_snapshot_hours: 24,
  sync_run_max_operations: 400,
  approval_engine: 'module',
};

export async function loadPolicy(db: Queryable): Promise<PlanningPolicy> {
  const r = await one<{ settings: Record<string, unknown>; version: number; updated_at: unknown }>(
    db,
    sql`SELECT settings, version, updated_at FROM planning.planning_policy LIMIT 1`,
  );
  const parsed = PlanningPolicyBody.safeParse(r?.settings ?? {});
  const s = parsed.success ? parsed.data : {};
  const settings: PolicySettings = { ...DEFAULT_POLICY };
  for (const [k, v] of Object.entries(s))
    if (v !== undefined) (settings as unknown as Record<string, unknown>)[k] = v;
  return { ...settings, version: r?.version ?? 0, updated_at: isoOrNull(r?.updated_at) };
}

// -- persistence helpers -------------------------------------------------------------------------
export async function guardedUpdate(
  db: Queryable,
  table: string,
  id: string,
  expectedVersion: number,
  set: SQL,
): Promise<void> {
  const result = await db.execute(
    sql`UPDATE ${sql.raw(`planning.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. PP-000001. */
export async function nextNumber(db: Queryable, tenantId: string, key: string, prefix: string) {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO planning.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = planning.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_planning_calendar_code: {
    code: 'CALENDAR_EXISTS',
    message: 'A calendar with this code exists',
  },
  uq_planning_calendar_default: {
    code: 'DEFAULT_CALENDAR_EXISTS',
    message: 'The plant already has a default calendar',
  },
  uq_planning_calendar_shift: {
    code: 'SHIFT_DUPLICATE',
    message: 'A shift code is used twice on the same day',
  },
  uq_resource_capacity_profile: {
    code: 'PROFILE_EXISTS',
    message: 'The resource already has a capacity profile',
  },
  uq_production_plan_order: {
    code: 'ORDER_DUPLICATE',
    message: 'An order is listed twice in the plan',
  },
  uq_schedule_version_published: {
    code: 'ALREADY_PUBLISHED',
    message: 'Another version of this schedule was published at the same time',
  },
  uq_schedule_revision_open: {
    code: 'REVISION_OPEN',
    message: 'The schedule already has an open revision; finish or cancel it first',
  },
  uq_order_priority_order: { code: 'PRIORITY_EXISTS', message: 'The order already has a priority' },
  ex_resource_reservation_overlap: {
    code: 'RESERVATION_CONFLICT',
    message:
      'A resource is already reserved in this time by another published schedule (double booking refused)',
  },
  ck_production_plan_period: {
    code: 'PERIOD_INVALID',
    message: 'The period must end on or after its start',
  },
  ck_production_plan_order_dates: {
    code: 'DATES_INVALID',
    message: 'An order must end after it starts',
  },
  ck_production_plan_order_quantity: {
    code: 'QUANTITY_INVALID',
    message: 'Quantities must be positive',
  },
  ck_production_schedule_horizon: {
    code: 'HORIZON_INVALID',
    message: 'The horizon must end after it starts',
  },
  ck_capacity_plan_window: {
    code: 'WINDOW_INVALID',
    message: 'The window must end on or after its start',
  },
  ck_planning_calendar_exception_times: {
    code: 'TIMES_REQUIRED',
    message: 'Custom hours and extra shifts need a start and end time',
  },
  ck_order_priority_override: { code: 'REASON_REQUIRED', message: 'An override needs a reason' },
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

export const inList = (column: SQL, values: readonly string[]): SQL =>
  sql`${column} IN (${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;

export const changed = (values: object): ChangeSet =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, { from: null, to: v }]),
  );

export function diff(before: Record<string, unknown>, after: Record<string, unknown>): ChangeSet {
  const out: ChangeSet = {};
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    const old = before[k] ?? null;
    if (JSON.stringify(old) !== JSON.stringify(v ?? null)) out[k] = { from: old, to: v ?? null };
  }
  return out;
}

export const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
export const pct = (a: number, b: number): string | null =>
  b > 0 ? ((a * 100) / b).toFixed(1) : null;
/** Minutes as a decimal string with at most 2 places. */
export const mins = (n: number) => String(Math.round(n * 100) / 100);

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

export const touch = (
  ctx: { now: Date; principal: { id: string } } | { now: Date; userId: string },
) =>
  sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${'userId' in ctx ? ctx.userId : ctx.principal.id}`;

/** Keyset cursor (created_at|id) for newest-first lists. */
export const cursorOf = (createdAt: unknown, id: string) =>
  Buffer.from(`${new Date(createdAt as string).toISOString()}|${id}`).toString('base64url');
export function cursorWhere(cursor: string | undefined, column = 'created_at'): SQL | null {
  if (!cursor) return null;
  const [at, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!at || !id) return null;
  return sql`(${sql.raw(column)}, id) < (${new Date(at)}, ${id})`;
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
