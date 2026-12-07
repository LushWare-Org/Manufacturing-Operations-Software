/**
 * Dashboard and reports (plan §10). Period [from, to] by calendar date (UTC; `to` inclusive,
 * default the last 30 days), filtered by plant, inspection type, item and supplier. Cancelled
 * inspections are excluded; re-inspections are excluded from first-pass figures; sample-level and
 * lot-level figures are reported separately. Rates are percentages with one decimal.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { QualityDashboard, QualityReport, QualityReportQuery } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { one, rows, where } from '../infrastructure/sql';
import { addDays, invalid, num, pct } from './common';

interface Period {
  from: string;
  to: string;
  /** Exclusive end instant (to + 1 day). */
  end: string;
}

export function period(q: { from?: string; to?: string }, now: Date): Period {
  const today = now.toISOString().slice(0, 10);
  const to = q.to ?? today;
  const from = q.from ?? addDays(to, -29);
  if (from > to) throw invalid('PERIOD_INVALID', 'from must not be after to', 'from');
  if (addDays(from, 366) < to)
    throw invalid('PERIOD_TOO_LONG', 'The period is at most one year', 'from');
  return { from, to, end: addDays(to, 1) };
}

type Q = QualityReportQuery & {
  site_id?: string;
  inspection_type?: string;
  item_id?: string;
  supplier_code?: string;
};

/** Filters for inspection rows (alias i). */
const inspectionFilter = (q: Q, p: Period): SQL =>
  where([
    sql`i.status = 'completed'`,
    sql`i.completed_at >= ${p.from}::date AND i.completed_at < ${p.end}::date`,
    q.site_id ? sql`i.site_id = ${q.site_id}` : null,
    q.inspection_type ? sql`i.inspection_type = ${q.inspection_type}` : null,
    q.item_id ? sql`i.item_id = ${q.item_id}` : null,
    q.supplier_code ? sql`i.supplier_code = ${q.supplier_code}` : null,
  ]);

const siteOnly = (q: Q, alias: string) =>
  q.site_id ? sql`${sql.raw(alias)}.site_id = ${q.site_id}` : sql`TRUE`;

// -- dashboard -----------------------------------------------------------------------------------
export async function dashboard(db: Queryable, q: Q, now: Date): Promise<QualityDashboard> {
  const p = period(q, now);
  const today = now.toISOString().slice(0, 10);
  const open = await one<Record<string, number>>(
    db,
    sql`SELECT
      (SELECT count(*)::int FROM quality.inspection i WHERE ${siteOnly(q, 'i')} AND i.status = 'planned') AS planned,
      (SELECT count(*)::int FROM quality.inspection i WHERE ${siteOnly(q, 'i')} AND i.status = 'in_progress') AS in_progress,
      (SELECT count(*)::int FROM quality.inspection i WHERE ${siteOnly(q, 'i')} AND i.status = 'submitted') AS submitted,
      (SELECT count(*)::int FROM quality.defect d WHERE ${siteOnly(q, 'd')} AND d.status = 'open') AS open_defects,
      (SELECT count(*)::int FROM quality.defect d WHERE ${siteOnly(q, 'd')} AND d.status = 'open' AND d.severity = 'critical') AS critical_defects,
      (SELECT count(*)::int FROM quality.non_conformance n WHERE ${siteOnly(q, 'n')}
         AND n.status NOT IN ('resolved', 'closed', 'rejected')) AS open_ncrs,
      (SELECT count(*)::int FROM quality.non_conformance n WHERE ${siteOnly(q, 'n')}
         AND n.status NOT IN ('resolved', 'closed', 'rejected') AND n.due_on < ${today}::date) AS overdue_ncrs,
      (SELECT count(*)::int FROM quality.capa c WHERE ${siteOnly(q, 'c')} AND c.status NOT IN ('closed', 'cancelled')) AS open_capas,
      (SELECT count(*)::int FROM quality.capa_action a WHERE ${siteOnly(q, 'a')}
         AND a.status IN ('open', 'in_progress') AND a.due_on < ${today}::date) AS overdue_actions,
      (SELECT count(*)::int FROM quality.batch_quality b WHERE ${siteOnly(q, 'b')}
         AND b.quality_status IN ('on_hold', 'quarantined')) AS on_hold,
      (SELECT count(*)::int FROM quality.batch_quality b WHERE ${siteOnly(q, 'b')}
         AND b.quality_status IN ('accepted', 'conditional_acceptance')) AS awaiting_release,
      (SELECT count(*)::int FROM quality.batch_quality b WHERE ${siteOnly(q, 'b')}
         AND b.quality_status = 'awaiting_inspection') AS awaiting_inspection,
      (SELECT count(*)::int FROM quality.batch_quality b WHERE ${siteOnly(q, 'b')}
         AND b.sync_status IN ('failed', 'diverged')) AS exceptions,
      (SELECT count(*)::int FROM quality.approval_request r WHERE ${siteOnly(q, 'r')} AND r.status = 'pending') AS approvals`,
  );
  const k = await inspectionTotals(db, q, p);
  const trend = await rows<{ week: string; completed: number; passed: number; failed: number }>(
    db,
    sql`SELECT to_char(date_trunc('week', i.completed_at), 'YYYY-MM-DD') AS week, count(*)::int AS completed,
               count(*) FILTER (WHERE i.result IN ('passed', 'conditional'))::int AS passed,
               count(*) FILTER (WHERE i.result = 'failed')::int AS failed
        FROM quality.inspection i WHERE ${inspectionFilter(q, p)} GROUP BY 1 ORDER BY 1`,
  );
  const defectsByWeek = await rows<{ week: string; n: number }>(
    db,
    sql`SELECT to_char(date_trunc('week', d.detected_at), 'YYYY-MM-DD') AS week, count(*)::int AS n
        FROM quality.defect d WHERE ${defectFilter(q, p)} GROUP BY 1`,
  );
  const weeks = [
    ...new Set([...trend.map((t) => t.week), ...defectsByWeek.map((d) => d.week)]),
  ].sort();
  const top = await rows<{ code: string; name: string; count: number }>(
    db,
    sql`SELECT coalesce(c.code, '—') AS code, coalesce(c.name, 'Uncoded') AS name, count(*)::int AS count
        FROM quality.defect d LEFT JOIN quality.quality_code c ON c.id = d.defect_code_id
        WHERE ${defectFilter(q, p)} GROUP BY 1, 2 ORDER BY 3 DESC, 1 LIMIT 8`,
  );
  return {
    from: p.from,
    to: p.to,
    inspections_planned: num(open?.planned),
    inspections_in_progress: num(open?.in_progress),
    inspections_awaiting_review: num(open?.submitted),
    inspections_completed: k.completed,
    pass_rate: pct(k.passed + k.conditional, k.completed),
    failure_rate: pct(k.failed, k.completed),
    first_pass_yield: pct(k.first_pass, k.first_pass_base),
    open_defects: num(open?.open_defects),
    critical_defects: num(open?.critical_defects),
    open_ncrs: num(open?.open_ncrs),
    overdue_ncrs: num(open?.overdue_ncrs),
    open_capas: num(open?.open_capas),
    overdue_capa_actions: num(open?.overdue_actions),
    batches_on_hold: num(open?.on_hold),
    batches_awaiting_release: num(open?.awaiting_release),
    batches_awaiting_inspection: num(open?.awaiting_inspection),
    instruction_exceptions: num(open?.exceptions),
    pending_approvals: num(open?.approvals),
    trend: weeks.map((week) => {
      const t = trend.find((x) => x.week === week);
      return {
        week,
        completed: t?.completed ?? 0,
        passed: t?.passed ?? 0,
        failed: t?.failed ?? 0,
        defects: defectsByWeek.find((d) => d.week === week)?.n ?? 0,
      };
    }),
    top_defects: top,
  };
}

const defectFilter = (q: Q, p: Period): SQL =>
  where([
    sql`d.status <> 'cancelled'`,
    sql`d.detected_at >= ${p.from}::date AND d.detected_at < ${p.end}::date`,
    q.site_id ? sql`d.site_id = ${q.site_id}` : null,
    q.item_id ? sql`d.item_id = ${q.item_id}` : null,
    q.supplier_code ? sql`d.supplier_code = ${q.supplier_code}` : null,
  ]);

async function inspectionTotals(db: Queryable, q: Q, p: Period) {
  const r = await one<Record<string, number>>(
    db,
    sql`SELECT count(*)::int AS completed,
          count(*) FILTER (WHERE result = 'passed')::int AS passed,
          count(*) FILTER (WHERE result = 'conditional')::int AS conditional,
          count(*) FILTER (WHERE result = 'failed')::int AS failed,
          count(*) FILTER (WHERE reinspection_of_id IS NULL)::int AS first_pass_base,
          count(*) FILTER (WHERE reinspection_of_id IS NULL AND first_pass_result = 'passed')::int AS first_pass,
          coalesce(sum(sample_size), 0)::int AS samples,
          coalesce(sum(defective_samples), 0)::int AS defective_samples
        FROM quality.inspection i WHERE ${inspectionFilter(q, p)}`,
  );
  return {
    completed: num(r?.completed),
    passed: num(r?.passed),
    conditional: num(r?.conditional),
    failed: num(r?.failed),
    first_pass_base: num(r?.first_pass_base),
    first_pass: num(r?.first_pass),
    samples: num(r?.samples),
    defective_samples: num(r?.defective_samples),
  };
}

// -- reports -------------------------------------------------------------------------------------
export const REPORTS = [
  'inspection-performance',
  'defect-analysis',
  'non-conformance',
  'capa-performance',
  'batch-quality',
  'supplier-quality',
  'production-quality',
] as const;
export type ReportName = (typeof REPORTS)[number];

export async function report(
  db: Queryable,
  name: ReportName,
  q: Q,
  now: Date,
): Promise<QualityReport> {
  const p = period(q, now);
  const base = { report: name, from: p.from, to: p.to };
  switch (name) {
    case 'inspection-performance':
      return { ...base, ...(await inspectionPerformance(db, q, p)) };
    case 'defect-analysis':
      return { ...base, ...(await defectAnalysis(db, q, p)) };
    case 'non-conformance':
      return { ...base, ...(await ncrReport(db, q, p, now)) };
    case 'capa-performance':
      return { ...base, ...(await capaReport(db, q, p, now)) };
    case 'batch-quality':
      return { ...base, ...(await batchReport(db, q, p)) };
    case 'supplier-quality':
      return { ...base, ...(await supplierReport(db, q, p)) };
    case 'production-quality':
      return { ...base, ...(await productionReport(db, q, p)) };
  }
}

type Table = Pick<QualityReport, 'columns' | 'rows' | 'summary'>;

async function inspectionPerformance(db: Queryable, q: Q, p: Period): Promise<Table> {
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT i.inspection_type, count(*)::int AS completed,
          count(*) FILTER (WHERE result = 'passed')::int AS passed,
          count(*) FILTER (WHERE result = 'conditional')::int AS conditional,
          count(*) FILTER (WHERE result = 'failed')::int AS failed,
          count(*) FILTER (WHERE reinspection_of_id IS NULL)::int AS fp_base,
          count(*) FILTER (WHERE reinspection_of_id IS NULL AND first_pass_result = 'passed')::int AS fp,
          coalesce(sum(sample_size), 0)::int AS samples, coalesce(sum(defective_samples), 0)::int AS defective,
          round(avg(extract(epoch FROM completed_at - created_at) / 3600)::numeric, 1)::text AS lead_hours
        FROM quality.inspection i WHERE ${inspectionFilter(q, p)} GROUP BY 1 ORDER BY 1`,
  );
  const t = await inspectionTotals(db, q, p);
  const openBefore = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM quality.inspection i WHERE ${siteOnly(q, 'i')}
        AND i.status IN ('planned', 'in_progress', 'submitted') AND i.created_at < ${p.end}::date`,
  );
  return {
    columns: [
      'inspection_type',
      'completed',
      'passed',
      'conditional',
      'failed',
      'first_pass_yield',
      'pass_rate',
      'failure_rate',
      'sample_defective_rate',
      'avg_lead_time_hours',
    ],
    rows: r.map((x) => ({
      inspection_type: x.inspection_type as string,
      completed: num(x.completed),
      passed: num(x.passed),
      conditional: num(x.conditional),
      failed: num(x.failed),
      first_pass_yield: pct(num(x.fp), num(x.fp_base)),
      pass_rate: pct(num(x.passed) + num(x.conditional), num(x.completed)),
      failure_rate: pct(num(x.failed), num(x.completed)),
      sample_defective_rate: pct(num(x.defective), num(x.samples)),
      avg_lead_time_hours: (x.lead_hours as string | null) ?? null,
    })),
    summary: {
      completed: t.completed,
      first_pass_yield: pct(t.first_pass, t.first_pass_base),
      pass_rate: pct(t.passed + t.conditional, t.completed),
      failure_rate: pct(t.failed, t.completed),
      sample_defective_rate: pct(t.defective_samples, t.samples),
      completion_rate: pct(t.completed, t.completed + num(openBefore?.n)),
    },
  };
}

async function defectAnalysis(db: Queryable, q: Q, p: Period): Promise<Table> {
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT coalesce(c.code, '—') AS code, coalesce(c.name, 'Uncoded') AS name,
          coalesce(cat.code, '—') AS category, count(*)::int AS defects, sum(d.quantity)::text AS quantity,
          count(*) FILTER (WHERE d.severity = 'critical')::int AS critical,
          count(*) FILTER (WHERE d.severity = 'major')::int AS major,
          count(*) FILTER (WHERE d.severity IN ('minor', 'cosmetic'))::int AS minor
        FROM quality.defect d LEFT JOIN quality.quality_code c ON c.id = d.defect_code_id
        LEFT JOIN quality.quality_code cat ON cat.id = d.category_code_id
        WHERE ${defectFilter(q, p)} GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1`,
  );
  const total = r.reduce((s, x) => s + num(x.defects), 0);
  // DPU and DPMO over defects found by completed inspections of the period.
  const opp = await one<{ defects: number; units: number; opportunities: string }>(
    db,
    sql`SELECT
          (SELECT count(*)::int FROM quality.defect d WHERE d.status <> 'cancelled'
             AND d.inspection_id IN (SELECT i.id FROM quality.inspection i WHERE ${inspectionFilter(q, p)})) AS defects,
          (SELECT coalesce(sum(i.sample_size), 0)::int FROM quality.inspection i WHERE ${inspectionFilter(q, p)}) AS units,
          (SELECT coalesce(sum(i.sample_size * (SELECT count(*) FROM quality.plan_checkpoint c
              WHERE c.plan_version_id = i.plan_version_id AND c.sample_scope = 'per_sample')), 0)::text
             FROM quality.inspection i WHERE ${inspectionFilter(q, p)}) AS opportunities`,
  );
  const units = num(opp?.units);
  const opportunities = num(opp?.opportunities);
  let cumulative = 0;
  return {
    columns: [
      'code',
      'name',
      'category',
      'defects',
      'quantity',
      'critical',
      'major',
      'minor',
      'share',
      'cumulative_share',
    ],
    rows: r.map((x) => {
      cumulative += num(x.defects);
      return {
        code: x.code as string,
        name: x.name as string,
        category: x.category as string,
        defects: num(x.defects),
        quantity: (x.quantity as string) ?? '0',
        critical: num(x.critical),
        major: num(x.major),
        minor: num(x.minor),
        share: pct(num(x.defects), total),
        cumulative_share: pct(cumulative, total),
      };
    }),
    summary: {
      defects: total,
      units_inspected: units,
      dpu: units > 0 ? (num(opp?.defects) / units).toFixed(4) : null,
      dpmo: opportunities > 0 ? Math.round((num(opp?.defects) * 1_000_000) / opportunities) : null,
    },
  };
}

async function ncrReport(db: Queryable, q: Q, p: Period, now: Date): Promise<Table> {
  const today = now.toISOString().slice(0, 10);
  const f = where([
    sql`n.created_at >= ${p.from}::date AND n.created_at < ${p.end}::date`,
    sql`n.status <> 'rejected'`,
    q.site_id ? sql`n.site_id = ${q.site_id}` : null,
    q.item_id ? sql`n.item_id = ${q.item_id}` : null,
    q.supplier_code ? sql`n.supplier_code = ${q.supplier_code}` : null,
  ]);
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT n.severity, count(*)::int AS created,
          count(*) FILTER (WHERE n.status NOT IN ('resolved', 'closed'))::int AS open,
          count(*) FILTER (WHERE n.status IN ('resolved', 'closed'))::int AS resolved,
          count(*) FILTER (WHERE n.status NOT IN ('resolved', 'closed') AND n.due_on < ${today}::date)::int AS overdue,
          round(avg(extract(epoch FROM n.resolved_at - n.created_at) / 86400)::numeric, 1)::text AS avg_days,
          coalesce(sum(n.cost_amount), 0)::text AS cost,
          count(*) FILTER (WHERE n.disposition = 'rework' OR n.disposition = 'repair')::int AS rework,
          count(*) FILTER (WHERE n.disposition = 'scrap')::int AS scrap
        FROM quality.non_conformance n WHERE ${f} GROUP BY 1
        ORDER BY array_position(ARRAY['critical', 'major', 'minor', 'cosmetic'], n.severity::text)`,
  );
  const t = await inspectionTotals(db, q, p);
  const created = r.reduce((s, x) => s + num(x.created), 0);
  return {
    columns: [
      'severity',
      'created',
      'open',
      'resolved',
      'overdue',
      'avg_resolution_days',
      'rework',
      'scrap',
      'cost_of_poor_quality',
    ],
    rows: r.map((x) => ({
      severity: x.severity as string,
      created: num(x.created),
      open: num(x.open),
      resolved: num(x.resolved),
      overdue: num(x.overdue),
      avg_resolution_days: (x.avg_days as string | null) ?? null,
      rework: num(x.rework),
      scrap: num(x.scrap),
      cost_of_poor_quality: x.cost as string,
    })),
    summary: {
      created,
      non_conformance_rate: pct(created, t.completed),
      cost_of_poor_quality: r.reduce((s, x) => s + Number(x.cost), 0).toFixed(2),
    },
  };
}

async function capaReport(db: Queryable, q: Q, p: Period, now: Date): Promise<Table> {
  const today = now.toISOString().slice(0, 10);
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT c.capa_type, count(*)::int AS created,
          count(*) FILTER (WHERE c.status = 'closed')::int AS closed,
          count(*) FILTER (WHERE c.status NOT IN ('closed', 'cancelled'))::int AS open,
          count(*) FILTER (WHERE c.reopen_count > 0)::int AS reopened,
          (SELECT count(*)::int FROM quality.capa_action a JOIN quality.capa x ON x.id = a.capa_id
             WHERE x.capa_type = c.capa_type AND ${siteOnly(q, 'a')} AND a.status IN ('open', 'in_progress')
               AND a.due_on < ${today}::date) AS overdue_actions
        FROM quality.capa c WHERE c.status <> 'cancelled' AND ${siteOnly(q, 'c')}
          AND c.created_at >= ${p.from}::date AND c.created_at < ${p.end}::date
        GROUP BY 1 ORDER BY 1`,
  );
  const checks = await one<{ total: number; effective: number }>(
    db,
    sql`SELECT count(*)::int AS total, count(*) FILTER (WHERE e.result = 'effective')::int AS effective
        FROM quality.effectiveness_check e WHERE ${siteOnly(q, 'e')}
          AND e.verified_at >= ${p.from}::date AND e.verified_at < ${p.end}::date`,
  );
  const closed = r.reduce((s, x) => s + num(x.closed), 0);
  const open = r.reduce((s, x) => s + num(x.open), 0);
  return {
    columns: [
      'capa_type',
      'created',
      'closed',
      'open',
      'reopened',
      'closure_rate',
      'overdue_actions',
    ],
    rows: r.map((x) => ({
      capa_type: x.capa_type as string,
      created: num(x.created),
      closed: num(x.closed),
      open: num(x.open),
      reopened: num(x.reopened),
      closure_rate: pct(num(x.closed), num(x.closed) + num(x.open)),
      overdue_actions: num(x.overdue_actions),
    })),
    summary: {
      closure_rate: pct(closed, closed + open),
      verifications: num(checks?.total),
      effectiveness_rate: pct(num(checks?.effective), num(checks?.total)),
    },
  };
}

async function batchReport(db: Queryable, q: Q, p: Period): Promise<Table> {
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT b.quality_status, count(*)::int AS batches,
          count(*) FILTER (WHERE b.sync_status = 'pending')::int AS pending,
          count(*) FILTER (WHERE b.sync_status = 'failed')::int AS failed,
          count(*) FILTER (WHERE b.sync_status = 'diverged')::int AS diverged,
          count(*) FILTER (WHERE b.plan_missing)::int AS plan_missing
        FROM quality.batch_quality b WHERE ${siteOnly(q, 'b')}
          ${q.item_id ? sql`AND b.item_id = ${q.item_id}` : sql``}
        GROUP BY 1 ORDER BY 1`,
  );
  const decisions = await rows<{ decision: string; n: number }>(
    db,
    sql`SELECT d.decision, count(*)::int AS n FROM quality.batch_decision d WHERE ${siteOnly(q, 'd')}
          AND d.decided_at >= ${p.from}::date AND d.decided_at < ${p.end}::date GROUP BY 1`,
  );
  return {
    columns: ['quality_status', 'batches', 'pending', 'failed', 'diverged', 'plan_missing'],
    rows: r.map((x) => ({
      quality_status: x.quality_status as string,
      batches: num(x.batches),
      pending: num(x.pending),
      failed: num(x.failed),
      diverged: num(x.diverged),
      plan_missing: num(x.plan_missing),
    })),
    summary: Object.fromEntries(decisions.map((d) => [`decisions_${d.decision}`, d.n])),
  };
}

async function supplierReport(db: Queryable, q: Q, p: Period): Promise<Table> {
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT i.supplier_code, max(i.supplier_name) AS supplier_name, count(*)::int AS inspections,
          count(*) FILTER (WHERE i.result = 'failed')::int AS failed,
          coalesce(sum(i.lot_quantity), 0)::text AS received,
          (SELECT coalesce(sum(d.quantity), 0)::text FROM quality.defect d WHERE d.supplier_code = i.supplier_code
             AND d.status <> 'cancelled' AND d.detected_at >= ${p.from}::date AND d.detected_at < ${p.end}::date) AS defect_qty,
          (SELECT count(*)::int FROM quality.non_conformance n WHERE n.supplier_code = i.supplier_code
             AND n.status <> 'rejected' AND n.created_at >= ${p.from}::date AND n.created_at < ${p.end}::date) AS ncrs
        FROM quality.inspection i
        WHERE ${inspectionFilter(q, p)} AND i.inspection_type IN ('incoming', 'supplier') AND i.supplier_code IS NOT NULL
        GROUP BY 1 ORDER BY 4 DESC, 1`,
  );
  return {
    columns: [
      'supplier_code',
      'supplier_name',
      'inspections',
      'failed',
      'rejection_rate',
      'received',
      'defect_quantity',
      'defect_rate',
      'ncrs',
    ],
    rows: r.map((x) => ({
      supplier_code: x.supplier_code as string,
      supplier_name: (x.supplier_name as string | null) ?? null,
      inspections: num(x.inspections),
      failed: num(x.failed),
      rejection_rate: pct(num(x.failed), num(x.inspections)),
      received: x.received as string,
      defect_quantity: x.defect_qty as string,
      defect_rate: pct(Number(x.defect_qty), Number(x.received)),
      ncrs: num(x.ncrs),
    })),
    summary: { suppliers: r.length },
  };
}

async function productionReport(db: Queryable, q: Q, p: Period): Promise<Table> {
  const r = await rows<Record<string, number | string>>(
    db,
    sql`SELECT it.code AS item_code, it.name AS item_name, count(*)::int AS inspections,
          count(*) FILTER (WHERE i.reinspection_of_id IS NULL)::int AS fp_base,
          count(*) FILTER (WHERE i.reinspection_of_id IS NULL AND i.first_pass_result = 'passed')::int AS fp,
          count(*) FILTER (WHERE i.result = 'failed')::int AS failed,
          coalesce(sum(i.sample_size), 0)::int AS inspected,
          (SELECT count(*)::int FROM quality.defect d WHERE d.item_id = i.item_id AND d.status <> 'cancelled'
             AND d.detected_at >= ${p.from}::date AND d.detected_at < ${p.end}::date) AS defects,
          (SELECT coalesce(sum(d.disposition_quantity), 0)::text FROM quality.defect d WHERE d.item_id = i.item_id
             AND d.disposition IN ('rework', 'repair') AND d.detected_at >= ${p.from}::date AND d.detected_at < ${p.end}::date) AS rework,
          (SELECT coalesce(sum(d.disposition_quantity), 0)::text FROM quality.defect d WHERE d.item_id = i.item_id
             AND d.disposition = 'scrap' AND d.detected_at >= ${p.from}::date AND d.detected_at < ${p.end}::date) AS scrap
        FROM quality.inspection i JOIN quality.item_ref it ON it.id = i.item_id
        WHERE ${inspectionFilter(q, p)} AND i.inspection_type IN ('in_process', 'first_article', 'final', 'pre_dispatch')
        GROUP BY it.code, it.name, i.item_id ORDER BY 3 DESC, 1`,
  );
  return {
    columns: [
      'item_code',
      'item_name',
      'inspections',
      'first_pass_yield',
      'failure_rate',
      'defects',
      'dpu',
      'rework_quantity',
      'scrap_quantity',
      'rework_rate',
      'scrap_rate',
    ],
    rows: r.map((x) => ({
      item_code: x.item_code as string,
      item_name: x.item_name as string,
      inspections: num(x.inspections),
      first_pass_yield: pct(num(x.fp), num(x.fp_base)),
      failure_rate: pct(num(x.failed), num(x.inspections)),
      defects: num(x.defects),
      dpu: num(x.inspected) > 0 ? (num(x.defects) / num(x.inspected)).toFixed(4) : null,
      rework_quantity: x.rework as string,
      scrap_quantity: x.scrap as string,
      rework_rate: pct(Number(x.rework), num(x.inspected)),
      scrap_rate: pct(Number(x.scrap), num(x.inspected)),
    })),
    summary: { items: r.length },
  };
}
