/**
 * Maintenance job of quality-service (plan §8.3): re-sends inventory instructions that got no
 * answer within the policy's retry interval and fails them after the policy's attempts. Runs every
 * QUALITY_JOB_INTERVAL_SECONDS (default 60), or once (`node dist/maintain.js --once`: cron /
 * Kubernetes job). Each tenant runs in its own transaction; instructions are locked with SKIP LOCKED.
 */
import { sql } from 'drizzle-orm';
import type { Database, MaintenanceJob } from '@mom/service-kit';
import { retryInstructions } from './application/batches';
import { loadPolicy } from './application/common';
import { OutboxSink, systemEnv } from './application/events';
import { rows } from './infrastructure/sql';

export async function retryPendingInstructions(db: Database, now: Date) {
  const result = { tenants: 0, resent: 0, failed: 0, failures: 0 };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT DISTINCT tenant_id FROM quality.batch_decision WHERE instruction_status = 'pending'`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await db.tenantTx(tenantId, async (tx) => {
        const outbox = new OutboxSink();
        const policy = await loadPolicy(tx);
        const r = await retryInstructions(systemEnv(tx, tenantId, now, outbox.sink), policy);
        result.resent += r.resent;
        result.failed += r.failed;
        await outbox.flush(tx, db, { tenantId }, now);
      });
    } catch (error) {
      result.failures += 1;
      console.error(`quality instruction retry failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

export const MAINTENANCE_JOB: MaintenanceJob = {
  label: 'maintenance',
  intervalEnv: 'QUALITY_JOB_INTERVAL_SECONDS',
  defaultIntervalSeconds: 60,
  run: retryPendingInstructions,
};
