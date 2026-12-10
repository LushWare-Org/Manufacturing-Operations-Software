/**
 * Production plans (plan §4.1): which production orders a plant intends to make in a period, in
 * what quantity and order, with their due dates. Plans reference production orders (they never
 * copy or create them); an order is committed to at most one active plan. Changing an approved
 * plan returns it to draft as a new revision; every revision keeps a snapshot. Scenarios are
 * copies of a plan for what-if comparison and are never released.
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreatePlanBody,
  CreateScenarioBody,
  PLAN_ACTIONS,
  PlanActionBody,
  ReplacePlanOrdersBody,
  UpdatePlanBody,
  type PlanAction,
  type PlanComparison,
  type PlannableOrder,
  type PlanOrderInput,
  type ProductionPlanListQuery,
  type PlanOrderView,
  type PlanProgress,
  type PriorityLevel,
  type ProductionPlan,
  type ProductionPlanDetail,
  type ProductionPlanStatus,
  type ProductionPlanVersion,
  type WorkflowOutcomeData,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { levelFromOrderPriority } from '../domain/priority';
import {
  COMMITTED_PLAN,
  guard,
  PLAN_FROM,
  PLAN_REASON,
  PLAN_TARGET,
  planActions,
  PlanningRecord,
} from '../domain/rules';
import {
  csv,
  day,
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  uuidArray,
  where,
  inSequence,
} from '../infrastructure/sql';
import {
  authorize,
  checkSod,
  checkVersion,
  changed,
  conflict,
  cursorWhere,
  findOrders,
  guardedUpdate,
  invalid,
  inList,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  reasonRequired,
  refs,
  requireActiveSite,
  touch,
  withConflicts,
  type OrderRow,
} from './common';
import { commandEnv, SYSTEM_USER, type Env } from './events';
import {
  outcomeReason,
  reportExecution,
  submitToWorkflow,
  withdrawFromWorkflow,
} from './workflow-approvals';
import { latestEvaluation } from './evaluation';

export interface PlanRow {
  id: string;
  tenant_id: string;
  site_id: string;
  plan_number: string;
  name: string;
  description: string | null;
  horizon_type: ProductionPlan['horizon_type'];
  period_start: unknown;
  period_end: unknown;
  production_line_id: string | null;
  department_id: string | null;
  status: ProductionPlanStatus;
  priority_level: PriorityLevel;
  assumptions: string[];
  revision_no: number;
  is_scenario: boolean;
  base_plan_id: string | null;
  scenario_name: string | null;
  submitted_by: string | null;
  submitted_at: unknown;
  approved_by: string | null;
  approved_at: unknown;
  released_at: unknown;
  status_reason: string | null;
  approval_engine: 'module' | 'workflow' | null;
  version: number;
  created_at: unknown;
  created_by: string | null;
  updated_at: unknown;
}

export interface PlanOrderRow {
  id: string;
  plan_id: string;
  production_order_id: string;
  planned_quantity: string;
  due_date: unknown;
  planned_start_at: unknown;
  planned_end_at: unknown;
  sequence: number;
  priority_level: PriorityLevel | null;
  over_plan_reason: string | null;
  notes: string | null;
}

export async function getPlan(db: Queryable, id: string, forUpdate = false): Promise<PlanRow> {
  const p = await one<PlanRow>(
    db,
    sql`SELECT * FROM planning.production_plan WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!p) throw notFound('PLAN_NOT_FOUND', 'Production plan not found');
  return p;
}

export async function planOrders(
  db: Queryable,
  planIds: readonly string[],
): Promise<PlanOrderRow[]> {
  if (planIds.length === 0) return [];
  return rows<PlanOrderRow>(
    db,
    sql`SELECT id, plan_id, production_order_id, planned_quantity::text, due_date, planned_start_at,
               planned_end_at, sequence, priority_level, over_plan_reason, notes
        FROM planning.production_plan_order WHERE plan_id = ANY(${uuidArray([...planIds])})
        ORDER BY sequence, created_at`,
  );
}

export const planRecord = (
  p: { id: string; tenant_id: string; version?: number },
  created = false,
) => PlanningRecord.of('ProductionPlan', 'production_plan', p, { created });

async function planViews(db: Queryable, list: PlanRow[]): Promise<ProductionPlan[]> {
  if (list.length === 0) return [];
  const totals = await rows<{ plan_id: string; n: number; q: string }>(
    db,
    sql`SELECT plan_id, COUNT(*)::int AS n, COALESCE(SUM(planned_quantity), 0)::text AS q
        FROM planning.production_plan_order WHERE plan_id = ANY(${uuidArray(list.map((p) => p.id))}) GROUP BY plan_id`,
  );
  const t = new Map(totals.map((x) => [x.plan_id, x]));
  return list.map((p) => ({
    id: p.id,
    site_id: p.site_id,
    plan_number: p.plan_number,
    name: p.name,
    description: p.description,
    horizon_type: p.horizon_type,
    period_start: day(p.period_start),
    period_end: day(p.period_end),
    production_line_id: p.production_line_id,
    department_id: p.department_id,
    status: p.status,
    priority_level: p.priority_level,
    assumptions: p.assumptions ?? [],
    revision_no: p.revision_no,
    is_scenario: p.is_scenario,
    base_plan_id: p.base_plan_id,
    scenario_name: p.scenario_name,
    order_count: t.get(p.id)?.n ?? 0,
    total_planned_quantity: new Decimal(t.get(p.id)?.q ?? '0').toFixed(),
    submitted_by: p.submitted_by,
    submitted_at: isoOrNull(p.submitted_at),
    approved_by: p.approved_by,
    approved_at: isoOrNull(p.approved_at),
    released_at: isoOrNull(p.released_at),
    status_reason: p.status_reason,
    approval_engine: p.approval_engine,
    // Decided in Workflow & Approval: no approve / return here (J §13.1).
    allowed_actions: planActions(p.status, p.is_scenario).filter(
      (a) => p.approval_engine !== 'workflow' || (a !== 'approve' && a !== 'return'),
    ),
    version: p.version,
    created_at: iso(p.created_at),
    created_by: p.created_by,
    updated_at: iso(p.updated_at),
  }));
}

export async function planView(db: Queryable, id: string) {
  return (await planViews(db, [await getPlan(db, id)]))[0]!;
}

export async function listPlans(db: Queryable, q: z.output<typeof ProductionPlanListQuery>) {
  const statuses = csv(q.status);
  const list = await rows<PlanRow>(
    db,
    sql`SELECT * FROM planning.production_plan
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          statuses.length ? inList(sql`status`, statuses) : null,
          q.q
            ? sql`(plan_number ILIKE ${`%${escapeLike(q.q)}%`} OR name ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          q.scenarios === undefined
            ? sql`NOT is_scenario`
            : q.scenarios
              ? sql`is_scenario`
              : sql`NOT is_scenario`,
          q.base_plan_id ? sql`base_plan_id = ${q.base_plan_id}` : null,
          cursorWhere(q.cursor),
        ])}
        ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  const views = await planViews(db, list);
  return page(views, q.limit, (v) => v.created_at);
}

export async function planOrderViews(
  db: Queryable,
  lines: PlanOrderRow[],
): Promise<PlanOrderView[]> {
  const orders = await findOrders(
    db,
    lines.map((l) => l.production_order_id),
  );
  const item = await refs(
    db,
    'item_ref',
    [...orders.values()].map((o) => o.item_id),
  );
  const ends = lines.length
    ? await rows<{ production_order_id: string; end_at: unknown }>(
        db,
        sql`SELECT so.production_order_id, MAX(so.end_at) AS end_at
            FROM planning.scheduled_operation so
            JOIN planning.schedule_version v ON v.id = so.version_id AND v.status = 'published'
            WHERE so.production_order_id = ANY(${uuidArray(lines.map((l) => l.production_order_id))})
            GROUP BY so.production_order_id`,
      )
    : [];
  const end = new Map(ends.map((e) => [e.production_order_id, isoOrNull(e.end_at)]));
  return lines.map((l) => {
    const o = orders.get(l.production_order_id);
    const planned = new Decimal(l.planned_quantity);
    const fg = new Decimal(o?.finished_good_quantity ?? '0');
    return {
      id: l.id,
      production_order: o
        ? { id: o.id, order_number: o.order_number, item: item(o.item_id), status: o.status }
        : { id: l.production_order_id, order_number: '?', item: null, status: 'unknown' },
      uom: o?.uom ?? '',
      planned_quantity: planned.toFixed(),
      order_quantity: o ? new Decimal(o.planned_quantity).toFixed() : '0',
      finished_good_quantity: fg.toFixed(),
      remaining_quantity: Decimal.max(planned.minus(fg), 0).toFixed(),
      due_date: dayOrNull(l.due_date),
      planned_start_at: isoOrNull(l.planned_start_at),
      planned_end_at: isoOrNull(l.planned_end_at),
      sequence: l.sequence,
      priority_level: l.priority_level,
      over_plan_reason: l.over_plan_reason,
      notes: l.notes,
      scheduled_end_at: end.get(l.production_order_id) ?? null,
      actual_end_at: isoOrNull(o?.actual_end_at),
    };
  });
}

export async function planDetail(db: Queryable, id: string): Promise<ProductionPlanDetail> {
  const p = await getPlan(db, id);
  const [view] = await planViews(db, [p]);
  const lines = await planOrders(db, [id]);
  const scenarios = await rows<{
    id: string;
    plan_number: string;
    scenario_name: string | null;
    status: ProductionPlanStatus;
  }>(
    db,
    sql`SELECT id, plan_number, scenario_name, status FROM planning.production_plan WHERE base_plan_id = ${id} ORDER BY created_at`,
  );
  const schedules = await rows<{
    id: string;
    schedule_number: string;
    status: ProductionPlanDetail['schedules'][number]['status'];
  }>(
    db,
    sql`SELECT id, schedule_number, status FROM planning.production_schedule WHERE plan_id = ${id} ORDER BY created_at`,
  );
  return {
    ...view!,
    orders: await planOrderViews(db, lines),
    scenarios,
    schedules,
    latest_evaluation: await latestEvaluation(db, id),
  };
}

// -- validation of plan orders -------------------------------------------------------------------
interface PreparedOrder {
  production_order_id: string;
  planned_quantity: string;
  due_date: string | null;
  planned_start_at: string | null;
  planned_end_at: string | null;
  sequence: number;
  priority_level: PriorityLevel | null;
  over_plan_reason: string | null;
  notes: string | null;
}

async function prepareOrders(
  db: Queryable,
  plan: {
    id: string | null;
    site_id: string;
    is_scenario: boolean;
    period_start: string;
    period_end: string;
  },
  inputs: readonly z.output<typeof PlanOrderInput>[],
): Promise<PreparedOrder[]> {
  const seen = new Set<string>();
  const orders = await findOrders(
    db,
    inputs.map((i) => i.production_order_id),
  );
  const out: PreparedOrder[] = [];
  inputs.forEach((i, idx) => {
    const field = `orders.${idx}`;
    if (seen.has(i.production_order_id))
      throw invalid('ORDER_DUPLICATE', 'An order is listed twice', field);
    seen.add(i.production_order_id);
    const o = orders.get(i.production_order_id);
    if (!o)
      throw invalid(
        'ORDER_NOT_FOUND',
        'Production order not found (not synchronised yet?)',
        `${field}.production_order_id`,
      );
    if (o.site_id !== plan.site_id)
      throw invalid(
        'WRONG_PLANT',
        `${o.order_number} belongs to another plant`,
        `${field}.production_order_id`,
      );
    if (!PLANNABLE_ORDER.includes(o.status)) {
      throw invalid(
        'ORDER_NOT_PLANNABLE',
        `${o.order_number} is ${o.status.replace('_', ' ')} and cannot be planned`,
        `${field}.production_order_id`,
      );
    }
    const remaining = Decimal.max(
      new Decimal(o.planned_quantity).minus(new Decimal(o.finished_good_quantity)),
      0,
    );
    const qty = i.planned_quantity ? new Decimal(i.planned_quantity) : remaining;
    if (qty.lte(0))
      throw invalid(
        'QUANTITY_INVALID',
        `${o.order_number} has nothing left to produce`,
        `${field}.planned_quantity`,
      );
    if (qty.gt(new Decimal(o.planned_quantity)) && !i.over_plan_reason?.trim()) {
      throw invalid(
        'OVER_PLAN_REASON_REQUIRED',
        `Planning ${qty.toFixed()} of ${o.order_number} exceeds its order quantity ${new Decimal(o.planned_quantity).toFixed()}; give a reason`,
        `${field}.over_plan_reason`,
      );
    }
    if (i.planned_start_at && i.planned_end_at && i.planned_end_at < i.planned_start_at) {
      throw invalid(
        'DATES_INVALID',
        'The order must end after it starts',
        `${field}.planned_end_at`,
      );
    }
    out.push({
      production_order_id: o.id,
      planned_quantity: qty.toFixed(),
      due_date: i.due_date ?? dayOrNull(o.planned_end_at),
      planned_start_at: i.planned_start_at ?? null,
      planned_end_at: i.planned_end_at ?? null,
      sequence: i.sequence ?? (idx + 1) * 10,
      priority_level: i.priority_level ?? null,
      over_plan_reason: i.over_plan_reason?.trim() || null,
      notes: i.notes ?? null,
    });
  });
  return out;
}

/** Orders of the list already committed to another (non-scenario) plan. */
async function committedElsewhere(
  db: Queryable,
  planId: string | null,
  orderIds: readonly string[],
) {
  if (orderIds.length === 0) return [];
  return rows<{ production_order_id: string; plan_number: string; status: string }>(
    db,
    sql`SELECT po.production_order_id, p.plan_number, p.status
        FROM planning.production_plan_order po JOIN planning.production_plan p ON p.id = po.plan_id
        WHERE po.production_order_id = ANY(${uuidArray([...orderIds])}) AND NOT p.is_scenario
          AND ${inList(sql`p.status`, COMMITTED_PLAN)}
          ${planId ? sql`AND p.id <> ${planId}` : sql``}`,
  );
}

async function requireNotCommitted(
  db: Queryable,
  planId: string | null,
  orderIds: readonly string[],
) {
  const taken = await committedElsewhere(db, planId, orderIds);
  if (taken.length > 0) {
    const orders = await findOrders(
      db,
      taken.map((t) => t.production_order_id),
    );
    throw conflict(
      'ORDER_ALREADY_PLANNED',
      `Already committed to another plan: ${taken.map((t) => `${orders.get(t.production_order_id)?.order_number ?? '?'} (${t.plan_number})`).join(', ')}`,
      { orders: taken },
    );
  }
}

async function writeOrders(
  ctx: { tx: Queryable; tenantId: string; now: Date },
  siteId: string,
  planId: string,
  list: PreparedOrder[],
) {
  await ctx.tx.execute(sql`DELETE FROM planning.production_plan_order WHERE plan_id = ${planId}`);
  for (const o of list) {
    await ctx.tx.execute(sql`
      INSERT INTO planning.production_plan_order (id, tenant_id, site_id, plan_id, production_order_id, planned_quantity,
        due_date, planned_start_at, planned_end_at, sequence, priority_level, over_plan_reason, notes, created_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${siteId}, ${planId}, ${o.production_order_id}, ${o.planned_quantity},
        ${o.due_date}::date, ${o.planned_start_at ? new Date(o.planned_start_at) : null},
        ${o.planned_end_at ? new Date(o.planned_end_at) : null}, ${o.sequence}, ${o.priority_level},
        ${o.over_plan_reason}, ${o.notes}, ${ctx.now})`);
  }
}

/** Snapshot of the plan as it is now (one row per revision). */
async function snapshot(
  env: { tx: Queryable; tenantId: string; now: Date; userId: string },
  planId: string,
  reason: string | null,
) {
  const p = await getPlan(env.tx, planId);
  const lines = await planOrders(env.tx, [planId]);
  const orders = await findOrders(
    env.tx,
    lines.map((l) => l.production_order_id),
  );
  await env.tx.execute(sql`
    INSERT INTO planning.production_plan_version (id, tenant_id, site_id, plan_id, revision_no, reason, snapshot, created_by, created_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${p.site_id}, ${planId}, ${p.revision_no}, ${reason},
      ${JSON.stringify({
        name: p.name,
        horizon_type: p.horizon_type,
        period_start: day(p.period_start),
        period_end: day(p.period_end),
        priority_level: p.priority_level,
        assumptions: p.assumptions,
        status: p.status,
        orders: lines.map((l) => ({
          production_order_id: l.production_order_id,
          order_number: orders.get(l.production_order_id)?.order_number ?? null,
          planned_quantity: l.planned_quantity,
          due_date: dayOrNull(l.due_date),
          planned_start_at: isoOrNull(l.planned_start_at),
          planned_end_at: isoOrNull(l.planned_end_at),
          sequence: l.sequence,
          priority_level: l.priority_level,
        })),
      })}::jsonb, ${env.userId}, ${env.now})
    ON CONFLICT (plan_id, revision_no) DO UPDATE SET snapshot = EXCLUDED.snapshot, reason = COALESCE(EXCLUDED.reason, planning.production_plan_version.reason)`);
}

const planData = (p: PlanRow | ProductionPlan, extra: Record<string, unknown> = {}) => ({
  plan_id: p.id,
  plan_number: p.plan_number,
  site_id: p.site_id,
  name: p.name,
  status: p.status,
  revision_no: p.revision_no,
  is_scenario: p.is_scenario,
  period_start: typeof p.period_start === 'string' ? p.period_start : day(p.period_start),
  period_end: typeof p.period_end === 'string' ? p.period_end : day(p.period_end),
  ...extra,
});

function checkPeriod(start: string, end: string) {
  if (end < start)
    throw invalid('PERIOD_INVALID', 'The period must end on or after its start', 'period_end');
  if ((Date.parse(end) - Date.parse(start)) / 86_400_000 > 366) {
    throw invalid('PERIOD_TOO_LONG', 'A plan covers at most one year', 'period_end');
  }
}

// -- commands ------------------------------------------------------------------------------------
export const CreatePlan = defineCommand({
  type: 'planning.CreatePlan.v1',
  permission: null,
  schema: CreatePlanBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.PLAN_MANAGE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    checkPeriod(b.period_start, b.period_end);
    const prepared = await prepareOrders(
      ctx.tx,
      {
        id: null,
        site_id: b.site_id,
        is_scenario: false,
        period_start: b.period_start,
        period_end: b.period_end,
      },
      b.orders,
    );
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'production_plan', 'PP-');
    await withConflicts(async () => {
      await ctx.tx.execute(sql`
        INSERT INTO planning.production_plan (id, tenant_id, site_id, plan_number, name, description, horizon_type,
          period_start, period_end, production_line_id, department_id, status, priority_level, assumptions,
          revision_no, is_scenario, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.name}, ${b.description ?? null}, ${b.horizon_type},
          ${b.period_start}::date, ${b.period_end}::date, ${b.production_line_id ?? null}, ${b.department_id ?? null},
          'draft', ${b.priority_level}, ${JSON.stringify(b.assumptions)}::jsonb, 1, false, 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`);
      await writeOrders(ctx, b.site_id, id, prepared);
    });
    const env = commandEnv(ctx);
    await snapshot(env, id, 'Created');
    const p = await getPlan(ctx.tx, id);
    ctx.track(
      planRecord(p, true)
        .event('created', ctx.now, planData(p, { orders: prepared.length }), p.site_id)
        .transition('create', null, 'draft', ctx.now),
    );
    ctx.audit({
      resourceType: 'production_plan',
      resourceId: id,
      changes: changed({ plan_number: number, name: b.name }),
    });
    return planDetail(ctx.tx, id);
  },
});

/** Editing an approved plan returns it to draft as a new revision (with a reason). */
async function beginEdit(ctx: CommandContext, p: PlanRow, reason: string | null | undefined) {
  guard('production_plan', 'edit', p.status, PLAN_FROM.edit);
  if (p.status === 'approved') {
    const r = reasonRequired(reason, 'change_reason');
    return { revise: true, reason: r };
  }
  return { revise: false, reason: reason?.trim() || null };
}

async function finishEdit(
  ctx: CommandContext,
  p: PlanRow,
  edit: { revise: boolean; reason: string | null },
  changes: Record<string, unknown>,
) {
  const env = commandEnv(ctx);
  if (edit.revise) {
    await ctx.tx.execute(sql`
      UPDATE planning.production_plan SET status = 'draft', revision_no = revision_no + 1, status_reason = ${edit.reason},
        approved_by = NULL, approved_at = NULL, submitted_by = NULL, submitted_at = NULL
      WHERE id = ${p.id}`);
  }
  await snapshot(env, p.id, edit.reason);
  const after = await getPlan(ctx.tx, p.id);
  const rec = planRecord(after).event(
    'updated',
    ctx.now,
    planData(after, { changes: Object.keys(changes), reason: edit.reason }),
    p.site_id,
  );
  if (edit.revise) rec.transition('revise', p.status, 'draft', ctx.now, edit.reason);
  ctx.track(rec);
  ctx.audit({ resourceType: 'production_plan', resourceId: p.id, changes: changed(changes) });
}

export const UpdatePlan = defineCommand({
  type: 'planning.UpdatePlan.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdatePlanBody }),
  async handle({ id, changes }, ctx) {
    const p = await getPlan(ctx.tx, id, true);
    authorize(ctx.principal, P.PLAN_MANAGE, p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.plan_number}`);
    const edit = await beginEdit(ctx, p, changes.change_reason);
    const start = changes.period_start ?? day(p.period_start);
    const end = changes.period_end ?? day(p.period_end);
    checkPeriod(start, end);
    const { change_reason: _r, ...rest } = changes;
    const set: ReturnType<typeof sql>[] = [];
    for (const k of [
      'name',
      'description',
      'horizon_type',
      'production_line_id',
      'department_id',
      'priority_level',
    ] as const) {
      if (rest[k] !== undefined) set.push(sql`${sql.raw(k)} = ${rest[k] ?? null}`);
    }
    if (rest.period_start !== undefined) set.push(sql`period_start = ${rest.period_start}::date`);
    if (rest.period_end !== undefined) set.push(sql`period_end = ${rest.period_end}::date`);
    if (rest.assumptions !== undefined)
      set.push(sql`assumptions = ${JSON.stringify(rest.assumptions)}::jsonb`);
    await withConflicts(() =>
      guardedUpdate(
        ctx.tx,
        'production_plan',
        id,
        p.version,
        sql.join([...set, touch(ctx)], sql`, `),
      ),
    );
    await finishEdit(ctx, p, edit, rest);
    return planDetail(ctx.tx, id);
  },
});

export const ReplacePlanOrders = defineCommand({
  type: 'planning.ReplacePlanOrders.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplacePlanOrdersBody.shape),
  async handle({ id, orders, change_reason }, ctx) {
    const p = await getPlan(ctx.tx, id, true);
    authorize(ctx.principal, P.PLAN_MANAGE, p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.plan_number}`);
    const edit = await beginEdit(ctx, p, change_reason);
    const prepared = await prepareOrders(
      ctx.tx,
      {
        id,
        site_id: p.site_id,
        is_scenario: p.is_scenario,
        period_start: day(p.period_start),
        period_end: day(p.period_end),
      },
      orders,
    );
    await withConflicts(() => writeOrders(ctx, p.site_id, id, prepared));
    await guardedUpdate(ctx.tx, 'production_plan', id, p.version, touch(ctx));
    await finishEdit(ctx, p, edit, { orders: prepared.length });
    return planDetail(ctx.tx, id);
  },
});

const ACTION_PERMISSION: Record<PlanAction, string> = {
  submit: P.PLAN_MANAGE,
  return: P.PLAN_APPROVE,
  approve: P.PLAN_APPROVE,
  release: P.PLAN_APPROVE,
  suspend: P.PLAN_MANAGE,
  resume: P.PLAN_MANAGE,
  complete: P.PLAN_MANAGE,
  cancel: P.PLAN_MANAGE,
};
const ACTION_EVENT: Partial<Record<PlanAction, string>> = {
  submit: 'submitted',
  approve: 'approved',
  release: 'released',
};

export const PlanActionCommand = defineCommand({
  type: 'planning.PlanAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(PLAN_ACTIONS) }).extend(PlanActionBody.shape),
  async handle({ id, action, reason }, ctx) {
    const p = await getPlan(ctx.tx, id, true);
    authorize(ctx.principal, ACTION_PERMISSION[action], p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.plan_number}`);
    if (p.is_scenario && action !== 'cancel') {
      throw conflict(
        'SCENARIO_NOT_RELEASABLE',
        'A scenario is for comparison only; apply its orders to a plan instead',
      );
    }
    guard('production_plan', action, p.status, PLAN_FROM[action]);
    if ((action === 'approve' || action === 'return') && p.approval_engine === 'workflow') {
      throw conflict(
        'APPROVAL_IN_WORKFLOW',
        `Plan ${p.plan_number} is decided in Workflow & Approval`,
      );
    }
    const why = PLAN_REASON.includes(action) ? reasonRequired(reason) : reason?.trim() || null;
    const policy = await loadPolicy(ctx.tx);
    let to = PLAN_TARGET[action];
    const set = [sql`status_reason = ${why}`];
    const lines = await planOrders(ctx.tx, [id]);
    if (action === 'submit') {
      if (lines.length === 0)
        throw invalid(
          'PLAN_EMPTY',
          'Add at least one production order before submitting',
          'orders',
        );
      await requireNotCommitted(
        ctx.tx,
        id,
        lines.map((l) => l.production_order_id),
      );
      const orders = await findOrders(
        ctx.tx,
        lines.map((l) => l.production_order_id),
      );
      const closed = lines.filter(
        (l) => !PLANNABLE_ORDER.includes(orders.get(l.production_order_id)?.status ?? 'unknown'),
      );
      if (closed.length > 0) {
        throw conflict(
          'ORDER_NOT_PLANNABLE',
          `Orders no longer plannable: ${closed.map((l) => orders.get(l.production_order_id)?.order_number ?? '?').join(', ')}`,
        );
      }
      set.push(sql`submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now}`);
      if (!policy.require_plan_approval) {
        to = 'approved';
        set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
      } else {
        set.push(sql`approval_engine = ${policy.approval_engine}`);
      }
    }
    if (action === 'approve') {
      checkSod(policy, p.submitted_by, ctx.principal.id);
      set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
    }
    if (action === 'return') set.push(sql`approved_by = NULL, approved_at = NULL`);
    if (action === 'release') set.push(sql`released_at = ${ctx.now}`);
    await withConflicts(() =>
      guardedUpdate(
        ctx.tx,
        'production_plan',
        id,
        p.version,
        sql.join([sql`status = ${to}`, ...set, touch(ctx)], sql`, `),
      ),
    );
    const after = await getPlan(ctx.tx, id);
    const rec = planRecord(after).transition(action, p.status, to, ctx.now, why);
    const name = ACTION_EVENT[action];
    const data = planData(after, {
      from: p.status,
      to,
      reason: why,
      orders: lines.map((l) => ({
        production_order_id: l.production_order_id,
        planned_quantity: l.planned_quantity,
        due_date: dayOrNull(l.due_date),
      })),
    });
    rec.event(name ?? 'status_changed', ctx.now, data, p.site_id);
    if (name && to !== PLAN_TARGET[action]) rec.event('approved', ctx.now, data, p.site_id);
    ctx.track(rec);
    const env = commandEnv(ctx);
    if (action === 'submit' && to === 'submitted' && after.approval_engine === 'workflow') {
      submitToWorkflow(env, {
        subject: 'production_plan',
        id,
        number: after.plan_number,
        site_id: after.site_id,
        submitted_at: after.submitted_at,
        title: `Plan ${after.plan_number}: ${after.name}`,
        description: after.description,
        priority:
          after.priority_level === 'critical'
            ? 'urgent'
            : after.priority_level === 'high'
              ? 'high'
              : 'normal',
        context: {
          plan_number: after.plan_number,
          horizon_type: after.horizon_type,
          period_start: day(after.period_start),
          period_end: day(after.period_end),
          affected_orders: lines.length,
          revision_no: after.revision_no,
          priority_level: after.priority_level,
        },
      });
    }
    if (p.status === 'submitted' && action === 'cancel' && p.approval_engine === 'workflow') {
      withdrawFromWorkflow(
        env,
        'production_plan',
        id,
        p.site_id,
        p.submitted_at,
        why ?? 'Plan cancelled',
      );
    }
    ctx.audit({
      resourceType: 'production_plan',
      resourceId: id,
      changes: { status: { from: p.status, to } },
    });
    return planDetail(ctx.tx, id);
  },
});

export const CreateScenario = defineCommand({
  type: 'planning.CreateScenario.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(CreateScenarioBody.shape),
  successStatus: 201,
  async handle({ id, scenario_name, copy_orders }, ctx) {
    const base = await getPlan(ctx.tx, id);
    authorize(ctx.principal, P.PLAN_MANAGE, base.site_id);
    if (base.is_scenario)
      throw conflict('SCENARIO_OF_SCENARIO', 'Create scenarios from a plan, not from a scenario');
    const sid = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'production_plan', 'PP-');
    await ctx.tx.execute(sql`
      INSERT INTO planning.production_plan (id, tenant_id, site_id, plan_number, name, description, horizon_type,
        period_start, period_end, production_line_id, department_id, status, priority_level, assumptions,
        revision_no, is_scenario, base_plan_id, scenario_name, version, created_at, updated_at, created_by, updated_by)
      SELECT ${sid}, tenant_id, site_id, ${number}, name, description, horizon_type, period_start, period_end,
        production_line_id, department_id, 'draft', priority_level, assumptions, 1, true, id, ${scenario_name}, 1,
        ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id}
      FROM planning.production_plan WHERE id = ${id}`);
    if (copy_orders) {
      await ctx.tx.execute(sql`
        INSERT INTO planning.production_plan_order (id, tenant_id, site_id, plan_id, production_order_id, planned_quantity,
          due_date, planned_start_at, planned_end_at, sequence, priority_level, over_plan_reason, notes, created_at)
        SELECT gen_random_uuid(), tenant_id, site_id, ${sid}, production_order_id, planned_quantity, due_date,
          planned_start_at, planned_end_at, sequence, priority_level, over_plan_reason, notes, ${ctx.now}
        FROM planning.production_plan_order WHERE plan_id = ${id}`);
    }
    await snapshot(commandEnv(ctx), sid, `Scenario of ${base.plan_number}`);
    const s = await getPlan(ctx.tx, sid);
    ctx.track(
      planRecord(s, true)
        .event('created', ctx.now, planData(s, { base_plan_id: id }), s.site_id)
        .transition('create', null, 'draft', ctx.now),
    );
    ctx.audit({
      resourceType: 'production_plan',
      resourceId: sid,
      changes: changed({ scenario_of: base.plan_number, scenario_name }),
    });
    return planDetail(ctx.tx, sid);
  },
});

// -- reads ---------------------------------------------------------------------------------------
export async function planVersions(db: Queryable, id: string): Promise<ProductionPlanVersion[]> {
  await getPlan(db, id);
  const list = await rows<{
    id: string;
    revision_no: number;
    reason: string | null;
    snapshot: Record<string, unknown>;
    created_by: string | null;
    created_at: unknown;
  }>(
    db,
    sql`SELECT id, revision_no, reason, snapshot, created_by, created_at FROM planning.production_plan_version
        WHERE plan_id = ${id} ORDER BY revision_no DESC`,
  );
  return list.map((v) => ({ ...v, created_at: iso(v.created_at) }));
}

export async function plannableOrders(
  db: Queryable,
  q: { site_id: string; q?: string; include_planned?: boolean; limit: number },
): Promise<PlannableOrder[]> {
  const list = await rows<
    OrderRow & {
      routing_number: string | null;
      routing_revision: number | null;
      routing_ops: number | null;
    }
  >(
    db,
    sql`SELECT o.id, o.site_id, o.order_number, o.item_id, o.uom, o.status, o.planned_quantity::text,
               o.released_quantity::text, o.finished_good_quantity::text, o.scrap_quantity::text, o.bom_id, o.routing_id,
               o.planned_start_at, o.planned_end_at, o.actual_start_at, o.actual_end_at, o.synced_at,
               r.routing_number, r.revision AS routing_revision, jsonb_array_length(r.operations) AS routing_ops
        FROM planning.production_order_ref o LEFT JOIN planning.routing_ref r ON r.id = o.routing_id
        WHERE ${where([
          sql`o.site_id = ${q.site_id}`,
          inList(sql`o.status`, PLANNABLE_ORDER),
          q.q ? sql`o.order_number ILIKE ${`%${escapeLike(q.q)}%`}` : null,
        ])}
        ORDER BY o.planned_end_at NULLS LAST, o.order_number LIMIT ${q.limit}`,
  );
  const committed = await committedElsewhere(
    db,
    null,
    list.map((o) => o.id),
  );
  const plans = await rows<{
    production_order_id: string;
    id: string;
    plan_number: string;
    status: ProductionPlanStatus;
  }>(
    db,
    committed.length
      ? sql`SELECT po.production_order_id, p.id, p.plan_number, p.status FROM planning.production_plan_order po
            JOIN planning.production_plan p ON p.id = po.plan_id
            WHERE NOT p.is_scenario AND ${inList(sql`p.status`, COMMITTED_PLAN)}
              AND po.production_order_id = ANY(${uuidArray(committed.map((c) => c.production_order_id))})`
      : sql`SELECT NULL::uuid AS production_order_id WHERE FALSE`,
  );
  const planOf = new Map(plans.map((p) => [p.production_order_id, p]));
  const prio = await rows<{ production_order_id: string; priority_level: PriorityLevel }>(
    db,
    list.length
      ? sql`SELECT production_order_id, priority_level FROM planning.order_priority WHERE production_order_id = ANY(${uuidArray(list.map((o) => o.id))})`
      : sql`SELECT NULL::uuid AS production_order_id WHERE FALSE`,
  );
  const prioOf = new Map(prio.map((p) => [p.production_order_id, p.priority_level]));
  const item = await refs(
    db,
    'item_ref',
    list.map((o) => o.item_id),
  );
  return list
    .filter((o) => q.include_planned || !planOf.has(o.id))
    .map((o) => {
      const pl = planOf.get(o.id);
      return {
        id: o.id,
        site_id: o.site_id,
        order_number: o.order_number,
        item: item(o.item_id),
        uom: o.uom,
        status: o.status,
        planned_quantity: new Decimal(o.planned_quantity).toFixed(),
        finished_good_quantity: new Decimal(o.finished_good_quantity).toFixed(),
        remaining_quantity: Decimal.max(
          new Decimal(o.planned_quantity).minus(new Decimal(o.finished_good_quantity)),
          0,
        ).toFixed(),
        planned_start_at: isoOrNull(o.planned_start_at),
        planned_end_at: isoOrNull(o.planned_end_at),
        routing:
          o.routing_id && o.routing_number
            ? {
                id: o.routing_id,
                number: o.routing_number,
                revision: o.routing_revision ?? 0,
                operations: o.routing_ops ?? 0,
              }
            : null,
        has_bom: Boolean(o.bom_id),
        priority_level: prioOf.get(o.id) ?? levelFromOrderPriority(null),
        committed_plan: pl ? { id: pl.id, plan_number: pl.plan_number, status: pl.status } : null,
      };
    });
}

export async function planProgress(db: Queryable, id: string): Promise<PlanProgress> {
  await getPlan(db, id);
  const views = await planOrderViews(db, await planOrders(db, [id]));
  let planned = new Decimal(0);
  let done = new Decimal(0);
  const orders = views.map((v) => {
    const pq = new Decimal(v.planned_quantity);
    const fg = Decimal.min(new Decimal(v.finished_good_quantity), pq);
    planned = planned.plus(pq);
    done = done.plus(fg);
    const end = v.actual_end_at ?? null;
    const dueEnd = v.due_date ? `${v.due_date}T23:59:59.999Z` : null;
    return {
      production_order_id: v.production_order.id,
      order_number: v.production_order.order_number,
      planned_quantity: pq.toFixed(),
      finished_good_quantity: new Decimal(v.finished_good_quantity).toFixed(),
      progress_pct: pq.gt(0) ? fg.mul(100).div(pq).toFixed(1) : '0.0',
      due_date: v.due_date,
      scheduled_end_at: v.scheduled_end_at,
      actual_end_at: v.actual_end_at,
      status: v.production_order.status,
      on_time: end && dueEnd ? end <= dueEnd : null,
    };
  });
  return {
    plan_id: id,
    orders,
    planned_quantity: planned.toFixed(),
    finished_good_quantity: done.toFixed(),
    progress_pct: planned.gt(0) ? done.mul(100).div(planned).toFixed(1) : '0.0',
  };
}

export async function comparePlans(
  db: Queryable,
  baseId: string,
  otherId: string,
): Promise<PlanComparison> {
  const [base, other] = await inSequence([() => planView(db, baseId), () => planView(db, otherId)]);
  if (base.site_id !== other.site_id)
    throw invalid('WRONG_PLANT', 'Plans of different plants cannot be compared', 'other');
  const [bl, ol] = await inSequence([
    () => planOrders(db, [baseId]),
    () => planOrders(db, [otherId]),
  ]);
  const orders = await findOrders(
    db,
    [...bl, ...ol].map((l) => l.production_order_id),
  );
  const num = (id: string) => orders.get(id)?.order_number ?? '?';
  const om = new Map(ol.map((l) => [l.production_order_id, l]));
  const bm = new Map(bl.map((l) => [l.production_order_id, l]));
  return {
    base: { plan: base, evaluation: await latestEvaluation(db, baseId) },
    other: { plan: other, evaluation: await latestEvaluation(db, otherId) },
    orders_only_in_base: bl
      .filter((l) => !om.has(l.production_order_id))
      .map((l) => num(l.production_order_id)),
    orders_only_in_other: ol
      .filter((l) => !bm.has(l.production_order_id))
      .map((l) => num(l.production_order_id)),
    quantity_differences: bl
      .filter(
        (l) =>
          om.has(l.production_order_id) &&
          !new Decimal(l.planned_quantity).eq(
            new Decimal(om.get(l.production_order_id)!.planned_quantity),
          ),
      )
      .map((l) => ({
        order_number: num(l.production_order_id),
        base: new Decimal(l.planned_quantity).toFixed(),
        other: new Decimal(om.get(l.production_order_id)!.planned_quantity).toFixed(),
      })),
  };
}

/** Plans holding an order (for exceptions and order changes). */
export async function plansOfOrder(db: Queryable, orderId: string) {
  return rows<{
    id: string;
    tenant_id: string;
    site_id: string;
    plan_number: string;
    status: ProductionPlanStatus;
    version: number;
  }>(
    db,
    sql`SELECT p.id, p.tenant_id, p.site_id, p.plan_number, p.status, p.version FROM planning.production_plan p
        JOIN planning.production_plan_order po ON po.plan_id = p.id
        WHERE po.production_order_id = ${orderId} AND NOT p.is_scenario AND ${inList(sql`p.status`, COMMITTED_PLAN)}`,
  );
}

/** Released plans become active when production starts on one of their orders; complete when all are done. */
export async function progressPlans(env: Env, orderId: string) {
  for (const p of await plansOfOrder(env.tx, orderId)) {
    const lines = await planOrders(env.tx, [p.id]);
    const orders = await findOrders(
      env.tx,
      lines.map((l) => l.production_order_id),
    );
    const statuses = lines.map((l) => orders.get(l.production_order_id)?.status ?? 'unknown');
    let to: ProductionPlanStatus | null = null;
    if (
      p.status === 'released' &&
      statuses.some((s) => s === 'in_progress' || s === 'completed' || s === 'closed')
    )
      to = 'active';
    if (
      ['released', 'active'].includes(p.status) &&
      statuses.length > 0 &&
      statuses.every((s) => ['completed', 'closed', 'cancelled'].includes(s))
    )
      to = 'completed';
    if (!to || to === p.status) continue;
    await env.tx.execute(
      sql`UPDATE planning.production_plan SET status = ${to}, version = version + 1, updated_at = ${env.now} WHERE id = ${p.id}`,
    );
    const after = await getPlan(env.tx, p.id);
    env.sink(
      planRecord(after)
        .transition(
          to === 'active' ? 'activate' : 'complete',
          p.status,
          to,
          env.now,
          'Production progress',
        )
        .event(
          'status_changed',
          env.now,
          planData(after, { from: p.status, to, reason: 'Production progress' }),
          p.site_id,
        ),
    );
  }
}

/**
 * A Workflow & Approval outcome for a submitted plan (J §13.1): approved → approved in the final
 * approver's name; any other outcome → back to draft with the reason. Only the submission the
 * key names is affected; repeated or stale outcomes change nothing.
 */
export async function applyPlanOutcome(env: Env, d: WorkflowOutcomeData, id: string, at: number) {
  const p = await one<PlanRow>(
    env.tx,
    sql`SELECT * FROM planning.production_plan WHERE id = ${id} FOR UPDATE`,
  );
  if (!p || p.status !== 'submitted' || p.approval_engine !== 'workflow') return;
  if (!p.submitted_at || new Date(iso(p.submitted_at)).getTime() !== at) return;
  const approved = d.outcome === 'approved';
  const by = d.decided_by ?? SYSTEM_USER;
  const why = outcomeReason(d);
  const to: ProductionPlanStatus = approved ? 'approved' : 'draft';
  await env.tx.execute(sql`
    UPDATE planning.production_plan SET status = ${to}, status_reason = ${approved ? null : why},
      approved_by = ${approved ? by : null}, approved_at = ${approved ? env.now : null},
      version = version + 1, updated_at = ${env.now}, updated_by = ${by}
    WHERE id = ${id}`);
  const after = await getPlan(env.tx, id);
  const rec = planRecord(after).transition(
    approved ? 'approve' : 'return',
    p.status,
    to,
    env.now,
    why,
  );
  rec.event(
    approved ? 'approved' : 'status_changed',
    env.now,
    planData(after, { from: p.status, to, reason: why, workflow_request_id: d.request_id }),
    p.site_id,
  );
  env.sink(rec);
  if (approved) reportExecution(env, d, id, p.site_id, p.plan_number, null);
  else if (d.outcome === 'returned') {
    withdrawFromWorkflow(
      env,
      'production_plan',
      id,
      p.site_id,
      p.submitted_at,
      'Returned to draft for changes',
    );
  }
}
