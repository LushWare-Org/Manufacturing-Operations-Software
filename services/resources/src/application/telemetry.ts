/**
 * Telemetry ingestion (plan §4.8, §5.5). Not a bus command: one transaction per batch,
 * idempotent per (sensor, recorded_at), partial acceptance with per-reading reasons.
 * Runs scoped to the integration's organization and plant.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import {
  MAX_TELEMETRY_BATCH,
  MEASUREMENT_TYPES,
  RUNNING_STATE_MAP,
  TelemetryReadingInput,
  type TelemetryBatch,
  type TelemetryResult,
} from '@mom/contracts';
import { AuthenticationRequired, DomainError, ValidationFailed, uuid7 } from '@mom/kernel';
import type { Actor, Database, Queryable } from '@mom/service-kit';
import { EventStream } from '../domain/machine';
import { breaches, peakOf, toSensorUnit } from '../domain/operations';
import { parseApiKey, secretMatches, type Integration, type Sensor } from '../domain/sensors';
import {
  IntegrationRepository,
  MachineRepository,
  MeterRepository,
  SensorRepository,
  ThresholdRepository,
} from '../infrastructure/machine-repositories';
import {
  connectivityEventTable,
  sensorReadingTable,
  violationTable,
} from '../infrastructure/machine-tables';
import { recordReading } from './machine-commands';
import { changeStatus, flushEvents, timeline } from './machine-ops';

export class RateLimited extends DomainError {
  static override readonly code = 'RATE_LIMITED';
  static override readonly status = 429;
}

export const PAST_LIMIT_MS = 7 * 86_400_000;
export const FUTURE_LIMIT_MS = 5 * 60_000;

type ReadingRow = typeof sensorReadingTable.$inferInsert;
interface Accepted {
  sensor: Sensor;
  row: ReadingRow;
}

/** Per-integration token bucket (20 requests/s, burst 40), in process. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly ratePerSecond = 20,
    private readonly burst = 40,
  ) {}

  take(key: string, nowMs: number): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: nowMs };
    b.tokens = Math.min(this.burst, b.tokens + ((nowMs - b.at) / 1000) * this.ratePerSecond);
    b.at = nowMs;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 10_000) this.buckets.clear();
    return ok;
  }
}

export class TelemetryIngestor {
  constructor(private readonly db: Database) {}

  /** Resolve `X-Api-Key` for the organization; constant-time secret comparison. */
  async authenticate(
    tenantId: string | undefined,
    apiKey: string | undefined,
  ): Promise<Integration> {
    const parsed = parseApiKey(apiKey);
    const invalid = () =>
      new AuthenticationRequired('Invalid API key', { code: 'INVALID_API_KEY' });
    if (!parsed || !tenantId || !/^[0-9a-f-]{36}$/i.test(tenantId)) throw invalid();
    const integration = await this.db.tenantTx(tenantId, async (tx) => {
      try {
        return await new IntegrationRepository(tx).get(parsed.id);
      } catch {
        return null;
      }
    });
    if (
      !integration ||
      integration.status !== 'active' ||
      !secretMatches(parsed.secret, integration.keyHash)
    ) {
      throw invalid();
    }
    return integration;
  }

  async ingest(
    integration: Integration,
    batch: TelemetryBatch,
    now: Date,
  ): Promise<TelemetryResult> {
    if (batch.readings.length > MAX_TELEMETRY_BATCH) {
      throw new ValidationFailed(`At most ${MAX_TELEMETRY_BATCH} readings per batch`, {
        code: 'BATCH_TOO_LARGE',
      });
    }
    const actor: Actor = {
      type: 'integration',
      id: integration.id,
      name: integration.code,
      onbehalfof: null,
    };
    const scope = {
      tenantId: integration.tenantId,
      userId: integration.id,
      siteIds: [integration.siteId],
    };
    return this.db.tenantTx(scope, async (tx) => {
      const rejected: TelemetryResult['rejected'] = [];
      const parsed: { index: number; r: z.output<typeof TelemetryReadingInput> }[] = [];
      batch.readings.forEach((raw, index) => {
        const result = TelemetryReadingInput.safeParse(raw);
        if (result.success) parsed.push({ index, r: result.data });
        else
          rejected.push({
            index,
            code: 'VALIDATION_FAILED',
            message: result.error.issues[0]?.message ?? 'Invalid reading',
          });
      });
      const healthKeys = (batch.health ?? []).map((h) => h.sensor);
      const sensors = await new SensorRepository(tx).forIngestion(integration.id, [
        ...new Set([...parsed.map((p) => p.r.sensor), ...healthKeys]),
      ]);
      const find = (key: string) =>
        sensors.find((s) => s.externalId === key) ??
        sensors.find((s) => s.sensorCode === key.toUpperCase());

      const accepted: Accepted[] = [];
      for (const { index, r } of parsed) {
        const reject = (code: string, message: string) => rejected.push({ index, code, message });
        const sensor = find(r.sensor);
        if (!sensor) {
          reject('SENSOR_NOT_FOUND', `Unknown sensor ${r.sensor}`);
          continue;
        }
        if (sensor.status !== 'active') {
          reject('SENSOR_INACTIVE', `Sensor ${r.sensor} is ${sensor.status}`);
          continue;
        }
        const at = new Date(r.recorded_at);
        if (
          at.getTime() > now.getTime() + FUTURE_LIMIT_MS ||
          at.getTime() < now.getTime() - PAST_LIMIT_MS
        ) {
          reject(
            'TIMESTAMP_OUT_OF_RANGE',
            'Readings must be within the last 7 days and at most 5 minutes ahead',
          );
          continue;
        }
        const def = MEASUREMENT_TYPES[sensor.measurementType];
        let numeric: string | null = null;
        let text: string | null = null;
        if (def.kind === 'numeric') {
          const n =
            typeof r.value === 'number'
              ? r.value
              : typeof r.value === 'string'
                ? Number(r.value)
                : NaN;
          if (!Number.isFinite(n) || (typeof r.value === 'string' && !r.value.trim())) {
            reject('VALUE_KIND_MISMATCH', `Sensor ${r.sensor} expects a number`);
            continue;
          }
          try {
            numeric = toSensorUnit(sensor.measurementType, sensor.unit, String(n), r.unit);
          } catch (error) {
            reject((error as DomainError).code ?? 'UNIT_INVALID', (error as Error).message);
            continue;
          }
        } else {
          text = String(r.value).trim().slice(0, 200);
        }
        accepted.push({
          sensor,
          row: {
            tenantId: integration.tenantId,
            siteId: sensor.siteId,
            sensorId: sensor.id,
            machineId: sensor.machineId,
            measurementType: sensor.measurementType,
            numericValue: numeric,
            textValue: text,
            unit: sensor.unit,
            quality: r.quality,
            recordedAt: at,
            receivedAt: now,
            integrationId: integration.id,
            sourceReference: r.message_id ?? null,
          },
        });
      }

      const inserted = accepted.length
        ? await tx
            .insert(sensorReadingTable)
            .values(accepted.map((a) => a.row))
            .onConflictDoNothing()
            .returning({
              sensorId: sensorReadingTable.sensorId,
              recordedAt: sensorReadingTable.recordedAt,
            })
        : [];
      const insertedKeys = new Set(
        inserted.map((i) => `${i.sensorId}|${i.recordedAt.toISOString()}`),
      );
      const fresh = accepted.filter((a) =>
        insertedKeys.has(`${a.sensor.id}|${a.row.recordedAt.toISOString()}`),
      );
      // De-duplicate within the batch (the first occurrence was inserted).
      const seen = new Set<string>();
      const unique = fresh.filter((a) => {
        const k = `${a.sensor.id}|${a.row.recordedAt.toISOString()}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });

      const streams: EventStream[] = [];
      const bySensor = new Map<string, Accepted[]>();
      for (const a of unique) bySensor.set(a.sensor.id, [...(bySensor.get(a.sensor.id) ?? []), a]);
      for (const sensor of sensors) {
        const readings = (bySensor.get(sensor.id) ?? []).sort(
          (x, y) => x.row.recordedAt.getTime() - y.row.recordedAt.getTime(),
        );
        const health = batch.health?.find((h) => find(h.sensor)?.id === sensor.id);
        if (!readings.length && !health) continue;
        const stream = EventStream.forSensor(sensor);
        streams.push(stream);
        if (health) sensor.healthStatus = health.health_status;
        if (readings.length) await this.applyReadings(tx, sensor, readings, stream, streams, now);
        await new SensorRepository(tx).saveTelemetry(sensor);
      }
      await new IntegrationRepository(tx).touchUsed(integration.id, now);
      await flushEvents(
        tx,
        this.db.platform,
        streams,
        { tenantId: integration.tenantId, actor },
        now,
      );
      return { accepted: unique.length, duplicates: accepted.length - unique.length, rejected };
    });
  }

  private async applyReadings(
    tx: Queryable,
    sensor: Sensor,
    readings: Accepted[],
    stream: EventStream,
    streams: EventStream[],
    now: Date,
  ): Promise<void> {
    const previousLatest = sensor.lastRecordedAt;
    const newer = readings.filter((r) => !previousLatest || r.row.recordedAt > previousLatest);
    const newest = newer.at(-1);
    sensor.lastSeenAt = now;
    if (newest) {
      sensor.lastRecordedAt = newest.row.recordedAt;
      sensor.lastNumericValue = newest.row.numericValue ?? null;
      sensor.lastTextValue = newest.row.textValue ?? null;
      sensor.lastQuality = newest.row.quality;
    }
    if (sensor.connectivity !== 'online') {
      const was = sensor.connectivity;
      sensor.connectivity = 'online';
      await tx.insert(connectivityEventTable).values({
        id: uuid7(),
        tenantId: sensor.tenantId,
        siteId: sensor.siteId,
        sensorId: sensor.id,
        machineId: sensor.machineId,
        connectivity: 'online',
        occurredAt: now,
        detail: was === 'stale' ? 'Readings resumed' : 'First readings received',
        createdAt: now,
      });
      if (was === 'stale')
        stream.emit('reconnected', now, { sensor_id: sensor.id, machine_id: sensor.machineId });
    }

    // Thresholds on good numeric readings, in time order (only readings newer than the latest).
    const good = newer.filter((r) => r.row.numericValue != null && r.row.quality === 'good');
    if (good.length) {
      const thresholds = await new ThresholdRepository(tx).forSensors([sensor.id], true);
      for (const t of thresholds) {
        const [open] = await tx
          .select()
          .from(violationTable)
          .where(and(eq(violationTable.thresholdId, t.id), isNull(violationTable.endedAt)))
          .limit(1);
        let current = open ?? null;
        for (const r of good) {
          const v = r.row.numericValue!;
          if (breaches(t, v)) {
            if (current) {
              current = {
                ...current,
                peakValue: peakOf(t.thresholdType, current.peakValue, v),
                lastValue: v,
              };
              await tx
                .update(violationTable)
                .set({ peakValue: current.peakValue, lastValue: v })
                .where(eq(violationTable.id, current.id));
            } else {
              const row = {
                id: uuid7(),
                tenantId: sensor.tenantId,
                siteId: sensor.siteId,
                sensorId: sensor.id,
                machineId: sensor.machineId,
                thresholdId: t.id,
                thresholdType: t.thresholdType,
                severity: t.severity,
                thresholdValue: t.value,
                startedAt: r.row.recordedAt,
                endedAt: null,
                firstValue: v,
                peakValue: v,
                lastValue: v,
                createdAt: now,
              };
              await tx.insert(violationTable).values(row);
              current = row;
              stream.emit('threshold_exceeded', r.row.recordedAt, {
                sensor_id: sensor.id,
                sensor_code: sensor.sensorCode,
                machine_id: sensor.machineId,
                measurement_type: sensor.measurementType,
                threshold_id: t.id,
                threshold_type: t.thresholdType,
                severity: t.severity,
                threshold_value: t.value,
                value: v,
                unit: sensor.unit,
                violation_id: row.id,
              });
              if (sensor.machineId) {
                const machine = await new MachineRepository(tx).get(sensor.machineId);
                await timeline(tx, {
                  machine,
                  type: 'sensor.threshold_exceeded',
                  source: 'sensor',
                  actorId: null,
                  at: r.row.recordedAt,
                  now,
                  summary: `${sensor.sensorCode}: ${v} ${sensor.unit ?? ''} ${t.thresholdType === 'max' ? 'above' : 'below'} ${t.severity} limit ${t.value}`,
                  details: {
                    sensor_id: sensor.id,
                    threshold_id: t.id,
                    violation_id: row.id,
                    value: v,
                  },
                });
              }
            }
          } else if (current) {
            await tx
              .update(violationTable)
              .set({ endedAt: r.row.recordedAt, lastValue: v })
              .where(eq(violationTable.id, current.id));
            stream.emit('threshold_cleared', r.row.recordedAt, {
              sensor_id: sensor.id,
              machine_id: sensor.machineId,
              threshold_id: t.id,
              violation_id: current.id,
              peak_value: current.peakValue,
              started_at: current.startedAt.toISOString(),
            });
            current = null;
          }
        }
      }
    }

    if (!sensor.machineId || !newest) return;
    // Running-state signals drive the status of machines in automatic mode (§4.4).
    if (sensor.measurementType === 'running_state' && newest.row.textValue) {
      const status = RUNNING_STATE_MAP[newest.row.textValue.toLowerCase()];
      if (status) {
        const machine = await new MachineRepository(tx).get(sensor.machineId, { forUpdate: true });
        const mstream = EventStream.forMachine(machine);
        streams.push(mstream);
        try {
          await changeStatus(
            tx,
            machine,
            mstream,
            {
              status,
              source: 'sensor',
              at: newest.row.recordedAt,
              actorId: null,
              sourceReference: `sensor:${sensor.sensorCode}`,
            },
            now,
          );
        } catch (error) {
          if (!(error instanceof DomainError)) throw error;
        }
      }
    }
    // Sensor-fed meters take the newest good numeric value.
    if (newest.row.numericValue != null && newest.row.quality === 'good') {
      const meters = await new MeterRepository(tx).bySensor([sensor.id]);
      for (const meter of meters) {
        try {
          await recordReading(
            { tx, now, actorId: null },
            { id: sensor.machineId, tenantId: sensor.tenantId, siteId: sensor.siteId },
            meter,
            {
              type: 'reading',
              value: newest.row.numericValue,
              at: newest.row.recordedAt,
              reason: null,
              source: 'sensor',
              sourceReference: `sensor:${sensor.sensorCode}`,
            },
          );
        } catch (error) {
          // A rejected meter value (decrease, impossible rate) never blocks telemetry.
          if (!(error instanceof DomainError)) throw error;
        }
      }
    }
  }
}
