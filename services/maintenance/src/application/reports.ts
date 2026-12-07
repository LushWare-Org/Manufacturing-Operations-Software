/**
 * Reporting (plan §10): dashboard, KPI reports and equipment history. Read-only; every figure is
 * computed from the authoritative records named in each report's `definition`. Periods are
 * [from, to) in UTC (default: last 30 days); open intervals are clipped at min(now, to).
 */
import Decimal from 'decimal.js';
import { sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  BacklogRow,
  ComplianceRow,
  CostReportRow,
  DowntimeReportRow,
  EquipmentSummary,
  HistoryQuery,
  MaintenanceDashboard,
  MaintenanceDashboardQuery,
  ReliabilityRow,
  RepeatFailureRow,
  ReportQuery,
  TechnicianRow,
  TimelineEntry,
  WorkOrderReportRow,
} from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import {
  availability,
  fmt,
  pctOf,
  reliability,
  type DowntimeSpan,
  type FailureFacts,
} from '../domain/reliability';
import { OPEN_BREAKDOWN, OPEN_STATUSES } from '../domain/rules';
import { iso, one, rows, toDate, toDateOrNull, uuidArray, where } from '../infrastructure/sql';
import { recentBreakdowns } from './breakdowns';
import {
  codeRefs,
  employeeRefs,
  inList,
  loadPolicy,
  machineSummary,
  notFound,
  type MachineRow,
} from './common';
import { actualCosts, totalOf } from './costs';
import { window } from './downtime';
import { upcoming } from './preventive';
import type { WorkOrderRow } from './work-order-core';
import { workOrderViews } from './work-orders';

type Query = z.output<typeof ReportQuery>;
type Group = NonNullable<Query['group']>;

export interface Report<T> {
  from: string;
  to: string;
  rows: T[];
  totals: Record<string, unknown>;
  definition: string;
}

const CORRECTIVE = ['corrective', 'breakdown'];
const PLANNED = ['preventive', 'inspection', 'calibration', 'improvement'];
const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const month = (d: Date) => d.toISOString().slice(0, 7);

// -- scope ---------------------------------------------------------------------------------------
/** Machines in the report's scope (plant, machine, line). */
async function scopeMachines(db: Queryable, q: Query): Promise<MachineRow[]> {
  return rows<MachineRow>(
    db,
    sql`SELECT id, tenant_id, site_id, machine_code, name, category_id, work_center_id, production_line_id,
               lifecycle_status
        FROM maintenance.machine_ref WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.machine_id ? sql`id = ${q.machine_id}` : null,
          q.production_line_id ? sql`production_line_id = ${q.production_line_id}` : null,
        ])} ORDER BY machine_code`,
  );
}

/** Group key and label of a record. */
function grouper(group: Group, machines: Map<string, MachineRow>) {
  return (r: {
    machine_id: string;
    category?: string | null;
    at?: Date | null;
    employee_id?: string | null;
  }) => {
    switch (group) {
      case 'machine': {
        const m = machines.get(r.machine_id);
        return { key: r.machine_id, label: m ? `${m.machine_code} — ${m.name}` : r.machine_id };
      }
      case 'line': {
        const line = machines.get(r.machine_id)?.production_line_id ?? null;
        return {
          key: line ?? 'none',
          label: line ? `Line ${line.slice(0, 8)}` : 'No production line',
        };
      }
      case 'category':
        return { key: r.category ?? 'none', label: r.category ?? 'Uncategorized' };
      case 'month': {
        const m = r.at ? month(r.at) : 'none';
        return { key: m, label: m };
      }
      case 'technician':
        return { key: r.employee_id ?? 'none', label: r.employee_id ?? 'Unassigned' };
    }
  };
}

function bucket<T>(map: Map<string, T>, key: string, init: () => T): T {
  let v = map.get(key);
  if (!v) {
    v = init();
    map.set(key, v);
  }
  return v;
}

const sorted = <T extends { key: string; label: string }>(m: Map<string, T>) =>
  [...m.values()].sort((a, b) => a.label.localeCompare(b.label));

// -- reliability ---------------------------------------------------------------------------------
interface BreakdownFacts extends FailureFacts {
  machine_id: string;
  is_repeat: boolean;
  category_code_id: string | null;
}

async function breakdownFacts(
  db: Queryable,
  machineIds: string[],
  from: Date,
  to: Date,
): Promise<BreakdownFacts[]> {
  if (machineIds.length === 0) return [];
  const r = await rows<{
    machine_id: string;
    occurred_at: unknown;
    reported_at: unknown;
    response_at: unknown;
    repair_started_at: unknown;
    restored_at: unknown;
    is_repeat: boolean;
    category_code_id: string | null;
  }>(
    db,
    sql`SELECT machine_id, occurred_at, reported_at, response_at, repair_started_at, restored_at, is_repeat,
               category_code_id
        FROM maintenance.breakdown
        WHERE status <> 'cancelled' AND machine_id = ANY(${uuidArray(machineIds)}) AND occurred_at < ${to}
          AND (occurred_at >= ${from} OR restored_at >= ${from} OR response_at >= ${from} OR restored_at IS NULL)`,
  );
  return r.map((b) => ({
    machine_id: b.machine_id,
    occurred_at: toDate(b.occurred_at).getTime(),
    reported_at: toDate(b.reported_at).getTime(),
    response_at: toDateOrNull(b.response_at)?.getTime() ?? null,
    repair_started_at: toDateOrNull(b.repair_started_at)?.getTime() ?? null,
    restored_at: toDateOrNull(b.restored_at)?.getTime() ?? null,
    is_repeat: b.is_repeat,
    category_code_id: b.category_code_id,
  }));
}

interface Span extends DowntimeSpan {
  machine_id: string;
  event_id: string;
  event_category: string;
}

async function downtimeSpans(
  db: Queryable,
  machineIds: string[],
  from: Date,
  to: Date,
): Promise<Span[]> {
  if (machineIds.length === 0) return [];
  const r = await rows<{
    machine_id: string;
    event_id: string;
    event_category: string;
    started_at: unknown;
    ended_at: unknown;
    phase: string;
    is_planned: boolean;
  }>(
    db,
    sql`SELECT i.machine_id, e.id AS event_id, e.event_category, i.started_at, i.ended_at, i.phase, e.is_planned
        FROM maintenance.downtime_interval i JOIN maintenance.downtime_event e ON e.id = i.downtime_event_id
        WHERE i.machine_id = ANY(${uuidArray(machineIds)}) AND i.started_at < ${to}
          AND (i.ended_at IS NULL OR i.ended_at > ${from})`,
  );
  return r.map((i) => ({
    machine_id: i.machine_id,
    event_id: i.event_id,
    event_category: i.event_category,
    start: toDate(i.started_at).getTime(),
    end: toDateOrNull(i.ended_at)?.getTime() ?? null,
    planned: i.is_planned,
    phase: i.phase,
  }));
}

function reliabilityRow(
  m: MachineRow,
  facts: BreakdownFacts[],
  spans: Span[],
  from: number,
  to: number,
  now: number,
): ReliabilityRow {
  const a = availability(spans, from, to, now);
  const r = reliability(facts, from, to, a.planned_minutes + a.unplanned_minutes);
  return {
    machine: machineSummary(m, m.id, m.site_id),
    period_minutes: a.period_minutes,
    failures: r.failures,
    repeat_failures: facts.filter((f) => f.is_repeat && f.occurred_at >= from && f.occurred_at < to)
      .length,
    unplanned_downtime_minutes: a.unplanned_minutes,
    planned_downtime_minutes: a.planned_minutes,
    operating_minutes: r.operating_minutes,
    mtbf_hours: r.mtbf_hours,
    mttr_repair_minutes: r.mttr_repair_minutes,
    mttr_total_minutes: r.mttr_total_minutes,
    mean_response_minutes: r.mean_response_minutes,
    availability_percent: a.availability_percent,
    incomplete_records: r.incomplete_records,
  };
}

export async function reliabilityReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<ReliabilityRow>> {
  const w = window(q, now);
  const machines = await scopeMachines(db, q);
  const ids = machines.map((m) => m.id);
  const facts = await breakdownFacts(db, ids, w.from, w.to);
  const spans = await downtimeSpans(db, ids, w.from, w.to);
  const [f, t, n] = [w.from.getTime(), w.to.getTime(), now.getTime()];
  const out = machines.map((m) =>
    reliabilityRow(
      m,
      facts.filter((x) => x.machine_id === m.id),
      spans.filter((s) => s.machine_id === m.id),
      f,
      t,
      n,
    ),
  );
  // Fleet figures: pooled over all machines in scope.
  const fleet = reliability(
    facts,
    f,
    t,
    out.reduce((s, r) => s + r.planned_downtime_minutes + r.unplanned_downtime_minutes, 0),
  );
  const period = out.reduce((s, r) => s + r.period_minutes, 0);
  const pooledOperating = out.reduce((s, r) => s + r.operating_minutes, 0);
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: {
      machines: out.length,
      failures: fleet.failures,
      repeat_failures: out.reduce((s, r) => s + r.repeat_failures, 0),
      unplanned_downtime_minutes: out.reduce((s, r) => s + r.unplanned_downtime_minutes, 0),
      planned_downtime_minutes: out.reduce((s, r) => s + r.planned_downtime_minutes, 0),
      mtbf_hours:
        fleet.failures > 0
          ? new Decimal(pooledOperating).div(60).div(fleet.failures).toDecimalPlaces(2).toFixed(2)
          : null,
      mttr_repair_minutes: fleet.mttr_repair_minutes,
      mttr_total_minutes: fleet.mttr_total_minutes,
      mean_response_minutes: fleet.mean_response_minutes,
      availability_percent: pctOf(
        period -
          out.reduce((s, r) => s + r.planned_downtime_minutes + r.unplanned_downtime_minutes, 0),
        period - out.reduce((s, r) => s + r.planned_downtime_minutes, 0),
      ),
      breakdowns_per_machine:
        out.length > 0
          ? new Decimal(fleet.failures).div(out.length).toDecimalPlaces(2).toFixed(2)
          : null,
      incomplete_records: fleet.incomplete_records,
    },
    definition:
      'Failures = non-cancelled breakdowns that occurred in the period. MTBF = (period − downtime) ÷ failures. ' +
      'MTTR repair = restored − repair started; total = restored − occurred, over breakdowns restored in the period ' +
      '(restored without a repair start are counted as incomplete). Response = response − reported. ' +
      'Availability = 1 − unplanned ÷ (period − planned), over the union of maintenance downtime intervals.',
  };
}

// -- downtime ------------------------------------------------------------------------------------
export async function downtimeReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<DowntimeReportRow>> {
  const w = window(q, now);
  const group: Group = q.group ?? 'machine';
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  let spans = await downtimeSpans(
    db,
    machines.map((m) => m.id),
    w.from,
    w.to,
  );
  if (q.category) spans = spans.filter((s) => s.event_category === q.category);
  const key = grouper(group === 'technician' ? 'machine' : group, byId);
  const out: DowntimeReportRow[] = [];
  const summarize = (k: string, label: string, list: Span[], from: number, to: number) => {
    // Per machine, so concurrent downtime of different machines adds up.
    const perMachine = new Map<string, Span[]>();
    for (const s of list) bucket(perMachine, s.machine_id, () => []).push(s);
    const row: DowntimeReportRow = {
      key: k,
      label,
      events: new Set(list.map((s) => s.event_id)).size,
      planned_minutes: 0,
      unplanned_minutes: 0,
      by_phase: {},
    };
    for (const ms of perMachine.values()) {
      const a = availability(ms, from, to, now.getTime());
      row.planned_minutes += a.planned_minutes;
      row.unplanned_minutes += a.unplanned_minutes;
      for (const [p, v] of Object.entries(a.by_phase)) row.by_phase[p] = (row.by_phase[p] ?? 0) + v;
    }
    out.push(row);
  };
  if (group === 'month') {
    let start = new Date(Date.UTC(w.from.getUTCFullYear(), w.from.getUTCMonth(), 1));
    while (start < w.to) {
      const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
      const f = Math.max(start.getTime(), w.from.getTime());
      const t = Math.min(end.getTime(), w.to.getTime());
      const inMonth = spans.filter((s) => s.start < t && (s.end ?? Infinity) > f);
      summarize(month(start), month(start), inMonth, f, t);
      start = end;
    }
  } else {
    const groups = new Map<string, { label: string; list: Span[] }>();
    for (const s of spans) {
      const g = key({ machine_id: s.machine_id, category: s.event_category });
      bucket(groups, g.key, () => ({ label: g.label, list: [] })).list.push(s);
    }
    for (const [k, g] of groups) summarize(k, g.label, g.list, w.from.getTime(), w.to.getTime());
    out.sort((a, b) => b.unplanned_minutes - a.unplanned_minutes || a.label.localeCompare(b.label));
  }
  const byPhase: Record<string, number> = {};
  for (const r of out)
    for (const [p, v] of Object.entries(r.by_phase)) byPhase[p] = (byPhase[p] ?? 0) + v;
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: {
      events: new Set(spans.map((s) => s.event_id)).size,
      planned_minutes: out.reduce((s, r) => s + r.planned_minutes, 0),
      unplanned_minutes: out.reduce((s, r) => s + r.unplanned_minutes, 0),
      by_phase: byPhase,
    },
    definition:
      'Minutes = union of downtime intervals per machine, clipped to the period (open intervals end now). ' +
      'Time that is both planned and unplanned counts as planned. Work order duration is not downtime.',
  };
}

// -- preventive compliance -----------------------------------------------------------------------
export async function complianceReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<ComplianceRow>> {
  const w = window(q, now);
  const group: Group = q.group ?? 'machine';
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const fromDay = w.from.toISOString().slice(0, 10);
  const toDay = w.to.toISOString().slice(0, 10);
  const list = await rows<{
    machine_id: string;
    plan_id: string;
    plan_name: string;
    status: string;
    compliance: string | null;
    is_overdue: boolean;
    window_end: unknown;
  }>(
    db,
    machines.length === 0
      ? sql`SELECT NULL WHERE false`
      : sql`SELECT o.machine_id, o.plan_id, p.name AS plan_name, o.status, o.compliance, o.is_overdue, o.window_end
            FROM maintenance.pm_occurrence o JOIN maintenance.pm_plan p ON p.id = o.plan_id
            WHERE o.machine_id = ANY(${uuidArray(machines.map((m) => m.id))})
              AND o.status IN ('open', 'completed', 'missed')
              AND o.window_end >= ${fromDay}::date AND o.window_end < ${toDay}::date`,
  );
  const key = grouper(group === 'technician' ? 'machine' : group, byId);
  const groups = new Map<string, ComplianceRow>();
  const init = (k: string, label: string) => (): ComplianceRow => ({
    key: k,
    label,
    due: 0,
    on_time: 0,
    late: 0,
    early: 0,
    missed: 0,
    open_overdue: 0,
    compliance_percent: null,
    completion_percent: null,
  });
  for (const o of list) {
    const g =
      group === 'category'
        ? { key: o.plan_id, label: o.plan_name }
        : key({
            machine_id: o.machine_id,
            at: new Date(`${String(o.window_end).slice(0, 10)}T00:00:00Z`),
          });
    const r = bucket(groups, g.key, init(g.key, g.label));
    r.due += 1;
    if (o.status === 'completed') {
      if (o.compliance === 'on_time') r.on_time += 1;
      else if (o.compliance === 'early') r.early += 1;
      else r.late += 1;
    } else if (o.status === 'missed') r.missed += 1;
    else if (o.is_overdue) r.open_overdue += 1;
  }
  const finish = (r: ComplianceRow) => {
    const completed = r.on_time + r.early + r.late;
    r.compliance_percent = pctOf(r.on_time, r.due);
    r.completion_percent = pctOf(completed, completed + r.missed + r.open_overdue);
    return r;
  };
  const out = sorted(groups).map(finish);
  const total = finish(
    out.reduce(
      (t, r) => ({
        ...t,
        due: t.due + r.due,
        on_time: t.on_time + r.on_time,
        late: t.late + r.late,
        early: t.early + r.early,
        missed: t.missed + r.missed,
        open_overdue: t.open_overdue + r.open_overdue,
      }),
      init('total', 'Total')(),
    ),
  );
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: { ...total },
    definition:
      'Occurrences whose tolerance window ended in the period (skipped and cancelled excluded). ' +
      'Compliance = completed on time ÷ due. Completion = completed ÷ (completed + missed + open overdue).',
  };
}

// -- costs ---------------------------------------------------------------------------------------
export async function costReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<CostReportRow>> {
  const w = window(q, now);
  const group: Group = q.group ?? 'machine';
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const policy = await loadPolicy(db);
  const wos =
    machines.length === 0
      ? []
      : await rows<{
          id: string;
          machine_id: string;
          category: string;
          completed_at: unknown;
          created_at: unknown;
        }>(
          db,
          sql`SELECT id, machine_id, category, completed_at, created_at FROM maintenance.work_order
              WHERE machine_id = ANY(${uuidArray(machines.map((m) => m.id))})
                AND status NOT IN ('cancelled', 'draft') ${q.category ? sql`AND category = ${q.category}` : sql``}
                AND ((completed_at >= ${w.from} AND completed_at < ${w.to})
                     OR (completed_at IS NULL AND created_at < ${w.to}))`,
        );
  const actual = await actualCosts(
    db,
    wos.map((x) => x.id),
  );
  const estimates =
    wos.length === 0
      ? []
      : await rows<{ work_order_id: string; amount: string }>(
          db,
          sql`SELECT work_order_id, sum(amount)::text AS amount FROM maintenance.cost_estimate
              WHERE work_order_id = ANY(${uuidArray(wos.map((x) => x.id))}) GROUP BY work_order_id`,
        );
  const estOf = new Map(estimates.map((e) => [e.work_order_id, D(e.amount)]));
  const key = grouper(group === 'technician' ? 'machine' : group, byId);
  interface Acc {
    key: string;
    label: string;
    work_orders: number;
    labor: Decimal;
    spare_parts: Decimal;
    consumables: Decimal;
    external: Decimal;
    total: Decimal;
    estimated: Decimal;
  }
  const groups = new Map<string, Acc>();
  let unpriced = 0;
  for (const wo of wos) {
    const a = actual.get(wo.id)!;
    const g = key({
      machine_id: wo.machine_id,
      category: wo.category,
      at: toDateOrNull(wo.completed_at) ?? toDate(wo.created_at),
    });
    const r = bucket(groups, g.key, () => ({
      key: g.key,
      label: g.label,
      work_orders: 0,
      labor: new Decimal(0),
      spare_parts: new Decimal(0),
      consumables: new Decimal(0),
      external: new Decimal(0),
      total: new Decimal(0),
      estimated: new Decimal(0),
    }));
    r.work_orders += 1;
    r.labor = r.labor.plus(a.labor);
    r.spare_parts = r.spare_parts.plus(a.spare_parts);
    r.consumables = r.consumables.plus(a.consumables);
    r.external = r.external.plus(a.contractor).plus(a.service).plus(a.rental).plus(a.other);
    r.total = r.total.plus(totalOf(a));
    r.estimated = r.estimated.plus(estOf.get(wo.id) ?? 0);
    unpriced += a.labor_minutes_without_rate;
  }
  const out: CostReportRow[] = [...groups.values()]
    .sort((a, b) => b.total.comparedTo(a.total) || a.label.localeCompare(b.label))
    .map((r) => ({
      key: r.key,
      label: r.label,
      work_orders: r.work_orders,
      labor: fmt(r.labor),
      spare_parts: fmt(r.spare_parts),
      consumables: fmt(r.consumables),
      external: fmt(r.external),
      total: fmt(r.total),
      estimated: fmt(r.estimated),
      variance: fmt(r.total.minus(r.estimated)),
    }));
  const sum = (f: keyof Acc) =>
    [...groups.values()].reduce((s, r) => s.plus(r[f] as Decimal), new Decimal(0));
  const total = sum('total');
  // Cost per production unit: plant level only (machine-level output is not available).
  const perUnit =
    q.machine_id || q.production_line_id
      ? []
      : await rows<{ uom: string; quantity: string }>(
          db,
          sql`SELECT uom, sum(finished_good_quantity)::text AS quantity FROM maintenance.production_order_ref
              WHERE status IN ('completed', 'closed') AND actual_end_at >= ${w.from} AND actual_end_at < ${w.to}
                ${q.site_id ? sql`AND site_id = ${q.site_id}` : sql``}
              GROUP BY uom`,
        );
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: {
      currency_code: policy.currency_code,
      work_orders: wos.length,
      labor: fmt(sum('labor')),
      spare_parts: fmt(sum('spare_parts')),
      consumables: fmt(sum('consumables')),
      external: fmt(sum('external')),
      total: fmt(total),
      estimated: fmt(sum('estimated')),
      labor_minutes_without_rate: unpriced,
      cost_per_unit: perUnit
        .filter((u) => D(u.quantity).greaterThan(0))
        .map((u) => ({
          uom: u.uom,
          produced: fmt(u.quantity),
          cost_per_unit: total.div(u.quantity).toDecimalPlaces(6).toFixed(),
        })),
    },
    definition:
      'Work orders completed in the period plus open work orders (actuals to date); cancelled excluded. ' +
      'Labour = active labour entries at the snapshotted rate; spare parts and consumables = −Σ inventory ledger ' +
      'value of the work order’s material transactions (returns net off); external = recorded and approved cost ' +
      'entries (voided, rejected and pending adjustments excluded). Cost per unit = total ÷ finished good quantity ' +
      'of production orders completed in the period, per unit of measure (plant level).',
  };
}

// -- backlog -------------------------------------------------------------------------------------
export async function backlogReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<BacklogRow>> {
  const group: Group = q.group ?? 'category';
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const list =
    machines.length === 0
      ? []
      : await rows<{
          machine_id: string;
          category: string;
          estimated_minutes: number | null;
          planned_end_at: unknown;
          created_at: unknown;
          priority: number;
        }>(
          db,
          sql`SELECT machine_id, category, estimated_minutes, planned_end_at, created_at, priority
              FROM maintenance.work_order
              WHERE machine_id = ANY(${uuidArray(machines.map((m) => m.id))}) AND ${inList(sql`status`, OPEN_STATUSES)}
                ${q.category ? sql`AND category = ${q.category}` : sql``}`,
        );
  const key = grouper(group === 'technician' ? 'category' : group, byId);
  interface Acc extends BacklogRow {
    minutes: number;
  }
  const groups = new Map<string, Acc>();
  for (const wo of list) {
    const created = toDate(wo.created_at);
    const g = key({ machine_id: wo.machine_id, category: wo.category, at: created });
    const r = bucket(groups, g.key, () => ({
      key: g.key,
      label: g.label,
      open: 0,
      overdue: 0,
      estimated_hours: '0',
      oldest_days: null,
      minutes: 0,
    }));
    r.open += 1;
    const plannedEnd = toDateOrNull(wo.planned_end_at);
    if (plannedEnd && plannedEnd < now) r.overdue += 1;
    r.minutes += wo.estimated_minutes ?? 0;
    const age = Math.floor((now.getTime() - created.getTime()) / 86_400_000);
    r.oldest_days = Math.max(r.oldest_days ?? 0, age);
  }
  const out: BacklogRow[] = sorted(groups).map(({ minutes, ...r }) => ({
    ...r,
    estimated_hours: new Decimal(minutes).div(60).toDecimalPlaces(2).toFixed(2),
  }));
  const minutes = [...groups.values()].reduce((s, r) => s + r.minutes, 0);
  return {
    from: now.toISOString(),
    to: now.toISOString(),
    rows: out,
    totals: {
      open: list.length,
      overdue: out.reduce((s, r) => s + r.overdue, 0),
      estimated_hours: new Decimal(minutes).div(60).toDecimalPlaces(2).toFixed(2),
      without_estimate: list.filter((x) => x.estimated_minutes === null).length,
      by_priority: Object.fromEntries(
        [1, 2, 3, 4, 5].map((p) => [String(p), list.filter((x) => x.priority === p).length]),
      ),
    },
    definition:
      'Work orders submitted but not completed, closed or cancelled (drafts excluded), as of now. ' +
      'Overdue = planned end before now. Hours = Σ estimated minutes ÷ 60.',
  };
}

// -- technicians ---------------------------------------------------------------------------------
export async function technicianReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<TechnicianRow>> {
  const w = window(q, now);
  const machines = await scopeMachines(db, q);
  const ids = uuidArray(machines.map((m) => m.id));
  const fromDay = w.from.toISOString().slice(0, 10);
  const toDay = w.to.toISOString().slice(0, 10);
  const assignments =
    machines.length === 0
      ? []
      : await rows<{
          employee_id: string;
          work_order_id: string;
          status: string;
          planned_start_at: unknown;
          planned_end_at: unknown;
          actual_end_at: unknown;
        }>(
          db,
          sql`SELECT a.employee_id, a.work_order_id, a.status, a.planned_start_at, a.planned_end_at, a.actual_end_at
              FROM maintenance.work_order_assignment a JOIN maintenance.work_order w ON w.id = a.work_order_id
              WHERE w.machine_id = ANY(${ids}) AND a.status <> 'cancelled'
                ${q.category ? sql`AND w.category = ${q.category}` : sql``}
                AND COALESCE(a.planned_start_at, a.created_at) < ${w.to}
                AND COALESCE(a.actual_end_at, a.planned_end_at, 'infinity') >= ${w.from}`,
        );
  const labor =
    machines.length === 0
      ? []
      : await rows<{ employee_id: string; minutes: number; work_orders: number }>(
          db,
          sql`SELECT l.employee_id, sum(l.minutes)::int AS minutes, count(DISTINCT l.work_order_id)::int AS work_orders
              FROM maintenance.labor_entry l JOIN maintenance.work_order w ON w.id = l.work_order_id
              WHERE w.machine_id = ANY(${ids}) AND l.status = 'active'
                ${q.category ? sql`AND w.category = ${q.category}` : sql``}
                AND l.work_date >= ${fromDay}::date AND l.work_date < ${toDay}::date
              GROUP BY l.employee_id`,
        );
  const employees = new Set([
    ...assignments.map((a) => a.employee_id),
    ...labor.map((l) => l.employee_id),
  ]);
  const refs = await employeeRefs(db, [...employees]);
  const [f, t] = [w.from.getTime(), w.to.getTime()];
  const out: TechnicianRow[] = [...employees].map((id) => {
    const own = assignments.filter((a) => a.employee_id === id);
    const booked = labor.find((l) => l.employee_id === id);
    const planned = own.reduce((s, a) => {
      const ps = toDateOrNull(a.planned_start_at)?.getTime();
      const pe = toDateOrNull(a.planned_end_at)?.getTime();
      if (ps === undefined || pe === undefined) return s;
      return s + Math.max(0, Math.round((Math.min(pe, t) - Math.max(ps, f)) / 60000));
    }, 0);
    const completed = own.filter((a) => {
      const end = toDateOrNull(a.actual_end_at)?.getTime();
      return a.status === 'completed' && end !== undefined && end >= f && end < t;
    }).length;
    const bookedMinutes = booked?.minutes ?? 0;
    return {
      employee: refs(id),
      work_orders: new Set(own.map((a) => a.work_order_id)).size,
      assignments_completed: completed,
      planned_minutes: planned,
      booked_minutes: bookedMinutes,
      utilization_percent: pctOf(bookedMinutes, planned),
    };
  });
  out.sort(
    (a, b) =>
      b.booked_minutes - a.booked_minutes ||
      a.employee.display_name.localeCompare(b.employee.display_name),
  );
  const planned = out.reduce((s, r) => s + r.planned_minutes, 0);
  const booked = out.reduce((s, r) => s + r.booked_minutes, 0);
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: {
      technicians: out.length,
      planned_minutes: planned,
      booked_minutes: booked,
      utilization_percent: pctOf(booked, planned),
    },
    definition:
      'Planned = assignment planned windows clipped to the period; booked = active labour entries with a work date ' +
      'in the period. Utilization = booked ÷ planned maintenance minutes (roster availability lives in workforce).',
  };
}

// -- repeat failures -----------------------------------------------------------------------------
export async function repeatFailureReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<RepeatFailureRow>> {
  const w = window(q, now);
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const policy = await loadPolicy(db);
  const list =
    machines.length === 0
      ? []
      : await rows<{
          machine_id: string;
          category_code_id: string | null;
          failures: number;
          repeats: number;
          last_at: unknown;
        }>(
          db,
          sql`SELECT machine_id, category_code_id, count(*)::int AS failures,
                     count(*) FILTER (WHERE is_repeat)::int AS repeats, max(occurred_at) AS last_at
              FROM maintenance.breakdown
              WHERE status <> 'cancelled' AND machine_id = ANY(${uuidArray(machines.map((m) => m.id))})
                AND occurred_at >= ${w.from} AND occurred_at < ${w.to}
              GROUP BY machine_id, category_code_id`,
        );
  const codes = await codeRefs(
    db,
    list.map((r) => r.category_code_id),
  );
  const out: RepeatFailureRow[] = list
    .map((r) => {
      const m = byId.get(r.machine_id)!;
      return {
        machine: machineSummary(m, m.id, m.site_id),
        category_code: codes(r.category_code_id),
        failures: r.failures,
        repeats: r.repeats,
        repeat_rate_percent: pctOf(r.repeats, r.failures),
        last_occurred_at: iso(r.last_at),
      };
    })
    .sort((a, b) => b.repeats - a.repeats || b.failures - a.failures);
  const failures = out.reduce((s, r) => s + r.failures, 0);
  const repeats = out.reduce((s, r) => s + r.repeats, 0);
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: {
      failures,
      repeats,
      repeat_rate_percent: pctOf(repeats, failures),
      window_days: policy.repeat_failure_window_days,
    },
    definition:
      'A breakdown is a repeat when the same machine had a breakdown of the same failure category within the ' +
      `policy window (${policy.repeat_failure_window_days} days) before it. Rate = repeats ÷ breakdowns in the period.`,
  };
}

// -- work orders ---------------------------------------------------------------------------------
export async function workOrderReport(
  db: Queryable,
  q: Query,
  now: Date,
): Promise<Report<WorkOrderReportRow>> {
  const w = window(q, now);
  const group: Group = q.group ?? 'month';
  const machines = await scopeMachines(db, q);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const list =
    machines.length === 0
      ? []
      : await rows<{
          machine_id: string;
          category: string;
          status: string;
          created_at: unknown;
          completed_at: unknown;
        }>(
          db,
          sql`SELECT machine_id, category, status, created_at, completed_at FROM maintenance.work_order
              WHERE machine_id = ANY(${uuidArray(machines.map((m) => m.id))}) AND status NOT IN ('cancelled', 'draft')
                ${q.category ? sql`AND category = ${q.category}` : sql``}
                AND ((created_at >= ${w.from} AND created_at < ${w.to})
                     OR (completed_at >= ${w.from} AND completed_at < ${w.to}))`,
        );
  const key = grouper(group === 'technician' ? 'category' : group, byId);
  interface Acc extends WorkOrderReportRow {
    open_created: number;
  }
  const groups = new Map<string, Acc>();
  const init = (k: string, label: string) => (): Acc => ({
    key: k,
    label,
    created: 0,
    completed: 0,
    corrective: 0,
    planned: 0,
    completion_rate_percent: null,
    corrective_ratio_percent: null,
    planned_ratio_percent: null,
    open_created: 0,
  });
  const [f, t] = [w.from.getTime(), w.to.getTime()];
  const inPeriod = (d: Date | null) => d !== null && d.getTime() >= f && d.getTime() < t;
  for (const wo of list) {
    const created = toDate(wo.created_at);
    const completed = toDateOrNull(wo.completed_at);
    if (inPeriod(created)) {
      const g = key({ machine_id: wo.machine_id, category: wo.category, at: created });
      const r = bucket(groups, g.key, init(g.key, g.label));
      r.created += 1;
      if (OPEN_STATUSES.includes(wo.status as never)) r.open_created += 1;
    }
    if (inPeriod(completed)) {
      const g = key({ machine_id: wo.machine_id, category: wo.category, at: completed });
      const r = bucket(groups, g.key, init(g.key, g.label));
      r.completed += 1;
      if (CORRECTIVE.includes(wo.category)) r.corrective += 1;
      if (PLANNED.includes(wo.category)) r.planned += 1;
    }
  }
  const finish = ({ open_created, ...r }: Acc): WorkOrderReportRow => ({
    ...r,
    completion_rate_percent: pctOf(r.completed, r.completed + open_created),
    corrective_ratio_percent: pctOf(r.corrective, r.completed),
    planned_ratio_percent: pctOf(r.planned, r.completed),
  });
  const out = sorted(groups).map(finish);
  const total = finish(
    [...groups.values()].reduce(
      (s, r) => ({
        ...s,
        created: s.created + r.created,
        completed: s.completed + r.completed,
        corrective: s.corrective + r.corrective,
        planned: s.planned + r.planned,
        open_created: s.open_created + r.open_created,
      }),
      init('total', 'Total')(),
    ),
  );
  return {
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    rows: out,
    totals: { ...total },
    definition:
      'Created / completed = work orders created / completed in the period (drafts and cancelled excluded). ' +
      'Completion rate = completed ÷ (completed + still-open created in the period). Corrective = corrective and ' +
      'breakdown categories; planned = preventive, inspection, calibration and improvement; ratios over completed.',
  };
}

// -- dashboard -----------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  q: z.output<typeof MaintenanceDashboardQuery>,
  now: Date,
): Promise<MaintenanceDashboard> {
  const siteId = q.site_id ?? null;
  const site = (alias = '') => (siteId ? sql`${sql.raw(alias)}site_id = ${siteId}` : sql`true`);
  const from = new Date(now.getTime() - q.days * 86_400_000);
  const counts = await rows<{ status: string; priority: number; n: number; overdue: number }>(
    db,
    sql`SELECT status, priority, count(*)::int AS n,
               count(*) FILTER (WHERE planned_end_at < ${now})::int AS overdue
        FROM maintenance.work_order WHERE ${site()} AND ${inList(sql`status`, OPEN_STATUSES)}
        GROUP BY status, priority`,
  );
  const byStatus: Record<string, number> = {};
  const byPriority: Record<string, number> = {};
  for (const c of counts) {
    byStatus[c.status] = (byStatus[c.status] ?? 0) + c.n;
    byPriority[String(c.priority)] = (byPriority[String(c.priority)] ?? 0) + c.n;
  }
  const unassigned = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM maintenance.work_order w
        WHERE ${site('w.')} AND w.status IN ('approved', 'planned', 'scheduled') AND NOT EXISTS (
          SELECT 1 FROM maintenance.work_order_assignment a WHERE a.work_order_id = w.id AND a.status <> 'cancelled')`,
  );
  const pm = await one<{ overdue: number }>(
    db,
    sql`SELECT count(*) FILTER (WHERE is_overdue)::int AS overdue FROM maintenance.pm_occurrence
        WHERE ${site()} AND status = 'open'`,
  );
  const upcomingPm = await upcoming(db, { site_id: q.site_id, days: 7 }, now);
  const breakdowns = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM maintenance.breakdown WHERE ${site()} AND ${inList(sql`status`, OPEN_BREAKDOWN)}`,
  );
  const underMaintenance = await one<{ n: number }>(
    db,
    sql`SELECT count(DISTINCT machine_id)::int AS n FROM maintenance.downtime_event WHERE ${site()} AND status = 'open'`,
  );
  // Downtime: union per machine over the period.
  const scope: Query = { site_id: q.site_id };
  const machines = await scopeMachines(db, scope);
  const spans = await downtimeSpans(
    db,
    machines.map((m) => m.id),
    from,
    now,
  );
  let planned = 0;
  let unplanned = 0;
  const perMachine = new Map<string, Span[]>();
  for (const s of spans) bucket(perMachine, s.machine_id, () => []).push(s);
  for (const list of perMachine.values()) {
    const a = availability(list, from.getTime(), now.getTime(), now.getTime());
    planned += a.planned_minutes;
    unplanned += a.unplanned_minutes;
  }
  // Expenditure in the period: labour by work date, parts by ledger time, entries by incurred date.
  const fromDay = from.toISOString().slice(0, 10);
  const spend = await one<{ labor: string | null; parts: string | null; entries: string | null }>(
    db,
    sql`SELECT
          (SELECT sum(cost) FROM maintenance.labor_entry WHERE ${site()} AND status = 'active' AND work_date >= ${fromDay}::date)::text AS labor,
          (SELECT -sum(value) FROM maintenance.material_transaction WHERE ${site()} AND occurred_at >= ${from})::text AS parts,
          (SELECT sum(amount) FROM maintenance.cost_entry WHERE ${site()} AND status IN ('recorded', 'approved')
             AND incurred_on >= ${fromDay}::date)::text AS entries`,
  );
  const policy = await loadPolicy(db);
  const compliance = await complianceReport(db, { ...scope, from: fromDay }, now);
  const facts = await breakdownFacts(
    db,
    machines.map((m) => m.id),
    from,
    now,
  );
  const rel = reliability(facts, from.getTime(), now.getTime(), planned + unplanned);
  const overdueRows = await rows<WorkOrderRow>(
    db,
    sql`SELECT * FROM maintenance.work_order WHERE ${site()} AND ${inList(sql`status`, OPEN_STATUSES)}
          AND planned_end_at < ${now} ORDER BY priority, planned_end_at LIMIT 10`,
  );
  return {
    site_id: siteId,
    from: from.toISOString(),
    to: now.toISOString(),
    active_work_orders: counts.reduce((s, c) => s + c.n, 0),
    awaiting_assignment: unassigned?.n ?? 0,
    in_progress: byStatus.in_progress ?? 0,
    awaiting_parts: byStatus.awaiting_parts ?? 0,
    overdue_work_orders: counts.reduce((s, c) => s + c.overdue, 0),
    upcoming_preventive: upcomingPm.items.length,
    overdue_preventive: pm?.overdue ?? 0,
    open_breakdowns: breakdowns?.n ?? 0,
    machines_under_maintenance: underMaintenance?.n ?? 0,
    downtime_minutes: planned + unplanned,
    unplanned_downtime_minutes: unplanned,
    expenditure: fmt(D(spend?.labor).plus(D(spend?.parts)).plus(D(spend?.entries))),
    currency_code: policy.currency_code,
    pm_compliance_percent: (compliance.totals.compliance_percent as string | null) ?? null,
    mttr_minutes: rel.mttr_total_minutes,
    by_status: byStatus,
    by_priority: byPriority,
    recent_breakdowns: await recentBreakdowns(db, siteId, now),
    overdue: await workOrderViews(db, overdueRows, now),
  };
}

// -- equipment -----------------------------------------------------------------------------------
async function requireMachineRef(db: Queryable, machineId: string): Promise<MachineRow> {
  const m = await one<MachineRow>(
    db,
    sql`SELECT id, tenant_id, site_id, machine_code, name, category_id, work_center_id, production_line_id,
               lifecycle_status FROM maintenance.machine_ref WHERE id = ${machineId}`,
  );
  if (!m) throw notFound('MACHINE_NOT_FOUND', 'Machine not found');
  return m;
}

export async function equipmentSummary(
  db: Queryable,
  machineId: string,
  q: { from?: string; to?: string },
  now: Date,
): Promise<EquipmentSummary> {
  const m = await requireMachineRef(db, machineId);
  const w = window(q, now);
  const facts = await breakdownFacts(db, [m.id], w.from, w.to);
  const spans = await downtimeSpans(db, [m.id], w.from, w.to);
  const rel = reliabilityRow(m, facts, spans, w.from.getTime(), w.to.getTime(), now.getTime());
  const counts = await one<{ wos: number; bds: number; last_bd: unknown }>(
    db,
    sql`SELECT
          (SELECT count(*) FROM maintenance.work_order WHERE machine_id = ${m.id} AND ${inList(sql`status`, OPEN_STATUSES)})::int AS wos,
          (SELECT count(*) FROM maintenance.breakdown WHERE machine_id = ${m.id} AND ${inList(sql`status`, OPEN_BREAKDOWN)})::int AS bds,
          (SELECT max(occurred_at) FROM maintenance.breakdown WHERE machine_id = ${m.id} AND status <> 'cancelled') AS last_bd`,
  );
  const next = (await upcoming(db, { machine_id: m.id, days: 366 }, now)).items[0] ?? null;
  const cost = await costReport(db, { machine_id: m.id, from: q.from, to: q.to }, now);
  return {
    machine: machineSummary(m, m.id, m.site_id),
    reliability: rel,
    open_work_orders: counts?.wos ?? 0,
    open_breakdowns: counts?.bds ?? 0,
    next_preventive: next,
    cost_total: (cost.totals.total as string) ?? null,
    currency_code: cost.totals.currency_code as string,
    last_breakdown_at: counts?.last_bd ? iso(counts.last_bd) : null,
  };
}

export async function equipmentCosts(db: Queryable, machineId: string, q: Query, now: Date) {
  await requireMachineRef(db, machineId);
  return costReport(db, { ...q, machine_id: machineId, group: q.group ?? 'month' }, now);
}

/** Chronological maintenance history of a machine (newest first). */
export async function equipmentHistory(
  db: Queryable,
  machineId: string,
  q: z.output<typeof HistoryQuery>,
): Promise<{ machine_id: string; items: TimelineEntry[] }> {
  await requireMachineRef(db, machineId);
  const kinds = new Set(
    (q.kind ?? '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  );
  const want = (k: TimelineEntry['kind']) => kinds.size === 0 || kinds.has(k);
  const range = (col: SQL) =>
    sql`${q.from ? sql`AND ${col} >= ${q.from}::date` : sql``} ${q.to ? sql`AND ${col} < ${q.to}::date + 1` : sql``}`;
  const lim = q.limit;
  const items: TimelineEntry[] = [];
  type R = {
    at: unknown;
    title: string;
    detail: string | null;
    ref: string;
    num: string | null;
    status: string | null;
  };
  const add = (kind: TimelineEntry['kind'], list: R[]) =>
    items.push(
      ...list.map((r) => ({
        at: iso(r.at),
        kind,
        title: r.title,
        detail: r.detail,
        reference_id: r.ref,
        reference_number: r.num,
        status: r.status,
      })),
    );
  if (want('work_order')) {
    add(
      'work_order',
      await rows<R>(
        db,
        sql`SELECT COALESCE(completed_at, created_at) AS at, title, completion_notes AS detail, id AS ref,
                   wo_number AS num, status
            FROM maintenance.work_order WHERE machine_id = ${machineId} AND status <> 'draft'
            ${range(sql`COALESCE(completed_at, created_at)`)} ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('breakdown')) {
    add(
      'breakdown',
      await rows<R>(
        db,
        sql`SELECT occurred_at AS at, title, COALESCE(resolution, symptoms) AS detail, id AS ref,
                   breakdown_number AS num, status
            FROM maintenance.breakdown WHERE machine_id = ${machineId} ${range(sql`occurred_at`)}
            ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('defect')) {
    add(
      'defect',
      await rows<R>(
        db,
        sql`SELECT detected_at AS at, title, description AS detail, id AS ref, defect_number AS num, status
            FROM maintenance.defect WHERE machine_id = ${machineId} ${range(sql`detected_at`)}
            ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('downtime')) {
    add(
      'downtime',
      await rows<R>(
        db,
        sql`SELECT started_at AS at,
                   (CASE WHEN is_planned THEN 'Planned downtime' ELSE 'Unplanned downtime' END) || ' (' || event_category || ')' AS title,
                   (CASE WHEN ended_at IS NULL THEN 'Ongoing'
                         ELSE round(extract(epoch FROM ended_at - started_at) / 60)::int || ' min' END) AS detail,
                   id AS ref, downtime_number AS num, status
            FROM maintenance.downtime_event WHERE machine_id = ${machineId} ${range(sql`started_at`)}
            ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('material')) {
    add(
      'material',
      await rows<R>(
        db,
        sql`SELECT t.occurred_at AS at,
                   (CASE WHEN t.quantity < 0 THEN 'Issued ' ELSE 'Returned ' END) || abs(t.quantity)::text || ' ' || t.uom
                     || ' ' || COALESCE(i.code, '?') AS title,
                   COALESCE(i.name, NULL) AS detail, t.work_order_id AS ref, w.wo_number AS num, t.movement_type AS status
            FROM maintenance.material_transaction t JOIN maintenance.work_order w ON w.id = t.work_order_id
            LEFT JOIN maintenance.item_ref i ON i.id = t.item_id
            WHERE w.machine_id = ${machineId} ${range(sql`t.occurred_at`)} ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('labor')) {
    add(
      'labor',
      await rows<R>(
        db,
        sql`SELECT COALESCE(l.ended_at, l.recorded_at) AS at,
                   COALESCE(e.display_name, 'Technician') || ': ' || l.minutes || ' min' AS title, l.notes AS detail,
                   l.work_order_id AS ref, w.wo_number AS num, l.status
            FROM maintenance.labor_entry l JOIN maintenance.work_order w ON w.id = l.work_order_id
            LEFT JOIN maintenance.employee_ref e ON e.id = l.employee_id
            WHERE w.machine_id = ${machineId} ${range(sql`l.work_date`)} ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('component')) {
    add(
      'component',
      await rows<R>(
        db,
        sql`SELECT c.recorded_at AS at, 'Replaced ' || c.component AS title,
                   concat_ws(' → ', c.removed_serial, c.installed_serial) AS detail, c.work_order_id AS ref,
                   w.wo_number AS num, c.removed_condition AS status
            FROM maintenance.work_order_component_replacement c JOIN maintenance.work_order w ON w.id = c.work_order_id
            WHERE w.machine_id = ${machineId} ${range(sql`c.recorded_at`)} ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('finding')) {
    add(
      'finding',
      await rows<R>(
        db,
        sql`SELECT f.recorded_at AS at, initcap(replace(f.finding_type, '_', ' ')) || COALESCE(': ' || f.component, '') AS title,
                   f.description AS detail, f.work_order_id AS ref, w.wo_number AS num, f.severity AS status
            FROM maintenance.work_order_finding f JOIN maintenance.work_order w ON w.id = f.work_order_id
            WHERE w.machine_id = ${machineId} ${range(sql`f.recorded_at`)} ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  if (want('preventive')) {
    add(
      'preventive',
      await rows<R>(
        db,
        sql`SELECT COALESCE(o.completed_at, o.generated_at) AS at, p.name || ' #' || o.sequence_no AS title,
                   'Due ' || COALESCE(o.due_on::text, o.due_meter::text, '?') || COALESCE(' (' || o.compliance || ')', '') AS detail,
                   o.id AS ref, p.code AS num, o.status
            FROM maintenance.pm_occurrence o JOIN maintenance.pm_plan p ON p.id = o.plan_id
            WHERE o.machine_id = ${machineId} ${range(sql`COALESCE(o.completed_at, o.generated_at)`)}
            ORDER BY 1 DESC LIMIT ${lim}`,
      ),
    );
  }
  items.sort((a, b) => b.at.localeCompare(a.at));
  return { machine_id: machineId, items: items.slice(0, lim) };
}
