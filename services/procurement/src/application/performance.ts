/**
 * Supplier performance (plan §10): delivery reliability from posted goods receipt lines against the
 * promised date baseline, lead time, receipt discrepancies, quality outcomes reported by
 * quality-service, RFQ responsiveness and awards. Shared by the supplier page, the quotation
 * comparison and the reports.
 */
import { sql } from 'drizzle-orm';
import type { SupplierPerformance } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { D } from '../domain/money';
import { rows, uuidArray } from '../infrastructure/sql';
import { loadPolicy, num, pct } from './common';

interface Window {
  from: string;
  to: string;
}

/** Baseline date of a PO line for on-time measurement (SQL expression on l = PO line, p = PO). */
export const baselineSql = (baseline: 'original_promised' | 'latest_confirmed') =>
  baseline === 'latest_confirmed'
    ? sql.raw(
        'COALESCE(l.confirmed_date, l.original_promised_date, l.requested_date, p.expected_delivery_date)',
      )
    : sql.raw(
        'COALESCE(l.original_promised_date, l.confirmed_date, l.requested_date, p.expected_delivery_date)',
      );

interface PerfRow {
  supplier_id: string;
  orders_issued: string;
  spend_base: string | null;
  lines_received: string;
  lines_on_time: string;
  lines_without_date: string;
  avg_lead: string | null;
  stddev_lead: string | null;
  receipts: string;
  receipts_with_discrepancy: string;
  inspections: string;
  inspections_passed: string;
  ncrs: string;
  rfq_invitations: string;
  rfq_responses: string;
  awards: string;
}

/** Performance of several suppliers over [from, to] (dates inclusive). */
export async function performanceOf(
  db: Queryable,
  supplierIds: readonly string[],
  w: Window,
): Promise<Map<string, SupplierPerformance>> {
  const out = new Map<string, SupplierPerformance>();
  if (supplierIds.length === 0) return out;
  const policy = await loadPolicy(db);
  const ids = uuidArray(supplierIds);
  const toEnd = sql`(${w.to}::date + 1)`;
  const r = await rows<PerfRow>(
    db,
    sql`
    WITH s AS (SELECT id, code FROM procurement.supplier WHERE id = ANY(${ids})),
    po AS (
      SELECT p.supplier_id, count(*) AS orders_issued, sum(p.total_base) AS spend_base
      FROM procurement.purchase_order p
      WHERE p.supplier_id = ANY(${ids}) AND p.issued_at >= ${w.from}::date AND p.issued_at < ${toEnd}
        AND p.status <> 'cancelled'
      GROUP BY p.supplier_id),
    rl AS (
      SELECT g.supplier_id, g.received_at, p.order_date, ${baselineSql(policy.on_time_baseline)} AS baseline
      FROM procurement.goods_receipt_line gl
      JOIN procurement.goods_receipt g ON g.id = gl.goods_receipt_id
      JOIN procurement.purchase_order_line l ON l.id = gl.po_line_id
      JOIN procurement.purchase_order p ON p.id = l.purchase_order_id
      WHERE g.supplier_id = ANY(${ids}) AND g.status = 'posted'
        AND g.received_at >= ${w.from}::date AND g.received_at < ${toEnd}),
    rls AS (
      SELECT supplier_id, count(*) AS lines_received,
        count(*) FILTER (WHERE baseline IS NOT NULL
          AND received_at::date <= baseline + ${policy.on_time_tolerance_days}::int) AS lines_on_time,
        count(*) FILTER (WHERE baseline IS NULL) AS lines_without_date,
        avg(received_at::date - order_date)::numeric(12,2) AS avg_lead,
        stddev_pop(received_at::date - order_date)::numeric(12,2) AS stddev_lead
      FROM rl GROUP BY supplier_id),
    gr AS (
      SELECT g.supplier_id, count(*) AS receipts,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM procurement.discrepancy d
          WHERE d.goods_receipt_id = g.id AND d.status <> 'cancelled')) AS receipts_with_discrepancy
      FROM procurement.goods_receipt g
      WHERE g.supplier_id = ANY(${ids}) AND g.status IN ('posted', 'reversed')
        AND g.received_at >= ${w.from}::date AND g.received_at < ${toEnd}
      GROUP BY g.supplier_id),
    q AS (
      SELECT s.id AS supplier_id,
        count(*) FILTER (WHERE r.source = 'inspection') AS inspections,
        count(*) FILTER (WHERE r.source = 'inspection' AND r.result = 'passed') AS inspections_passed,
        count(*) FILTER (WHERE r.source = 'ncr') AS ncrs
      FROM s JOIN procurement.supplier_quality_record r
        ON (r.supplier_id = s.id OR (r.supplier_id IS NULL AND upper(r.supplier_code) = upper(s.code)))
      WHERE r.occurred_at >= ${w.from}::date AND r.occurred_at < ${toEnd}
      GROUP BY s.id),
    rfq AS (
      SELECT supplier_id, count(*) AS rfq_invitations,
        count(*) FILTER (WHERE status = 'responded') AS rfq_responses
      FROM procurement.rfq_supplier
      WHERE supplier_id = ANY(${ids}) AND invited_at >= ${w.from}::date AND invited_at < ${toEnd}
      GROUP BY supplier_id),
    aw AS (
      SELECT supplier_id, count(*) AS awards FROM procurement.sourcing_decision
      WHERE supplier_id = ANY(${ids}) AND status = 'approved'
        AND decided_at >= ${w.from}::date AND decided_at < ${toEnd}
      GROUP BY supplier_id)
    SELECT s.id AS supplier_id,
      COALESCE(po.orders_issued, 0) AS orders_issued, po.spend_base::text AS spend_base,
      COALESCE(rls.lines_received, 0) AS lines_received, COALESCE(rls.lines_on_time, 0) AS lines_on_time,
      COALESCE(rls.lines_without_date, 0) AS lines_without_date,
      rls.avg_lead::text AS avg_lead, rls.stddev_lead::text AS stddev_lead,
      COALESCE(gr.receipts, 0) AS receipts, COALESCE(gr.receipts_with_discrepancy, 0) AS receipts_with_discrepancy,
      COALESCE(q.inspections, 0) AS inspections, COALESCE(q.inspections_passed, 0) AS inspections_passed,
      COALESCE(q.ncrs, 0) AS ncrs, COALESCE(rfq.rfq_invitations, 0) AS rfq_invitations,
      COALESCE(rfq.rfq_responses, 0) AS rfq_responses, COALESCE(aw.awards, 0) AS awards
    FROM s
    LEFT JOIN po ON po.supplier_id = s.id LEFT JOIN rls ON rls.supplier_id = s.id
    LEFT JOIN gr ON gr.supplier_id = s.id LEFT JOIN q ON q.supplier_id = s.id
    LEFT JOIN rfq ON rfq.supplier_id = s.id LEFT JOIN aw ON aw.supplier_id = s.id`,
  );
  for (const x of r) {
    const dated = num(x.lines_received) - num(x.lines_without_date);
    out.set(x.supplier_id, {
      supplier_id: x.supplier_id,
      from: w.from,
      to: w.to,
      orders_issued: num(x.orders_issued),
      spend_base: D(x.spend_base ?? 0).toFixed(2),
      lines_received: num(x.lines_received),
      lines_on_time: num(x.lines_on_time),
      on_time_rate: pct(num(x.lines_on_time), dated),
      lines_without_date: num(x.lines_without_date),
      average_lead_time_days: x.avg_lead === null ? null : D(x.avg_lead).toFixed(1),
      lead_time_stddev_days: x.stddev_lead === null ? null : D(x.stddev_lead).toFixed(1),
      receipts: num(x.receipts),
      receipts_with_discrepancy: num(x.receipts_with_discrepancy),
      discrepancy_rate: pct(num(x.receipts_with_discrepancy), num(x.receipts)),
      inspections: num(x.inspections),
      inspections_passed: num(x.inspections_passed),
      quality_acceptance_rate: pct(num(x.inspections_passed), num(x.inspections)),
      ncrs: num(x.ncrs),
      rfq_invitations: num(x.rfq_invitations),
      rfq_responses: num(x.rfq_responses),
      response_rate: pct(num(x.rfq_responses), num(x.rfq_invitations)),
      awards: num(x.awards),
    });
  }
  return out;
}

/** Default window: the last 365 days ending today. */
export function defaultWindow(today: string, from?: string, to?: string): Window {
  const end = to ?? today;
  const start =
    from ?? new Date(Date.parse(`${end}T00:00:00Z`) - 364 * 86_400_000).toISOString().slice(0, 10);
  return { from: start, to: end };
}
