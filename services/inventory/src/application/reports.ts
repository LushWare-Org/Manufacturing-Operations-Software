/**
 * Reports, dashboard and the integrity check (plan §6.9). Synchronous SQL over the ledger and
 * balances with row limits (`truncated` tells the caller); values only with valuation.read for
 * the row's plant.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import {
  AGING_BUCKETS,
  type AgingRow,
  type ConsumptionReportRow,
  type ExpiryReportRow,
  type IntegrityReport,
  type InventoryDashboard,
  type InventoryReportQuery,
  type MovementReportRow,
  type ReorderRow,
  type StockSummaryRow,
  type TurnoverRow,
  type ValuationRow,
  type VarianceRow,
} from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { D, fmt, fmtOrNull } from '../domain/quantities';
import { csv, iso, isoOrNull, rows, uuidArray, where } from '../infrastructure/sql';
import { itemRefs, loadPolicy } from './common';
import { consumptionLines } from './consumption';
import type { ConsumptionRecordRow, MovementRow } from './ledger';
import { lotViews } from './lots';
import { movementViews, type ValueVisible } from './queries';

type Q = z.output<typeof InventoryReportQuery>;
const result = <T>(list: T[], limit: number, now: Date) => ({
  rows: list.slice(0, limit),
  generated_at: now.toISOString(),
  truncated: list.length > limit,
});

const itemFilter = (q: Q, alias: string): SQL => {
  const types = csv(q.item_type);
  return where([
    q.item_id ? sql`${sql.raw(alias)}.item_id = ${q.item_id}` : null,
    types.length
      ? sql`${sql.raw(alias)}.item_id IN (SELECT id FROM inventory.item_ref WHERE item_type IN (${sql.join(
          types.map((t) => sql`${t}`),
          sql`, `,
        )}))`
      : null,
  ]);
};
const siteFilter = (q: Q, alias: string) =>
  q.site_id ? sql`${sql.raw(alias)}.site_id = ${q.site_id}` : sql`TRUE`;

const stateOf = (available: string, reorder: string | null): StockSummaryRow['stock_state'] =>
  D(available).lessThanOrEqualTo(0)
    ? 'out'
    : reorder === null
      ? 'no_policy'
      : D(available).lessThanOrEqualTo(D(reorder))
        ? 'low'
        : 'in_stock';

// -- stock summary -------------------------------------------------------------------------------
export async function stockSummary(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const list = await rows<{
    site_id: string;
    item_id: string;
    on_hand: string;
    reserved: string;
    available: string;
    quarantine: string;
    inspection: string;
    blocked: string;
    rejected: string;
    average_unit_cost: string | null;
    reorder_point: string | null;
  }>(
    db,
    sql`SELECT b.site_id, b.item_id, SUM(b.on_hand)::text AS on_hand, SUM(b.reserved)::text AS reserved,
          SUM(CASE WHEN b.stock_status = 'available' THEN b.on_hand - b.reserved ELSE 0 END)::text AS available,
          SUM(CASE WHEN b.stock_status = 'quarantine' THEN b.on_hand ELSE 0 END)::text AS quarantine,
          SUM(CASE WHEN b.stock_status = 'inspection' THEN b.on_hand ELSE 0 END)::text AS inspection,
          SUM(CASE WHEN b.stock_status = 'blocked' THEN b.on_hand ELSE 0 END)::text AS blocked,
          SUM(CASE WHEN b.stock_status = 'rejected' THEN b.on_hand ELSE 0 END)::text AS rejected,
          MAX(v.average_unit_cost)::text AS average_unit_cost, MAX(p.reorder_point)::text AS reorder_point
        FROM inventory.inventory_balance b
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        LEFT JOIN inventory.item_stock_policy p ON p.site_id = b.site_id AND p.item_id = b.item_id
        WHERE ${siteFilter(q, 'b')} AND ${itemFilter(q, 'b')}
          ${q.warehouse_id ? sql`AND b.warehouse_id = ${q.warehouse_id}` : sql``}
        GROUP BY b.site_id, b.item_id HAVING SUM(b.on_hand) > 0
        ORDER BY b.site_id, b.item_id LIMIT ${q.limit + 1}`,
  );
  const item = await itemRefs(
    db,
    list.map((r) => r.item_id),
  );
  const out = list.map((r): StockSummaryRow => {
    const show = visible(r.site_id);
    return {
      item: item(r.item_id),
      site_id: r.site_id,
      on_hand: fmt(r.on_hand),
      reserved: fmt(r.reserved),
      available: fmt(r.available),
      quarantine: fmt(r.quarantine),
      inspection: fmt(r.inspection),
      blocked: fmt(r.blocked),
      rejected: fmt(r.rejected),
      average_unit_cost: show ? fmtOrNull(r.average_unit_cost) : null,
      value:
        show && r.average_unit_cost !== null
          ? fmt(D(r.on_hand).times(D(r.average_unit_cost)).toDecimalPlaces(2))
          : null,
      reorder_point: fmtOrNull(r.reorder_point),
      stock_state: stateOf(r.available, r.reorder_point),
    };
  });
  out.sort((a, b) => a.item.code.localeCompare(b.item.code));
  return result(out, q.limit, now);
}

// -- valuation -----------------------------------------------------------------------------------
export async function stockValuation(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const list = await rows<{
    site_id: string;
    item_id: string;
    quantity: string;
    value: string;
    average_unit_cost: string;
  }>(
    db,
    sql`SELECT v.site_id, v.item_id, v.quantity::text, v.value::text, v.average_unit_cost::text
        FROM inventory.item_valuation v WHERE v.quantity > 0 AND ${siteFilter(q, 'v')} AND ${itemFilter(q, 'v')}
        ORDER BY v.value DESC LIMIT ${q.limit + 1}`,
  );
  const visibleRows = list.filter((r) => visible(r.site_id));
  const byWarehouse = visibleRows.length
    ? await rows<{
        site_id: string;
        item_id: string;
        warehouse_id: string;
        warehouse_code: string;
        quantity: string;
      }>(
        db,
        sql`SELECT b.site_id, b.item_id, b.warehouse_id, w.code AS warehouse_code, SUM(b.on_hand)::text AS quantity
            FROM inventory.inventory_balance b JOIN inventory.warehouse w ON w.id = b.warehouse_id
            WHERE b.item_id = ANY(${uuidArray([...new Set(visibleRows.map((r) => r.item_id))])}) AND b.on_hand > 0
            GROUP BY b.site_id, b.item_id, b.warehouse_id, w.code`,
      )
    : [];
  const item = await itemRefs(
    db,
    visibleRows.map((r) => r.item_id),
  );
  return result(
    visibleRows.map((r): ValuationRow => ({
      site_id: r.site_id,
      item: item(r.item_id),
      quantity: fmt(r.quantity),
      average_unit_cost: fmt(r.average_unit_cost),
      value: fmt(r.value),
      by_warehouse: byWarehouse
        .filter((w) => w.site_id === r.site_id && w.item_id === r.item_id)
        .map((w) => ({
          warehouse_id: w.warehouse_id,
          warehouse_code: w.warehouse_code,
          quantity: fmt(w.quantity),
          value: fmt(D(w.quantity).times(D(r.average_unit_cost)).toDecimalPlaces(2)),
        })),
    })),
    q.limit,
    now,
  );
}

// -- movements -----------------------------------------------------------------------------------
const window = (q: Q, now: Date, defaultDays = 30) => {
  // An explicit `to` is exclusive; the default includes everything posted up to now.
  const to = q.to ? new Date(q.to) : new Date(now.getTime() + 1);
  const from = q.from
    ? new Date(q.from)
    : new Date(to.getTime() - (q.days ?? defaultDays) * 86_400_000);
  return { from, to };
};

export async function movementReport(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const { from, to } = window(q, now);
  const list = await rows<{
    day: string;
    site_id: string;
    movement_type: MovementReportRow['movement_type'];
    movements: number;
    entries: number;
    quantity_in: string;
    quantity_out: string;
    value_in: string;
    value_out: string;
  }>(
    db,
    sql`SELECT to_char(e.posted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, e.site_id, e.movement_type,
          COUNT(DISTINCT e.movement_id)::int AS movements, COUNT(*)::int AS entries,
          COALESCE(SUM(e.quantity) FILTER (WHERE e.quantity > 0), 0)::text AS quantity_in,
          COALESCE(-SUM(e.quantity) FILTER (WHERE e.quantity < 0), 0)::text AS quantity_out,
          COALESCE(SUM(e.value) FILTER (WHERE e.quantity > 0), 0)::text AS value_in,
          COALESCE(-SUM(e.value) FILTER (WHERE e.quantity < 0), 0)::text AS value_out
        FROM inventory.inventory_ledger_entry e
        WHERE e.posted_at >= ${from} AND e.posted_at < ${to} AND ${siteFilter(q, 'e')} AND ${itemFilter(q, 'e')}
          ${q.warehouse_id ? sql`AND e.warehouse_id = ${q.warehouse_id}` : sql``}
        GROUP BY 1, 2, 3 ORDER BY 1 DESC, 3 LIMIT ${q.limit + 1}`,
  );
  // Merge plants per day and type; values only when every merged plant is visible.
  const merged = new Map<string, MovementReportRow & { hidden: boolean }>();
  for (const r of list) {
    const key = `${r.day}|${r.movement_type}`;
    const m =
      merged.get(key) ??
      ({
        day: r.day,
        movement_type: r.movement_type,
        movements: 0,
        entries: 0,
        quantity_in: '0',
        quantity_out: '0',
        value_in: '0',
        value_out: '0',
        hidden: false,
      } as MovementReportRow & { hidden: boolean });
    m.movements += r.movements;
    m.entries += r.entries;
    m.quantity_in = fmt(D(m.quantity_in).plus(D(r.quantity_in)));
    m.quantity_out = fmt(D(m.quantity_out).plus(D(r.quantity_out)));
    m.value_in = fmt(D(m.value_in ?? 0).plus(D(r.value_in)));
    m.value_out = fmt(D(m.value_out ?? 0).plus(D(r.value_out)));
    m.hidden ||= !visible(r.site_id);
    merged.set(key, m);
  }
  return result(
    [...merged.values()].map(({ hidden, ...m }) => ({
      ...m,
      value_in: hidden ? null : m.value_in,
      value_out: hidden ? null : m.value_out,
    })),
    q.limit,
    now,
  );
}

// -- consumption ---------------------------------------------------------------------------------
export async function consumptionReport(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const { from, to } = window(q, now, 90);
  const records = await rows<ConsumptionRecordRow>(
    db,
    sql`SELECT * FROM inventory.consumption_record r
        WHERE r.updated_at >= ${from} AND r.created_at < ${to} AND ${siteFilter(q, 'r')}
        ORDER BY r.id DESC LIMIT 200`,
  );
  const out: ConsumptionReportRow[] = [];
  for (const r of records) {
    for (const line of await consumptionLines(db, r, visible(r.site_id))) {
      if (q.item_id && line.item.id !== q.item_id) continue;
      if (q.item_type && !csv(q.item_type).includes(line.item.item_type)) continue;
      out.push({
        record_id: r.id,
        record_number: r.record_number,
        reference_type: r.reference_type,
        reference_number: r.reference_number,
        site_id: r.site_id,
        status: r.status,
        line,
      });
    }
  }
  return result(out, q.limit, now);
}

// -- expiry --------------------------------------------------------------------------------------
export async function expiryReport(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const policy = await loadPolicy(db);
  const until = new Date(now.getTime() + (q.days ?? policy.expiry_warning_days) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const list = await rows<{
    lot_id: string;
    site_id: string;
    on_hand: string;
    average_unit_cost: string | null;
  }>(
    db,
    sql`SELECT b.lot_id, b.site_id, SUM(b.on_hand)::text AS on_hand, MAX(v.average_unit_cost)::text AS average_unit_cost
        FROM inventory.inventory_balance b JOIN inventory.inventory_lot l ON l.id = b.lot_id
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        WHERE b.on_hand > 0 AND l.expires_on IS NOT NULL AND l.expires_on <= ${until}::date
          AND ${siteFilter(q, 'b')} AND ${itemFilter(q, 'b')}
          ${q.warehouse_id ? sql`AND b.warehouse_id = ${q.warehouse_id}` : sql``}
        GROUP BY b.lot_id, b.site_id, l.expires_on ORDER BY l.expires_on, b.lot_id LIMIT ${q.limit + 1}`,
  );
  const lotRows = await rows<Parameters<typeof lotViews>[1][number]>(
    db,
    sql`SELECT * FROM inventory.inventory_lot WHERE id = ANY(${uuidArray([...new Set(list.map((r) => r.lot_id)), '00000000-0000-0000-0000-000000000000'])})`,
  );
  const views = new Map((await lotViews(db, lotRows, now)).map((l) => [l.id, l]));
  return result(
    list.map((r): ExpiryReportRow => ({
      lot: views.get(r.lot_id)!,
      site_id: r.site_id,
      on_hand: fmt(r.on_hand),
      value:
        visible(r.site_id) && r.average_unit_cost !== null
          ? fmt(D(r.on_hand).times(D(r.average_unit_cost)).toDecimalPlaces(2))
          : null,
    })),
    q.limit,
    now,
  );
}

// -- aging ---------------------------------------------------------------------------------------
const bucketOf = (days: number) =>
  days <= 30
    ? '0-30'
    : days <= 60
      ? '31-60'
      : days <= 90
        ? '61-90'
        : days <= 180
          ? '91-180'
          : days <= 365
            ? '181-365'
            : '>365';

export async function agingReport(db: Queryable, q: Q, now: Date) {
  const list = await rows<{ site_id: string; item_id: string; on_hand: string; received: unknown }>(
    db,
    sql`SELECT b.site_id, b.item_id, b.on_hand::text,
          COALESCE(l.received_on::timestamptz, b.last_receipt_at, b.last_movement_at) AS received
        FROM inventory.inventory_balance b LEFT JOIN inventory.inventory_lot l ON l.id = b.lot_id
        WHERE b.on_hand > 0 AND ${siteFilter(q, 'b')} AND ${itemFilter(q, 'b')}
          ${q.warehouse_id ? sql`AND b.warehouse_id = ${q.warehouse_id}` : sql``}`,
  );
  const grouped = new Map<string, AgingRow>();
  for (const r of list) {
    const days = Math.max(
      0,
      Math.floor((now.getTime() - new Date(iso(r.received)).getTime()) / 86_400_000),
    );
    const key = `${r.site_id}|${r.item_id}`;
    const row =
      grouped.get(key) ??
      ({
        item: { id: r.item_id } as AgingRow['item'],
        site_id: r.site_id,
        buckets: Object.fromEntries(AGING_BUCKETS.map((b) => [b, '0'])),
        on_hand: '0',
        oldest_days: null,
      } as AgingRow);
    const b = bucketOf(days);
    row.buckets[b] = fmt(D(row.buckets[b]!).plus(D(r.on_hand)));
    row.on_hand = fmt(D(row.on_hand).plus(D(r.on_hand)));
    row.oldest_days = Math.max(row.oldest_days ?? 0, days);
    grouped.set(key, row);
  }
  const all = [...grouped.values()];
  const item = await itemRefs(
    db,
    all.map((r) => r.item.id),
  );
  const out = all
    .map((r) => ({ ...r, item: item(r.item.id) }))
    .sort((a, b) => (b.oldest_days ?? 0) - (a.oldest_days ?? 0));
  return result(out, q.limit, now);
}

// -- turnover ------------------------------------------------------------------------------------
const CONSUMING = sql`('production_issue', 'material_issue', 'sales_dispatch')`;

export async function turnoverReport(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const { from, to } = window(q, now, 90);
  const days = Math.max(1, (to.getTime() - from.getTime()) / 86_400_000);
  const list = await rows<{
    site_id: string;
    item_id: string;
    opening_value: string;
    closing_value: string;
    closing_quantity: string;
    consumed_value: string;
    consumed_quantity: string;
  }>(
    db,
    sql`SELECT e.site_id, e.item_id,
          COALESCE(SUM(e.value) FILTER (WHERE e.posted_at < ${from}), 0)::text AS opening_value,
          COALESCE(SUM(e.value) FILTER (WHERE e.posted_at < ${to}), 0)::text AS closing_value,
          COALESCE(SUM(e.quantity) FILTER (WHERE e.posted_at < ${to}), 0)::text AS closing_quantity,
          COALESCE(-SUM(e.value) FILTER (WHERE e.posted_at >= ${from} AND e.posted_at < ${to}
            AND e.movement_type IN ${CONSUMING}), 0)::text AS consumed_value,
          COALESCE(-SUM(e.quantity) FILTER (WHERE e.posted_at >= ${from} AND e.posted_at < ${to}
            AND e.movement_type IN ${CONSUMING}), 0)::text AS consumed_quantity
        FROM inventory.inventory_ledger_entry e
        WHERE ${siteFilter(q, 'e')} AND ${itemFilter(q, 'e')}
        GROUP BY e.site_id, e.item_id LIMIT ${q.limit + 1}`,
  );
  const shown = list.filter((r) => visible(r.site_id));
  const item = await itemRefs(
    db,
    shown.map((r) => r.item_id),
  );
  const out = shown.map((r): TurnoverRow => {
    const avg = D(r.opening_value).plus(D(r.closing_value)).dividedBy(2);
    const perDay = D(r.consumed_quantity).dividedBy(days);
    return {
      item: item(r.item_id),
      site_id: r.site_id,
      opening_value: fmt(D(r.opening_value).toDecimalPlaces(2)),
      closing_value: fmt(D(r.closing_value).toDecimalPlaces(2)),
      average_value: fmt(avg.toDecimalPlaces(2)),
      consumed_value: fmt(D(r.consumed_value).toDecimalPlaces(2)),
      consumed_quantity: fmt(r.consumed_quantity),
      turnover: avg.greaterThan(0)
        ? fmt(D(r.consumed_value).dividedBy(avg).toDecimalPlaces(2))
        : null,
      days_of_supply: perDay.greaterThan(0)
        ? fmt(D(r.closing_quantity).dividedBy(perDay).toDecimalPlaces(1))
        : null,
    };
  });
  out.sort((a, b) => D(b.consumed_value).comparedTo(D(a.consumed_value)));
  return result(out, q.limit, now);
}

// -- reorder -------------------------------------------------------------------------------------
export async function reorderReport(db: Queryable, q: Q, now: Date) {
  const list = await rows<{
    site_id: string;
    item_id: string;
    reorder_point: string;
    reorder_quantity: string | null;
    safety_stock: string | null;
    max_quantity: string | null;
    lead_time_days: number | null;
    below_reorder_since: unknown;
    on_hand: string;
    reserved: string;
    available: string;
  }>(
    db,
    sql`SELECT p.site_id, p.item_id, p.reorder_point::text, p.reorder_quantity::text, p.safety_stock::text,
          p.max_quantity::text, p.lead_time_days, p.below_reorder_since,
          COALESCE(SUM(b.on_hand), 0)::text AS on_hand, COALESCE(SUM(b.reserved), 0)::text AS reserved,
          COALESCE(SUM(CASE WHEN b.stock_status = 'available' THEN b.on_hand - b.reserved ELSE 0 END), 0)::text AS available
        FROM inventory.item_stock_policy p
        LEFT JOIN inventory.inventory_balance b ON b.site_id = p.site_id AND b.item_id = p.item_id
        WHERE p.reorder_point IS NOT NULL AND ${siteFilter(q, 'p')} AND ${itemFilter(q, 'p')}
        GROUP BY p.id
        HAVING COALESCE(SUM(CASE WHEN b.stock_status = 'available' THEN b.on_hand - b.reserved ELSE 0 END), 0) <= p.reorder_point
        ORDER BY p.below_reorder_since NULLS LAST LIMIT ${q.limit + 1}`,
  );
  const suppliers = list.length
    ? await rows<{
        item_id: string;
        supplier_code: string;
        supplier_name: string;
        lead_time_days: number | null;
      }>(
        db,
        sql`SELECT item_id, supplier_code, supplier_name, lead_time_days FROM inventory.item_supplier
            WHERE is_preferred AND status = 'active' AND item_id = ANY(${uuidArray(list.map((r) => r.item_id))})`,
      )
    : [];
  const item = await itemRefs(
    db,
    list.map((r) => r.item_id),
  );
  return result(
    list.map((r): ReorderRow => {
      const available = D(r.available);
      const suggested = r.reorder_quantity
        ? D(r.reorder_quantity)
        : r.max_quantity
          ? D(r.max_quantity).minus(available)
          : D(r.reorder_point)
              .plus(D(r.safety_stock ?? 0))
              .minus(available);
      const s = suppliers.find((x) => x.item_id === r.item_id);
      return {
        item: item(r.item_id),
        site_id: r.site_id,
        available: fmt(available),
        on_hand: fmt(r.on_hand),
        reserved: fmt(r.reserved),
        reorder_point: fmt(r.reorder_point),
        safety_stock: fmtOrNull(r.safety_stock),
        max_quantity: fmtOrNull(r.max_quantity),
        suggested_quantity: fmt(suggested.greaterThan(0) ? suggested : 0),
        below_since: isoOrNull(r.below_reorder_since),
        lead_time_days: r.lead_time_days ?? s?.lead_time_days ?? null,
        preferred_supplier: s
          ? {
              supplier_code: s.supplier_code,
              supplier_name: s.supplier_name,
              lead_time_days: s.lead_time_days,
            }
          : null,
      };
    }),
    q.limit,
    now,
  );
}

// -- variance ------------------------------------------------------------------------------------
export async function varianceReport(db: Queryable, q: Q, visible: ValueVisible, now: Date) {
  const { from, to } = window(q, now, 90);
  const adjustments = await rows<{
    id: string;
    adjustment_number: string;
    site_id: string;
    item_id: string;
    reason_code: string;
    posted_delta: string;
    value: string | null;
    posted_at: unknown;
  }>(
    db,
    sql`SELECT a.id, a.adjustment_number, a.site_id, l.item_id, a.reason_code, l.posted_delta::text, l.value::text, a.posted_at
        FROM inventory.stock_adjustment a JOIN inventory.stock_adjustment_line l ON l.adjustment_id = a.id
        WHERE a.status = 'posted' AND l.posted_delta <> 0 AND a.posted_at >= ${from} AND a.posted_at < ${to}
          AND ${siteFilter(q, 'a')} AND ${itemFilter(q, 'l')}
        ORDER BY a.posted_at DESC LIMIT ${q.limit + 1}`,
  );
  const item = await itemRefs(
    db,
    adjustments.map((a) => a.item_id),
  );
  const out: VarianceRow[] = adjustments.map((a) => ({
    source: 'adjustment',
    document_id: a.id,
    document_number: a.adjustment_number,
    site_id: a.site_id,
    item: item(a.item_id),
    reason: a.reason_code,
    quantity: fmt(a.posted_delta),
    value: visible(a.site_id) ? fmtOrNull(a.value) : null,
    occurred_at: iso(a.posted_at),
  }));
  const consumption = await consumptionReport(
    db,
    { ...q, from: from.toISOString(), to: to.toISOString() },
    visible,
    now,
  );
  for (const c of consumption.rows) {
    if (D(c.line.variance_quantity).isZero()) continue;
    out.push({
      source: 'consumption',
      document_id: c.record_id,
      document_number: c.record_number,
      site_id: c.site_id,
      item: c.line.item,
      reason: c.line.variance_pct === null ? 'unplanned' : `${c.line.variance_pct}%`,
      quantity: c.line.variance_quantity,
      value: null,
      occurred_at: now.toISOString(),
    });
  }
  return result(out, q.limit, now);
}

// -- dashboard -----------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  siteId: string | undefined,
  visible: ValueVisible,
  now: Date,
): Promise<InventoryDashboard> {
  const site = (alias: string) => (siteId ? sql`${sql.raw(alias)}.site_id = ${siteId}` : sql`TRUE`);
  const showValue = visible(siteId ?? null);
  const policy = await loadPolicy(db);
  const today = now.toISOString().slice(0, 10);
  const warnUntil = new Date(now.getTime() + policy.expiry_warning_days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const [totals] = await rows<{ items: number; items_in_stock: number; stock_value: string }>(
    db,
    sql`SELECT (SELECT COUNT(*)::int FROM inventory.item_ref WHERE status = 'active') AS items,
          (SELECT COUNT(DISTINCT b.item_id)::int FROM inventory.inventory_balance b WHERE b.on_hand > 0 AND ${site('b')}) AS items_in_stock,
          (SELECT COALESCE(SUM(v.value), 0) FROM inventory.item_valuation v WHERE ${site('v')})::text AS stock_value`,
  );
  const byType = await rows<{
    item_type: string;
    items: number;
    on_hand_lines: number;
    value: string;
  }>(
    db,
    sql`SELECT i.item_type, COUNT(DISTINCT b.item_id)::int AS items, COUNT(*)::int AS on_hand_lines,
          COALESCE(SUM(b.on_hand * COALESCE(v.average_unit_cost, 0)), 0)::text AS value
        FROM inventory.inventory_balance b JOIN inventory.item_ref i ON i.id = b.item_id
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        WHERE b.on_hand > 0 AND ${site('b')} GROUP BY i.item_type ORDER BY i.item_type`,
  );
  const [levels] = await rows<{ low: number; out: number }>(
    db,
    sql`SELECT COUNT(*) FILTER (WHERE x.available > 0 AND x.available <= x.reorder_point)::int AS low,
               COUNT(*) FILTER (WHERE x.available <= 0)::int AS out
        FROM (SELECT p.item_id, p.site_id, p.reorder_point,
                COALESCE((SELECT SUM(b.on_hand - b.reserved) FROM inventory.inventory_balance b
                          WHERE b.site_id = p.site_id AND b.item_id = p.item_id AND b.stock_status = 'available'), 0) AS available
              FROM inventory.item_stock_policy p WHERE p.reorder_point IS NOT NULL AND ${site('p')}) x`,
  );
  const [stock] = await rows<{
    reserved_lines: number;
    reserved_value: string;
    restricted_lines: number;
    restricted_value: string;
  }>(
    db,
    sql`SELECT COUNT(*) FILTER (WHERE b.reserved > 0)::int AS reserved_lines,
          COALESCE(SUM(b.reserved * COALESCE(v.average_unit_cost, 0)), 0)::text AS reserved_value,
          COUNT(*) FILTER (WHERE b.stock_status <> 'available' AND b.on_hand > 0)::int AS restricted_lines,
          COALESCE(SUM(CASE WHEN b.stock_status <> 'available' THEN b.on_hand * COALESCE(v.average_unit_cost, 0) ELSE 0 END), 0)::text AS restricted_value
        FROM inventory.inventory_balance b
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        WHERE ${site('b')}`,
  );
  const [lots] = await rows<{ expiring: number; expired: number }>(
    db,
    sql`SELECT COUNT(DISTINCT l.id) FILTER (WHERE l.expires_on >= ${today}::date AND l.expires_on <= ${warnUntil}::date)::int AS expiring,
               COUNT(DISTINCT l.id) FILTER (WHERE l.expires_on < ${today}::date)::int AS expired
        FROM inventory.inventory_lot l JOIN inventory.inventory_balance b ON b.lot_id = l.id
        WHERE b.on_hand > 0 AND ${site('b')}`,
  );
  const [work] = await rows<{ reservations: number; adjustments: number; drafts: number }>(
    db,
    sql`SELECT (SELECT COUNT(*)::int FROM inventory.material_reservation r
                WHERE r.status IN ('pending_approval', 'reserved', 'partially_issued') AND ${site('r')}) AS reservations,
               (SELECT COUNT(*)::int FROM inventory.stock_adjustment a
                WHERE a.status IN ('pending_approval', 'approved') AND ${site('a')}) AS adjustments,
               (SELECT COUNT(*)::int FROM inventory.stock_movement m WHERE m.status = 'draft' AND ${site('m')}) AS drafts`,
  );
  const since = new Date(now.getTime() - 13 * 86_400_000).toISOString().slice(0, 10);
  const byDay = await rows<{ day: string; inbound: number; outbound: number; internal: number }>(
    db,
    sql`SELECT to_char(m.posted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
          COUNT(*) FILTER (WHERE m.movement_type IN ('purchase_receipt', 'production_receipt', 'customer_return', 'material_return'))::int AS inbound,
          COUNT(*) FILTER (WHERE m.movement_type IN ('production_issue', 'material_issue', 'sales_dispatch', 'supplier_return', 'scrap', 'write_off'))::int AS outbound,
          COUNT(*) FILTER (WHERE m.movement_type IN ('bin_transfer', 'warehouse_transfer', 'status_change', 'adjustment'))::int AS internal
        FROM inventory.stock_movement m
        WHERE m.status = 'posted' AND m.posted_at >= ${since}::date AND ${site('m')}
        GROUP BY 1 ORDER BY 1`,
  );
  const days = Array.from({ length: 14 }, (_, i) =>
    new Date(Date.parse(`${since}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10),
  );
  const byWarehouse = await rows<{
    warehouse_id: string;
    code: string;
    name: string;
    value: string;
  }>(
    db,
    sql`SELECT w.id AS warehouse_id, w.code, w.name,
          COALESCE(SUM(b.on_hand * COALESCE(v.average_unit_cost, 0)), 0)::text AS value
        FROM inventory.warehouse w
        LEFT JOIN inventory.inventory_balance b ON b.warehouse_id = w.id AND b.on_hand > 0
        LEFT JOIN inventory.item_valuation v ON v.site_id = b.site_id AND v.item_id = b.item_id
        WHERE w.status = 'active' AND ${site('w')}
        GROUP BY w.id ORDER BY 4 DESC LIMIT 10`,
  );
  const recent = await rows<MovementRow>(
    db,
    sql`SELECT m.* FROM inventory.stock_movement m WHERE m.status = 'posted' AND ${site('m')} ORDER BY m.posted_at DESC LIMIT 10`,
  );
  const money = (v: string | undefined) => (showValue ? fmt(D(v ?? 0).toDecimalPlaces(2)) : null);
  return {
    items: totals!.items,
    items_in_stock: totals!.items_in_stock,
    stock_value: money(totals!.stock_value),
    currency_code: policy.currency_code,
    by_item_type: byType.map((t) => ({
      item_type: t.item_type,
      items: t.items,
      on_hand_lines: t.on_hand_lines,
      value: money(t.value),
    })),
    low_stock: levels!.low,
    out_of_stock: levels!.out,
    reserved_lines: stock!.reserved_lines,
    reserved_value: money(stock!.reserved_value),
    restricted_lines: stock!.restricted_lines,
    restricted_value: money(stock!.restricted_value),
    expiring_lots: lots!.expiring,
    expired_lots: lots!.expired,
    open_reservations: work!.reservations,
    pending_adjustments: work!.adjustments,
    draft_movements: work!.drafts,
    movements_by_day: days.map((day) => {
      const d = byDay.find((x) => x.day === day);
      return {
        day,
        inbound: d?.inbound ?? 0,
        outbound: d?.outbound ?? 0,
        internal: d?.internal ?? 0,
      };
    }),
    value_by_warehouse: byWarehouse.map((w) => ({
      warehouse_id: w.warehouse_id,
      code: w.code,
      name: w.name,
      value: money(w.value),
    })),
    recent_movements: await movementViews(db, recent),
  };
}

// -- integrity -----------------------------------------------------------------------------------
/** Balances must equal the sum of their ledger entries; reserved must equal open allocations. */
export async function integrity(db: Queryable): Promise<IntegrityReport> {
  const [count] = await rows<{ n: number }>(
    db,
    sql`SELECT COUNT(*)::int AS n FROM inventory.inventory_balance`,
  );
  const ledger = await rows<{ balance_id: string; on_hand: string; ledger: string }>(
    db,
    sql`SELECT b.id AS balance_id, b.on_hand::text, COALESCE(SUM(e.quantity), 0)::text AS ledger
        FROM inventory.inventory_balance b LEFT JOIN inventory.inventory_ledger_entry e ON e.balance_id = b.id
        GROUP BY b.id HAVING b.on_hand <> COALESCE(SUM(e.quantity), 0) LIMIT 100`,
  );
  const reservations = await rows<{ balance_id: string; reserved: string; allocations: string }>(
    db,
    sql`SELECT b.id AS balance_id, b.reserved::text, COALESCE(SUM(a.open_quantity), 0)::text AS allocations
        FROM inventory.inventory_balance b
        LEFT JOIN inventory.material_reservation_allocation a ON a.balance_id = b.id AND a.status = 'open'
        GROUP BY b.id HAVING b.reserved <> COALESCE(SUM(a.open_quantity), 0) LIMIT 100`,
  );
  return {
    checked_balances: count!.n,
    ledger_drift: ledger.map((r) => ({
      balance_id: r.balance_id,
      on_hand: fmt(r.on_hand),
      ledger: fmt(r.ledger),
    })),
    reservation_drift: reservations.map((r) => ({
      balance_id: r.balance_id,
      reserved: fmt(r.reserved),
      allocations: fmt(r.allocations),
    })),
  };
}
