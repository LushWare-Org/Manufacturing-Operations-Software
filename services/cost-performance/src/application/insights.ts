/**
 * Insights (plan §12.4): what deserves a look, and why. Two sources:
 *
 *  - detectors: deterministic tests over calculated results of one plant-day (domain/anomaly.ts):
 *      unit_cost_outlier   order cost per unit vs the item's earlier orders (robust z, both sides)
 *      cost_variance       order actual vs standard beyond the policy's variance threshold
 *      oee_drop            machine-day OEE vs the machine's previous 28 days (low side)
 *      downtime_spike      machine-day unplanned stop time vs its previous 28 days (high side)
 *      material_price_jump receipt unit cost vs the item's receipts of the previous 180 days
 *    Each finding has a fingerprint: detecting it again updates it; a finding that no longer holds
 *    when its subject is evaluated again is resolved automatically.
 *  - agents and people: `POST /insights` with rationale, evidence and confidence (agent_observation).
 *
 * Insights never change a cost or a result. People decide on them (acknowledge, dismiss with a reason,
 * resolve); agents may submit but not decide (AGENT_CANNOT_APPROVE). Reading needs cost or
 * performance read rights for the plant, depending on the kind.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateInsightBody,
  DetectInsightsBody,
  INSIGHT_ACTIONS,
  InsightActionBody,
  type CostInsight,
  type DetectInsightsResult,
  type InsightAction,
  type InsightEvidence,
  type InsightKind,
  type InsightListQuery,
  type InsightStatus,
  type SuggestedAction,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { assess, DETECTOR_VERSION, severityOf, type Assessment } from '../domain/anomaly';
import { D, Decimal } from '../domain/money';
import { CostRecord } from '../domain/rules';
import { addDays } from '../domain/time';
import { day, iso, isoOrNull, one, rows, toDate, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  csv,
  cursorWhere,
  dayRange,
  invalid,
  loadPolicy,
  localDay,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  refuseAgent,
  sitesOf,
  siteZone,
  textList,
  touch,
} from './common';
import { commandEnv, type Env } from './events';

export const COST_KINDS: InsightKind[] = [
  'unit_cost_outlier',
  'cost_variance',
  'material_price_jump',
];
export const PERFORMANCE_KINDS: InsightKind[] = ['oee_drop', 'downtime_spike'];

const ACTION_FROM: Record<InsightAction, InsightStatus[]> = {
  acknowledge: ['open'],
  dismiss: ['open', 'acknowledged'],
  resolve: ['open', 'acknowledged'],
};
const ACTION_TO: Record<InsightAction, InsightStatus> = {
  acknowledge: 'acknowledged',
  dismiss: 'dismissed',
  resolve: 'resolved',
};
const actionsOf = (s: InsightStatus): InsightAction[] =>
  INSIGHT_ACTIONS.filter((a) => ACTION_FROM[a].includes(s));

// -- reads ---------------------------------------------------------------------------------------------
interface Row {
  id: string;
  tenant_id: string;
  number: string;
  site_id: string;
  kind: InsightKind;
  source: CostInsight['source'];
  severity: CostInsight['severity'];
  subject_type: CostInsight['subject_type'];
  subject_id: string | null;
  subject_label: string | null;
  title: string;
  rationale: string;
  detected_on: unknown;
  metric: string | null;
  observed: string | null;
  expected: string | null;
  deviation_pct: string | null;
  score: string | null;
  confidence: string | null;
  evidence: InsightEvidence[];
  suggested_action: SuggestedAction | null;
  status: InsightStatus;
  detector_version: string | null;
  created_by: string;
  decided_by: string | null;
  decided_at: unknown;
  decision_reason: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

const SELECT = sql`SELECT i.id, i.tenant_id, i.number, i.site_id, i.kind, i.source, i.severity, i.subject_type,
  i.subject_id,
  CASE i.subject_type
    WHEN 'production_order' THEN (SELECT o.order_number FROM cost_performance.production_order_ref o WHERE o.id = i.subject_id)
    WHEN 'machine' THEN (SELECT m.machine_code || ' · ' || m.name FROM cost_performance.machine_ref m WHERE m.id = i.subject_id)
    WHEN 'item' THEN (SELECT it.code || ' · ' || it.name FROM cost_performance.item_ref it WHERE it.id = i.subject_id)
    ELSE (SELECT s.code || ' · ' || s.name FROM cost_performance.site_ref s WHERE s.id = i.site_id)
  END AS subject_label,
  i.title, i.rationale, i.detected_on, i.metric, i.observed::text, i.expected::text, i.deviation_pct::text,
  i.score::text, i.confidence::text, i.evidence, i.suggested_action, i.status, i.detector_version,
  i.created_by, i.decided_by, i.decided_at, i.decision_reason, i.version, i.created_at, i.updated_at
  FROM cost_performance.cost_insight i`;

const num = (v: string | null) => (v === null ? null : D(v).toFixed());
const view = (r: Row): CostInsight => ({
  id: r.id,
  number: r.number,
  site_id: r.site_id,
  kind: r.kind,
  source: r.source,
  severity: r.severity,
  subject_type: r.subject_type,
  subject_id: r.subject_id,
  subject_label: r.subject_label,
  title: r.title,
  rationale: r.rationale,
  detected_on: day(r.detected_on),
  metric: r.metric,
  observed: num(r.observed),
  expected: num(r.expected),
  deviation_pct: num(r.deviation_pct),
  score: num(r.score),
  confidence: num(r.confidence),
  evidence: r.evidence ?? [],
  suggested_action: r.suggested_action,
  status: r.status,
  allowed_actions: actionsOf(r.status),
  detector_version: r.detector_version,
  created_by: r.created_by,
  decided_by: r.decided_by,
  decided_at: isoOrNull(r.decided_at),
  decision_reason: r.decision_reason,
  version: r.version,
  created_at: iso(r.created_at),
  updated_at: iso(r.updated_at),
});

/** Kinds the caller may read, per plant: cost kinds need cost read, performance kinds performance read. */
function visibility(principal: Principal): SQL {
  const clause = (sites: Set<string> | null, kinds: InsightKind[] | null): SQL => {
    const kindSql = kinds ? sql`i.kind = ANY(${textList(kinds)})` : sql`true`;
    if (sites === null) return kindSql;
    if (sites.size === 0) return sql`false`;
    return sql`(${kindSql} AND i.site_id = ANY(${`{${[...sites].join(',')}}`}::uuid[]))`;
  };
  const cost = sitesOf(principal, P.COST_READ);
  const perf = sitesOf(principal, P.PERFORMANCE_READ);
  return sql`(${clause(cost, [...COST_KINDS, 'agent_observation'])}
    OR ${clause(perf, [...PERFORMANCE_KINDS, 'agent_observation'])})`;
}

export async function listInsights(
  db: Queryable,
  q: z.output<typeof InsightListQuery>,
  principal: Principal,
) {
  const statuses = csv(q.status);
  const kinds = csv(q.kind);
  const list = await rows<Row>(
    db,
    sql`${SELECT} WHERE ${where([
      visibility(principal),
      q.site_id ? sql`i.site_id = ${q.site_id}` : null,
      statuses.length ? sql`i.status = ANY(${textList(statuses)})` : null,
      kinds.length ? sql`i.kind = ANY(${textList(kinds)})` : null,
      cursorWhere(q.cursor, 'i.created_at'),
    ])} ORDER BY i.created_at DESC, i.id DESC LIMIT ${q.limit + 1}`,
  );
  return page(list.map(view), q.limit, (x) => x.created_at);
}

export async function getInsight(db: Queryable, id: string, principal: Principal) {
  const r = await one<Row>(db, sql`${SELECT} WHERE i.id = ${id} AND ${visibility(principal)}`);
  if (!r) throw notFound('INSIGHT_NOT_FOUND', 'Insight not found');
  return view(r);
}

// -- writing a finding -----------------------------------------------------------------------------------
interface Finding {
  siteId: string;
  kind: InsightKind;
  severity: 'error' | 'warning' | 'info';
  subjectType: CostInsight['subject_type'];
  subjectId: string | null;
  title: string;
  rationale: string;
  detectedOn: string;
  metric: string;
  observed: Decimal | null;
  expected: Decimal | null;
  deviationPct: Decimal | null;
  score: Decimal | null;
  evidence: InsightEvidence[];
  action: SuggestedAction | null;
  fingerprint: string;
}

const dec = (v: Decimal | null, places: number) =>
  v === null ? null : v.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed();

/** Insert a new finding or refresh the open one with the same fingerprint. Returns 'new' | 'updated' | null. */
async function upsertFinding(env: Env, f: Finding): Promise<'new' | 'updated' | null> {
  const existing = await one<{ id: string; status: InsightStatus; version: number }>(
    env.tx,
    sql`SELECT id, status, version FROM cost_performance.cost_insight WHERE fingerprint = ${f.fingerprint} FOR UPDATE`,
  );
  const values = {
    observed: dec(f.observed, 6),
    expected: dec(f.expected, 6),
    deviation: dec(f.deviationPct, 4),
    score: dec(f.score, 4),
  };
  if (existing) {
    // a decision stands: a dismissed or resolved finding is not reopened by the same observation
    if (existing.status !== 'open' && existing.status !== 'acknowledged') return null;
    await env.tx.execute(sql`
      UPDATE cost_performance.cost_insight SET severity = ${f.severity}, title = ${f.title}, rationale = ${f.rationale},
        observed = ${values.observed}, expected = ${values.expected}, deviation_pct = ${values.deviation},
        score = ${values.score}, evidence = ${JSON.stringify(f.evidence)}::jsonb,
        suggested_action = ${f.action ? JSON.stringify(f.action) : null}::jsonb,
        detector_version = ${DETECTOR_VERSION}, ${touch(env)}
       WHERE id = ${existing.id}`);
    return 'updated';
  }
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'insight', 'IN-');
  await env.tx.execute(sql`
    INSERT INTO cost_performance.cost_insight (id, tenant_id, site_id, number, kind, source, severity, subject_type,
      subject_id, title, rationale, detected_on, metric, observed, expected, deviation_pct, score, confidence,
      evidence, suggested_action, fingerprint, detector_version, status, version, created_at, updated_at,
      created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${f.siteId}, ${number}, ${f.kind}, 'detector', ${f.severity}, ${f.subjectType},
      ${f.subjectId}, ${f.title}, ${f.rationale}, ${f.detectedOn}, ${f.metric}, ${values.observed},
      ${values.expected}, ${values.deviation}, ${values.score}, NULL, ${JSON.stringify(f.evidence)}::jsonb,
      ${f.action ? JSON.stringify(f.action) : null}::jsonb, ${f.fingerprint}, ${DETECTOR_VERSION}, 'open', 1,
      ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`);
  env.sink(
    CostRecord.of('CostInsight', 'insight', { id, tenant_id: env.tenantId, version: 1 }).event(
      'detected',
      env.now,
      {
        insight_id: id,
        number,
        kind: f.kind,
        severity: f.severity,
        subject_type: f.subjectType,
        subject_id: f.subjectId,
        detected_on: f.detectedOn,
        title: f.title,
      },
      f.siteId,
    ),
  );
  return 'new';
}

/** An evaluated subject without a finding: its open detector insight is resolved. */
async function clearFinding(env: Env, fingerprint: string) {
  await env.tx.execute(sql`
    UPDATE cost_performance.cost_insight SET status = 'resolved', decided_by = ${env.userId}, decided_at = ${env.now},
      decision_reason = 'No longer detected after recalculation', ${touch(env)}
     WHERE fingerprint = ${fingerprint} AND source = 'detector' AND status = 'open'`);
}

const fmtPct = (v: Decimal | null) => (v === null ? 'n/a' : `${v.toDecimalPlaces(1).toFixed(1)} %`);
const fmtNum = (v: Decimal | null, places = 2) =>
  v === null ? 'n/a' : v.toDecimalPlaces(places, Decimal.ROUND_HALF_UP).toFixed(places);
const zText = (a: Assessment) =>
  a.z === null ? 'the history has no spread' : `robust z-score ${fmtNum(a.z, 1)}`;
const hours = (s: Decimal) => `${fmtNum(s.dividedBy(3600), 1)} h`;

// -- detectors -----------------------------------------------------------------------------------------
interface Tally {
  detected: number;
  updated: number;
  byKind: Partial<Record<InsightKind, number>>;
}

async function record(env: Env, tally: Tally, f: Finding) {
  const outcome = await upsertFinding(env, f);
  if (outcome === 'new') {
    tally.detected += 1;
    tally.byKind[f.kind] = (tally.byKind[f.kind] ?? 0) + 1;
  } else if (outcome === 'updated') tally.updated += 1;
}

interface OrderResult {
  order_id: string;
  order_number: string | null;
  item_id: string;
  item_code: string | null;
  currency: string;
  cost_per_unit: string | null;
  actual_total: string | null;
  std_total: string | null;
  variance_vs_standard: string | null;
  finished_good_quantity: string;
  completeness: string;
  activity_to: unknown;
}

async function detectOrders(
  env: Env,
  siteId: string,
  onDay: string,
  range: [number, number],
  thresholdPct: Decimal,
  tally: Tally,
) {
  const orders = await rows<OrderResult>(
    env.tx,
    sql`SELECT r.order_id, o.order_number, r.item_id, it.code AS item_code, r.currency, r.cost_per_unit::text,
          r.actual_total::text, r.std_total::text, r.variance_vs_standard::text,
          r.finished_good_quantity::text, r.completeness, r.activity_to
          FROM cost_performance.production_cost_result r
          LEFT JOIN cost_performance.production_order_ref o ON o.id = r.order_id
          LEFT JOIN cost_performance.item_ref it ON it.id = r.item_id
         WHERE r.site_id = ${siteId} AND r.is_current AND r.completeness <> 'incomplete'
           AND r.activity_to >= ${new Date(range[0])} AND r.activity_to < ${new Date(range[1])}
         LIMIT 2000`,
  );
  for (const o of orders) {
    const label = o.order_number ?? o.order_id;
    const href = `/cost-performance/production-costs/${o.order_id}`;
    // unit cost against the item's earlier orders
    const fpUnit = `unit_cost_outlier:${o.order_id}`;
    if (o.cost_per_unit !== null && D(o.finished_good_quantity).gt(0)) {
      const history = await rows<{ cost_per_unit: string }>(
        env.tx,
        sql`SELECT cost_per_unit::text FROM cost_performance.production_cost_result
             WHERE site_id = ${siteId} AND is_current AND item_id = ${o.item_id} AND order_id <> ${o.order_id}
               AND completeness <> 'incomplete' AND cost_per_unit IS NOT NULL AND currency = ${o.currency}
               AND activity_to >= ${new Date(range[0] - 180 * 86_400_000)} AND activity_to < ${toDate(o.activity_to)}
             ORDER BY activity_to DESC LIMIT 200`,
      );
      const values = history.map((h) => D(h.cost_per_unit));
      const a = assess(D(o.cost_per_unit), values, {
        minSamples: 5,
        direction: 'both',
        minPct: D(15),
      });
      if (a.flagged) {
        const high = a.observed.gt(a.median!);
        const lo = Decimal.min(...values);
        const hi = Decimal.max(...values);
        await record(env, tally, {
          siteId,
          kind: 'unit_cost_outlier',
          severity: severityOf(a),
          subjectType: 'production_order',
          subjectId: o.order_id,
          title: `${label}: cost per unit ${high ? 'far above' : 'far below'} earlier orders of ${o.item_code ?? 'the item'}`,
          rationale:
            `Cost per unit ${fmtNum(a.observed)} ${o.currency} is ${fmtPct(a.deviationPct)} from the median ` +
            `${fmtNum(a.median)} of ${a.n} earlier orders of the item in the last 180 days (${zText(a)}). ` +
            (high
              ? 'Check material usage, labor and machine time against the routing, and late postings.'
              : 'An unusually low cost often means missing source data (issues not posted, time not reported).'),
          detectedOn: onDay,
          metric: 'cost_per_unit',
          observed: a.observed,
          expected: a.median,
          deviationPct: a.deviationPct,
          score: a.z,
          evidence: [
            { label: 'Order', value: label, ref_type: 'production_order', ref_id: o.order_id },
            { label: 'Cost per unit', value: `${fmtNum(a.observed)} ${o.currency}` },
            {
              label: 'Median of earlier orders',
              value: `${fmtNum(a.median)} ${o.currency} (n = ${a.n})`,
            },
            {
              label: 'Range of earlier orders',
              value: `${fmtNum(lo)} – ${fmtNum(hi)} ${o.currency}`,
            },
            { label: 'Completeness', value: o.completeness },
          ],
          action: { label: 'Open the cost breakdown', href },
          fingerprint: fpUnit,
        });
      } else if (a.n >= 5) await clearFinding(env, fpUnit);
    }
    // actual vs standard beyond the policy threshold
    const fpVar = `cost_variance:${o.order_id}`;
    if (o.std_total !== null && o.actual_total !== null && D(o.std_total).gt(0)) {
      const variance = D(o.actual_total).minus(o.std_total);
      const pct = variance.dividedBy(o.std_total).times(100);
      if (pct.abs().gte(thresholdPct)) {
        await record(env, tally, {
          siteId,
          kind: 'cost_variance',
          severity: pct.abs().gte(thresholdPct.times(2)) ? 'warning' : 'info',
          subjectType: 'production_order',
          subjectId: o.order_id,
          title: `${label}: ${variance.gt(0) ? 'over' : 'under'} standard by ${fmtPct(pct.abs())}`,
          rationale:
            `Actual cost ${fmtNum(D(o.actual_total))} ${o.currency} against a standard of ` +
            `${fmtNum(D(o.std_total))} ${o.currency} for the good quantity: a variance of ` +
            `${fmtNum(variance)} ${o.currency} (${fmtPct(pct)}), beyond the policy threshold of ` +
            `${fmtPct(thresholdPct)}. The component variances show where it comes from.`,
          detectedOn: onDay,
          metric: 'variance_vs_standard',
          observed: D(o.actual_total),
          expected: D(o.std_total),
          deviationPct: pct,
          score: null,
          evidence: [
            { label: 'Order', value: label, ref_type: 'production_order', ref_id: o.order_id },
            { label: 'Actual total', value: `${fmtNum(D(o.actual_total))} ${o.currency}` },
            { label: 'Standard total', value: `${fmtNum(D(o.std_total))} ${o.currency}` },
            { label: 'Threshold', value: fmtPct(thresholdPct) },
          ],
          action: { label: 'Open the variances', href },
          fingerprint: fpVar,
        });
      } else await clearFinding(env, fpVar);
    }
  }
}

interface MachineDay {
  machine_id: string;
  machine_code: string;
  oee: string | null;
  unplanned_stop_s: string;
  downtime_events: number;
  bucket_start: unknown;
}

async function detectMachines(
  env: Env,
  siteId: string,
  onDay: string,
  range: [number, number],
  tally: Tally,
) {
  const days = await rows<MachineDay>(
    env.tx,
    sql`SELECT r.machine_id, m.machine_code, r.oee::text, r.unplanned_stop_s::text, r.downtime_events, r.bucket_start
          FROM cost_performance.machine_period_result r
          JOIN cost_performance.machine_ref m ON m.id = r.machine_id
         WHERE r.site_id = ${siteId} AND r.is_current AND r.bucket = 'day' AND r.completeness <> 'incomplete'
           AND r.bucket_start >= ${new Date(range[0])} AND r.bucket_start < ${new Date(range[1])}`,
  );
  for (const m of days) {
    const history = await rows<{ oee: string | null; unplanned_stop_s: string }>(
      env.tx,
      sql`SELECT oee::text, unplanned_stop_s::text FROM cost_performance.machine_period_result
           WHERE machine_id = ${m.machine_id} AND is_current AND bucket = 'day' AND completeness <> 'incomplete'
             AND bucket_start >= ${new Date(range[0] - 28 * 86_400_000)} AND bucket_start < ${new Date(range[0])}`,
    );
    const href = `/cost-performance/machines/${m.machine_id}`;
    const fpOee = `oee_drop:${m.machine_id}:${onDay}`;
    if (m.oee !== null) {
      const values = history.filter((h) => h.oee !== null).map((h) => D(h.oee));
      const a = assess(D(m.oee), values, {
        minSamples: 7,
        direction: 'low',
        minAbsolute: D('0.10'),
      });
      if (a.flagged) {
        await record(env, tally, {
          siteId,
          kind: 'oee_drop',
          severity: severityOf(a),
          subjectType: 'machine',
          subjectId: m.machine_id,
          title: `${m.machine_code}: OEE dropped to ${fmtPct(a.observed.times(100))} on ${onDay}`,
          rationale:
            `OEE ${fmtPct(a.observed.times(100))} against a median of ${fmtPct(a.median!.times(100))} over the ` +
            `machine's previous ${a.n} days (${zText(a)}). The availability, performance and quality ` +
            `factors and the loss breakdown of the day show which one fell.`,
          detectedOn: onDay,
          metric: 'oee',
          observed: a.observed,
          expected: a.median,
          deviationPct: a.deviationPct,
          score: a.z,
          evidence: [
            { label: 'Machine', value: m.machine_code, ref_type: 'machine', ref_id: m.machine_id },
            { label: 'OEE on the day', value: fmtPct(a.observed.times(100)) },
            {
              label: 'Median, previous days',
              value: `${fmtPct(a.median!.times(100))} (n = ${a.n})`,
            },
            { label: 'Downtime incidents', value: String(m.downtime_events) },
          ],
          action: { label: 'Open the machine', href },
          fingerprint: fpOee,
        });
      } else if (a.n >= 7) await clearFinding(env, fpOee);
    }
    const fpDown = `downtime_spike:${m.machine_id}:${onDay}`;
    const values = history.map((h) => D(h.unplanned_stop_s));
    const a = assess(D(m.unplanned_stop_s), values, {
      minSamples: 7,
      direction: 'high',
      minAbsolute: D(1800),
    });
    if (a.flagged) {
      await record(env, tally, {
        siteId,
        kind: 'downtime_spike',
        severity: severityOf(a),
        subjectType: 'machine',
        subjectId: m.machine_id,
        title: `${m.machine_code}: ${hours(a.observed)} of unplanned stops on ${onDay}`,
        rationale:
          `Unplanned stop time ${hours(a.observed)} against a median of ${hours(a.median!)} over the ` +
          `machine's previous ${a.n} days (${zText(a)}). The downtime register lists the incidents ` +
          `and their reasons.`,
        detectedOn: onDay,
        metric: 'unplanned_stop_s',
        observed: a.observed,
        expected: a.median,
        deviationPct: a.deviationPct,
        score: a.z,
        evidence: [
          { label: 'Machine', value: m.machine_code, ref_type: 'machine', ref_id: m.machine_id },
          { label: 'Unplanned stops on the day', value: hours(a.observed) },
          { label: 'Median, previous days', value: `${hours(a.median!)} (n = ${a.n})` },
          { label: 'Downtime incidents', value: String(m.downtime_events) },
        ],
        action: { label: 'Open the downtime register', href: '/cost-performance/downtime' },
        fingerprint: fpDown,
      });
    } else if (a.n >= 7) await clearFinding(env, fpDown);
  }
}

async function detectPrices(
  env: Env,
  siteId: string,
  onDay: string,
  range: [number, number],
  tally: Tally,
) {
  const items = await rows<{
    item_id: string;
    item_code: string | null;
    qty: string;
    value: string;
  }>(
    env.tx,
    sql`SELECT p.item_id, it.code AS item_code, sum(p.quantity)::text AS qty,
          sum(p.quantity * p.unit_cost)::text AS value
          FROM cost_performance.material_price_point p
          LEFT JOIN cost_performance.item_ref it ON it.id = p.item_id
         WHERE p.site_id = ${siteId} AND p.source = 'receipt' AND p.quantity > 0
           AND p.occurred_at >= ${new Date(range[0])} AND p.occurred_at < ${new Date(range[1])}
         GROUP BY p.item_id, it.code`,
  );
  for (const i of items) {
    const unit = D(i.value).dividedBy(i.qty);
    const history = await rows<{ unit_cost: string }>(
      env.tx,
      sql`SELECT unit_cost::text FROM cost_performance.material_price_point
           WHERE site_id = ${siteId} AND item_id = ${i.item_id} AND source = 'receipt' AND quantity > 0
             AND occurred_at >= ${new Date(range[0] - 180 * 86_400_000)} AND occurred_at < ${new Date(range[0])}
           ORDER BY occurred_at DESC LIMIT 200`,
    );
    const a = assess(
      unit,
      history.map((h) => D(h.unit_cost)),
      { minSamples: 5, direction: 'both', minPct: D(20) },
    );
    if (!a.flagged) continue;
    const code = i.item_code ?? i.item_id;
    await record(env, tally, {
      siteId,
      kind: 'material_price_jump',
      severity: severityOf(a),
      subjectType: 'item',
      subjectId: i.item_id,
      title: `${code}: received at ${fmtPct(a.deviationPct)} from its usual price`,
      rationale:
        `Receipts on ${onDay} averaged ${fmtNum(unit, 4)} per unit against a median of ` +
        `${fmtNum(a.median, 4)} over ${a.n} receipts in the previous 180 days (${zText(a)}). ` +
        `Orders issuing this material will carry the new valuation.`,
      detectedOn: onDay,
      metric: 'unit_cost',
      observed: unit,
      expected: a.median,
      deviationPct: a.deviationPct,
      score: a.z,
      evidence: [
        { label: 'Item', value: code, ref_type: 'item', ref_id: i.item_id },
        { label: 'Received quantity', value: D(i.qty).toFixed() },
        { label: 'Average unit cost', value: fmtNum(unit, 4) },
        { label: 'Median, previous receipts', value: `${fmtNum(a.median, 4)} (n = ${a.n})` },
      ],
      action: { label: 'Open material costs', href: '/cost-performance/materials' },
      fingerprint: `material_price_jump:${siteId}:${i.item_id}:${onDay}`,
    });
  }
}

/** Every detector over one plant-day; records that the day was evaluated. */
export async function detectPlantDay(env: Env, siteId: string, onDay: string): Promise<Tally> {
  const tz = await siteZone(env.tx, siteId);
  const range = dayRange(onDay, onDay, tz);
  const policy = await loadPolicy(env.tx);
  const tally: Tally = { detected: 0, updated: 0, byKind: {} };
  await detectOrders(env, siteId, onDay, range, D(policy.variance_threshold_pct), tally);
  await detectMachines(env, siteId, onDay, range, tally);
  await detectPrices(env, siteId, onDay, range, tally);
  await env.tx.execute(sql`
    INSERT INTO cost_performance.insight_detection (tenant_id, site_id, day, detector_version, detected, evaluated_at)
    VALUES (${env.tenantId}, ${siteId}, ${onDay}, ${DETECTOR_VERSION}, ${tally.detected}, ${env.now})
    ON CONFLICT (tenant_id, site_id, day) DO UPDATE SET detector_version = excluded.detector_version,
      detected = cost_performance.insight_detection.detected + excluded.detected, evaluated_at = excluded.evaluated_at`);
  return tally;
}

/** The job: yesterday (plant-local) of every plant not yet evaluated. */
export async function detectDue(env: Env): Promise<number> {
  const sites = await rows<{ id: string; time_zone: string | null }>(
    env.tx,
    sql`SELECT id, time_zone FROM cost_performance.site_ref WHERE status = 'active'`,
  );
  let found = 0;
  for (const s of sites) {
    const yesterday = addDays(localDay(env.now, s.time_zone ?? 'UTC'), -1);
    const done = await one(
      env.tx,
      sql`SELECT 1 FROM cost_performance.insight_detection WHERE site_id = ${s.id} AND day = ${yesterday}`,
    );
    if (done) continue;
    found += (await detectPlantDay(env, s.id, yesterday)).detected;
  }
  return found;
}

// -- commands --------------------------------------------------------------------------------------------
export const DetectInsights = defineCommand({
  type: 'cost_performance.DetectInsights.v1',
  permission: null,
  schema: DetectInsightsBody,
  async handle(b, ctx): Promise<DetectInsightsResult> {
    const env = commandEnv(ctx);
    const all = await rows<{ id: string; time_zone: string | null }>(
      ctx.tx,
      sql`SELECT id, time_zone FROM cost_performance.site_ref
           WHERE status = 'active' ${b.site_id ? sql`AND id = ${b.site_id}` : sql``}`,
    );
    if (b.site_id && all.length === 0)
      throw invalid('SITE_NOT_FOUND', 'Plant not found', 'site_id');
    const sites = all.filter((s) => ctx.principal.can(P.CALCULATION_RUN, s.id));
    if (b.site_id) authorize(ctx.principal, P.CALCULATION_RUN, b.site_id);
    const result: DetectInsightsResult = {
      evaluated_on: b.on ?? addDays(localDay(ctx.now, all[0]?.time_zone ?? 'UTC'), -1),
      sites: sites.length,
      detected: 0,
      updated: 0,
      by_kind: {},
    };
    for (const s of sites) {
      const onDay = b.on ?? addDays(localDay(ctx.now, s.time_zone ?? 'UTC'), -1);
      const t = await detectPlantDay(env, s.id, onDay);
      result.detected += t.detected;
      result.updated += t.updated;
      for (const [k, v] of Object.entries(t.byKind)) {
        result.by_kind[k as InsightKind] = (result.by_kind[k as InsightKind] ?? 0) + v;
      }
    }
    return result;
  },
});

/** An observation by an agent or a person, with its evidence: proposed, not decided. */
export const CreateInsight = defineCommand({
  type: 'cost_performance.CreateInsight.v1',
  permission: null,
  schema: CreateInsightBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CALCULATION_RUN, b.site_id);
    const site = await one(
      ctx.tx,
      sql`SELECT 1 FROM cost_performance.site_ref WHERE id = ${b.site_id}`,
    );
    if (!site) throw invalid('SITE_NOT_FOUND', 'Plant not found', 'site_id');
    if (b.subject_type !== 'site' && !b.subject_id) {
      throw invalid('SUBJECT_REQUIRED', 'The subject id is required', 'subject_id');
    }
    const table: Record<string, string> = {
      production_order: 'production_order_ref',
      machine: 'machine_ref',
      item: 'item_ref',
    };
    if (b.subject_type !== 'site') {
      const known = await one(
        ctx.tx,
        sql`SELECT 1 FROM ${sql.raw(`cost_performance.${table[b.subject_type]}`)} WHERE id = ${b.subject_id}`,
      );
      if (!known) throw invalid('SUBJECT_NOT_FOUND', 'The subject was not found', 'subject_id');
    }
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'insight', 'IN-');
    const source = ctx.principal.kind === 'agent' ? 'agent' : 'user';
    const tz = await siteZone(ctx.tx, b.site_id);
    await ctx.tx.execute(sql`
      INSERT INTO cost_performance.cost_insight (id, tenant_id, site_id, number, kind, source, severity, subject_type,
        subject_id, title, rationale, detected_on, confidence, evidence, suggested_action, status, version,
        created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, 'agent_observation', ${source}, ${b.severity},
        ${b.subject_type}, ${b.subject_type === 'site' ? null : b.subject_id}, ${b.title}, ${b.rationale},
        ${localDay(ctx.now, tz)}, ${b.confidence ?? null}, ${JSON.stringify(b.evidence)}::jsonb,
        ${b.suggested_action ? JSON.stringify(b.suggested_action) : null}::jsonb, 'open', 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    ctx.track(
      CostRecord.of('CostInsight', 'insight', { id, tenant_id: ctx.tenantId, version: 1 }).event(
        'submitted',
        ctx.now,
        { insight_id: id, number, source, subject_type: b.subject_type, title: b.title },
        b.site_id,
      ),
    );
    ctx.audit({
      resourceType: 'cost_insight',
      resourceId: id,
      changes: { title: { from: null, to: b.title } },
    });
    return getInsight(ctx.tx, id, ctx.principal);
  },
});

export const InsightActionCommand = defineCommand({
  type: 'cost_performance.InsightAction.v1',
  permission: null,
  schema: InsightActionBody.extend({ id: z.string().uuid(), action: z.enum(INSIGHT_ACTIONS) }),
  async handle(b, ctx) {
    const r = await one<Row>(ctx.tx, sql`${SELECT} WHERE i.id = ${b.id}`);
    if (!r) throw notFound('INSIGHT_NOT_FOUND', 'Insight not found');
    authorize(ctx.principal, P.CALCULATION_RUN, r.site_id);
    refuseAgent(ctx.principal);
    checkVersion(ctx, r.version, 'The insight');
    if (!ACTION_FROM[b.action].includes(r.status)) {
      throw conflict(
        'INVALID_STATE_TRANSITION',
        `An insight that is ${r.status} cannot be ${b.action}d`,
      );
    }
    const reason = b.reason?.trim() || null;
    if (b.action === 'dismiss' && !reason) {
      throw invalid('REASON_REQUIRED', 'Dismissing needs a reason', 'reason');
    }
    const to = ACTION_TO[b.action];
    const env = commandEnv(ctx);
    await ctx.tx.execute(sql`
      UPDATE cost_performance.cost_insight SET status = ${to}, decided_by = ${ctx.principal.id},
        decided_at = ${ctx.now}, decision_reason = ${reason}, ${touch(env)}
       WHERE id = ${r.id}`);
    ctx.track(
      CostRecord.of('CostInsight', 'insight', {
        id: r.id,
        tenant_id: ctx.tenantId,
        version: r.version,
      }).transition(b.action, r.status, to, ctx.now, reason),
    );
    ctx.audit({
      resourceType: 'cost_insight',
      resourceId: r.id,
      changes: { status: { from: r.status, to } },
    });
    return getInsight(ctx.tx, r.id, ctx.principal);
  },
});
