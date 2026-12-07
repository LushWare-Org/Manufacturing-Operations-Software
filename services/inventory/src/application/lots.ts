/**
 * Lots, serial numbers and traceability (plan §4.6, §5.11, §5.12). A lot's quality status
 * moves all its stock (status_change movements through the posting engine) so the ledger
 * records every quality decision.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ChangeLotStatusBody,
  CreateLotBody,
  UpdateLotBody,
  type ExpiryState,
  type InventoryLot,
  type LotListQuery,
  type LotTraceability,
  type SerialListQuery,
  type SerialNumber,
  type SerialNumberDetail,
  type StockStatus,
  type TraceNode,
  type TraceUsage,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, decodeCursor, encodeCursor, type Queryable } from '@mom/service-kit';
import { fmt } from '../domain/quantities';
import { InventoryRecord } from '../domain/rules';
import { dayOrNull, escapeLike, iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  authorizeAny,
  conflict,
  findLots,
  getItem,
  guardedUpdate,
  invalid,
  itemRefs,
  loadPolicy,
  locationRefs,
  lotRef,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  shelfLife,
  withConflicts,
  type LotRow,
} from './common';
import { commandEnv, type Env } from './events';
import { insertMovement, postMovement } from './ledger';
import { checkVersion } from './movements';

const todayUtc = (now: Date) => now.toISOString().slice(0, 10);

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function expiryState(
  expires: string | null,
  today: string,
  warningDays: number,
): { state: ExpiryState; days: number | null } {
  if (!expires) return { state: 'none', days: null };
  const days = daysBetween(today, expires);
  if (days < 0) return { state: 'expired', days };
  if (days <= warningDays) return { state: 'expiring', days };
  return { state: 'ok', days };
}

export async function lotViews(db: Queryable, list: LotRow[], now: Date): Promise<InventoryLot[]> {
  if (list.length === 0) return [];
  const policy = await loadPolicy(db);
  const item = await itemRefs(
    db,
    list.map((l) => l.item_id),
  );
  const stock = await rows<{ lot_id: string; on_hand: string; reserved: string }>(
    db,
    sql`SELECT lot_id, SUM(on_hand)::text AS on_hand, SUM(reserved)::text AS reserved FROM inventory.inventory_balance
        WHERE lot_id = ANY(${uuidArray(list.map((l) => l.id))}) GROUP BY lot_id`,
  );
  const s = new Map(stock.map((x) => [x.lot_id, x]));
  const today = todayUtc(now);
  return list.map((l) => {
    const expires = dayOrNull(l.expires_on);
    const e = expiryState(expires, today, policy.expiry_warning_days);
    return {
      id: l.id,
      item: item(l.item_id),
      lot_number: l.lot_number,
      origin: l.origin as InventoryLot['origin'],
      supplier_code: l.supplier_code,
      supplier_name: l.supplier_name,
      supplier_lot_number: l.supplier_lot_number,
      manufacturer_lot_number: l.manufacturer_lot_number,
      manufactured_on: dayOrNull(l.manufactured_on),
      expires_on: expires,
      received_on: dayOrNull(l.received_on),
      quality_status: l.quality_status,
      status_reason: l.status_reason,
      purchase_order_reference: l.purchase_order_reference,
      production_order_id: l.production_order_id,
      notes: l.notes,
      on_hand: fmt(s.get(l.id)?.on_hand ?? 0),
      reserved: fmt(s.get(l.id)?.reserved ?? 0),
      expiry_state: e.state,
      days_to_expiry: e.days,
      version: l.version,
      created_at: iso(l.created_at),
    };
  });
}

export async function getLotRow(db: Queryable, id: string, forUpdate = false) {
  const l = await one<LotRow>(
    db,
    sql`SELECT * FROM inventory.inventory_lot WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!l) throw notFound('LOT_NOT_FOUND', 'Lot not found');
  return l;
}

export async function getLot(db: Queryable, id: string, now: Date) {
  return (await lotViews(db, [await getLotRow(db, id)], now))[0]!;
}

export async function listLots(db: Queryable, q: z.output<typeof LotListQuery>, now: Date) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeCursor(q.cursor);
  const policy = await loadPolicy(db);
  const today = todayUtc(now);
  const warnUntil = new Date(
    Date.parse(`${today}T00:00:00Z`) + policy.expiry_warning_days * 86_400_000,
  )
    .toISOString()
    .slice(0, 10);
  const list = await rows<LotRow>(
    db,
    sql`SELECT l.* FROM inventory.inventory_lot l WHERE ${where([
      q.item_id ? sql`l.item_id = ${q.item_id}` : null,
      q.quality_status ? sql`l.quality_status = ${q.quality_status}` : null,
      term
        ? sql`(l.lot_number ILIKE ${term} OR l.supplier_lot_number ILIKE ${term} OR l.supplier_name ILIKE ${term}
              OR EXISTS (SELECT 1 FROM inventory.item_ref i WHERE i.id = l.item_id AND i.code ILIKE ${term}))`
        : null,
      q.expiry_state === 'none' ? sql`l.expires_on IS NULL` : null,
      q.expiry_state === 'expired' ? sql`l.expires_on < ${today}::date` : null,
      q.expiry_state === 'expiring'
        ? sql`l.expires_on >= ${today}::date AND l.expires_on <= ${warnUntil}::date`
        : null,
      q.expiry_state === 'ok' ? sql`l.expires_on > ${warnUntil}::date` : null,
      q.in_stock === true
        ? sql`EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = l.id AND b.on_hand > 0)`
        : null,
      q.in_stock === false
        ? sql`NOT EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = l.id AND b.on_hand > 0)`
        : null,
      after ? sql`l.id < ${after}` : null,
    ])} ORDER BY l.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await lotViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const CreateLot = defineCommand({
  type: 'inventory.CreateLot.v1',
  permission: null,
  schema: CreateLotBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorizeAny(ctx.principal, P.LOT_MANAGE);
    const item = await getItem(ctx.tx, b.item_id);
    if (item.tracking !== 'lot')
      throw invalid('LOT_NOT_ALLOWED', `Item ${item.code} is not lot-tracked`, 'item_id');
    if (b.production_order_id) {
      const order = await one(
        ctx.tx,
        sql`SELECT 1 FROM inventory.production_order_ref WHERE id = ${b.production_order_id}`,
      );
      if (!order)
        throw invalid('ORDER_NOT_FOUND', 'Production order not found', 'production_order_id');
    }
    const number = b.lot_number?.trim() || (await nextNumber(ctx.tx, ctx.tenantId, 'lot', 'LOT-'));
    const life = shelfLife(item);
    const expires =
      b.expires_on ?? (life && b.manufactured_on ? addDays(b.manufactured_on, life) : null);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO inventory.inventory_lot (id, tenant_id, item_id, lot_number, origin, supplier_code, supplier_name,
          supplier_lot_number, manufacturer_lot_number, manufactured_on, expires_on, quality_status,
          purchase_order_reference, production_order_id, notes, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${item.id}, ${number}, ${b.origin}, ${b.supplier_code ?? null},
          ${b.supplier_name ?? null}, ${b.supplier_lot_number ?? null}, ${b.manufacturer_lot_number ?? null},
          ${b.manufactured_on ?? null}, ${expires}, 'available', ${b.purchase_order_reference ?? null},
          ${b.production_order_id ?? null}, ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id},
          ${ctx.principal.id})`),
    );
    const lot = await getLotRow(ctx.tx, id);
    ctx.track(
      InventoryRecord.of('InventoryLot', 'lot', lot, { created: true }).event('created', ctx.now, {
        lot_id: id,
        item_id: item.id,
        item_code: item.code,
        lot_number: number,
        origin: b.origin,
        expires_on: expires,
        quality_status: 'available',
        supplier_code: lot.supplier_code,
        supplier_name: lot.supplier_name,
        supplier_lot_number: lot.supplier_lot_number,
        purchase_order_reference: lot.purchase_order_reference,
        production_order_id: lot.production_order_id,
      }),
    );
    ctx.audit({ resourceType: 'inventory_lot', resourceId: id });
    return getLot(ctx.tx, id, ctx.now);
  },
});

const LOT_FIELDS = [
  'supplier_code',
  'supplier_name',
  'supplier_lot_number',
  'manufacturer_lot_number',
  'manufactured_on',
  'expires_on',
  'purchase_order_reference',
  'notes',
] as const;

export const UpdateLot = defineCommand({
  type: 'inventory.UpdateLot.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateLotBody }),
  async handle({ id, changes }, ctx) {
    authorizeAny(ctx.principal, P.LOT_MANAGE);
    const lot = await getLotRow(ctx.tx, id, true);
    checkVersion(ctx, lot.version, `Lot ${lot.lot_number}`);
    const fields = LOT_FIELDS.filter((f) => changes[f] !== undefined);
    const sets = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    if (changes.expires_on !== undefined && changes.expires_on !== dayOrNull(lot.expires_on)) {
      // A new expiry date re-arms the expiry notifications.
      sets.push(sql`expiry_warned_at = NULL`, sql`expired_at = NULL`);
    }
    sets.push(
      sql`version = ${lot.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await withConflicts(() =>
      guardedUpdate(ctx.tx, 'inventory_lot', id, lot.version, sql.join(sets, sql`, `)),
    );
    const after = await getLotRow(ctx.tx, id);
    ctx.audit({
      resourceType: 'inventory_lot',
      resourceId: id,
      changes: Object.fromEntries(
        fields.map((f) => {
          const pick = (r: LotRow) =>
            f === 'manufactured_on' || f === 'expires_on' ? dayOrNull(r[f]) : r[f];
          return [f, { from: pick(lot), to: pick(after) }];
        }),
      ),
    });
    return getLot(ctx.tx, id, ctx.now);
  },
});

/**
 * Set a lot's quality status and move all its stock to that status: one status_change movement
 * per plant. Reserved stock blocks the change (release the reservation first).
 */
export async function changeLotStatus(
  env: Env,
  lot: LotRow,
  to: StockStatus,
  reason: string,
  canChangeSite: (siteId: string) => boolean,
): Promise<string[]> {
  const balances = await rows<{
    id: string;
    site_id: string;
    location_id: string;
    stock_status: StockStatus;
    on_hand: string;
    reserved: string;
  }>(
    env.tx,
    sql`SELECT id, site_id, location_id, stock_status, on_hand::text, reserved::text FROM inventory.inventory_balance
        WHERE lot_id = ${lot.id} AND on_hand > 0 AND stock_status <> ${to} ORDER BY id FOR UPDATE`,
  );
  const reserved = balances.find((b) => Number(b.reserved) > 0);
  if (reserved) {
    throw conflict(
      'LOT_RESERVED',
      `Lot ${lot.lot_number} has reserved stock; release the reservations first`,
      {
        balance_id: reserved.id,
      },
    );
  }
  const item = await getItem(env.tx, lot.item_id);
  const bySite = new Map<string, typeof balances>();
  for (const b of balances) {
    if (!canChangeSite(b.site_id)) {
      throw invalid(
        'STATUS_PERMISSION',
        `Changing stock status at plant ${b.site_id} needs ${P.QUALITY_MANAGE}`,
      );
    }
    bySite.set(b.site_id, [...(bySite.get(b.site_id) ?? []), b]);
  }
  const movements: string[] = [];
  for (const [siteId, list] of bySite) {
    const id = await insertMovement(
      env,
      {
        site_id: siteId,
        movement_type: 'status_change',
        reference_type: 'internal',
        reference_number: lot.lot_number,
        occurred_at: env.now,
        reason,
      },
      list.map((b) => ({
        item_id: item.id,
        quantity: fmt(b.on_hand),
        uom: item.base_uom,
        conversion_factor: '1',
        base_quantity: fmt(b.on_hand),
        base_uom: item.base_uom,
        from_location_id: b.location_id,
        to_location_id: b.location_id,
        from_status: b.stock_status,
        to_status: to,
        lot_id: lot.id,
        lot_number: lot.lot_number,
        reason_code: 'quality',
      })),
    );
    await postMovement(env, id, { created: true });
    movements.push(id);
  }
  return movements;
}

/**
 * Change a lot's quality status: the stock moves (changeLotStatus), the lot row is updated and
 * `lot.status_changed` is recorded (with the quality instruction it applies, if any). Returns the
 * lot's record so callers can add events to the same aggregate version sequence.
 */
export async function setLotStatus(
  env: Env,
  lot: LotRow,
  to: StockStatus,
  reason: string,
  canChangeSite: (siteId: string) => boolean,
  options: { qualityInstructionId?: string | null } = {},
): Promise<{ record: InventoryRecord; movements: string[] }> {
  const movements = await changeLotStatus(env, lot, to, reason, canChangeSite);
  const record = InventoryRecord.of('InventoryLot', 'lot', lot)
    .event('status_changed', env.now, {
      lot_id: lot.id,
      item_id: lot.item_id,
      lot_number: lot.lot_number,
      from: lot.quality_status,
      to,
      reason,
      movement_ids: movements,
      quality_instruction_id: options.qualityInstructionId ?? null,
    })
    .transition('change_status', lot.quality_status, to, env.now, reason);
  await guardedUpdate(
    env.tx,
    'inventory_lot',
    lot.id,
    lot.version,
    sql`quality_status = ${to}, status_reason = ${reason}, version = ${record.version},
        updated_at = ${env.now}, updated_by = ${env.userId}`,
  );
  env.sink(record);
  return { record, movements };
}

export const ChangeLotStatus = defineCommand({
  type: 'inventory.ChangeLotStatus.v1',
  permission: null,
  schema: ChangeLotStatusBody.extend({ id: z.uuid() }),
  async handle({ id, quality_status, reason }, ctx) {
    authorizeAny(ctx.principal, P.QUALITY_MANAGE);
    const lot = await getLotRow(ctx.tx, id, true);
    checkVersion(ctx, lot.version, `Lot ${lot.lot_number}`);
    if (lot.quality_status === quality_status) {
      throw conflict(
        'INVALID_STATE_TRANSITION',
        `Lot ${lot.lot_number} is already ${quality_status}`,
      );
    }
    await setLotStatus(commandEnv(ctx), lot, quality_status, reason, (s) =>
      ctx.principal.can(P.QUALITY_MANAGE, s),
    );
    ctx.audit({
      resourceType: 'inventory_lot',
      resourceId: id,
      changes: { quality_status: { from: lot.quality_status, to: quality_status } },
    });
    return getLot(ctx.tx, id, ctx.now);
  },
});

// -- traceability --------------------------------------------------------------------------------
interface TraceRow {
  lot_id: string;
  via_lot_id: string | null;
  depth: number;
  production_order_id: string | null;
  quantity: string | null;
}

async function trace(
  db: Queryable,
  lotId: string,
  dir: 'backward' | 'forward',
): Promise<TraceRow[]> {
  const [from, to] =
    dir === 'backward' ? ['child_lot_id', 'parent_lot_id'] : ['parent_lot_id', 'child_lot_id'];
  return rows<TraceRow>(
    db,
    sql`WITH RECURSIVE t(lot_id, via_lot_id, depth, production_order_id, quantity, path) AS (
          SELECT g.${sql.raw(to)}, g.${sql.raw(from)}, 1, g.production_order_id, g.quantity, ARRAY[g.${sql.raw(from)}, g.${sql.raw(to)}]
          FROM inventory.lot_genealogy g WHERE g.${sql.raw(from)} = ${lotId}
          UNION ALL
          SELECT g.${sql.raw(to)}, g.${sql.raw(from)}, t.depth + 1, g.production_order_id, g.quantity, t.path || g.${sql.raw(to)}
          FROM inventory.lot_genealogy g JOIN t ON g.${sql.raw(from)} = t.lot_id
          WHERE t.depth < 20 AND NOT g.${sql.raw(to)} = ANY(t.path))
        SELECT DISTINCT ON (lot_id, via_lot_id) lot_id, via_lot_id, depth, production_order_id, quantity::text
        FROM t ORDER BY lot_id, via_lot_id, depth`,
  );
}

async function traceNodes(db: Queryable, list: TraceRow[]): Promise<TraceNode[]> {
  const lots = await findLots(
    db,
    list.map((t) => t.lot_id),
  );
  const item = await itemRefs(
    db,
    [...lots.values()].map((l) => l.item_id),
  );
  const orderIds = [
    ...new Set(list.map((t) => t.production_order_id).filter((x): x is string => Boolean(x))),
  ];
  const orders = new Map(
    orderIds.length
      ? (
          await rows<{ id: string; order_number: string }>(
            db,
            sql`SELECT id, order_number FROM inventory.production_order_ref WHERE id = ANY(${uuidArray(orderIds)})`,
          )
        ).map((o) => [o.id, o.order_number])
      : [],
  );
  return list
    .filter((t) => lots.has(t.lot_id))
    .sort((a, b) => a.depth - b.depth)
    .map((t) => {
      const l = lots.get(t.lot_id)!;
      return {
        lot: lotRef(l),
        item: item(l.item_id),
        depth: t.depth,
        via_lot_id: t.via_lot_id,
        production_order_id: t.production_order_id,
        production_order_number: t.production_order_id
          ? (orders.get(t.production_order_id) ?? null)
          : null,
        quantity: t.quantity === null ? null : fmt(t.quantity),
        supplier_code: l.supplier_code,
        supplier_name: l.supplier_name,
        supplier_lot_number: l.supplier_lot_number,
      };
    });
}

async function usages(db: Queryable, lotIds: string[], inbound: boolean): Promise<TraceUsage[]> {
  if (lotIds.length === 0) return [];
  const r = await rows<{
    lot_id: string;
    lot_number: string;
    movement_id: string;
    movement_number: string;
    movement_type: TraceUsage['movement_type'];
    reference_type: string | null;
    reference_number: string | null;
    production_order_id: string | null;
    quantity: string;
    posted_at: unknown;
  }>(
    db,
    sql`SELECT e.lot_id, l.lot_number, m.id AS movement_id, m.movement_number, m.movement_type, m.reference_type,
               m.reference_number, m.production_order_id, ABS(SUM(e.quantity))::text AS quantity, MIN(e.posted_at) AS posted_at
        FROM inventory.inventory_ledger_entry e
        JOIN inventory.stock_movement m ON m.id = e.movement_id
        JOIN inventory.inventory_lot l ON l.id = e.lot_id
        WHERE e.lot_id = ANY(${uuidArray(lotIds)})
          AND m.movement_type IN ${
            inbound
              ? sql`('purchase_receipt', 'production_receipt', 'customer_return', 'material_return', 'adjustment')`
              : sql`('production_issue', 'material_issue', 'sales_dispatch', 'supplier_return', 'scrap', 'write_off', 'adjustment')`
          }
        GROUP BY e.lot_id, l.lot_number, m.id
        HAVING SUM(e.quantity) ${inbound ? sql`> 0` : sql`< 0`}
        ORDER BY MIN(e.posted_at)`,
  );
  return r.map((u) => ({ ...u, quantity: fmt(u.quantity), posted_at: iso(u.posted_at) }));
}

export async function traceability(db: Queryable, id: string, now: Date): Promise<LotTraceability> {
  const lot = await getLot(db, id, now);
  const backwardRows = await trace(db, id, 'backward');
  const forwardRows = await trace(db, id, 'forward');
  const backward = await traceNodes(db, backwardRows);
  const forward = await traceNodes(db, forwardRows);
  return {
    lot,
    backward,
    forward,
    usages: await usages(db, [id, ...forward.map((n) => n.lot.id)], false),
    receipts: await usages(db, [id, ...backward.map((n) => n.lot.id)], true),
  };
}

// -- serials -------------------------------------------------------------------------------------
interface SerialRow {
  id: string;
  item_id: string;
  serial_number: string;
  lot_id: string | null;
  status: SerialNumber['status'];
  site_id: string | null;
  location_id: string | null;
  stock_status: StockStatus | null;
  last_movement_id: string | null;
  updated_at: unknown;
}

async function serialViews(db: Queryable, list: SerialRow[]): Promise<SerialNumber[]> {
  const item = await itemRefs(
    db,
    list.map((s) => s.item_id),
  );
  const location = await locationRefs(
    db,
    list.map((s) => s.location_id),
  );
  return list.map((s) => ({
    id: s.id,
    item: item(s.item_id),
    serial_number: s.serial_number,
    lot_id: s.lot_id,
    status: s.status,
    site_id: s.site_id,
    location: s.location_id ? location(s.location_id) : null,
    stock_status: s.stock_status,
    last_movement_id: s.last_movement_id,
    updated_at: iso(s.updated_at),
  }));
}

export async function listSerials(db: Queryable, q: z.output<typeof SerialListQuery>) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeCursor(q.cursor);
  const list = await rows<SerialRow>(
    db,
    sql`SELECT * FROM inventory.serial_number WHERE ${where([
      q.item_id ? sql`item_id = ${q.item_id}` : null,
      q.status ? sql`status = ${q.status}` : null,
      term ? sql`serial_number ILIKE ${term}` : null,
      after ? sql`id > ${after}` : null,
    ])} ORDER BY id LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await serialViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function serialDetail(db: Queryable, id: string): Promise<SerialNumberDetail> {
  const s = await one<SerialRow>(db, sql`SELECT * FROM inventory.serial_number WHERE id = ${id}`);
  if (!s) throw notFound('SERIAL_NOT_FOUND', 'Serial number not found');
  const [view] = await serialViews(db, [s]);
  const history = await rows<{
    id: string;
    movement_id: string;
    movement_number: string;
    movement_type: TraceUsage['movement_type'];
    from_location_id: string | null;
    to_location_id: string | null;
    from_status: string | null;
    to_status: string;
    occurred_at: unknown;
  }>(
    db,
    sql`SELECT sm.id, sm.movement_id, m.movement_number, m.movement_type, sm.from_location_id, sm.to_location_id,
               sm.from_status, sm.to_status, sm.occurred_at
        FROM inventory.serial_movement sm JOIN inventory.stock_movement m ON m.id = sm.movement_id
        WHERE sm.serial_id = ${id} ORDER BY sm.occurred_at, sm.id`,
  );
  const location = await locationRefs(
    db,
    history.flatMap((h) => [h.from_location_id, h.to_location_id]),
  );
  return {
    ...view!,
    history: history.map((h) => ({
      id: h.id,
      movement_id: h.movement_id,
      movement_number: h.movement_number,
      movement_type: h.movement_type,
      from_location: h.from_location_id ? location(h.from_location_id) : null,
      to_location: h.to_location_id ? location(h.to_location_id) : null,
      from_status: h.from_status,
      to_status: h.to_status,
      occurred_at: iso(h.occurred_at),
    })),
  };
}

export const LOT_COMMANDS = [CreateLot, UpdateLot, ChangeLotStatus];
