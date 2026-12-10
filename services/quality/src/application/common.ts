/**
 * Shared application helpers: permission catalog, error helpers, reference loaders (plants,
 * items, machines, employees, production orders, lots, taxonomy codes), the quality policy,
 * number sequences, version-guarded updates and the mapping of constraint violations to stable
 * error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { PersonRef, QualityPolicy, QualityRef } from '@mom/contracts';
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
  PLAN_READ: 'quality.plan.read',
  PLAN_MANAGE: 'quality.plan.manage',
  PLAN_APPROVE: 'quality.plan.approve',
  INSPECTION_READ: 'quality.inspection.read',
  INSPECTION_CREATE: 'quality.inspection.create',
  INSPECTION_EXECUTE: 'quality.inspection.execute',
  INSPECTION_REVIEW: 'quality.inspection.review',
  DEFECT_READ: 'quality.defect.read',
  DEFECT_REPORT: 'quality.defect.report',
  DEFECT_DISPOSITION: 'quality.defect.disposition',
  NCR_READ: 'quality.ncr.read',
  NCR_CREATE: 'quality.ncr.create',
  NCR_MANAGE: 'quality.ncr.manage',
  NCR_DISPOSITION: 'quality.ncr.disposition',
  NCR_CLOSE: 'quality.ncr.close',
  CAPA_READ: 'quality.capa.read',
  CAPA_MANAGE: 'quality.capa.manage',
  CAPA_COMPLETE_ACTION: 'quality.capa.complete_action',
  CAPA_VERIFY: 'quality.capa.verify',
  BATCH_READ: 'quality.batch.read',
  BATCH_HOLD: 'quality.batch.hold',
  BATCH_RELEASE: 'quality.batch.release',
  BATCH_REJECT: 'quality.batch.reject',
  APPROVAL_DECIDE: 'quality.approval.decide',
  REPORT_READ: 'quality.report.read',
  CONFIG_MANAGE: 'quality.config.manage',
  EVENT_READ: 'quality.event.read',
  AUDIT_READ: 'quality.audit.read',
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

/** Either permission at the plant. */
export function authorizeEither(
  principal: Principal,
  permissions: readonly string[],
  siteId: string | null,
): void {
  if (!permissions.some((p) => principal.can(p, siteId))) {
    throw new PermissionDenied(`Missing permission ${permissions.join(' or ')}`, {
      details: { permission: permissions[0], site_id: siteId },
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

export const reasonRequired = (reason: string | null | undefined, field = 'reason'): string => {
  const r = reason?.trim();
  if (!r) throw invalid('REASON_REQUIRED', 'A reason is required', field);
  return r;
};

/** Separation of duties: the same person may not do both steps. */
export function differentPerson(
  first: string | null | undefined,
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
    sql`SELECT id, code, name, time_zone, status FROM quality.site_ref WHERE id = ${siteId}`,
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

export const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// -- generic reference maps ----------------------------------------------------------------------
const ids = (values: readonly (string | null | undefined)[]) => [
  ...new Set(values.filter((x): x is string => Boolean(x))),
];

async function byId<T extends { id: string }>(
  db: Queryable,
  table: string,
  columns: string,
  values: readonly (string | null | undefined)[],
): Promise<Map<string, T>> {
  const unique = ids(values);
  if (unique.length === 0) return new Map();
  const r = await rows<T>(
    db,
    sql`SELECT ${sql.raw(columns)} FROM ${sql.raw(`quality.${table}`)} WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((x) => [x.id, x]));
}

// -- items ---------------------------------------------------------------------------------------
export interface ItemRow {
  id: string;
  code: string;
  name: string;
  item_type: string;
  base_uom: string;
  tracking: string | null;
  status: string;
}

export const findItems = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<ItemRow>(db, 'item_ref', 'id, code, name, item_type, base_uom, tracking, status', values);

export async function requireItem(db: Queryable, itemId: string, field = 'item_id') {
  const i = (await findItems(db, [itemId])).get(itemId);
  if (!i) {
    throw invalid(
      'ITEM_NOT_FOUND',
      'Item not found (not yet synchronised from the item master?)',
      field,
    );
  }
  return i;
}

// -- machines ------------------------------------------------------------------------------------
export interface MachineRow {
  id: string;
  site_id: string;
  machine_code: string;
  name: string;
  lifecycle_status: string;
}

export const findMachines = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<MachineRow>(db, 'machine_ref', 'id, site_id, machine_code, name, lifecycle_status', values);

export async function requireMachine(
  db: Queryable,
  machineId: string,
  siteId: string,
  field = 'machine_id',
): Promise<MachineRow> {
  const m = (await findMachines(db, [machineId])).get(machineId);
  if (!m) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', field);
  if (m.site_id !== siteId) {
    throw invalid('WRONG_PLANT', 'The machine belongs to another plant', field);
  }
  return m;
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

const EMPLOYEE_COLUMNS =
  'id, employee_number, display_name, employment_status, primary_site_id, site_ids, user_id';

export const findEmployees = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<EmployeeRow>(db, 'employee_ref', EMPLOYEE_COLUMNS, values);

export const personRef = (e: EmployeeRow | undefined, id: string): PersonRef =>
  e
    ? { id: e.id, employee_number: e.employee_number, display_name: e.display_name }
    : { id, employee_number: '?', display_name: '(unknown employee)' };

export async function personRefs(db: Queryable, values: readonly (string | null | undefined)[]) {
  const map = await findEmployees(db, values);
  return (id: string | null | undefined): PersonRef | null =>
    id ? personRef(map.get(id), id) : null;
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
    sql`SELECT ${sql.raw(EMPLOYEE_COLUMNS)} FROM quality.employee_ref WHERE user_id = ${userId} LIMIT 1`,
  );
}

/** Optional employee of the plant (null passes through). */
export async function optionalEmployee(
  db: Queryable,
  employeeId: string | null | undefined,
  siteId: string,
  field: string,
): Promise<string | null> {
  if (!employeeId) return null;
  return (await requireEmployee(db, employeeId, siteId, field)).id;
}

// -- production orders and lots ------------------------------------------------------------------
export interface OrderRow {
  id: string;
  site_id: string;
  order_number: string;
  item_id: string;
  uom: string;
  status: string;
  planned_quantity: string;
  finished_good_quantity: string;
  scrap_quantity: string;
  actual_end_at: unknown;
}

export const findOrders = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<OrderRow>(
    db,
    'production_order_ref',
    'id, site_id, order_number, item_id, uom, status, planned_quantity, finished_good_quantity, scrap_quantity, actual_end_at',
    values,
  );

export interface LotRow {
  id: string;
  tenant_id: string;
  item_id: string;
  lot_number: string;
  origin: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  supplier_lot_number: string | null;
  purchase_order_reference: string | null;
  production_order_id: string | null;
  inventory_status: string | null;
  status_changed_at: unknown;
}

export const findLots = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<LotRow>(db, 'lot_ref', '*', values);

export async function requireLot(
  db: Queryable,
  lotId: string,
  itemId: string | null,
  field = 'lot_id',
): Promise<LotRow> {
  const lot = (await findLots(db, [lotId])).get(lotId);
  if (!lot) {
    throw invalid('LOT_NOT_FOUND', 'Lot not found (not yet synchronised from inventory?)', field);
  }
  if (itemId && lot.item_id !== itemId) {
    throw invalid('LOT_ITEM_MISMATCH', `Lot ${lot.lot_number} is of another item`, field);
  }
  return lot;
}

// -- taxonomy codes ------------------------------------------------------------------------------
export interface CodeRow {
  id: string;
  code_type: string;
  code: string;
  name: string;
  status: string;
  default_severity: string | null;
}

export async function codeRefs(db: Queryable, values: readonly (string | null | undefined)[]) {
  const map = await byId<CodeRow>(
    db,
    'quality_code',
    'id, code_type, code, name, status, default_severity',
    values,
  );
  return (id: string | null | undefined): QualityRef | null => {
    if (!id) return null;
    const c = map.get(id);
    return c ? { id: c.id, code: c.code, name: c.name } : { id, code: '?', name: '(unknown code)' };
  };
}

/** A taxonomy code of the expected type that is active (null passes through). */
export async function requireCode(
  db: Queryable,
  id: string | null | undefined,
  type: 'defect_category' | 'defect' | 'defect_location' | 'root_cause',
  field: string,
): Promise<CodeRow | null> {
  if (!id) return null;
  const c = await one<CodeRow>(
    db,
    sql`SELECT id, code_type, code, name, status, default_severity FROM quality.quality_code WHERE id = ${id}`,
  );
  if (!c || c.code_type !== type || c.status !== 'active') {
    throw invalid('CODE_INVALID', `Not an active ${type.replace(/_/g, ' ')} code`, field);
  }
  return c;
}

// -- policy --------------------------------------------------------------------------------------
export type PolicySettings = Omit<QualityPolicy, 'version' | 'updated_at'>;
export interface PolicyRow extends PolicySettings {
  version: number;
  updated_at: unknown;
}

export const DEFAULT_POLICY_SETTINGS: PolicySettings = {
  inspection_on_receipt: true,
  inspection_on_operation: true,
  inspection_on_order_completion: true,
  release_request_on_pass: true,
  hold_on_failure: true,
  ncr_on_failure: true,
  ncr_on_critical_defect: true,
  capa_on_repeat_defects: true,
  repeat_defect_threshold: 3,
  repeat_defect_window_days: 30,
  review_required_types: ['first_article', 'final'],
  containment_required_severities: ['critical', 'major'],
  approval_levels: {
    batch_release: 1,
    batch_reject: 1,
    batch_rework: 1,
    deviation: 2,
    ncr_disposition: { critical: 2, major: 1, minor: 0, cosmetic: 0 },
  },
  sod_inspector_cannot_approve: true,
  sod_capa_owner_cannot_verify: true,
  rca_methods: ['five_whys', 'fishbone', 'cause_effect', 'fmea', 'other'],
  instruction_retry_minutes: 10,
  instruction_max_attempts: 5,
  ncr_due_days: { critical: 7, major: 14, minor: 30, cosmetic: 60 },
  currency_code: 'USD',
  approval_engine: 'module',
};

/** Stored settings merged over the defaults (new settings get their default value). */
export async function loadPolicy(db: Queryable): Promise<PolicyRow> {
  const row = await one<{
    settings: Partial<PolicySettings>;
    version: number;
    updated_at: unknown;
  }>(db, sql`SELECT settings, version, updated_at FROM quality.quality_policy LIMIT 1`);
  if (!row) return { ...DEFAULT_POLICY_SETTINGS, version: 0, updated_at: null };
  const s = row.settings ?? {};
  return {
    ...DEFAULT_POLICY_SETTINGS,
    ...s,
    approval_levels: {
      ...DEFAULT_POLICY_SETTINGS.approval_levels,
      ...(s.approval_levels ?? {}),
      ncr_disposition: {
        ...DEFAULT_POLICY_SETTINGS.approval_levels.ncr_disposition,
        ...(s.approval_levels?.ncr_disposition ?? {}),
      },
    },
    ncr_due_days: { ...DEFAULT_POLICY_SETTINGS.ncr_due_days, ...(s.ncr_due_days ?? {}) },
    version: row.version,
    updated_at: row.updated_at,
  };
}

export const policyView = (p: PolicyRow): QualityPolicy => ({
  ...p,
  version: p.version,
  updated_at: isoOrNull(p.updated_at),
});

export const settingsOf = (p: PolicyRow): PolicySettings => {
  const { version: _v, updated_at: _u, ...settings } = p;
  return settings;
};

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
    sql`UPDATE ${sql.raw(`quality.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. QI-000001. */
export async function nextNumber(
  db: Queryable,
  tenantId: string,
  key: string,
  prefix: string,
): Promise<string> {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO quality.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = quality.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

const LIMITS = { code: 'LIMITS_INVALID', message: 'Specification limits are inconsistent' };
export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_checkpoint_type_code: {
    code: 'CHECKPOINT_TYPE_EXISTS',
    message: 'A checkpoint type with this code exists',
  },
  uq_quality_code_code: { code: 'CODE_EXISTS', message: 'This code already exists' },
  uq_checkpoint_template_code: {
    code: 'CHECKPOINT_CODE_EXISTS',
    message: 'A library checkpoint with this code exists',
  },
  uq_inspection_plan_code: { code: 'PLAN_CODE_EXISTS', message: 'A plan with this code exists' },
  uq_inspection_plan_version_open: {
    code: 'DRAFT_EXISTS',
    message: 'The plan already has a draft or pending version',
  },
  uq_inspection_plan_version_active: {
    code: 'ACTIVE_VERSION_EXISTS',
    message: 'The plan already has an active version',
  },
  uq_plan_checkpoint_code: {
    code: 'CHECKPOINT_CODE_EXISTS',
    message: 'A checkpoint code is listed twice',
  },
  uq_plan_checkpoint_seq: { code: 'CHECKPOINT_SEQ_EXISTS', message: 'Duplicate checkpoint order' },
  uq_plan_assignment_target: {
    code: 'ASSIGNMENT_EXISTS',
    message: 'The plan is already assigned to this target',
  },
  uq_inspection_source: {
    code: 'INSPECTION_EXISTS',
    message: 'An inspection already exists for this source',
  },
  uq_checkpoint_result_current: {
    code: 'CONCURRENT_UPDATE',
    message: 'The result was recorded concurrently; reload and retry',
  },
  uq_checkpoint_result_attempt: {
    code: 'CONCURRENT_UPDATE',
    message: 'The result was recorded concurrently; reload and retry',
  },
  uq_ncr_lot_lot: { code: 'LOT_ALREADY_LINKED', message: 'The lot is already linked to the NCR' },
  uq_capa_link: { code: 'ALREADY_LINKED', message: 'The NCR is already linked to the CAPA' },
  uq_capa_trigger: { code: 'CAPA_EXISTS', message: 'An open CAPA already covers this trend' },
  uq_batch_quality_lot: {
    code: 'CONCURRENT_UPDATE',
    message: 'The batch was created concurrently; retry',
  },
  uq_approval_request_open: {
    code: 'APPROVAL_PENDING',
    message: 'An approval request is already pending for this subject',
  },
  uq_approval_decision_level: {
    code: 'ALREADY_DECIDED_LEVEL',
    message: 'This approval level was already decided',
  },
  ck_checkpoint_template_limits: LIMITS,
  ck_checkpoint_template_conditional: LIMITS,
  ck_plan_checkpoint_limits: LIMITS,
  ck_plan_checkpoint_conditional: LIMITS,
  ck_approval_delegation_people: {
    code: 'SELF_DELEGATION',
    message: 'A delegation needs two different people',
  },
  ck_approval_delegation_window: {
    code: 'WINDOW_INVALID',
    message: 'The delegation must end after it starts',
  },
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

/** Audit change set from the new values of the changed fields (previous values are in the row history). */
export const changed = (values: object): ChangeSet =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, { from: null, to: v }]),
  );

/** Number from a numeric/bigint column (0 for null). */
export const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/** Decimal column as API string (null stays null). */
export const decOrNull = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v);

/** numeric(24,8) text without trailing zeros ('10.50000000' → '10.5'). */
export function trimDec(v: unknown): string | null {
  const s = decOrNull(v);
  if (s === null) return null;
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** Percentage a / b with one decimal ('12.5'), null when b = 0. */
export const pct = (a: number, b: number): string | null =>
  b > 0 ? ((a * 100) / b).toFixed(1) : null;

/** SET-clause fragment list for the fields present in a PATCH body. */
export function patchSet(
  body: Record<string, unknown>,
  columns: Record<string, (v: unknown) => SQL>,
): SQL[] {
  return Object.entries(columns)
    .filter(([k]) => body[k] !== undefined)
    .map(([k, f]) => f(body[k]));
}
