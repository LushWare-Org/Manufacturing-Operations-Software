/**
 * Durable timers (plan §6.5): task due dates, reminders, wait nodes, exception SLAs and change
 * execution reconciliation are rows in workflow_job, written in the same transaction as the
 * state they belong to; the maintenance process claims due rows with SKIP LOCKED.
 */
import { sql } from 'drizzle-orm';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import type { Env } from './events';

export type JobType =
  | 'task_due'
  | 'task_reminder'
  | 'wait_timer'
  | 'exception_sla'
  | 'instance_retry'
  | 'change_reconcile';

export async function schedule(
  env: Env,
  type: JobType,
  targetId: string,
  runAt: Date,
  payload: Record<string, unknown>,
  dedupeKey: string,
): Promise<void> {
  await env.tx.execute(sql`
    INSERT INTO workflow.workflow_job (id, tenant_id, job_type, target_id, run_at, status, attempts, payload,
      dedupe_key, created_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${type}, ${targetId}, ${runAt}, 'pending', 0,
      ${JSON.stringify(payload)}::jsonb, ${dedupeKey.slice(0, 200)}, ${env.now})
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`);
}

/** Cancel pending jobs of a target (optionally of some types). */
export async function cancelJobs(
  db: Queryable,
  targetId: string,
  types?: readonly JobType[],
): Promise<void> {
  await db.execute(sql`
    UPDATE workflow.workflow_job SET status = 'cancelled', completed_at = now()
    WHERE target_id = ${targetId} AND status = 'pending'
      ${
        types
          ? sql`AND job_type IN (${sql.join(
              types.map((t) => sql`${t}`),
              sql`, `,
            )})`
          : sql``
      }`);
}
