/**
 * Calculation runs (plan §6.2): every calculation records its type, subject, method and config
 * versions, inputs and their digest. A finished run whose digest equals the current run's is kept
 * as `superseded` (no churn, no event); otherwise it becomes current and supersedes the previous.
 * Also the run and data-quality reads.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  CalculationRun,
  CalculationRunListQuery,
  CalculationRunStatus,
  CalculationRunType,
  DataQualityIssue,
  DataQualityListQuery,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { dayOrNull, iso, isoOrNull, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  csv,
  cursorWhere,
  notFound,
  page,
  PERMISSIONS as P,
  refs,
  textList,
} from './common';
import type { Env } from './events';

/** Engine versions recorded on every run; bump when a formula changes. */
export const METHOD_VERSION: Record<CalculationRunType, string> = {
  production_order_cost: 'order-cost/1',
  machine_performance: 'machine-performance/1',
  allocation: 'allocation/1',
};

/** Canonical JSON (sorted keys) → sha-256. */
export function digest(value: unknown): string {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      return Object.fromEntries(
        Object.keys(v as object)
          .sort()
          .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
      );
    }
    return v instanceof Date ? v.toISOString() : v;
  };
  return createHash('sha256')
    .update(JSON.stringify(canon(value)))
    .digest('hex');
}

export interface RunStart {
  siteId: string;
  runType: CalculationRunType;
  subjectType: string;
  subjectId: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  reason: string | null;
  configVersion: number;
}

export async function startRun(env: Env, s: RunStart): Promise<string> {
  const id = uuid7();
  await env.tx.execute(sql`
    INSERT INTO cost_performance.calculation_run (id, tenant_id, site_id, run_type, subject_type, subject_id,
      period_start, period_end, status, method_version, config_version, inputs, reason, triggered_by, started_at)
    VALUES (${id}, ${env.tenantId}, ${s.siteId}, ${s.runType}, ${s.subjectType}, ${s.subjectId},
      ${s.periodStart ?? null}, ${s.periodEnd ?? null}, 'running', ${METHOD_VERSION[s.runType]},
      ${s.configVersion}, '{}'::jsonb, ${s.reason}, ${env.userId}, ${env.now})`);
  return id;
}

export interface RunFinish {
  status: Extract<CalculationRunStatus, 'completed' | 'partially_completed' | 'failed'>;
  inputs: Record<string, unknown>;
  issueCount: number;
  error?: string | null;
}

export interface RunOutcome {
  /** False when the inputs are unchanged since the current run (this run is superseded). */
  changed: boolean;
  previousRunId: string | null;
  digest: string;
}

/**
 * Finish a run. `scopeKey` narrows "the same subject" (machine runs: the bucket day), so a run only
 * supersedes runs of the same subject and period.
 */
export async function finishRun(env: Env, runId: string, f: RunFinish): Promise<RunOutcome> {
  const run = await one<{
    run_type: string;
    subject_id: string | null;
    period_start: unknown;
    period_end: unknown;
  }>(
    env.tx,
    sql`SELECT run_type, subject_id, period_start, period_end FROM cost_performance.calculation_run WHERE id = ${runId}`,
  );
  const d = digest({ inputs: f.inputs });
  const previous = run
    ? await one<{ id: string; input_digest: string | null }>(
        env.tx,
        sql`SELECT id, input_digest FROM cost_performance.calculation_run
             WHERE run_type = ${run.run_type} AND subject_id IS NOT DISTINCT FROM ${run.subject_id}
               AND period_start IS NOT DISTINCT FROM ${dayOrNull(run.period_start)}::date
               AND period_end IS NOT DISTINCT FROM ${dayOrNull(run.period_end)}::date
               AND id <> ${runId} AND status IN ('completed', 'partially_completed')
               AND superseded_by_run_id IS NULL
             ORDER BY started_at DESC LIMIT 1`,
      )
    : null;
  if (f.status !== 'failed' && previous && previous.input_digest === d) {
    await env.tx.execute(sql`
      UPDATE cost_performance.calculation_run SET status = 'superseded', inputs = ${JSON.stringify(f.inputs)}::jsonb,
        input_digest = ${d}, issue_count = ${f.issueCount}, completed_at = ${env.now},
        superseded_by_run_id = ${previous.id}, supersedes_run_id = NULL
      WHERE id = ${runId}`);
    return { changed: false, previousRunId: previous.id, digest: d };
  }
  await env.tx.execute(sql`
    UPDATE cost_performance.calculation_run SET status = ${f.status}, inputs = ${JSON.stringify(f.inputs)}::jsonb,
      input_digest = ${d}, issue_count = ${f.issueCount}, error = ${f.error ?? null}, completed_at = ${env.now},
      supersedes_run_id = ${f.status === 'failed' ? null : (previous?.id ?? null)}
    WHERE id = ${runId}`);
  if (f.status !== 'failed' && previous) {
    await env.tx.execute(sql`
      UPDATE cost_performance.calculation_run SET status = 'superseded', superseded_by_run_id = ${runId}
      WHERE id = ${previous.id}`);
  }
  return { changed: f.status !== 'failed', previousRunId: previous?.id ?? null, digest: d };
}

// -- reads ---------------------------------------------------------------------------------------------
interface RunRow {
  id: string;
  site_id: string;
  run_type: CalculationRunType;
  subject_type: string;
  subject_id: string | null;
  period_start: unknown;
  period_end: unknown;
  status: CalculationRunStatus;
  method_version: string;
  config_version: number;
  input_digest: string | null;
  inputs: Record<string, unknown>;
  reason: string | null;
  supersedes_run_id: string | null;
  superseded_by_run_id: string | null;
  issue_count: number;
  error: string | null;
  triggered_by: string | null;
  started_at: unknown;
  completed_at: unknown;
}

const RUN_COLUMNS = sql`id, site_id, run_type, subject_type, subject_id, period_start, period_end, status,
  method_version, config_version, input_digest, inputs, reason, supersedes_run_id, superseded_by_run_id,
  issue_count, error, triggered_by, started_at, completed_at`;

async function subjectLabels(
  db: Queryable,
  list: { subject_type: string; subject_id: string | null }[],
) {
  const ofType = (t: string) => list.filter((r) => r.subject_type === t).map((r) => r.subject_id);
  const order = await refs(db, 'production_order_ref', ofType('production_order'));
  const machine = await refs(db, 'machine_ref', [...ofType('machine_day'), ...ofType('machine')]);
  const pools = new Map(
    (
      await rows<{ id: string; description: string }>(
        db,
        sql`SELECT id, description FROM cost_performance.cost_pool
             WHERE id = ANY(${`{${ofType('cost_pool').filter(Boolean).join(',')}}`}::uuid[])`,
      )
    ).map((p) => [p.id, p.description]),
  );
  return (t: string, id: string | null): string | null => {
    if (!id) return null;
    if (t === 'production_order') return order(id)?.code ?? null;
    if (t === 'machine_day' || t === 'machine') {
      const m = machine(id);
      return m ? `${m.code} ${m.name}` : null;
    }
    if (t === 'cost_pool') return pools.get(id) ?? null;
    return null;
  };
}

async function runViews(db: Queryable, list: RunRow[]): Promise<CalculationRun[]> {
  const label = await subjectLabels(db, list);
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    run_type: r.run_type,
    subject_type: r.subject_type,
    subject_id: r.subject_id,
    subject_label: label(r.subject_type, r.subject_id),
    period_start: dayOrNull(r.period_start),
    period_end: dayOrNull(r.period_end),
    status: r.status,
    method_version: r.method_version,
    config_version: r.config_version,
    input_digest: r.input_digest,
    inputs: r.inputs,
    reason: r.reason,
    supersedes_run_id: r.supersedes_run_id,
    superseded_by_run_id: r.superseded_by_run_id,
    issue_count: r.issue_count,
    error: r.error,
    triggered_by: r.triggered_by,
    started_at: iso(r.started_at),
    completed_at: isoOrNull(r.completed_at),
  }));
}

export async function listRuns(db: Queryable, q: z.output<typeof CalculationRunListQuery>) {
  const statuses = csv(q.status);
  const list = await rows<RunRow>(
    db,
    sql`SELECT ${RUN_COLUMNS} FROM cost_performance.calculation_run
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.run_type ? sql`run_type = ${q.run_type}` : null,
          q.subject_id ? sql`subject_id = ${q.subject_id}` : null,
          statuses.length ? sql`status = ANY(${textList(statuses)})` : null,
          cursorWhere(q.cursor, 'started_at'),
        ])}
        ORDER BY started_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  const views = await runViews(db, list);
  return page(views, q.limit, (r) => r.started_at);
}

export async function getRun(db: Queryable, id: string): Promise<CalculationRun> {
  const r = await one<RunRow>(
    db,
    sql`SELECT ${RUN_COLUMNS} FROM cost_performance.calculation_run WHERE id = ${id}`,
  );
  if (!r) throw notFound('RUN_NOT_FOUND', 'Calculation run not found');
  return (await runViews(db, [r]))[0]!;
}

// -- data-quality issues -------------------------------------------------------------------------------
interface IssueRow {
  id: string;
  site_id: string;
  run_id: string | null;
  subject_type: string;
  subject_id: string;
  code: string;
  severity: DataQualityIssue['severity'];
  message: string;
  details: Record<string, unknown>;
  status: 'open' | 'resolved';
  occurrences: number;
  first_seen_at: unknown;
  last_seen_at: unknown;
}

const ISSUE_COLUMNS = sql`id, site_id, run_id, subject_type, subject_id, code, severity, message, details, status,
  occurrences, first_seen_at, last_seen_at`;

export async function issueViews(db: Queryable, list: IssueRow[]): Promise<DataQualityIssue[]> {
  const label = await subjectLabels(db, list);
  return list.map((r) => ({
    ...r,
    subject_label: label(r.subject_type, r.subject_id),
    first_seen_at: iso(r.first_seen_at),
    last_seen_at: iso(r.last_seen_at),
  }));
}

export async function listIssues(db: Queryable, q: z.output<typeof DataQualityListQuery>) {
  const list = await rows<IssueRow>(
    db,
    sql`SELECT ${ISSUE_COLUMNS} FROM cost_performance.data_quality_issue
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.status ? sql`status = ${q.status}` : null,
          q.severity ? sql`severity = ${q.severity}` : null,
          q.code ? sql`code = ${q.code}` : null,
          q.subject_id ? sql`subject_id = ${q.subject_id}` : null,
          q.run_id ? sql`run_id = ${q.run_id}` : null,
          cursorWhere(q.cursor, 'last_seen_at'),
        ])}
        ORDER BY last_seen_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(await issueViews(db, list), q.limit, (r) => r.last_seen_at);
}

export async function subjectIssues(db: Queryable, subjectType: string, subjectId: string) {
  const list = await rows<IssueRow>(
    db,
    sql`SELECT ${ISSUE_COLUMNS} FROM cost_performance.data_quality_issue
         WHERE subject_type = ${subjectType} AND subject_id = ${subjectId} AND status = 'open'
         ORDER BY severity, code`,
  );
  return issueViews(db, list);
}

/** Acknowledge an issue that cannot be fixed at the source (it reopens if a calculation finds it again). */
export const ResolveIssue = defineCommand({
  type: 'cost_performance.ResolveIssue.v1',
  permission: null,
  schema: z.object({ id: z.string().uuid(), reason: z.string().trim().min(1).max(1000) }),
  async handle(b, ctx) {
    const r = await one<IssueRow>(
      ctx.tx,
      sql`SELECT ${ISSUE_COLUMNS} FROM cost_performance.data_quality_issue WHERE id = ${b.id}`,
    );
    if (!r) throw notFound('ISSUE_NOT_FOUND', 'Issue not found');
    authorize(ctx.principal, P.CALCULATION_RUN, r.site_id);
    if (r.status === 'resolved') return (await issueViews(ctx.tx, [r]))[0]!;
    await ctx.tx.execute(sql`
      UPDATE cost_performance.data_quality_issue SET status = 'resolved', resolved_at = ${ctx.now},
        resolved_by = ${ctx.principal.id},
        details = details || ${JSON.stringify({ resolution: b.reason })}::jsonb
      WHERE id = ${b.id}`);
    ctx.audit({
      resourceType: 'data_quality_issue',
      resourceId: b.id,
      changes: { status: { from: 'open', to: 'resolved' }, reason: { from: null, to: b.reason } },
    });
    return (
      await issueViews(ctx.tx, [
        { ...r, status: 'resolved', details: { ...r.details, resolution: b.reason } },
      ])
    )[0]!;
  },
});
