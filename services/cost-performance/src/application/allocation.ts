/**
 * Shared-cost allocation (plan §4.6, rule 12, workflow F): cost pools per plant and period are
 * distributed over the orders active in the period in proportion to a driver measured from their
 * current actual cost lines. A pool has at most one current run; re-running supersedes it and
 * re-queues the affected orders. Σ allocated = pool amount exactly (residue to the largest driver).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateAllocationRuleBody,
  CreateCostPoolBody,
  RunAllocationBody,
  UpdateAllocationRuleBody,
  type AllocationDriver,
  type AllocationRule,
  type AllocationRunDetail,
  type CostPool,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { allocate } from '../domain/allocation';
import { D, Decimal } from '../domain/money';
import { CostRecord } from '../domain/rules';
import { day, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  dayRange,
  diff,
  enqueue,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  requireSite,
  siteZone,
  syncIssues,
  touch,
  withConflicts,
} from './common';
import { commandEnv } from './events';
import { closedPeriodOn } from './periods';
import { finishRun, getRun, startRun } from './runs';

// -- pools ---------------------------------------------------------------------------------------------
interface PoolRow {
  id: string;
  site_id: string;
  pool_type: CostPool['pool_type'];
  description: string;
  period_start: unknown;
  period_end: unknown;
  amount: string;
  currency: string;
  status: CostPool['status'];
  source: CostPool['source'];
  source_reference: string | null;
  current_run_id: string | null;
  allocated_amount: string | null;
  version: number;
}

const POOL_SELECT = sql`SELECT p.id, p.site_id, p.pool_type, p.description, p.period_start, p.period_end,
  p.amount::text, p.currency, p.status, p.source, p.source_reference, p.current_run_id, p.version,
  (SELECT sum(a.amount)::text FROM cost_performance.allocation_result a
    WHERE a.pool_id = p.id AND a.is_current) AS allocated_amount
  FROM cost_performance.cost_pool p`;

const poolView = (r: PoolRow): CostPool => ({
  ...r,
  period_start: day(r.period_start),
  period_end: day(r.period_end),
  amount: D(r.amount).toFixed(),
  allocated_amount: r.allocated_amount === null ? null : D(r.allocated_amount).toFixed(),
});

export async function listPools(db: Queryable, q: { site_id?: string; status?: string }) {
  return (
    await rows<PoolRow>(
      db,
      sql`${POOL_SELECT} WHERE ${where([
        q.site_id ? sql`p.site_id = ${q.site_id}` : null,
        q.status ? sql`p.status = ${q.status}` : null,
      ])} ORDER BY p.period_start DESC, p.id DESC LIMIT 500`,
    )
  ).map(poolView);
}

async function poolOf(db: Queryable, id: string): Promise<CostPool> {
  const r = await one<PoolRow>(db, sql`${POOL_SELECT} WHERE p.id = ${id}`);
  if (!r) throw notFound('POOL_NOT_FOUND', 'Cost pool not found');
  return poolView(r);
}

export const CreateCostPool = defineCommand({
  type: 'cost_performance.CreateCostPool.v1',
  permission: null,
  schema: CreateCostPoolBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.ALLOCATION_MANAGE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    if (b.period_end < b.period_start)
      throw invalid('PERIOD_INVALID', 'The period must end on or after its start', 'period_end');
    const closed = await closedPeriodOn(ctx.tx, b.site_id, b.period_end);
    if (closed)
      throw conflict('PERIOD_CLOSED', `The cost period ${closed} is closed`, { period: closed });
    const policy = await loadPolicy(ctx.tx);
    const currency = b.currency ?? policy.base_currency;
    if (currency !== policy.base_currency) {
      throw invalid(
        'CURRENCY_NOT_BASE',
        `Cost pools are entered in the base currency ${policy.base_currency}`,
        'currency',
      );
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.cost_pool (id, tenant_id, site_id, pool_type, description, period_start, period_end,
          amount, currency, status, source_reference, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.pool_type}, ${b.description}, ${b.period_start}, ${b.period_end},
          ${b.amount}, ${currency}, 'open', ${b.source_reference ?? null}, 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'cost_pool',
      resourceId: id,
      changes: diff({}, b as Record<string, unknown>),
    });
    return poolOf(ctx.tx, id);
  },
});

export const CancelCostPool = defineCommand({
  type: 'cost_performance.CancelCostPool.v1',
  permission: null,
  schema: z.object({ id: z.string().uuid() }),
  async handle(b, ctx) {
    const pool = await poolOf(ctx.tx, b.id);
    authorize(ctx.principal, P.ALLOCATION_MANAGE, pool.site_id);
    checkVersion(ctx, pool.version, 'The cost pool');
    if (pool.status === 'cancelled')
      throw conflict('INVALID_STATE_TRANSITION', 'The pool is already cancelled');
    if (pool.source === 'finance')
      throw conflict('FINANCE_OWNED', 'The pool was posted by finance; finance changes it');
    const env = commandEnv(ctx);
    const orders = await rows<{ order_id: string }>(
      ctx.tx,
      sql`UPDATE cost_performance.allocation_result SET is_current = false
           WHERE pool_id = ${pool.id} AND is_current RETURNING order_id`,
    );
    await guardedUpdate(
      ctx.tx,
      'cost_pool',
      pool.id,
      pool.version,
      sql`status = 'cancelled', current_run_id = NULL, ${touch(env)}`,
    );
    for (const o of orders)
      await enqueue(env, 'production_order', o.order_id, 'cost pool cancelled', {
        siteId: pool.site_id,
      });
    ctx.audit({
      resourceType: 'cost_pool',
      resourceId: pool.id,
      changes: { status: { from: pool.status, to: 'cancelled' } },
    });
    return poolOf(ctx.tx, pool.id);
  },
});

// -- rules ---------------------------------------------------------------------------------------------
type RuleRow = AllocationRule;
const RULE_SELECT = sql`SELECT id, site_id, code, name, pool_type, driver, classification, status, version
  FROM cost_performance.allocation_rule`;

export const listRules = (db: Queryable, q: { site_id?: string }) =>
  rows<RuleRow>(
    db,
    sql`${RULE_SELECT} WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null])} ORDER BY code`,
  );

async function ruleOf(db: Queryable, id: string): Promise<AllocationRule> {
  const r = await one<RuleRow>(db, sql`${RULE_SELECT} WHERE id = ${id}`);
  if (!r) throw notFound('RULE_NOT_FOUND', 'Allocation rule not found');
  return r;
}

export const CreateAllocationRule = defineCommand({
  type: 'cost_performance.CreateAllocationRule.v1',
  permission: null,
  schema: CreateAllocationRuleBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.ALLOCATION_MANAGE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.allocation_rule (id, tenant_id, site_id, code, name, pool_type, driver,
          classification, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.code}, ${b.name}, ${b.pool_type}, ${b.driver},
          ${b.classification}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({
      resourceType: 'allocation_rule',
      resourceId: id,
      changes: diff({}, b as Record<string, unknown>),
    });
    return ruleOf(ctx.tx, id);
  },
});

export const UpdateAllocationRule = defineCommand({
  type: 'cost_performance.UpdateAllocationRule.v1',
  permission: null,
  schema: z.object({ id: z.string().uuid(), changes: UpdateAllocationRuleBody }),
  async handle({ id, changes: c }, ctx) {
    const r = await ruleOf(ctx.tx, id);
    authorize(ctx.principal, P.ALLOCATION_MANAGE, r.site_id);
    checkVersion(ctx, r.version, 'The allocation rule');
    await guardedUpdate(
      ctx.tx,
      'allocation_rule',
      id,
      r.version,
      sql`name = ${c.name ?? r.name}, driver = ${c.driver ?? r.driver}, status = ${c.status ?? r.status},
          ${touch(commandEnv(ctx))}`,
    );
    ctx.audit({
      resourceType: 'allocation_rule',
      resourceId: id,
      changes: diff(r as unknown as Record<string, unknown>, c),
    });
    return ruleOf(ctx.tx, id);
  },
});

// -- runs ----------------------------------------------------------------------------------------------
/** Driver per order from current actual cost lines dated inside the pool period. */
async function drivers(
  db: Queryable,
  siteId: string,
  from: Date,
  to: Date,
  driver: AllocationDriver,
) {
  if (driver === 'good_quantity') {
    return rows<{ id: string; quantity: string }>(
      db,
      sql`SELECT order_id AS id, sum(good_quantity)::text AS quantity FROM cost_performance.production_output_fact
           WHERE site_id = ${siteId} AND occurred_at >= ${from} AND occurred_at < ${to}
           GROUP BY order_id`,
    );
  }
  const filter =
    driver === 'machine_hours'
      ? sql`l.component = 'machine'`
      : driver === 'labor_hours'
        ? sql`l.component = 'labor'`
        : sql`l.component IN ('material', 'labor', 'machine') AND l.amount IS NOT NULL`;
  const measure = driver === 'direct_cost' ? sql`l.amount` : sql`l.quantity`;
  return rows<{ id: string; quantity: string }>(
    db,
    sql`SELECT l.order_id AS id, sum(${measure})::text AS quantity
          FROM cost_performance.cost_line l
          JOIN cost_performance.production_cost_result r ON r.id = l.result_id AND r.is_current
         WHERE l.site_id = ${siteId} AND l.cost_type = 'actual' AND NOT l.is_analysis AND ${filter}
           AND l.occurred_at >= ${from} AND l.occurred_at < ${to}
         GROUP BY l.order_id`,
  );
}

export const RunAllocation = defineCommand({
  type: 'cost_performance.RunAllocation.v1',
  permission: null,
  schema: RunAllocationBody,
  async handle(b, ctx) {
    const pool = await poolOf(ctx.tx, b.pool_id);
    const rule = await ruleOf(ctx.tx, b.rule_id);
    authorize(ctx.principal, P.ALLOCATION_MANAGE, pool.site_id);
    if (rule.site_id !== pool.site_id)
      throw invalid('SITE_MISMATCH', 'The rule belongs to another plant', 'rule_id');
    if (rule.status !== 'active')
      throw invalid('RULE_INACTIVE', 'The allocation rule is inactive', 'rule_id');
    if (rule.pool_type !== pool.pool_type) {
      throw invalid(
        'POOL_TYPE_MISMATCH',
        `The rule allocates ${rule.pool_type} pools, not ${pool.pool_type}`,
        'rule_id',
      );
    }
    if (pool.status === 'cancelled') throw conflict('POOL_CANCELLED', 'The cost pool is cancelled');
    const closed = await closedPeriodOn(ctx.tx, pool.site_id, pool.period_end);
    if (closed && !ctx.principal.can(P.PERIOD_RECALCULATE_CLOSED, pool.site_id)) {
      throw conflict('PERIOD_CLOSED', `The cost period ${closed} is closed`, { period: closed });
    }
    const env = commandEnv(ctx);
    const policy = await loadPolicy(ctx.tx);
    const tz = await siteZone(ctx.tx, pool.site_id);
    const [from, to] = dayRange(pool.period_start, pool.period_end, tz);
    const runId = await startRun(env, {
      siteId: pool.site_id,
      runType: 'allocation',
      subjectType: 'cost_pool',
      subjectId: pool.id,
      periodStart: pool.period_start,
      periodEnd: pool.period_end,
      reason: b.reason?.trim() || 'manual',
      configVersion: policy.version,
    });
    const list = await drivers(ctx.tx, pool.site_id, new Date(from), new Date(to), rule.driver);
    const outcome = allocate(
      D(pool.amount),
      list.map((x) => ({ id: x.id, quantity: D(x.quantity) })),
      policy.money_scale,
    );
    const subject = { siteId: pool.site_id, type: 'cost_pool', id: pool.id, runId };
    if (!outcome.ok) {
      await syncIssues(env, subject, [
        {
          code: outcome.reason,
          severity: 'error',
          message:
            outcome.reason === 'NO_ALLOCATION_BASIS'
              ? `No ${rule.driver.replace('_', ' ')} recorded in the period: the pool was not allocated`
              : 'A driver quantity is negative: the pool was not allocated',
          details: { driver: rule.driver },
        },
      ]);
      await finishRun(env, runId, {
        status: 'failed',
        inputs: { pool: pool.id, rule: rule.id, drivers: list.length },
        issueCount: 1,
        error: outcome.reason,
      });
      throw conflict(outcome.reason, `The pool cannot be allocated (${outcome.reason})`, {
        run_id: runId,
      });
    }
    await syncIssues(env, subject, []);
    const shares = outcome.shares;
    const inputs = {
      pool: { id: pool.id, amount: pool.amount, version: pool.version },
      rule: { id: rule.id, driver: rule.driver, version: rule.version },
      shares: shares.map((s) => [s.id, s.quantity.toFixed(), s.amount.toFixed()]).sort(),
    };
    const result = await finishRun(env, runId, { status: 'completed', inputs, issueCount: 0 });
    if (result.changed) {
      const previous = await rows<{ order_id: string }>(
        ctx.tx,
        sql`UPDATE cost_performance.allocation_result SET is_current = false
             WHERE pool_id = ${pool.id} AND is_current RETURNING order_id`,
      );
      for (const s of shares) {
        await ctx.tx.execute(sql`
          INSERT INTO cost_performance.allocation_result (id, tenant_id, site_id, run_id, pool_id, rule_id, order_id, driver,
            driver_quantity, driver_total, rate, amount, currency, classification, is_current, created_at)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${pool.site_id}, ${runId}, ${pool.id}, ${rule.id}, ${s.id}, ${rule.driver},
            ${s.quantity.toDecimalPlaces(6).toFixed()}, ${outcome.total.toDecimalPlaces(6).toFixed()},
            ${outcome.rate.toDecimalPlaces(12).toFixed()}, ${s.amount.toFixed()}, ${pool.currency},
            ${rule.classification}, true, ${ctx.now})`);
      }
      await ctx.tx.execute(sql`
        UPDATE cost_performance.cost_pool SET status = 'allocated', current_run_id = ${runId}, ${touch(env)}
        WHERE id = ${pool.id}`);
      const affected = new Set([...previous.map((p) => p.order_id), ...shares.map((s) => s.id)]);
      for (const id of affected)
        await enqueue(env, 'production_order', id, 'allocation changed', { siteId: pool.site_id });
      ctx.track(
        CostRecord.of('CostAllocation', 'cost_allocation', {
          id: runId,
          tenant_id: ctx.tenantId,
        }).event(
          'completed',
          ctx.now,
          {
            run_id: runId,
            pool_id: pool.id,
            rule_id: rule.id,
            amount: pool.amount,
            currency: pool.currency,
            orders: shares.length,
          },
          pool.site_id,
        ),
      );
    }
    ctx.audit({
      resourceType: 'cost_pool',
      resourceId: pool.id,
      changes: { allocation_run: { from: pool.current_run_id as never, to: runId as never } },
    });
    return allocationRun(ctx.tx, result.changed ? runId : (result.previousRunId ?? runId));
  },
});

export async function allocationRun(db: Queryable, runId: string): Promise<AllocationRunDetail> {
  const run = await getRun(db, runId);
  if (run.run_type !== 'allocation' || !run.subject_id)
    throw notFound('RUN_NOT_FOUND', 'Allocation run not found');
  const results = await rows<{
    order_id: string;
    order_number: string | null;
    driver_quantity: string;
    driver_total: string;
    rate: string;
    amount: string;
    rule_id: string;
  }>(
    db,
    sql`SELECT a.order_id, o.order_number, a.driver_quantity::text, a.driver_total::text, a.rate::text,
          a.amount::text, a.rule_id
        FROM cost_performance.allocation_result a
        LEFT JOIN cost_performance.production_order_ref o ON o.id = a.order_id
        WHERE a.run_id = ${runId} ORDER BY a.amount DESC`,
  );
  const ruleId =
    results[0]?.rule_id ?? (run.inputs.rule as { id?: string } | undefined)?.id ?? null;
  return {
    run,
    pool: await poolOf(db, run.subject_id),
    rule: ruleId ? await ruleOf(db, ruleId) : (null as unknown as AllocationRule),
    results: results.map((r) => ({
      order_id: r.order_id,
      order_number: r.order_number ?? '?',
      driver_quantity: new Decimal(r.driver_quantity).toFixed(),
      driver_total: new Decimal(r.driver_total).toFixed(),
      rate: new Decimal(r.rate).toFixed(),
      amount: new Decimal(r.amount).toFixed(),
    })),
  };
}
