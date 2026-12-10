/**
 * Plan evaluation (plan §4.1–4.5): the rough-cut check of a production plan against capacity
 * (work-center load per bucket), materials (time-phased netting) and labor (qualified people's
 * rostered time). The result is stored with the plan revision and the data freshness it used, so
 * an approval can show what the plan was checked against.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { LaborLine, PlanEvaluation, PlanIssue } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { PlanningRecord } from '../domain/rules';
import { addDays, buckets, totalMinutes, zoned } from '../domain/time';
import {
  day,
  dayOrNull,
  iso,
  isoOrNull,
  one,
  rows,
  toDateOrNull,
  uuidArray,
} from '../infrastructure/sql';
import {
  authorize,
  CLOSED_ORDER,
  findOrders,
  loadPolicy,
  localDay,
  mins,
  notFound,
  pct,
  PERMISSIONS as P,
  refs,
  siteZone,
} from './common';
import { bucketSizeFor, computeCapacity, orderLoads } from './capacity';
import { laborRows } from './config';
import {
  activeReservations,
  employeeSpans,
  loadResources,
  materialCheck,
  profiles,
  resourceTimes,
  sourceTimes,
  staleWarnings,
} from './context';
import { commandEnv, type Env } from './events';
import { quantityToMake } from '../domain/materials';

interface EvalRow {
  id: string;
  plan_id: string;
  plan_revision_no: number;
  evaluated_at: unknown;
  evaluated_by: string | null;
  sources: Record<string, string | null>;
  summary: PlanEvaluation['summary'];
  capacity: PlanEvaluation['capacity'];
  buckets: PlanEvaluation['buckets'];
  materials: PlanEvaluation['materials'];
  readiness: PlanEvaluation['readiness'];
  labor: PlanEvaluation['labor'];
  issues: PlanEvaluation['issues'];
}

const evalView = (r: EvalRow): PlanEvaluation => ({ ...r, evaluated_at: iso(r.evaluated_at) });

export async function latestEvaluation(
  db: Queryable,
  planId: string,
): Promise<PlanEvaluation | null> {
  const r = await one<EvalRow>(
    db,
    sql`SELECT * FROM planning.plan_evaluation WHERE plan_id = ${planId} ORDER BY evaluated_at DESC, id DESC LIMIT 1`,
  );
  return r ? evalView(r) : null;
}

interface RoutingOp {
  operation_code: string;
  work_center_id: string;
  setup_minutes: string;
  run_minutes_per_unit: string;
}

export async function evaluatePlan(env: Env, planId: string): Promise<PlanEvaluation> {
  const plan = await one<{
    id: string;
    site_id: string;
    plan_number: string;
    period_start: unknown;
    period_end: unknown;
    revision_no: number;
  }>(
    env.tx,
    sql`SELECT id, site_id, plan_number, period_start, period_end, revision_no FROM planning.production_plan WHERE id = ${planId}`,
  );
  if (!plan) throw notFound('PLAN_NOT_FOUND', 'Production plan not found');
  const policy = await loadPolicy(env.tx);
  const tz = await siteZone(env.tx, plan.site_id);
  const fromDay = day(plan.period_start);
  const toDay = day(plan.period_end);
  const from = zoned(fromDay, '00:00', tz);
  const to = zoned(addDays(toDay, 1), '00:00', tz);
  const now = env.now.getTime();
  const issues: PlanIssue[] = [];

  const lines = await rows<{
    production_order_id: string;
    planned_quantity: string;
    due_date: unknown;
    planned_start_at: unknown;
    planned_end_at: unknown;
  }>(
    env.tx,
    sql`SELECT production_order_id, planned_quantity::text, due_date, planned_start_at, planned_end_at
        FROM planning.production_plan_order WHERE plan_id = ${planId} ORDER BY sequence`,
  );
  const orders = await findOrders(
    env.tx,
    lines.map((l) => l.production_order_id),
  );
  const usable = lines.filter((l) => {
    const o = orders.get(l.production_order_id);
    if (!o) {
      issues.push({
        severity: 'high',
        code: 'ORDER_NOT_SYNCHRONISED',
        message: `Order ${l.production_order_id} is not synchronised`,
        production_order_id: l.production_order_id,
      });
      return false;
    }
    if (CLOSED_ORDER.includes(o.status)) {
      issues.push({
        severity: 'medium',
        code: 'ORDER_CLOSED',
        message: `${o.order_number} is ${o.status}`,
        production_order_id: o.id,
      });
      return false;
    }
    if (!o.routing_id)
      issues.push({
        severity: 'high',
        code: 'NO_ROUTING',
        message: `${o.order_number} has no routing; its capacity need is unknown`,
        production_order_id: o.id,
      });
    const due = dayOrNull(l.due_date);
    if (due && due > toDay)
      issues.push({
        severity: 'low',
        code: 'DUE_AFTER_PERIOD',
        message: `${o.order_number} is due ${due}, after the plan period`,
        production_order_id: o.id,
      });
    if (due && due < fromDay)
      issues.push({
        severity: 'high',
        code: 'DUE_BEFORE_PERIOD',
        message: `${o.order_number} is due ${due}, before the plan period starts`,
        production_order_id: o.id,
      });
    return true;
  });
  const remaining = (l: (typeof lines)[number]) => {
    const o = orders.get(l.production_order_id)!;
    return quantityToMake(o.planned_quantity, o.finished_good_quantity, l.planned_quantity);
  };
  const window = (l: (typeof lines)[number]) => {
    const s = Math.max(toDateOrNull(l.planned_start_at)?.getTime() ?? from, from);
    const dueEnd = dayOrNull(l.due_date)
      ? zoned(addDays(dayOrNull(l.due_date)!, 1), '00:00', tz)
      : null;
    const e = Math.min(toDateOrNull(l.planned_end_at)?.getTime() ?? dueEnd ?? to, to);
    return { start: s, end: e > s ? e : to };
  };

  // capacity
  const resources = await loadResources(env.tx, plan.site_id);
  const times = await resourceTimes(env.tx, plan.site_id, resources, from, to, policy, now);
  for (const w of times.warnings)
    issues.push({
      severity: 'low',
      code: w.split(':')[0]!,
      message: w.split(': ').slice(1).join(': ') || w,
    });
  const ownSchedules = new Set(
    (
      await rows<{ id: string }>(
        env.tx,
        sql`SELECT id FROM planning.production_schedule WHERE plan_id = ${planId}`,
      )
    ).map((s) => s.id),
  );
  const reservations = (await activeReservations(env.tx, plan.site_id, from, to, null)).filter(
    (r) => !ownSchedules.has(r.schedule_id),
  );
  const loads = await orderLoads(
    env.tx,
    usable.map((l) => ({
      order_id: l.production_order_id,
      quantity: remaining(l).toNumber(),
      ...window(l),
    })),
  );
  for (const wcId of new Set(loads.map((l) => l.work_center_id))) {
    if (!resources.some((r) => r.id === wcId)) {
      issues.push({
        severity: 'high',
        code: 'WORK_CENTER_UNKNOWN',
        message: `Work center ${wcId} of a routing is not synchronised`,
        resource_id: wcId,
      });
    }
  }
  const cap = computeCapacity({
    resources,
    times,
    reservations,
    loads,
    buckets: buckets(fromDay, toDay, bucketSizeFor(fromDay, toDay), tz),
    policy,
  });
  for (const l of cap.loads.filter((x) => x.overloaded_buckets > 0)) {
    issues.push({
      severity: 'high',
      code: 'CAPACITY_OVERLOAD',
      message: `${l.resource_code}: ${l.required_minutes} min required + ${l.committed_minutes} committed > ${l.available_minutes} available (${l.overloaded_buckets} overloaded buckets)`,
      resource_id: l.resource_id,
    });
  }

  // materials
  const materials = await materialCheck(
    env.tx,
    plan.site_id,
    usable.map((l) => ({
      order: orders.get(l.production_order_id)!,
      quantity: remaining(l),
      need_date: isoOrNull(l.planned_start_at)?.slice(0, 10) ?? fromDay,
    })),
    localDay(env.now, tz),
    env.now,
  );
  for (const m of materials.materials.filter(
    (x) => x.status === 'short' || x.status === 'partial',
  )) {
    issues.push({
      severity: 'high',
      code: 'MATERIAL_SHORT',
      message: `${m.item.code}: short ${m.shortage_quantity} ${m.uom} (required ${m.required_quantity}, available ${m.available_quantity}, incoming ${m.incoming_quantity})`,
      item_id: m.item.id,
    });
  }
  for (const r of materials.readiness.filter((x) => x.status === 'at_risk')) {
    issues.push({
      severity: 'medium',
      code: 'MATERIAL_LATE',
      message: `${r.order_number}: materials arrive ${r.ready_date}, after they are needed`,
      production_order_id: r.production_order_id,
    });
  }

  // labor
  const labor = await laborEvaluation(
    env.tx,
    plan.site_id,
    usable.map((l) => ({ order_id: l.production_order_id, quantity: remaining(l).toNumber() })),
    from,
    to,
    localDay(env.now, tz),
  );
  for (const l of labor.filter((x) => Number(x.shortage_minutes) > 0)) {
    issues.push({
      severity: 'medium',
      code: 'LABOR_SHORTAGE',
      message: `${l.work_center?.code ?? '?'} ${l.skill_code ?? l.certification_code}: ${l.shortage_minutes} min more qualified time needed (${l.qualified_employees} qualified)`,
      resource_id: l.work_center?.id ?? null,
    });
  }

  const sources = await sourceTimes(env.tx, plan.site_id);
  for (const w of staleWarnings(sources, policy, now))
    issues.push({ severity: 'low', code: w.split(':')[0]!, message: w });
  const ops = loads.length;
  const short = materials.materials.filter(
    (m) => m.status === 'short' || m.status === 'partial',
  ).length;
  const summary: PlanEvaluation['summary'] = {
    orders: usable.length,
    operations: ops,
    required_minutes: mins(cap.required),
    available_minutes: mins(cap.available),
    capacity_utilization_pct: pct(cap.committed + cap.required, cap.available),
    overloaded_resources: cap.loads.filter((l) => l.overloaded_buckets > 0).length,
    bottlenecks: cap.loads.filter((l) => l.is_bottleneck).map((l) => l.resource_code),
    material_readiness_pct: materials.readiness_pct,
    short_items: short,
    labor_shortage_minutes: mins(labor.reduce((s, l) => s + Number(l.shortage_minutes), 0)),
    feasible: !issues.some((i) => i.severity === 'critical' || i.severity === 'high'),
  };
  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
  issues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  const id = uuid7();
  await env.tx.execute(sql`
    INSERT INTO planning.plan_evaluation (id, tenant_id, site_id, plan_id, plan_revision_no, evaluated_at, evaluated_by,
      sources, summary, capacity, buckets, materials, readiness, labor, issues)
    VALUES (${id}, ${env.tenantId}, ${plan.site_id}, ${planId}, ${plan.revision_no}, ${env.now}, ${env.userId},
      ${JSON.stringify(sources)}::jsonb, ${JSON.stringify(summary)}::jsonb, ${JSON.stringify(cap.loads)}::jsonb,
      ${JSON.stringify(cap.buckets)}::jsonb, ${JSON.stringify(materials.materials)}::jsonb,
      ${JSON.stringify(materials.readiness)}::jsonb, ${JSON.stringify(labor)}::jsonb, ${JSON.stringify(issues)}::jsonb)`);

  const holder = PlanningRecord.of('ProductionPlan', 'capacity', {
    id: planId,
    tenant_id: env.tenantId,
  });
  if (summary.overloaded_resources > 0) {
    holder.event(
      'shortage_identified',
      env.now,
      {
        source: 'plan_evaluation',
        plan_id: planId,
        plan_number: plan.plan_number,
        site_id: plan.site_id,
        resources: cap.loads
          .filter((l) => l.overloaded_buckets > 0)
          .map((l) => ({
            resource_id: l.resource_id,
            resource_code: l.resource_code,
            required_minutes: l.required_minutes,
            available_minutes: l.available_minutes,
          })),
      },
      plan.site_id,
    );
    env.sink(holder);
  }
  if (short > 0) {
    env.sink(
      PlanningRecord.of('ProductionPlan', 'material', {
        id: planId,
        tenant_id: env.tenantId,
      }).event(
        'shortage_identified',
        env.now,
        {
          source: 'plan_evaluation',
          plan_id: planId,
          plan_number: plan.plan_number,
          site_id: plan.site_id,
          items: materials.materials
            .filter((m) => m.status === 'short' || m.status === 'partial')
            .map((m) => ({
              item_id: m.item.id,
              item_code: m.item.code,
              shortage_quantity: m.shortage_quantity,
              need_date: m.need_date,
            })),
        },
        plan.site_id,
      ),
    );
  }
  return (await latestEvaluation(env.tx, planId))!;
}

/** Labor need per work center and skill vs. qualified people's available time in the window. */
export async function laborEvaluation(
  db: Queryable,
  siteId: string,
  orders: readonly { order_id: string; quantity: number }[],
  from: number,
  to: number,
  today: string,
): Promise<LaborLine[]> {
  const rules = await laborRows(db, siteId, true);
  if (rules.length === 0 || orders.length === 0) return [];
  const info = await rows<{
    id: string;
    item_id: string;
    operations: RoutingOp[] | null;
    done: string[] | null;
  }>(
    db,
    sql`SELECT o.id, o.item_id, r.operations,
               (SELECT array_agg(p.operation_code) FROM planning.operation_progress p
                 WHERE p.order_id = o.id AND p.status IN ('completed', 'skipped', 'cancelled')) AS done
        FROM planning.production_order_ref o LEFT JOIN planning.routing_ref r ON r.id = o.routing_id
        WHERE o.id = ANY(${uuidArray(orders.map((o) => o.order_id))})`,
  );
  const qty = new Map(orders.map((o) => [o.order_id, o.quantity]));
  const need = new Map<string, { rule: (typeof rules)[number]; minutes: number }>();
  for (const o of info) {
    for (const op of o.operations ?? []) {
      if ((o.done ?? []).includes(op.operation_code)) continue;
      const minutes =
        Number(op.setup_minutes) + Number(op.run_minutes_per_unit) * (qty.get(o.id) ?? 0);
      for (const r of rules) {
        if (r.work_center_id !== op.work_center_id) continue;
        if (r.operation_code && r.operation_code !== op.operation_code) continue;
        if (r.item_id && r.item_id !== o.item_id) continue;
        const k = `${r.work_center_id}|${r.skill_code ?? ''}|${r.min_level}|${r.certification_code ?? ''}`;
        const cur = need.get(k) ?? { rule: r, minutes: 0 };
        cur.minutes += minutes * r.headcount;
        need.set(k, cur);
      }
    }
  }
  const people = await profiles(db, siteId);
  const wc = await refs(
    db,
    'work_center_ref',
    [...need.values()].map((n) => n.rule.work_center_id),
  );
  return [...need.values()].map(({ rule, minutes }) => {
    const qualified = people.filter(
      (p) =>
        (!rule.skill_code ||
          p.skills.some(
            (s) =>
              s.skill_code === rule.skill_code &&
              s.level >= rule.min_level &&
              (!s.valid_until || s.valid_until >= today),
          )) &&
        (!rule.certification_code ||
          p.certifications.some(
            (c) => c.code === rule.certification_code && (!c.expires_on || c.expires_on >= today),
          )),
    );
    const available = qualified.reduce(
      (s, p) => s + totalMinutes(employeeSpans(p, siteId, from, to).available),
      0,
    );
    return {
      work_center: wc(rule.work_center_id),
      skill_code: rule.skill_code,
      min_level: rule.min_level,
      certification_code: rule.certification_code,
      required_minutes: mins(minutes),
      qualified_employees: qualified.length,
      available_minutes: mins(available),
      shortage_minutes: mins(Math.max(0, minutes - available)),
    };
  });
}

export const EvaluatePlan = defineCommand({
  type: 'planning.EvaluatePlan.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  successStatus: 201,
  async handle({ id }, ctx) {
    const p = await one<{ site_id: string }>(
      ctx.tx,
      sql`SELECT site_id FROM planning.production_plan WHERE id = ${id}`,
    );
    if (!p) throw notFound('PLAN_NOT_FOUND', 'Production plan not found');
    if (!ctx.principal.can(P.CAPACITY_CALCULATE, p.site_id))
      authorize(ctx.principal, P.PLAN_MANAGE, p.site_id);
    return evaluatePlan(commandEnv(ctx), id);
  },
});
