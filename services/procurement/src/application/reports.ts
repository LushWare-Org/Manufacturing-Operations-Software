/**
 * Procurement reports, dashboard, document timeline and price history (plan §10, §11). Plant-owned
 * tables are filtered by row-level security to the plants the caller may read (the controllers open
 * the transaction with the permission's plant scope); organization tables (approvals, suppliers)
 * are filtered here. Money is reported in the base currency (frozen rates of each document).
 */
import { sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  PriceHistoryEntry,
  PriceHistoryQuery,
  ProcurementDashboard,
  ProcurementReport,
  ProcurementReportKind,
  ProcurementReportQuery,
  ProcurementTimeline,
  ProcurementTimelineEntry,
  TimelineDocument,
  TimelineQuery,
} from '@mom/contracts';
import type { Principal, Queryable, TransitionView } from '@mom/service-kit';
import { D } from '../domain/money';
import { iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import { addDays, loadPolicy, notFound, num, pct, PERMISSIONS as P, siteDay } from './common';
import { baselineSql, defaultWindow, performanceOf } from './performance';

type Q = z.output<typeof ProcurementReportQuery>;
type Cell = string | number | null;

const today = async (db: Queryable, siteId: string | undefined, now: Date) =>
  siteId ? siteDay(db, siteId, now) : now.toISOString().slice(0, 10);

const money2 = (v: unknown) => D((v as string | null) ?? 0).toFixed(2);
const cols = (...pairs: [string, string][]) => pairs.map(([key, label]) => ({ key, label }));
const toEnd = (to: string) => sql`(${to}::date + 1)`;

async function report(
  db: Queryable,
  kind: ProcurementReportKind,
  q: Q,
  now: Date,
  build: (w: { from: string; to: string }) => Promise<Built>,
): Promise<ProcurementReport> {
  const w = defaultWindow(await today(db, q.site_id, now), q.from, q.to);
  const policy = await loadPolicy(db);
  const b = await build(w);
  const clean = (r: Record<string, Cell | undefined>) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ?? null])) as Record<string, Cell>;
  return {
    report: kind,
    from: w.from,
    to: w.to,
    base_currency: policy.base_currency,
    summary: clean(b.summary),
    columns: b.columns,
    rows: b.rows.map(clean),
  };
}
interface Built {
  summary: Record<string, Cell | undefined>;
  columns: { key: string; label: string }[];
  rows: Record<string, Cell | undefined>[];
}

/** PO filters shared by several reports (alias p = purchase_order). */
const poFilters = (q: Q): (SQL | null)[] => [
  q.site_id ? sql`p.site_id = ${q.site_id}` : null,
  q.supplier_id ? sql`p.supplier_id = ${q.supplier_id}` : null,
  q.department_id ? sql`p.department_id = ${q.department_id}` : null,
  q.category_id
    ? sql`EXISTS (SELECT 1 FROM procurement.purchase_order_line x WHERE x.purchase_order_id = p.id AND x.category_id = ${q.category_id})`
    : null,
  q.item_id
    ? sql`EXISTS (SELECT 1 FROM procurement.purchase_order_line x WHERE x.purchase_order_id = p.id AND x.item_id = ${q.item_id})`
    : null,
];

// -- reports -------------------------------------------------------------------------------------
export const purchaseHistory = (db: Queryable, q: Q, now: Date) =>
  report(db, 'purchase-history', q, now, async (w) => {
    const list = await rows<Record<string, string | null>>(
      db,
      sql`SELECT p.po_number, p.order_date::text AS order_date, p.supplier_code, p.supplier_name, p.status,
            p.procurement_type, p.is_emergency::text AS is_emergency, p.currency_code, p.total::text AS total,
            p.total_base::text AS total_base, d.name AS department
          FROM procurement.purchase_order p LEFT JOIN procurement.department_ref d ON d.id = p.department_id
          WHERE ${where([
            sql`p.order_date >= ${w.from}::date AND p.order_date <= ${w.to}::date`,
            sql`p.status NOT IN ('draft', 'cancelled')`,
            ...poFilters(q),
          ])}
          ORDER BY p.order_date DESC, p.po_number DESC LIMIT 2000`,
    );
    const spend = list.reduce((a, r) => a.plus(D(r.total_base)), D(0));
    return {
      summary: {
        orders: list.length,
        spend_base: spend.toFixed(2),
        emergency_orders: list.filter((r) => r.is_emergency === 'true').length,
        suppliers: new Set(list.map((r) => r.supplier_code)).size,
      },
      columns: cols(
        ['po_number', 'PO'],
        ['order_date', 'Order date'],
        ['supplier', 'Supplier'],
        ['department', 'Department'],
        ['procurement_type', 'Type'],
        ['status', 'Status'],
        ['currency_code', 'Currency'],
        ['total', 'Total'],
        ['total_base', 'Total (base)'],
      ),
      rows: list.map((r) => ({
        po_number: r.po_number,
        order_date: r.order_date,
        supplier: `${r.supplier_code} ${r.supplier_name}`,
        department: r.department,
        procurement_type: r.procurement_type,
        status: r.status,
        currency_code: r.currency_code,
        total: money2(r.total),
        total_base: money2(r.total_base),
      })),
    };
  });

export const supplierPerformanceReport = (db: Queryable, q: Q, now: Date) =>
  report(db, 'supplier-performance', q, now, async (w) => {
    const ids = await rows<{ id: string; code: string; legal_name: string; status: string }>(
      db,
      sql`SELECT s.id, s.code, s.legal_name, s.status FROM procurement.supplier s
          WHERE ${where([
            q.supplier_id ? sql`s.id = ${q.supplier_id}` : null,
            sql`(EXISTS (SELECT 1 FROM procurement.purchase_order p WHERE p.supplier_id = s.id
                   AND p.issued_at >= ${w.from}::date AND p.issued_at < ${toEnd(w.to)}
                   ${q.site_id ? sql`AND p.site_id = ${q.site_id}` : sql``})
                 OR EXISTS (SELECT 1 FROM procurement.goods_receipt g WHERE g.supplier_id = s.id
                   AND g.received_at >= ${w.from}::date AND g.received_at < ${toEnd(w.to)}
                   ${q.site_id ? sql`AND g.site_id = ${q.site_id}` : sql``}))`,
          ])}
          ORDER BY s.code LIMIT 500`,
    );
    const perf = await performanceOf(
      db,
      ids.map((s) => s.id),
      w,
    );
    const out = ids.map((s) => {
      const p = perf.get(s.id)!;
      return {
        supplier: `${s.code} ${s.legal_name}`,
        status: s.status,
        orders_issued: p.orders_issued,
        spend_base: p.spend_base,
        lines_received: p.lines_received,
        on_time_rate: p.on_time_rate,
        average_lead_time_days: p.average_lead_time_days,
        discrepancy_rate: p.discrepancy_rate,
        quality_acceptance_rate: p.quality_acceptance_rate,
        ncrs: p.ncrs,
        response_rate: p.response_rate,
        awards: p.awards,
      };
    });
    const lines = [...perf.values()].reduce((a, p) => a + p.lines_received, 0);
    const onTime = [...perf.values()].reduce((a, p) => a + p.lines_on_time, 0);
    const dated = lines - [...perf.values()].reduce((a, p) => a + p.lines_without_date, 0);
    return {
      summary: { suppliers: out.length, lines_received: lines, on_time_rate: pct(onTime, dated) },
      columns: cols(
        ['supplier', 'Supplier'],
        ['status', 'Status'],
        ['orders_issued', 'POs'],
        ['spend_base', 'Spend (base)'],
        ['lines_received', 'Lines received'],
        ['on_time_rate', 'On time %'],
        ['average_lead_time_days', 'Avg lead (days)'],
        ['discrepancy_rate', 'Discrepancy %'],
        ['quality_acceptance_rate', 'Quality %'],
        ['ncrs', 'NCRs'],
        ['response_rate', 'RFQ response %'],
        ['awards', 'Awards'],
      ),
      rows: out,
    };
  });

export const deliveryPerformance = (db: Queryable, q: Q, now: Date) =>
  report(db, 'delivery-performance', q, now, async (w) => {
    const policy = await loadPolicy(db);
    const list = await rows<Record<string, string | null>>(
      db,
      sql`SELECT g.receipt_number, p.po_number, l.line_no::text AS line_no, p.supplier_code, p.supplier_name,
            i.code AS item_code, COALESCE(i.name, l.description) AS item_name, gl.received_quantity::text AS quantity,
            l.uom, ${baselineSql(policy.on_time_baseline)}::text AS baseline, g.received_at::date::text AS received_on,
            (g.received_at::date - ${baselineSql(policy.on_time_baseline)})::text AS days_late
          FROM procurement.goods_receipt_line gl
          JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
          JOIN procurement.purchase_order_line l ON l.id = gl.po_line_id
          JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
          LEFT JOIN procurement.item_ref i ON i.id = l.item_id
          WHERE ${where([
            sql`g.status = 'posted'`,
            sql`g.received_at >= ${w.from}::date AND g.received_at < ${toEnd(w.to)}`,
            ...poFilters(q),
            q.item_id ? sql`l.item_id = ${q.item_id}` : null,
          ])}
          ORDER BY g.received_at DESC LIMIT 2000`,
    );
    const tol = policy.on_time_tolerance_days;
    const rowsOut = list.map((r) => {
      const late = r.days_late === null ? null : Number(r.days_late);
      return {
        receipt_number: r.receipt_number,
        po_number: r.po_number,
        line_no: Number(r.line_no),
        supplier: `${r.supplier_code} ${r.supplier_name}`,
        item: r.item_code ? `${r.item_code} ${r.item_name}` : r.item_name,
        quantity: D(r.quantity).toFixed(),
        uom: r.uom,
        baseline: r.baseline,
        received_on: r.received_on,
        days_late: late,
        on_time: late === null ? null : late <= tol ? 'yes' : 'no',
      };
    });
    const dated = rowsOut.filter((r) => r.days_late !== null);
    const onTime = dated.filter((r) => r.on_time === 'yes').length;
    const lateDays = dated.filter((r) => (r.days_late ?? 0) > tol).map((r) => r.days_late ?? 0);
    return {
      summary: {
        lines: rowsOut.length,
        lines_on_time: onTime,
        on_time_rate: pct(onTime, dated.length),
        lines_without_date: rowsOut.length - dated.length,
        average_days_late: lateDays.length
          ? (lateDays.reduce((a, b) => a + b, 0) / lateDays.length).toFixed(1)
          : null,
        baseline: policy.on_time_baseline,
        tolerance_days: tol,
      },
      columns: cols(
        ['receipt_number', 'Receipt'],
        ['po_number', 'PO'],
        ['line_no', 'Line'],
        ['supplier', 'Supplier'],
        ['item', 'Item'],
        ['quantity', 'Quantity'],
        ['uom', 'UoM'],
        ['baseline', 'Promised'],
        ['received_on', 'Received'],
        ['days_late', 'Days late'],
        ['on_time', 'On time'],
      ),
      rows: rowsOut,
    };
  });

export const priceAnalysis = (db: Queryable, q: Q, now: Date) =>
  report(db, 'purchase-price-analysis', q, now, async (w) => {
    const list = await rows<Record<string, string | null>>(
      db,
      sql`WITH h AS (
            SELECT h.*, row_number() OVER (PARTITION BY h.item_id, h.supplier_id ORDER BY h.price_date DESC, h.created_at DESC) AS rn,
              row_number() OVER (PARTITION BY h.item_id, h.supplier_id ORDER BY h.price_date, h.created_at) AS fn
            FROM procurement.price_history h
            WHERE ${where([
              sql`h.source = 'purchase_order'`,
              sql`h.price_date >= ${w.from}::date AND h.price_date <= ${w.to}::date`,
              q.site_id ? sql`h.site_id = ${q.site_id}` : null,
              q.supplier_id ? sql`h.supplier_id = ${q.supplier_id}` : null,
              q.item_id ? sql`h.item_id = ${q.item_id}` : null,
            ])})
          SELECT i.code AS item_code, i.name AS item_name, s.code AS supplier_code, s.legal_name AS supplier_name,
            count(*)::text AS orders, sum(h.quantity)::text AS quantity, min(h.uom) AS uom,
            min(h.unit_price_base)::text AS min_price, max(h.unit_price_base)::text AS max_price,
            (sum(h.unit_price_base * h.quantity) / NULLIF(sum(h.quantity), 0))::text AS avg_price,
            max(h.unit_price_base) FILTER (WHERE h.fn = 1)::text AS first_price,
            max(h.unit_price_base) FILTER (WHERE h.rn = 1)::text AS last_price
          FROM h JOIN procurement.item_ref i ON i.id = h.item_id JOIN procurement.supplier s ON s.id = h.supplier_id
          GROUP BY i.code, i.name, s.code, s.legal_name ORDER BY i.code, s.code LIMIT 2000`,
    );
    const p6 = (v: string | null | undefined) =>
      v == null ? null : D(v).toDecimalPlaces(4).toFixed();
    return {
      summary: { items: new Set(list.map((r) => r.item_code)).size, combinations: list.length },
      columns: cols(
        ['item', 'Item'],
        ['supplier', 'Supplier'],
        ['orders', 'Orders'],
        ['quantity', 'Quantity'],
        ['uom', 'UoM'],
        ['min_price', 'Min (base)'],
        ['avg_price', 'Weighted avg (base)'],
        ['max_price', 'Max (base)'],
        ['last_price', 'Last (base)'],
        ['change_percent', 'Change %'],
      ),
      rows: list.map((r) => ({
        item: `${r.item_code} ${r.item_name}`,
        supplier: `${r.supplier_code} ${r.supplier_name}`,
        orders: num(r.orders),
        quantity: D(r.quantity).toFixed(),
        uom: r.uom,
        min_price: p6(r.min_price),
        avg_price: p6(r.avg_price),
        max_price: p6(r.max_price),
        last_price: p6(r.last_price),
        change_percent:
          r.first_price && D(r.first_price).greaterThan(0)
            ? D(r.last_price)
                .minus(D(r.first_price))
                .dividedBy(D(r.first_price))
                .times(100)
                .toFixed(1)
            : null,
      })),
    };
  });

export const expenditure = (db: Queryable, q: Q, now: Date) =>
  report(db, 'procurement-expenditure', q, now, async (w) => {
    // Committed spend of issued orders by category and supplier (line net amounts at the frozen rate).
    const list = await rows<Record<string, string | null>>(
      db,
      sql`SELECT COALESCE(c.code, '—') AS category_code, COALESCE(c.name, 'Uncategorised') AS category_name,
            p.supplier_code, p.supplier_name, count(DISTINCT p.id)::text AS orders, count(*)::text AS lines,
            sum((l.amount) * p.exchange_rate)::text AS amount_base,
            sum((l.amount) * p.exchange_rate) FILTER (WHERE p.is_emergency)::text AS emergency_base
          FROM procurement.purchase_order_line l
          JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
          LEFT JOIN procurement.purchase_category c ON c.id = l.category_id
          WHERE ${where([
            sql`p.issued_at IS NOT NULL AND p.status <> 'cancelled' AND l.status <> 'cancelled'`,
            sql`p.order_date >= ${w.from}::date AND p.order_date <= ${w.to}::date`,
            ...poFilters(q),
            q.category_id ? sql`l.category_id = ${q.category_id}` : null,
            q.item_id ? sql`l.item_id = ${q.item_id}` : null,
          ])}
          GROUP BY 1, 2, 3, 4 ORDER BY sum((l.amount) * p.exchange_rate) DESC LIMIT 2000`,
    );
    const total = list.reduce((a, r) => a.plus(D(r.amount_base)), D(0));
    const emergency = list.reduce((a, r) => a.plus(D(r.emergency_base)), D(0));
    return {
      summary: {
        spend_base: total.toFixed(2),
        emergency_base: emergency.toFixed(2),
        emergency_ratio: total.greaterThan(0)
          ? emergency.dividedBy(total).times(100).toFixed(1)
          : null,
        categories: new Set(list.map((r) => r.category_code)).size,
        suppliers: new Set(list.map((r) => r.supplier_code)).size,
      },
      columns: cols(
        ['category', 'Category'],
        ['supplier', 'Supplier'],
        ['orders', 'POs'],
        ['lines', 'Lines'],
        ['amount_base', 'Spend (base, excl. tax)'],
        ['share_percent', 'Share %'],
      ),
      rows: list.map((r) => ({
        category: `${r.category_code} ${r.category_name}`,
        supplier: `${r.supplier_code} ${r.supplier_name}`,
        orders: num(r.orders),
        lines: num(r.lines),
        amount_base: money2(r.amount_base),
        share_percent: total.greaterThan(0)
          ? D(r.amount_base).dividedBy(total).times(100).toFixed(1)
          : null,
      })),
    };
  });

export const requisitionCycleTime = (db: Queryable, q: Q, now: Date) =>
  report(db, 'requisition-cycle-time', q, now, async (w) => {
    const list = await rows<Record<string, string | null>>(
      db,
      sql`SELECT r.requisition_number, r.requisition_type, r.priority, r.status, d.name AS department,
            r.created_at, r.submitted_at, r.approved_at,
            (SELECT min(p.order_date) FROM procurement.requisition_line rl
               JOIN procurement.po_line_requisition x ON x.requisition_line_id = rl.id
               JOIN procurement.purchase_order_line l ON l.id = x.po_line_id
               JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
             WHERE rl.requisition_id = r.id AND p.status <> 'cancelled')::text AS first_order_date,
            EXTRACT(EPOCH FROM (r.approved_at - r.submitted_at)) / 3600 AS approval_hours
          FROM procurement.requisition r LEFT JOIN procurement.department_ref d ON d.id = r.department_id
          WHERE ${where([
            sql`r.submitted_at >= ${w.from}::date AND r.submitted_at < ${toEnd(w.to)}`,
            q.site_id ? sql`r.site_id = ${q.site_id}` : null,
            q.department_id ? sql`r.department_id = ${q.department_id}` : null,
            q.item_id
              ? sql`EXISTS (SELECT 1 FROM procurement.requisition_line x WHERE x.requisition_id = r.id AND x.item_id = ${q.item_id})`
              : null,
            q.category_id
              ? sql`EXISTS (SELECT 1 FROM procurement.requisition_line x WHERE x.requisition_id = r.id AND x.category_id = ${q.category_id})`
              : null,
          ])}
          ORDER BY r.submitted_at DESC LIMIT 2000`,
    );
    const out = list.map((r) => {
      const submitted = r.submitted_at ? iso(r.submitted_at).slice(0, 10) : null;
      const toOrder =
        submitted && r.first_order_date
          ? Math.round((Date.parse(r.first_order_date) - Date.parse(submitted)) / 86_400_000)
          : null;
      return {
        requisition_number: r.requisition_number,
        requisition_type: r.requisition_type,
        priority: r.priority,
        department: r.department,
        status: r.status,
        submitted_on: submitted,
        approval_hours: r.approval_hours === null ? null : Number(r.approval_hours).toFixed(1),
        first_order_date: r.first_order_date,
        days_to_order: toOrder,
      };
    });
    const avg = (v: number[]) =>
      v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : null;
    return {
      summary: {
        requisitions: out.length,
        average_approval_hours: avg(
          out.filter((r) => r.approval_hours !== null).map((r) => Number(r.approval_hours)),
        ),
        average_days_to_order: avg(
          out.filter((r) => r.days_to_order !== null).map((r) => r.days_to_order!),
        ),
        not_yet_ordered: out.filter((r) => r.first_order_date === null).length,
      },
      columns: cols(
        ['requisition_number', 'Requisition'],
        ['requisition_type', 'Type'],
        ['priority', 'Priority'],
        ['department', 'Department'],
        ['status', 'Status'],
        ['submitted_on', 'Submitted'],
        ['approval_hours', 'Hours to approve'],
        ['first_order_date', 'First PO'],
        ['days_to_order', 'Days to PO'],
      ),
      rows: out,
    };
  });

export const discrepancyReport = (db: Queryable, q: Q, now: Date) =>
  report(db, 'discrepancies', q, now, async (w) => {
    const list = await rows<Record<string, string | null>>(
      db,
      sql`SELECT d.discrepancy_number, d.created_at, d.discrepancy_type, d.status, d.resolution, d.quantity::text AS quantity,
            d.description, p.po_number, p.supplier_code, p.supplier_name, g.receipt_number
          FROM procurement.discrepancy d
          JOIN procurement.purchase_order p ON p.id = d.purchase_order_id
          LEFT JOIN procurement.goods_receipt g ON g.id = d.goods_receipt_id
          WHERE ${where([
            sql`d.status <> 'cancelled'`,
            sql`d.created_at >= ${w.from}::date AND d.created_at < ${toEnd(w.to)}`,
            ...poFilters(q),
          ])}
          ORDER BY d.created_at DESC LIMIT 2000`,
    );
    const byType: Record<string, number> = {};
    for (const r of list) byType[r.discrepancy_type!] = (byType[r.discrepancy_type!] ?? 0) + 1;
    const summary: Record<string, Cell> = {
      discrepancies: list.length,
      open: list.filter((r) => r.status === 'open').length,
    };
    for (const [k, v] of Object.entries(byType)) summary[k] = v;
    return {
      summary,
      columns: cols(
        ['discrepancy_number', 'Discrepancy'],
        ['created_on', 'Raised'],
        ['discrepancy_type', 'Type'],
        ['supplier', 'Supplier'],
        ['po_number', 'PO'],
        ['receipt_number', 'Receipt'],
        ['quantity', 'Quantity'],
        ['status', 'Status'],
        ['resolution', 'Resolution'],
        ['description', 'Description'],
      ),
      rows: list.map((r) => ({
        discrepancy_number: r.discrepancy_number,
        created_on: iso(r.created_at).slice(0, 10),
        discrepancy_type: r.discrepancy_type,
        supplier: `${r.supplier_code} ${r.supplier_name}`,
        po_number: r.po_number,
        receipt_number: r.receipt_number,
        quantity: r.quantity === null ? null : D(r.quantity).toFixed(),
        status: r.status,
        resolution: r.resolution,
        description: r.description,
      })),
    };
  });

export const REPORTS: Record<
  ProcurementReportKind,
  (db: Queryable, q: Q, now: Date) => Promise<ProcurementReport>
> = {
  'purchase-history': purchaseHistory,
  'supplier-performance': supplierPerformanceReport,
  'delivery-performance': deliveryPerformance,
  'purchase-price-analysis': priceAnalysis,
  'procurement-expenditure': expenditure,
  'requisition-cycle-time': requisitionCycleTime,
  discrepancies: discrepancyReport,
};

// -- dashboard -----------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  principal: Principal,
  siteId: string | undefined,
  now: Date,
): Promise<ProcurementDashboard> {
  const policy = await loadPolicy(db);
  const day = await today(db, siteId, now);
  const monthStart = `${day.slice(0, 7)}-01`;
  const periodStart = addDays(day, -89);
  const site = (alias: string) => (siteId ? sql`AND ${sql.raw(alias)}.site_id = ${siteId}` : sql``);
  const approvalSites = principal.sitesWith(P.REPORT_READ);
  const c = await one<Record<string, string>>(
    db,
    sql`SELECT
      (SELECT count(*) FROM procurement.requisition r WHERE r.status NOT IN ('cancelled', 'closed') ${site('r')}) AS requisitions_total,
      (SELECT count(*) FROM procurement.requisition r WHERE r.status = 'pending_approval' ${site('r')}) AS requisitions_pending_approval,
      (SELECT count(*) FROM procurement.requisition r WHERE r.status IN ('approved', 'partially_ordered') ${site('r')}) AS requisitions_awaiting_order,
      (SELECT count(*) FROM procurement.demand_signal d WHERE d.status = 'open' ${site('d')}) AS demand_signals_open,
      (SELECT count(*) FROM procurement.rfq f WHERE f.status IN ('draft', 'sent', 'closed') ${site('f')}) AS rfqs_active,
      (SELECT count(*) FROM procurement.quotation qq WHERE qq.status = 'received' ${site('qq')}) AS quotations_to_evaluate,
      (SELECT count(*) FROM procurement.purchase_order p WHERE p.status = 'pending_approval' ${site('p')}) AS pos_pending_approval,
      (SELECT count(*) FROM procurement.purchase_order p WHERE p.status IN ('issued', 'acknowledged', 'partially_confirmed',
         'confirmed', 'partially_received', 'on_hold') ${site('p')}) AS pos_open,
      (SELECT count(*) FROM procurement.purchase_order p WHERE p.status IN ('issued', 'acknowledged') ${site('p')}) AS pos_awaiting_confirmation,
      (SELECT count(*) FROM procurement.supplier_delivery d WHERE d.status IN ('shipped', 'in_transit') ${site('d')}) AS deliveries_in_transit,
      (SELECT count(*) FROM procurement.supplier_delivery d WHERE d.is_delayed AND d.status NOT IN ('received', 'cancelled') ${site('d')}) AS deliveries_delayed,
      (SELECT count(*) FROM procurement.purchase_order_line l JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
         WHERE l.status IN ('open', 'partially_received') AND p.status IN ('issued', 'acknowledged', 'partially_confirmed', 'confirmed', 'partially_received')
           AND ${baselineSql('latest_confirmed')} < ${day}::date ${site('p')}) AS overdue_lines,
      (SELECT count(*) FROM procurement.goods_receipt g WHERE g.status IN ('draft', 'validated') ${site('g')}) AS receipts_to_process,
      (SELECT count(*) FROM procurement.goods_receipt g WHERE (g.status = 'posting_failed'
         OR (g.status IN ('posting', 'reversal_pending') AND g.posting_attempts > 1)) ${site('g')}) AS posting_exceptions,
      (SELECT count(*) FROM procurement.approval_request a WHERE a.status = 'pending' AND a.due_at < ${now}
         ${siteId ? sql`AND a.site_id = ${siteId}` : approvalSites === null ? sql`` : sql`AND (a.site_id IS NULL OR a.site_id = ANY(${uuidArray([...approvalSites])}))`}) AS approvals_overdue,
      (SELECT count(*) FROM procurement.discrepancy x WHERE x.status = 'open' ${site('x')}) AS discrepancies_open,
      (SELECT COALESCE(sum(p.total_base), 0) FROM procurement.purchase_order p WHERE p.issued_at IS NOT NULL
         AND p.status <> 'cancelled' AND p.order_date >= ${monthStart}::date ${site('p')})::text AS spend_month,
      (SELECT COALESCE(sum(p.total_base), 0) FROM procurement.purchase_order p WHERE p.issued_at IS NOT NULL
         AND p.status <> 'cancelled' AND p.order_date >= ${periodStart}::date ${site('p')})::text AS spend_period,
      (SELECT COALESCE(sum(p.total_base), 0) FROM procurement.purchase_order p WHERE p.issued_at IS NOT NULL AND p.is_emergency
         AND p.status <> 'cancelled' AND p.order_date >= ${periodStart}::date ${site('p')})::text AS spend_emergency`,
  );
  const x = c!;
  const trend = await rows<{ week: string; amount: string }>(
    db,
    sql`SELECT date_trunc('week', p.order_date)::date::text AS week, sum(p.total_base)::text AS amount
        FROM procurement.purchase_order p WHERE p.issued_at IS NOT NULL AND p.status <> 'cancelled'
          AND p.order_date >= ${periodStart}::date ${site('p')}
        GROUP BY 1 ORDER BY 1`,
  );
  const top = await rows<{ supplier_id: string; code: string; name: string; amount: string }>(
    db,
    sql`SELECT p.supplier_id, min(p.supplier_code) AS code, min(p.supplier_name) AS name, sum(p.total_base)::text AS amount
        FROM procurement.purchase_order p WHERE p.issued_at IS NOT NULL AND p.status <> 'cancelled'
          AND p.order_date >= ${periodStart}::date ${site('p')}
        GROUP BY p.supplier_id ORDER BY sum(p.total_base) DESC LIMIT 5`,
  );
  // Organization-wide supplier reliability over the period (posted receipts in the visible plants).
  const rel = await one<{
    lines: string;
    on_time: string;
    undated: string;
    insp: string;
    passed: string;
  }>(
    db,
    sql`SELECT count(*) AS lines,
          count(*) FILTER (WHERE b.baseline IS NOT NULL AND b.received_at::date <= b.baseline + ${policy.on_time_tolerance_days}::int) AS on_time,
          count(*) FILTER (WHERE b.baseline IS NULL) AS undated,
          (SELECT count(*) FROM procurement.supplier_quality_record r WHERE r.source = 'inspection'
             AND r.occurred_at >= ${periodStart}::date ${siteId ? sql`AND r.site_id = ${siteId}` : sql``}) AS insp,
          (SELECT count(*) FROM procurement.supplier_quality_record r WHERE r.source = 'inspection' AND r.result = 'passed'
             AND r.occurred_at >= ${periodStart}::date ${siteId ? sql`AND r.site_id = ${siteId}` : sql``}) AS passed
        FROM (SELECT g.received_at, ${baselineSql(policy.on_time_baseline)} AS baseline
              FROM procurement.goods_receipt_line gl JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
              JOIN procurement.purchase_order_line l ON l.id = gl.po_line_id
              JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
              WHERE g.status = 'posted' AND g.received_at >= ${periodStart}::date ${site('g')}) b`,
  );
  const period = D(x.spend_period);
  return {
    base_currency: policy.base_currency,
    counts: {
      requisitions_total: num(x.requisitions_total),
      requisitions_pending_approval: num(x.requisitions_pending_approval),
      requisitions_awaiting_order: num(x.requisitions_awaiting_order),
      demand_signals_open: num(x.demand_signals_open),
      rfqs_active: num(x.rfqs_active),
      quotations_to_evaluate: num(x.quotations_to_evaluate),
      pos_pending_approval: num(x.pos_pending_approval),
      pos_open: num(x.pos_open),
      pos_awaiting_confirmation: num(x.pos_awaiting_confirmation),
      deliveries_in_transit: num(x.deliveries_in_transit),
      deliveries_delayed: num(x.deliveries_delayed),
      overdue_lines: num(x.overdue_lines),
      receipts_to_process: num(x.receipts_to_process),
      posting_exceptions: num(x.posting_exceptions),
      approvals_overdue: num(x.approvals_overdue),
      discrepancies_open: num(x.discrepancies_open),
    },
    spend_month_base: money2(x.spend_month),
    spend_period_base: period.toFixed(2),
    emergency_ratio: period.greaterThan(0)
      ? D(x.spend_emergency).dividedBy(period).times(100).toFixed(1)
      : null,
    supplier_on_time_rate: rel ? pct(num(rel.on_time), num(rel.lines) - num(rel.undated)) : null,
    supplier_quality_rate: rel ? pct(num(rel.passed), num(rel.insp)) : null,
    spend_trend: trend.map((t) => ({ week: t.week, amount_base: money2(t.amount) })),
    top_suppliers: top.map((t) => ({
      supplier: { id: t.supplier_id, code: t.code, name: t.name },
      amount_base: money2(t.amount),
    })),
  };
}

// -- price history -------------------------------------------------------------------------------
export async function priceHistory(
  db: Queryable,
  q: z.output<typeof PriceHistoryQuery>,
): Promise<PriceHistoryEntry[]> {
  const list = await rows<Record<string, string>>(
    db,
    sql`SELECT h.id, h.item_id, i.code AS item_code, i.name AS item_name, h.supplier_id, s.code AS supplier_code,
          s.legal_name AS supplier_name, h.source, h.document_number, h.unit_price::text AS unit_price, h.currency_code,
          h.unit_price_base::text AS unit_price_base, h.quantity::text AS quantity, h.uom, h.price_date::text AS price_date
        FROM procurement.price_history h
        JOIN procurement.item_ref i ON i.id = h.item_id JOIN procurement.supplier s ON s.id = h.supplier_id
        WHERE ${where([
          q.item_id ? sql`h.item_id = ${q.item_id}` : null,
          q.supplier_id ? sql`h.supplier_id = ${q.supplier_id}` : null,
          q.from ? sql`h.price_date >= ${q.from}::date` : null,
          q.to ? sql`h.price_date <= ${q.to}::date` : null,
        ])}
        ORDER BY h.price_date DESC, h.created_at DESC LIMIT ${q.limit}`,
  );
  return list.map((h) => ({
    id: h.id!,
    item: { id: h.item_id!, code: h.item_code!, name: h.item_name! },
    supplier: { id: h.supplier_id!, code: h.supplier_code!, name: h.supplier_name! },
    source: h.source as PriceHistoryEntry['source'],
    document_number: h.document_number!,
    unit_price: D(h.unit_price).toFixed(),
    currency_code: h.currency_code!,
    unit_price_base: D(h.unit_price_base).toFixed(),
    quantity: D(h.quantity).toFixed(),
    uom: h.uom!,
    price_date: h.price_date!,
  }));
}

// -- document timeline ---------------------------------------------------------------------------
type DocType = z.output<typeof TimelineQuery>['type'];
const DOC_SQL: Record<DocType, { table: string; number: string; label: string; site?: string }> = {
  requisition: { table: 'requisition', number: 'requisition_number', label: 'title' },
  rfq: { table: 'rfq', number: 'rfq_number', label: 'title' },
  quotation: { table: 'quotation', number: 'quotation_number', label: "'Quotation'" },
  sourcing_decision: {
    table: 'sourcing_decision',
    number: 'decision_number',
    label: 'selection_basis',
  },
  purchase_order: { table: 'purchase_order', number: 'po_number', label: 'supplier_name' },
  delivery: {
    table: 'supplier_delivery',
    number: 'delivery_number',
    label: "COALESCE(carrier, 'Delivery')",
  },
  goods_receipt: {
    table: 'goods_receipt',
    number: 'receipt_number',
    label: "COALESCE(delivery_note_number, 'Goods receipt')",
  },
  // Organization-wide: suppliers belong to no plant.
  supplier: { table: 'supplier', number: 'code', label: 'legal_name', site: 'NULL::uuid' },
};

async function docs(
  db: Queryable,
  type: DocType,
  ids: readonly string[],
): Promise<TimelineDocument[]> {
  if (ids.length === 0) return [];
  const d = DOC_SQL[type];
  const list = await rows<{
    id: string;
    number: string;
    status: string;
    site_id: string | null;
    label: string | null;
  }>(
    db,
    sql`SELECT id, ${sql.raw(d.number)} AS number, status, ${sql.raw(d.site ?? 'site_id')} AS site_id, (${sql.raw(d.label)})::text AS label
        FROM procurement.${sql.raw(d.table)} WHERE id = ANY(${uuidArray([...new Set(ids)])})`,
  );
  return list.map((x) => ({
    type,
    id: x.id,
    number: x.number,
    status: x.status,
    site_id: x.site_id,
    label: x.label ?? '',
  }));
}

const ids = async (db: Queryable, query: SQL) =>
  (await rows<{ id: string }>(db, query)).map((r) => r.id);

/** The chain of documents around one document (requisition → RFQ → quotations → decision → PO → deliveries → receipts) and their state history. */
export async function timeline(
  db: Queryable,
  q: z.output<typeof TimelineQuery>,
  history: (entityIds: string[]) => Promise<TransitionView[]>,
): Promise<ProcurementTimeline> {
  const root = (await docs(db, q.type, [q.id]))[0];
  if (!root) throw notFound('DOCUMENT_NOT_FOUND', 'Document not found');
  // Resolve the purchase orders and requisitions linked to the root, then expand from them.
  let poIds: string[] = [];
  let reqIds: string[] = [];
  let rfqIds: string[] = [];
  switch (q.type) {
    case 'requisition':
      reqIds = [q.id];
      break;
    case 'rfq':
      rfqIds = [q.id];
      break;
    case 'quotation':
      rfqIds = await ids(
        db,
        sql`SELECT rfq_id AS id FROM procurement.quotation WHERE id = ${q.id}`,
      );
      break;
    case 'sourcing_decision':
      rfqIds = await ids(
        db,
        sql`SELECT rfq_id AS id FROM procurement.sourcing_decision WHERE id = ${q.id}`,
      );
      break;
    case 'purchase_order':
      poIds = [q.id];
      break;
    case 'delivery':
      poIds = await ids(
        db,
        sql`SELECT purchase_order_id AS id FROM procurement.supplier_delivery WHERE id = ${q.id}`,
      );
      break;
    case 'goods_receipt':
      poIds = await ids(
        db,
        sql`SELECT purchase_order_id AS id FROM procurement.goods_receipt WHERE id = ${q.id}`,
      );
      break;
    case 'supplier':
      break;
  }
  if (rfqIds.length) {
    reqIds = [
      ...reqIds,
      ...(await ids(
        db,
        sql`SELECT requisition_id AS id FROM procurement.rfq WHERE id = ANY(${uuidArray(rfqIds)}) AND requisition_id IS NOT NULL`,
      )),
    ];
    poIds = [
      ...poIds,
      ...(await ids(
        db,
        sql`SELECT p.id FROM procurement.purchase_order p JOIN procurement.sourcing_decision d ON d.id = p.sourcing_decision_id WHERE d.rfq_id = ANY(${uuidArray(rfqIds)})`,
      )),
    ];
  }
  if (poIds.length) {
    reqIds = [
      ...reqIds,
      ...(await ids(
        db,
        sql`SELECT DISTINCT rl.requisition_id AS id FROM procurement.po_line_requisition x
      JOIN procurement.purchase_order_line l ON l.id = x.po_line_id JOIN procurement.requisition_line rl ON rl.id = x.requisition_line_id
      WHERE l.purchase_order_id = ANY(${uuidArray(poIds)})`,
      )),
    ];
  }
  if (reqIds.length) {
    poIds = [
      ...poIds,
      ...(await ids(
        db,
        sql`SELECT DISTINCT l.purchase_order_id AS id FROM procurement.po_line_requisition x
      JOIN procurement.purchase_order_line l ON l.id = x.po_line_id JOIN procurement.requisition_line rl ON rl.id = x.requisition_line_id
      WHERE rl.requisition_id = ANY(${uuidArray(reqIds)})`,
      )),
    ];
    rfqIds = [
      ...rfqIds,
      ...(await ids(
        db,
        sql`SELECT id FROM procurement.rfq WHERE requisition_id = ANY(${uuidArray(reqIds)})`,
      )),
    ];
  }
  if (poIds.length) {
    rfqIds = [
      ...rfqIds,
      ...(await ids(
        db,
        sql`SELECT d.rfq_id AS id FROM procurement.purchase_order p JOIN procurement.sourcing_decision d ON d.id = p.sourcing_decision_id WHERE p.id = ANY(${uuidArray(poIds)})`,
      )),
    ];
  }
  const quotationIds = rfqIds.length
    ? await ids(
        db,
        sql`SELECT id FROM procurement.quotation WHERE rfq_id = ANY(${uuidArray(rfqIds)})`,
      )
    : [];
  const decisionIds = rfqIds.length
    ? await ids(
        db,
        sql`SELECT id FROM procurement.sourcing_decision WHERE rfq_id = ANY(${uuidArray(rfqIds)})`,
      )
    : [];
  const deliveryIds = poIds.length
    ? await ids(
        db,
        sql`SELECT id FROM procurement.supplier_delivery WHERE purchase_order_id = ANY(${uuidArray(poIds)})`,
      )
    : [];
  const receiptIds = poIds.length
    ? await ids(
        db,
        sql`SELECT id FROM procurement.goods_receipt WHERE purchase_order_id = ANY(${uuidArray(poIds)})`,
      )
    : [];
  const documents = [
    // A supplier's history is its own; its orders have their own timelines.
    ...(q.type === 'supplier' ? [root] : []),
    ...(await docs(db, 'requisition', reqIds)),
    ...(await docs(db, 'rfq', rfqIds)),
    ...(await docs(db, 'quotation', quotationIds)),
    ...(await docs(db, 'sourcing_decision', decisionIds)),
    ...(await docs(db, 'purchase_order', poIds)),
    ...(await docs(db, 'delivery', deliveryIds)),
    ...(await docs(db, 'goods_receipt', receiptIds)),
  ];
  const byId = new Map(documents.map((d) => [d.id, d]));
  const log = await history([...byId.keys()]);
  const entries: ProcurementTimelineEntry[] = log.map((l) => {
    const d = byId.get(l.entity_id)!;
    return {
      at: l.occurred_at,
      document_type: d.type,
      document_id: d.id,
      document_number: d.number,
      action: l.action,
      from_state: l.from_state,
      to_state: l.to_state,
      reason: l.reason,
      actor_id: l.actor_id,
    };
  });
  const movements = receiptIds.length
    ? await rows<{
        receipt_number: string;
        inventory_movement_number: string | null;
        reversal_movement_number: string | null;
      }>(
        db,
        sql`SELECT receipt_number, inventory_movement_number, reversal_movement_number FROM procurement.goods_receipt
            WHERE id = ANY(${uuidArray(receiptIds)}) ORDER BY receipt_number`,
      )
    : [];
  return {
    root,
    documents,
    inventory_movements: movements.flatMap((m) => [
      ...(m.inventory_movement_number
        ? [
            {
              receipt_number: m.receipt_number,
              movement_number: m.inventory_movement_number,
              kind: 'receipt' as const,
            },
          ]
        : []),
      ...(m.reversal_movement_number
        ? [
            {
              receipt_number: m.receipt_number,
              movement_number: m.reversal_movement_number,
              kind: 'reversal' as const,
            },
          ]
        : []),
    ]),
    entries,
  };
}
