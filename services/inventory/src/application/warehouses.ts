/**
 * Warehouses and the storage location tree (plan §4.5): zone → aisle → rack → shelf → bin, each
 * level optional, codes unique per warehouse as a full path (A-01-03). Warehouses publish a
 * compacted state topic; locations with stock cannot be deactivated or made non-storable.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateLocationBody,
  CreateWarehouseBody,
  UpdateLocationBody,
  UpdateWarehouseBody,
  type StorageLocation,
  type Warehouse,
  type WarehouseListQuery,
} from '@mom/contracts';
import { uuid7, type JsonObject } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { fmt, fmtOrNull } from '../domain/quantities';
import {
  CATALOG_LIFECYCLE,
  InventoryRecord,
  LOCATION_LIFECYCLE,
  LOCATION_RANK,
} from '../domain/rules';
import { escapeLike, iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  canSeeValue,
  conflict,
  guardedUpdate,
  invalid,
  notFound,
  PERMISSIONS as P,
  requireActiveSite,
  withConflicts,
} from './common';
import { checkVersion } from './movements';

// -- warehouses ----------------------------------------------------------------------------------
interface WarehouseRow {
  id: string;
  tenant_id: string;
  site_id: string;
  code: string;
  name: string;
  warehouse_type: Warehouse['warehouse_type'];
  address: string | null;
  description: string | null;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function getWarehouseRow(db: Queryable, id: string, forUpdate = false) {
  const w = await one<WarehouseRow>(
    db,
    sql`SELECT * FROM inventory.warehouse WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!w) throw notFound('WAREHOUSE_NOT_FOUND', 'Warehouse not found');
  return w;
}

export async function warehouseViews(
  db: Queryable,
  list: WarehouseRow[],
  principal: Principal,
): Promise<Warehouse[]> {
  if (list.length === 0) return [];
  const ids = uuidArray(list.map((w) => w.id));
  const stats = await rows<{ warehouse_id: string; locations: number }>(
    db,
    sql`SELECT warehouse_id, COUNT(*)::int AS locations FROM inventory.storage_location
        WHERE warehouse_id = ANY(${ids}) GROUP BY warehouse_id`,
  );
  const stock = await rows<{ warehouse_id: string; lines: number; value: string }>(
    db,
    sql`SELECT b.warehouse_id, COUNT(*)::int AS lines,
          COALESCE(SUM(b.on_hand * COALESCE(v.average_unit_cost, 0)), 0)::text AS value
        FROM inventory.inventory_balance b
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        WHERE b.warehouse_id = ANY(${ids}) AND b.on_hand > 0 GROUP BY b.warehouse_id`,
  );
  const loc = new Map(stats.map((s) => [s.warehouse_id, s.locations]));
  const st = new Map(stock.map((s) => [s.warehouse_id, s]));
  return list.map((w) => ({
    id: w.id,
    site_id: w.site_id,
    code: w.code,
    name: w.name,
    warehouse_type: w.warehouse_type,
    address: w.address,
    description: w.description,
    status: w.status,
    location_count: loc.get(w.id) ?? 0,
    stock_lines: st.get(w.id)?.lines ?? 0,
    value: canSeeValue(principal, w.site_id) ? fmt(st.get(w.id)?.value ?? 0) : null,
    version: w.version,
    created_at: iso(w.created_at),
    updated_at: iso(w.updated_at),
  }));
}

export async function listWarehouses(
  db: Queryable,
  q: z.output<typeof WarehouseListQuery>,
  principal: Principal,
) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<WarehouseRow>(
    db,
    sql`SELECT * FROM inventory.warehouse WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.warehouse_type ? sql`warehouse_type = ${q.warehouse_type}` : null,
      q.status ? sql`status = ${q.status}` : null,
      term ? sql`(code ILIKE ${term} OR name ILIKE ${term})` : null,
    ])} ORDER BY code`,
  );
  return warehouseViews(db, list, principal);
}

const snapshot = (w: WarehouseRow): JsonObject => ({
  warehouse_id: w.id,
  site_id: w.site_id,
  code: w.code,
  name: w.name,
  warehouse_type: w.warehouse_type,
  status: w.status,
});

const warehouseRecord = (w: WarehouseRow, created = false) =>
  InventoryRecord.of('Warehouse', 'warehouse', w, { publishesState: true, created });

async function hasStock(db: Queryable, condition: SQL) {
  return Boolean(
    await one(
      db,
      sql`SELECT 1 FROM inventory.inventory_balance WHERE ${condition} AND on_hand > 0 LIMIT 1`,
    ),
  );
}

export const CreateWarehouse = defineCommand({
  type: 'inventory.CreateWarehouse.v1',
  permission: P.WAREHOUSE_MANAGE,
  schema: CreateWarehouseBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.warehouse (id, tenant_id, site_id, code, name, warehouse_type, address, description,
          status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.code.trim().toUpperCase()}, ${b.name}, ${b.warehouse_type},
          ${b.address ?? null}, ${b.description ?? null}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    const w = await getWarehouseRow(ctx.tx, id);
    ctx.track(
      warehouseRecord(w, true)
        .event('created', ctx.now, snapshot(w), w.site_id)
        .withSnapshot(snapshot(w)),
    );
    ctx.audit({ resourceType: 'warehouse', resourceId: id });
    return (await warehouseViews(ctx.tx, [w], ctx.principal))[0]!;
  },
});

export const UpdateWarehouse = defineCommand({
  type: 'inventory.UpdateWarehouse.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateWarehouseBody }),
  async handle({ id, changes }, ctx) {
    const w = await getWarehouseRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WAREHOUSE_MANAGE, w.site_id);
    checkVersion(ctx, w.version, `Warehouse ${w.code}`);
    if (
      changes.warehouse_type &&
      changes.warehouse_type !== w.warehouse_type &&
      (await hasStock(ctx.tx, sql`warehouse_id = ${id}`))
    ) {
      // The type drives receipt defaults (quarantine); changing it under stock would be ambiguous.
      throw conflict('WAREHOUSE_HAS_STOCK', 'Empty the warehouse before changing its type');
    }
    const record = warehouseRecord(w);
    const fields = (['name', 'warehouse_type', 'address', 'description'] as const).filter(
      (f) => changes[f] !== undefined,
    );
    const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    record.event(
      'updated',
      ctx.now,
      { warehouse_id: id, changes: Object.fromEntries(fields.map((f) => [f, changes[f] ?? null])) },
      w.site_id,
    );
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'warehouse', id, w.version, sql.join(sets, sql`, `));
    const after = await getWarehouseRow(ctx.tx, id);
    ctx.track(record.withSnapshot(snapshot(after)));
    ctx.audit({
      resourceType: 'warehouse',
      resourceId: id,
      changes: Object.fromEntries(fields.map((f) => [f, { from: w[f], to: after[f] }])),
    });
    return (await warehouseViews(ctx.tx, [after], ctx.principal))[0]!;
  },
});

export const ChangeWarehouseStatus = defineCommand({
  type: 'inventory.ChangeWarehouseStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const w = await getWarehouseRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WAREHOUSE_MANAGE, w.site_id);
    checkVersion(ctx, w.version, `Warehouse ${w.code}`);
    const to = CATALOG_LIFECYCLE.target(w.status, action);
    if (to === 'inactive' && (await hasStock(ctx.tx, sql`warehouse_id = ${id}`))) {
      throw conflict('WAREHOUSE_HAS_STOCK', 'The warehouse still holds stock');
    }
    const record = warehouseRecord(w)
      .event('status_changed', ctx.now, { warehouse_id: id, from: w.status, to }, w.site_id)
      .transition(action, w.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'warehouse',
      id,
      w.version,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    const after = await getWarehouseRow(ctx.tx, id);
    ctx.track(record.withSnapshot(snapshot(after)));
    return (await warehouseViews(ctx.tx, [after], ctx.principal))[0]!;
  },
});

// -- locations -----------------------------------------------------------------------------------
interface LocationRow {
  id: string;
  tenant_id: string;
  site_id: string;
  warehouse_id: string;
  parent_id: string | null;
  location_type: StorageLocation['location_type'];
  code: string;
  full_code: string;
  name: string;
  is_storable: boolean;
  capacity_quantity: string | null;
  capacity_uom: string | null;
  max_weight_kg: string | null;
  storage_conditions: string | null;
  allowed_item_types: string[];
  status: StorageLocation['status'];
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

async function getLocationRow(db: Queryable, id: string, forUpdate = false) {
  const l = await one<LocationRow>(
    db,
    sql`SELECT * FROM inventory.storage_location WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!l) throw notFound('LOCATION_NOT_FOUND', 'Location not found');
  return l;
}

async function locationViews(db: Queryable, list: LocationRow[]): Promise<StorageLocation[]> {
  if (list.length === 0) return [];
  const lines = await rows<{ location_id: string; lines: number }>(
    db,
    sql`SELECT location_id, COUNT(*)::int AS lines FROM inventory.inventory_balance
        WHERE location_id = ANY(${uuidArray(list.map((l) => l.id))}) AND on_hand > 0 GROUP BY location_id`,
  );
  const count = new Map(lines.map((l) => [l.location_id, l.lines]));
  return list.map((l) => ({
    id: l.id,
    site_id: l.site_id,
    warehouse_id: l.warehouse_id,
    parent_id: l.parent_id,
    location_type: l.location_type,
    code: l.code,
    full_code: l.full_code,
    name: l.name,
    is_storable: l.is_storable,
    capacity_quantity: fmtOrNull(l.capacity_quantity),
    capacity_uom: l.capacity_uom,
    max_weight_kg: fmtOrNull(l.max_weight_kg),
    storage_conditions: l.storage_conditions,
    allowed_item_types: l.allowed_item_types ?? [],
    status: l.status,
    stock_lines: count.get(l.id) ?? 0,
    version: l.version,
    created_at: iso(l.created_at),
    updated_at: iso(l.updated_at),
  }));
}

export async function listLocations(db: Queryable, warehouseId: string) {
  await getWarehouseRow(db, warehouseId);
  const list = await rows<LocationRow>(
    db,
    sql`SELECT * FROM inventory.storage_location WHERE warehouse_id = ${warehouseId} ORDER BY full_code`,
  );
  return locationViews(db, list);
}

export async function getLocation(db: Queryable, id: string) {
  return (await locationViews(db, [await getLocationRow(db, id)]))[0]!;
}

const textArray = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::text[]`;

export const CreateLocation = defineCommand({
  type: 'inventory.CreateLocation.v1',
  permission: null,
  schema: CreateLocationBody.extend({ warehouse_id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const w = await getWarehouseRow(ctx.tx, b.warehouse_id);
    authorize(ctx.principal, P.WAREHOUSE_MANAGE, w.site_id);
    if (w.status !== 'active')
      throw invalid('WAREHOUSE_INACTIVE', 'The warehouse is inactive', 'warehouse_id');
    const code = b.code.trim().toUpperCase();
    let fullCode = code;
    if (b.parent_id) {
      const parent = await getLocationRow(ctx.tx, b.parent_id);
      if (parent.warehouse_id !== w.id) {
        throw invalid(
          'LOCATION_HIERARCHY',
          'The parent location belongs to another warehouse',
          'parent_id',
        );
      }
      if (LOCATION_RANK[b.location_type] <= LOCATION_RANK[parent.location_type]) {
        throw invalid(
          'LOCATION_HIERARCHY',
          `A ${b.location_type} cannot be placed under a ${parent.location_type}`,
          'location_type',
        );
      }
      fullCode = `${parent.full_code}-${code}`;
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.storage_location (id, tenant_id, site_id, warehouse_id, parent_id, location_type, code,
          full_code, name, is_storable, capacity_quantity, capacity_uom, max_weight_kg, storage_conditions,
          allowed_item_types, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${w.site_id}, ${w.id}, ${b.parent_id ?? null}, ${b.location_type}, ${code},
          ${fullCode}, ${b.name?.trim() || fullCode}, ${b.is_storable ?? true},
          ${b.capacity_quantity == null ? null : String(b.capacity_quantity)},
          ${b.capacity_uom ? b.capacity_uom.toUpperCase() : null},
          ${b.max_weight_kg == null ? null : String(b.max_weight_kg)}, ${b.storage_conditions ?? null},
          ${textArray([...new Set(b.allowed_item_types)])}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    const l = await getLocationRow(ctx.tx, id);
    ctx.track(
      InventoryRecord.of('StorageLocation', 'warehouse', l, { created: true }).event(
        'location_created',
        ctx.now,
        {
          location_id: id,
          warehouse_id: w.id,
          full_code: fullCode,
          location_type: b.location_type,
        },
        w.site_id,
      ),
    );
    ctx.audit({ resourceType: 'storage_location', resourceId: id });
    return (await locationViews(ctx.tx, [l]))[0]!;
  },
});

export const UpdateLocation = defineCommand({
  type: 'inventory.UpdateLocation.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateLocationBody }),
  async handle({ id, changes }, ctx) {
    const l = await getLocationRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WAREHOUSE_MANAGE, l.site_id);
    checkVersion(ctx, l.version, `Location ${l.full_code}`);
    if (
      changes.is_storable === false &&
      l.is_storable &&
      (await hasStock(ctx.tx, sql`location_id = ${id}`))
    ) {
      throw conflict(
        'LOCATION_HAS_STOCK',
        'The location holds stock and must stay a storage location',
      );
    }
    if (changes.allowed_item_types && changes.allowed_item_types.length > 0) {
      const other = await one<{ item_type: string }>(
        ctx.tx,
        sql`SELECT i.item_type FROM inventory.inventory_balance b JOIN inventory.item_ref i ON i.id = b.item_id
            WHERE b.location_id = ${id} AND b.on_hand > 0
              AND NOT (i.item_type = ANY(${textArray(changes.allowed_item_types)})) LIMIT 1`,
      );
      if (other) {
        throw conflict(
          'LOCATION_HAS_STOCK',
          `The location holds ${other.item_type} stock that would no longer be allowed`,
        );
      }
    }
    const sets: SQL[] = [];
    const set = (col: string, v: unknown) => sets.push(sql`${sql.raw(col)} = ${v}`);
    if (changes.name !== undefined) set('name', changes.name?.trim() || l.full_code);
    if (changes.is_storable !== undefined) set('is_storable', changes.is_storable);
    if (changes.capacity_quantity !== undefined)
      set(
        'capacity_quantity',
        changes.capacity_quantity == null ? null : String(changes.capacity_quantity),
      );
    if (changes.capacity_uom !== undefined)
      set('capacity_uom', changes.capacity_uom ? changes.capacity_uom.toUpperCase() : null);
    if (changes.max_weight_kg !== undefined)
      set('max_weight_kg', changes.max_weight_kg == null ? null : String(changes.max_weight_kg));
    if (changes.storage_conditions !== undefined)
      set('storage_conditions', changes.storage_conditions);
    if (changes.allowed_item_types !== undefined)
      sets.push(sql`allowed_item_types = ${textArray([...new Set(changes.allowed_item_types)])}`);
    sets.push(
      sql`version = ${l.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'storage_location', id, l.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'storage_location', resourceId: id });
    return getLocation(ctx.tx, id);
  },
});

export const ChangeLocationStatus = defineCommand({
  type: 'inventory.ChangeLocationStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate', 'block']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const l = await getLocationRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WAREHOUSE_MANAGE, l.site_id);
    checkVersion(ctx, l.version, `Location ${l.full_code}`);
    const to = LOCATION_LIFECYCLE.target(l.status, action);
    if (to === 'inactive') {
      const subtree = sql`location_id IN (WITH RECURSIVE sub AS (
          SELECT id FROM inventory.storage_location WHERE id = ${id}
          UNION ALL SELECT c.id FROM inventory.storage_location c JOIN sub ON c.parent_id = sub.id)
        SELECT id FROM sub)`;
      if (await hasStock(ctx.tx, subtree)) {
        throw conflict(
          'LOCATION_HAS_STOCK',
          'The location (or a location below it) still holds stock',
        );
      }
    }
    const record = InventoryRecord.of('StorageLocation', 'warehouse', l)
      .event(
        'location_status_changed',
        ctx.now,
        { location_id: id, full_code: l.full_code, from: l.status, to },
        l.site_id,
      )
      .transition(action, l.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'storage_location',
      id,
      l.version,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return getLocation(ctx.tx, id);
  },
});

export const WAREHOUSE_COMMANDS = [
  CreateWarehouse,
  UpdateWarehouse,
  ChangeWarehouseStatus,
  CreateLocation,
  UpdateLocation,
  ChangeLocationStatus,
];
