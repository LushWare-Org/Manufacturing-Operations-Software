/**
 * Capacity (plan §4.2, §6.6): per work center and time bucket — theoretical, scheduled (calendar),
 * available (net of maintenance and downtime, × efficiency), committed (published reservations),
 * required (the load evaluated) and utilized (actual production) minutes. Capacity plans are
 * saved what-if calculations over a plan, a schedule version or all open orders, with overrides.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateCapacityPlanBody,
  UpdateCapacityPlanBody,
  type CapacityBucket,
  type CapacityPlan,
  type CapacityPlanDetail,
  type PlanningPolicy,
  type ResourceLoad,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { PlanningRecord } from '../domain/rules';
import {
  buckets as makeBuckets,
  clip,
  merge,
  MINUTE,
  minutesWithin,
  subtract,
  zoned,
  addDays,
  type Bucket,
  type Span,
} from '../domain/time';
import { day, isoOrNull, iso, one, rows, toDate, toDateOrNull, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  changed,
  guardedUpdate,
  invalid,
  loadPolicy,
  mins,
  nextNumber,
  notFound,
  patchSet,
  pct,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  requireActiveSite,
  siteZone,
  touch,
  withConflicts,
  cursorWhere,
  page,
} from './common';
import {
  activeReservations,
  executingResources,
  loadResources,
  resourceTimes,
  type ReservationRow,
  type ResourceTimes,
  type SiteResource,
} from './context';
import { commandEnv, type Env } from './events';

// -- computation ---------------------------------------------------------------------------------
export interface LoadItem {
  work_center_id: string;
  start: number;
  end: number;
  minutes: number;
}

export interface Override {
  resource_type: string;
  resource_id: string;
  capacity_units?: number | null;
  efficiency_pct?: string | null;
  extra_minutes_per_day?: number | null;
}

export function applyOverrides(
  resources: SiteResource[],
  overrides: readonly Override[],
): SiteResource[] {
  if (overrides.length === 0) return resources;
  return resources.map((r) => {
    const o = overrides.find((x) => x.resource_id === r.id);
    if (!o) return r;
    return {
      ...r,
      capacity_units: o.capacity_units ?? r.capacity_units,
      efficiency: o.efficiency_pct ? Number(o.efficiency_pct) / 100 : r.efficiency,
      efficiency_pct: o.efficiency_pct ?? r.efficiency_pct,
    };
  });
}

export interface CapacityResult {
  buckets: CapacityBucket[];
  loads: ResourceLoad[];
  available: number;
  committed: number;
  required: number;
}

/**
 * Work-center capacity over buckets. Each load item is spread over its window in proportion to the
 * work center's available time (the work lands on working time), uniformly when there is none.
 */
export function computeCapacity(args: {
  resources: readonly SiteResource[];
  times: ResourceTimes;
  reservations: readonly ReservationRow[];
  loads: readonly LoadItem[];
  buckets: readonly Bucket[];
  policy: PlanningPolicy;
  utilized?: ReadonlyMap<string, Span[]>;
  overrides?: readonly Override[];
}): CapacityResult {
  const { resources, times, policy } = args;
  const centers = resources.filter((r) => r.resource_type === 'work_center');
  const out: CapacityBucket[] = [];
  const loads: ResourceLoad[] = [];
  let tAvail = 0;
  let tCommitted = 0;
  let tRequired = 0;
  const extraPerDay = new Map(
    (args.overrides ?? []).map((o) => [o.resource_id, o.extra_minutes_per_day ?? 0]),
  );
  const workLoads = new Map<string, LoadItem[]>();
  for (const l of args.loads)
    workLoads.set(l.work_center_id, [...(workLoads.get(l.work_center_id) ?? []), l]);

  for (const wc of centers) {
    const exec = executingResources(resources, wc.id);
    const hasLoad = workLoads.has(wc.id);
    if (exec.length === 0 && !hasLoad) continue;
    // net available spans per executing resource (for proportional spreading)
    const net = exec.map((r) => ({
      r,
      working: times.working.get(r.id) ?? [],
      net: merge(
        subtract(
          times.working.get(r.id) ?? [],
          (times.blocks.get(r.id) ?? []).map((b) => [b.start, b.end] as const),
        ),
      ),
    }));
    const availIn = (from: number, to: number) =>
      net.reduce(
        (s, x) =>
          s +
          (x.r.schedulable
            ? minutesWithin(x.net, from, to) * x.r.capacity_units * x.r.efficiency
            : 0),
        0,
      );
    const requiredIn = new Map<number, number>();
    for (const l of workLoads.get(wc.id) ?? []) {
      const span = Math.max(l.end - l.start, MINUTE);
      const totalAvail = availIn(l.start, l.end);
      args.buckets.forEach((b, i) => {
        const s = Math.max(b.start, l.start);
        const e = Math.min(b.end, l.end);
        if (e <= s) return;
        const share = totalAvail > 0 ? availIn(s, e) / totalAvail : (e - s) / span;
        requiredIn.set(i, (requiredIn.get(i) ?? 0) + l.minutes * share);
      });
    }
    let a = 0;
    let c = 0;
    let q = 0;
    let over = 0;
    args.buckets.forEach((b, i) => {
      const units = exec.reduce((s, r) => s + r.capacity_units, 0);
      const theoretical = ((b.end - b.start) / MINUTE) * Math.max(units, 0);
      const scheduled = net.reduce(
        (s, x) => s + minutesWithin(x.working, b.start, b.end) * x.r.capacity_units,
        0,
      );
      const days = (b.end - b.start) / 86_400_000;
      const extra =
        exec.reduce((s, r) => s + (extraPerDay.get(r.id) ?? 0) * days * r.capacity_units, 0) +
        (extraPerDay.get(wc.id) ?? 0) * days;
      const available = availIn(b.start, b.end) + extra;
      const committed = args.reservations
        .filter((x) => exec.some((r) => r.id === x.resource_id))
        .reduce(
          (s, x) =>
            s +
            Math.max(
              0,
              Math.min(b.end, toDate(x.end_at).getTime()) -
                Math.max(b.start, toDate(x.start_at).getTime()),
            ) /
              MINUTE,
          0,
        );
      const required = requiredIn.get(i) ?? 0;
      const utilized = minutesWithin(args.utilized?.get(wc.id) ?? [], b.start, b.end);
      const remaining = available - committed - required;
      const used = committed + required;
      const u = available > 0 ? (used * 100) / available : used > 0 ? Infinity : 0;
      const overloaded = remaining < -0.5;
      if (overloaded) over += 1;
      a += available;
      c += committed;
      q += required;
      out.push({
        resource_type: 'work_center',
        resource_id: wc.id,
        resource_code: wc.code,
        resource_name: wc.name,
        work_center_id: wc.id,
        bucket_start: new Date(b.start).toISOString(),
        bucket_end: new Date(b.end).toISOString(),
        bucket_label: b.label,
        theoretical_minutes: mins(theoretical),
        scheduled_minutes: mins(scheduled),
        available_minutes: mins(available),
        committed_minutes: mins(committed),
        required_minutes: mins(required),
        utilized_minutes: mins(utilized),
        remaining_minutes: mins(remaining),
        utilization_pct: Number.isFinite(u) ? u.toFixed(1) : null,
        overloaded,
        underutilized: available > 0 && u < policy.underutilized_threshold_pct,
      });
    });
    tAvail += a;
    tCommitted += c;
    tRequired += q;
    const util = a > 0 ? ((c + q) * 100) / a : null;
    loads.push({
      resource_type: 'work_center',
      resource_id: wc.id,
      resource_code: wc.code,
      resource_name: wc.name,
      available_minutes: mins(a),
      committed_minutes: mins(c),
      required_minutes: mins(q),
      utilization_pct: util === null ? (c + q > 0 ? null : '0.0') : util.toFixed(1),
      overloaded_buckets: over,
      is_bottleneck:
        (util === null && c + q > 0) || (util !== null && util >= policy.bottleneck_threshold_pct),
    });
  }
  loads.sort((x, y) => Number(y.utilization_pct ?? 1e9) - Number(x.utilization_pct ?? 1e9));
  return { buckets: out, loads, available: tAvail, committed: tCommitted, required: tRequired };
}

/** Actual production spans per work center (operation progress joined to routings). */
export async function utilizedSpans(
  db: Queryable,
  siteId: string,
  from: number,
  to: number,
  now: number,
) {
  const progress = await rows<{
    order_id: string;
    operation_code: string;
    actual_start_at: unknown;
    actual_end_at: unknown;
    operations: { operation_code: string; work_center_id: string }[] | null;
  }>(
    db,
    sql`SELECT p.order_id, p.operation_code, p.actual_start_at, p.actual_end_at, r.operations
        FROM planning.operation_progress p
        JOIN planning.production_order_ref o ON o.id = p.order_id
        LEFT JOIN planning.routing_ref r ON r.id = o.routing_id
        WHERE o.site_id = ${siteId} AND p.actual_start_at IS NOT NULL AND p.actual_start_at < ${new Date(to)}
          AND (p.actual_end_at IS NULL OR p.actual_end_at > ${new Date(from)})`,
  );
  const out = new Map<string, Span[]>();
  for (const p of progress) {
    const wc = p.operations?.find((o) => o.operation_code === p.operation_code)?.work_center_id;
    if (!wc) continue;
    const s = toDate(p.actual_start_at).getTime();
    const e = toDateOrNull(p.actual_end_at)?.getTime() ?? now;
    if (e > s) out.set(wc, [...(out.get(wc) ?? []), [s, e] as const]);
  }
  for (const [k, v] of out) out.set(k, clip(merge(v), from, to));
  return out;
}

/** Bucket size for a window: days up to ~5 weeks, then weeks, then months. */
export const bucketSizeFor = (fromDay: string, toDay: string): 'day' | 'week' | 'month' => {
  const days = (Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000 + 1;
  return days <= 35 ? 'day' : days <= 190 ? 'week' : 'month';
};

// -- loads of the three sources ------------------------------------------------------------------
interface RoutingOps {
  operations: {
    operation_code: string;
    work_center_id: string;
    setup_minutes: string;
    run_minutes_per_unit: string;
  }[];
}

/** Routing load (setup + run × quantity) per work center of orders in a window. */
export async function orderLoads(
  db: Queryable,
  orders: readonly { order_id: string; quantity: number; start: number; end: number }[],
): Promise<LoadItem[]> {
  if (orders.length === 0) return [];
  const list = await rows<{ id: string; routing: RoutingOps | null; done: string[] | null }>(
    db,
    sql`SELECT o.id, (SELECT row_to_json(x) FROM (SELECT r.operations) x) AS routing,
               (SELECT array_agg(p.operation_code) FROM planning.operation_progress p
                 WHERE p.order_id = o.id AND p.status IN ('completed', 'skipped', 'cancelled')) AS done
        FROM planning.production_order_ref o LEFT JOIN planning.routing_ref r ON r.id = o.routing_id
        WHERE o.id IN (${sql.join(
          orders.map((x) => sql`${x.order_id}`),
          sql`, `,
        )})`,
  );
  const byId = new Map(list.map((l) => [l.id, l]));
  const out: LoadItem[] = [];
  for (const o of orders) {
    const r = byId.get(o.order_id);
    for (const op of r?.routing?.operations ?? []) {
      if ((r?.done ?? []).includes(op.operation_code)) continue;
      out.push({
        work_center_id: op.work_center_id,
        start: o.start,
        end: Math.max(o.end, o.start + MINUTE),
        minutes: Number(op.setup_minutes) + Number(op.run_minutes_per_unit) * o.quantity,
      });
    }
  }
  return out;
}

/** Loads of a schedule version (each placed operation in its own time window). */
export async function versionLoads(db: Queryable, versionId: string): Promise<LoadItem[]> {
  const ops = await rows<{
    work_center_id: string | null;
    start_at: unknown;
    end_at: unknown;
    setup_minutes: string;
    run_minutes: string;
    changeover_minutes: string;
  }>(
    db,
    sql`SELECT work_center_id, start_at, end_at, setup_minutes::text, run_minutes::text, changeover_minutes::text
        FROM planning.scheduled_operation WHERE version_id = ${versionId} AND start_at IS NOT NULL`,
  );
  return ops
    .filter((o) => o.work_center_id)
    .map((o) => ({
      work_center_id: o.work_center_id!,
      start: toDate(o.start_at).getTime(),
      end: toDate(o.end_at).getTime(),
      minutes: Number(o.setup_minutes) + Number(o.run_minutes) + Number(o.changeover_minutes),
    }));
}

// -- capacity plans ------------------------------------------------------------------------------
interface CapacityPlanRow {
  id: string;
  site_id: string;
  capacity_plan_number: string;
  name: string;
  source_type: 'plan' | 'schedule_version' | 'open_orders';
  plan_id: string | null;
  schedule_version_id: string | null;
  window_start: unknown;
  window_end: unknown;
  bucket: 'day' | 'week' | 'month';
  overrides: Override[];
  notes: string | null;
  status: 'draft' | 'calculated';
  last_calculated_at: unknown;
  result: {
    summary: CapacityPlan['summary'];
    resources: ResourceLoad[];
    buckets: CapacityBucket[];
  } | null;
  version: number;
  created_at: unknown;
}

const CP = sql`SELECT * FROM planning.capacity_plan`;

const cpView = (r: CapacityPlanRow): CapacityPlan => ({
  id: r.id,
  site_id: r.site_id,
  capacity_plan_number: r.capacity_plan_number,
  name: r.name,
  source_type: r.source_type,
  plan_id: r.plan_id,
  schedule_version_id: r.schedule_version_id,
  window_start: day(r.window_start),
  window_end: day(r.window_end),
  bucket: r.bucket,
  overrides: r.overrides as CapacityPlan['overrides'],
  notes: r.notes,
  status: r.status,
  last_calculated_at: isoOrNull(r.last_calculated_at),
  summary: r.result?.summary ?? null,
  version: r.version,
  created_at: iso(r.created_at),
});

export async function listCapacityPlans(
  db: Queryable,
  q: { site_id?: string; cursor?: string; limit: number },
) {
  const list = await rows<CapacityPlanRow>(
    db,
    sql`${CP} WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null, cursorWhere(q.cursor)])}
        ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(list.map(cpView), q.limit, (r) => r.created_at);
}

export async function capacityPlanDetail(db: Queryable, id: string): Promise<CapacityPlanDetail> {
  const r = await one<CapacityPlanRow>(db, sql`${CP} WHERE id = ${id}`);
  if (!r) throw notFound('CAPACITY_PLAN_NOT_FOUND', 'Capacity plan not found');
  return { ...cpView(r), resources: r.result?.resources ?? [], buckets: r.result?.buckets ?? [] };
}

async function checkSource(
  db: Queryable,
  siteId: string,
  b: { source_type?: string; plan_id?: string | null; schedule_version_id?: string | null },
) {
  if (b.source_type === 'plan') {
    if (!b.plan_id) throw invalid('PLAN_REQUIRED', 'Choose the production plan', 'plan_id');
    const p = await one<{ site_id: string }>(
      db,
      sql`SELECT site_id FROM planning.production_plan WHERE id = ${b.plan_id}`,
    );
    if (!p || p.site_id !== siteId)
      throw invalid('PLAN_NOT_FOUND', 'Production plan not found in this plant', 'plan_id');
  }
  if (b.source_type === 'schedule_version') {
    if (!b.schedule_version_id)
      throw invalid('VERSION_REQUIRED', 'Choose the schedule version', 'schedule_version_id');
    const v = await one<{ site_id: string }>(
      db,
      sql`SELECT site_id FROM planning.schedule_version WHERE id = ${b.schedule_version_id}`,
    );
    if (!v || v.site_id !== siteId)
      throw invalid(
        'VERSION_NOT_FOUND',
        'Schedule version not found in this plant',
        'schedule_version_id',
      );
  }
}

export const CreateCapacityPlan = defineCommand({
  type: 'planning.CreateCapacityPlan.v1',
  permission: null,
  schema: CreateCapacityPlanBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CAPACITY_CALCULATE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.window_end < b.window_start)
      throw invalid('WINDOW_INVALID', 'The window must end on or after its start', 'window_end');
    await checkSource(ctx.tx, b.site_id, b);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'capacity_plan', 'CP-');
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO planning.capacity_plan (id, tenant_id, site_id, capacity_plan_number, name, source_type, plan_id,
          schedule_version_id, window_start, window_end, bucket, overrides, notes, status, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.name}, ${b.source_type},
          ${b.source_type === 'plan' ? (b.plan_id ?? null) : null},
          ${b.source_type === 'schedule_version' ? (b.schedule_version_id ?? null) : null},
          ${b.window_start}::date, ${b.window_end}::date, ${b.bucket}, ${JSON.stringify(b.overrides)}::jsonb,
          ${b.notes ?? null}, 'draft', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'capacity_plan',
      resourceId: id,
      changes: changed({ name: b.name, source_type: b.source_type }),
    });
    return capacityPlanDetail(ctx.tx, id);
  },
});

export const UpdateCapacityPlan = defineCommand({
  type: 'planning.UpdateCapacityPlan.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCapacityPlanBody }),
  async handle({ id, changes }, ctx) {
    const r = await one<CapacityPlanRow>(ctx.tx, sql`${CP} WHERE id = ${id} FOR UPDATE`);
    if (!r) throw notFound('CAPACITY_PLAN_NOT_FOUND', 'Capacity plan not found');
    authorize(ctx.principal, P.CAPACITY_CALCULATE, r.site_id);
    checkVersion(ctx, r.version, `Capacity plan ${r.capacity_plan_number}`);
    const merged = {
      ...r,
      ...changes,
      window_start: changes.window_start ?? day(r.window_start),
      window_end: changes.window_end ?? day(r.window_end),
    };
    if (merged.window_end < merged.window_start)
      throw invalid('WINDOW_INVALID', 'The window must end on or after its start', 'window_end');
    await checkSource(ctx.tx, r.site_id, merged);
    const set = patchSet(
      changes,
      [
        'name',
        'source_type',
        'plan_id',
        'schedule_version_id',
        'window_start',
        'window_end',
        'bucket',
        'notes',
      ],
      [],
    );
    if (changes.overrides !== undefined)
      set.push(sql`overrides = ${JSON.stringify(changes.overrides)}::jsonb`);
    // Inputs changed: the saved result no longer matches.
    set.push(sql`status = 'draft'`);
    await guardedUpdate(
      ctx.tx,
      'capacity_plan',
      id,
      r.version,
      sql.join([...set, touch(ctx)], sql`, `),
    );
    ctx.audit({ resourceType: 'capacity_plan', resourceId: id, changes: changed(changes) });
    return capacityPlanDetail(ctx.tx, id);
  },
});

/** Calculates a capacity plan and stores the result. */
export async function calculateCapacityPlan(env: Env, id: string): Promise<CapacityPlanDetail> {
  const r = await one<CapacityPlanRow>(env.tx, sql`${CP} WHERE id = ${id} FOR UPDATE`);
  if (!r) throw notFound('CAPACITY_PLAN_NOT_FOUND', 'Capacity plan not found');
  const policy = await loadPolicy(env.tx);
  const tz = await siteZone(env.tx, r.site_id);
  const fromDay = day(r.window_start);
  const toDay = day(r.window_end);
  const from = zoned(fromDay, '00:00', tz);
  const to = zoned(addDays(toDay, 1), '00:00', tz);
  const now = env.now.getTime();
  const resources = applyOverrides(await loadResources(env.tx, r.site_id), r.overrides);
  const times = await resourceTimes(env.tx, r.site_id, resources, from, to, policy, now);
  let excludeSchedule: string | null = null;
  let loads: LoadItem[];
  if (r.source_type === 'schedule_version' && r.schedule_version_id) {
    const v = await one<{ schedule_id: string; status: string }>(
      env.tx,
      sql`SELECT schedule_id, status FROM planning.schedule_version WHERE id = ${r.schedule_version_id}`,
    );
    // A published version's reservations are its own load, not "committed" capacity.
    excludeSchedule = v?.schedule_id ?? null;
    loads = await versionLoads(env.tx, r.schedule_version_id);
  } else {
    const orders =
      r.source_type === 'plan' && r.plan_id
        ? await rows<{ order_id: string; quantity: string; start: unknown; end: unknown }>(
            env.tx,
            sql`SELECT po.production_order_id AS order_id,
                       -- quantityToMake: the plan's quantity already left out earlier output
                       LEAST(po.planned_quantity,
                             GREATEST(GREATEST(o.planned_quantity, po.planned_quantity) - o.finished_good_quantity, 0)
                       )::text AS quantity,
                       po.planned_start_at AS start, po.planned_end_at AS "end"
                FROM planning.production_plan_order po
                JOIN planning.production_order_ref o ON o.id = po.production_order_id
                WHERE po.plan_id = ${r.plan_id}`,
          )
        : await rows<{ order_id: string; quantity: string; start: unknown; end: unknown }>(
            env.tx,
            sql`SELECT id AS order_id, GREATEST(planned_quantity - finished_good_quantity, 0)::text AS quantity,
                       planned_start_at AS start, planned_end_at AS "end"
                FROM planning.production_order_ref
                WHERE site_id = ${r.site_id} AND status IN (${sql.join(
                  PLANNABLE_ORDER.map((s) => sql`${s}`),
                  sql`, `,
                )})
                  AND (planned_end_at IS NULL OR planned_end_at >= ${new Date(from)})
                  AND (planned_start_at IS NULL OR planned_start_at < ${new Date(to)})`,
          );
    loads = await orderLoads(
      env.tx,
      orders.map((o) => {
        const s = Math.max(toDateOrNull(o.start)?.getTime() ?? from, from);
        const e = Math.min(toDateOrNull(o.end)?.getTime() ?? to, to);
        return {
          order_id: o.order_id,
          quantity: Number(o.quantity),
          start: s,
          end: e > s ? e : to,
        };
      }),
    );
  }
  const reservations = await activeReservations(env.tx, r.site_id, from, to, excludeSchedule);
  const utilized = await utilizedSpans(env.tx, r.site_id, from, to, now);
  const result = computeCapacity({
    resources,
    times,
    reservations,
    loads,
    buckets: makeBuckets(fromDay, toDay, r.bucket, tz),
    policy,
    utilized,
    overrides: r.overrides,
  });
  const summary: NonNullable<CapacityPlan['summary']> = {
    available_minutes: mins(result.available),
    committed_minutes: mins(result.committed),
    required_minutes: mins(result.required),
    utilization_pct: pct(result.committed + result.required, result.available),
    overloaded_resources: result.loads.filter((l) => l.overloaded_buckets > 0).length,
    underutilized_resources: result.loads.filter(
      (l) =>
        l.utilization_pct !== null &&
        Number(l.utilization_pct) < policy.underutilized_threshold_pct,
    ).length,
    bottlenecks: result.loads.filter((l) => l.is_bottleneck).map((l) => l.resource_code),
  };
  await guardedUpdate(
    env.tx,
    'capacity_plan',
    id,
    r.version,
    sql`status = 'calculated', last_calculated_at = ${env.now},
        result = ${JSON.stringify({ summary, resources: result.loads, buckets: result.buckets })}::jsonb, ${touch(env)}`,
  );
  const overloaded = result.loads.filter((l) => l.overloaded_buckets > 0);
  if (overloaded.length > 0) {
    env.sink(
      PlanningRecord.of('CapacityPlan', 'capacity', { id, tenant_id: env.tenantId }).event(
        'shortage_identified',
        env.now,
        {
          source: 'capacity_plan',
          capacity_plan_id: id,
          capacity_plan_number: r.capacity_plan_number,
          site_id: r.site_id,
          window_start: fromDay,
          window_end: toDay,
          resources: overloaded.map((l) => ({
            resource_id: l.resource_id,
            resource_code: l.resource_code,
            required_minutes: l.required_minutes,
            committed_minutes: l.committed_minutes,
            available_minutes: l.available_minutes,
            overloaded_buckets: l.overloaded_buckets,
          })),
        },
        r.site_id,
      ),
    );
  }
  return capacityPlanDetail(env.tx, id);
}

export const CalculateCapacityPlan = defineCommand({
  type: 'planning.CalculateCapacityPlan.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await one<{ site_id: string; version: number; capacity_plan_number: string }>(
      ctx.tx,
      sql`SELECT site_id, version, capacity_plan_number FROM planning.capacity_plan WHERE id = ${id}`,
    );
    if (!r) throw notFound('CAPACITY_PLAN_NOT_FOUND', 'Capacity plan not found');
    authorize(ctx.principal, P.CAPACITY_CALCULATE, r.site_id);
    checkVersion(ctx, r.version, `Capacity plan ${r.capacity_plan_number}`);
    const result = await calculateCapacityPlan(commandEnv(ctx), id);
    ctx.audit({
      resourceType: 'capacity_plan',
      resourceId: id,
      changes: changed({ calculated_at: ctx.now.toISOString() }),
    });
    return result;
  },
});
