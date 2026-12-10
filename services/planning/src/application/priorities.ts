/**
 * Production priorities (plan §6.5): a priority level per production order (assigned, escalated
 * by the job near the due date, or overridden by an authorised person with a reason) and a
 * calculated score that orders work within a level. Every change is kept in the priority history
 * and published; the impact of a change on the published schedule can be simulated first.
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  OverridePriorityBody,
  PRIORITY_RANK,
  type PriorityImpactBody,
  SetPriorityBody,
  type OrderPriority,
  type PlanningPolicy,
  type PriorityHistoryEntry,
  type PriorityImpact,
  type PriorityLevel,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { escalate, LEVEL_SCORE, score } from '../domain/priority';
import { PlanningRecord } from '../domain/rules';
import { schedulerFor } from '../domain/scheduler/list';
import { DAY } from '../domain/time';
import {
  dayOrNull,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
  uuidArray,
} from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  endOfDay,
  findOrders,
  inList,
  invalid,
  loadPolicy,
  notFound,
  orderRefs,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  siteZone,
  type OrderRow,
} from './common';
import { buildProblem } from './context';
import { commandEnv, type Env } from './events';
import {
  diffOps,
  getSchedule,
  jobInputs,
  strategyOf,
  versionOps,
  versionView,
  type OpRow,
} from './schedules';

interface PriorityRow {
  id: string;
  tenant_id: string;
  site_id: string;
  production_order_id: string;
  priority_level: PriorityLevel;
  customer_importance: number;
  due_date: unknown;
  manual_override: boolean;
  override_reason: string | null;
  override_by: string | null;
  override_at: unknown;
  calculated_score: string;
  effective_score: string;
  escalation_level: number;
  escalated_at: unknown;
  version: number;
}

interface Inputs {
  remaining_minutes: Map<string, number>;
  short: Set<string>;
}

async function inputsFor(db: Queryable, orders: readonly OrderRow[]): Promise<Inputs> {
  if (orders.length === 0) return { remaining_minutes: new Map(), short: new Set() };
  const ids = orders.map((o) => o.id);
  const rr = await rows<{
    id: string;
    operations:
      { operation_code: string; setup_minutes: string; run_minutes_per_unit: string }[] | null;
    done: string[] | null;
  }>(
    db,
    sql`SELECT o.id, r.operations,
               (SELECT array_agg(p.operation_code) FROM planning.operation_progress p
                 WHERE p.order_id = o.id AND p.status IN ('completed', 'skipped', 'cancelled')) AS done
        FROM planning.production_order_ref o LEFT JOIN planning.routing_ref r ON r.id = o.routing_id
        WHERE o.id = ANY(${uuidArray(ids)})`,
  );
  const remaining = new Map<string, number>();
  for (const r of rr) {
    const o = orders.find((x) => x.id === r.id)!;
    const qty = Math.max(0, Number(o.planned_quantity) - Number(o.finished_good_quantity));
    remaining.set(
      r.id,
      (r.operations ?? [])
        .filter((op) => !(r.done ?? []).includes(op.operation_code))
        .reduce((s, op) => s + Number(op.setup_minutes) + Number(op.run_minutes_per_unit) * qty, 0),
    );
  }
  const short = await rows<{ production_order_id: string }>(
    db,
    sql`SELECT DISTINCT production_order_id FROM planning.order_material_shortage
        WHERE production_order_id = ANY(${uuidArray(ids)}) AND shortage_quantity > 0`,
  );
  return { remaining_minutes: remaining, short: new Set(short.map((s) => s.production_order_id)) };
}

function calc(
  o: OrderRow,
  level: PriorityLevel,
  importance: number,
  dueDay: string | null,
  tz: string,
  policy: PlanningPolicy,
  now: Date,
  inputs: Inputs,
) {
  const due = dueDay ? endOfDay(dueDay, tz) : (toDateOrNull(o.planned_end_at)?.getTime() ?? null);
  const planned = Number(o.planned_quantity);
  return score(
    {
      level,
      now: now.getTime(),
      due_at: due,
      remaining_minutes: inputs.remaining_minutes.get(o.id) ?? 0,
      progress: planned > 0 ? Math.min(1, Number(o.finished_good_quantity) / planned) : 0,
      created_at: toDateOrNull(o.planned_start_at)?.getTime() ?? toDate(o.synced_at).getTime(),
      material_readiness: inputs.short.has(o.id) ? 0 : 1,
      customer_importance: importance,
      horizon_days: policy.default_horizon_days,
    },
    policy.priority_weights,
  );
}

async function lastOverrideFrom(db: Queryable, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, PriorityLevel>();
  const r = await rows<{ production_order_id: string; from_level: PriorityLevel | null }>(
    db,
    sql`SELECT DISTINCT ON (production_order_id) production_order_id, from_level FROM planning.priority_history
        WHERE production_order_id = ANY(${uuidArray([...ids])}) AND source = 'override'
        ORDER BY production_order_id, changed_at DESC`,
  );
  return new Map(r.filter((x) => x.from_level).map((x) => [x.production_order_id, x.from_level!]));
}

export async function listPriorities(
  db: Queryable,
  q: { site_id: string; level?: PriorityLevel; overridden?: boolean; limit: number },
  now: Date,
): Promise<OrderPriority[]> {
  const policy = await loadPolicy(db);
  const tz = await siteZone(db, q.site_id);
  const orderRows = await rows<{ id: string }>(
    db,
    sql`SELECT id FROM planning.production_order_ref WHERE site_id = ${q.site_id} AND ${inList(sql`status`, PLANNABLE_ORDER)}
        ORDER BY planned_end_at NULLS LAST, order_number LIMIT ${q.limit}`,
  );
  const orders = await findOrders(
    db,
    orderRows.map((o) => o.id),
  );
  const prs = await rows<PriorityRow>(
    db,
    sql`SELECT *, calculated_score::text, effective_score::text FROM planning.order_priority WHERE production_order_id = ANY(${uuidArray(orderRows.map((o) => o.id))})`,
  );
  const pr = new Map(prs.map((p) => [p.production_order_id, p]));
  const inputs = await inputsFor(db, [...orders.values()]);
  const before = await lastOverrideFrom(
    db,
    prs.filter((p) => p.manual_override).map((p) => p.production_order_id),
  );
  const ref = await orderRefs(db, [...orders.keys()]);
  const out: OrderPriority[] = [];
  for (const o of orders.values()) {
    const p = pr.get(o.id);
    const level = p?.priority_level ?? 'normal';
    const importance = p?.customer_importance ?? 3;
    const due = dayOrNull(p?.due_date) ?? dayOrNull(o.planned_end_at);
    const s = calc(o, level, importance, due, tz, policy, now, inputs);
    out.push({
      id: p?.id ?? null,
      site_id: o.site_id,
      production_order: ref(o.id),
      priority_level: level,
      calculated_level: p?.manual_override ? (before.get(o.id) ?? level) : level,
      customer_importance: importance,
      due_date: due,
      manual_override: p?.manual_override ?? false,
      override_reason: p?.override_reason ?? null,
      override_by: p?.override_by ?? null,
      override_at: isoOrNull(p?.override_at),
      calculated_score: s.score.toFixed(2),
      effective_score: s.score.toFixed(2),
      factors: Object.fromEntries(Object.entries(s.factors).map(([k, v]) => [k, v.toFixed(1)])),
      escalation_level: p?.escalation_level ?? 0,
      escalated_at: isoOrNull(p?.escalated_at),
      version: p?.version ?? 0,
    });
  }
  return out
    .filter((x) => !q.level || x.priority_level === q.level)
    .filter((x) => q.overridden === undefined || x.manual_override === q.overridden)
    .sort(
      (a, b) =>
        PRIORITY_RANK[a.priority_level] - PRIORITY_RANK[b.priority_level] ||
        Number(b.effective_score) - Number(a.effective_score),
    );
}

export async function priorityOf(
  db: Queryable,
  orderId: string,
  now: Date,
): Promise<OrderPriority> {
  const o = (await findOrders(db, [orderId])).get(orderId);
  if (!o) throw notFound('ORDER_NOT_FOUND', 'Production order not found');
  const list = await listPriorities(db, { site_id: o.site_id, limit: 500 }, now);
  const p = list.find((x) => x.production_order.id === orderId);
  if (p) return p;
  // closed orders are not listed; answer from the stored row
  const row = await one<PriorityRow>(
    db,
    sql`SELECT *, calculated_score::text, effective_score::text FROM planning.order_priority WHERE production_order_id = ${orderId}`,
  );
  const ref = await orderRefs(db, [orderId]);
  return {
    id: row?.id ?? null,
    site_id: o.site_id,
    production_order: ref(orderId),
    priority_level: row?.priority_level ?? 'normal',
    calculated_level: row?.priority_level ?? 'normal',
    customer_importance: row?.customer_importance ?? 3,
    due_date: dayOrNull(row?.due_date),
    manual_override: row?.manual_override ?? false,
    override_reason: row?.override_reason ?? null,
    override_by: row?.override_by ?? null,
    override_at: isoOrNull(row?.override_at),
    calculated_score: row?.calculated_score ?? '0',
    effective_score: row?.effective_score ?? '0',
    factors: {},
    escalation_level: row?.escalation_level ?? 0,
    escalated_at: isoOrNull(row?.escalated_at),
    version: row?.version ?? 0,
  };
}

export async function priorityHistory(
  db: Queryable,
  orderId: string,
): Promise<PriorityHistoryEntry[]> {
  const list = await rows<PriorityHistoryEntry & { changed_at: unknown }>(
    db,
    sql`SELECT id, from_level, to_level, from_score::text, to_score::text, source, reason, changed_by, changed_at
        FROM planning.priority_history WHERE production_order_id = ${orderId} ORDER BY changed_at DESC, id DESC`,
  );
  return list.map((h) => ({ ...h, changed_at: toDate(h.changed_at).toISOString() }));
}

/** Upserts the priority row, records history and publishes priority.changed when the level moved. */
async function writePriority(
  env: Env,
  o: OrderRow,
  next: {
    level: PriorityLevel;
    importance: number;
    due: string | null;
    override?: { reason: string } | null;
    clearOverride?: boolean;
    escalation?: number;
  },
  source: 'manual' | 'override' | 'escalation' | 'rule',
  reason: string | null,
) {
  const policy = await loadPolicy(env.tx);
  const tz = await siteZone(env.tx, o.site_id);
  const cur = await one<PriorityRow>(
    env.tx,
    sql`SELECT *, calculated_score::text, effective_score::text FROM planning.order_priority WHERE production_order_id = ${o.id} FOR UPDATE`,
  );
  const inputs = await inputsFor(env.tx, [o]);
  const s = calc(o, next.level, next.importance, next.due, tz, policy, env.now, inputs).score;
  const override =
    next.override !== undefined
      ? next.override
      : cur?.manual_override
        ? { reason: cur.override_reason ?? '' }
        : null;
  const manual = next.clearOverride ? false : Boolean(override);
  const escalation =
    next.escalation ??
    (source === 'manual' || source === 'override' ? 0 : (cur?.escalation_level ?? 0));
  if (cur) {
    await env.tx.execute(sql`
      UPDATE planning.order_priority SET priority_level = ${next.level}, customer_importance = ${next.importance},
        due_date = ${next.due}::date, manual_override = ${manual},
        override_reason = ${manual ? (override?.reason ?? null) : null},
        override_by = ${manual ? (next.override ? env.userId : cur.override_by) : null},
        override_at = ${manual ? (next.override ? env.now : cur.override_at) : null},
        calculated_score = ${s.toFixed(4)}, effective_score = ${s.toFixed(4)}, escalation_level = ${escalation},
        escalated_at = ${source === 'escalation' ? env.now : escalation === 0 ? null : cur.escalated_at},
        version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
      WHERE id = ${cur.id}`);
  } else {
    await env.tx.execute(sql`
      INSERT INTO planning.order_priority (id, tenant_id, site_id, production_order_id, priority_level, customer_importance,
        due_date, manual_override, override_reason, override_by, override_at, calculated_score, effective_score,
        escalation_level, escalated_at, version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${env.tenantId}, ${o.site_id}, ${o.id}, ${next.level}, ${next.importance}, ${next.due}::date,
        ${manual}, ${manual ? (override?.reason ?? null) : null}, ${manual ? env.userId : null}, ${manual ? env.now : null},
        ${s.toFixed(4)}, ${s.toFixed(4)}, ${escalation}, ${source === 'escalation' ? env.now : null}, 1, ${env.now}, ${env.now},
        ${env.userId}, ${env.userId})`);
  }
  const from = cur?.priority_level ?? null;
  await env.tx.execute(sql`
    INSERT INTO planning.priority_history (id, tenant_id, site_id, production_order_id, from_level, to_level, from_score,
      to_score, source, reason, changed_by, changed_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${o.site_id}, ${o.id}, ${from}, ${next.level}, ${cur?.effective_score ?? null},
      ${s.toFixed(4)}, ${source}, ${reason}, ${env.userId}, ${env.now})`);
  if (from !== next.level || source === 'override') {
    env.sink(
      PlanningRecord.of('OrderPriority', 'priority', { id: o.id, tenant_id: env.tenantId }).event(
        'changed',
        env.now,
        {
          production_order_id: o.id,
          order_number: o.order_number,
          site_id: o.site_id,
          from_level: from,
          to_level: next.level,
          score: s.toFixed(2),
          source,
          manual_override: manual,
          reason,
        },
        o.site_id,
      ),
    );
  }
}

async function requireOrder(db: Queryable, id: string) {
  const o = (await findOrders(db, [id])).get(id);
  if (!o)
    throw invalid(
      'ORDER_NOT_FOUND',
      'Production order not found (not synchronised yet?)',
      'production_order_id',
    );
  return o;
}

export const SetPriority = defineCommand({
  type: 'planning.SetPriority.v1',
  permission: null,
  schema: SetPriorityBody,
  async handle(b, ctx) {
    const o = await requireOrder(ctx.tx, b.production_order_id);
    authorize(ctx.principal, P.PRIORITY_CHANGE, o.site_id);
    const cur = await one<PriorityRow>(
      ctx.tx,
      sql`SELECT * FROM planning.order_priority WHERE production_order_id = ${o.id}`,
    );
    if (cur) checkVersion(ctx, cur.version, 'The priority');
    if (cur?.manual_override && b.priority_level && b.priority_level !== cur.priority_level) {
      authorize(ctx.principal, P.PRIORITY_OVERRIDE, o.site_id);
    }
    const level = b.priority_level ?? cur?.priority_level ?? 'normal';
    if (cur && !b.reason?.trim() && b.priority_level && b.priority_level !== cur.priority_level) {
      throw invalid('REASON_REQUIRED', 'Give a reason for changing the priority', 'reason');
    }
    await writePriority(
      commandEnv(ctx),
      o,
      {
        level,
        importance: b.customer_importance ?? cur?.customer_importance ?? 3,
        due: b.due_date !== undefined ? b.due_date : dayOrNull(cur?.due_date),
      },
      'manual',
      b.reason?.trim() || null,
    );
    ctx.audit({
      resourceType: 'order_priority',
      resourceId: o.id,
      changes: { priority_level: { from: cur?.priority_level ?? null, to: level } },
    });
    return priorityOf(ctx.tx, o.id, ctx.now);
  },
});

export const OverridePriority = defineCommand({
  type: 'planning.OverridePriority.v1',
  permission: null,
  schema: z.object({ production_order_id: z.uuid() }).extend(OverridePriorityBody.shape),
  async handle(b, ctx) {
    const o = await requireOrder(ctx.tx, b.production_order_id);
    authorize(ctx.principal, P.PRIORITY_OVERRIDE, o.site_id);
    const cur = await one<PriorityRow>(
      ctx.tx,
      sql`SELECT * FROM planning.order_priority WHERE production_order_id = ${o.id}`,
    );
    if (cur) checkVersion(ctx, cur.version, 'The priority');
    if (b.clear) {
      if (!cur?.manual_override)
        throw invalid('NOT_OVERRIDDEN', 'The priority is not overridden', 'clear');
      const before = (await lastOverrideFrom(ctx.tx, [o.id])).get(o.id) ?? 'normal';
      await writePriority(
        commandEnv(ctx),
        o,
        {
          level: before,
          importance: cur.customer_importance,
          due: dayOrNull(cur.due_date),
          clearOverride: true,
        },
        'override',
        b.reason,
      );
    } else {
      await writePriority(
        commandEnv(ctx),
        o,
        {
          level: b.priority_level,
          importance: cur?.customer_importance ?? 3,
          due: dayOrNull(cur?.due_date),
          override: { reason: b.reason },
        },
        'override',
        b.reason,
      );
    }
    ctx.audit({
      resourceType: 'order_priority',
      resourceId: o.id,
      changes: { override: { from: cur?.manual_override ?? false, to: !b.clear } },
    });
    return priorityOf(ctx.tx, o.id, ctx.now);
  },
});

/** Simulates priority changes on the published version of a schedule (nothing is stored). */
export async function priorityImpact(
  env: Env,
  b: z.output<typeof PriorityImpactBody>,
): Promise<PriorityImpact> {
  const s = await getSchedule(env.tx, b.schedule_id);
  if (!s.published_version_id)
    throw invalid('SCHEDULE_NOT_PUBLISHED', 'The schedule has no published version', 'schedule_id');
  const policy = await loadPolicy(env.tx);
  const baseOps = await versionOps(env.tx, s.published_version_id);
  const base = await one<{ strategy: unknown }>(
    env.tx,
    sql`SELECT strategy FROM planning.schedule_version WHERE id = ${s.published_version_id}`,
  );
  const orderIds = [...new Set(baseOps.map((o) => o.production_order_id))];
  if (baseOps.length === 0)
    throw invalid('SCHEDULE_EMPTY', 'The published version has no operations', 'schedule_id');
  const built = await buildProblem(env.tx, {
    siteId: s.site_id,
    timeZone: await siteZone(env.tx, s.site_id),
    horizonStart: toDate(s.horizon_start).getTime(),
    horizonEnd: toDate(s.horizon_end).getTime(),
    now: env.now.getTime(),
    strategy: strategyOf(base?.strategy, policy),
    policy,
    jobs: await jobInputs(env.tx, s.plan_id, orderIds),
    excludeScheduleId: s.id,
  });
  for (const c of b.changes) {
    const j = built.problem.jobs.find((x) => x.order_id === c.production_order_id);
    if (!j)
      throw invalid(
        'ORDER_NOT_IN_SCHEDULE',
        'An order is not in the published schedule',
        'changes',
      );
    j.priority_level = c.priority_level;
    j.priority_rank = PRIORITY_RANK[c.priority_level];
    j.priority_score = LEVEL_SCORE[c.priority_level];
  }
  const proposal = schedulerFor(built.problem.strategy.algorithm).solve(built.problem);
  const jobs = new Map(built.problem.jobs.map((j) => [j.order_id, j]));
  const target: OpRow[] = proposal.assignments.map((a) => {
    const j = jobs.get(a.order_id)!;
    const op = j.operations.find((o) => o.key === a.op_key);
    const [type, rid, slot] = (a.resource ?? '::1').split(':');
    return {
      ...baseOps[0]!,
      id: `${a.order_id}|${a.op_key}`,
      production_order_id: a.order_id,
      order_number: j.order_number,
      op_key: a.op_key,
      operation_code: op?.code ?? null,
      resource_type: (type || null) as OpRow['resource_type'],
      resource_id: rid || null,
      slot_no: Number(slot || 1),
      quantity: String(op?.quantity ?? 0),
      start_at: new Date(a.start),
      end_at: new Date(a.end),
      status: 'scheduled',
      due_at: j.due_at ? new Date(j.due_at) : null,
    };
  });
  const { changes, orders } = diffOps(baseOps, target);
  const summary = { added: 0, removed: 0, retimed: 0, reassigned: 0, requantified: 0 };
  for (const c of changes) summary[c.change_type] += 1;
  const bv = await versionView(env.tx, s.published_version_id);
  const changedIds = new Set(b.changes.map((c) => c.production_order_id));
  return {
    schedule_id: s.id,
    base_version_id: s.published_version_id,
    comparison: {
      base: bv,
      target: { ...bv, id: 'simulation', status: 'draft', allowed_actions: [] },
      changes,
      orders,
      summary,
    },
    displaced_orders: orders
      .filter((o) => !changedIds.has(o.production_order_id) && (o.delta_minutes ?? 0) > 0)
      .map((o) => o.order_number),
  };
}

/** Recalculates scores and escalates unfinished orders close to their due date (job). */
export async function recalculatePriorities(env: Env): Promise<number> {
  const policy = await loadPolicy(env.tx);
  const list = await rows<PriorityRow & { site_id: string }>(
    env.tx,
    sql`SELECT p.*, p.calculated_score::text, p.effective_score::text FROM planning.order_priority p
        JOIN planning.production_order_ref o ON o.id = p.production_order_id
        WHERE ${inList(sql`o.status`, PLANNABLE_ORDER)}`,
  );
  let changed = 0;
  const orders = await findOrders(
    env.tx,
    list.map((p) => p.production_order_id),
  );
  const inputs = await inputsFor(env.tx, [...orders.values()]);
  const zones = new Map<string, string>();
  for (const p of list) {
    const o = orders.get(p.production_order_id);
    if (!o) continue;
    if (!zones.has(o.site_id)) zones.set(o.site_id, await siteZone(env.tx, o.site_id));
    const tz = zones.get(o.site_id)!;
    const due = dayOrNull(p.due_date) ?? dayOrNull(o.planned_end_at);
    const dueAt = due ? endOfDay(due, tz) : null;
    const planned = Number(o.planned_quantity);
    const progressPct = planned > 0 ? (Number(o.finished_good_quantity) * 100) / planned : 0;
    const shouldEscalate =
      !p.manual_override &&
      p.escalation_level === 0 &&
      p.priority_level !== 'critical' &&
      dueAt !== null &&
      dueAt - env.now.getTime() <= policy.escalation_days * DAY &&
      progressPct < policy.escalation_progress_below_pct;
    if (shouldEscalate) {
      await writePriority(
        env,
        o,
        {
          level: escalate(p.priority_level),
          importance: p.customer_importance,
          due: dayOrNull(p.due_date),
          escalation: 1,
        },
        'escalation',
        `Due ${due} with ${progressPct.toFixed(0)} % produced`,
      );
      changed += 1;
      continue;
    }
    const s = calc(
      o,
      p.priority_level,
      p.customer_importance,
      due,
      tz,
      policy,
      env.now,
      inputs,
    ).score;
    if (!new Decimal(s.toFixed(4)).eq(new Decimal(p.effective_score))) {
      await env.tx.execute(
        sql`UPDATE planning.order_priority SET calculated_score = ${s.toFixed(4)}, effective_score = ${s.toFixed(4)} WHERE id = ${p.id}`,
      );
    }
  }
  return changed;
}

/** Runs the escalation job on demand. Touches every plant, so it needs the permission organization-wide. */
export const RecalculatePriorities = defineCommand({
  type: 'planning.RecalculatePriorities.v1',
  permission: null,
  schema: z.object({}),
  async handle(_b, ctx) {
    authorize(ctx.principal, P.PRIORITY_CHANGE, null);
    const changed = await recalculatePriorities(commandEnv(ctx));
    return { changed };
  },
});
