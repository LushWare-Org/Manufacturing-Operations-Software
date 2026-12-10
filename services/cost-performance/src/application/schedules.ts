/**
 * Published production schedules (planning) as the planned production time of the "schedule" basis
 * (plan §4.3). A published version replaces the schedule's operations as a whole; a release
 * (archived / cancelled) removes them and marks the header, so an older version delivered late
 * cannot bring the schedule back. When the policy uses the schedule basis, the plant's machine-days
 * in the changed horizon are queued for recalculation.
 */
import { sql } from 'drizzle-orm';
import { ScheduleReleasedData, SchedulePublishedData, type CloudEvent } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import type { ScheduledOperation } from '../domain/schedule';
import { one, rows, toDate, uuidArray } from '../infrastructure/sql';
import { enqueueMachineDays, loadPolicy } from './common';
import type { Env } from './events';

interface Horizon {
  site_id: string;
  horizon_start: unknown;
  horizon_end: unknown;
}

async function horizonOf(env: Env, scheduleId: string): Promise<Horizon | null> {
  return one<Horizon>(
    env.tx,
    sql`SELECT site_id, horizon_start, horizon_end FROM cost_performance.schedule_ref WHERE id = ${scheduleId}`,
  );
}

/** Queue every machine of the plant over [from, to) when the schedule basis is in use. */
async function queuePlant(env: Env, siteId: string, from: Date, to: Date, reason: string) {
  if ((await loadPolicy(env.tx)).planned_time_basis !== 'schedule') return;
  const machines = await rows<{ id: string }>(
    env.tx,
    sql`SELECT id FROM cost_performance.machine_ref WHERE site_id = ${siteId} AND lifecycle_status NOT IN ('retired', 'disposed')`,
  );
  for (const m of machines) await enqueueMachineDays(env, m.id, from, to, reason);
}

export async function onSchedulePublished(env: Env, event: CloudEvent): Promise<void> {
  const d = SchedulePublishedData.parse(event.data);
  const when = new Date(event.time);
  const current = await one<{ version_no: number; released_at: unknown }>(
    env.tx,
    sql`SELECT version_no, released_at FROM cost_performance.schedule_ref WHERE id = ${d.schedule_id} FOR UPDATE`,
  );
  if (current && (current.version_no > d.version_no || current.released_at !== null)) return;
  const before = await horizonOf(env, d.schedule_id);
  const starts = d.operations.map((o) => Date.parse(o.start_at));
  const ends = d.operations.map((o) => Date.parse(o.end_at));
  const start = new Date(starts.length ? Math.min(...starts) : when.getTime());
  const end = new Date(ends.length ? Math.max(...ends) : when.getTime());
  await env.tx.execute(sql`
    INSERT INTO cost_performance.schedule_ref (id, tenant_id, site_id, schedule_number, version_id, version_no,
      horizon_start, horizon_end, operations, published_at, released_at, synced_at)
    VALUES (${d.schedule_id}, ${env.tenantId}, ${d.site_id}, ${d.schedule_number}, ${d.version_id}, ${d.version_no},
      ${start}, ${end}, ${d.operations.length}, ${when}, NULL, ${env.now})
    ON CONFLICT (id) DO UPDATE SET version_id = excluded.version_id, version_no = excluded.version_no,
      horizon_start = excluded.horizon_start, horizon_end = excluded.horizon_end,
      operations = excluded.operations, published_at = excluded.published_at, synced_at = excluded.synced_at`);
  await env.tx.execute(
    sql`DELETE FROM cost_performance.schedule_operation_ref WHERE schedule_id = ${d.schedule_id}`,
  );
  for (const o of d.operations) {
    if (Date.parse(o.end_at) <= Date.parse(o.start_at)) continue;
    await env.tx.execute(sql`
      INSERT INTO cost_performance.schedule_operation_ref (id, tenant_id, site_id, schedule_id, version_id,
        production_order_id, order_number, operation_code, work_center_id, resource_type, resource_id,
        start_at, end_at, quantity)
      VALUES (${o.scheduled_operation_id}, ${env.tenantId}, ${d.site_id}, ${d.schedule_id}, ${d.version_id},
        ${o.production_order_id}, ${o.order_number.slice(0, 40)}, ${o.operation_code?.slice(0, 40) ?? null},
        ${o.work_center_id}, ${o.resource_type}, ${o.resource_id}, ${new Date(o.start_at)},
        ${new Date(o.end_at)}, ${o.quantity})
      ON CONFLICT (id) DO UPDATE SET schedule_id = excluded.schedule_id, version_id = excluded.version_id,
        work_center_id = excluded.work_center_id, resource_type = excluded.resource_type,
        resource_id = excluded.resource_id, start_at = excluded.start_at, end_at = excluded.end_at,
        quantity = excluded.quantity`);
  }
  const from = before ? Math.min(toDate(before.horizon_start).getTime(), start.getTime()) : start;
  const to = before ? Math.max(toDate(before.horizon_end).getTime(), end.getTime()) : end;
  await queuePlant(env, d.site_id, new Date(from), new Date(to), 'schedule published');
}

export async function onScheduleReleased(env: Env, event: CloudEvent): Promise<void> {
  const d = ScheduleReleasedData.parse(event.data);
  const before = await horizonOf(env, d.schedule_id);
  if (!before) return;
  await env.tx.execute(
    sql`DELETE FROM cost_performance.schedule_operation_ref WHERE schedule_id = ${d.schedule_id}`,
  );
  await env.tx.execute(sql`
    UPDATE cost_performance.schedule_ref SET released_at = ${new Date(event.time)}, operations = 0,
      synced_at = ${env.now}
     WHERE id = ${d.schedule_id}`);
  await queuePlant(
    env,
    before.site_id,
    toDate(before.horizon_start),
    toDate(before.horizon_end),
    `schedule ${d.status}`,
  );
}

/**
 * The plant's published schedule over [from, to): whether any schedule covers the window, and the
 * operations on the given resources or work center.
 */
export async function scheduleWindow(
  db: Queryable,
  siteId: string,
  resources: { machineId: string; workstationIds: readonly string[]; workCenterId: string | null },
  from: number,
  to: number,
): Promise<{ covered: boolean; operations: ScheduledOperation[]; schedules: string[] }> {
  const headers = await rows<{ schedule_number: string; version_no: number }>(
    db,
    sql`SELECT schedule_number, version_no FROM cost_performance.schedule_ref
         WHERE site_id = ${siteId} AND released_at IS NULL
           AND horizon_start < ${new Date(to)} AND horizon_end > ${new Date(from)}
         ORDER BY schedule_number`,
  );
  if (headers.length === 0) return { covered: false, operations: [], schedules: [] };
  const ids = [resources.machineId, ...resources.workstationIds];
  const list = await rows<{
    resource_type: string | null;
    resource_id: string | null;
    work_center_id: string | null;
    start_at: unknown;
    end_at: unknown;
  }>(
    db,
    sql`SELECT o.resource_type, o.resource_id, o.work_center_id, o.start_at, o.end_at
          FROM cost_performance.schedule_operation_ref o
          JOIN cost_performance.schedule_ref s ON s.id = o.schedule_id AND s.released_at IS NULL
         WHERE o.site_id = ${siteId} AND o.start_at < ${new Date(to)} AND o.end_at > ${new Date(from)}
           AND (o.resource_id = ANY(${uuidArray(ids)})
             OR (${resources.workCenterId}::uuid IS NOT NULL AND o.work_center_id = ${resources.workCenterId}::uuid))`,
  );
  return {
    covered: true,
    schedules: headers.map((h) => `${h.schedule_number} v${h.version_no}`),
    operations: list.map((o) => ({
      resourceType: o.resource_type,
      resourceId: o.resource_id,
      workCenterId: o.work_center_id,
      start: toDate(o.start_at).getTime(),
      end: toDate(o.end_at).getTime(),
    })),
  };
}
