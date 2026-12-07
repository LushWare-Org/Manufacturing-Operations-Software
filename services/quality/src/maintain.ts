/**
 * Maintenance job of quality-service (plan §8.3): re-sends inventory instructions that got no
 * answer within the policy's retry interval and fails them after the policy's attempts. Runs every
 * QUALITY_JOB_INTERVAL_SECONDS (default 60), or once with `--once` (cron / Kubernetes job). Each
 * tenant runs in its own transaction; instructions are locked with SKIP LOCKED.
 */
import { sql } from 'drizzle-orm';
import { Database, stopSignal } from '@mom/service-kit';
import { retryInstructions } from './application/batches';
import { loadPolicy } from './application/common';
import { OutboxSink, systemEnv } from './application/events';
import { rows } from './infrastructure/sql';
import { qualitySettings } from './settings';

const settings = qualitySettings();
const db = Database.fromSettings(settings);
const once = process.argv.includes('--once');
const intervalMs = Number(process.env.QUALITY_JOB_INTERVAL_SECONDS ?? 60) * 1000;
const signal = stopSignal();

async function runOnce(now: Date) {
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

try {
  do {
    try {
      const result = await runOnce(new Date());
      console.log(`${settings.serviceName} maintenance`, JSON.stringify(result));
      if (once && result.failures > 0) process.exitCode = 1;
    } catch (error) {
      console.error('quality maintenance job failed', error);
      if (once) process.exitCode = 1;
    }
    if (!once) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, intervalMs);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  } while (!once && !signal.aborted);
} finally {
  await db.close();
}
