/**
 * Telemetry maintenance (plan §3.9, §4.4 rule 6): monthly partitions, hourly roll-ups,
 * retention and stale-sensor detection. Idempotent; run every few minutes.
 *
 * Partition and roll-up work runs as the system role (cross-tenant, owner-defined
 * functions); stale detection runs per organization in tenant transactions so it
 * writes events and timeline entries exactly like a command would.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { DomainError, uuid7 } from '@mom/kernel';
import type { Database } from '@mom/service-kit';
import { EventStream } from '../domain/machine';
import { Sensor } from '../domain/sensors';
import { MachineRepository, SensorRepository } from '../infrastructure/machine-repositories';
import { connectivityEventTable, sensorTable } from '../infrastructure/machine-tables';
import { SYSTEM_ACTOR, changeStatus, flushEvents, timeline } from './machine-ops';

export const RAW_RETENTION_DAYS = 90;
export const HOURLY_RETENTION_DAYS = 730;

export interface MaintenanceResult {
  partitionsCreated: number;
  partitionsDropped: number;
  bucketsUpserted: number;
  hourlyDeleted: number;
  sensorsMarkedStale: number;
  machinesUnknown: number;
}

export async function runTelemetryMaintenance(
  db: Database,
  now: Date,
  options: { rollupHours?: number } = {},
): Promise<MaintenanceResult> {
  const hours = options.rollupHours ?? 3;
  const result: MaintenanceResult = {
    partitionsCreated: 0,
    partitionsDropped: 0,
    bucketsUpserted: 0,
    hourlyDeleted: 0,
    sensorsMarkedStale: 0,
    machinesUnknown: 0,
  };
  const iso = now.toISOString();
  await db.systemTx(async (tx) => {
    const created = await tx.execute<{ n: number }>(
      sql`SELECT resources.ensure_sensor_reading_partitions((${iso}::timestamptz - interval '1 month')::date, 4) AS n`,
    );
    result.partitionsCreated = Number(created.rows[0]?.n ?? 0);
    const dropped = await tx.execute<{ n: number }>(
      sql`SELECT resources.drop_sensor_reading_partitions((${iso}::timestamptz - make_interval(days => ${RAW_RETENTION_DAYS}))::date) AS n`,
    );
    result.partitionsDropped = Number(dropped.rows[0]?.n ?? 0);
    // Re-aggregate the last few complete hours (late readings are folded in on the next run).
    const upserted = await tx.execute(sql`
      INSERT INTO resources.machine_sensor_reading_hourly
        (tenant_id, site_id, sensor_id, machine_id, bucket_start, reading_count, min_value, max_value,
         avg_value, sum_value, last_value, last_recorded_at)
      SELECT tenant_id, site_id, sensor_id,
             (array_agg(machine_id ORDER BY recorded_at DESC))[1],
             date_trunc('hour', recorded_at), count(*),
             min(numeric_value), max(numeric_value), round(avg(numeric_value), 6), sum(numeric_value),
             (array_agg(numeric_value ORDER BY recorded_at DESC))[1], max(recorded_at)
        FROM resources.machine_sensor_reading
       WHERE recorded_at >= date_trunc('hour', ${iso}::timestamptz) - make_interval(hours => ${hours})
         AND recorded_at < date_trunc('hour', ${iso}::timestamptz)
         AND numeric_value IS NOT NULL
       GROUP BY tenant_id, site_id, sensor_id, date_trunc('hour', recorded_at)
      ON CONFLICT (sensor_id, bucket_start) DO UPDATE SET
        reading_count = excluded.reading_count, min_value = excluded.min_value,
        max_value = excluded.max_value, avg_value = excluded.avg_value, sum_value = excluded.sum_value,
        last_value = excluded.last_value, last_recorded_at = excluded.last_recorded_at,
        machine_id = excluded.machine_id`);
    result.bucketsUpserted = upserted.rowCount ?? 0;
    const deleted = await tx.execute(sql`
      DELETE FROM resources.machine_sensor_reading_hourly
       WHERE bucket_start < ${iso}::timestamptz - make_interval(days => ${HOURLY_RETENTION_DAYS})`);
    result.hourlyDeleted = deleted.rowCount ?? 0;
  });

  // Stale sensors, grouped by organization.
  const stale = await db.systemTx((tx) =>
    tx
      .select({ id: sensorTable.id, tenantId: sensorTable.tenantId })
      .from(sensorTable)
      .where(
        and(
          eq(sensorTable.status, 'active'),
          sql`${sensorTable.connectivity} <> 'stale'`,
          sql`coalesce(${sensorTable.lastSeenAt}, ${sensorTable.installedAt}, ${sensorTable.createdAt})
                < ${iso}::timestamptz - make_interval(secs => ${sensorTable.staleAfterSeconds})`,
        ),
      ),
  );
  const byTenant = new Map<string, string[]>();
  for (const s of stale) byTenant.set(s.tenantId, [...(byTenant.get(s.tenantId) ?? []), s.id]);
  for (const [tenantId, ids] of byTenant) {
    await db.tenantTx(tenantId, async (tx) => {
      const rows = await tx
        .select()
        .from(sensorTable)
        .where(inArray(sensorTable.id, ids))
        .orderBy(sensorTable.id)
        .for('update');
      const streams: EventStream[] = [];
      for (const sensor of rows.map((r) => Sensor.rehydrate(r))) {
        if (!sensor.isStale(now) || sensor.connectivity === 'stale') continue;
        sensor.connectivity = 'stale';
        await new SensorRepository(tx).saveTelemetry(sensor);
        await tx.insert(connectivityEventTable).values({
          id: uuid7(),
          tenantId,
          siteId: sensor.siteId,
          sensorId: sensor.id,
          machineId: sensor.machineId,
          connectivity: 'stale',
          occurredAt: now,
          detail: `No data since ${sensor.lastSeenAt?.toISOString() ?? 'installation'}`,
          createdAt: now,
        });
        const stream = EventStream.forSensor(sensor);
        streams.push(stream);
        stream.emit('disconnected', now, {
          sensor_id: sensor.id,
          sensor_code: sensor.sensorCode,
          machine_id: sensor.machineId,
          last_seen_at: sensor.lastSeenAt?.toISOString() ?? null,
        });
        result.sensorsMarkedStale += 1;
        if (!sensor.machineId) continue;
        const machine = await new MachineRepository(tx).get(sensor.machineId, { forUpdate: true });
        await timeline(tx, {
          machine,
          type: 'sensor.disconnected',
          summary: `Sensor ${sensor.sensorCode} stopped reporting`,
          details: { sensor_id: sensor.id },
          source: 'system',
          actorId: null,
          at: now,
          now,
        });
        if (
          sensor.measurementType === 'running_state' &&
          machine.statusMode === 'automatic' &&
          machine.isOperational
        ) {
          const mstream = EventStream.forMachine(machine);
          streams.push(mstream);
          try {
            const { outcome } = await changeStatus(
              tx,
              machine,
              mstream,
              {
                status: 'unknown',
                source: 'system',
                at: now,
                actorId: null,
                reason: `Running-state sensor ${sensor.sensorCode} is stale`,
              },
              now,
            );
            if (outcome === 'changed') result.machinesUnknown += 1;
          } catch (error) {
            if (!(error instanceof DomainError)) throw error;
          }
        }
      }
      await flushEvents(tx, db.platform, streams, { tenantId, actor: SYSTEM_ACTOR }, now);
    });
  }
  return result;
}
