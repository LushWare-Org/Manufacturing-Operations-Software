/**
 * Shared application helpers: permission catalog, plant guards, reference loaders (items,
 * locations, lots), unit conversion against the configured conversions, number sequences,
 * version-guarded updates and the mapping of constraint violations to stable error codes.
 */
import { sql, type SQL } from 'drizzle-orm';
import type {
  AllocationStrategy,
  InventoryItemRef,
  InventoryPolicy,
  LocationRefSummary,
  LotRefSummary,
  StockStatus,
} from '@mom/contracts';
import {
  Conflict,
  DomainError,
  NotFound,
  PermissionDenied,
  ValidationFailed,
  VersionConflict,
} from '@mom/kernel';
import { pgError, type Principal, type Queryable } from '@mom/service-kit';
import {
  D,
  fmtOrNull,
  resolveFactor,
  toBase,
  type Conversion,
  type Decimal,
} from '../domain/quantities';
import { dayOrNull, isoOrNull, one, rows, uuidArray } from '../infrastructure/sql';

export const PERMISSIONS = {
  ITEM_READ: 'inventory.item.read',
  ITEM_MANAGE: 'inventory.item.manage',
  STOCK_POLICY_MANAGE: 'inventory.stock_policy.manage',
  POLICY_MANAGE: 'inventory.policy.manage',
  WAREHOUSE_READ: 'inventory.warehouse.read',
  WAREHOUSE_MANAGE: 'inventory.warehouse.manage',
  STOCK_READ: 'inventory.stock.read',
  MOVEMENT_READ: 'inventory.movement.read',
  MOVEMENT_CREATE: 'inventory.movement.create',
  MOVEMENT_POST: 'inventory.movement.post',
  MOVEMENT_REVERSE: 'inventory.movement.reverse',
  LOT_MANAGE: 'inventory.lot.manage',
  QUALITY_MANAGE: 'inventory.quality.manage',
  RESERVATION_READ: 'inventory.reservation.read',
  RESERVATION_CREATE: 'inventory.reservation.create',
  RESERVATION_APPROVE: 'inventory.reservation.approve',
  RESERVATION_RELEASE: 'inventory.reservation.release',
  RESERVATION_ISSUE: 'inventory.reservation.issue',
  CONSUMPTION_READ: 'inventory.consumption.read',
  CONSUMPTION_RECORD: 'inventory.consumption.record',
  ADJUSTMENT_READ: 'inventory.adjustment.read',
  ADJUSTMENT_CREATE: 'inventory.adjustment.create',
  ADJUSTMENT_APPROVE: 'inventory.adjustment.approve',
  ADJUSTMENT_POST: 'inventory.adjustment.post',
  REPORT_READ: 'inventory.report.read',
  VALUATION_READ: 'inventory.valuation.read',
  EVENT_READ: 'inventory.event.read',
  AUDIT_READ: 'inventory.audit.read',
} as const;

export function authorize(principal: Principal, permission: string, siteId: string | null): void {
  if (!principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

/** Organization-wide or for at least one plant. */
export function authorizeAny(principal: Principal, permission: string): void {
  if (!principal.hasAnyPermission(permission)) {
    throw new PermissionDenied(`Missing permission ${permission}`, { details: { permission } });
  }
}

/**
 * Whether costs and values may be shown for `siteId`. Without a plant (cross-plant totals) only
 * an organization-wide grant counts, so no plant's values leak through a sum.
 */
export const canSeeValue = (principal: Principal, siteId: string | null): boolean =>
  principal.can(PERMISSIONS.VALUATION_READ, siteId);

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

// -- plants --------------------------------------------------------------------------------------
export interface SiteRow {
  id: string;
  code: string;
  name: string;
  time_zone: string;
  status: string;
}

export async function requireActiveSite(db: Queryable, siteId: string, field = 'site_id') {
  const site = await one<SiteRow>(
    db,
    sql`SELECT id, code, name, time_zone, status FROM inventory.site_ref WHERE id = ${siteId}`,
  );
  if (!site) throw invalid('SITE_NOT_FOUND', 'Plant not found', field);
  if (site.status !== 'active') throw invalid('SITE_INACTIVE', 'The plant is inactive', field);
  return site;
}

/** Calendar date in the plant's time zone. */
export function localDay(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// -- policy --------------------------------------------------------------------------------------
export interface PolicyRow {
  default_allocation_strategy: AllocationStrategy;
  expiry_warning_days: number;
  auto_block_expired: boolean;
  reservation_approval_types: string[];
  adjustment_approval_mode: 'always' | 'threshold' | 'never';
  adjustment_value_threshold: string | null;
  adjustment_quantity_threshold: string | null;
  adjustment_approval_item_types: string[];
  currency_code: string;
  version: number;
  updated_at: unknown;
}

export const DEFAULT_POLICY: PolicyRow = {
  default_allocation_strategy: 'fefo',
  expiry_warning_days: 30,
  auto_block_expired: true,
  reservation_approval_types: [],
  adjustment_approval_mode: 'always',
  adjustment_value_threshold: null,
  adjustment_quantity_threshold: null,
  adjustment_approval_item_types: [],
  currency_code: 'USD',
  version: 0,
  updated_at: null,
};

export async function loadPolicy(db: Queryable): Promise<PolicyRow> {
  const row = await one<PolicyRow>(db, sql`SELECT * FROM inventory.inventory_policy LIMIT 1`);
  return row ?? DEFAULT_POLICY;
}

export const policyView = (p: PolicyRow): InventoryPolicy => ({
  default_allocation_strategy: p.default_allocation_strategy,
  expiry_warning_days: p.expiry_warning_days,
  auto_block_expired: p.auto_block_expired,
  reservation_approval_types: p.reservation_approval_types ?? [],
  adjustment_approval_mode: p.adjustment_approval_mode,
  adjustment_value_threshold: fmtOrNull(p.adjustment_value_threshold),
  adjustment_quantity_threshold: fmtOrNull(p.adjustment_quantity_threshold),
  adjustment_approval_item_types: p.adjustment_approval_item_types ?? [],
  currency_code: p.currency_code,
  version: p.version,
  updated_at: isoOrNull(p.updated_at),
});

// -- items ---------------------------------------------------------------------------------------
export interface ItemRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  item_type: string;
  base_uom: string;
  tracking: 'none' | 'lot' | 'serial';
  procurement: string;
  status: 'active' | 'blocked' | 'obsolete';
  shelf_life_days: number | null;
  /** From item_setting (null when the item has none). */
  allocation_strategy: AllocationStrategy | null;
  inspection_on_receipt: boolean | null;
  setting_shelf_life_days: number | null;
  standard_cost: string | null;
}

const ITEM_SELECT = sql`
  SELECT i.id, i.tenant_id, i.code, i.name, i.item_type, i.base_uom, i.tracking, i.procurement,
         i.status, i.shelf_life_days, s.allocation_strategy, s.inspection_on_receipt,
         s.shelf_life_days AS setting_shelf_life_days, s.standard_cost
  FROM inventory.item_ref i LEFT JOIN inventory.item_setting s ON s.item_id = i.id`;

export async function findItems(
  db: Queryable,
  ids: readonly string[],
): Promise<Map<string, ItemRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const r = await rows<ItemRow>(db, sql`${ITEM_SELECT} WHERE i.id = ANY(${uuidArray(unique)})`);
  return new Map(r.map((i) => [i.id, i]));
}

export async function getItem(db: Queryable, id: string, field = 'item_id'): Promise<ItemRow> {
  const item = (await findItems(db, [id])).get(id);
  if (!item)
    throw invalid(
      'ITEM_NOT_FOUND',
      'Item not found (not yet synchronised from the item master?)',
      field,
    );
  return item;
}

export const itemRef = (i: {
  id: string;
  code: string;
  name: string;
  item_type: string;
  base_uom: string;
  tracking: string;
}): InventoryItemRef => ({
  id: i.id,
  code: i.code,
  name: i.name,
  item_type: i.item_type,
  base_uom: i.base_uom,
  tracking: i.tracking,
});

export const unknownItem = (id: string): InventoryItemRef => ({
  id,
  code: '?',
  name: '(unknown item)',
  item_type: 'raw',
  base_uom: '',
  tracking: 'none',
});

export async function itemRefs(db: Queryable, ids: readonly string[]) {
  const items = await findItems(db, ids);
  return (id: string) => {
    const i = items.get(id);
    return i ? itemRef(i) : unknownItem(id);
  };
}

export const shelfLife = (i: ItemRow): number | null =>
  i.setting_shelf_life_days ?? i.shelf_life_days;
export const strategyOf = (i: ItemRow, policy: PolicyRow): AllocationStrategy =>
  i.allocation_strategy ?? policy.default_allocation_strategy;

// -- units ---------------------------------------------------------------------------------------
export async function uomDecimals(db: Queryable, code: string): Promise<number> {
  const u = await one<{ decimals: number }>(
    db,
    sql`SELECT decimals FROM inventory.uom WHERE code = ${code}`,
  );
  // Units that were never configured: allow the storage precision.
  return u?.decimals ?? 6;
}

export async function conversionsFor(db: Queryable, itemId: string): Promise<Conversion[]> {
  return rows<Conversion>(
    db,
    sql`SELECT item_id, from_uom, to_uom, factor::text AS factor FROM inventory.uom_conversion
        WHERE status = 'active' AND (item_id IS NULL OR item_id = ${itemId})`,
  );
}

export interface BaseQuantity {
  quantity: Decimal;
  uom: string;
  factor: Decimal;
  base: Decimal;
}

/** Convert `quantity uom` of the item to its base unit (plan §5.1). */
export async function toBaseQuantity(
  db: Queryable,
  item: ItemRow,
  quantity: string,
  uom: string | null | undefined,
  field = 'quantity',
  cache?: Map<string, Conversion[]>,
): Promise<BaseQuantity> {
  const from = (uom ?? item.base_uom).toUpperCase();
  let factor: Decimal | null;
  if (from === item.base_uom.toUpperCase()) {
    factor = D(1);
  } else {
    let list = cache?.get(item.id);
    if (!list) {
      list = await conversionsFor(db, item.id);
      cache?.set(item.id, list);
    }
    factor = resolveFactor(list, item.id, from, item.base_uom.toUpperCase());
  }
  if (!factor) {
    throw invalid(
      'NO_CONVERSION',
      `No conversion from ${from} to ${item.base_uom} for item ${item.code}`,
      field.replace(/quantity$/, 'uom'),
      { from, to: item.base_uom, item_id: item.id },
    );
  }
  const base = toBase(quantity, factor, await uomDecimals(db, item.base_uom), field);
  return { quantity: D(quantity), uom: from, factor, base };
}

// -- locations -----------------------------------------------------------------------------------
export interface LocationRow {
  id: string;
  tenant_id: string;
  site_id: string;
  warehouse_id: string;
  parent_id: string | null;
  location_type: string;
  code: string;
  full_code: string;
  name: string;
  is_storable: boolean;
  allowed_item_types: string[];
  status: 'active' | 'inactive' | 'blocked';
  warehouse_code: string;
  warehouse_type: string;
  warehouse_status: string;
  version: number;
}

export async function findLocations(
  db: Queryable,
  ids: readonly string[],
): Promise<Map<string, LocationRow>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const r = await rows<LocationRow>(
    db,
    sql`SELECT l.id, l.tenant_id, l.site_id, l.warehouse_id, l.parent_id, l.location_type, l.code,
               l.full_code, l.name, l.is_storable, l.allowed_item_types, l.status, l.version,
               w.code AS warehouse_code, w.warehouse_type, w.status AS warehouse_status
        FROM inventory.storage_location l JOIN inventory.warehouse w ON w.id = l.warehouse_id
        WHERE l.id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((l) => [l.id, l]));
}

export const locationRef = (l: LocationRow | undefined, id: string): LocationRefSummary =>
  l
    ? {
        id: l.id,
        code: l.code,
        full_code: l.full_code,
        name: l.name,
        warehouse_id: l.warehouse_id,
        warehouse_code: l.warehouse_code,
      }
    : {
        id,
        code: '?',
        full_code: '?',
        name: '(restricted)',
        warehouse_id: id,
        warehouse_code: '?',
      };

export async function locationRefs(db: Queryable, ids: readonly (string | null)[]) {
  const map = await findLocations(
    db,
    ids.filter((x): x is string => Boolean(x)),
  );
  return (id: string) => locationRef(map.get(id), id);
}

/** A location stock can be put into or taken from. */
export function requireUsableLocation(
  l: LocationRow | undefined,
  siteId: string,
  field: string,
  item?: { item_type: string; code: string },
): LocationRow {
  if (!l) throw invalid('LOCATION_NOT_FOUND', 'Location not found', field);
  if (l.site_id !== siteId) {
    throw invalid('WRONG_PLANT', 'The location belongs to another plant', field);
  }
  if (l.status !== 'active' || l.warehouse_status !== 'active' || !l.is_storable) {
    throw invalid(
      'LOCATION_NOT_USABLE',
      `Location ${l.warehouse_code}/${l.full_code} is ${!l.is_storable ? 'not a storage location' : 'not active'}`,
      field,
    );
  }
  if (item && l.allowed_item_types.length > 0 && !l.allowed_item_types.includes(item.item_type)) {
    throw invalid(
      'LOCATION_ITEM_TYPE',
      `Location ${l.full_code} does not accept ${item.item_type} items (${item.code})`,
      field,
    );
  }
  return l;
}

// -- lots ----------------------------------------------------------------------------------------
export interface LotRow {
  id: string;
  tenant_id: string;
  item_id: string;
  lot_number: string;
  origin: string;
  supplier_code: string | null;
  supplier_name: string | null;
  supplier_lot_number: string | null;
  manufacturer_lot_number: string | null;
  manufactured_on: unknown;
  expires_on: unknown;
  received_on: unknown;
  quality_status: StockStatus;
  status_reason: string | null;
  purchase_order_reference: string | null;
  production_order_id: string | null;
  notes: string | null;
  expiry_warned_at: unknown;
  expired_at: unknown;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function findLots(db: Queryable, ids: readonly (string | null)[]) {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (unique.length === 0) return new Map<string, LotRow>();
  const r = await rows<LotRow>(
    db,
    sql`SELECT * FROM inventory.inventory_lot WHERE id = ANY(${uuidArray(unique)})`,
  );
  return new Map(r.map((l) => [l.id, l]));
}

export const lotRef = (l: LotRow): LotRefSummary => ({
  id: l.id,
  lot_number: l.lot_number,
  expires_on: dayOrNull(l.expires_on),
  quality_status: l.quality_status,
});

export async function lotRefs(db: Queryable, ids: readonly (string | null)[]) {
  const map = await findLots(db, ids);
  return (id: string | null): LotRefSummary | null => {
    if (!id) return null;
    const l = map.get(id);
    return l ? lotRef(l) : { id, lot_number: '?', expires_on: null, quality_status: 'available' };
  };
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
    sql`UPDATE ${sql.raw(`inventory.${table}`)} SET ${set} WHERE id = ${id} AND version = ${expectedVersion}`,
  );
  if ((result.rowCount ?? 0) !== 1) {
    throw new VersionConflict('The record was modified concurrently; reload and retry');
  }
}

/** Next number of a per-tenant sequence, e.g. MV-000001. */
export async function nextNumber(
  db: Queryable,
  tenantId: string,
  key: string,
  prefix: string,
): Promise<string> {
  const row = await one<{ value: string }>(
    db,
    sql`INSERT INTO inventory.number_sequence (tenant_id, sequence_key, next_value)
        VALUES (${tenantId}, ${key}, 2)
        ON CONFLICT (tenant_id, sequence_key)
        DO UPDATE SET next_value = inventory.number_sequence.next_value + 1
        RETURNING next_value - 1 AS value`,
  );
  return `${prefix}${String(row!.value).padStart(6, '0')}`;
}

export const CONFLICT_CODES: Record<string, { code: string; message: string }> = {
  uq_uom_code: { code: 'UOM_EXISTS', message: 'A unit with this code already exists' },
  uq_uom_conversion_pair: {
    code: 'CONVERSION_EXISTS',
    message: 'A conversion between these units already exists',
  },
  uq_item_identifier_value: {
    code: 'IDENTIFIER_IN_USE',
    message: 'This identifier is already assigned to an item',
  },
  uq_item_supplier_code: {
    code: 'SUPPLIER_EXISTS',
    message: 'The supplier is already listed for this item',
  },
  uq_item_supplier_preferred: {
    code: 'PREFERRED_SUPPLIER_EXISTS',
    message: 'The item already has a preferred supplier',
  },
  uq_item_compatibility_target: {
    code: 'COMPATIBILITY_EXISTS',
    message: 'The compatibility entry already exists',
  },
  uq_warehouse_code: { code: 'WAREHOUSE_CODE_EXISTS', message: 'The warehouse code is taken' },
  uq_storage_location_full_code: {
    code: 'LOCATION_CODE_EXISTS',
    message: 'A location with this code already exists in the warehouse',
  },
  uq_inventory_lot_number: {
    code: 'LOT_EXISTS',
    message: 'The lot number already exists for this item',
  },
  uq_serial_number_value: { code: 'SERIAL_EXISTS', message: 'The serial number already exists' },
  uq_stock_movement_external: {
    code: 'EXTERNAL_ID_EXISTS',
    message: 'A movement with this external id was already recorded',
  },
  uq_stock_movement_reversal: {
    code: 'ALREADY_REVERSED',
    message: 'The movement was already reversed',
  },
  uq_consumption_record_reference: {
    code: 'CONSUMPTION_EXISTS',
    message: 'A consumption record already exists for this reference',
  },
  uq_item_stock_policy_site_item: {
    code: 'STOCK_POLICY_EXISTS',
    message: 'The item already has a stock policy at this plant',
  },
  ck_inventory_balance_on_hand: {
    code: 'INSUFFICIENT_STOCK',
    message: 'Not enough stock: the balance would become negative',
  },
  ck_inventory_balance_reserved: {
    code: 'INSUFFICIENT_STOCK',
    message: 'Not enough unreserved stock',
  },
  ck_inventory_balance_reserved_status: {
    code: 'STOCK_NOT_AVAILABLE',
    message: 'Reserved stock must stay available',
  },
  ck_item_stock_policy_max: {
    code: 'INVALID_STOCK_POLICY',
    message: 'The maximum must be at least the minimum and the reorder point',
  },
  ck_inventory_lot_dates: {
    code: 'INVALID_LOT_DATES',
    message: 'The expiry date cannot be before the manufacturing date',
  },
  ck_material_reservation_line_quantities: {
    code: 'ISSUE_EXCEEDS_RESERVATION',
    message: 'The quantity exceeds the reservation',
  },
};

/**
 * Run `fn`; translate unique (23505), exclusion (23P01) and check (23514) violations into
 * conflicts with codes mapped by constraint name. The bus rolls the transaction back.
 */
export async function withConflicts<T>(
  fn: () => Promise<T>,
  extra: typeof CONFLICT_CODES = {},
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapDbError(error, extra);
  }
}

export function mapDbError(error: unknown, extra: typeof CONFLICT_CODES = {}): unknown {
  if (error instanceof DomainError) return error;
  const pg = pgError(error);
  if (pg?.code === '40P01' || pg?.code === '40001') {
    return new Conflict('Another change to the same stock ran at the same time; retry', {
      code: 'CONCURRENT_UPDATE',
    });
  }
  if (pg && ['23505', '23P01', '23514'].includes(pg.code ?? '')) {
    const mapped = pg.constraint
      ? (extra[pg.constraint] ?? CONFLICT_CODES[pg.constraint])
      : undefined;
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

export const nullable = <T>(v: T | undefined): T | null => (v === undefined ? null : v);
export const dec = (v: unknown): string | null => fmtOrNull(v as string | null);
