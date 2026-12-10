/**
 * Planning dashboard and KPIs (plan §10). Every KPI states its formula and the counts it was
 * computed from, so a number can be traced back to records.
 */
import { sql } from 'drizzle-orm';
import type { KpiReport, KpiValue, PlanningDashboard } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { addDays, clip, isoWeekday, merge, totalMinutes, zoned } from '../domain/time';
import { day, dayOrNull, one, rows, toDate, toDateOrNull } from '../infrastructure/sql';
import { inList, loadPolicy, localDay, pct, PLANNABLE_ORDER, siteZone } from './common';
import { loadResources, resourceTimes, profiles, employeeSpans } from './context';
import { materialsFor } from './availability';

const site = (column: string, siteId: string | undefined) =>
  siteId ? sql`AND ${sql.raw(column)} = ${siteId}` : sql``;

export async function dashboard(
  db: Queryable,
  q: { site_id?: string },
  now: Date,
): Promise<PlanningDashboard> {
  const policy = await loadPolicy(db);
  const plans = await rows<{ status: string; n: number }>(
    db,
    sql`SELECT status, COUNT(*)::int AS n FROM planning.production_plan WHERE NOT is_scenario ${site('site_id', q.site_id)} GROUP BY status`,
  );
  const byStatus = Object.fromEntries(plans.map((p) => [p.status, p.n]));
  const counts = await one<Record<string, number>>(
    db,
    sql`SELECT
      (SELECT COUNT(DISTINCT po.production_order_id)::int FROM planning.production_plan_order po
         JOIN planning.production_plan p ON p.id = po.plan_id
         JOIN planning.production_order_ref o ON o.id = po.production_order_id
        WHERE NOT p.is_scenario AND p.status IN ('approved', 'released', 'active') ${site('p.site_id', q.site_id)}
          AND ${inList(sql`o.status`, PLANNABLE_ORDER)}
          AND NOT EXISTS (SELECT 1 FROM planning.scheduled_operation so JOIN planning.schedule_version v ON v.id = so.version_id
                          WHERE v.status = 'published' AND so.production_order_id = po.production_order_id)) AS awaiting,
      (SELECT COUNT(DISTINCT so.production_order_id)::int FROM planning.scheduled_operation so
         JOIN planning.schedule_version v ON v.id = so.version_id WHERE v.status = 'published' ${site('so.site_id', q.site_id)}) AS scheduled,
      (SELECT COUNT(*)::int FROM planning.production_schedule WHERE status = 'published' ${site('site_id', q.site_id)}) AS published,
      (SELECT COUNT(*)::int FROM planning.schedule_conflict c JOIN planning.schedule_version v ON v.id = c.version_id
        WHERE v.status IN ('published', 'draft', 'pending_approval', 'approved') AND c.severity = 'hard' ${site('c.site_id', q.site_id)}) AS conflicts,
      (SELECT COUNT(*)::int FROM planning.planning_exception WHERE status IN ('open', 'acknowledged', 'revision_created') ${site('site_id', q.site_id)}) AS exceptions,
      (SELECT COUNT(*)::int FROM planning.production_order_ref WHERE ${inList(sql`status`, PLANNABLE_ORDER)}
         AND planned_end_at < ${now} ${site('site_id', q.site_id)}) AS overdue,
      (SELECT COUNT(DISTINCT so.production_order_id)::int FROM planning.scheduled_operation so
         JOIN planning.schedule_version v ON v.id = so.version_id WHERE v.status = 'published' AND so.late_minutes > 0
         ${site('so.site_id', q.site_id)}) AS at_risk,
      (SELECT COUNT(*)::int FROM planning.schedule_revision WHERE status IN ('draft', 'pending_approval', 'approved') ${site('site_id', q.site_id)}) AS revisions,
      (SELECT COUNT(*)::int FROM planning.scheduling_run WHERE requested_at > ${new Date(now.getTime() - 7 * 86_400_000)} ${site('site_id', q.site_id)}) AS runs`,
  );
  const exByType = await rows<{ exception_type: string; n: number }>(
    db,
    sql`SELECT exception_type, COUNT(*)::int AS n FROM planning.planning_exception
        WHERE status IN ('open', 'acknowledged', 'revision_created') ${site('site_id', q.site_id)} GROUP BY exception_type`,
  );
  const upcoming = await rows<{
    id: string;
    order_number: string;
    operation_code: string | null;
    resource_id: string | null;
    code: string | null;
    name: string | null;
    start_at: unknown;
    end_at: unknown;
  }>(
    db,
    sql`SELECT so.id, so.order_number, so.operation_code, so.resource_id,
               COALESCE(m.machine_code, w.code, c.code) AS code, COALESCE(m.name, w.name, c.name) AS name, so.start_at, so.end_at
        FROM planning.scheduled_operation so JOIN planning.schedule_version v ON v.id = so.version_id AND v.status = 'published'
        LEFT JOIN planning.machine_ref m ON m.id = so.resource_id
        LEFT JOIN planning.workstation_ref w ON w.id = so.resource_id
        LEFT JOIN planning.work_center_ref c ON c.id = so.resource_id
        WHERE so.start_at >= ${now} ${site('so.site_id', q.site_id)} ORDER BY so.start_at LIMIT 10`,
  );
  // utilization of the next 7 days (per plant only: calendars are plant-local)
  let machineUtil: string | null = null;
  let workforceUtil: string | null = null;
  let readiness: string | null = null;
  let shortages: number;
  const bottlenecks: PlanningDashboard['bottlenecks'] = [];
  if (q.site_id) {
    const from = now.getTime();
    const to = from + 7 * 86_400_000;
    const resources = (await loadResources(db, q.site_id)).filter(
      (r) => r.resource_type === 'machine' && r.schedulable,
    );
    const times = await resourceTimes(db, q.site_id, resources, from, to, policy, from);
    const res = await rows<{
      resource_id: string;
      start_at: unknown;
      end_at: unknown;
      resource_type: string;
    }>(
      db,
      sql`SELECT resource_id, resource_type, start_at, end_at FROM planning.resource_reservation
          WHERE site_id = ${q.site_id} AND status = 'active' AND start_at < ${new Date(to)} AND end_at > ${new Date(from)}`,
    );
    let working = 0;
    let used = 0;
    for (const r of resources) {
      const w = totalMinutes(times.working.get(r.id) ?? []) * r.capacity_units;
      const u = totalMinutes(
        clip(
          merge(
            res
              .filter((x) => x.resource_id === r.id)
              .map((x) => [toDate(x.start_at).getTime(), toDate(x.end_at).getTime()] as const),
          ),
          from,
          to,
        ),
      );
      working += w;
      used += u;
      if (w > 0 && (u * 100) / w >= policy.bottleneck_threshold_pct)
        bottlenecks.push({
          resource_id: r.id,
          resource_code: r.code,
          utilization_pct: ((u * 100) / w).toFixed(1),
        });
    }
    machineUtil = pct(used, working);
    const people = await profiles(db, q.site_id);
    const rostered = people.reduce(
      (s, p) => s + totalMinutes(employeeSpans(p, q.site_id!, from, to).roster),
      0,
    );
    const assigned = totalMinutes(
      clip(
        merge(
          res
            .filter((x) => x.resource_type === 'employee')
            .map((x) => [toDate(x.start_at).getTime(), toDate(x.end_at).getTime()] as const),
        ),
        from,
        to,
      ),
    );
    workforceUtil = pct(assigned, rostered);
    const m = await materialsFor(db, { site_id: q.site_id }, now);
    readiness = m.readiness_pct;
    shortages = m.materials.filter((x) => x.status === 'short' || x.status === 'partial').length;
  } else {
    shortages =
      (
        await one<{ n: number }>(
          db,
          sql`SELECT COUNT(DISTINCT item_id)::int AS n FROM planning.order_material_shortage`,
        )
      )?.n ?? 0;
  }
  return {
    plans_by_status: byStatus,
    active_plans: (byStatus.released ?? 0) + (byStatus.active ?? 0),
    approved_plans: byStatus.approved ?? 0,
    orders_awaiting_scheduling: counts?.awaiting ?? 0,
    scheduled_orders: counts?.scheduled ?? 0,
    published_schedules: counts?.published ?? 0,
    machine_utilization_pct: machineUtil,
    workforce_utilization_pct: workforceUtil,
    material_readiness_pct: readiness,
    material_shortages: shortages,
    open_conflicts: counts?.conflicts ?? 0,
    open_exceptions: counts?.exceptions ?? 0,
    exceptions_by_type: Object.fromEntries(exByType.map((e) => [e.exception_type, e.n])),
    overdue_orders: counts?.overdue ?? 0,
    orders_at_risk: counts?.at_risk ?? 0,
    revisions_pending: counts?.revisions ?? 0,
    bottlenecks: bottlenecks.sort((a, b) => Number(b.utilization_pct) - Number(a.utilization_pct)),
    upcoming: upcoming.map((u) => ({
      scheduled_operation_id: u.id,
      order_number: u.order_number,
      operation_code: u.operation_code,
      resource: u.resource_id
        ? { id: u.resource_id, code: u.code ?? '?', name: u.name ?? '' }
        : null,
      start_at: toDate(u.start_at).toISOString(),
      end_at: toDate(u.end_at).toISOString(),
    })),
    runs_last_7_days: counts?.runs ?? 0,
  };
}

const kpi = (
  key: string,
  label: string,
  unit: KpiValue['unit'],
  num: number | null,
  den: number | null,
  formula: string,
  value?: string | null,
): KpiValue => ({
  key,
  label,
  unit,
  numerator: num,
  denominator: den,
  value:
    value !== undefined
      ? value
      : unit === '%'
        ? den && num !== null
          ? pct(num, den)
          : null
        : num === null
          ? null
          : String(num),
  formula,
});

interface OpActual {
  start_at: unknown;
  actual_start_at: unknown;
}

async function adherence(
  db: Queryable,
  siteId: string | undefined,
  from: Date,
  to: Date,
  tolerance: number,
) {
  const list = await rows<OpActual>(
    db,
    sql`SELECT so.start_at, p.actual_start_at FROM planning.scheduled_operation so
        JOIN planning.schedule_version v ON v.id = so.version_id AND v.status IN ('published', 'superseded')
        JOIN planning.operation_progress p ON p.order_id = so.production_order_id AND p.operation_code = so.operation_code
        WHERE so.start_at >= ${from} AND so.start_at < ${to} AND p.actual_start_at IS NOT NULL
          AND (v.status = 'published' OR v.superseded_at > so.start_at) ${site('so.site_id', siteId)}`,
  );
  const ok = list.filter(
    (x) =>
      Math.abs(toDate(x.actual_start_at).getTime() - toDate(x.start_at).getTime()) <=
      tolerance * 60_000,
  ).length;
  return { ok, total: list.length };
}

async function onTime(db: Queryable, siteId: string | undefined, from: Date, to: Date) {
  const list = await rows<{ actual_end_at: unknown; due: unknown; planned_end_at: unknown }>(
    db,
    sql`SELECT o.actual_end_at, (SELECT MAX(po.due_date) FROM planning.production_plan_order po WHERE po.production_order_id = o.id) AS due,
               o.planned_end_at
        FROM planning.production_order_ref o
        WHERE o.actual_end_at >= ${from} AND o.actual_end_at < ${to} ${site('o.site_id', siteId)}`,
  );
  let ok = 0;
  let total = 0;
  for (const o of list) {
    const due = dayOrNull(o.due)
      ? Date.parse(`${dayOrNull(o.due)}T23:59:59.999Z`)
      : (toDateOrNull(o.planned_end_at)?.getTime() ?? null);
    if (due === null) continue;
    total += 1;
    if (toDate(o.actual_end_at).getTime() <= due) ok += 1;
  }
  return { ok, total };
}

export async function kpis(
  db: Queryable,
  q: { site_id?: string; from?: string; to?: string },
  now: Date,
): Promise<KpiReport> {
  const policy = await loadPolicy(db);
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const toDay = q.to ?? localDay(now, tz);
  const fromDay = q.from ?? addDays(toDay, -27);
  const from = new Date(zoned(fromDay, '00:00', tz));
  const to = new Date(zoned(addDays(toDay, 1), '00:00', tz));
  const adh = await adherence(db, q.site_id, from, to, policy.adherence_tolerance_minutes);
  const ot = await onTime(db, q.site_id, from, to);
  const attainment = await one<{ planned: string | null; done: string | null }>(
    db,
    sql`SELECT SUM(po.planned_quantity)::text AS planned, SUM(LEAST(o.finished_good_quantity, po.planned_quantity))::text AS done
        FROM planning.production_plan_order po
        JOIN planning.production_plan p ON p.id = po.plan_id
        JOIN planning.production_order_ref o ON o.id = po.production_order_id
        WHERE NOT p.is_scenario AND p.status IN ('released', 'active', 'completed')
          AND p.period_start <= ${toDay}::date AND p.period_end >= ${fromDay}::date ${site('p.site_id', q.site_id)}`,
  );
  const runs = await one<{ total: number; ok: number; avg_ms: number | null }>(
    db,
    sql`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'completed')::int AS ok, AVG(duration_ms)::float AS avg_ms
        FROM planning.scheduling_run WHERE requested_at >= ${from} AND requested_at < ${to} ${site('site_id', q.site_id)}`,
  );
  const revs = await rows<{ revision_type: string; n: number }>(
    db,
    sql`SELECT revision_type, COUNT(*)::int AS n FROM planning.schedule_revision
        WHERE created_at >= ${from} AND created_at < ${to} ${site('site_id', q.site_id)} GROUP BY revision_type ORDER BY n DESC`,
  );
  const published = await one<{ versions: number; revisions: number }>(
    db,
    sql`SELECT COUNT(*) FILTER (WHERE published_at IS NOT NULL)::int AS versions,
               COUNT(*) FILTER (WHERE published_at IS NOT NULL AND kind = 'revision')::int AS revisions
        FROM planning.schedule_version WHERE published_at >= ${from} AND published_at < ${to} ${site('site_id', q.site_id)}`,
  );
  const exc = await one<{ raised: number; resolved: number; hours: number | null }>(
    db,
    sql`SELECT COUNT(*)::int AS raised, COUNT(*) FILTER (WHERE resolved_at IS NOT NULL)::int AS resolved,
               AVG(EXTRACT(EPOCH FROM (resolved_at - created_at)) / 3600) FILTER (WHERE resolved_at IS NOT NULL)::float AS hours
        FROM planning.planning_exception WHERE created_at >= ${from} AND created_at < ${to} ${site('site_id', q.site_id)}`,
  );
  let util: KpiValue = kpi(
    'capacity_utilization',
    'Capacity utilization (reserved / working)',
    '%',
    null,
    null,
    'Σ reserved machine minutes ÷ Σ working machine minutes (one plant)',
  );
  if (q.site_id) {
    const resources = (await loadResources(db, q.site_id)).filter(
      (r) => r.resource_type === 'machine' && r.schedulable,
    );
    const times = await resourceTimes(
      db,
      q.site_id,
      resources,
      from.getTime(),
      to.getTime(),
      policy,
      now.getTime(),
    );
    const res = await rows<{ resource_id: string; start_at: unknown; end_at: unknown }>(
      db,
      sql`SELECT resource_id, start_at, end_at FROM planning.resource_reservation
          WHERE site_id = ${q.site_id} AND resource_type = 'machine' AND start_at < ${to} AND end_at > ${from}
            AND (status = 'active' OR released_reason LIKE 'Superseded%')`,
    );
    const working = resources.reduce(
      (s, r) => s + totalMinutes(times.working.get(r.id) ?? []) * r.capacity_units,
      0,
    );
    const used = resources.reduce(
      (s, r) =>
        s +
        totalMinutes(
          clip(
            merge(
              res
                .filter((x) => x.resource_id === r.id)
                .map((x) => [toDate(x.start_at).getTime(), toDate(x.end_at).getTime()] as const),
            ),
            from.getTime(),
            to.getTime(),
          ),
        ),
      0,
    );
    util = kpi(
      'capacity_utilization',
      'Capacity utilization (reserved / working)',
      '%',
      Math.round(used),
      Math.round(working),
      'Σ reserved machine minutes ÷ Σ working machine minutes',
    );
  }
  const planned = Number(attainment?.planned ?? 0);
  const done = Number(attainment?.done ?? 0);
  const list: KpiValue[] = [
    kpi(
      'schedule_adherence',
      'Schedule adherence',
      '%',
      adh.ok,
      adh.total,
      `Operations started within ±${policy.adherence_tolerance_minutes} min of plan ÷ operations started`,
    ),
    kpi(
      'on_time_completion',
      'On-time order completion',
      '%',
      ot.ok,
      ot.total,
      'Orders finished by their due date ÷ orders finished',
    ),
    kpi(
      'plan_attainment',
      'Plan attainment',
      '%',
      Math.round(done),
      Math.round(planned),
      'Σ min(good output, planned) ÷ Σ planned quantity of released plans',
    ),
    util,
    kpi(
      'schedule_stability',
      'Schedule stability',
      '%',
      (published?.versions ?? 0) - (published?.revisions ?? 0),
      published?.versions ?? 0,
      'Published versions that were not revisions ÷ published versions',
    ),
    kpi(
      'revisions',
      'Schedule revisions',
      'count',
      revs.reduce((s, r) => s + r.n, 0),
      null,
      'Revisions created in the period',
    ),
    kpi(
      'run_success',
      'Scheduling run success',
      '%',
      runs?.ok ?? 0,
      runs?.total ?? 0,
      'Completed runs ÷ runs',
    ),
    kpi(
      'run_duration',
      'Average run duration',
      'ms',
      runs?.avg_ms === null || runs?.avg_ms === undefined ? null : Math.round(runs.avg_ms),
      null,
      'Mean engine time per run',
    ),
    kpi(
      'exceptions_raised',
      'Planning exceptions raised',
      'count',
      exc?.raised ?? 0,
      null,
      'Exceptions raised in the period',
    ),
    kpi(
      'exception_resolution',
      'Average exception resolution',
      'h',
      null,
      null,
      'Mean hours from raise to resolution',
      exc?.hours === null || exc?.hours === undefined ? null : exc.hours.toFixed(1),
    ),
  ];
  // weekly series
  const weekly: KpiReport['weekly'] = [];
  let w = addDays(fromDay, 1 - isoWeekday(fromDay));
  while (w <= toDay && weekly.length < 60) {
    const ws = new Date(zoned(w, '00:00', tz));
    const we = new Date(zoned(addDays(w, 7), '00:00', tz));
    const a = await adherence(db, q.site_id, ws, we, policy.adherence_tolerance_minutes);
    const o = await onTime(db, q.site_id, ws, we);
    weekly.push({
      week: w,
      values: { schedule_adherence: pct(a.ok, a.total), on_time_completion: pct(o.ok, o.total) },
    });
    w = addDays(w, 7);
  }
  return {
    from: fromDay,
    to: toDay,
    kpis: list,
    weekly,
    revision_reasons: revs.map((r) => ({ revision_type: r.revision_type, count: r.n })),
  };
}

export { day };
