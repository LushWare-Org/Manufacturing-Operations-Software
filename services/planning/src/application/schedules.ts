/**
 * Production schedules and their versions (plan §4.6–4.8): a schedule is a container of versions;
 * engine runs, revisions and manual edits produce draft versions; one version at a time is
 * published. Publishing re-validates the version against the current state, releases the previous
 * version's resource reservations and books the new ones — the database refuses overlapping
 * active reservations, so two published schedules can never double-book a resource. Published
 * versions are never edited; changes go through revisions, and every version is kept.
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateProductionScheduleBody,
  MoveOperationBody,
  SCHEDULE_ACTIONS,
  VERSION_ACTIONS,
  VersionActionBody,
  type Gantt,
  type GanttBar,
  type GanttRow,
  type Interval,
  type OperationChange,
  type PlanningPolicy,
  type ProductionSchedule,
  type ProductionScheduleDetail,
  type ProductionScheduleStatus,
  type ScheduleActuals,
  type ScheduleConflict,
  type ScheduledOperation,
  type ScheduleVersion,
  type ScheduleVersionDetail,
  type SchedulingStrategy,
  type SchedulingSummary,
  type VersionAction,
  type VersionComparison,
  type VersionStatus,
  type PriorityLevel,
  type Explanation,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import {
  guard,
  PlanningRecord,
  SCHEDULE_FROM,
  scheduleActions,
  VERSION_FROM,
  versionActions,
} from '../domain/rules';
import { fitForward } from '../domain/scheduler/fit';
import type { Assignment, ScheduleProposal, Unscheduled } from '../domain/scheduler/types';
import { netWorking, summarize, validate, type Conflict } from '../domain/scheduler/validate';
import { MINUTE } from '../domain/time';
import {
  csv,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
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
  guardedUpdate,
  invalid,
  inList,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  reasonRequired,
  refs,
  requireActiveSite,
  resourceRefs,
  siteZone,
  touch,
  withConflicts,
} from './common';
import {
  activeReservations,
  buildProblem,
  parseKey,
  resourceKey,
  resourceTimes,
  loadResources,
  type BuiltProblem,
  type JobInput,
} from './context';
import { commandEnv, type Env } from './events';
import { SchedulingStrategy as StrategySchema } from '@mom/contracts';

// -- rows ----------------------------------------------------------------------------------------
export interface ScheduleRow {
  id: string;
  tenant_id: string;
  site_id: string;
  schedule_number: string;
  name: string;
  plan_id: string | null;
  horizon_start: unknown;
  horizon_end: unknown;
  status: ProductionScheduleStatus;
  published_version_id: string | null;
  latest_version_id: string | null;
  original_version_id: string | null;
  is_locked: boolean;
  locked_by: string | null;
  locked_at: unknown;
  lock_reason: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export interface VersionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  schedule_id: string;
  version_no: number;
  kind: ScheduleVersion['kind'];
  parent_version_id: string | null;
  run_id: string | null;
  revision_id: string | null;
  status: VersionStatus;
  is_feasible: boolean;
  analysis_only: boolean;
  hard_conflicts: number;
  soft_conflicts: number;
  metrics: SchedulingSummary | null;
  strategy: SchedulingStrategy | null;
  validated_at: unknown;
  submitted_by: string | null;
  submitted_at: unknown;
  approved_by: string | null;
  approved_at: unknown;
  published_by: string | null;
  published_at: unknown;
  superseded_at: unknown;
  status_reason: string | null;
  version: number;
  created_at: unknown;
  created_by: string | null;
}

export interface OpRow {
  id: string;
  version_id: string;
  schedule_id: string;
  production_order_id: string;
  order_number: string;
  item_id: string | null;
  op_key: string;
  operation_code: string | null;
  sequence: number;
  name: string;
  work_center_id: string | null;
  resource_type: 'machine' | 'workstation' | 'work_center' | null;
  resource_id: string | null;
  slot_no: number;
  quantity: string;
  setup_minutes: string;
  run_minutes: string;
  changeover_minutes: string;
  start_at: unknown;
  end_at: unknown;
  status: ScheduledOperation['status'];
  is_pinned: boolean;
  predecessor_keys: string[];
  due_at: unknown;
  priority_level: PriorityLevel | null;
  priority_score: string | null;
  material_ready_at: unknown;
  late_minutes: number;
  explanation: Explanation | null;
  constraint_flags: string[];
  version: number;
}

const OP_COLUMNS =
  sql.raw(`id, version_id, schedule_id, production_order_id, order_number, item_id, op_key,
  operation_code, sequence, name, work_center_id, resource_type, resource_id, slot_no, quantity::text,
  setup_minutes::text, run_minutes::text, changeover_minutes::text, start_at, end_at, status, is_pinned,
  predecessor_keys, due_at, priority_level, priority_score::text, material_ready_at, late_minutes,
  explanation, constraint_flags, version`);

export async function getSchedule(
  db: Queryable,
  id: string,
  forUpdate = false,
): Promise<ScheduleRow> {
  const s = await one<ScheduleRow>(
    db,
    sql`SELECT * FROM planning.production_schedule WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!s) throw notFound('SCHEDULE_NOT_FOUND', 'Schedule not found');
  return s;
}

export async function getVersion(
  db: Queryable,
  id: string,
  forUpdate = false,
): Promise<VersionRow> {
  const v = await one<VersionRow>(
    db,
    sql`SELECT * FROM planning.schedule_version WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!v) throw notFound('VERSION_NOT_FOUND', 'Schedule version not found');
  return v;
}

export const versionOps = (db: Queryable, versionId: string) =>
  rows<OpRow>(
    db,
    sql`SELECT ${OP_COLUMNS} FROM planning.scheduled_operation WHERE version_id = ${versionId} ORDER BY start_at NULLS LAST, order_number, sequence`,
  );

export const scheduleRecord = (
  s: { id: string; tenant_id: string; version?: number },
  created = false,
) => PlanningRecord.of('ProductionSchedule', 'schedule', s, { created });

// -- views ---------------------------------------------------------------------------------------
export async function versionViews(db: Queryable, list: VersionRow[]): Promise<ScheduleVersion[]> {
  if (list.length === 0) return [];
  const counts = await rows<{ version_id: string; n: number }>(
    db,
    sql`SELECT version_id, COUNT(*)::int AS n FROM planning.scheduled_operation
        WHERE version_id = ANY(${uuidArray(list.map((v) => v.id))}) GROUP BY version_id`,
  );
  const n = new Map(counts.map((c) => [c.version_id, c.n]));
  return list.map((v) => ({
    id: v.id,
    schedule_id: v.schedule_id,
    version_no: v.version_no,
    kind: v.kind,
    parent_version_id: v.parent_version_id,
    run_id: v.run_id,
    revision_id: v.revision_id,
    status: v.status,
    is_feasible: v.is_feasible,
    analysis_only: v.analysis_only,
    hard_conflicts: v.hard_conflicts,
    soft_conflicts: v.soft_conflicts,
    metrics: v.metrics,
    strategy: v.strategy,
    validated_at: isoOrNull(v.validated_at),
    submitted_by: v.submitted_by,
    submitted_at: isoOrNull(v.submitted_at),
    approved_by: v.approved_by,
    approved_at: isoOrNull(v.approved_at),
    published_by: v.published_by,
    published_at: isoOrNull(v.published_at),
    superseded_at: isoOrNull(v.superseded_at),
    status_reason: v.status_reason,
    operation_count: n.get(v.id) ?? 0,
    // Versions of a revision move through the revision's actions.
    allowed_actions: v.revision_id
      ? (['simulate'] as VersionAction[]).filter((a) => VERSION_FROM[a].includes(v.status))
      : versionActions(v.status),
    version: v.version,
    created_at: iso(v.created_at),
    created_by: v.created_by,
  }));
}

export async function versionView(db: Queryable, id: string) {
  return (await versionViews(db, [await getVersion(db, id)]))[0]!;
}

async function scheduleViews(db: Queryable, list: ScheduleRow[]): Promise<ProductionSchedule[]> {
  if (list.length === 0) return [];
  const plans = await rows<{ id: string; plan_number: string; name: string }>(
    db,
    sql`SELECT id, plan_number, name FROM planning.production_plan
        WHERE id = ANY(${uuidArray(list.map((s) => s.plan_id).filter((x): x is string => Boolean(x)))})`,
  );
  const plan = new Map(plans.map((p) => [p.id, p]));
  const pubIds = list.map((s) => s.published_version_id).filter((x): x is string => Boolean(x));
  const pubs = pubIds.length
    ? await rows<{ id: string; version_no: number }>(
        db,
        sql`SELECT id, version_no FROM planning.schedule_version WHERE id = ANY(${uuidArray(pubIds)})`,
      )
    : [];
  const pub = new Map(pubs.map((p) => [p.id, p.version_no]));
  const exc = await rows<{ schedule_id: string; n: number }>(
    db,
    sql`SELECT schedule_id, COUNT(*)::int AS n FROM planning.planning_exception
        WHERE schedule_id = ANY(${uuidArray(list.map((s) => s.id))}) AND status IN ('open', 'acknowledged', 'revision_created')
        GROUP BY schedule_id`,
  );
  const ex = new Map(exc.map((e) => [e.schedule_id, e.n]));
  return list.map((s) => ({
    id: s.id,
    site_id: s.site_id,
    schedule_number: s.schedule_number,
    name: s.name,
    plan: s.plan_id ? (plan.get(s.plan_id) ?? null) : null,
    horizon_start: iso(s.horizon_start),
    horizon_end: iso(s.horizon_end),
    status: s.status,
    published_version_id: s.published_version_id,
    published_version_no: s.published_version_id ? (pub.get(s.published_version_id) ?? null) : null,
    latest_version_id: s.latest_version_id,
    original_version_id: s.original_version_id,
    is_locked: s.is_locked,
    locked_by: s.locked_by,
    locked_at: isoOrNull(s.locked_at),
    lock_reason: s.lock_reason,
    open_exceptions: ex.get(s.id) ?? 0,
    allowed_actions: scheduleActions(s.status, s.is_locked),
    version: s.version,
    created_at: iso(s.created_at),
    updated_at: iso(s.updated_at),
  }));
}

export async function scheduleView(db: Queryable, id: string) {
  return (await scheduleViews(db, [await getSchedule(db, id)]))[0]!;
}

export async function listSchedules(
  db: Queryable,
  q: {
    site_id?: string;
    plan_id?: string;
    status?: string;
    q?: string;
    cursor?: string;
    limit: number;
  },
) {
  const statuses = csv(q.status);
  const list = await rows<ScheduleRow>(
    db,
    sql`SELECT * FROM planning.production_schedule
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.plan_id ? sql`plan_id = ${q.plan_id}` : null,
          statuses.length ? inList(sql`status`, statuses) : null,
          q.q
            ? sql`(schedule_number ILIKE ${`%${escapeLike(q.q)}%`} OR name ILIKE ${`%${escapeLike(q.q)}%`})`
            : null,
          cursorWhere(q.cursor),
        ])}
        ORDER BY created_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(await scheduleViews(db, list), q.limit, (v) => v.created_at);
}

export async function scheduleDetail(db: Queryable, id: string): Promise<ProductionScheduleDetail> {
  const s = await getSchedule(db, id);
  const [view] = await scheduleViews(db, [s]);
  const versions = await rows<VersionRow>(
    db,
    sql`SELECT * FROM planning.schedule_version WHERE schedule_id = ${id} ORDER BY version_no DESC`,
  );
  const { revisionsOf } = await import('./revisions');
  return {
    ...view!,
    versions: await versionViews(db, versions),
    revisions: await revisionsOf(db, id),
  };
}

export async function opViews(db: Queryable, ops: OpRow[]): Promise<ScheduledOperation[]> {
  const res = await resourceRefs(
    db,
    ops.map((o) => o.resource_id),
  );
  const wc = await refs(
    db,
    'work_center_ref',
    ops.map((o) => o.work_center_id),
  );
  const item = await refs(
    db,
    'item_ref',
    ops.map((o) => o.item_id),
  );
  const labor = ops.length
    ? await rows<{
        scheduled_operation_id: string;
        employee_id: string;
        display_name: string | null;
        skill_code: string | null;
      }>(
        db,
        sql`SELECT a.scheduled_operation_id, a.employee_id, e.display_name, a.skill_code
            FROM planning.scheduled_labor_assignment a LEFT JOIN planning.employee_ref e ON e.id = a.employee_id
            WHERE a.scheduled_operation_id = ANY(${uuidArray(ops.map((o) => o.id))})`,
      )
    : [];
  const progress = ops.length
    ? await rows<{
        order_id: string;
        operation_code: string;
        status: string;
        actual_start_at: unknown;
        actual_end_at: unknown;
        good_quantity: string | null;
      }>(
        db,
        sql`SELECT order_id, operation_code, status, actual_start_at, actual_end_at, good_quantity::text
            FROM planning.operation_progress WHERE order_id = ANY(${uuidArray([...new Set(ops.map((o) => o.production_order_id))])})`,
      )
    : [];
  const pg = new Map(progress.map((p) => [`${p.order_id}|${p.operation_code}`, p]));
  return ops.map((o) => {
    const p = o.operation_code ? pg.get(`${o.production_order_id}|${o.operation_code}`) : undefined;
    return {
      id: o.id,
      version_id: o.version_id,
      production_order_id: o.production_order_id,
      order_number: o.order_number,
      item: item(o.item_id),
      op_key: o.op_key,
      operation_code: o.operation_code,
      sequence: o.sequence,
      name: o.name,
      work_center: wc(o.work_center_id),
      resource_type: o.resource_type,
      resource: res(o.resource_id),
      slot_no: o.slot_no,
      quantity: new Decimal(o.quantity).toFixed(),
      setup_minutes: new Decimal(o.setup_minutes).toFixed(),
      run_minutes: new Decimal(o.run_minutes).toFixed(),
      changeover_minutes: new Decimal(o.changeover_minutes).toFixed(),
      start_at: isoOrNull(o.start_at),
      end_at: isoOrNull(o.end_at),
      status: o.status,
      is_pinned: o.is_pinned,
      predecessor_keys: o.predecessor_keys ?? [],
      due_at: isoOrNull(o.due_at),
      priority_level: o.priority_level,
      priority_score: o.priority_score,
      material_ready_at: isoOrNull(o.material_ready_at),
      late_minutes: o.late_minutes,
      explanation: o.explanation,
      constraint_flags: o.constraint_flags ?? [],
      labor: labor
        .filter((l) => l.scheduled_operation_id === o.id)
        .map((l) => ({
          employee_id: l.employee_id,
          display_name: l.display_name ?? '(unknown)',
          skill_code: l.skill_code,
        })),
      actual: p
        ? {
            status: p.status,
            actual_start_at: isoOrNull(p.actual_start_at),
            actual_end_at: isoOrNull(p.actual_end_at),
            good_quantity: new Decimal(p.good_quantity ?? '0').toFixed(),
          }
        : null,
      version: o.version,
    };
  });
}

export async function versionConflicts(
  db: Queryable,
  versionId: string,
): Promise<ScheduleConflict[]> {
  const list = await rows<ScheduleConflict & { created_at: unknown }>(
    db,
    sql`SELECT id, scheduled_operation_id, conflict_type, severity, resource_type, resource_id, message, details, created_at
        FROM planning.schedule_conflict WHERE version_id = ${versionId} ORDER BY severity, created_at`,
  );
  return list.map(({ created_at: _c, ...c }) => c);
}

export async function versionDetail(db: Queryable, id: string): Promise<ScheduleVersionDetail> {
  const v = await versionView(db, id);
  return {
    ...v,
    operations: await opViews(db, await versionOps(db, id)),
    conflicts: await versionConflicts(db, id),
  };
}

// -- building, persisting, validating ------------------------------------------------------------
/** Job inputs of orders, with the quantities, due dates and priorities of a plan when given. */
export async function jobInputs(
  db: Queryable,
  planId: string | null,
  orderIds: readonly string[],
): Promise<JobInput[]> {
  const plan = planId
    ? await rows<{
        production_order_id: string;
        planned_quantity: string;
        due_date: unknown;
        planned_start_at: unknown;
        priority_level: PriorityLevel | null;
        plan_level: PriorityLevel;
      }>(
        db,
        sql`SELECT po.production_order_id, po.planned_quantity::text, po.due_date, po.planned_start_at, po.priority_level,
                   p.priority_level AS plan_level
            FROM planning.production_plan_order po JOIN planning.production_plan p ON p.id = po.plan_id
            WHERE po.plan_id = ${planId}`,
      )
    : [];
  const byOrder = new Map(plan.map((p) => [p.production_order_id, p]));
  return [...new Set(orderIds)].map((id) => {
    const p = byOrder.get(id);
    return p
      ? {
          order_id: id,
          quantity: p.planned_quantity,
          due_date: p.due_date ? toDate(p.due_date).toISOString().slice(0, 10) : null,
          planned_start_at: isoOrNull(p.planned_start_at),
          priority_level: p.priority_level ?? p.plan_level,
        }
      : { order_id: id };
  });
}

export const strategyOf = (s: unknown, policy: PlanningPolicy): SchedulingStrategy =>
  StrategySchema.parse({ ...policy.default_strategy, ...((s as object | null) ?? {}) });

export interface PersistArgs {
  schedule: ScheduleRow;
  kind: ScheduleVersion['kind'];
  parent_version_id: string | null;
  run_id: string | null;
  revision_id: string | null;
  built: BuiltProblem;
  proposal: ScheduleProposal;
  conflicts: Conflict[];
  summary: SchedulingSummary;
}

/** Writes a draft version with its operations, labor assignments and conflicts. */
export async function persistVersion(env: Env, a: PersistArgs): Promise<string> {
  const id = uuid7();
  const no = await one<{ n: number }>(
    env.tx,
    sql`SELECT COALESCE(MAX(version_no), 0) + 1 AS n FROM planning.schedule_version WHERE schedule_id = ${a.schedule.id}`,
  );
  const p = a.built.problem;
  const hard = a.conflicts.filter((c) => c.severity === 'hard').length;
  const soft = a.conflicts.filter((c) => c.severity === 'soft').length;
  await env.tx.execute(sql`
    INSERT INTO planning.schedule_version (id, tenant_id, site_id, schedule_id, version_no, kind, parent_version_id, run_id,
      revision_id, status, is_feasible, analysis_only, hard_conflicts, soft_conflicts, metrics, strategy, validated_at,
      version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${a.schedule.site_id}, ${a.schedule.id}, ${no!.n}, ${a.kind}, ${a.parent_version_id},
      ${a.run_id}, ${a.revision_id}, 'draft', ${hard === 0}, ${p.strategy.capacity_mode === 'infinite'}, ${hard}, ${soft},
      ${JSON.stringify(a.summary)}::jsonb, ${JSON.stringify(p.strategy)}::jsonb, ${env.now}, 1, ${env.now}, ${env.now},
      ${env.userId}, ${env.userId})`);
  await writeOperations(env, a.schedule, id, a.built, a.proposal);
  await writeConflicts(env, a.schedule.site_id, id, a.conflicts);
  await env.tx.execute(sql`
    UPDATE planning.production_schedule SET latest_version_id = ${id}, version = version + 1, updated_at = ${env.now}
    WHERE id = ${a.schedule.id}`);
  return id;
}

async function writeOperations(
  env: Env,
  schedule: ScheduleRow,
  versionId: string,
  built: BuiltProblem,
  proposal: ScheduleProposal,
) {
  const jobs = new Map(built.problem.jobs.map((j) => [j.order_id, j]));
  const opIds = new Map<string, string>();
  const insert = async (vals: {
    order_id: string;
    op_key: string;
    code: string | null;
    sequence: number;
    name: string;
    work_center_id: string | null;
    resource: string | null;
    quantity: number;
    setup: number;
    run: number;
    changeover: number;
    start: number | null;
    end: number | null;
    status: string;
    pinned: boolean;
    preds: string[];
    late: number;
    explanation: unknown;
    flags: string[];
  }) => {
    const j = jobs.get(vals.order_id);
    const r = vals.resource ? parseKey(vals.resource) : null;
    const id = uuid7();
    opIds.set(`${vals.order_id}|${vals.op_key}`, id);
    await env.tx.execute(sql`
      INSERT INTO planning.scheduled_operation (id, tenant_id, site_id, version_id, schedule_id, production_order_id,
        order_number, item_id, op_key, operation_code, sequence, name, work_center_id, resource_type, resource_id, slot_no,
        quantity, setup_minutes, run_minutes, changeover_minutes, start_at, end_at, status, is_pinned, predecessor_keys,
        due_at, priority_level, priority_score, material_ready_at, late_minutes, explanation, constraint_flags, version,
        created_at, updated_at)
      VALUES (${id}, ${env.tenantId}, ${schedule.site_id}, ${versionId}, ${schedule.id}, ${vals.order_id},
        ${j?.order_number ?? '?'}, ${j?.item_id ?? null}, ${vals.op_key}, ${vals.code}, ${vals.sequence}, ${vals.name},
        ${vals.work_center_id}, ${r?.resource_type ?? null}, ${r?.resource_id ?? null}, ${r?.slot_no ?? 1},
        ${vals.quantity.toFixed(6)}, ${vals.setup.toFixed(4)}, ${vals.run.toFixed(4)}, ${vals.changeover.toFixed(4)},
        ${vals.start === null ? null : new Date(vals.start)}, ${vals.end === null ? null : new Date(vals.end)},
        ${vals.status}, ${vals.pinned}, ${`{${vals.preds.map((x) => `"${x}"`).join(',')}}`}::text[],
        ${j?.due_at ? new Date(j.due_at) : null}, ${j?.priority_level ?? null}, ${j ? j.priority_score.toFixed(4) : null},
        ${j?.material.ready_at ? new Date(j.material.ready_at) : null}, ${vals.late},
        ${vals.explanation === null ? null : JSON.stringify(vals.explanation)}::jsonb,
        ${`{${vals.flags.map((x) => `"${x}"`).join(',')}}`}::text[], 1, ${env.now}, ${env.now})`);
    return id;
  };
  for (const a of proposal.assignments) {
    const op = jobs.get(a.order_id)?.operations.find((o) => o.key === a.op_key);
    const id = await insert({
      order_id: a.order_id,
      op_key: a.op_key,
      code: op?.code ?? null,
      sequence: op?.sequence ?? 0,
      name: op?.name ?? a.op_key,
      work_center_id: op?.work_center_id ?? null,
      resource: a.resource,
      quantity: op?.quantity ?? 0,
      setup: a.setup_minutes,
      run: a.run_minutes,
      changeover: a.changeover_minutes,
      start: a.start,
      end: a.end,
      status: op?.in_progress ? 'in_progress' : 'scheduled',
      pinned: a.pinned,
      preds: op?.predecessors ?? [],
      late: a.late_minutes,
      explanation: a.explanation,
      flags: a.flags,
    });
    for (const l of a.labor) {
      await env.tx.execute(sql`
        INSERT INTO planning.scheduled_labor_assignment (id, tenant_id, site_id, version_id, scheduled_operation_id,
          employee_id, skill_code, start_at, end_at)
        VALUES (${uuid7()}, ${env.tenantId}, ${schedule.site_id}, ${versionId}, ${id}, ${l.employee_id}, ${l.skill_code},
          ${new Date(a.start)}, ${new Date(a.end)})`);
    }
  }
  const seen = new Set(proposal.assignments.map((a) => `${a.order_id}|${a.op_key}`));
  for (const u of proposal.unscheduled) {
    const key = `${u.order_id}|${u.op_key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const op = jobs.get(u.order_id)?.operations.find((o) => o.key === u.op_key);
    await insert({
      order_id: u.order_id,
      op_key: u.op_key,
      code: op?.code ?? null,
      sequence: op?.sequence ?? 0,
      name: op?.name ?? '(order without schedulable operations)',
      work_center_id: op?.work_center_id ?? null,
      resource: null,
      quantity: op?.quantity ?? jobs.get(u.order_id)?.quantity ?? 0,
      setup: op?.setup_minutes ?? 0,
      run: op ? op.run_minutes_per_unit * op.quantity : 0,
      changeover: 0,
      start: null,
      end: null,
      status: 'unscheduled',
      pinned: false,
      preds: op?.predecessors ?? [],
      late: 0,
      explanation: {
        start_reason: 'horizon',
        start_detail: u.reason,
        chosen: null,
        chosen_reason: u.reason,
        candidates: [],
        constraints: [u.reason_code],
      } satisfies Explanation,
      flags: [u.reason_code],
    });
  }
}

async function writeConflicts(
  env: Env,
  siteId: string,
  versionId: string,
  conflicts: readonly Conflict[],
) {
  await env.tx.execute(sql`DELETE FROM planning.schedule_conflict WHERE version_id = ${versionId}`);
  if (conflicts.length === 0) return;
  const ops = await rows<{ id: string; production_order_id: string; op_key: string }>(
    env.tx,
    sql`SELECT id, production_order_id, op_key FROM planning.scheduled_operation WHERE version_id = ${versionId}`,
  );
  const opId = new Map(ops.map((o) => [`${o.production_order_id}|${o.op_key}`, o.id]));
  for (const c of conflicts) {
    const r = c.resource ? parseKey(c.resource) : null;
    await env.tx.execute(sql`
      INSERT INTO planning.schedule_conflict (id, tenant_id, site_id, version_id, scheduled_operation_id, conflict_type,
        severity, resource_type, resource_id, message, details, created_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${versionId},
        ${c.order_id && c.op_key ? (opId.get(`${c.order_id}|${c.op_key}`) ?? null) : null}, ${c.conflict_type},
        ${c.severity}, ${r?.resource_type ?? null}, ${r?.resource_id ?? null}, ${c.message.slice(0, 2000)},
        ${JSON.stringify(c.details)}::jsonb, ${env.now})`);
  }
}

/** Assignments and unscheduled operations of a stored version (for validation). */
function toAssignments(
  ops: readonly OpRow[],
  labor: readonly {
    scheduled_operation_id: string;
    employee_id: string;
    skill_code: string | null;
  }[],
) {
  const assignments: Assignment[] = [];
  const unscheduled: Unscheduled[] = [];
  for (const o of ops) {
    if (!o.start_at || !o.end_at) {
      unscheduled.push({
        order_id: o.production_order_id,
        op_key: o.op_key,
        reason_code: o.constraint_flags[0] ?? 'UNSCHEDULED',
        reason: o.explanation?.chosen_reason ?? 'Not scheduled',
      });
      continue;
    }
    const setup = Number(o.setup_minutes);
    const run = Number(o.run_minutes);
    const ch = Number(o.changeover_minutes);
    assignments.push({
      order_id: o.production_order_id,
      op_key: o.op_key,
      resource:
        o.resource_type && o.resource_id
          ? resourceKey(o.resource_type, o.resource_id, o.slot_no)
          : null,
      start: toDate(o.start_at).getTime(),
      end: toDate(o.end_at).getTime(),
      setup_minutes: setup,
      run_minutes: run,
      changeover_minutes: ch,
      work_minutes: Math.max(1, setup + run + ch),
      labor: labor
        .filter((l) => l.scheduled_operation_id === o.id)
        .map((l) => ({ employee_id: l.employee_id, skill_code: l.skill_code })),
      flags: o.constraint_flags,
      late_minutes: o.late_minutes,
      pinned: o.is_pinned || o.status === 'in_progress',
      explanation: o.explanation ?? {
        start_reason: 'pinned',
        start_detail: '',
        chosen: null,
        chosen_reason: '',
        candidates: [],
        constraints: [],
      },
    });
  }
  return { assignments, unscheduled };
}

/** Problem for a stored version: its orders, at the current state, without its own reservations. */
export async function problemForVersion(
  env: Env,
  schedule: ScheduleRow,
  v: VersionRow,
  policy: PlanningPolicy,
) {
  const ops = await versionOps(env.tx, v.id);
  const orderIds = [...new Set(ops.map((o) => o.production_order_id))];
  const tz = await siteZone(env.tx, schedule.site_id);
  const built = await buildProblem(env.tx, {
    siteId: schedule.site_id,
    timeZone: tz,
    horizonStart: toDate(schedule.horizon_start).getTime(),
    horizonEnd: toDate(schedule.horizon_end).getTime(),
    now: env.now.getTime(),
    strategy: strategyOf(v.strategy, policy),
    policy,
    jobs: await jobInputs(env.tx, schedule.plan_id, orderIds),
    excludeScheduleId: schedule.id,
  });
  return { built, ops };
}

/** Re-validates a stored version against the current state: refreshes conflicts and metrics. */
export async function validateVersion(env: Env, schedule: ScheduleRow, v: VersionRow) {
  const policy = await loadPolicy(env.tx);
  const { built, ops } = await problemForVersion(env, schedule, v, policy);
  const labor = ops.length
    ? await rows<{
        scheduled_operation_id: string;
        employee_id: string;
        skill_code: string | null;
      }>(
        env.tx,
        sql`SELECT scheduled_operation_id, employee_id, skill_code FROM planning.scheduled_labor_assignment WHERE version_id = ${v.id}`,
      )
    : [];
  const { assignments, unscheduled } = toAssignments(ops, labor);
  const conflicts = validate(built.problem, assignments, unscheduled);
  const summary = summarize(built.problem, assignments, unscheduled, conflicts);
  const hard = conflicts.filter((c) => c.severity === 'hard').length;
  const soft = conflicts.filter((c) => c.severity === 'soft').length;
  await writeConflicts(env, schedule.site_id, v.id, conflicts);
  await env.tx.execute(sql`
    UPDATE planning.schedule_version SET hard_conflicts = ${hard}, soft_conflicts = ${soft}, is_feasible = ${hard === 0},
      metrics = ${JSON.stringify(summary)}::jsonb, validated_at = ${env.now}, version = version + 1,
      updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${v.id}`);
  // late minutes may have changed with the due dates
  for (const a of assignments) {
    const j = built.problem.jobs.find((x) => x.order_id === a.order_id);
    const late = j?.due_at && a.end > j.due_at ? Math.round((a.end - j.due_at) / MINUTE) : 0;
    if (late !== a.late_minutes) {
      await env.tx.execute(sql`UPDATE planning.scheduled_operation SET late_minutes = ${late}
        WHERE version_id = ${v.id} AND production_order_id = ${a.order_id} AND op_key = ${a.op_key}`);
    }
  }
  return { hard, soft, conflicts, built };
}

// -- publishing ----------------------------------------------------------------------------------
export async function publishVersion(
  env: Env,
  schedule: ScheduleRow,
  v: VersionRow,
  revisionId: string | null,
) {
  if (schedule.is_locked)
    throw conflict('SCHEDULE_LOCKED', `Schedule ${schedule.schedule_number} is locked`);
  if (!['draft', 'published'].includes(schedule.status)) {
    throw conflict('SCHEDULE_CLOSED', `Schedule ${schedule.schedule_number} is ${schedule.status}`);
  }
  if (v.analysis_only) {
    throw conflict(
      'VERSION_ANALYSIS_ONLY',
      'An infinite-capacity version is a load analysis and cannot be published',
    );
  }
  const check = await validateVersion(env, schedule, v);
  if (check.hard > 0) {
    throw conflict(
      'HARD_CONFLICTS',
      `The version has ${check.hard} hard conflicts against the current state; re-run or revise it`,
      {
        conflicts: check.conflicts
          .filter((c) => c.severity === 'hard')
          .slice(0, 20)
          .map((c) => c.message),
      },
    );
  }
  const previous = schedule.published_version_id;
  if (previous) {
    await env.tx.execute(sql`
      UPDATE planning.resource_reservation SET status = 'released', released_at = ${env.now},
        released_reason = ${`Superseded by version ${v.version_no}`}
      WHERE version_id = ${previous} AND status = 'active'`);
    await env.tx.execute(sql`
      UPDATE planning.schedule_version SET status = 'superseded', superseded_at = ${env.now}, version = version + 1,
        updated_at = ${env.now} WHERE id = ${previous}`);
  }
  const ops = (await versionOps(env.tx, v.id)).filter((o) => o.start_at && o.end_at);
  const labor = await rows<{
    scheduled_operation_id: string;
    employee_id: string;
    skill_code: string | null;
    start_at: unknown;
    end_at: unknown;
  }>(
    env.tx,
    sql`SELECT scheduled_operation_id, employee_id, skill_code, start_at, end_at
        FROM planning.scheduled_labor_assignment WHERE version_id = ${v.id}
        ORDER BY start_at, employee_id`,
  );
  await withConflicts(async () => {
    for (const o of ops) {
      if (!o.resource_type || !o.resource_id) continue;
      await env.tx.execute(sql`
        INSERT INTO planning.resource_reservation (id, tenant_id, site_id, resource_type, resource_id, slot_no, schedule_id,
          version_id, scheduled_operation_id, start_at, end_at, status, created_at)
        VALUES (${uuid7()}, ${env.tenantId}, ${schedule.site_id}, ${o.resource_type}, ${o.resource_id}, ${o.slot_no},
          ${schedule.id}, ${v.id}, ${o.id}, ${toDate(o.start_at)}, ${toDate(o.end_at)}, 'active', ${env.now})`);
    }
    for (const l of labor) {
      await env.tx.execute(sql`
        INSERT INTO planning.resource_reservation (id, tenant_id, site_id, resource_type, resource_id, slot_no, schedule_id,
          version_id, scheduled_operation_id, start_at, end_at, status, created_at)
        VALUES (${uuid7()}, ${env.tenantId}, ${schedule.site_id}, 'employee', ${l.employee_id}, 1, ${schedule.id}, ${v.id},
          ${l.scheduled_operation_id}, ${toDate(l.start_at)}, ${toDate(l.end_at)}, 'active', ${env.now})`);
    }
    await env.tx.execute(sql`
      UPDATE planning.schedule_version SET status = 'published', published_by = ${env.userId}, published_at = ${env.now},
        version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
      WHERE id = ${v.id}`);
  });
  await env.tx.execute(sql`
    UPDATE planning.production_schedule SET status = 'published', published_version_id = ${v.id},
      original_version_id = COALESCE(original_version_id, ${v.id}), version = version + 1, updated_at = ${env.now},
      updated_by = ${env.userId}
    WHERE id = ${schedule.id}`);
  const rec = scheduleRecord(schedule).transition(
    'publish',
    v.status,
    'published',
    env.now,
    revisionId ? 'Revision' : null,
  );
  const data = {
    schedule_id: schedule.id,
    schedule_number: schedule.schedule_number,
    version_id: v.id,
    version_no: v.version_no,
    previous_version_id: previous,
    revision_id: revisionId,
    site_id: schedule.site_id,
    plan_id: schedule.plan_id,
    operations: ops.map((o) => ({
      scheduled_operation_id: o.id,
      production_order_id: o.production_order_id,
      order_number: o.order_number,
      operation_code: o.operation_code,
      sequence: o.sequence,
      work_center_id: o.work_center_id,
      resource_type: o.resource_type,
      resource_id: o.resource_id,
      start_at: toDate(o.start_at).toISOString(),
      end_at: toDate(o.end_at).toISOString(),
      quantity: new Decimal(o.quantity).toFixed(),
      crew: labor
        .filter((l) => l.scheduled_operation_id === o.id)
        .map((l) => ({
          employee_id: l.employee_id,
          skill_code: l.skill_code,
          start_at: toDate(l.start_at).toISOString(),
          end_at: toDate(l.end_at).toISOString(),
        })),
    })),
  };
  rec.event('published', env.now, data, schedule.site_id);
  if (previous) {
    const cmp = await compareVersions(env.tx, previous, v.id);
    rec.event(
      revisionId ? 'revised' : 'changed',
      env.now,
      {
        schedule_id: schedule.id,
        schedule_number: schedule.schedule_number,
        site_id: schedule.site_id,
        previous_version_id: previous,
        version_id: v.id,
        revision_id: revisionId,
        summary: cmp.summary,
        orders: cmp.orders.filter((o) => o.delta_minutes !== 0),
      },
      schedule.site_id,
    );
  }
  env.sink(rec);
  return check;
}

// -- commands ------------------------------------------------------------------------------------
export const CreateSchedule = defineCommand({
  type: 'planning.CreateSchedule.v1',
  permission: null,
  schema: CreateProductionScheduleBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.SCHEDULE_CREATE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.horizon_end <= b.horizon_start)
      throw invalid('HORIZON_INVALID', 'The horizon must end after it starts', 'horizon_end');
    if (b.plan_id) {
      const p = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM planning.production_plan WHERE id = ${b.plan_id}`,
      );
      if (!p || p.site_id !== b.site_id)
        throw invalid('PLAN_NOT_FOUND', 'Production plan not found in this plant', 'plan_id');
    }
    const s = await insertSchedule(commandEnv(ctx), {
      site_id: b.site_id,
      name: b.name,
      plan_id: b.plan_id ?? null,
      horizon_start: new Date(b.horizon_start),
      horizon_end: new Date(b.horizon_end),
    });
    ctx.audit({
      resourceType: 'production_schedule',
      resourceId: s.id,
      changes: changed({ name: b.name }),
    });
    return scheduleDetail(ctx.tx, s.id);
  },
});

export async function insertSchedule(
  env: Env,
  b: {
    site_id: string;
    name: string;
    plan_id: string | null;
    horizon_start: Date;
    horizon_end: Date;
  },
) {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'production_schedule', 'SCH-');
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO planning.production_schedule (id, tenant_id, site_id, schedule_number, name, plan_id, horizon_start,
        horizon_end, status, is_locked, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${env.tenantId}, ${b.site_id}, ${number}, ${b.name}, ${b.plan_id}, ${b.horizon_start}, ${b.horizon_end},
        'draft', false, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`),
  );
  const s = await getSchedule(env.tx, id);
  env.sink(scheduleRecord(s, true).transition('create', null, 'draft', env.now));
  return s;
}

export const ScheduleActionCommand = defineCommand({
  type: 'planning.ScheduleAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(SCHEDULE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const s = await getSchedule(ctx.tx, id, true);
    authorize(
      ctx.principal,
      action === 'lock' || action === 'unlock' ? P.SCHEDULE_LOCK : P.SCHEDULE_PUBLISH,
      s.site_id,
    );
    checkVersion(ctx, s.version, `Schedule ${s.schedule_number}`);
    guard('schedule', action, s.status, SCHEDULE_FROM[action]);
    if (action === 'lock' && s.is_locked)
      throw conflict('ALREADY_LOCKED', 'The schedule is already locked');
    if (action === 'unlock' && !s.is_locked)
      throw conflict('NOT_LOCKED', 'The schedule is not locked');
    const why =
      action === 'lock' || action === 'cancel' ? reasonRequired(reason) : reason?.trim() || null;
    let set;
    let to: ProductionScheduleStatus = s.status;
    if (action === 'lock')
      set = sql`is_locked = true, locked_by = ${ctx.principal.id}, locked_at = ${ctx.now}, lock_reason = ${why}`;
    else if (action === 'unlock')
      set = sql`is_locked = false, locked_by = NULL, locked_at = NULL, lock_reason = NULL`;
    else {
      to = action === 'archive' ? 'archived' : 'cancelled';
      set = sql`status = ${to}`;
      // An archived schedule no longer holds resources; its versions stay for history.
      await ctx.tx.execute(sql`
        UPDATE planning.resource_reservation SET status = 'released', released_at = ${ctx.now}, released_reason = ${`Schedule ${to}`}
        WHERE schedule_id = ${id} AND status = 'active'`);
      await ctx.tx.execute(sql`
        UPDATE planning.schedule_version SET status = 'discarded', status_reason = ${`Schedule ${to}`}, version = version + 1, updated_at = ${ctx.now}
        WHERE schedule_id = ${id} AND status IN ('draft', 'pending_approval', 'approved')`);
    }
    await guardedUpdate(ctx.tx, 'production_schedule', id, s.version, sql`${set}, ${touch(ctx)}`);
    const rec = scheduleRecord(s).transition(action, s.status, to, ctx.now, why);
    if (to === 'archived' || to === 'cancelled') {
      // Consumers (production, resources) drop what the schedule published.
      rec.event(
        'released',
        ctx.now,
        {
          schedule_id: s.id,
          schedule_number: s.schedule_number,
          site_id: s.site_id,
          status: to,
          reason: why,
          published_version_id: s.published_version_id,
        },
        s.site_id,
      );
    }
    ctx.track(rec);
    ctx.audit({
      resourceType: 'production_schedule',
      resourceId: id,
      changes: changed({ action, reason: why }),
    });
    return scheduleDetail(ctx.tx, id);
  },
});

const VERSION_PERMISSION: Record<VersionAction, string> = {
  simulate: P.SCHEDULE_CREATE,
  submit: P.SCHEDULE_CREATE,
  return: P.SCHEDULE_APPROVE,
  approve: P.SCHEDULE_APPROVE,
  reject: P.SCHEDULE_APPROVE,
  publish: P.SCHEDULE_PUBLISH,
  discard: P.SCHEDULE_CREATE,
};
const VERSION_TARGET: Record<VersionAction, VersionStatus | null> = {
  simulate: null,
  submit: 'pending_approval',
  return: 'draft',
  approve: 'approved',
  reject: 'rejected',
  publish: 'published',
  discard: 'discarded',
};

export const VersionActionCommand = defineCommand({
  type: 'planning.VersionAction.v1',
  permission: null,
  schema: z
    .object({ id: z.uuid(), action: z.enum(VERSION_ACTIONS) })
    .extend(VersionActionBody.shape),
  async handle({ id, action, reason }, ctx) {
    const v = await getVersion(ctx.tx, id, true);
    const s = await getSchedule(ctx.tx, v.schedule_id, true);
    authorize(ctx.principal, VERSION_PERMISSION[action], s.site_id);
    checkVersion(ctx, v.version, `Version ${v.version_no}`);
    if (v.revision_id && action !== 'simulate') {
      throw conflict(
        'REVISION_VERSION',
        'This version belongs to a revision; use the revision actions',
      );
    }
    guard('schedule_version', action, v.status, VERSION_FROM[action]);
    const env = commandEnv(ctx);
    const policy = await loadPolicy(ctx.tx);
    const why =
      action === 'reject' || action === 'return' ? reasonRequired(reason) : reason?.trim() || null;
    let to = VERSION_TARGET[action];
    if (action === 'simulate') {
      await validateVersion(env, s, v);
    } else if (action === 'publish') {
      await publishVersion(env, s, v, null);
    } else {
      const set = [sql`status_reason = ${why}`];
      if (action === 'submit') {
        if (s.is_locked)
          throw conflict('SCHEDULE_LOCKED', `Schedule ${s.schedule_number} is locked`);
        if (v.analysis_only)
          throw conflict(
            'VERSION_ANALYSIS_ONLY',
            'An infinite-capacity version is a load analysis and cannot be submitted',
          );
        const check = await validateVersion(env, s, v);
        if (check.hard > 0)
          throw conflict('HARD_CONFLICTS', `Resolve the ${check.hard} hard conflicts first`);
        set.push(sql`submitted_by = ${ctx.principal.id}, submitted_at = ${ctx.now}`);
        if (!policy.require_version_approval) {
          to = 'approved';
          set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
        }
      }
      if (action === 'approve') {
        checkSod(policy, v.submitted_by, ctx.principal.id);
        set.push(sql`approved_by = ${ctx.principal.id}, approved_at = ${ctx.now}`);
      }
      if (action === 'return') set.push(sql`approved_by = NULL, approved_at = NULL`);
      await ctx.tx.execute(sql`
        UPDATE planning.schedule_version SET status = ${to}, ${sql.join(set, sql`, `)}, version = version + 1,
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
        WHERE id = ${id}`);
    }
    if (to)
      ctx.track(
        PlanningRecord.of('ScheduleVersion', 'schedule', v).transition(
          action,
          v.status,
          to,
          ctx.now,
          why,
        ),
      );
    ctx.audit({
      resourceType: 'schedule_version',
      resourceId: id,
      changes: changed({ action, status: to ?? v.status }),
    });
    return versionDetail(ctx.tx, id);
  },
});

/** Draft versions only: published history is never edited. */
async function editableVersion(ctx: CommandContext, versionId: string) {
  const v = await getVersion(ctx.tx, versionId, true);
  const s = await getSchedule(ctx.tx, v.schedule_id, true);
  authorize(ctx.principal, v.revision_id ? P.REVISION_CREATE : P.SCHEDULE_CREATE, s.site_id);
  checkVersion(ctx, v.version, `Version ${v.version_no}`);
  guard('schedule_version', 'edit', v.status, VERSION_FROM.edit);
  if (s.is_locked) throw conflict('SCHEDULE_LOCKED', `Schedule ${s.schedule_number} is locked`);
  return { v, s };
}

export const MoveOperation = defineCommand({
  type: 'planning.MoveOperation.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), operation_id: z.uuid() }).extend(MoveOperationBody.shape),
  async handle({ id, operation_id, ...b }, ctx) {
    const { s } = await editableVersion(ctx, id);
    const ops = await versionOps(ctx.tx, id);
    const op = ops.find((o) => o.id === operation_id);
    if (!op) throw notFound('OPERATION_NOT_FOUND', 'Operation not found in this version');
    if (op.status === 'in_progress' || op.status === 'completed') {
      throw conflict(
        'OPERATION_STARTED',
        'An operation already started in production cannot be moved',
      );
    }
    const env = commandEnv(ctx);
    const policy = await loadPolicy(ctx.tx);
    const type = b.resource_type ?? op.resource_type;
    const resourceId = b.resource_id ?? op.resource_id;
    if (b.resource_id && !b.resource_type)
      throw invalid(
        'RESOURCE_TYPE_REQUIRED',
        'Give the resource type with the resource',
        'resource_type',
      );
    const resources = await loadResources(ctx.tx, s.site_id);
    const target = resources.find((r) => r.id === resourceId && r.resource_type === type);
    if (resourceId && !target)
      throw invalid('RESOURCE_NOT_FOUND', 'Resource not found in this plant', 'resource_id');
    const slot = Math.min(
      b.slot_no ?? (b.resource_id ? 1 : op.slot_no),
      Math.max(1, target?.capacity_units ?? 1),
    );
    const startAt = b.start_at
      ? Date.parse(b.start_at)
      : op.start_at
        ? toDate(op.start_at).getTime()
        : null;
    if (startAt === null)
      throw invalid(
        'START_REQUIRED',
        'Give the start time of an unscheduled operation',
        'start_at',
      );
    const hStart = toDate(s.horizon_start).getTime();
    const hEnd = toDate(s.horizon_end).getTime();
    const times = await resourceTimes(
      ctx.tx,
      s.site_id,
      resources,
      hStart - 7 * 86_400_000,
      hEnd + 30 * 86_400_000,
      policy,
      ctx.now.getTime(),
    );
    const netOf = (rid: string | null) => {
      const r = resources.find((x) => x.id === rid);
      if (!r) return null;
      return netWorking({
        key: '',
        resource_type: r.resource_type,
        resource_id: r.id,
        slot_no: 1,
        code: r.code,
        name: r.name,
        work_center_id: r.work_center_id,
        efficiency: r.efficiency,
        schedulable: r.schedulable,
        working: times.working.get(r.id) ?? [],
        blocks: (times.blocks.get(r.id) ?? []).map((x) => ({
          start: x.start,
          end: x.end,
          label: x.label,
        })),
        busy: [],
      });
    };
    const workOf = (o: OpRow) =>
      Math.max(1, Number(o.setup_minutes) + Number(o.run_minutes) + Number(o.changeover_minutes)) *
      MINUTE;
    const place = (o: OpRow, start: number, rid: string | null) => {
      const net = netOf(rid);
      const span = net ? fitForward(net, [], start, workOf(o), Number.MAX_SAFE_INTEGER) : null;
      if (span) return span;
      const dur =
        o.start_at && o.end_at
          ? toDate(o.end_at).getTime() - toDate(o.start_at).getTime()
          : workOf(o);
      return [start, start + dur] as const;
    };
    const updates = new Map<string, { start: number; end: number }>();
    const [ns, ne] = place(op, startAt, resourceId);
    updates.set(op.id, { start: ns, end: ne });
    if (b.cascade) {
      const queue = [op];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const curEnd = updates.get(cur.id)!.end;
        for (const succ of ops.filter(
          (x) =>
            x.production_order_id === cur.production_order_id &&
            x.predecessor_keys.includes(cur.op_key),
        )) {
          const sStart =
            updates.get(succ.id)?.start ?? (succ.start_at ? toDate(succ.start_at).getTime() : null);
          if (sStart === null || sStart >= curEnd || succ.status === 'in_progress') continue;
          const [a, z2] = place(succ, curEnd, succ.resource_id);
          updates.set(succ.id, { start: a, end: z2 });
          queue.push(succ);
        }
      }
    }
    for (const [opId, t] of updates) {
      const self = opId === op.id;
      await ctx.tx.execute(sql`
        UPDATE planning.scheduled_operation SET start_at = ${new Date(t.start)}, end_at = ${new Date(t.end)},
          status = CASE WHEN status = 'unscheduled' THEN 'scheduled' ELSE status END,
          ${self ? sql`resource_type = ${type}, resource_id = ${resourceId}, slot_no = ${slot}, is_pinned = ${b.is_pinned ?? true},` : sql``}
          constraint_flags = array_append(array_remove(constraint_flags, 'MANUAL'), 'MANUAL'),
          version = version + 1, updated_at = ${ctx.now}
        WHERE id = ${opId}`);
    }
    await ctx.tx
      .execute(sql`UPDATE planning.scheduled_labor_assignment a SET start_at = o.start_at, end_at = o.end_at
      FROM planning.scheduled_operation o WHERE o.id = a.scheduled_operation_id AND o.version_id = ${id}`);
    await validateVersion(env, s, await getVersion(ctx.tx, id));
    ctx.audit({
      resourceType: 'scheduled_operation',
      resourceId: operation_id,
      changes: {
        start_at: { from: isoOrNull(op.start_at), to: new Date(ns).toISOString() },
        resource_id: { from: op.resource_id, to: resourceId },
        moved_successors: { from: null, to: updates.size - 1 },
      },
    });
    return versionDetail(ctx.tx, id);
  },
});

// -- gantt, comparison, actuals ------------------------------------------------------------------
async function versionFor(db: Queryable, s: ScheduleRow, versionId?: string) {
  const id = versionId ?? s.published_version_id ?? s.latest_version_id;
  if (!id) throw notFound('VERSION_NOT_FOUND', 'The schedule has no version yet');
  const v = await getVersion(db, id);
  if (v.schedule_id !== s.id)
    throw notFound('VERSION_NOT_FOUND', 'Version not found in this schedule');
  return v;
}

export async function gantt(
  db: Queryable,
  scheduleId: string,
  q: { version_id?: string; view: Gantt['view'] },
  now: Date,
): Promise<Gantt> {
  const s = await getSchedule(db, scheduleId);
  const v = await versionFor(db, s, q.version_id);
  const ops = await versionOps(db, v.id);
  const placed = ops.filter((o) => o.start_at && o.end_at);
  const conflicts = await versionConflicts(db, v.id);
  const sev = new Map<string, 'hard' | 'soft'>();
  for (const c of conflicts) {
    if (!c.scheduled_operation_id) continue;
    if (c.severity === 'hard' || !sev.has(c.scheduled_operation_id))
      sev.set(c.scheduled_operation_id, c.severity);
  }
  const from = toDate(s.horizon_start).getTime();
  const to = toDate(s.horizon_end).getTime();
  const idOf = new Map(ops.map((o) => [`${o.production_order_id}|${o.op_key}`, o.id]));
  const rowsOut: GanttRow[] = [];
  const bars: GanttBar[] = [];
  const working: Record<string, Interval[]> = {};
  const iv = (a: number, b: number): Interval => ({
    start: new Date(a).toISOString(),
    end: new Date(b).toISOString(),
  });
  const bar = (o: OpRow, rowKey: string, start = o.start_at, end = o.end_at): GanttBar => ({
    id: o.id,
    row_key: rowKey,
    start: toDate(start).toISOString(),
    end: toDate(end).toISOString(),
    label: `${o.order_number} · ${o.operation_code ?? o.name}`,
    order_number: o.order_number,
    operation_code: o.operation_code,
    status: o.status,
    is_pinned: o.is_pinned,
    late_minutes: o.late_minutes,
    conflict: sev.get(o.id) ?? null,
    predecessor_ids: o.predecessor_keys
      .map((k) => idOf.get(`${o.production_order_id}|${k}`))
      .filter((x): x is string => Boolean(x)),
  });
  if (q.view === 'machine' || q.view === 'work_center') {
    const policy = await loadPolicy(db);
    const resources = await loadResources(db, s.site_id);
    const wcs = new Set(ops.map((o) => o.work_center_id).filter((x): x is string => Boolean(x)));
    const times = await resourceTimes(db, s.site_id, resources, from, to, policy, now.getTime());
    const others = await activeReservations(db, s.site_id, from, to, s.id);
    if (q.view === 'machine') {
      const used = new Set(placed.map((o) => `${o.resource_type}:${o.resource_id}:${o.slot_no}`));
      const relevant = resources.filter((r) =>
        r.resource_type !== 'work_center'
          ? r.work_center_id && wcs.has(r.work_center_id)
          : used.has(`${r.resource_type}:${r.id}:1`),
      );
      for (const r of relevant) {
        for (let slot = 1; slot <= Math.max(1, r.capacity_units); slot += 1) {
          const key = resourceKey(r.resource_type, r.id, slot);
          if (r.resource_type !== 'work_center' && !used.has(key) && slot > 1) continue;
          rowsOut.push({
            key,
            label: r.capacity_units > 1 ? `${r.code} #${slot}` : r.code,
            sublabel: r.name,
            kind: r.resource_type,
            blocks: [
              ...(times.blocks.get(r.id) ?? []).map((b) => ({
                ...iv(b.start, b.end),
                kind: b.kind,
                label: b.label,
              })),
              ...others
                .filter((x) => x.resource_id === r.id && x.slot_no === slot)
                .map((x) => ({
                  ...iv(toDate(x.start_at).getTime(), toDate(x.end_at).getTime()),
                  kind: 'reserved_elsewhere' as const,
                  label: `${x.order_number ?? ''} ${x.operation_code ?? ''}`.trim(),
                })),
            ],
          });
          working[key] = (times.working.get(r.id) ?? []).map(([a, b]) => iv(a, b));
        }
      }
      for (const o of placed)
        bars.push(
          bar(
            o,
            resourceKey(
              o.resource_type ?? 'work_center',
              o.resource_id ?? o.work_center_id ?? '?',
              o.slot_no,
            ),
          ),
        );
      for (const o of placed.filter(
        (x) =>
          !rowsOut.some(
            (r) =>
              r.key ===
              resourceKey(
                x.resource_type ?? 'work_center',
                x.resource_id ?? x.work_center_id ?? '?',
                x.slot_no,
              ),
          ),
      )) {
        const key = resourceKey(
          o.resource_type ?? 'work_center',
          o.resource_id ?? o.work_center_id ?? '?',
          o.slot_no,
        );
        if (!rowsOut.some((r) => r.key === key))
          rowsOut.push({
            key,
            label: '(unknown resource)',
            sublabel: null,
            kind: 'machine',
            blocks: [],
          });
      }
    } else {
      const wc = await refs(db, 'work_center_ref', [...wcs]);
      for (const id of wcs) {
        const r = wc(id)!;
        rowsOut.push({ key: id, label: r.code, sublabel: r.name, kind: 'work_center', blocks: [] });
      }
      for (const o of placed) if (o.work_center_id) bars.push(bar(o, o.work_center_id));
    }
  } else if (q.view === 'order') {
    const orders = [...new Map(ops.map((o) => [o.production_order_id, o])).values()].sort((a, b) =>
      a.order_number.localeCompare(b.order_number),
    );
    for (const o of orders) {
      rowsOut.push({
        key: o.production_order_id,
        label: o.order_number,
        sublabel: o.priority_level,
        kind: 'order',
        blocks: [],
      });
    }
    for (const o of placed) bars.push(bar(o, o.production_order_id));
  } else {
    const labor = await rows<{
      scheduled_operation_id: string;
      employee_id: string;
      start_at: unknown;
      end_at: unknown;
      display_name: string | null;
      employee_number: string | null;
    }>(
      db,
      sql`SELECT a.scheduled_operation_id, a.employee_id, a.start_at, a.end_at, e.display_name, e.employee_number
          FROM planning.scheduled_labor_assignment a LEFT JOIN planning.employee_ref e ON e.id = a.employee_id
          WHERE a.version_id = ${v.id}`,
    );
    const seen = new Set<string>();
    for (const l of labor) {
      if (!seen.has(l.employee_id)) {
        seen.add(l.employee_id);
        rowsOut.push({
          key: l.employee_id,
          label: l.employee_number ?? '?',
          sublabel: l.display_name,
          kind: 'employee',
          blocks: [],
        });
      }
      const o = ops.find((x) => x.id === l.scheduled_operation_id);
      if (o)
        bars.push({
          ...bar(o, l.employee_id, l.start_at, l.end_at),
          id: `${o.id}:${l.employee_id}`,
        });
    }
  }
  return {
    schedule_id: s.id,
    version_id: v.id,
    version_no: v.version_no,
    version_status: v.status,
    view: q.view,
    window: iv(from, to),
    rows: rowsOut,
    bars,
    working,
  };
}

export async function compareVersions(
  db: Queryable,
  baseId: string,
  targetId: string,
): Promise<VersionComparison> {
  const [base, target] = await inSequence([
    () => versionView(db, baseId),
    () => versionView(db, targetId),
  ]);
  if (base.schedule_id !== target.schedule_id) {
    const [a, b] = await inSequence([
      () => getSchedule(db, base.schedule_id),
      () => getSchedule(db, target.schedule_id),
    ]);
    if (a.site_id !== b.site_id)
      throw invalid('WRONG_PLANT', 'Versions of different plants cannot be compared', 'target');
  }
  const [bo, to] = await inSequence([() => versionOps(db, baseId), () => versionOps(db, targetId)]);
  const { changes, orders } = diffOps(bo, to);
  const summary = { added: 0, removed: 0, retimed: 0, reassigned: 0, requantified: 0 };
  for (const c of changes) summary[c.change_type] += 1;
  return { base, target, changes, orders, summary };
}

export function diffOps(bo: readonly OpRow[], to: readonly OpRow[]) {
  const key = (o: OpRow) => `${o.production_order_id}|${o.op_key}`;
  const bm = new Map(bo.map((o) => [key(o), o]));
  const tm = new Map(to.map((o) => [key(o), o]));
  const t = (x: unknown) => (x ? toDate(x).getTime() : null);
  const vals = (o: OpRow) => ({
    start_at: isoOrNull(o.start_at),
    end_at: isoOrNull(o.end_at),
    resource_id: o.resource_id,
    slot_no: o.slot_no,
    quantity: new Decimal(o.quantity).toFixed(),
    status: o.status,
  });
  const changes: OperationChange[] = [];
  for (const [k, n] of tm) {
    const o = bm.get(k);
    const base = {
      production_order_id: n.production_order_id,
      order_number: n.order_number,
      op_key: n.op_key,
      operation_code: n.operation_code,
    };
    if (!o || (!o.start_at && n.start_at)) {
      changes.push({
        ...base,
        change_type: 'added',
        old_values: o ? vals(o) : null,
        new_values: vals(n),
        start_shift_minutes: null,
        end_shift_minutes: null,
      });
      continue;
    }
    if (o.start_at && !n.start_at) {
      changes.push({
        ...base,
        change_type: 'removed',
        old_values: vals(o),
        new_values: vals(n),
        start_shift_minutes: null,
        end_shift_minutes: null,
      });
      continue;
    }
    const ds =
      t(n.start_at) !== null && t(o.start_at) !== null
        ? Math.round((t(n.start_at)! - t(o.start_at)!) / MINUTE)
        : null;
    const de =
      t(n.end_at) !== null && t(o.end_at) !== null
        ? Math.round((t(n.end_at)! - t(o.end_at)!) / MINUTE)
        : null;
    const type: OperationChange['change_type'] | null =
      o.resource_id !== n.resource_id || o.slot_no !== n.slot_no
        ? 'reassigned'
        : (ds ?? 0) !== 0 || (de ?? 0) !== 0
          ? 'retimed'
          : !new Decimal(o.quantity).eq(new Decimal(n.quantity))
            ? 'requantified'
            : null;
    if (type)
      changes.push({
        ...base,
        change_type: type,
        old_values: vals(o),
        new_values: vals(n),
        start_shift_minutes: ds,
        end_shift_minutes: de,
      });
  }
  for (const [k, o] of bm) {
    if (tm.has(k) || !o.start_at) continue;
    changes.push({
      production_order_id: o.production_order_id,
      order_number: o.order_number,
      op_key: o.op_key,
      operation_code: o.operation_code,
      change_type: 'removed',
      old_values: vals(o),
      new_values: null,
      start_shift_minutes: null,
      end_shift_minutes: null,
    });
  }
  const endOf = (list: readonly OpRow[]) => {
    const m = new Map<string, { end: number | null; due: number | null; number: string }>();
    for (const o of list) {
      const cur = m.get(o.production_order_id) ?? {
        end: null,
        due: t(o.due_at),
        number: o.order_number,
      };
      const e = t(o.end_at);
      if (e !== null && (cur.end === null || e > cur.end)) cur.end = e;
      m.set(o.production_order_id, cur);
    }
    return m;
  };
  const be = endOf(bo);
  const te = endOf(to);
  const orders = [...new Set([...be.keys(), ...te.keys()])].map((id) => {
    const b = be.get(id);
    const n = te.get(id);
    const due = n?.due ?? b?.due ?? null;
    return {
      production_order_id: id,
      order_number: n?.number ?? b?.number ?? '?',
      base_end_at: b?.end ? new Date(b.end).toISOString() : null,
      target_end_at: n?.end ? new Date(n.end).toISOString() : null,
      delta_minutes: b?.end && n?.end ? Math.round((n.end - b.end) / MINUTE) : null,
      due_at: due ? new Date(due).toISOString() : null,
      late_in_base: Boolean(due && b?.end && b.end > due),
      late_in_target: Boolean(due && n?.end && n.end > due),
    };
  });
  orders.sort((a, b) => a.order_number.localeCompare(b.order_number));
  return { changes, orders };
}

export async function scheduleActuals(db: Queryable, scheduleId: string): Promise<ScheduleActuals> {
  const s = await getSchedule(db, scheduleId);
  const policy = await loadPolicy(db);
  if (!s.published_version_id)
    return { schedule_id: s.id, version_id: null, operations: [], adherence_pct: null };
  const ops = (await versionOps(db, s.published_version_id)).filter((o) => o.start_at);
  const progress = ops.length
    ? await rows<{
        order_id: string;
        operation_code: string;
        status: string;
        actual_start_at: unknown;
        actual_end_at: unknown;
      }>(
        db,
        sql`SELECT order_id, operation_code, status, actual_start_at, actual_end_at FROM planning.operation_progress
            WHERE order_id = ANY(${uuidArray([...new Set(ops.map((o) => o.production_order_id))])})`,
      )
    : [];
  const pg = new Map(progress.map((p) => [`${p.order_id}|${p.operation_code}`, p]));
  let counted = 0;
  let adherent = 0;
  const operations = ops.map((o) => {
    const p = o.operation_code ? pg.get(`${o.production_order_id}|${o.operation_code}`) : undefined;
    const as = toDateOrNull(p?.actual_start_at);
    const dev = as ? Math.round((as.getTime() - toDate(o.start_at).getTime()) / MINUTE) : null;
    const ok = dev === null ? null : Math.abs(dev) <= policy.adherence_tolerance_minutes;
    if (ok !== null) {
      counted += 1;
      if (ok) adherent += 1;
    }
    return {
      scheduled_operation_id: o.id,
      order_number: o.order_number,
      operation_code: o.operation_code,
      planned_start_at: isoOrNull(o.start_at),
      planned_end_at: isoOrNull(o.end_at),
      actual_start_at: as?.toISOString() ?? null,
      actual_end_at: isoOrNull(p?.actual_end_at),
      start_deviation_minutes: dev,
      status: p?.status ?? 'not_started',
      adherent: ok,
    };
  });
  return {
    schedule_id: s.id,
    version_id: s.published_version_id,
    operations,
    adherence_pct: counted > 0 ? ((adherent * 100) / counted).toFixed(1) : null,
  };
}
