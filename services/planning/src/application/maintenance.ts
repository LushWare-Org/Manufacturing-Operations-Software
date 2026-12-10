/**
 * Planning maintenance (plan §8.4): idempotent jobs run every minute, per organization, each in
 * its own tenant transaction so events go through the outbox exactly as a command's would:
 *  1. execute queued (asynchronous) scheduling runs;
 *  2. recalculate dynamic priorities (due-date escalation);
 *  3. detect published operations that should have started and have not: raise a schedule_delay
 *     exception and emit schedule.delayed once per order; resolve it when the operation starts.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '@mom/service-kit';
import { rows, toDate } from '../infrastructure/sql';
import { PlanningRecord } from '../domain/rules';
import { OutboxSink, systemEnv, type Env } from './events';
import { CLOSED_ORDER, inList, loadPolicy } from './common';
import { raiseException, resolveByKey } from './exceptions';
import { recalculatePriorities } from './priorities';
import { executeRun, queuedRuns } from './runs';

export interface PlanningMaintenanceResult {
  tenants: number;
  runsExecuted: number;
  prioritiesChanged: number;
  delaysRaised: number;
  delaysResolved: number;
  failures: number;
}

export async function runPlanningMaintenance(
  db: Database,
  now: Date,
): Promise<PlanningMaintenanceResult> {
  const result: PlanningMaintenanceResult = {
    tenants: 0,
    runsExecuted: 0,
    prioritiesChanged: 0,
    delaysRaised: 0,
    delaysResolved: 0,
    failures: 0,
  };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT DISTINCT tenant_id FROM planning.site_ref ORDER BY 1`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      // One organization's failure must not block the others; the next run retries.
      result.failures += 1;
      console.error(`planning maintenance failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

async function step<T>(
  db: Database,
  tenantId: string,
  now: Date,
  fn: (env: Env) => Promise<T>,
): Promise<T> {
  return db.tenantTx(tenantId, async (tx) => {
    const outbox = new OutboxSink();
    const out = await fn(systemEnv(tx, tenantId, now, outbox.sink));
    await outbox.flush(tx, db, { tenantId }, now);
    return out;
  });
}

export async function maintainTenant(
  db: Database,
  tenantId: string,
  now: Date,
  result: PlanningMaintenanceResult,
) {
  // Each run gets its own transaction: a failing run is recorded as failed by executeRun and
  // must not roll back the others.
  const queued = await step(db, tenantId, now, (env) => queuedRuns(env.tx, 5));
  for (const run of queued) {
    await step(db, tenantId, now, (env) => executeRun(env, run.id));
    result.runsExecuted += 1;
  }
  result.prioritiesChanged += await step(db, tenantId, now, recalculatePriorities);
  const delays = await step(db, tenantId, now, detectDelays);
  result.delaysRaised += delays.raised;
  result.delaysResolved += delays.resolved;
}

interface LateOp {
  id: string;
  site_id: string;
  schedule_id: string;
  production_order_id: string;
  order_number: string;
  operation_code: string | null;
  start_at: unknown;
  resource_id: string | null;
}

/** Published operations that should have started (beyond the adherence tolerance) and have not. */
export async function detectDelays(env: Env): Promise<{ raised: number; resolved: number }> {
  const policy = await loadPolicy(env.tx);
  const cutoff = new Date(env.now.getTime() - policy.adherence_tolerance_minutes * 60_000);
  const late = await rows<LateOp>(
    env.tx,
    sql`SELECT o.id, o.site_id, o.schedule_id, o.production_order_id, o.order_number, o.operation_code, o.start_at, o.resource_id
        FROM planning.scheduled_operation o
        JOIN planning.schedule_version v ON v.id = o.version_id AND v.status = 'published'
        JOIN planning.production_order_ref r ON r.id = o.production_order_id
        WHERE o.status = 'scheduled' AND o.start_at < ${cutoff}
          AND NOT ${inList(sql`r.status`, CLOSED_ORDER)}
          AND NOT EXISTS (SELECT 1 FROM planning.operation_progress p
                          WHERE p.order_id = o.production_order_id AND p.operation_code = o.operation_code
                            AND p.actual_start_at IS NOT NULL)
        ORDER BY o.start_at`,
  );
  // first late operation per order
  const byOrder = new Map<string, LateOp>();
  for (const op of late)
    if (!byOrder.has(op.production_order_id)) byOrder.set(op.production_order_id, op);
  let raised = 0;
  const delayedBySchedule = new Map<
    string,
    {
      site_id: string;
      orders: {
        order_id: string;
        order_number: string;
        operation_code: string | null;
        planned_start_at: string;
        late_minutes: number;
      }[];
    }
  >();
  for (const op of byOrder.values()) {
    const key = `delay:${op.production_order_id}`;
    const known = await rows<{ id: string }>(
      env.tx,
      sql`SELECT id FROM planning.planning_exception WHERE dedupe_key = ${key} AND status IN ('open', 'acknowledged', 'revision_created')`,
    );
    const start = toDate(op.start_at);
    const lateMinutes = Math.round((env.now.getTime() - start.getTime()) / 60_000);
    const id = await raiseException(env, {
      site_id: op.site_id,
      exception_type: 'schedule_delay',
      severity: lateMinutes >= 240 ? 'high' : 'medium',
      dedupe_key: key,
      source_type: 'maintenance',
      source_reference: op.order_number,
      resource_id: null,
      order_ids: [op.production_order_id],
      window_start: start,
      message: `Order ${op.order_number} operation ${op.operation_code ?? '?'} planned to start ${start.toISOString()} has not started (${lateMinutes} min late)`,
      details: {
        scheduled_operation_id: op.id,
        late_minutes: lateMinutes,
        resource_id: op.resource_id,
      },
    });
    if (id && known.length === 0) {
      raised += 1;
      const entry = delayedBySchedule.get(op.schedule_id) ?? { site_id: op.site_id, orders: [] };
      entry.orders.push({
        order_id: op.production_order_id,
        order_number: op.order_number,
        operation_code: op.operation_code,
        planned_start_at: start.toISOString(),
        late_minutes: lateMinutes,
      });
      delayedBySchedule.set(op.schedule_id, entry);
    }
  }
  for (const [scheduleId, d] of delayedBySchedule) {
    env.sink(
      PlanningRecord.of('ProductionSchedule', 'schedule', {
        id: scheduleId,
        tenant_id: env.tenantId,
      }).event(
        'delayed',
        env.now,
        { schedule_id: scheduleId, site_id: d.site_id, delayed_orders: d.orders },
        d.site_id,
      ),
    );
  }
  // resolve delays for orders that are no longer late
  const open = await rows<{ dedupe_key: string }>(
    env.tx,
    sql`SELECT dedupe_key FROM planning.planning_exception
        WHERE exception_type = 'schedule_delay' AND status IN ('open', 'acknowledged') AND dedupe_key LIKE 'delay:%'`,
  );
  let resolved = 0;
  for (const x of open) {
    const orderId = x.dedupe_key.slice('delay:'.length);
    if (!byOrder.has(orderId))
      resolved += await resolveByKey(env, x.dedupe_key, 'Operation started or no longer scheduled');
  }
  return { raised, resolved };
}
