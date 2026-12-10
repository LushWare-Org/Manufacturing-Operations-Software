/**
 * Inventory catalog (plan §4.4, §6.1): policy, units, conversions and the inventory view of the
 * item master — settings, identifiers, suppliers, spare-part compatibility and per-plant stock
 * policies. The item master itself stays in product-definition (projected into item_ref).
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddCompatibilityBody,
  AddItemIdentifierBody,
  CreateItemSupplierBody,
  CreateUomBody,
  CreateUomConversionBody,
  InventoryPolicyBody,
  ItemSettingBody,
  StockPolicyBody,
  UpdateItemSupplierBody,
  UpdateUomBody,
  UpdateUomConversionBody,
  type CompatiblePart,
  type ConversionResult,
  type ConvertQuery,
  type InventoryItem,
  type InventoryItemDetail,
  type InventoryItemListQuery,
  type ItemCompatibility,
  type ItemIdentifier,
  type ItemSetting,
  type ItemStockPolicy,
  type ItemSupplier,
  type LookupResult,
  type StockTotals,
  type Uom,
  type UomConversion,
  type UomConversionQuery,
  type UomConversionStateData,
  type UomStateData,
} from '@mom/contracts';
import { uuid7, type JsonObject } from '@mom/kernel';
import {
  defineCommand,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import { fmt, fmtOrNull } from '../domain/quantities';
import { CATALOG_LIFECYCLE, InventoryRecord } from '../domain/rules';
import { csv, escapeLike, iso, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  canSeeValue,
  conflict,
  getItem,
  guardedUpdate,
  invalid,
  itemRef,
  itemRefs,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  policyView,
  requireActiveSite,
  toBaseQuantity,
  withConflicts,
  type ItemRow,
} from './common';
import { commandEnv } from './events';
import { afterStockChange } from './ledger';
import { checkVersion } from './movements';

const upper = (code: string) => code.trim().toUpperCase();

// -- unit catalog state (product definition and procurement convert with it) -------------------
type CatalogEntity = 'uom' | 'uom_conversion';
interface CatalogRow {
  id: string;
  tenant_id: string;
  version: number;
}

export const uomState = (u: UomRow): UomStateData => ({
  uom_id: u.id,
  code: u.code,
  name: u.name,
  dimension: u.dimension,
  decimals: u.decimals,
  status: u.status,
});
export const conversionState = (c: ConversionRow): UomConversionStateData => ({
  conversion_id: c.id,
  item_id: c.item_id,
  from_uom: c.from_uom,
  to_uom: c.to_uom,
  factor: fmt(c.factor),
  status: c.status,
});

/**
 * A unit or conversion as a state-publishing record: `row` is the row as written (its version is
 * the one published). `created` keeps the version (a new row, or a republication).
 */
export function catalogRecord(
  entity: CatalogEntity,
  row: CatalogRow,
  event: string,
  snapshot: JsonObject,
  at: Date,
): InventoryRecord {
  const aggregate = entity === 'uom' ? 'Uom' : 'UomConversion';
  return InventoryRecord.of(aggregate, entity, row, { publishesState: true, created: true })
    .event(event, at, snapshot)
    .withSnapshot(snapshot);
}

/** Track the row's new state for the command's outbox and remember the version published. */
async function publishCatalog(
  ctx: CommandContext,
  entity: CatalogEntity,
  row: CatalogRow,
  event: string,
  snapshot: JsonObject,
) {
  ctx.track(catalogRecord(entity, row, event, snapshot, ctx.now));
  await ctx.tx.execute(
    sql`UPDATE ${sql.raw(`inventory.${entity}`)} SET state_published_version = ${row.version} WHERE id = ${row.id}`,
  );
}
const publishUom = (ctx: CommandContext, u: UomRow, event: string) =>
  publishCatalog(ctx, 'uom', u, event, uomState(u) as unknown as JsonObject);
const publishConversion = (ctx: CommandContext, c: ConversionRow, event: string) =>
  publishCatalog(ctx, 'uom_conversion', c, event, conversionState(c) as unknown as JsonObject);
const nn = <T>(v: T | undefined | null): T | null => (v === undefined ? null : v);

// -- policy --------------------------------------------------------------------------------------
export const PutPolicy = defineCommand({
  type: 'inventory.PutPolicy.v1',
  permission: P.POLICY_MANAGE,
  schema: InventoryPolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The inventory policy');
    const types = [...new Set(b.reservation_approval_types)];
    const itemTypes = [...new Set(b.adjustment_approval_item_types)];
    await ctx.tx.execute(sql`
      INSERT INTO inventory.inventory_policy (tenant_id, default_allocation_strategy, expiry_warning_days,
        auto_block_expired, reservation_approval_types, adjustment_approval_mode, adjustment_value_threshold,
        adjustment_quantity_threshold, adjustment_approval_item_types, currency_code, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${b.default_allocation_strategy}, ${b.expiry_warning_days}, ${b.auto_block_expired},
        ${`{${types.join(',')}}`}::text[], ${b.adjustment_approval_mode}, ${nn(b.adjustment_value_threshold)},
        ${nn(b.adjustment_quantity_threshold)}, ${`{${itemTypes.join(',')}}`}::text[], ${b.currency_code}, 1,
        ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET
        default_allocation_strategy = EXCLUDED.default_allocation_strategy,
        expiry_warning_days = EXCLUDED.expiry_warning_days, auto_block_expired = EXCLUDED.auto_block_expired,
        reservation_approval_types = EXCLUDED.reservation_approval_types,
        adjustment_approval_mode = EXCLUDED.adjustment_approval_mode,
        adjustment_value_threshold = EXCLUDED.adjustment_value_threshold,
        adjustment_quantity_threshold = EXCLUDED.adjustment_quantity_threshold,
        adjustment_approval_item_types = EXCLUDED.adjustment_approval_item_types,
        currency_code = EXCLUDED.currency_code, version = inventory.inventory_policy.version + 1,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({ resourceType: 'inventory_policy', resourceId: ctx.tenantId });
    return policyView(await loadPolicy(ctx.tx));
  },
});

// -- units ---------------------------------------------------------------------------------------
export interface UomRow {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  dimension: Uom['dimension'];
  decimals: number;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

const uomView = (u: UomRow): Uom => ({
  id: u.id,
  code: u.code,
  name: u.name,
  dimension: u.dimension,
  decimals: u.decimals,
  status: u.status,
  version: u.version,
  created_at: iso(u.created_at),
  updated_at: iso(u.updated_at),
});

export async function listUoms(db: Queryable, q: { status?: string; q?: string }) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<UomRow>(
    db,
    sql`SELECT * FROM inventory.uom WHERE ${where([
      q.status ? sql`status = ${q.status}` : null,
      term ? sql`(code ILIKE ${term} OR name ILIKE ${term})` : null,
    ])} ORDER BY dimension, code`,
  );
  return list.map(uomView);
}

async function getUom(db: Queryable, id: string, forUpdate = false) {
  const u = await one<UomRow>(
    db,
    sql`SELECT * FROM inventory.uom WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!u) throw notFound('UOM_NOT_FOUND', 'Unit not found');
  return u;
}

export const CreateUom = defineCommand({
  type: 'inventory.CreateUom.v1',
  permission: P.ITEM_MANAGE,
  schema: CreateUomBody,
  successStatus: 201,
  async handle(b, ctx) {
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.uom (id, tenant_id, code, name, dimension, decimals, status, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${upper(b.code)}, ${b.name}, ${b.dimension}, ${b.decimals}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'uom', resourceId: id });
    const created = await getUom(ctx.tx, id);
    await publishUom(ctx, created, 'created');
    return uomView(created);
  },
});

export const UpdateUom = defineCommand({
  type: 'inventory.UpdateUom.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateUomBody }),
  async handle({ id, changes }, ctx) {
    const u = await getUom(ctx.tx, id, true);
    checkVersion(ctx, u.version, `Unit ${u.code}`);
    if (changes.decimals !== undefined && changes.decimals < u.decimals) {
      const used = await one(
        ctx.tx,
        sql`SELECT 1 FROM inventory.item_ref WHERE base_uom = ${u.code} LIMIT 1`,
      );
      if (used) {
        throw conflict(
          'UOM_IN_USE',
          'Fewer decimals would invalidate stock of items using this base unit',
        );
      }
    }
    await guardedUpdate(
      ctx.tx,
      'uom',
      id,
      u.version,
      sql`name = ${changes.name ?? u.name}, dimension = ${changes.dimension ?? u.dimension},
          decimals = ${changes.decimals ?? u.decimals}, version = ${u.version + 1}, updated_at = ${ctx.now},
          updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'uom', resourceId: id });
    const updated = await getUom(ctx.tx, id);
    await publishUom(ctx, updated, 'updated');
    return uomView(updated);
  },
});

export const ChangeUomStatus = defineCommand({
  type: 'inventory.ChangeUomStatus.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'deactivate']) }),
  async handle({ id, action }, ctx) {
    const u = await getUom(ctx.tx, id, true);
    checkVersion(ctx, u.version, `Unit ${u.code}`);
    const to = CATALOG_LIFECYCLE.target(u.status, action);
    await guardedUpdate(
      ctx.tx,
      'uom',
      id,
      u.version,
      sql`status = ${to}, version = ${u.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'uom', resourceId: id });
    const changed = await getUom(ctx.tx, id);
    await publishUom(ctx, changed, to === 'active' ? 'activated' : 'deactivated');
    return uomView(changed);
  },
});

export const DEFAULT_UOMS: [string, string, Uom['dimension'], number][] = [
  ['EA', 'Each', 'count', 0],
  ['PCS', 'Pieces', 'count', 0],
  ['SET', 'Set', 'count', 0],
  ['BOX', 'Box', 'count', 0],
  ['PAL', 'Pallet', 'count', 0],
  ['ROLL', 'Roll', 'count', 0],
  ['KG', 'Kilogram', 'mass', 3],
  ['G', 'Gram', 'mass', 3],
  ['T', 'Tonne', 'mass', 6],
  ['L', 'Litre', 'volume', 3],
  ['ML', 'Millilitre', 'volume', 3],
  ['M', 'Metre', 'length', 3],
  ['CM', 'Centimetre', 'length', 2],
  ['MM', 'Millimetre', 'length', 1],
  ['M2', 'Square metre', 'area', 3],
  ['H', 'Hour', 'time', 2],
];
export const DEFAULT_CONVERSIONS: [string, string, string][] = [
  ['KG', 'G', '1000'],
  ['T', 'KG', '1000'],
  ['L', 'ML', '1000'],
  ['M', 'CM', '100'],
  ['M', 'MM', '1000'],
  ['CM', 'MM', '10'],
];

/** Create the standard units and conversions that do not exist yet (idempotent). */
export const SeedUoms = defineCommand({
  type: 'inventory.SeedUoms.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({}),
  async handle(_b, ctx) {
    let units = 0;
    let conversions = 0;
    for (const [code, name, dimension, decimals] of DEFAULT_UOMS) {
      const r = await ctx.tx.execute(sql`
        INSERT INTO inventory.uom (id, tenant_id, code, name, dimension, decimals, status, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${code}, ${name}, ${dimension}, ${decimals}, 'active', 1, ${ctx.now},
          ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
        ON CONFLICT ON CONSTRAINT uq_uom_code DO NOTHING RETURNING *`);
      for (const u of r.rows as unknown as UomRow[]) await publishUom(ctx, u, 'created');
      units += r.rowCount ?? 0;
    }
    for (const [from, to, factor] of DEFAULT_CONVERSIONS) {
      const r = await ctx.tx.execute(sql`
        INSERT INTO inventory.uom_conversion (id, tenant_id, item_id, from_uom, to_uom, factor, status, version,
          created_at, updated_at, created_by, updated_by)
        SELECT ${uuid7()}, ${ctx.tenantId}, NULL, ${from}, ${to}, ${factor}, 'active', 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id}
        WHERE NOT EXISTS (SELECT 1 FROM inventory.uom_conversion WHERE item_id IS NULL
          AND ((from_uom = ${from} AND to_uom = ${to}) OR (from_uom = ${to} AND to_uom = ${from})))
        RETURNING *`);
      for (const c of r.rows as unknown as ConversionRow[]) {
        await publishConversion(ctx, c, 'created');
      }
      conversions += r.rowCount ?? 0;
    }
    ctx.audit({ resourceType: 'uom', resourceId: null });
    return { units_created: units, conversions_created: conversions };
  },
});

// -- conversions ---------------------------------------------------------------------------------
export interface ConversionRow {
  id: string;
  tenant_id: string;
  item_id: string | null;
  from_uom: string;
  to_uom: string;
  factor: string;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

async function conversionViews(db: Queryable, list: ConversionRow[]): Promise<UomConversion[]> {
  const item = await itemRefs(
    db,
    list.map((c) => c.item_id).filter((x): x is string => Boolean(x)),
  );
  return list.map((c) => ({
    id: c.id,
    item: c.item_id ? item(c.item_id) : null,
    from_uom: c.from_uom,
    to_uom: c.to_uom,
    factor: fmt(c.factor),
    status: c.status,
    version: c.version,
    created_at: iso(c.created_at),
    updated_at: iso(c.updated_at),
  }));
}

export async function listConversions(db: Queryable, q: z.output<typeof UomConversionQuery>) {
  const list = await rows<ConversionRow>(
    db,
    sql`SELECT * FROM inventory.uom_conversion WHERE ${where([
      q.scope === 'global' ? sql`item_id IS NULL` : null,
      q.scope === 'item' ? sql`item_id IS NOT NULL` : null,
      q.item_id ? sql`(item_id = ${q.item_id} OR item_id IS NULL)` : null,
    ])} ORDER BY item_id NULLS FIRST, from_uom, to_uom`,
  );
  return conversionViews(db, list);
}

async function getConversion(db: Queryable, id: string, forUpdate = false) {
  const c = await one<ConversionRow>(
    db,
    sql`SELECT * FROM inventory.uom_conversion WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!c) throw notFound('CONVERSION_NOT_FOUND', 'Conversion not found');
  return c;
}

export const CreateConversion = defineCommand({
  type: 'inventory.CreateUomConversion.v1',
  permission: P.ITEM_MANAGE,
  schema: CreateUomConversionBody,
  successStatus: 201,
  async handle(b, ctx) {
    const from = upper(b.from_uom);
    const to = upper(b.to_uom);
    if (from === to) throw invalid('INVALID_CONVERSION', 'Choose two different units', 'to_uom');
    const item = b.item_id ? await getItem(ctx.tx, b.item_id) : null;
    for (const [code, field] of [
      [from, 'from_uom'],
      [to, 'to_uom'],
    ] as const) {
      if (item && code === upper(item.base_uom)) continue;
      const exists = await one(ctx.tx, sql`SELECT 1 FROM inventory.uom WHERE code = ${code}`);
      if (!exists) throw invalid('UOM_NOT_FOUND', `Unit ${code} is not defined`, field);
    }
    const reverse = await one(
      ctx.tx,
      sql`SELECT 1 FROM inventory.uom_conversion WHERE COALESCE(item_id::text, '') = ${b.item_id ?? ''}
          AND from_uom = ${to} AND to_uom = ${from}`,
    );
    if (reverse) {
      throw conflict(
        'CONVERSION_EXISTS',
        `A conversion ${to} → ${from} already exists (it is used both ways)`,
      );
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.uom_conversion (id, tenant_id, item_id, from_uom, to_uom, factor, status, version,
          created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.item_id ?? null}, ${from}, ${to}, ${String(b.factor)}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'uom_conversion', resourceId: id });
    const created = await getConversion(ctx.tx, id);
    await publishConversion(ctx, created, 'created');
    return (await conversionViews(ctx.tx, [created]))[0]!;
  },
});

export const UpdateConversion = defineCommand({
  type: 'inventory.UpdateUomConversion.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateUomConversionBody }),
  async handle({ id, changes }, ctx) {
    const c = await getConversion(ctx.tx, id, true);
    checkVersion(ctx, c.version, 'The conversion');
    await guardedUpdate(
      ctx.tx,
      'uom_conversion',
      id,
      c.version,
      sql`factor = ${String(changes.factor)}, version = ${c.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'uom_conversion',
      resourceId: id,
      changes: { factor: { from: fmt(c.factor), to: String(changes.factor) } },
    });
    const updated = await getConversion(ctx.tx, id);
    await publishConversion(ctx, updated, 'updated');
    return (await conversionViews(ctx.tx, [updated]))[0]!;
  },
});

export const ChangeConversionStatus = defineCommand({
  type: 'inventory.ChangeUomConversionStatus.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'deactivate']) }),
  async handle({ id, action }, ctx) {
    const c = await getConversion(ctx.tx, id, true);
    checkVersion(ctx, c.version, 'The conversion');
    const to = CATALOG_LIFECYCLE.target(c.status, action);
    await guardedUpdate(
      ctx.tx,
      'uom_conversion',
      id,
      c.version,
      sql`status = ${to}, version = ${c.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'uom_conversion', resourceId: id });
    const changed = await getConversion(ctx.tx, id);
    await publishConversion(ctx, changed, to === 'active' ? 'activated' : 'deactivated');
    return (await conversionViews(ctx.tx, [changed]))[0]!;
  },
});

export async function convert(
  db: Queryable,
  q: z.output<typeof ConvertQuery>,
): Promise<ConversionResult> {
  const item = await getItem(db, q.item_id);
  const to = upper(q.to ?? item.base_uom);
  const toBaseResult = await toBaseQuantity(db, item, String(q.quantity), q.from);
  let result = toBaseResult.base;
  let factor = toBaseResult.factor;
  if (to !== upper(item.base_uom)) {
    const back = await toBaseQuantity(db, item, '1', to, 'to');
    result = toBaseResult.base.dividedBy(back.base).toDecimalPlaces(6);
    factor = toBaseResult.factor.dividedBy(back.factor);
  }
  return {
    item_id: item.id,
    quantity: fmt(q.quantity),
    from: upper(q.from),
    to,
    factor: fmt(factor.toDecimalPlaces(12)),
    result: fmt(result),
  };
}

// -- item settings -------------------------------------------------------------------------------
interface SettingRow {
  item_id: string;
  material_group: string | null;
  product_family: string | null;
  storage_requirements: string | null;
  handling_requirements: string | null;
  hazard_class: string | null;
  allocation_strategy: 'fifo' | 'fefo' | null;
  inspection_on_receipt: boolean;
  shelf_life_days: number | null;
  purchase_uom: string | null;
  storage_uom: string | null;
  consumption_uom: string | null;
  manufacturer: string | null;
  brand: string | null;
  standard_cost: string | null;
  image_document_id: string | null;
  notes: string | null;
  version: number;
  updated_at: unknown;
}

function settingView(
  s: SettingRow,
  defaultStrategy: 'fifo' | 'fefo',
  showValue: boolean,
): ItemSetting {
  return {
    item_id: s.item_id,
    material_group: s.material_group,
    product_family: s.product_family,
    storage_requirements: s.storage_requirements,
    handling_requirements: s.handling_requirements,
    hazard_class: s.hazard_class,
    allocation_strategy: s.allocation_strategy,
    effective_allocation_strategy: s.allocation_strategy ?? defaultStrategy,
    inspection_on_receipt: s.inspection_on_receipt,
    shelf_life_days: s.shelf_life_days,
    purchase_uom: s.purchase_uom,
    storage_uom: s.storage_uom,
    consumption_uom: s.consumption_uom,
    manufacturer: s.manufacturer,
    brand: s.brand,
    standard_cost: showValue ? fmtOrNull(s.standard_cost) : null,
    image_document_id: s.image_document_id,
    notes: s.notes,
    version: s.version,
    updated_at: iso(s.updated_at),
  };
}

const SETTING_FIELDS = [
  'material_group',
  'product_family',
  'storage_requirements',
  'handling_requirements',
  'hazard_class',
  'allocation_strategy',
  'inspection_on_receipt',
  'shelf_life_days',
  'purchase_uom',
  'storage_uom',
  'consumption_uom',
  'manufacturer',
  'brand',
  'standard_cost',
  'image_document_id',
  'notes',
] as const;

export const PutItemSettings = defineCommand({
  type: 'inventory.PutItemSettings.v1',
  permission: P.ITEM_MANAGE,
  schema: ItemSettingBody.extend({ item_id: z.uuid() }),
  async handle(b, ctx) {
    const item = await getItem(ctx.tx, b.item_id);
    const current = await one<SettingRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_setting WHERE item_id = ${item.id} FOR UPDATE`,
    );
    checkVersion(ctx, current?.version ?? 0, `Settings of ${item.code}`);
    const values: Record<string, unknown> = {};
    for (const f of SETTING_FIELDS) {
      let v = (b as Record<string, unknown>)[f];
      if (v === undefined) v = f === 'inspection_on_receipt' ? false : null;
      if (typeof v === 'string' && f.endsWith('_uom')) v = upper(v);
      if (f === 'standard_cost' && v !== null) v = String(v);
      values[f] = v;
    }
    const cols = sql.raw(SETTING_FIELDS.join(', '));
    const vals = sql.join(
      SETTING_FIELDS.map((f) => sql`${values[f]}`),
      sql`, `,
    );
    const updates = sql.raw(SETTING_FIELDS.map((f) => `${f} = EXCLUDED.${f}`).join(', '));
    await ctx.tx.execute(sql`
      INSERT INTO inventory.item_setting (item_id, tenant_id, ${cols}, version, created_at, updated_at, created_by, updated_by)
      VALUES (${item.id}, ${ctx.tenantId}, ${vals}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
      ON CONFLICT (item_id) DO UPDATE SET ${updates}, version = inventory.item_setting.version + 1,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    const after = (await one<SettingRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_setting WHERE item_id = ${item.id}`,
    ))!;
    const changes = Object.fromEntries(
      SETTING_FIELDS.filter((f) => String(current?.[f] ?? null) !== String(after[f] ?? null)).map(
        (f) => [f, { from: current?.[f] ?? null, to: after[f] ?? null }],
      ),
    );
    ctx.track(
      InventoryRecord.of('InventoryItem', 'item', {
        id: item.id,
        tenant_id: ctx.tenantId,
        version: after.version,
      }).event('settings_updated', ctx.now, {
        item_id: item.id,
        item_code: item.code,
        inspection_on_receipt: after.inspection_on_receipt,
        allocation_strategy: after.allocation_strategy,
        shelf_life_days: after.shelf_life_days,
        /** Consumed by cost-performance (standard price of components, docs/DEV_SECTIONS/K §1.3). */
        standard_cost:
          after.standard_cost === null || after.standard_cost === undefined
            ? null
            : String(after.standard_cost),
        changed: Object.keys(changes),
      }),
    );
    ctx.audit({ resourceType: 'item_setting', resourceId: item.id, changes });
    const policy = await loadPolicy(ctx.tx);
    return settingView(after, policy.default_allocation_strategy, canSeeValue(ctx.principal, null));
  },
});

// -- identifiers ---------------------------------------------------------------------------------
interface IdentifierRow {
  id: string;
  item_id: string;
  identifier_type: ItemIdentifier['identifier_type'];
  value: string;
  created_at: unknown;
}
const identifierView = (r: IdentifierRow): ItemIdentifier => ({
  id: r.id,
  item_id: r.item_id,
  identifier_type: r.identifier_type,
  value: r.value,
  created_at: iso(r.created_at),
});

export const AddIdentifier = defineCommand({
  type: 'inventory.AddItemIdentifier.v1',
  permission: P.ITEM_MANAGE,
  schema: AddItemIdentifierBody.extend({ item_id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const item = await getItem(ctx.tx, b.item_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.item_identifier (id, tenant_id, item_id, identifier_type, value, created_at, created_by)
        VALUES (${id}, ${ctx.tenantId}, ${item.id}, ${b.identifier_type}, ${b.value.trim()}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'item_identifier', resourceId: id });
    return identifierView(
      (await one<IdentifierRow>(
        ctx.tx,
        sql`SELECT * FROM inventory.item_identifier WHERE id = ${id}`,
      ))!,
    );
  },
});

export const RemoveIdentifier = defineCommand({
  type: 'inventory.RemoveItemIdentifier.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const row = await one<IdentifierRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_identifier WHERE id = ${id}`,
    );
    if (!row) throw notFound('IDENTIFIER_NOT_FOUND', 'Identifier not found');
    await ctx.tx.execute(sql`DELETE FROM inventory.item_identifier WHERE id = ${id}`);
    ctx.audit({
      resourceType: 'item_identifier',
      resourceId: id,
      changes: { value: { from: `${row.identifier_type}:${row.value}`, to: null } },
    });
    return { id, removed: true };
  },
});

// -- suppliers -----------------------------------------------------------------------------------
interface SupplierRow {
  id: string;
  item_id: string;
  supplier_code: string;
  supplier_name: string;
  supplier_item_code: string | null;
  lead_time_days: number | null;
  minimum_order_quantity: string | null;
  purchase_uom: string | null;
  last_unit_price: string | null;
  currency_code: string | null;
  is_preferred: boolean;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}
const supplierView = (s: SupplierRow, showValue: boolean): ItemSupplier => ({
  id: s.id,
  item_id: s.item_id,
  supplier_code: s.supplier_code,
  supplier_name: s.supplier_name,
  supplier_item_code: s.supplier_item_code,
  lead_time_days: s.lead_time_days,
  minimum_order_quantity: fmtOrNull(s.minimum_order_quantity),
  purchase_uom: s.purchase_uom,
  last_unit_price: showValue ? fmtOrNull(s.last_unit_price) : null,
  currency_code: s.currency_code,
  is_preferred: s.is_preferred,
  status: s.status,
  version: s.version,
  created_at: iso(s.created_at),
  updated_at: iso(s.updated_at),
});

export async function listSuppliers(db: Queryable, itemId: string, principal: Principal) {
  const list = await rows<SupplierRow>(
    db,
    sql`SELECT * FROM inventory.item_supplier WHERE item_id = ${itemId} ORDER BY is_preferred DESC, supplier_code`,
  );
  return list.map((s) => supplierView(s, canSeeValue(principal, null)));
}

async function getSupplier(db: Queryable, id: string) {
  const s = await one<SupplierRow>(
    db,
    sql`SELECT * FROM inventory.item_supplier WHERE id = ${id} FOR UPDATE`,
  );
  if (!s) throw notFound('SUPPLIER_NOT_FOUND', 'Item supplier not found');
  return s;
}

export const CreateSupplier = defineCommand({
  type: 'inventory.CreateItemSupplier.v1',
  permission: P.ITEM_MANAGE,
  schema: CreateItemSupplierBody.extend({ item_id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const item = await getItem(ctx.tx, b.item_id);
    const id = uuid7();
    if (b.is_preferred) {
      await ctx.tx.execute(
        sql`UPDATE inventory.item_supplier SET is_preferred = false WHERE item_id = ${item.id}`,
      );
    }
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.item_supplier (id, tenant_id, item_id, supplier_code, supplier_name, supplier_item_code,
          lead_time_days, minimum_order_quantity, purchase_uom, last_unit_price, currency_code, is_preferred, status,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${item.id}, ${upper(b.supplier_code)}, ${b.supplier_name},
          ${nn(b.supplier_item_code)}, ${nn(b.lead_time_days)}, ${b.minimum_order_quantity == null ? null : String(b.minimum_order_quantity)},
          ${b.purchase_uom ? upper(b.purchase_uom) : null}, ${b.last_unit_price == null ? null : String(b.last_unit_price)},
          ${nn(b.currency_code)}, ${b.is_preferred}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'item_supplier', resourceId: id });
    return supplierView(await getSupplier(ctx.tx, id), canSeeValue(ctx.principal, null));
  },
});

export const UpdateSupplier = defineCommand({
  type: 'inventory.UpdateItemSupplier.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), changes: UpdateItemSupplierBody }),
  async handle({ id, changes }, ctx) {
    const s = await getSupplier(ctx.tx, id);
    checkVersion(ctx, s.version, `Supplier ${s.supplier_code}`);
    if (changes.is_preferred) {
      await ctx.tx.execute(
        sql`UPDATE inventory.item_supplier SET is_preferred = false WHERE item_id = ${s.item_id} AND id <> ${id}`,
      );
    }
    const sets: SQL[] = [];
    const set = (col: string, v: unknown) => sets.push(sql`${sql.raw(col)} = ${v}`);
    if (changes.supplier_name !== undefined) set('supplier_name', changes.supplier_name);
    if (changes.supplier_item_code !== undefined)
      set('supplier_item_code', changes.supplier_item_code);
    if (changes.lead_time_days !== undefined) set('lead_time_days', changes.lead_time_days);
    if (changes.minimum_order_quantity !== undefined)
      set(
        'minimum_order_quantity',
        changes.minimum_order_quantity == null ? null : String(changes.minimum_order_quantity),
      );
    if (changes.purchase_uom !== undefined)
      set('purchase_uom', changes.purchase_uom ? upper(changes.purchase_uom) : null);
    if (changes.last_unit_price !== undefined)
      set(
        'last_unit_price',
        changes.last_unit_price == null ? null : String(changes.last_unit_price),
      );
    if (changes.currency_code !== undefined) set('currency_code', changes.currency_code);
    if (changes.is_preferred !== undefined) set('is_preferred', changes.is_preferred);
    sets.push(
      sql`version = ${s.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await withConflicts(() =>
      guardedUpdate(ctx.tx, 'item_supplier', id, s.version, sql.join(sets, sql`, `)),
    );
    ctx.audit({ resourceType: 'item_supplier', resourceId: id });
    return supplierView(await getSupplier(ctx.tx, id), canSeeValue(ctx.principal, null));
  },
});

export const ChangeSupplierStatus = defineCommand({
  type: 'inventory.ChangeItemSupplierStatus.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'deactivate']) }),
  async handle({ id, action }, ctx) {
    const s = await getSupplier(ctx.tx, id);
    checkVersion(ctx, s.version, `Supplier ${s.supplier_code}`);
    const to = CATALOG_LIFECYCLE.target(s.status, action);
    await guardedUpdate(
      ctx.tx,
      'item_supplier',
      id,
      s.version,
      sql`status = ${to}, is_preferred = ${to === 'active' ? s.is_preferred : false}, version = ${s.version + 1},
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'item_supplier', resourceId: id });
    return supplierView(await getSupplier(ctx.tx, id), canSeeValue(ctx.principal, null));
  },
});

// -- compatibility -------------------------------------------------------------------------------
interface CompatibilityRow {
  id: string;
  item_id: string;
  target_type: 'machine' | 'machine_category';
  target_id: string;
  notes: string | null;
  created_at: unknown;
}

export async function listCompatibility(
  db: Queryable,
  itemId: string,
): Promise<ItemCompatibility[]> {
  const list = await rows<
    CompatibilityRow & { machine_code: string | null; machine_name: string | null }
  >(
    db,
    sql`SELECT c.*, m.machine_code, m.name AS machine_name FROM inventory.item_compatibility c
        LEFT JOIN inventory.machine_ref m ON c.target_type = 'machine' AND m.id = c.target_id
        WHERE c.item_id = ${itemId} ORDER BY c.target_type, m.machine_code NULLS LAST, c.target_id`,
  );
  return list.map((c) => ({
    id: c.id,
    item_id: c.item_id,
    target_type: c.target_type,
    target_id: c.target_id,
    target_label: c.machine_code
      ? `${c.machine_code} · ${c.machine_name}`
      : c.target_type === 'machine'
        ? c.target_id
        : `Category ${c.target_id}`,
    notes: c.notes,
    created_at: iso(c.created_at),
  }));
}

export const AddCompatibility = defineCommand({
  type: 'inventory.AddItemCompatibility.v1',
  permission: P.ITEM_MANAGE,
  schema: AddCompatibilityBody.extend({ item_id: z.uuid() }),
  successStatus: 201,
  async handle(b, ctx) {
    const item = await getItem(ctx.tx, b.item_id);
    if (b.target_type === 'machine') {
      const m = await one(
        ctx.tx,
        sql`SELECT 1 FROM inventory.machine_ref WHERE id = ${b.target_id}`,
      );
      if (!m) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', 'target_id');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.item_compatibility (id, tenant_id, item_id, target_type, target_id, notes, created_at, created_by)
        VALUES (${id}, ${ctx.tenantId}, ${item.id}, ${b.target_type}, ${b.target_id}, ${nn(b.notes)}, ${ctx.now}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'item_compatibility', resourceId: id });
    return (await listCompatibility(ctx.tx, item.id)).find((c) => c.id === id)!;
  },
});

export const RemoveCompatibility = defineCommand({
  type: 'inventory.RemoveItemCompatibility.v1',
  permission: P.ITEM_MANAGE,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const row = await one<CompatibilityRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_compatibility WHERE id = ${id}`,
    );
    if (!row) throw notFound('COMPATIBILITY_NOT_FOUND', 'Compatibility entry not found');
    await ctx.tx.execute(sql`DELETE FROM inventory.item_compatibility WHERE id = ${id}`);
    ctx.audit({ resourceType: 'item_compatibility', resourceId: id });
    return { id, removed: true };
  },
});

/** Spare parts that fit a machine (directly or by category), with available stock at its plant. */
export async function compatibleParts(db: Queryable, machineId: string): Promise<CompatiblePart[]> {
  const m = await one<{ id: string; site_id: string; category_id: string }>(
    db,
    sql`SELECT id, site_id, category_id FROM inventory.machine_ref WHERE id = ${machineId}`,
  );
  if (!m) throw notFound('MACHINE_NOT_FOUND', 'Machine not found');
  const list = await rows<{
    item_id: string;
    matched_by: 'machine' | 'machine_category';
    available: string;
  }>(
    db,
    sql`SELECT c.item_id, MIN(c.target_type) AS matched_by,
          COALESCE((SELECT SUM(b.on_hand - b.reserved) FROM inventory.inventory_balance b
                    WHERE b.item_id = c.item_id AND b.site_id = ${m.site_id} AND b.stock_status = 'available'), 0)::text AS available
        FROM inventory.item_compatibility c
        WHERE (c.target_type = 'machine' AND c.target_id = ${m.id})
           OR (c.target_type = 'machine_category' AND c.target_id = ${m.category_id})
        GROUP BY c.item_id`,
  );
  const item = await itemRefs(
    db,
    list.map((r) => r.item_id),
  );
  return list
    .map((r) => ({ item: item(r.item_id), matched_by: r.matched_by, available: fmt(r.available) }))
    .sort((a, b) => a.item.code.localeCompare(b.item.code));
}

/** PART_NOT_COMPATIBLE unless the part has no compatibility entries, matches, or is overridden. */
export async function checkCompatibility(
  db: Queryable,
  item: ItemRow,
  machine: { id: string; category_id: string },
  override: string | null | undefined,
  field: string,
): Promise<void> {
  if (override?.trim()) return;
  const entries = await rows<{ target_type: string; target_id: string }>(
    db,
    sql`SELECT target_type, target_id FROM inventory.item_compatibility WHERE item_id = ${item.id}`,
  );
  if (entries.length === 0) return;
  const ok = entries.some(
    (e) =>
      (e.target_type === 'machine' && e.target_id === machine.id) ||
      (e.target_type === 'machine_category' && e.target_id === machine.category_id),
  );
  if (!ok) {
    throw invalid(
      'PART_NOT_COMPATIBLE',
      `${item.code} is not listed as compatible with this machine; give a compatibility override reason to reserve it anyway`,
      field,
    );
  }
}

// -- stock policies ------------------------------------------------------------------------------
interface StockPolicyRow {
  id: string;
  site_id: string;
  item_id: string;
  min_quantity: string | null;
  max_quantity: string | null;
  reorder_point: string | null;
  reorder_quantity: string | null;
  safety_stock: string | null;
  lead_time_days: number | null;
  default_warehouse_id: string | null;
  below_reorder_since: unknown;
  version: number;
  updated_at: unknown;
}
const stockPolicyView = (p: StockPolicyRow): ItemStockPolicy => ({
  id: p.id,
  site_id: p.site_id,
  item_id: p.item_id,
  min_quantity: fmtOrNull(p.min_quantity),
  max_quantity: fmtOrNull(p.max_quantity),
  reorder_point: fmtOrNull(p.reorder_point),
  reorder_quantity: fmtOrNull(p.reorder_quantity),
  safety_stock: fmtOrNull(p.safety_stock),
  lead_time_days: p.lead_time_days,
  default_warehouse_id: p.default_warehouse_id,
  below_reorder_since: isoOrNull(p.below_reorder_since),
  version: p.version,
  updated_at: iso(p.updated_at),
});

export async function listStockPolicies(db: Queryable, itemId: string) {
  const list = await rows<StockPolicyRow>(
    db,
    sql`SELECT * FROM inventory.item_stock_policy WHERE item_id = ${itemId} ORDER BY site_id`,
  );
  return list.map(stockPolicyView);
}

export const PutStockPolicy = defineCommand({
  type: 'inventory.PutStockPolicy.v1',
  permission: P.STOCK_POLICY_MANAGE,
  schema: StockPolicyBody.extend({ item_id: z.uuid(), site_id: z.uuid() }),
  async handle(b, ctx) {
    const item = await getItem(ctx.tx, b.item_id);
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.default_warehouse_id) {
      const w = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM inventory.warehouse WHERE id = ${b.default_warehouse_id}`,
      );
      if (!w || w.site_id !== b.site_id) {
        throw invalid(
          'WRONG_PLANT',
          'The default warehouse must belong to the plant',
          'default_warehouse_id',
        );
      }
    }
    const current = await one<StockPolicyRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_stock_policy WHERE site_id = ${b.site_id} AND item_id = ${item.id} FOR UPDATE`,
    );
    checkVersion(ctx, current?.version ?? 0, `Stock policy of ${item.code}`);
    const q = (v: unknown) => (v === undefined || v === null ? null : String(v));
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.item_stock_policy (id, tenant_id, site_id, item_id, min_quantity, max_quantity,
          reorder_point, reorder_quantity, safety_stock, lead_time_days, default_warehouse_id, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${b.site_id}, ${item.id}, ${q(b.min_quantity)}, ${q(b.max_quantity)},
          ${q(b.reorder_point)}, ${q(b.reorder_quantity)}, ${q(b.safety_stock)}, ${nn(b.lead_time_days)},
          ${nn(b.default_warehouse_id)}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
        ON CONFLICT ON CONSTRAINT uq_item_stock_policy_site_item DO UPDATE SET
          min_quantity = EXCLUDED.min_quantity, max_quantity = EXCLUDED.max_quantity,
          reorder_point = EXCLUDED.reorder_point, reorder_quantity = EXCLUDED.reorder_quantity,
          safety_stock = EXCLUDED.safety_stock, lead_time_days = EXCLUDED.lead_time_days,
          default_warehouse_id = EXCLUDED.default_warehouse_id,
          below_reorder_since = CASE WHEN EXCLUDED.reorder_point IS NULL THEN NULL
                                     ELSE inventory.item_stock_policy.below_reorder_since END,
          version = inventory.item_stock_policy.version + 1, updated_at = EXCLUDED.updated_at,
          updated_by = EXCLUDED.updated_by`),
    );
    await afterStockChange(commandEnv(ctx), b.site_id, [item.id]);
    ctx.audit({ resourceType: 'item_stock_policy', resourceId: item.id });
    const row = (await one<StockPolicyRow>(
      ctx.tx,
      sql`SELECT * FROM inventory.item_stock_policy WHERE site_id = ${b.site_id} AND item_id = ${item.id}`,
    ))!;
    return stockPolicyView(row);
  },
});

// -- item views ----------------------------------------------------------------------------------
interface ItemListRow {
  id: string;
  code: string;
  name: string;
  item_type: InventoryItem['item_type'];
  base_uom: string;
  tracking: InventoryItem['tracking'];
  procurement: string;
  status: InventoryItem['status'];
  shelf_life_days: number | null;
  has_settings: boolean;
  material_group: string | null;
  product_family: string | null;
  manufacturer: string | null;
  on_hand: string;
  reserved: string;
  available: string;
  restricted: string;
  value: string | null;
  reorder_point: string | null;
  stock_state: InventoryItem['stock_state'];
}

function itemListSql(siteId: string | null | undefined, filter: SQL) {
  const site = siteId ? sql`site_id = ${siteId}` : sql`TRUE`;
  return sql`
    SELECT * FROM (
      SELECT i.id, i.code, i.name, i.item_type, i.base_uom, i.tracking, i.procurement, i.status,
        COALESCE(s.shelf_life_days, i.shelf_life_days) AS shelf_life_days, (s.item_id IS NOT NULL) AS has_settings,
        s.material_group, s.product_family, s.manufacturer,
        COALESCE(st.on_hand, 0)::text AS on_hand, COALESCE(st.reserved, 0)::text AS reserved,
        COALESCE(st.available, 0)::text AS available, COALESCE(st.restricted, 0)::text AS restricted,
        v.value::text AS value, pol.reorder_point::text AS reorder_point,
        CASE WHEN COALESCE(st.available, 0) <= 0 THEN 'out'
             WHEN pol.reorder_point IS NULL THEN 'no_policy'
             WHEN st.available <= pol.reorder_point THEN 'low' ELSE 'in_stock' END AS stock_state
      FROM inventory.item_ref i
      LEFT JOIN inventory.item_setting s ON s.item_id = i.id
      LEFT JOIN (
        SELECT item_id, SUM(on_hand) AS on_hand, SUM(reserved) AS reserved,
          SUM(CASE WHEN stock_status = 'available' THEN on_hand - reserved ELSE 0 END) AS available,
          SUM(CASE WHEN stock_status <> 'available' THEN on_hand ELSE 0 END) AS restricted
        FROM inventory.inventory_balance WHERE ${site} GROUP BY item_id) st ON st.item_id = i.id
      LEFT JOIN (SELECT item_id, SUM(value) AS value FROM inventory.item_valuation WHERE ${site} GROUP BY item_id) v
        ON v.item_id = i.id
      LEFT JOIN (SELECT item_id, SUM(reorder_point) AS reorder_point FROM inventory.item_stock_policy
                 WHERE reorder_point IS NOT NULL AND ${site} GROUP BY item_id) pol ON pol.item_id = i.id
    ) x WHERE ${filter}`;
}

const totals = (r: ItemListRow, showValue: boolean): StockTotals => ({
  on_hand: fmt(r.on_hand),
  reserved: fmt(r.reserved),
  available: fmt(r.available),
  restricted: fmt(r.restricted),
  value: showValue ? fmt(r.value ?? 0) : null,
});

const itemView = (r: ItemListRow, showValue: boolean): InventoryItem => ({
  id: r.id,
  code: r.code,
  name: r.name,
  item_type: r.item_type,
  base_uom: r.base_uom,
  tracking: r.tracking,
  status: r.status,
  shelf_life_days: r.shelf_life_days,
  has_settings: r.has_settings,
  material_group: r.material_group,
  product_family: r.product_family,
  manufacturer: r.manufacturer,
  totals: totals(r, showValue),
  reorder_point: fmtOrNull(r.reorder_point),
  stock_state: r.stock_state,
});

const encodeText = (v: string) => Buffer.from(v).toString('base64url');
const decodeText = (v: string | undefined) => (v ? Buffer.from(v, 'base64url').toString() : null);

export async function listItems(
  db: Queryable,
  q: z.output<typeof InventoryItemListQuery>,
  principal: Principal,
) {
  const types = csv(q.item_type);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeText(q.cursor);
  const list = await rows<ItemListRow>(
    db,
    sql`${itemListSql(
      q.site_id,
      where([
        types.length
          ? sql`x.item_type IN (${sql.join(
              types.map((t) => sql`${t}`),
              sql`, `,
            )})`
          : null,
        q.status ? sql`x.status = ${q.status}` : null,
        q.stock_state ? sql`x.stock_state = ${q.stock_state}` : null,
        q.material_group ? sql`x.material_group = ${q.material_group}` : null,
        term
          ? sql`(x.code ILIKE ${term} OR x.name ILIKE ${term} OR x.material_group ILIKE ${term}
          OR EXISTS (SELECT 1 FROM inventory.item_identifier d WHERE d.item_id = x.id AND d.value ILIKE ${term}))`
          : null,
        after ? sql`x.code > ${after}` : null,
      ]),
    )} ORDER BY x.code LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  const show = canSeeValue(principal, q.site_id ?? null);
  return {
    items: page.map((r) => itemView(r, show)),
    next_cursor: list.length > q.limit ? encodeText(page[page.length - 1]!.code) : null,
  };
}

export async function itemDetail(
  db: Queryable,
  id: string,
  principal: Principal,
): Promise<InventoryItemDetail> {
  const row = await one<ItemListRow>(db, sql`${itemListSql(null, sql`x.id = ${id}`)}`);
  if (!row) throw notFound('ITEM_NOT_FOUND', 'Item not found');
  const policy = await loadPolicy(db);
  const setting = await one<SettingRow>(
    db,
    sql`SELECT * FROM inventory.item_setting WHERE item_id = ${id}`,
  );
  const identifiers = await rows<IdentifierRow>(
    db,
    sql`SELECT * FROM inventory.item_identifier WHERE item_id = ${id} ORDER BY identifier_type, value`,
  );
  const sites = await rows<ItemListRow & { site_id: string }>(
    db,
    sql`SELECT b.site_id, SUM(b.on_hand)::text AS on_hand, SUM(b.reserved)::text AS reserved,
          SUM(CASE WHEN b.stock_status = 'available' THEN b.on_hand - b.reserved ELSE 0 END)::text AS available,
          SUM(CASE WHEN b.stock_status <> 'available' THEN b.on_hand ELSE 0 END)::text AS restricted,
          (SELECT v.value FROM inventory.item_valuation v WHERE v.site_id = b.site_id AND v.item_id = b.item_id)::text AS value
        FROM inventory.inventory_balance b WHERE b.item_id = ${id} GROUP BY b.site_id, b.item_id ORDER BY b.site_id`,
  );
  const procurement = await one<{ procurement: string }>(
    db,
    sql`SELECT procurement FROM inventory.item_ref WHERE id = ${id}`,
  );
  return {
    ...itemView(row, canSeeValue(principal, null)),
    procurement: procurement?.procurement ?? 'buy',
    settings: setting
      ? settingView(setting, policy.default_allocation_strategy, canSeeValue(principal, null))
      : null,
    identifiers: identifiers.map(identifierView),
    stock_policies: await listStockPolicies(db, id),
    by_site: sites.map((s) => ({
      site_id: s.site_id,
      totals: totals(s, canSeeValue(principal, s.site_id)),
    })),
  };
}

/** Scan / search by item code, barcode or other identifier, lot number or serial number. */
export async function lookup(db: Queryable, code: string): Promise<LookupResult> {
  const value = code.trim();
  if (!value) throw invalid('INVALID_CODE', 'Give a code to look up', 'code');
  const matches: LookupResult['matches'] = [];
  const byCode = await rows<ItemRow>(
    db,
    sql`SELECT * FROM inventory.item_ref WHERE upper(code) = upper(${value})`,
  );
  for (const i of byCode)
    matches.push({
      kind: 'item',
      item: itemRef(i),
      lot_id: null,
      serial_id: null,
      label: `${i.code} · ${i.name}`,
    });
  const ids = await rows<{ item_id: string; identifier_type: string; value: string }>(
    db,
    sql`SELECT item_id, identifier_type, value FROM inventory.item_identifier WHERE value = ${value}`,
  );
  const lots = await rows<{ id: string; item_id: string; lot_number: string }>(
    db,
    sql`SELECT id, item_id, lot_number FROM inventory.inventory_lot WHERE lot_number = ${value} OR supplier_lot_number = ${value}`,
  );
  const serials = await rows<{ id: string; item_id: string; serial_number: string }>(
    db,
    sql`SELECT id, item_id, serial_number FROM inventory.serial_number WHERE serial_number = ${value}`,
  );
  const item = await itemRefs(db, [
    ...ids.map((i) => i.item_id),
    ...lots.map((l) => l.item_id),
    ...serials.map((s) => s.item_id),
  ]);
  for (const i of ids) {
    matches.push({
      kind: 'identifier',
      item: item(i.item_id),
      lot_id: null,
      serial_id: null,
      label: `${i.identifier_type.replace(/_/g, ' ')} ${i.value}`,
    });
  }
  for (const l of lots)
    matches.push({
      kind: 'lot',
      item: item(l.item_id),
      lot_id: l.id,
      serial_id: null,
      label: `Lot ${l.lot_number}`,
    });
  for (const s of serials) {
    matches.push({
      kind: 'serial',
      item: item(s.item_id),
      lot_id: null,
      serial_id: s.id,
      label: `Serial ${s.serial_number}`,
    });
  }
  return { code: value, matches };
}

export async function getPolicy(db: Queryable) {
  return policyView(await loadPolicy(db));
}

export const CATALOG_COMMANDS = [
  PutPolicy,
  CreateUom,
  UpdateUom,
  ChangeUomStatus,
  SeedUoms,
  CreateConversion,
  UpdateConversion,
  ChangeConversionStatus,
  PutItemSettings,
  AddIdentifier,
  RemoveIdentifier,
  CreateSupplier,
  UpdateSupplier,
  ChangeSupplierStatus,
  AddCompatibility,
  RemoveCompatibility,
  PutStockPolicy,
];
