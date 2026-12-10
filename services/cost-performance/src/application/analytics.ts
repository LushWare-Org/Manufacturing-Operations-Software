/**
 * Analytics over stored results (plan §6.11, §10): dashboard, cost by product / operation, trends,
 * material and labor analysis, maintenance and quality cost, KPI values. Reads only current
 * results and facts; never recalculates. Unknown values stay null (rule 3).
 */
import { sql } from 'drizzle-orm';
import type {
  Completeness,
  CostGroupRow,
  CostPerformanceDashboard,
  CostTrendPoint,
  CpKpiValue,
  LaborCostRow,
  MaintenanceCostAnalysis,
  MaterialCostRow,
  PricePoint,
  QualityCostAnalysis,
  Ref,
} from '@mom/contracts';
import type { Principal, Queryable } from '@mom/service-kit';
import { amount, convert, D, type Decimal, div, ZERO } from '../domain/money';
import { addDays, buckets } from '../domain/time';
import { day, iso, one, rows, toDate, uuidArray, where } from '../infrastructure/sql';
import { dayRange, localDay, loadPolicy, PERMISSIONS as P, refs, siteZone } from './common';
import { downtimeAnalysis, openDowntimeCount } from './downtime';
import { aggregate, machinePerformanceList, periodRows } from './machine-performance';
import { RESULT_COLUMNS, RESULT_FROM, summaries } from './order-costs';
import { loadFx } from './rates';

export interface RangeQuery {
  site_id?: string;
  from?: string;
  to?: string;
  item_id?: string;
}

const pct = (a: Decimal | null, b: Decimal | null, dp = 2) => {
  const v = div(a, b);
  return v === null ? null : v.times(100).toDecimalPlaces(dp).toFixed();
};
const money = (v: Decimal | null) => (v === null ? null : amount(v).toFixed());
const sumOf = <T>(list: readonly T[], f: (t: T) => string | null) =>
  list.reduce((s, x) => {
    const v = f(x);
    return v === null ? s : s.plus(v);
  }, ZERO);
const knownCount = <T>(list: readonly T[], f: (t: T) => string | null) =>
  list.filter((x) => f(x) !== null).length;

async function range(db: Queryable, q: RangeQuery, now: Date) {
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const to = q.to ?? localDay(now, tz);
  const from = q.from ?? addDays(to, -29);
  const [a, b] = dayRange(from, to, tz);
  return { tz, from, to, start: new Date(a), end: new Date(b) };
}

type ResultRow = Parameters<typeof summaries>[1][number];

/** Current order results whose activity ends inside the range (orders "of" the period). */
async function results(db: Queryable, q: RangeQuery, now: Date) {
  const r = await range(db, q, now);
  const list = await rows<ResultRow>(
    db,
    sql`SELECT ${RESULT_COLUMNS} FROM ${RESULT_FROM}
        WHERE ${where([
          sql`r.is_current`,
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          q.item_id ? sql`r.item_id = ${q.item_id}` : null,
          sql`r.activity_to >= ${r.start} AND r.activity_to < ${r.end}`,
        ])}
        ORDER BY r.activity_to LIMIT 20000`,
  );
  return { ...r, list };
}

async function maintenanceRows(db: Queryable, q: RangeQuery, start: Date, end: Date) {
  return rows<{
    work_order_id: string;
    machine_id: string | null;
    component: string;
    amount: string;
    currency: string;
    incurred_at: unknown;
    category: string | null;
  }>(
    db,
    sql`SELECT f.work_order_id, f.machine_id, f.component, f.amount::text, f.currency, f.incurred_at, w.category
          FROM cost_performance.maintenance_cost_fact f
          LEFT JOIN cost_performance.maintenance_work_order_ref w ON w.id = f.work_order_id
         WHERE ${where([q.site_id ? sql`f.site_id = ${q.site_id}` : null])}
           AND f.incurred_at >= ${start} AND f.incurred_at < ${end}`,
  );
}

// -- dashboard -----------------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<CostPerformanceDashboard> {
  const policy = await loadPolicy(db);
  const { list, from, to, start, end } = await results(db, q, now);
  const views = await summaries(db, list);
  const total = sumOf(list, (r) => r.actual_total);
  const good = sumOf(list, (r) => r.finished_good_quantity);
  const withStd = list.filter((r) => r.std_total !== null && r.actual_total !== null);
  const stdTotal = withStd.length ? sumOf(withStd, (r) => r.std_total) : null;
  const variance = withStd.length ? sumOf(withStd, (r) => r.actual_total).minus(stdTotal!) : null;
  const withPlan = list.filter((r) => r.planned_total !== null);
  const components = ['material', 'labor', 'machine', 'overhead', 'adjustment'] as const;
  const comp = components.map((c) => {
    const v = sumOf(
      list,
      (r) => (r as unknown as Record<string, string | null>)[`actual_${c}`] ?? null,
    );
    return {
      component: c,
      amount: amount(v).toFixed(),
      share_pct: pct(v, total.isZero() ? null : total, 1),
    };
  });
  const fx = await loadFx(db);
  let maint = ZERO;
  for (const m of await maintenanceRows(db, q, start, end)) {
    const v = convert(D(m.amount), m.currency, policy.base_currency, day(m.incurred_at), fx);
    if (v !== null) maint = maint.plus(v);
  }
  const scrap = sumOf(list, (r) => r.scrap_loss);
  const rework = sumOf(list, (r) => r.rework_estimated);
  const perf = await periodRows(db, { site_id: q.site_id, from, to, bucket: 'day' }, now);
  const a = aggregate(perf);
  const down = await downtimeAnalysis(db, { site_id: q.site_id, from, to, limit: 50 }, now);
  const issues = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM cost_performance.data_quality_issue
         WHERE status = 'open' ${q.site_id ? sql`AND site_id = ${q.site_id}` : sql``}`,
  );
  const machines = await machinePerformanceList(
    db,
    { site_id: q.site_id, from, to, bucket: 'day', group: 'day' },
    now,
  );
  const byTotal = [...views].sort((x, y) => D(y.actual.total ?? 0).comparedTo(x.actual.total ?? 0));
  const byVariance = views
    .filter((v) => v.variance_vs_standard !== null)
    .sort((x, y) => D(y.variance_vs_standard!).abs().comparedTo(D(x.variance_vs_standard!).abs()));
  const { complete: _c, operating_cost: _o, energy_kwh: _e, ...figures } = a;
  void figures;
  return {
    currency: policy.base_currency,
    from,
    to,
    orders: list.length,
    complete_orders: list.filter((r) => r.completeness === 'complete').length,
    total_cost: amount(total).toFixed(),
    good_quantity: good.toFixed(),
    cost_per_unit: good.gt(0) ? amount(total.dividedBy(good)).toFixed() : null,
    standard_total: money(stdTotal),
    variance_vs_standard: money(variance),
    planned_total: withPlan.length
      ? amount(sumOf(withPlan, (r) => r.planned_total)).toFixed()
      : null,
    component_share: comp,
    maintenance_cost: amount(maint).toFixed(),
    scrap_loss: amount(scrap).toFixed(),
    rework_estimated: amount(rework).toFixed(),
    copq: amount(scrap.plus(rework)).toFixed(),
    oee: {
      availability: a.availability,
      performance: a.performance,
      quality: a.quality,
      oee: a.oee,
      utilization: a.utilization,
      calendar_utilization: a.calendar_utilization,
      total_count: a.total_count,
      good_count: a.good_count,
      scrap_count: a.scrap_count,
      rework_count: a.rework_count,
      ideal_s: a.ideal_s,
      suspect: a.suspect,
      completeness: a.completeness,
    },
    downtime_s: down.total_s,
    unplanned_downtime_s: down.unplanned_s,
    open_downtime: await openDowntimeCount(db, q.site_id),
    open_issues: Number(issues?.n ?? 0),
    highest_cost_orders: byTotal.slice(0, 5),
    largest_variances: byVariance.slice(0, 5),
    highest_cost_machines: machines
      .filter((m) => m.operating_cost !== null || m.maintenance_cost !== null)
      .sort((x, y) =>
        D(y.operating_cost ?? 0)
          .plus(y.maintenance_cost ?? 0)
          .comparedTo(D(x.operating_cost ?? 0).plus(x.maintenance_cost ?? 0)),
      )
      .slice(0, 5)
      .map((m) => ({
        machine: m.machine,
        operating_cost: m.operating_cost ?? '0',
        maintenance_cost: m.maintenance_cost ?? '0',
      })),
    lowest_oee_machines: machines
      .filter((m) => m.oee !== null)
      .sort((x, y) => D(x.oee!).comparedTo(y.oee!))
      .slice(0, 5)
      .map((m) => ({ machine: m.machine, oee: m.oee, availability: m.availability })),
  };
}

// -- cost groups and trends ----------------------------------------------------------------------------
function groupRow(key: string, label: string, list: ResultRow[]): CostGroupRow {
  const total = sumOf(list, (r) => r.actual_total);
  const qty = sumOf(list, (r) => r.finished_good_quantity);
  const withStd = list.filter((r) => r.std_total !== null && r.actual_total !== null);
  const std = withStd.length ? sumOf(withStd, (r) => r.std_total) : null;
  const c = (k: string) =>
    amount(
      sumOf(list, (r) => (r as unknown as Record<string, string | null>)[`actual_${k}`] ?? null),
    ).toFixed();
  return {
    key,
    label,
    orders: list.length,
    quantity: qty.toFixed(),
    material: c('material'),
    labor: c('labor'),
    machine: c('machine'),
    overhead: c('overhead'),
    adjustment: c('adjustment'),
    total: amount(total).toFixed(),
    cost_per_unit: qty.gt(0) ? amount(total.dividedBy(qty)).toFixed() : null,
    standard_total: money(std),
    variance:
      std === null ? null : amount(sumOf(withStd, (r) => r.actual_total).minus(std)).toFixed(),
  };
}

export async function costByProduct(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<CostGroupRow[]> {
  const { list } = await results(db, q, now);
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  const by = new Map<string, ResultRow[]>();
  for (const r of list) by.set(r.item_id, [...(by.get(r.item_id) ?? []), r]);
  return [...by.entries()]
    .map(([id, rs]) => {
      const i = item(id);
      return groupRow(id, i ? `${i.code} ${i.name}` : id, rs);
    })
    .sort((a, b) => D(b.total).comparedTo(a.total));
}

export async function costByOperation(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<CostGroupRow[]> {
  const { list } = await results(db, q, now);
  if (list.length === 0) return [];
  const lines = await rows<{
    operation_code: string | null;
    component: string;
    amount: string | null;
    orders: number;
  }>(
    db,
    sql`SELECT operation_code, component, sum(amount)::text AS amount, count(DISTINCT order_id)::int AS orders
          FROM cost_performance.cost_line
         WHERE result_id = ANY(${uuidArray(list.map((r) => r.id as unknown as string))})
           AND cost_type = 'actual' AND NOT is_analysis AND component IN ('labor', 'machine')
         GROUP BY operation_code, component`,
  );
  const by = new Map<string, { labor: Decimal; machine: Decimal; orders: number }>();
  for (const l of lines) {
    const k = l.operation_code ?? '(no operation)';
    const g = by.get(k) ?? { labor: ZERO, machine: ZERO, orders: 0 };
    if (l.component === 'labor') g.labor = g.labor.plus(D(l.amount ?? 0));
    else g.machine = g.machine.plus(D(l.amount ?? 0));
    g.orders = Math.max(g.orders, l.orders);
    by.set(k, g);
  }
  return [...by.entries()]
    .map(([k, g]) => ({
      key: k,
      label: k,
      orders: g.orders,
      quantity: '0',
      material: '0',
      labor: amount(g.labor).toFixed(),
      machine: amount(g.machine).toFixed(),
      overhead: '0',
      adjustment: '0',
      total: amount(g.labor.plus(g.machine)).toFixed(),
      cost_per_unit: null,
      standard_total: null,
      variance: null,
    }))
    .sort((a, b) => D(b.total).comparedTo(a.total));
}

export async function costTrend(
  db: Queryable,
  q: RangeQuery & { group?: 'day' | 'week' | 'month' },
  now: Date,
): Promise<CostTrendPoint[]> {
  const { list, from, to, tz } = await results(db, q, now);
  return buckets(from, to, q.group ?? 'week', tz).map((b) => {
    const inside = list.filter((r) => {
      const t = toDate(r.activity_to).getTime();
      return t >= b.start && t < b.end;
    });
    const g = groupRow(b.label, b.label, inside);
    return {
      period: b.label,
      orders: g.orders,
      total: g.total,
      material: g.material,
      labor: g.labor,
      machine: g.machine,
      overhead: g.overhead,
      good_quantity: g.quantity,
      cost_per_unit: g.cost_per_unit,
    };
  });
}

// -- material --------------------------------------------------------------------------------------------
export async function materialCosts(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<MaterialCostRow[]> {
  const { list } = await results(db, { ...q, item_id: undefined }, now);
  if (list.length === 0) return [];
  const lines = await rows<{
    item_id: string;
    uom: string | null;
    quantity: string;
    cost: string | null;
    unknown: number;
    orders: number;
  }>(
    db,
    sql`SELECT item_id, max(uom) AS uom, sum(quantity)::text AS quantity, sum(amount)::text AS cost,
          count(*) FILTER (WHERE amount IS NULL)::int AS unknown, count(DISTINCT order_id)::int AS orders
        FROM cost_performance.cost_line
        WHERE result_id = ANY(${uuidArray(list.map((r) => r.id as unknown as string))}) AND component = 'material'
          ${q.item_id ? sql`AND item_id = ${q.item_id}` : sql``}
        GROUP BY item_id`,
  );
  const variances = new Map<
    string,
    { price: Decimal | null; usage: Decimal | null; std: string | null }
  >();
  for (const r of list) {
    for (const v of r.material_variances) {
      const g = variances.get(v.item_id) ?? { price: ZERO, usage: ZERO, std: null };
      g.price =
        g.price === null || v.price_variance === null ? null : g.price.plus(v.price_variance);
      g.usage =
        g.usage === null || v.usage_variance === null ? null : g.usage.plus(v.usage_variance);
      g.std = v.standard_price ?? g.std;
      variances.set(v.item_id, g);
    }
  }
  const total = sumOf(lines, (l) => l.cost);
  const item = await refs(
    db,
    'item_ref',
    lines.map((l) => l.item_id),
  );
  return lines
    .map((l) => {
      const cost = l.unknown > 0 || l.cost === null ? null : D(l.cost);
      const v = variances.get(l.item_id);
      return {
        item: item(l.item_id) as Ref,
        orders: l.orders,
        quantity: D(l.quantity).toFixed(),
        uom: l.uom,
        cost: money(cost),
        average_unit_cost:
          cost && D(l.quantity).gt(0)
            ? cost.dividedBy(l.quantity).toDecimalPlaces(6).toFixed()
            : null,
        standard_price: v?.std ?? null,
        price_variance: money(v?.price ?? null),
        usage_variance: money(v?.usage ?? null),
        share_pct: cost ? pct(cost, total.isZero() ? null : total, 1) : null,
      };
    })
    .sort((a, b) => D(b.cost ?? 0).comparedTo(a.cost ?? 0));
}

export async function priceHistory(
  db: Queryable,
  itemId: string,
  q: RangeQuery,
  now: Date,
): Promise<PricePoint[]> {
  const r = await range(
    db,
    { ...q, from: q.from ?? addDays(q.to ?? localDay(now, 'UTC'), -179) },
    now,
  );
  const list = await rows<{
    occurred_at: unknown;
    source: PricePoint['source'];
    unit_cost: string;
    quantity: string;
    movement_number: string | null;
  }>(
    db,
    sql`SELECT occurred_at, source, unit_cost::text, quantity::text, movement_number
          FROM cost_performance.material_price_point
         WHERE item_id = ${itemId} ${q.site_id ? sql`AND site_id = ${q.site_id}` : sql``}
           AND occurred_at >= ${r.start} AND occurred_at < ${r.end}
         ORDER BY occurred_at LIMIT 2000`,
  );
  return list.map((p) => ({
    occurred_at: iso(p.occurred_at),
    source: p.source,
    unit_cost: D(p.unit_cost).toFixed(),
    quantity: D(p.quantity).toFixed(),
    movement_number: p.movement_number,
  }));
}

// -- labor ------------------------------------------------------------------------------------------------
export async function laborCosts(
  db: Queryable,
  q: RangeQuery & { by?: 'operation' | 'employee' | 'product' },
  now: Date,
  principal: Principal,
): Promise<LaborCostRow[]> {
  const { list } = await results(db, q, now);
  if (list.length === 0) return [];
  const by =
    q.by === 'employee' && list.every((r) => principal.can(P.COMPENSATION_VIEW, r.site_id))
      ? 'employee'
      : q.by === 'product'
        ? 'product'
        : 'operation';
  const keyCol =
    by === 'employee'
      ? sql`l.employee_id::text`
      : by === 'product'
        ? sql`r.item_id::text`
        : sql`COALESCE(l.operation_code, '')`;
  const lines = await rows<{
    key: string;
    hours: string;
    cost: string | null;
    unknown: number;
    overtime: number;
  }>(
    db,
    sql`SELECT ${keyCol} AS key, sum(l.quantity)::text AS hours, sum(l.amount)::text AS cost,
          count(*) FILTER (WHERE l.amount IS NULL)::int AS unknown,
          count(*) FILTER (WHERE l.notes LIKE 'overtime share%')::int AS overtime
        FROM cost_performance.cost_line l JOIN cost_performance.production_cost_result r ON r.id = l.result_id
        WHERE l.result_id = ANY(${uuidArray(list.map((x) => x.id as unknown as string))}) AND l.component = 'labor'
        GROUP BY 1`,
  );
  // standard hours and good output per key
  const stdByKey = new Map<string, Decimal>();
  const goodByKey = new Map<string, Decimal>();
  for (const r of list) {
    if (by === 'operation') {
      for (const v of r.labor_variances) {
        if (v.standard_hours !== null)
          stdByKey.set(
            v.operation_code,
            (stdByKey.get(v.operation_code) ?? ZERO).plus(v.standard_hours),
          );
      }
    } else if (by === 'product') {
      goodByKey.set(r.item_id, (goodByKey.get(r.item_id) ?? ZERO).plus(r.finished_good_quantity));
      for (const v of r.labor_variances) {
        if (v.standard_hours !== null)
          stdByKey.set(r.item_id, (stdByKey.get(r.item_id) ?? ZERO).plus(v.standard_hours));
      }
    }
  }
  if (by === 'operation') {
    const out = await rows<{ key: string; good: string }>(
      db,
      sql`SELECT COALESCE(operation_code, '') AS key, sum(good_quantity)::text AS good FROM cost_performance.production_output_fact
           WHERE order_id = ANY(${uuidArray(list.map((r) => r.order_id))}) GROUP BY 1`,
    );
    for (const o of out) goodByKey.set(o.key, D(o.good));
  }
  const emp =
    by === 'employee'
      ? await refs(
          db,
          'employee_ref',
          lines.map((l) => l.key),
        )
      : null;
  const item =
    by === 'product'
      ? await refs(
          db,
          'item_ref',
          lines.map((l) => l.key),
        )
      : null;
  return lines
    .map((l) => {
      const h = D(l.hours);
      const good = goodByKey.get(l.key) ?? null;
      const std = stdByKey.get(l.key) ?? null;
      const ref = emp?.(l.key) ?? item?.(l.key) ?? null;
      return {
        key: l.key,
        label: ref ? `${ref.code} ${ref.name}` : l.key || '(no operation)',
        hours: h.toDecimalPlaces(2).toFixed(),
        standard_hours: std === null ? null : std.toDecimalPlaces(2).toFixed(),
        cost: l.unknown > 0 || l.cost === null ? null : amount(D(l.cost)).toFixed(),
        overtime_premium: null,
        good_quantity: (good ?? ZERO).toFixed(),
        productivity: good && h.gt(0) ? good.dividedBy(h).toDecimalPlaces(2).toFixed() : null,
        efficiency_pct:
          std && h.gt(0) ? std.dividedBy(h).times(100).toDecimalPlaces(1).toFixed() : null,
      };
    })
    .sort((a, b) => D(b.hours).comparedTo(a.hours));
}

// -- maintenance cost --------------------------------------------------------------------------------------
export async function maintenanceCosts(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<MaintenanceCostAnalysis> {
  const policy = await loadPolicy(db);
  const r = await range(db, q, now);
  const facts = await maintenanceRows(db, q, r.start, r.end);
  const fx = await loadFx(db);
  const unconverted = new Set<string>();
  const conv = facts
    .map((f) => {
      const v = convert(D(f.amount), f.currency, policy.base_currency, day(f.incurred_at), fx);
      if (v === null) unconverted.add(f.currency);
      return { ...f, value: v };
    })
    .filter((f): f is typeof f & { value: Decimal } => f.value !== null);
  const total = conv.reduce((s, f) => s.plus(f.value), ZERO);
  const isPreventive = (c: string | null) => c === 'preventive' || c === 'inspection';
  const group = <K extends string>(key: (f: (typeof conv)[number]) => K) => {
    const m = new Map<
      K,
      { amount: Decimal; wos: Set<string>; preventive: Decimal; corrective: Decimal }
    >();
    for (const f of conv) {
      const k = key(f);
      const g = m.get(k) ?? { amount: ZERO, wos: new Set(), preventive: ZERO, corrective: ZERO };
      g.amount = g.amount.plus(f.value);
      g.wos.add(f.work_order_id);
      if (isPreventive(f.category)) g.preventive = g.preventive.plus(f.value);
      else g.corrective = g.corrective.plus(f.value);
      m.set(k, g);
    }
    return m;
  };
  const perf = await periodRows(
    db,
    { site_id: q.site_id, from: r.from, to: r.to, bucket: 'day' },
    now,
  );
  const opByMachine = new Map<string, Decimal>();
  for (const p of perf)
    opByMachine.set(p.machine_id, (opByMachine.get(p.machine_id) ?? ZERO).plus(p.operating_s));
  const byMachine = group((f) => f.machine_id ?? '');
  const machine = await refs(db, 'machine_ref', [...byMachine.keys()].filter(Boolean));
  const preventive = conv
    .filter((f) => isPreventive(f.category))
    .reduce((s, f) => s.plus(f.value), ZERO);
  const { list } = await results(db, q, now);
  const production = sumOf(list, (x) => x.actual_total);
  return {
    currency: policy.base_currency,
    total: amount(total).toFixed(),
    by_component: [...group((f) => f.component).entries()].map(([k, g]) => ({
      key: k,
      amount: amount(g.amount).toFixed(),
    })),
    by_category: [...group((f) => f.category ?? 'unknown').entries()].map(([k, g]) => ({
      key: k,
      amount: amount(g.amount).toFixed(),
      work_orders: g.wos.size,
    })),
    by_machine: [...byMachine.entries()]
      .map(([k, g]) => {
        const opS = opByMachine.get(k) ?? null;
        const opH = opS === null ? null : opS.dividedBy(3600);
        return {
          machine: (k ? machine(k) : null) ?? { id: k, code: '—', name: 'No machine' },
          amount: amount(g.amount).toFixed(),
          preventive: amount(g.preventive).toFixed(),
          corrective: amount(g.corrective).toFixed(),
          work_orders: g.wos.size,
          operating_hours: opH === null ? null : opH.toDecimalPlaces(2).toFixed(),
          per_operating_hour: opH && opH.gt(0) ? amount(g.amount.dividedBy(opH)).toFixed() : null,
        };
      })
      .sort((a, b) => D(b.amount).comparedTo(a.amount)),
    by_month: [...group((f) => day(f.incurred_at).slice(0, 7)).entries()]
      .map(([k, g]) => ({
        period: k,
        amount: amount(g.amount).toFixed(),
        preventive: amount(g.preventive).toFixed(),
        corrective: amount(g.corrective).toFixed(),
      }))
      .sort((a, b) => a.period.localeCompare(b.period)),
    preventive_share_pct: pct(preventive, total.isZero() ? null : total, 1),
    share_of_production_cost_pct: pct(total, production.isZero() ? null : production, 1),
    unconverted_currencies: [...unconverted],
  };
}

// -- quality cost ---------------------------------------------------------------------------------------
export async function qualityCosts(
  db: Queryable,
  q: RangeQuery,
  now: Date,
): Promise<QualityCostAnalysis> {
  const policy = await loadPolicy(db);
  const { list, start, end } = await results(db, q, now);
  const scrapQty = sumOf(list, (r) => r.scrap_quantity);
  const reworkQty = sumOf(list, (r) => r.rework_quantity);
  const goodQty = sumOf(list, (r) => r.finished_good_quantity);
  const scrap = sumOf(list, (r) => r.scrap_loss);
  const rework = sumOf(list, (r) => r.rework_estimated);
  const all = goodQty.plus(scrapQty).plus(reworkQty);
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  const byItem = new Map<string, ResultRow[]>();
  for (const r of list) byItem.set(r.item_id, [...(byItem.get(r.item_id) ?? []), r]);
  const byWs = await rows<{ workstation_id: string | null; scrap: string; rework: string }>(
    db,
    sql`SELECT workstation_id, sum(scrap_quantity)::text AS scrap, sum(rework_quantity)::text AS rework
          FROM cost_performance.production_output_fact
         WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null])}
           AND occurred_at >= ${start} AND occurred_at < ${end}
         GROUP BY workstation_id HAVING sum(scrap_quantity) > 0 OR sum(rework_quantity) > 0`,
  );
  const ws = await refs(
    db,
    'workstation_ref',
    byWs.map((w) => w.workstation_id),
  );
  const defects = await rows<{
    key: string | null;
    label: string | null;
    defects: number;
    quantity: string | null;
  }>(
    db,
    sql`SELECT COALESCE(defect_code_id::text, category_code_id::text) AS key, max(title) AS label,
          count(*)::int AS defects, sum(quantity)::text AS quantity
        FROM cost_performance.quality_defect_ref
        WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null])}
          AND detected_at >= ${start} AND detected_at < ${end}
        GROUP BY 1 ORDER BY 3 DESC LIMIT 50`,
  );
  return {
    currency: policy.base_currency,
    scrap_quantity: scrapQty.toFixed(),
    rework_quantity: reworkQty.toFixed(),
    good_quantity: goodQty.toFixed(),
    scrap_rate: all.gt(0) ? scrapQty.dividedBy(all).toDecimalPlaces(6).toFixed() : null,
    rework_rate: all.gt(0) ? reworkQty.dividedBy(all).toDecimalPlaces(6).toFixed() : null,
    scrap_loss: amount(scrap).toFixed(),
    rework_estimated: amount(rework).toFixed(),
    copq: amount(scrap.plus(rework)).toFixed(),
    by_product: [...byItem.entries()]
      .map(([id, rs]) => {
        const i = item(id);
        return {
          key: id,
          label: i ? `${i.code} ${i.name}` : id,
          scrap_qty: sumOf(rs, (r) => r.scrap_quantity).toFixed(),
          rework_qty: sumOf(rs, (r) => r.rework_quantity).toFixed(),
          copq: amount(
            sumOf(rs, (r) => r.scrap_loss).plus(sumOf(rs, (r) => r.rework_estimated)),
          ).toFixed(),
        };
      })
      .sort((a, b) => D(b.copq).comparedTo(a.copq)),
    by_machine: byWs.map((w) => {
      const r = ws(w.workstation_id);
      return {
        key: w.workstation_id ?? '',
        label: r ? `${r.code} ${r.name}` : 'No workstation',
        scrap_qty: D(w.scrap).toFixed(),
        rework_qty: D(w.rework).toFixed(),
      };
    }),
    by_defect: defects.map((d) => ({
      key: d.key ?? '',
      label: d.label ?? 'Unclassified',
      defects: d.defects,
      quantity: D(d.quantity ?? 0).toFixed(),
    })),
  };
}

// -- KPI values -------------------------------------------------------------------------------------------
export async function kpiValues(db: Queryable, q: RangeQuery, now: Date): Promise<CpKpiValue[]> {
  const d = await dashboard(db, q, now);
  const { list } = await results(db, q, now);
  const completeness: Completeness =
    list.length === 0 ? 'incomplete' : d.complete_orders === list.length ? 'complete' : 'partial';
  const good = D(d.good_quantity);
  const labor = sumOf(list, (r) => r.actual_labor);
  const quality = await qualityCosts(db, q, now);
  const perf = await machinePerformanceList(
    db,
    { site_id: q.site_id, from: d.from, to: d.to, bucket: 'day', group: 'day' },
    now,
  );
  const opH = perf.reduce((s, m) => s.plus(m.operating_s), ZERO).dividedBy(3600);
  const opCost = perf.reduce((s, m) => s.plus(m.operating_cost ?? 0), ZERO);
  const fails = perf.reduce((s, m) => s + m.failures, 0);
  const repairH = perf.reduce(
    (s, m) => s.plus(m.mttr_hours ? D(m.mttr_hours).times(m.failures) : ZERO),
    ZERO,
  );
  const maint = D(d.maintenance_cost);
  const mc = await maintenanceCosts(db, q, now);
  const laborHours = (
    await one<{ h: string | null }>(
      db,
      list.length
        ? sql`SELECT sum(quantity)::text AS h FROM cost_performance.cost_line
               WHERE result_id = ANY(${uuidArray(list.map((r) => r.id as unknown as string))}) AND component = 'labor'`
        : sql`SELECT NULL::text AS h`,
    )
  )?.h;
  const planned = sumOf(list, (r) => r.planned_quantity);
  const withStd = list.filter((r) => r.std_total !== null && r.actual_total !== null);
  const v = (
    code: string,
    value: Decimal | string | null,
    unit: string,
    c: Completeness = completeness,
  ): CpKpiValue => ({
    code,
    value:
      value === null
        ? null
        : typeof value === 'string'
          ? value
          : value.toDecimalPlaces(4).toFixed(),
    unit,
    completeness: value === null ? 'incomplete' : c,
  });
  const share = (c: string) => d.component_share.find((x) => x.component === c)?.share_pct ?? null;
  const oeeC = d.oee.completeness;
  return [
    v('total_production_cost', d.total_cost, d.currency),
    v('cost_per_unit', d.cost_per_unit, `${d.currency}/unit`),
    v('component_share', share('material'), '% material'),
    v('variance_vs_standard', d.variance_vs_standard, d.currency),
    v(
      'variance_vs_planned',
      list.some((r) => r.variance_vs_planned !== null)
        ? sumOf(list, (r) => r.variance_vs_planned)
        : null,
      d.currency,
    ),
    // only orders with a standard: the others have nothing to be efficient against
    v(
      'cost_efficiency',
      withStd.length && !sumOf(withStd, (r) => r.actual_total).isZero()
        ? pct(
            sumOf(withStd, (r) => r.std_total),
            sumOf(withStd, (r) => r.actual_total),
          )
        : null,
      '%',
      withStd.length === list.length ? completeness : 'partial',
    ),
    v(
      'material_price_variance',
      list.length
        ? sumOf(
            list.flatMap((r) => r.material_variances),
            (x) => x.price_variance,
          )
        : null,
      d.currency,
    ),
    v(
      'material_usage_variance',
      list.length
        ? sumOf(
            list.flatMap((r) => r.material_variances),
            (x) => x.usage_variance,
          )
        : null,
      d.currency,
    ),
    v(
      'labor_cost_per_unit',
      good.gt(0) && knownCount(list, (r) => r.actual_labor) ? labor.dividedBy(good) : null,
      `${d.currency}/unit`,
    ),
    v(
      'labor_productivity',
      laborHours && D(laborHours).gt(0) ? good.dividedBy(laborHours) : null,
      'units/h',
    ),
    v('labor_efficiency', null, '%'),
    v('overtime_premium_pct', null, '%'),
    v('machine_cost_per_hour', opH.gt(0) ? opCost.dividedBy(opH) : null, `${d.currency}/h`, oeeC),
    v('energy_cost_per_unit', null, `${d.currency}/unit`),
    v(
      'maintenance_cost_per_operating_hour',
      opH.gt(0) ? maint.dividedBy(opH) : null,
      `${d.currency}/h`,
      oeeC,
    ),
    v('maintenance_share', mc.share_of_production_cost_pct, '%'),
    v('preventive_share', mc.preventive_share_pct, '%'),
    v('output_achievement', planned.gt(0) ? pct(good, planned) : null, '%'),
    v('production_rate', opH.gt(0) ? D(d.oee.good_count).dividedBy(opH) : null, 'units/h', oeeC),
    v('cycle_time_variance', null, '%'),
    v('lead_time', null, 'h'),
    v('machine_utilization', d.oee.utilization, 'ratio', oeeC),
    v('downtime', d.downtime_s, 's'),
    v(
      'downtime_frequency',
      String(
        (await downtimeAnalysis(db, { site_id: q.site_id, from: d.from, to: d.to, limit: 50 }, now))
          .events,
      ),
      'events',
    ),
    v('mtbf', fails > 0 ? opH.dividedBy(fails) : null, 'h', oeeC),
    v('mttr', fails > 0 ? repairH.dividedBy(fails) : null, 'h', oeeC),
    v('scrap_rate', quality.scrap_rate, 'ratio'),
    v('rework_rate', quality.rework_rate, 'ratio'),
    v('copq', d.copq, d.currency),
    v('availability', d.oee.availability, 'ratio', oeeC),
    v('performance', d.oee.performance, 'ratio', oeeC),
    v('quality', d.oee.quality, 'ratio', oeeC),
    v('oee', d.oee.oee, 'ratio', oeeC),
  ];
}
