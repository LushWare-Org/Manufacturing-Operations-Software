/**
 * Cost-performance maintenance (plan §6.3): idempotent jobs per organization, each subject in its
 * own tenant transaction so events go through the outbox exactly as a command's would.
 *  1. rolling performance: today's (and a not yet finalized yesterday's) machine-days are queued
 *     when their current result is older than REFRESH_MINUTES;
 *  2. the recalculation queue is drained (FOR UPDATE SKIP LOCKED, oldest due first); a failing
 *     subject is retried with backoff and does not block the others;
 *  3. once nothing is due any more, the insight detectors evaluate yesterday of every plant that
 *     has not been evaluated yet (application/insights.ts).
 */
import { sql } from 'drizzle-orm';
import type { Database } from '@mom/service-kit';
import { addDays } from '../domain/time';
import { day, one, rows, toDate } from '../infrastructure/sql';
import { enqueue, localDay } from './common';
import { OutboxSink, systemEnv, type Env } from './events';
import { detectDue } from './insights';
import { calculateMachineDay } from './machine-performance';
import { calculateOrder } from './order-costs';

const BATCH = Number(process.env.COST_PERFORMANCE_QUEUE_BATCH ?? 200);
const REFRESH_MINUTES = Number(process.env.COST_PERFORMANCE_REFRESH_MINUTES ?? 15);
const MAX_ATTEMPTS = 8;

export interface CostPerformanceMaintenanceResult {
  tenants: number;
  queued: number;
  processed: number;
  skipped: number;
  retried: number;
  failures: number;
  insights: number;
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

export async function runCostPerformanceMaintenance(
  db: Database,
  now: Date,
): Promise<CostPerformanceMaintenanceResult> {
  const result: CostPerformanceMaintenanceResult = {
    tenants: 0,
    queued: 0,
    processed: 0,
    skipped: 0,
    retried: 0,
    failures: 0,
    insights: 0,
  };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT tenant_id FROM cost_performance.site_ref
          UNION SELECT tenant_id FROM cost_performance.recalculation_request ORDER BY 1`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      result.failures += 1;
      console.error(`cost-performance maintenance failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

export async function maintainTenant(
  db: Database,
  tenantId: string,
  now: Date,
  result: CostPerformanceMaintenanceResult,
) {
  result.queued += await step(db, tenantId, now, (env) => queueRolling(env));
  await drainQueue(db, tenantId, now, result);
  const due = await step(db, tenantId, now, (env) =>
    one(
      env.tx,
      sql`SELECT 1 FROM cost_performance.recalculation_request WHERE not_before <= ${now} LIMIT 1`,
    ),
  );
  if (!due) result.insights += await step(db, tenantId, now, (env) => detectDue(env));
}

/** Today's and yesterday's machine-days of machines with status data, when stale. */
async function queueRolling(env: Env): Promise<number> {
  const machines = await rows<{ id: string; site_id: string; time_zone: string | null }>(
    env.tx,
    sql`SELECT m.id, m.site_id, s.time_zone FROM cost_performance.machine_ref m
        LEFT JOIN cost_performance.site_ref s ON s.id = m.site_id
        WHERE m.lifecycle_status NOT IN ('retired', 'disposed')
          AND EXISTS (SELECT 1 FROM cost_performance.machine_status_point p WHERE p.machine_id = m.id)`,
  );
  let queued = 0;
  const staleBefore = new Date(env.now.getTime() - REFRESH_MINUTES * 60_000);
  for (const m of machines) {
    const today = localDay(env.now, m.time_zone ?? 'UTC');
    for (const d of [addDays(today, -1), today]) {
      const current = await one<{ calculated_at: unknown; bucket_end: unknown }>(
        env.tx,
        sql`SELECT calculated_at, bucket_end FROM cost_performance.machine_period_result
             WHERE machine_id = ${m.id} AND bucket = 'day' AND is_current AND bucket_label = ${d}`,
      );
      const finalized = current && toDate(current.calculated_at) >= toDate(current.bucket_end);
      if (finalized) continue;
      if (current && toDate(current.calculated_at) > staleBefore) continue;
      await enqueue(env, 'machine_day', m.id, 'rolling performance', { day: d, siteId: m.site_id });
      queued += 1;
    }
  }
  return queued;
}

/** The database's own message first (drizzle wraps it in "Failed query: …"). */
function errorText(error: unknown): string {
  const e = error as { message?: string; cause?: { message?: string } } | null;
  const cause = e?.cause?.message;
  return cause ? `${cause} — ${e?.message ?? ''}` : String(e?.message ?? error);
}

interface Request {
  id: string;
  subject_type: 'production_order' | 'machine_day';
  subject_id: string;
  day: unknown;
  reason: string;
  attempts: number;
}

async function drainQueue(
  db: Database,
  tenantId: string,
  now: Date,
  result: CostPerformanceMaintenanceResult,
) {
  for (let n = 0; n < BATCH; n += 1) {
    let claimed: Request | null = null;
    try {
      const done = await step(db, tenantId, now, async (env) => {
        claimed = await one<Request>(
          env.tx,
          sql`SELECT id, subject_type, subject_id, day, reason, attempts FROM cost_performance.recalculation_request
               WHERE not_before <= ${now} ORDER BY not_before, requested_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
        );
        if (!claimed) return null;
        const r = claimed as Request;
        const outcome =
          r.subject_type === 'production_order'
            ? await calculateOrder(env, r.subject_id, { reason: `event: ${r.reason}` })
            : await calculateMachineDay(env, r.subject_id, day(r.day), {
                reason: `event: ${r.reason}`,
              });
        await env.tx.execute(
          sql`DELETE FROM cost_performance.recalculation_request WHERE id = ${r.id}`,
        );
        return outcome;
      });
      if (done === null) return;
      if (done.ok) result.processed += 1;
      else result.skipped += 1;
    } catch (error) {
      const r = claimed as Request | null;
      if (!r) throw error;
      // record the failure in its own transaction and retry later with backoff
      result.retried += 1;
      const attempts = r.attempts + 1;
      await step(db, tenantId, now, (env) =>
        attempts >= MAX_ATTEMPTS
          ? env.tx.execute(
              sql`DELETE FROM cost_performance.recalculation_request WHERE id = ${r.id}`,
            )
          : env.tx.execute(sql`
              UPDATE cost_performance.recalculation_request SET attempts = ${attempts},
                last_error = ${errorText(error).slice(0, 1000)},
                not_before = ${new Date(now.getTime() + Math.min(3600, 2 ** attempts * 15) * 1000)}
              WHERE id = ${r.id}`),
      );
      if (attempts >= MAX_ATTEMPTS) {
        result.failures += 1;
        console.error(`cost-performance: giving up on ${r.subject_type} ${r.subject_id}`, error);
      }
    }
  }
}
