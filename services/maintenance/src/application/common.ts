/**
 * Shared application helpers: permission catalog, error helpers, reference loaders (plants,
 * machines, employees, items, failure codes), the maintenance policy, number sequences,
 * version-guarded updates and the mapping of constraint violations to stable error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type {
  CodeRef,
  EmployeeSummaryRef,
  MachineSummary,
  MaintenanceItemSummary,
  MaintenancePolicy,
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
import { isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';

export const PERMISSIONS = {
  WO_READ: 'maintenance.work_order.read',
  WO_CREATE: 'maintenance.work_order.create',
  WO_APPROVE: 'maintenance.work_order.approve',
  WO_PLAN: 'maintenance.work_order.plan',
  WO_EXECUTE: 'maintenance.work_order.execute',
  WO_INSPECT: 'maintenance.work_order.inspect',
  WO_CLOSE: 'maintenance.work_order.close',
  WO_REOPEN: 'maintenance.work_order.reopen',
  PM_READ: 'maintenance.preventive.read',
  PM_MANAGE: 'maintenance.preventive.manage',
  BREAKDOWN_READ: 'maintenance.breakdown.read',
  BREAKDOWN_REPORT: 'maintenance.breakdown.report',
  BREAKDOWN_MANAGE: 'maintenance.breakdown.manage',
  DOWNTIME_READ: 'maintenance.downtime.read',
  DOWNTIME_RECORD: 'maintenance.downtime.record',
  LABOR_RECORD: 'maintenance.labor.record',
  LABOR_MANAGE: 'maintenance.labor.manage',
  MATERIAL_PLAN: 'maintenance.material.plan',
  COST_READ: 'maintenance.cost.read',
  COST_RECORD: 'maintenance.cost.record',
  COST_APPROVE: 'maintenance.cost.approve',
  REPORT_READ: 'maintenance.report.read',
  CONFIG_MANAGE: 'maintenance.config.manage',
  EVENT_READ: 'maintenance.event.read',
  AUDIT_READ: 'maintenance.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

/** Organization-wide records: the permission in at least one plant (or organization-wide). */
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

/** Separation of duties: the same person may not do both steps. */
export function differentPerson(
  first: string | null,
  second: string,
  message: string,
  code = 'SELF_APPROVAL',
): void {
  if (first && first === second) throw conflict(code, message);
}

export function checkVersion(ctx: CommandContext, version: number, label: string): void {
  const expected = ctx.meta.expectedVersion;
  if (expected !== null && expected !== version) {
    throw new VersionConflict(
      `${label} was modified (expected version ${expected}, current ${version})`,
      { details: { expected_version: expected, current_version: version } },
    );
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

export async function getSite(db: Queryable, siteId: string): Promise<SiteRow | null> {
  return one<SiteRow>(
    db,
    sql`SELECT id, code, name, time_zone, status FROM maintenance.site_ref WHERE id = ${siteId}`,
  );
}

export async function requireActiveSite(db: Queryable, siteId: string, field = 'site_id') {
  const site = await getSite(db, siteId);
  if (!site) throw invalid('SITE_NOT_FOUND', 'Plant not found', field);
  if (site.status !== 'active') throw invalid('SITE_INACTIVE', 'The plant is inactive', field);
  return site;
}

/** Calendar date in the plant's time zone. */
export function localDay(now: Date, timeZone: string | null | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone ?? 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export async function siteDay(db: Queryable, siteId: string, now: Date): Promise<string> {
  return localDay(now, (await getSite(db, siteId))?.time_zone);
}

// -- machines ------------------------------------------------------------------------------------
export interface MachineRow {
  id: string;
  tenant_id: string;
  site_id: string;
  machine_code: string;
  name: string;
  category_id: string | null;
  work_center_id: string | null;
  production_line_id: string | null;
  lifecycle_status: string;
}

const NOT_MAINTAINABLE = new Set(['retired', 'disposed']);

export async function findMachines(db: Queryable, ids: readonly string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map<string, MachineRow>();
  const r = await rows<MachineRow>(
    db,
    sql`SELECT id, tenant_id, site_id, machine_code, name, category_id, work_center_id, production_line_id,
               lifecycle_status
        FROM maintenance.machine_ref WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((m) => [m.id, m]));
}

/** A machine of the plant that may receive maintenance work. */
export async function requireMachine(
  db: Queryable,
  machineId: string,
  siteId: string,
  field = 'machine_id',
): Promise<MachineRow> {
  const m = (await findMachines(db, [machineId])).get(machineId);
  if (!m) {
    throw invalid(
      'MACHINE_NOT_FOUND',
      'Machine not found (not yet synchronised from resources?)',
      field,
    );
  }
  if (m.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The machine belongs to another plant', field);
  if (NOT_MAINTAINABLE.has(m.lifecycle_status)) {
    throw invalid(
      'MACHINE_NOT_MAINTAINABLE',
      `Machine ${m.machine_code} is ${m.lifecycle_status}`,
      field,
    );
  }
  return m;
}

export const machineSummary = (
  m: MachineRow | undefined,
  id: string,
  siteId: string,
): MachineSummary =>
  m
    ? {
        id: m.id,
        machine_code: m.machine_code,
        name: m.name,
        site_id: m.site_id,
        category_id: m.category_id,
        production_line_id: m.production_line_id,
      }
    : {
        id,
        machine_code: '?',
        name: '(unknown machine)',
        site_id: siteId,
        category_id: null,
        production_line_id: null,
      };

export async function machineRefs(db: Queryable, ids: readonly string[]) {
  const map = await findMachines(db, ids);
  return (id: string, siteId: string) => machineSummary(map.get(id), id, siteId);
}

// -- employees -----------------------------------------------------------------------------------
export interface EmployeeRow {
  id: string;
  employee_number: string;
  display_name: string;
  employment_status: string;
  primary_site_id: string;
  site_ids: string[];
  user_id: string | null;
}

export async function findEmployees(db: Queryable, ids: readonly (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (unique.length === 0) return new Map<string, EmployeeRow>();
  const r = await rows<EmployeeRow>(
    db,
    sql`SELECT id, employee_number, display_name, employment_status, primary_site_id, site_ids, user_id
        FROM maintenance.employee_ref WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((e) => [e.id, e]));
}

export const employeeSummary = (e: EmployeeRow | undefined, id: string): EmployeeSummaryRef =>
  e
    ? { id: e.id, employee_number: e.employee_number, display_name: e.display_name }
    : { id, employee_number: '?', display_name: '(unknown employee)' };

export async function employeeRefs(db: Queryable, ids: readonly (string | null)[]) {
  const map = await findEmployees(db, ids);
  return (id: string) => employeeSummary(map.get(id), id);
}

export async function requireEmployee(
  db: Queryable,
  employeeId: string,
  siteId: string | null,
  field = 'employee_id',
): Promise<EmployeeRow> {
  const e = (await findEmployees(db, [employeeId])).get(employeeId);
  if (!e) throw invalid('EMPLOYEE_NOT_FOUND', 'Employee not found', field);
  if (e.employment_status !== 'active' && e.employment_status !== 'onboarding') {
    throw invalid('EMPLOYEE_INACTIVE', `Employee ${e.employee_number} is not employed`, field);
  }
  if (siteId && e.primary_site_id !== siteId && !(e.site_ids ?? []).includes(siteId)) {
    throw invalid(
      'WRONG_PLANT',
      `Employee ${e.employee_number} does not work at this plant`,
      field,
    );
  }
  return e;
}

/** The employee linked to the signed-in user, if any. */
export async function employeeOfUser(db: Queryable, userId: string): Promise<EmployeeRow | null> {
  return one<EmployeeRow>(
    db,
    sql`SELECT id, employee_number, display_name, employment_status, primary_site_id, site_ids, user_id
        FROM maintenance.employee_ref WHERE user_id = ${userId} LIMIT 1`,
  );
}

// -- items ---------------------------------------------------------------------------------------
export interface ItemRow {
  id: string;
  code: string;
  name: string;
  item_type: string;
  base_uom: string;
  status: string;
}

export async function findItems(db: Queryable, ids: readonly (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (unique.length === 0) return new Map<string, ItemRow>();
  const r = await rows<ItemRow>(
    db,
    sql`SELECT id, code, name, item_type, base_uom, status FROM maintenance.item_ref
        WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((i) => [i.id, i]));
}

export async function requireItem(db: Queryable, itemId: string, field = 'item_id') {
  const i = (await findItems(db, [itemId])).get(itemId);
  if (!i) {
    throw invalid(
      'ITEM_NOT_FOUND',
      'Item not found (not yet synchronised from the item master?)',
      field,
    );
  }
  if (i.status === 'obsolete') throw invalid('ITEM_OBSOLETE', `Item ${i.code} is obsolete`, field);
  return i;
}

export const itemSummary = (i: ItemRow | undefined, id: string): MaintenanceItemSummary =>
  i
    ? { id: i.id, code: i.code, name: i.name, item_type: i.item_type, base_uom: i.base_uom }
    : { id, code: '?', name: '(unknown item)', item_type: 'other', base_uom: '' };

export async function itemRefs(db: Queryable, ids: readonly (string | null)[]) {
  const map = await findItems(db, ids);
  return (id: string) => itemSummary(map.get(id), id);
}

// -- failure codes -------------------------------------------------------------------------------
export interface CodeRow {
  id: string;
  code_type: string;
  code: string;
  name: string;
  status: string;
}

export async function codeRefs(db: Queryable, ids: readonly (string | null | undefined)[]) {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const map = new Map<string, CodeRow>();
  if (unique.length > 0) {
    const r = await rows<CodeRow>(
      db,
      sql`SELECT id, code_type, code, name, status FROM maintenance.failure_code
          WHERE id = ANY(${uuidArray(unique)})`,
    );
    for (const c of r) map.set(c.id, c);
  }
  return (id: string | null | undefined): CodeRef | null => {
    if (!id) return null;
    const c = map.get(id);
    return c ? { id: c.id, code: c.code, name: c.name } : { id, code: '?', name: '(unknown code)' };
  };
}

/** A failure code of the expected type that is active. */
export async function requireCode(
  db: Queryable,
  id: string | null | undefined,
  type: 'category' | 'problem' | 'cause' | 'remedy',
  field: string,
): Promise<string | null> {
  if (!id) return null;
  const c = await one<CodeRow>(
    db,
    sql`SELECT id, code_type, code, name, status FROM maintenance.failure_code WHERE id = ${id}`,
  );
  if (!c || c.code_type !== type || c.status !== 'active') {
    throw invalid('FAILURE_CODE_INVALID', `Not an active ${type} code`, field);
  }
  return c.id;
}

// -- policy --------------------------------------------------------------------------------------
export interface PolicyRow {
  currency_code: string;
  auto_downtime_on_breakdown: boolean;
  auto_work_order_on_breakdown: boolean;
  auto_await_parts: boolean;
  repeat_failure_window_days: number;
  response_target_minutes: Record<string, number>;
  pm_horizon_days: number;
  default_breakdown_type_id: string | null;
  approval_engine: 'module' | 'workflow';
  version: number;
  updated_at: unknown;
}

export const DEFAULT_RESPONSE_TARGETS = { '1': 30, '2': 120, '3': 480, '4': 1440, '5': 4320 };

export const DEFAULT_POLICY: PolicyRow = {
  currency_code: 'USD',
  auto_downtime_on_breakdown: true,
  auto_work_order_on_breakdown: true,
  auto_await_parts: true,
  repeat_failure_window_days: 30,
  response_target_minutes: DEFAULT_RESPONSE_TARGETS,
  pm_horizon_days: 30,
  default_breakdown_type_id: null,
  approval_engine: 'module',
  version: 0,
  updated_at: null,
};

export async function loadPolicy(db: Queryable): Promise<PolicyRow> {
  const row = await one<PolicyRow>(db, sql`SELECT * FROM maintenance.maintenance_policy LIMIT 1`);
  if (!row) return DEFAULT_POLICY;
  return {
    ...row,
    response_target_minutes:
      row.response_target_minutes && Object.keys(row.response_target_minutes).length > 0
        ? row.response_target_minutes
        : DEFAULT_RESPONSE_TARGETS,
  };
}

export const policyView = (p: PolicyRow): MaintenancePolicy => ({
  currency_code: p.currency_code,
  auto_downtime_on_breakdown: p.auto_downtime_on_breakdown,
  auto_work_order_on_breakdown: p.auto_work_order_on_breakdown,
  auto_await_parts: p.auto_await_parts,
  repeat_failure_window_days: p.repeat_failure_window_days,
  response_target_minutes: p.response_target_minutes,
  pm_horizon_days: p.pm_horizon_days,
  default_breakdown_type_id: p.default_breakdown_type_id,
  approval_engine: p.approval_engine,
  version: p.version,
  updated_at: isoOrNull(p.updated_at),
});

// -- persistence helpers -------------------------------------------------------------------------
/** UPDATE … WHERE id AND version = expected; VERSION_CONFLICT when nothing matched. */
export async function guardedUpdate(
  db: Queryable,
  table: string,
  id: string,
  expectedVersion: number,
  set: SQL,
): Promise<void> {
  const result = await db.execute(
    sql`UPDATE ${sql.raw(`maintenance.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. MWO-000001. */
export async function nextNumber(
  db: Queryable,
  tenantId: string,
  key: string,
  prefix: string,
): Promise<string> {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO maintenance.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = maintenance.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_work_order_type_code: {
    code: 'TYPE_CODE_EXISTS',
    message: 'A work order type with this code exists',
  },
  uq_failure_code_code: {
    code: 'FAILURE_CODE_EXISTS',
    message: 'This failure code already exists',
  },
  uq_maintenance_team_code: {
    code: 'TEAM_CODE_EXISTS',
    message: 'A team with this code exists at the plant',
  },
  uq_maintenance_team_member: {
    code: 'ALREADY_MEMBER',
    message: 'The employee is already a member',
  },
  uq_maintenance_procedure_code: {
    code: 'PROCEDURE_CODE_EXISTS',
    message: 'A procedure with this code exists',
  },
  uq_pm_plan_code: { code: 'PLAN_CODE_EXISTS', message: 'A preventive plan with this code exists' },
  uq_pm_plan_part_item: { code: 'DUPLICATE_ITEM', message: 'The item is listed twice' },
  uq_pm_schedule_plan_machine: {
    code: 'SCHEDULE_EXISTS',
    message: 'The plan already has a schedule for this machine',
  },
  uq_pm_occurrence_sequence: {
    code: 'OCCURRENCE_EXISTS',
    message: 'The occurrence was already generated',
  },
  uq_pm_occurrence_open: {
    code: 'OCCURRENCE_OPEN',
    message: 'The schedule already has an open occurrence',
  },
  uq_material_requirement_item: {
    code: 'DUPLICATE_ITEM',
    message: 'The item is already a requirement of the work order; change its quantity instead',
  },
  uq_cost_estimate_category: { code: 'DUPLICATE_CATEGORY', message: 'A category is listed twice' },
  ex_downtime_interval_overlap: {
    code: 'DOWNTIME_OVERLAP',
    message: 'The interval overlaps another interval of the downtime event',
  },
  uq_downtime_interval_open: {
    code: 'DOWNTIME_OVERLAP',
    message: 'The downtime event already has an open interval',
  },
  ck_breakdown_detection: { code: 'MILESTONE_ORDER', message: 'Breakdown times are out of order' },
  ck_breakdown_repair: { code: 'MILESTONE_ORDER', message: 'Breakdown times are out of order' },
  ck_breakdown_restored: { code: 'MILESTONE_ORDER', message: 'Breakdown times are out of order' },
  ck_breakdown_returned: { code: 'MILESTONE_ORDER', message: 'Breakdown times are out of order' },
  ck_breakdown_response: { code: 'MILESTONE_ORDER', message: 'Breakdown times are out of order' },
};

/**
 * Run `fn`; translate unique (23505), exclusion (23P01) and check (23514) violations into
 * conflicts with codes mapped by constraint name. The bus rolls the transaction back.
 */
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

/** Comma-separated filter values. */
export const csv = (value: string | undefined): string[] =>
  value
    ? value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

export const inList = (column: SQL, values: readonly string[]): SQL =>
  sql`${column} IN (${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;

/** Number from a numeric/bigint column (0 for null). */
/** Audit change set from the new values of the changed fields (previous values are in the row history). */
export const changed = (values: object): ChangeSet =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, { from: null, to: v }]),
  );

export const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
