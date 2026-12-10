/**
 * Shared application helpers: permission catalog, error helpers, reference loaders (plants,
 * departments, items, employees, suppliers, categories, terms, tax codes), the procurement policy,
 * exchange rates, number sequences, version-guarded updates and the mapping of constraint
 * violations to stable error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { CodeName, EmployeeView, ProcurementPolicy, SupplierStatus } from '@mom/contracts';
import {
  Conflict,
  DomainError,
  NotFound,
  PermissionDenied,
  QUANTITY_SCALE,
  ValidationFailed,
  VersionConflict,
  resolveFactor,
  toBase,
  type UomConversionRow,
} from '@mom/kernel';
import {
  pgError,
  type ChangeSet,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { D } from '../domain/money';
import { isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';

export const PERMISSIONS = {
  REQUISITION_READ: 'procurement.requisition.read',
  REQUISITION_CREATE: 'procurement.requisition.create',
  REQUISITION_MANAGE: 'procurement.requisition.manage',
  REQUISITION_APPROVE: 'procurement.requisition.approve',
  SUPPLIER_READ: 'procurement.supplier.read',
  SUPPLIER_MANAGE: 'procurement.supplier.manage',
  SUPPLIER_APPROVE: 'procurement.supplier.approve',
  RFQ_READ: 'procurement.rfq.read',
  RFQ_MANAGE: 'procurement.rfq.manage',
  RFQ_EVALUATE: 'procurement.rfq.evaluate',
  RFQ_AWARD: 'procurement.rfq.award',
  PO_READ: 'procurement.po.read',
  PO_CREATE: 'procurement.po.create',
  PO_APPROVE: 'procurement.po.approve',
  PO_ISSUE: 'procurement.po.issue',
  PO_AMEND: 'procurement.po.amend',
  PO_CANCEL: 'procurement.po.cancel',
  DELIVERY_RECORD: 'procurement.delivery.record',
  RECEIPT_READ: 'procurement.receipt.read',
  RECEIPT_CREATE: 'procurement.receipt.create',
  RECEIPT_VALIDATE: 'procurement.receipt.validate',
  RECEIPT_POST: 'procurement.receipt.post',
  RECEIPT_OVER_RECEIVE: 'procurement.receipt.over_receive',
  RECEIPT_REVERSE: 'procurement.receipt.reverse',
  APPROVAL_DECIDE: 'procurement.approval.decide',
  SPEND_READ: 'procurement.spend.read',
  REPORT_READ: 'procurement.report.read',
  CONFIG_MANAGE: 'procurement.config.manage',
  EVENT_READ: 'procurement.event.read',
  AUDIT_READ: 'procurement.audit.read',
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
    sql`SELECT id, code, name, time_zone, status FROM procurement.site_ref WHERE id = ${siteId}`,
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

export async function siteDay(db: Queryable, siteId: string | null, now: Date): Promise<string> {
  if (!siteId) return now.toISOString().slice(0, 10);
  return localDay(now, (await getSite(db, siteId))?.time_zone);
}

export const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

// -- generic reference maps ----------------------------------------------------------------------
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
    sql`SELECT ${sql.raw(columns)} FROM ${sql.raw(`procurement.${table}`)} WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((x) => [x.id, x]));
}

/** Resolver of {id, code, name} views for a table with code and name columns. */
export async function codeNames(
  db: Queryable,
  table:
    | 'item_ref'
    | 'department_ref'
    | 'purchase_category'
    | 'commercial_term'
    | 'tax_code'
    | 'site_ref',
  values: readonly (string | null | undefined)[],
): Promise<(id: string | null | undefined) => CodeName | null> {
  const map = await byId<CodeName>(db, table, 'id, code, name', values);
  return (id) => {
    if (!id) return null;
    return map.get(id) ?? { id, code: '?', name: '(unknown)' };
  };
}

/** Supplier {id, code, name} (legal name). */
export async function supplierNames(db: Queryable, values: readonly (string | null | undefined)[]) {
  const map = await byId<{ id: string; code: string; legal_name: string; status: SupplierStatus }>(
    db,
    'supplier',
    'id, code, legal_name, status',
    values,
  );
  return (id: string | null | undefined): CodeName | null => {
    if (!id) return null;
    const s = map.get(id);
    return s
      ? { id: s.id, code: s.code, name: s.legal_name }
      : { id, code: '?', name: '(unknown)' };
  };
}

// -- items ---------------------------------------------------------------------------------------
export interface ItemRow {
  id: string;
  code: string;
  name: string;
  item_type: string;
  base_uom: string;
  tracking: string | null;
  procurement: string | null;
  status: string;
}

export const findItems = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<ItemRow>(
    db,
    'item_ref',
    'id, code, name, item_type, base_uom, tracking, procurement, status',
    values,
  );

// -- purchase units ------------------------------------------------------------------------------
/** A line's unit against its item's base unit: the factor is fixed when the line is saved. */
export interface LineUnit {
  /** NULL for free-text lines: their unit is their own. */
  base_uom: string | null;
  conversion_factor: string;
}

export const OWN_UNIT: LineUnit = { base_uom: null, conversion_factor: '1' };

/**
 * The factor from `uom` to the item's base unit, from inventory's conversions (projected).
 * Refused when there is none, or when the base quantity needs more than six decimals.
 */
export async function lineUnit(
  db: Queryable,
  item: ItemRow,
  uom: string,
  quantity: string,
  field: string,
): Promise<LineUnit> {
  if (uom === item.base_uom) return { base_uom: item.base_uom, conversion_factor: '1' };
  const conversions = await rows<UomConversionRow>(
    db,
    sql`SELECT item_id, from_uom, to_uom, factor::text AS factor FROM procurement.uom_conversion_ref
        WHERE status = 'active' AND (item_id = ${item.id} OR item_id IS NULL)`,
  );
  const factor = resolveFactor(conversions, item.id, uom, item.base_uom);
  if (!factor) {
    throw invalid(
      'UOM_MISMATCH',
      `No conversion from ${uom} to ${item.code}'s base unit ${item.base_uom}: define one in Inventory → Settings → Conversions`,
      `${field}.uom`,
    );
  }
  const text = factor.toDecimalPlaces(12).toFixed();
  toBase(quantity, text, QUANTITY_SCALE, `${field}.quantity`);
  return { base_uom: item.base_uom, conversion_factor: text };
}

/** The base-unit fields of a line view. */
export const baseQuantityOf = (l: {
  quantity: string;
  uom: string;
  base_uom: string | null;
  conversion_factor: string;
}) => ({
  base_quantity: inBaseUnit(l.quantity, l.conversion_factor),
  base_uom: l.base_uom ?? l.uom,
  conversion_factor: D(l.conversion_factor).toFixed(),
});

/** A line quantity in the item's base unit (six decimals, as stored). */
export const inBaseUnit = (quantity: string, factor: string) =>
  D(quantity).times(D(factor)).toDecimalPlaces(QUANTITY_SCALE).toFixed();

export async function requireItem(db: Queryable, itemId: string, field = 'item_id') {
  const i = (await findItems(db, [itemId])).get(itemId);
  if (!i) {
    throw invalid(
      'ITEM_NOT_FOUND',
      'Item not found (not yet synchronised from the item master?)',
      field,
    );
  }
  if (i.status !== 'active') {
    throw invalid('ITEM_NOT_ACTIVE', `Item ${i.code} is ${i.status}`, field);
  }
  return i;
}

/** Default purchase category of an item type (first active category that lists it). */
export async function defaultCategory(
  db: Queryable,
  itemType: string | null,
): Promise<string | null> {
  if (!itemType) return null;
  const r = await one<{ id: string }>(
    db,
    sql`SELECT id FROM procurement.purchase_category
        WHERE status = 'active' AND ${itemType} = ANY(item_types) ORDER BY code LIMIT 1`,
  );
  return r?.id ?? null;
}

export async function requireCategory(db: Queryable, id: string | null | undefined, field: string) {
  if (!id) return null;
  const c = await one<{ id: string; status: string }>(
    db,
    sql`SELECT id, status FROM procurement.purchase_category WHERE id = ${id}`,
  );
  if (!c || c.status !== 'active')
    throw invalid('CATEGORY_INVALID', 'Not an active category', field);
  return c.id;
}

// -- employees and departments -------------------------------------------------------------------
export interface EmployeeRow {
  id: string;
  employee_number: string;
  display_name: string;
  employment_status: string;
  primary_site_id: string;
  site_ids: string[];
  department_id: string | null;
  user_id: string | null;
}

const EMPLOYEE_COLUMNS =
  'id, employee_number, display_name, employment_status, primary_site_id, site_ids, department_id, user_id';

export const findEmployees = (db: Queryable, values: readonly (string | null | undefined)[]) =>
  byId<EmployeeRow>(db, 'employee_ref', EMPLOYEE_COLUMNS, values);

export async function employeeViews(db: Queryable, values: readonly (string | null | undefined)[]) {
  const map = await findEmployees(db, values);
  return (id: string | null | undefined): EmployeeView | null => {
    if (!id) return null;
    const e = map.get(id);
    return e
      ? { id: e.id, employee_number: e.employee_number, display_name: e.display_name }
      : { id, employee_number: '?', display_name: '(unknown employee)' };
  };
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
    sql`SELECT ${sql.raw(EMPLOYEE_COLUMNS)} FROM procurement.employee_ref WHERE user_id = ${userId} LIMIT 1`,
  );
}

export async function requireDepartment(
  db: Queryable,
  id: string | null | undefined,
  field: string,
) {
  if (!id) return null;
  const d = await one<{ id: string; status: string }>(
    db,
    sql`SELECT id, status FROM procurement.department_ref WHERE id = ${id}`,
  );
  if (!d) throw invalid('DEPARTMENT_NOT_FOUND', 'Department not found', field);
  return d.id;
}

// -- suppliers and terms -------------------------------------------------------------------------
export interface SupplierRow {
  id: string;
  tenant_id: string;
  code: string;
  legal_name: string;
  trading_name: string | null;
  registration_number: string | null;
  tax_id: string | null;
  website: string | null;
  email: string | null;
  phone: string | null;
  country_code: string | null;
  status: SupplierStatus;
  risk_level: 'low' | 'medium' | 'high';
  currency_code: string | null;
  currencies: string[];
  payment_term_id: string | null;
  delivery_term_id: string | null;
  standard_lead_time_days: number | null;
  min_order_value: string | null;
  delivery_regions: string | null;
  notes: string | null;
  status_reason: string | null;
  approved_at: unknown;
  approved_by: string | null;
  last_order_at: unknown;
  attributes: Record<string, unknown>;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function getSupplier(db: Queryable, id: string, forUpdate = false) {
  return one<SupplierRow>(
    db,
    forUpdate
      ? sql`SELECT * FROM procurement.supplier WHERE id = ${id} FOR UPDATE`
      : sql`SELECT * FROM procurement.supplier WHERE id = ${id}`,
  );
}

export async function requireSupplier(db: Queryable, id: string, field = 'supplier_id') {
  const s = await getSupplier(db, id);
  if (!s) throw invalid('SUPPLIER_NOT_FOUND', 'Supplier not found', field);
  return s;
}

/** Awards and POs need an approved / active supplier (policy) and never a blocked one. */
export function requireOrderable(s: SupplierRow, requireQualified: boolean, field = 'supplier_id') {
  if (['on_hold', 'suspended', 'inactive'].includes(s.status)) {
    throw conflict('SUPPLIER_BLOCKED', `Supplier ${s.code} is ${s.status.replace('_', ' ')}`, {
      field,
      status: s.status,
    });
  }
  if (requireQualified && !['approved', 'active'].includes(s.status)) {
    throw conflict(
      'SUPPLIER_NOT_QUALIFIED',
      `Supplier ${s.code} is ${s.status.replace('_', ' ')}; it must be approved first`,
      { field, status: s.status },
    );
  }
}

export interface TermRow {
  id: string;
  term_type: 'payment' | 'delivery';
  code: string;
  name: string;
  net_days: number | null;
  incoterm: string | null;
  status: string;
}

export async function requireTerm(
  db: Queryable,
  id: string | null | undefined,
  type: 'payment' | 'delivery',
  field: string,
): Promise<TermRow | null> {
  if (!id) return null;
  const t = await one<TermRow>(
    db,
    sql`SELECT id, term_type, code, name, net_days, incoterm, status FROM procurement.commercial_term WHERE id = ${id}`,
  );
  if (!t || t.term_type !== type || t.status !== 'active') {
    throw invalid('TERM_INVALID', `Not an active ${type} term`, field);
  }
  return t;
}

export async function requireTaxCode(db: Queryable, id: string | null | undefined, field: string) {
  if (!id) return null;
  const t = await one<{ id: string; rate_percent: string; status: string }>(
    db,
    sql`SELECT id, rate_percent::text, status FROM procurement.tax_code WHERE id = ${id}`,
  );
  if (!t || t.status !== 'active')
    throw invalid('TAX_CODE_INVALID', 'Not an active tax code', field);
  return t;
}

// -- policy --------------------------------------------------------------------------------------
export type PolicySettings = Omit<ProcurementPolicy, 'version' | 'updated_at'>;
export interface PolicyRow extends PolicySettings {
  version: number;
  updated_at: unknown;
}

export const DEFAULT_POLICY_SETTINGS: PolicySettings = {
  base_currency: 'USD',
  allow_non_catalog_items: true,
  require_qualified_supplier: true,
  allow_prospect_in_rfq: true,
  min_quotations: 2,
  rfq_required_above: '10000',
  compare_including_tax: false,
  comparison_weights: {
    price: 40,
    lead_time: 15,
    delivery_performance: 15,
    quality: 15,
    payment_terms: 5,
    warranty: 5,
    compliance: 5,
  },
  approval_default_levels: {
    requisition: 1,
    supplier: 1,
    sourcing_decision: 1,
    purchase_order: 1,
    po_amendment: 1,
    po_cancellation: 1,
  },
  sod_requester_cannot_approve: true,
  sod_buyer_cannot_approve: true,
  approval_due_hours: 48,
  amendment_reapproval_threshold_percent: '0',
  over_delivery_tolerance_percent: '0',
  rejected_receipt_handling: 'not_received',
  auto_requisition_from_signals: false,
  posting_retry_minutes: 10,
  posting_max_attempts: 5,
  on_time_baseline: 'original_promised',
  on_time_tolerance_days: 0,
  approval_engine: 'module',
};

/** Stored settings merged over the defaults (new settings get their default value). */
export async function loadPolicy(db: Queryable): Promise<PolicyRow> {
  const row = await one<{
    settings: Partial<PolicySettings>;
    version: number;
    updated_at: unknown;
  }>(db, sql`SELECT settings, version, updated_at FROM procurement.procurement_policy LIMIT 1`);
  if (!row) return { ...DEFAULT_POLICY_SETTINGS, version: 0, updated_at: null };
  const s = row.settings ?? {};
  return {
    ...DEFAULT_POLICY_SETTINGS,
    ...s,
    comparison_weights: s.comparison_weights ?? DEFAULT_POLICY_SETTINGS.comparison_weights,
    approval_default_levels: {
      ...DEFAULT_POLICY_SETTINGS.approval_default_levels,
      ...(s.approval_default_levels ?? {}),
    },
    version: row.version,
    updated_at: row.updated_at,
  };
}

export const policyView = (p: PolicyRow): ProcurementPolicy => ({
  ...p,
  version: p.version,
  updated_at: isoOrNull(p.updated_at),
});

// -- exchange rates ------------------------------------------------------------------------------
/** Rate to the base currency in effect on `day` (1 for the base currency). */
export async function rateFor(
  db: Queryable,
  currency: string,
  base: string,
  day: string,
  field = 'currency_code',
): Promise<string> {
  if (currency === base) return '1';
  const r = await one<{ rate_to_base: string }>(
    db,
    sql`SELECT rate_to_base::text FROM procurement.exchange_rate
        WHERE currency_code = ${currency} AND valid_from <= ${day}
        ORDER BY valid_from DESC LIMIT 1`,
  );
  if (!r) {
    throw invalid(
      'EXCHANGE_RATE_MISSING',
      `No exchange rate ${currency} → ${base} in effect on ${day}`,
      field,
      { currency_code: currency, base_currency: base, day },
    );
  }
  return D(r.rate_to_base).toFixed();
}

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
    sql`UPDATE ${sql.raw(`procurement.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. PO-000001. */
export async function nextNumber(
  db: Queryable,
  tenantId: string,
  key: string,
  prefix: string,
): Promise<string> {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO procurement.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = procurement.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_purchase_category_code: {
    code: 'CATEGORY_EXISTS',
    message: 'A category with this code exists',
  },
  uq_commercial_term_code: { code: 'TERM_EXISTS', message: 'A term with this code exists' },
  uq_tax_code_code: { code: 'TAX_CODE_EXISTS', message: 'A tax code with this code exists' },
  uq_exchange_rate_day: {
    code: 'EXCHANGE_RATE_EXISTS',
    message: 'A rate for this currency and day exists',
  },
  uq_approval_rule_code: { code: 'RULE_EXISTS', message: 'A rule with this code exists' },
  uq_supplier_code: { code: 'SUPPLIER_EXISTS', message: 'A supplier with this code exists' },
  uq_supplier_tax_id: { code: 'TAX_ID_EXISTS', message: 'A supplier with this tax id exists' },
  uq_supplier_contact_primary: {
    code: 'PRIMARY_EXISTS',
    message: 'The supplier already has a primary contact',
  },
  uq_supplier_address_primary: {
    code: 'PRIMARY_EXISTS',
    message: 'The supplier already has a primary address of this type',
  },
  uq_supplier_category: { code: 'ALREADY_ASSIGNED', message: 'The category is already assigned' },
  uq_supplier_item_code: {
    code: 'SUPPLIER_ITEM_EXISTS',
    message: 'The supplier already lists this part number',
  },
  uq_supplier_item_preferred: {
    code: 'PREFERRED_EXISTS',
    message: 'Another supplier is already the preferred source of this item',
  },
  uq_demand_signal_key: { code: 'SIGNAL_EXISTS', message: 'The signal already exists' },
  uq_rfq_supplier: { code: 'ALREADY_INVITED', message: 'The supplier is already invited' },
  uq_quotation_current: {
    code: 'QUOTATION_EXISTS',
    message: 'The supplier already has a current quotation; revise it instead',
  },
  uq_quotation_line_rfq_line: {
    code: 'LINE_DUPLICATE',
    message: 'An RFQ line is quoted twice',
  },
  uq_sourcing_award_line: { code: 'LINE_DUPLICATE', message: 'An RFQ line is awarded twice' },
  uq_approval_request_open: {
    code: 'APPROVAL_PENDING',
    message: 'An approval request is already pending for this document',
  },
  uq_approval_decision_level: {
    code: 'ALREADY_DECIDED_LEVEL',
    message: 'This approval level was already decided',
  },
  uq_po_line_requisition: {
    code: 'LINE_DUPLICATE',
    message: 'A requisition line is linked twice to the same PO line',
  },
  uq_purchase_order_revision_pending: {
    code: 'AMENDMENT_PENDING',
    message: 'An amendment is already pending approval',
  },
  uq_supplier_delivery_reference: {
    code: 'DELIVERY_EXISTS',
    message: 'A delivery with this supplier reference exists',
  },
  uq_supplier_delivery_line: {
    code: 'LINE_DUPLICATE',
    message: 'A PO line is listed twice in the delivery',
  },
  ck_approval_delegation_people: {
    code: 'SELF_DELEGATION',
    message: 'A delegation needs two different people',
  },
  ck_approval_delegation_window: {
    code: 'WINDOW_INVALID',
    message: 'The delegation must end after it starts',
  },
  ck_approval_rule_amounts: {
    code: 'AMOUNTS_INVALID',
    message: 'The maximum amount must be above the minimum',
  },
  ck_goods_receipt_line_quantities: {
    code: 'QUANTITIES_INVALID',
    message: 'Received must equal accepted + rejected, and damaged cannot exceed rejected',
  },
  ck_purchase_order_line_quantities: {
    code: 'QUANTITIES_INVALID',
    message: 'The line quantities are inconsistent',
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

/** Audit change set from the new values of the changed fields. */
export const changed = (values: object): ChangeSet =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, { from: null, to: v }]),
  );

/** Audit change set with old and new values for the fields that differ. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>): ChangeSet {
  const out: ChangeSet = {};
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    const old = before[k] ?? null;
    if (JSON.stringify(old) !== JSON.stringify(v ?? null)) out[k] = { from: old, to: v ?? null };
  }
  return out;
}

/** Number from a numeric/bigint column (0 for null). */
export const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));

/** Percentage a / b with one decimal ('12.5'), null when b = 0. */
export const pct = (a: number, b: number): string | null =>
  b > 0 ? ((a * 100) / b).toFixed(1) : null;

/** SET fragments for the fields present in a PATCH body (JSON columns via `json`). */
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
    else if (Array.isArray(v))
      out.push(
        sql`${sql.raw(k)} = ${`{${v.map((x) => `"${String(x).replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[]`,
      );
    else out.push(sql`${sql.raw(k)} = ${(v as never) ?? null}`);
  }
  return out;
}

/** Common audit columns for an update. */
export const touch = (
  ctx: { now: Date; principal: { id: string } } | { now: Date; userId: string },
) =>
  sql`version = version + 1, updated_at = ${ctx.now}, updated_by = ${'userId' in ctx ? ctx.userId : ctx.principal.id}`;
