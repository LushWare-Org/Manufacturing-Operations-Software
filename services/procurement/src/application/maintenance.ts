/**
 * Procurement maintenance (plan §8.4): idempotent jobs run every few minutes, per organization,
 * each in its own tenant transaction so events go through the outbox exactly as a command's would:
 *  1. re-send unanswered goods receipt posting / reversal instructions; give up after the limit;
 *  2. escalate approvals past their due time;
 *  3. close RFQs whose response deadline passed;
 *  4. flag deliveries that are late against their expected arrival;
 *  5. expire supplier certifications past their expiry date;
 *  6. publish changed purchase-order supply for planning (supply feed).
 */
import { sql } from 'drizzle-orm';
import type { Database } from '@mom/service-kit';
import { rows } from '../infrastructure/sql';
import { escalateOverdue } from './approvals';
import { flagDelayedDeliveries } from './deliveries';
import { OutboxSink, systemEnv, type Env } from './events';
import { retryPostings } from './receipts';
import { closeDueRfqs } from './sourcing';
import { expireCertifications } from './suppliers';
import { publishSupply } from './supply-feed';

export interface ProcurementMaintenanceResult {
  tenants: number;
  postingsResent: number;
  approvalsEscalated: number;
  rfqsClosed: number;
  deliveriesDelayed: number;
  certificationsExpired: number;
  supplyPublished: number;
  failures: number;
}

export async function runProcurementMaintenance(
  db: Database,
  now: Date,
): Promise<ProcurementMaintenanceResult> {
  const result: ProcurementMaintenanceResult = {
    tenants: 0,
    postingsResent: 0,
    approvalsEscalated: 0,
    rfqsClosed: 0,
    deliveriesDelayed: 0,
    certificationsExpired: 0,
    supplyPublished: 0,
    failures: 0,
  };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT tenant_id FROM procurement.site_ref UNION SELECT tenant_id FROM procurement.supplier ORDER BY 1`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      // One organization's failure must not block the others; the next run retries.
      result.failures += 1;
      console.error(`procurement maintenance failed for tenant ${tenantId}`, error);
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
  result: ProcurementMaintenanceResult,
) {
  result.postingsResent += await step(db, tenantId, now, retryPostings);
  result.approvalsEscalated += await step(db, tenantId, now, escalateOverdue);
  result.rfqsClosed += Number((await step(db, tenantId, now, closeDueRfqs)) ?? 0);
  result.deliveriesDelayed += Number((await step(db, tenantId, now, flagDelayedDeliveries)) ?? 0);
  result.certificationsExpired += Number(
    (await step(db, tenantId, now, (env) =>
      expireCertifications(env, now.toISOString().slice(0, 10)),
    )) ?? 0,
  );
  result.supplyPublished += await step(db, tenantId, now, publishSupply);
}
