/**
 * Scheduling runs (plan §6.1, §6.3): a run snapshots its inputs (the serialised problem and its
 * digest), calls the registered scheduler, validates the proposal independently and stores the
 * result as a draft schedule version with explanations and diagnostics. Runs execute in the
 * request (small problems) or are queued for the maintenance worker (`async`). A failing engine
 * marks the run failed; it never leaves a half-written version.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateRunBody,
  type SchedulingRun,
  type SchedulingRunDetail,
  type SchedulingStrategy,
  type SchedulingSummary,
  type UnscheduledOperation,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { PlanningRecord, SCHEDULABLE_PLAN } from '../domain/rules';
import { MAX_HORIZON, schedulerFor } from '../domain/scheduler/list';
import { summarize, validate } from '../domain/scheduler/validate';
import { DAY, HOUR, addDays, zoned } from '../domain/time';
import { csv, day, iso, isoOrNull, one, rows, toDate, where } from '../infrastructure/sql';
import {
  authorize,
  conflict,
  cursorWhere,
  findOrders,
  inList,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  requireActiveSite,
  siteZone,
} from './common';
import { buildProblem, pinKey, staleWarnings, type Pin } from './context';
import { commandEnv, type Env } from './events';
import {
  getSchedule,
  insertSchedule,
  jobInputs,
  persistVersion,
  strategyOf,
  versionOps,
  type ScheduleRow,
} from './schedules';

interface RunRow {
  id: string;
  tenant_id: string;
  site_id: string;
  run_number: string;
  schedule_id: string | null;
  base_version_id: string | null;
  result_version_id: string | null;
  plan_id: string | null;
  revision_id: string | null;
  strategy: SchedulingStrategy;
  horizon_start: unknown;
  horizon_end: unknown;
  scope: RunScope;
  status: SchedulingRun['status'];
  input_digest: string | null;
  summary: SchedulingSummary | null;
  diagnostics: SchedulingRunDetail['diagnostics'];
  is_feasible: boolean | null;
  scheduled_count: number;
  unscheduled_count: number;
  error_code: string | null;
  error_message: string | null;
  requested_by: string;
  requested_at: unknown;
  started_at: unknown;
  finished_at: unknown;
  duration_ms: number | null;
  attempts: number;
  version: number;
}

/** What a run schedules (stored with the run so a queued run can execute later). */
export interface RunScope {
  order_ids: string[];
  /** Revision runs: operations kept at their base placement (`order|op_key` → placement). */
  pins?: Record<string, Pin>;
  blocked?: { resource_id: string; start: number; end: number; label: string }[];
}

const RUN_COLUMNS =
  sql.raw(`id, tenant_id, site_id, run_number, schedule_id, base_version_id, result_version_id, plan_id,
  revision_id, strategy, horizon_start, horizon_end, scope, status, input_digest, summary, diagnostics, is_feasible,
  scheduled_count, unscheduled_count, error_code, error_message, requested_by, requested_at, started_at, finished_at,
  duration_ms, attempts, version`);

const runView = (r: RunRow): SchedulingRun => ({
  id: r.id,
  site_id: r.site_id,
  run_number: r.run_number,
  schedule_id: r.schedule_id,
  base_version_id: r.base_version_id,
  result_version_id: r.result_version_id,
  plan_id: r.plan_id,
  revision_id: r.revision_id,
  strategy: r.strategy,
  horizon_start: iso(r.horizon_start),
  horizon_end: iso(r.horizon_end),
  status: r.status,
  is_feasible: r.is_feasible,
  scheduled_count: r.scheduled_count,
  unscheduled_count: r.unscheduled_count,
  summary: r.summary,
  error_code: r.error_code,
  error_message: r.error_message,
  input_digest: r.input_digest,
  requested_by: r.requested_by,
  requested_at: iso(r.requested_at),
  started_at: isoOrNull(r.started_at),
  finished_at: isoOrNull(r.finished_at),
  duration_ms: r.duration_ms,
  version: r.version,
});

async function getRun(db: Queryable, id: string): Promise<RunRow> {
  const r = await one<RunRow>(
    db,
    sql`SELECT ${RUN_COLUMNS} FROM planning.scheduling_run WHERE id = ${id}`,
  );
  if (!r) throw notFound('RUN_NOT_FOUND', 'Scheduling run not found');
  return r;
}

export async function runDetail(db: Queryable, id: string): Promise<SchedulingRunDetail> {
  const r = await getRun(db, id);
  return { ...runView(r), diagnostics: r.diagnostics };
}

export async function listRuns(
  db: Queryable,
  q: {
    site_id?: string;
    schedule_id?: string;
    plan_id?: string;
    status?: string;
    cursor?: string;
    limit: number;
  },
) {
  const statuses = csv(q.status);
  const list = await rows<RunRow & { created_at: unknown }>(
    db,
    sql`SELECT ${RUN_COLUMNS}, requested_at AS created_at FROM planning.scheduling_run
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.schedule_id ? sql`schedule_id = ${q.schedule_id}` : null,
          q.plan_id ? sql`plan_id = ${q.plan_id}` : null,
          statuses.length ? inList(sql`status`, statuses) : null,
          cursorWhere(q.cursor, 'requested_at'),
        ])}
        ORDER BY requested_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(list.map(runView), q.limit, (r) => r.requested_at);
}

const runRecord = (r: { id: string; tenant_id: string; version?: number }, created = false) =>
  PlanningRecord.of('SchedulingRun', 'scheduling_run', r, { created });

/** Inserts a queued run. */
export async function queueRun(
  env: Env,
  args: {
    site_id: string;
    schedule_id: string;
    base_version_id: string | null;
    plan_id: string | null;
    revision_id: string | null;
    strategy: SchedulingStrategy;
    horizon_start: Date;
    horizon_end: Date;
    scope: RunScope;
  },
): Promise<string> {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'scheduling_run', 'SR-');
  await env.tx.execute(sql`
    INSERT INTO planning.scheduling_run (id, tenant_id, site_id, run_number, schedule_id, base_version_id, plan_id,
      revision_id, strategy, horizon_start, horizon_end, scope, status, scheduled_count, unscheduled_count,
      requested_by, requested_at, attempts, version)
    VALUES (${id}, ${env.tenantId}, ${args.site_id}, ${number}, ${args.schedule_id}, ${args.base_version_id}, ${args.plan_id},
      ${args.revision_id}, ${JSON.stringify(args.strategy)}::jsonb, ${args.horizon_start}, ${args.horizon_end},
      ${JSON.stringify(args.scope)}::jsonb, 'queued', 0, 0, ${env.userId}, ${env.now}, 0, 1)`);
  env.sink(
    runRecord({ id, tenant_id: env.tenantId }, true).transition('queue', null, 'queued', env.now),
  );
  return id;
}

/** Pins that keep the published plan stable: operations started or inside the frozen window. */
export async function frozenPins(
  env: Env,
  schedule: ScheduleRow,
  frozenHours: number,
): Promise<Map<string, Pin>> {
  const pins = new Map<string, Pin>();
  if (!schedule.published_version_id) return pins;
  const limit = env.now.getTime() + frozenHours * HOUR;
  for (const o of await versionOps(env.tx, schedule.published_version_id)) {
    if (!o.start_at || !o.end_at) continue;
    const start = toDate(o.start_at).getTime();
    const inProgress = o.status === 'in_progress';
    const frozen = frozenHours > 0 && start < limit;
    if (!inProgress && !frozen) continue;
    pins.set(pinKey(o.production_order_id, o.op_key), {
      resource:
        o.resource_type && o.resource_id
          ? `${o.resource_type}:${o.resource_id}:${o.slot_no}`
          : null,
      start,
      end: toDate(o.end_at).getTime(),
      reason: inProgress ? 'Started in production' : `Inside the frozen window (${frozenHours} h)`,
    });
  }
  return pins;
}

/**
 * Executes a queued run: builds the problem, solves, validates and writes the version. Engine or
 * data errors mark the run failed (the caller's transaction still commits the failure).
 */
export async function executeRun(env: Env, runId: string): Promise<SchedulingRunDetail> {
  const run = await getRun(env.tx, runId);
  if (run.status !== 'queued') return runDetail(env.tx, runId);
  const started = Date.now();
  await env.tx.execute(sql`
    UPDATE planning.scheduling_run SET status = 'running', started_at = ${env.now}, attempts = attempts + 1,
      version = version + 1 WHERE id = ${runId}`);
  const rec = runRecord(run).transition('start', 'queued', 'running', env.now);
  rec.event(
    'started',
    env.now,
    {
      run_id: run.id,
      run_number: run.run_number,
      site_id: run.site_id,
      schedule_id: run.schedule_id,
    },
    run.site_id,
  );
  try {
    const policy = await loadPolicy(env.tx);
    const schedule = await getSchedule(env.tx, run.schedule_id!);
    const tz = await siteZone(env.tx, run.site_id);
    const pins = new Map<string, Pin>(Object.entries(run.scope.pins ?? {}));
    for (const [k, p] of await frozenPins(env, schedule, policy.frozen_window_hours))
      if (!pins.has(k)) pins.set(k, p);
    const built = await buildProblem(env.tx, {
      siteId: run.site_id,
      timeZone: tz,
      horizonStart: toDate(run.horizon_start).getTime(),
      horizonEnd: toDate(run.horizon_end).getTime(),
      now: env.now.getTime(),
      strategy: run.strategy,
      policy,
      jobs: await jobInputs(env.tx, run.plan_id, run.scope.order_ids),
      excludeScheduleId: schedule.id,
      pins,
      blocked: run.scope.blocked ?? [],
    });
    built.problem.warnings.push(...staleWarnings(built.sources, policy, env.now.getTime()));
    const proposal = schedulerFor(run.strategy.algorithm).solve(built.problem);
    const conflicts = validate(built.problem, proposal.assignments, proposal.unscheduled);
    const summary = summarize(built.problem, proposal.assignments, proposal.unscheduled, conflicts);
    const versionId = await persistVersion(env, {
      schedule,
      kind: run.revision_id ? 'revision' : schedule.latest_version_id ? 'manual' : 'initial',
      parent_version_id: run.base_version_id,
      run_id: run.id,
      revision_id: run.revision_id,
      built,
      proposal,
      conflicts,
      summary,
    });
    const jobs = new Map(built.problem.jobs.map((j) => [j.order_id, j]));
    const unscheduled: UnscheduledOperation[] = proposal.unscheduled.map((u) => ({
      production_order_id: u.order_id,
      order_number: jobs.get(u.order_id)?.order_number ?? '?',
      op_key: u.op_key,
      operation_code:
        jobs.get(u.order_id)?.operations.find((o) => o.key === u.op_key)?.code ?? null,
      reason_code: u.reason_code,
      reason: u.reason,
    }));
    const resources = new Map(
      built.problem.resources.map((r) => [r.resource_id, r.code.replace(/#\d+$/, '')]),
    );
    const bottlenecks = Object.entries(summary.utilization_pct)
      .map(([k, v]) => ({
        resource_id: k.split('#')[0]!,
        resource_code: resources.get(k.split('#')[0]!) ?? k,
        utilization_pct: v,
      }))
      .filter((b) => Number(b.utilization_pct) >= policy.bottleneck_threshold_pct)
      .sort((a, b) => Number(b.utilization_pct) - Number(a.utilization_pct));
    const hard = summary.hard_conflicts;
    await env.tx.execute(sql`
      UPDATE planning.scheduling_run SET status = 'completed', result_version_id = ${versionId},
        input_snapshot = ${JSON.stringify(built.problem)}::jsonb, input_digest = ${built.digest},
        summary = ${JSON.stringify(summary)}::jsonb,
        diagnostics = ${JSON.stringify({ unscheduled, bottlenecks, warnings: [...built.problem.warnings, ...proposal.decisions], sources: built.sources })}::jsonb,
        is_feasible = ${hard === 0}, scheduled_count = ${summary.scheduled}, unscheduled_count = ${summary.unscheduled},
        finished_at = ${env.now}, duration_ms = ${Date.now() - started}, version = version + 1
      WHERE id = ${runId}`);
    rec.transition('complete', 'running', 'completed', env.now);
    rec.event(
      'completed',
      env.now,
      {
        run_id: run.id,
        run_number: run.run_number,
        site_id: run.site_id,
        schedule_id: schedule.id,
        version_id: versionId,
        summary,
      },
      run.site_id,
    );
    const v = await one<{ version_no: number }>(
      env.tx,
      sql`SELECT version_no FROM planning.schedule_version WHERE id = ${versionId}`,
    );
    const srec = PlanningRecord.of('ProductionSchedule', 'schedule', schedule).event(
      'generated',
      env.now,
      {
        schedule_id: schedule.id,
        schedule_number: schedule.schedule_number,
        site_id: schedule.site_id,
        version_id: versionId,
        version_no: v?.version_no ?? null,
        run_id: run.id,
        revision_id: run.revision_id,
        feasible: hard === 0,
        summary,
      },
      schedule.site_id,
    );
    if (hard > 0) {
      srec.event(
        'conflict_detected',
        env.now,
        {
          schedule_id: schedule.id,
          schedule_number: schedule.schedule_number,
          site_id: schedule.site_id,
          version_id: versionId,
          hard_conflicts: hard,
          conflicts: conflicts
            .filter((c) => c.severity === 'hard')
            .slice(0, 50)
            .map((c) => ({ type: c.conflict_type, message: c.message })),
        },
        schedule.site_id,
      );
    }
    env.sink(srec);
  } catch (error) {
    const code =
      error instanceof Error &&
      'code' in error &&
      typeof (error as { code: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'ENGINE_ERROR';
    const message = error instanceof Error ? error.message : String(error);
    await env.tx.execute(sql`
      UPDATE planning.scheduling_run SET status = 'failed', error_code = ${code.slice(0, 60)}, error_message = ${message.slice(0, 2000)},
        finished_at = ${env.now}, duration_ms = ${Date.now() - started}, version = version + 1
      WHERE id = ${runId}`);
    rec.transition('fail', 'running', 'failed', env.now, message.slice(0, 500));
    rec.event(
      'failed',
      env.now,
      {
        run_id: run.id,
        run_number: run.run_number,
        site_id: run.site_id,
        error_code: code,
        error_message: message.slice(0, 500),
      },
      run.site_id,
    );
  }
  env.sink(rec);
  return runDetail(env.tx, runId);
}

/** Validates the request and resolves site, plan, orders, schedule, horizon and strategy. */
export const CreateRun = defineCommand({
  type: 'planning.CreateRun.v1',
  permission: null,
  schema: CreateRunBody,
  successStatus: 201,
  async handle(b, ctx) {
    const env = commandEnv(ctx);
    const policy = await loadPolicy(ctx.tx);
    let siteId = b.site_id ?? null;
    let plan: {
      id: string;
      site_id: string;
      plan_number: string;
      name: string;
      status: string;
      period_start: unknown;
      period_end: unknown;
      is_scenario: boolean;
    } | null = null;
    if (b.plan_id) {
      plan = await one(
        ctx.tx,
        sql`SELECT id, site_id, plan_number, name, status, period_start, period_end, is_scenario FROM planning.production_plan WHERE id = ${b.plan_id}`,
      );
      if (!plan) throw invalid('PLAN_NOT_FOUND', 'Production plan not found', 'plan_id');
      if (siteId && siteId !== plan.site_id)
        throw invalid('WRONG_PLANT', 'The plan belongs to another plant', 'plan_id');
      siteId = plan.site_id;
    }
    let schedule: ScheduleRow | null = null;
    if (b.schedule_id) {
      schedule = await getSchedule(ctx.tx, b.schedule_id, true);
      if (siteId && siteId !== schedule.site_id)
        throw invalid('WRONG_PLANT', 'The schedule belongs to another plant', 'schedule_id');
      siteId = schedule.site_id;
      if (!plan && schedule.plan_id) {
        plan = await one(
          ctx.tx,
          sql`SELECT id, site_id, plan_number, name, status, period_start, period_end, is_scenario FROM planning.production_plan WHERE id = ${schedule.plan_id}`,
        );
      }
    }
    if (!siteId) throw invalid('SITE_REQUIRED', 'Give the plant, a plan or a schedule', 'site_id');
    authorize(ctx.principal, P.SCHEDULE_CREATE, siteId);
    await requireActiveSite(ctx.tx, siteId);
    if (plan && !plan.is_scenario && !SCHEDULABLE_PLAN.includes(plan.status as never)) {
      throw conflict(
        'PLAN_NOT_APPROVED',
        `Plan ${plan.plan_number} is ${plan.status}; only approved or released plans are scheduled`,
      );
    }
    if (schedule) {
      if (schedule.is_locked)
        throw conflict('SCHEDULE_LOCKED', `Schedule ${schedule.schedule_number} is locked`);
      if (!['draft', 'published'].includes(schedule.status))
        throw conflict(
          'SCHEDULE_CLOSED',
          `Schedule ${schedule.schedule_number} is ${schedule.status}`,
        );
    }
    // orders
    let orderIds = b.production_order_ids ?? [];
    if (orderIds.length === 0 && plan) {
      orderIds = (
        await rows<{ production_order_id: string }>(
          ctx.tx,
          sql`SELECT production_order_id FROM planning.production_plan_order WHERE plan_id = ${plan.id} ORDER BY sequence`,
        )
      ).map((x) => x.production_order_id);
    }
    if (orderIds.length === 0 && schedule?.latest_version_id) {
      orderIds = [
        ...new Set(
          (
            await versionOps(ctx.tx, schedule.published_version_id ?? schedule.latest_version_id)
          ).map((o) => o.production_order_id),
        ),
      ];
    }
    if (orderIds.length === 0)
      throw invalid(
        'NO_ORDERS',
        'Nothing to schedule: give a plan or production orders',
        'production_order_ids',
      );
    const orders = await findOrders(ctx.tx, orderIds);
    for (const id of orderIds) {
      const o = orders.get(id);
      if (!o)
        throw invalid(
          'ORDER_NOT_FOUND',
          `Production order ${id} not found (not synchronised yet?)`,
          'production_order_ids',
        );
      if (o.site_id !== siteId)
        throw invalid(
          'WRONG_PLANT',
          `${o.order_number} belongs to another plant`,
          'production_order_ids',
        );
      if (!PLANNABLE_ORDER.includes(o.status))
        throw invalid(
          'ORDER_NOT_PLANNABLE',
          `${o.order_number} is ${o.status}`,
          'production_order_ids',
        );
    }
    // horizon
    const tz = await siteZone(ctx.tx, siteId);
    const now = ctx.now.getTime();
    let hs = b.horizon_start ? Date.parse(b.horizon_start) : null;
    let he = b.horizon_end ? Date.parse(b.horizon_end) : null;
    if (schedule) {
      hs ??= toDate(schedule.horizon_start).getTime();
      he ??= toDate(schedule.horizon_end).getTime();
    } else if (plan) {
      hs ??= Math.max(zoned(day(plan.period_start), '00:00', tz), now - (now % (15 * 60_000)));
      he ??= zoned(addDays(day(plan.period_end), 1), '00:00', tz);
    }
    hs ??= now;
    he ??= hs + policy.default_horizon_days * DAY;
    if (he <= hs)
      throw invalid('HORIZON_INVALID', 'The horizon must end after it starts', 'horizon_end');
    if (he - hs > MAX_HORIZON)
      throw invalid(
        'HORIZON_TOO_LONG',
        'The horizon is too long for detailed scheduling',
        'horizon_end',
      );
    const strategy = strategyOf(b.strategy ?? {}, policy);
    if (!schedule) {
      schedule = await insertSchedule(env, {
        site_id: siteId,
        name:
          b.name ??
          (plan
            ? `${plan.plan_number} ${plan.name}`
            : `Schedule ${new Date(hs).toISOString().slice(0, 10)}`),
        plan_id: plan && !plan.is_scenario ? plan.id : null,
        horizon_start: new Date(hs),
        horizon_end: new Date(he),
      });
    }
    const runId = await queueRun(env, {
      site_id: siteId,
      schedule_id: schedule.id,
      base_version_id: schedule.published_version_id,
      plan_id: plan?.id ?? null,
      revision_id: null,
      strategy,
      horizon_start: new Date(hs),
      horizon_end: new Date(he),
      scope: { order_ids: orderIds },
    });
    ctx.audit({
      resourceType: 'scheduling_run',
      resourceId: runId,
      changes: { orders: { from: null, to: orderIds.length } },
    });
    return b.async ? runDetail(ctx.tx, runId) : executeRun(env, runId);
  },
});

export const CancelRun = defineCommand({
  type: 'planning.CancelRun.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await getRun(ctx.tx, id);
    authorize(ctx.principal, P.SCHEDULE_CREATE, r.site_id);
    if (r.status !== 'queued')
      throw conflict('RUN_NOT_QUEUED', `The run is ${r.status}; only queued runs can be cancelled`);
    await ctx.tx.execute(
      sql`UPDATE planning.scheduling_run SET status = 'cancelled', finished_at = ${ctx.now}, version = version + 1 WHERE id = ${id}`,
    );
    ctx.track(runRecord(r).transition('cancel', 'queued', 'cancelled', ctx.now));
    return runDetail(ctx.tx, id);
  },
});

/** Queued runs (oldest first) for the worker. */
export async function queuedRuns(db: Queryable, limit = 5) {
  return rows<{ id: string; tenant_id: string }>(
    db,
    sql`SELECT id, tenant_id FROM planning.scheduling_run WHERE status = 'queued' ORDER BY requested_at LIMIT ${limit}`,
  );
}
