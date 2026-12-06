/**
 * Read models over the ledger: movements, ledger entries, balances and availability. Reads run
 * in a transaction scoped (RLS) to the plants where the caller holds the read permission; costs
 * and values are shown only with inventory.valuation.read for the row's plant.
 */
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  AvailabilityCheckBody,
  AvailabilityCheckResult,
  ItemAvailability,
  LedgerEntry,
  LedgerQuery,
  MovementListQuery,
  StockAvailabilityQuery,
  StockBalance,
  StockMovement,
  StockMovementDetail,
  StockMovementLine,
  StockQuery,
} from '@mom/contracts';
import { decodeCursor, encodeCursor, type Queryable } from '@mom/service-kit';
import { D, fmt, fmtOrNull } from '../domain/quantities';
import { movementActions } from '../domain/rules';
import { csv, escapeLike, iso, isoOrNull, rows, uuidArray, where } from '../infrastructure/sql';
import { getItem, invalid, itemRefs, locationRefs, lotRefs, toBaseQuantity } from './common';
import { getMovementRow, movementLines, siteTotals, type MovementRow } from './ledger';

export type ValueVisible = (siteId: string | null) => boolean;

// -- movements -----------------------------------------------------------------------------------
export async function movementViews(db: Queryable, list: MovementRow[]): Promise<StockMovement[]> {
  if (list.length === 0) return [];
  const ids = list.map((m) => m.id);
  const stats = await rows<{ movement_id: string; line_count: number; total: string }>(
    db,
    sql`SELECT movement_id, COUNT(*)::int AS line_count, SUM(base_quantity)::text AS total
        FROM inventory.stock_movement_line WHERE movement_id = ANY(${uuidArray(ids)}) GROUP BY movement_id`,
  );
  const reversals = await rows<{ id: string; reversal_of_id: string }>(
    db,
    sql`SELECT id, reversal_of_id FROM inventory.stock_movement WHERE reversal_of_id = ANY(${uuidArray(ids)})`,
  );
  const stat = new Map(stats.map((s) => [s.movement_id, s]));
  const reversedBy = new Map(reversals.map((r) => [r.reversal_of_id, r.id]));
  return list.map((m) => ({
    id: m.id,
    site_id: m.site_id,
    movement_number: m.movement_number,
    movement_type: m.movement_type,
    status: m.status,
    reference_type: m.reference_type,
    reference_id: m.reference_id,
    reference_number: m.reference_number,
    production_order_id: m.production_order_id,
    reservation_id: m.reservation_id,
    adjustment_id: m.adjustment_id,
    machine_id: m.machine_id,
    is_reversal: m.is_reversal,
    reversal_of_id: m.reversal_of_id,
    reversed_by_id: reversedBy.get(m.id) ?? null,
    external_source: m.external_source,
    external_id: m.external_id,
    occurred_at: iso(m.occurred_at),
    posted_at: isoOrNull(m.posted_at),
    posted_by: m.posted_by,
    reason: m.reason,
    notes: m.notes,
    line_count: stat.get(m.id)?.line_count ?? 0,
    total_quantity: fmt(stat.get(m.id)?.total ?? 0),
    allowed_actions: movementActions(m.status, m.is_reversal, reversedBy.has(m.id)),
    version: m.version,
    created_at: iso(m.created_at),
    created_by: m.created_by,
  }));
}

export async function listMovements(db: Queryable, q: z.output<typeof MovementListQuery>) {
  const types = csv(q.movement_type);
  const after = decodeCursor(q.cursor);
  const term = q.reference ? `%${escapeLike(q.reference)}%` : null;
  const list = await rows<MovementRow>(
    db,
    sql`SELECT m.* FROM inventory.stock_movement m WHERE ${where([
      q.site_id ? sql`m.site_id = ${q.site_id}` : null,
      types.length
        ? sql`m.movement_type IN (${sql.join(
            types.map((t) => sql`${t}`),
            sql`, `,
          )})`
        : null,
      q.status ? sql`m.status = ${q.status}` : null,
      q.item_id
        ? sql`EXISTS (SELECT 1 FROM inventory.stock_movement_line l WHERE l.movement_id = m.id AND l.item_id = ${q.item_id})`
        : null,
      term ? sql`(m.reference_number ILIKE ${term} OR m.movement_number ILIKE ${term})` : null,
      q.production_order_id ? sql`m.production_order_id = ${q.production_order_id}` : null,
      q.reservation_id ? sql`m.reservation_id = ${q.reservation_id}` : null,
      q.from ? sql`m.occurred_at >= ${q.from}` : null,
      q.to ? sql`m.occurred_at < ${q.to}` : null,
      after ? sql`m.id < ${after}` : null,
    ])} ORDER BY m.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  const items = await movementViews(db, page);
  return {
    items,
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

export async function lineViews(
  db: Queryable,
  lines: Awaited<ReturnType<typeof movementLines>>,
  showValue: boolean,
) {
  const item = await itemRefs(
    db,
    lines.map((l) => l.item_id),
  );
  const location = await locationRefs(
    db,
    lines.flatMap((l) => [l.from_location_id, l.to_location_id]),
  );
  const lot = await lotRefs(
    db,
    lines.map((l) => l.lot_id),
  );
  return lines.map((l): StockMovementLine => ({
    id: l.id,
    line_no: l.line_no,
    item: item(l.item_id),
    quantity: fmt(l.quantity),
    uom: l.uom,
    conversion_factor: fmt(l.conversion_factor),
    base_quantity: fmt(l.base_quantity),
    base_uom: l.base_uom,
    from_location: l.from_location_id ? location(l.from_location_id) : null,
    to_location: l.to_location_id ? location(l.to_location_id) : null,
    from_status: l.from_status,
    to_status: l.to_status,
    lot: lot(l.lot_id),
    lot_number: l.lot_number,
    serial_numbers: l.serial_numbers ?? [],
    unit_cost: showValue ? fmtOrNull(l.unit_cost) : null,
    reservation_line_id: l.reservation_line_id,
    reason_code: l.reason_code,
    notes: l.notes,
  }));
}

export async function movementDetail(
  db: Queryable,
  id: string,
  visible: ValueVisible,
): Promise<StockMovementDetail> {
  const m = await getMovementRow({ tx: db }, id);
  const [view] = await movementViews(db, [m]);
  const show = visible(m.site_id);
  const lines = await lineViews(db, await movementLines({ tx: db }, [id]), show);
  const entries = await ledgerViews(
    db,
    await ledgerRows(db, sql`e.movement_id = ${id}`, 10000),
    visible,
  );
  return { ...view!, lines, entries };
}

// -- ledger --------------------------------------------------------------------------------------
interface LedgerRow {
  id: string;
  seq: string;
  site_id: string;
  movement_id: string;
  movement_number: string;
  movement_type: StockMovement['movement_type'];
  is_reversal: boolean;
  reference_number: string | null;
  item_id: string;
  location_id: string;
  lot_id: string | null;
  stock_status: LedgerEntry['stock_status'];
  quantity: string;
  unit_cost: string | null;
  value: string | null;
  balance_after: string;
  posted_at: unknown;
}

async function ledgerRows(
  db: Queryable,
  condition: ReturnType<typeof sql>,
  limit: number,
  desc = false,
) {
  return rows<LedgerRow>(
    db,
    sql`SELECT e.id, e.seq::text, e.site_id, e.movement_id, m.movement_number, e.movement_type, m.is_reversal,
               m.reference_number, e.item_id, e.location_id, e.lot_id, e.stock_status, e.quantity::text,
               e.unit_cost::text, e.value::text, e.balance_after::text, e.posted_at
        FROM inventory.inventory_ledger_entry e JOIN inventory.stock_movement m ON m.id = e.movement_id
        WHERE ${condition} ORDER BY e.seq ${desc ? sql`DESC` : sql`ASC`} LIMIT ${limit}`,
  );
}

export async function ledgerViews(
  db: Queryable,
  list: LedgerRow[],
  visible: ValueVisible,
): Promise<LedgerEntry[]> {
  const item = await itemRefs(
    db,
    list.map((e) => e.item_id),
  );
  const location = await locationRefs(
    db,
    list.map((e) => e.location_id),
  );
  const lot = await lotRefs(
    db,
    list.map((e) => e.lot_id),
  );
  return list.map((e) => {
    const show = visible(e.site_id);
    return {
      id: e.id,
      seq: Number(e.seq),
      site_id: e.site_id,
      movement_id: e.movement_id,
      movement_number: e.movement_number,
      movement_type: e.movement_type,
      is_reversal: e.is_reversal,
      reference_number: e.reference_number,
      item: item(e.item_id),
      location: location(e.location_id),
      lot: lot(e.lot_id),
      stock_status: e.stock_status,
      quantity: fmt(e.quantity),
      unit_cost: show ? fmtOrNull(e.unit_cost) : null,
      value: show ? fmtOrNull(e.value) : null,
      balance_after: fmt(e.balance_after),
      posted_at: iso(e.posted_at),
    };
  });
}

function decodeSeq(cursor: string): string {
  const text = Buffer.from(cursor, 'base64url').toString();
  const m = /^seq:(\d{1,19})$/.exec(text);
  if (!m) throw invalid('INVALID_CURSOR', 'Invalid cursor', 'cursor');
  return m[1]!;
}

export async function listLedger(
  db: Queryable,
  q: z.output<typeof LedgerQuery>,
  visible: ValueVisible,
) {
  const after = q.cursor ? decodeSeq(q.cursor) : null;
  const list = await ledgerRows(
    db,
    where([
      q.site_id ? sql`e.site_id = ${q.site_id}` : null,
      q.item_id ? sql`e.item_id = ${q.item_id}` : null,
      q.lot_id ? sql`e.lot_id = ${q.lot_id}` : null,
      q.location_id ? sql`e.location_id = ${q.location_id}` : null,
      q.warehouse_id ? sql`e.warehouse_id = ${q.warehouse_id}` : null,
      q.movement_type ? sql`e.movement_type = ${q.movement_type}` : null,
      q.from ? sql`e.posted_at >= ${q.from}` : null,
      q.to ? sql`e.posted_at < ${q.to}` : null,
      after ? sql`e.seq < ${after}::bigint` : null,
    ]),
    q.limit + 1,
    true,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await ledgerViews(db, page, visible),
    next_cursor:
      list.length > q.limit
        ? Buffer.from(`seq:${page[page.length - 1]!.seq}`).toString('base64url')
        : null,
  };
}

// -- balances ------------------------------------------------------------------------------------
interface BalanceRow {
  id: string;
  site_id: string;
  item_id: string;
  location_id: string;
  lot_id: string | null;
  stock_status: StockBalance['stock_status'];
  on_hand: string;
  reserved: string;
  last_receipt_at: unknown;
  last_movement_at: unknown;
}

export async function balanceViews(db: Queryable, list: BalanceRow[]): Promise<StockBalance[]> {
  const item = await itemRefs(
    db,
    list.map((b) => b.item_id),
  );
  const location = await locationRefs(
    db,
    list.map((b) => b.location_id),
  );
  const lot = await lotRefs(
    db,
    list.map((b) => b.lot_id),
  );
  return list.map((b) => ({
    id: b.id,
    site_id: b.site_id,
    item: item(b.item_id),
    location: location(b.location_id),
    lot: lot(b.lot_id),
    stock_status: b.stock_status,
    on_hand: fmt(b.on_hand),
    reserved: fmt(b.reserved),
    free: fmt(D(b.on_hand).minus(D(b.reserved))),
    last_receipt_at: isoOrNull(b.last_receipt_at),
    last_movement_at: iso(b.last_movement_at),
  }));
}

export async function listStock(db: Queryable, q: z.output<typeof StockQuery>) {
  const types = csv(q.item_type);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeCursor(q.cursor);
  const list = await rows<BalanceRow>(
    db,
    sql`SELECT b.id, b.site_id, b.item_id, b.location_id, b.lot_id, b.stock_status, b.on_hand::text,
               b.reserved::text, b.last_receipt_at, b.last_movement_at
        FROM inventory.inventory_balance b JOIN inventory.item_ref i ON i.id = b.item_id
        LEFT JOIN inventory.inventory_lot lt ON lt.id = b.lot_id
        WHERE ${where([
          q.site_id ? sql`b.site_id = ${q.site_id}` : null,
          q.warehouse_id ? sql`b.warehouse_id = ${q.warehouse_id}` : null,
          q.location_id
            ? sql`b.location_id IN (WITH RECURSIVE sub AS (
                SELECT id FROM inventory.storage_location WHERE id = ${q.location_id}
                UNION ALL SELECT c.id FROM inventory.storage_location c JOIN sub ON c.parent_id = sub.id)
                SELECT id FROM sub)`
            : null,
          q.item_id ? sql`b.item_id = ${q.item_id}` : null,
          q.lot_id ? sql`b.lot_id = ${q.lot_id}` : null,
          q.stock_status ? sql`b.stock_status = ${q.stock_status}` : null,
          types.length
            ? sql`i.item_type IN (${sql.join(
                types.map((t) => sql`${t}`),
                sql`, `,
              )})`
            : null,
          term
            ? sql`(i.code ILIKE ${term} OR i.name ILIKE ${term} OR lt.lot_number ILIKE ${term})`
            : null,
          q.positive_only ? sql`b.on_hand > 0` : null,
          after ? sql`b.id > ${after}` : null,
        ])}
        ORDER BY b.id LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await balanceViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

// -- availability --------------------------------------------------------------------------------
export async function availability(
  db: Queryable,
  q: z.output<typeof StockAvailabilityQuery>,
): Promise<ItemAvailability[]> {
  const ids = csv(q.item_ids);
  if (ids.length === 0 || ids.length > 200) {
    throw invalid('INVALID_ITEMS', 'Give between 1 and 200 item ids', 'item_ids');
  }
  const item = await itemRefs(db, ids);
  const r = await rows<{
    item_id: string;
    stock_status: string;
    on_hand: string;
    reserved: string;
  }>(
    db,
    sql`SELECT item_id, stock_status, SUM(on_hand)::text AS on_hand, SUM(reserved)::text AS reserved
        FROM inventory.inventory_balance
        WHERE site_id = ${q.site_id} AND item_id = ANY(${uuidArray(ids)})
          ${q.warehouse_id ? sql`AND warehouse_id = ${q.warehouse_id}` : sql``}
        GROUP BY item_id, stock_status`,
  );
  return ids.map((id) => {
    const mine = r.filter((x) => x.item_id === id);
    const onHand = mine.reduce((a, x) => a.plus(D(x.on_hand)), D(0));
    const reserved = mine.reduce((a, x) => a.plus(D(x.reserved)), D(0));
    const avail = mine
      .filter((x) => x.stock_status === 'available')
      .reduce((a, x) => a.plus(D(x.on_hand).minus(D(x.reserved))), D(0));
    return {
      item: item(id),
      site_id: q.site_id,
      on_hand: fmt(onHand),
      reserved: fmt(reserved),
      available: fmt(avail),
      by_status: Object.fromEntries(mine.map((x) => [x.stock_status, fmt(x.on_hand)])),
    };
  });
}

/** Can the requested quantities be reserved now (excluding lots expired by the required date)? */
export async function availabilityCheck(
  db: Queryable,
  body: z.output<typeof AvailabilityCheckBody>,
): Promise<AvailabilityCheckResult> {
  const ids = body.lines.map((l) => l.item_id);
  const item = await itemRefs(db, ids);
  const totals = await siteTotals({ tx: db }, body.site_id, ids);
  const lines = [];
  for (const [i, l] of body.lines.entries()) {
    const row = await getItem(db, l.item_id, `lines.${i}.item_id`);
    const qty = await toBaseQuantity(db, row, l.quantity, l.uom, `lines.${i}.quantity`);
    let available = totals.get(l.item_id)!.available;
    if (body.warehouse_id || body.required_date) {
      const r = await rows<{ free: string }>(
        db,
        sql`SELECT COALESCE(SUM(b.on_hand - b.reserved), 0)::text AS free
            FROM inventory.inventory_balance b LEFT JOIN inventory.inventory_lot lt ON lt.id = b.lot_id
            WHERE b.site_id = ${body.site_id} AND b.item_id = ${l.item_id} AND b.stock_status = 'available'
              ${body.warehouse_id ? sql`AND b.warehouse_id = ${body.warehouse_id}` : sql``}
              ${body.required_date ? sql`AND (lt.expires_on IS NULL OR lt.expires_on >= ${body.required_date}::date)` : sql``}`,
      );
      available = D(r[0]?.free ?? 0);
    }
    const shortage = qty.base.greaterThan(available) ? qty.base.minus(available) : D(0);
    lines.push({
      item: item(l.item_id),
      requested_quantity: fmt(qty.quantity),
      uom: qty.uom,
      base_quantity: fmt(qty.base),
      available: fmt(available),
      shortage: fmt(shortage),
      sufficient: shortage.isZero(),
    });
  }
  return { site_id: body.site_id, sufficient: lines.every((l) => l.sufficient), lines };
}
