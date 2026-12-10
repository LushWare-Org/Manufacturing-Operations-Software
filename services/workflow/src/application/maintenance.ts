/**
 * Workflow maintenance (plan §6.5): every minute, per organization, claim the due durable jobs
 * (SKIP LOCKED, with a lease so a crashed run is picked up again) and run each in its own tenant
 * transaction, events going through the outbox like a command's. A failing job is retried with
 * backoff and marked failed after MAX_ATTEMPTS; one organization's failure never blocks another.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '@mom/service-kit';
import { one, rows } from '../infrastructure/sql';
import { reconcileChange } from './changes';
import { ensureDefaults } from './defaults';
import { resumeWait } from './engine';
import { escalateException, escalateTask, remindTask } from './escalations';
import { OutboxSink, systemEnv, type Env } from './events';
import type { JobType } from './jobs';

const BATCH = 100;
const LEASE_MINUTES = 5;
const MAX_ATTEMPTS = 5;

export interface WorkflowMaintenanceResult {
  tenants: number;
  jobs: number;
  failures: number;
  outcomes: Record<string, number>;
}

interface JobRow {
  id: string;
  tenant_id: string;
  job_type: JobType;
  target_id: string;
  attempts: number;
  payload: Record<string, unknown>;
}

export async function runJob(env: Env, job: JobRow): Promise<string> {
  const level = Number(job.payload.level ?? 1);
  switch (job.job_type) {
    case 'task_due':
      return escalateTask(env, job.target_id, level);
    case 'task_reminder':
      return remindTask(env, job.target_id);
    case 'wait_timer':
      return (await resumeWait(env, job.target_id)) ? 'resumed' : 'settled';
    case 'exception_sla':
      return escalateException(env, job.target_id, level);
    case 'change_reconcile':
      return reconcileChange(env, job.target_id, Number(job.payload.attempt ?? 0));
    case 'instance_retry':
      return 'skipped';
  }
}

export async function runWorkflowMaintenance(
  db: Database,
  now: Date,
): Promise<WorkflowMaintenanceResult> {
  const result: WorkflowMaintenanceResult = { tenants: 0, jobs: 0, failures: 0, outcomes: {} };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT tenant_id FROM workflow.site_ref UNION SELECT tenant_id FROM workflow.workflow_job WHERE status = 'pending' ORDER BY 1`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      result.failures += 1;
      console.error(`workflow maintenance failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

export async function maintainTenant(
  db: Database,
  tenantId: string,
  now: Date,
  result: WorkflowMaintenanceResult,
) {
  await db.tenantTx(tenantId, (tx) => ensureDefaults(tx, tenantId, now));
  const claimed = await db.tenantTx(tenantId, (tx) =>
    rows<JobRow>(
      tx,
      sql`UPDATE workflow.workflow_job SET locked_until = ${new Date(now.getTime() + LEASE_MINUTES * 60_000)},
            attempts = attempts + 1
          WHERE id IN (SELECT id FROM workflow.workflow_job
                       WHERE status = 'pending' AND run_at <= ${now} AND (locked_until IS NULL OR locked_until < ${now})
                       ORDER BY run_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED)
          RETURNING id, tenant_id, job_type, target_id, attempts, payload`,
    ),
  );
  for (const job of claimed) {
    result.jobs += 1;
    try {
      const outcome = await db.tenantTx(tenantId, async (tx) => {
        const live = await one(
          tx,
          sql`SELECT 1 FROM workflow.workflow_job WHERE id = ${job.id} AND status = 'pending' FOR UPDATE`,
        );
        if (!live) return 'cancelled';
        const outbox = new OutboxSink();
        const out = await runJob(systemEnv(tx, tenantId, now, outbox.sink), job);
        await tx.execute(sql`
          UPDATE workflow.workflow_job SET status = 'done', completed_at = ${now}, locked_until = NULL, last_error = NULL
          WHERE id = ${job.id}`);
        await outbox.flush(tx, db, { tenantId }, now);
        return out;
      });
      result.outcomes[`${job.job_type}:${outcome}`] =
        (result.outcomes[`${job.job_type}:${outcome}`] ?? 0) + 1;
    } catch (error) {
      result.failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      const failed = job.attempts >= MAX_ATTEMPTS;
      // retry later with backoff (2, 4, 8 … minutes), or give up
      await db.tenantTx(tenantId, (tx) =>
        tx.execute(sql`
          UPDATE workflow.workflow_job SET last_error = ${message.slice(0, 2000)}, locked_until = NULL,
            status = ${failed ? 'failed' : 'pending'},
            run_at = ${new Date(now.getTime() + 2 ** job.attempts * 60_000)}
          WHERE id = ${job.id}`),
      );
      console.error(
        `workflow job ${job.job_type} ${job.id} failed (attempt ${job.attempts})`,
        error,
      );
    }
  }
}
