/**
 * Shared application operations: equipment timeline entries, the operational-status
 * engine (§4.4) and outbox flushing for paths that are not bus commands (ingestion,
 * consumers, jobs).
 */
import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import {
  DOWNTIME_STATUSES,
  type MachineEventSource,
  type OperationalStatus,
  type StatusOutcome,
  type StatusSource,
} from '@mom/contracts';
import { uuid7, type AggregateRoot } from '@mom/kernel';
import {
  appendToOutbox,
  wrapEvent,
  type Actor,
  type PlatformTables,
  type Queryable,
} from '@mom/service-kit';
import { EventStream, type Machine } from '../domain/machine';
import { decideStatus, type OpenInterval } from '../domain/operations';
import {
  availabilityPeriodTable,
  downtimeReasonTable,
  machineEventTable,
  stateIntervalTable,
} from '../infrastructure/machine-tables';
import { MachineRepository } from '../infrastructure/machine-repositories';

// -- timeline (§4.10) ------------------------------------------------------------------------------
export interface TimelineEntry {
  machine: { id: string; tenantId: string; siteId: string };
  type: string;
  summary: string;
  details?: Record<string, unknown>;
  source: MachineEventSource;
  sourceReference?: string | null;
  actorId: string | null;
  at: Date;
  now: Date;
  isCorrection?: boolean;
  correctsEventId?: string | null;
}

export async function timeline(db: Queryable, e: TimelineEntry): Promise<string> {
  const id = uuid7();
  await db.insert(machineEventTable).values({
    id,
    tenantId: e.machine.tenantId,
    siteId: e.machine.siteId,
    machineId: e.machine.id,
    eventType: e.type,
    occurredAt: e.at,
    sourceType: e.source,
    sourceReference: e.sourceReference ?? null,
    summary: e.summary.slice(0, 500),
    details: JSON.parse(JSON.stringify(e.details ?? {})) as Record<string, unknown>,
    isCorrection: e.isCorrection ?? false,
    correctsEventId: e.correctsEventId ?? null,
    recordedBy: e.actorId,
    createdAt: e.now,
  });
  return id;
}

export const eventSourceOf = (s: StatusSource): MachineEventSource => (s === 'manual' ? 'user' : s);

// -- outbox for non-command paths ------------------------------------------------------------------
export async function flushEvents(
  db: Queryable,
  platform: PlatformTables,
  aggregates: AggregateRoot[],
  options: { tenantId: string; actor: Actor; correlationId?: string },
  now: Date,
): Promise<void> {
  const commandId = uuid7();
  const envelopes = aggregates.flatMap((a) =>
    a.pullEvents().map((e) =>
      wrapEvent(e, {
        tenantId: options.tenantId,
        commandId,
        correlationId: options.correlationId ?? commandId,
        actor: options.actor,
      }),
    ),
  );
  await appendToOutbox(db, platform, envelopes, now);
}

export const SYSTEM_ACTOR: Actor = {
  type: 'system',
  id: '00000000-0000-0000-0000-000000000000',
  name: 'resources-service',
  onbehalfof: null,
};

// -- status engine (§4.4) --------------------------------------------------------------------------
export interface StatusChange {
  status: OperationalStatus;
  source: StatusSource;
  at: Date;
  reasonCodeId?: string | null;
  reason?: string | null;
  sourceReference?: string | null;
  actorId: string | null;
}

export type IntervalRow = typeof stateIntervalTable.$inferSelect;

export async function openInterval(db: Queryable, machineId: string): Promise<IntervalRow | null> {
  const [row] = await db
    .select()
    .from(stateIntervalTable)
    .where(and(eq(stateIntervalTable.machineId, machineId), isNull(stateIntervalTable.endedAt)))
    .limit(1);
  return row ?? null;
}

async function affectedReservations(db: Queryable, machineId: string, at: Date) {
  return db
    .select({
      id: availabilityPeriodTable.id,
      type: availabilityPeriodTable.availabilityType,
      source_type: availabilityPeriodTable.sourceType,
      source_reference: availabilityPeriodTable.sourceReference,
      end_at: availabilityPeriodTable.endAt,
    })
    .from(availabilityPeriodTable)
    .where(
      and(
        eq(availabilityPeriodTable.machineId, machineId),
        eq(availabilityPeriodTable.status, 'active'),
        eq(availabilityPeriodTable.availabilityType, 'reserved'),
        lt(
          availabilityPeriodTable.startAt,
          sql`${at.toISOString()}::timestamptz + interval '1 day'`,
        ),
        gt(availabilityPeriodTable.endAt, at),
      ),
    );
}

/**
 * Apply a status change to a machine whose row is locked by the caller. Writes the
 * interval, the cached status, events on `stream` and (for people, maintenance,
 * the system and downtime) a timeline entry.
 */
export async function changeStatus(
  db: Queryable,
  machine: Machine,
  stream: EventStream,
  change: StatusChange,
  now: Date,
): Promise<{ outcome: StatusOutcome; interval: IntervalRow | null }> {
  const open = await openInterval(db, machine.id);
  const openFacts: OpenInterval | null = open
    ? {
        status: open.status,
        startedAt: open.startedAt,
        sourceType: open.sourceType,
        reasonCodeId: open.reasonCodeId,
        reason: open.reason,
      }
    : null;
  const outcome = decideStatus({
    lifecycle: machine.lifecycleStatus,
    mode: machine.statusMode,
    open: openFacts,
    request: {
      status: change.status,
      source: change.source,
      at: change.at,
      reasonCodeId: change.reasonCodeId ?? null,
      reason: change.reason ?? null,
    },
    now,
  });
  if (outcome !== 'changed') return { outcome, interval: open };

  if (open) {
    await db
      .update(stateIntervalTable)
      .set({ endedAt: change.at })
      .where(eq(stateIntervalTable.id, open.id));
  }
  const row: IntervalRow = {
    id: uuid7(),
    tenantId: machine.tenantId,
    siteId: machine.siteId,
    machineId: machine.id,
    status: change.status,
    startedAt: change.at,
    endedAt: null,
    reasonCodeId: change.reasonCodeId ?? null,
    reason: change.reason ?? null,
    sourceType: change.source,
    sourceReference: change.sourceReference ?? null,
    recordedBy: change.actorId,
    originalStatus: null,
    correctedAt: null,
    correctedBy: null,
    createdAt: now,
  };
  await db.insert(stateIntervalTable).values(row);
  machine.cacheStatus({
    status: row.status,
    since: row.startedAt,
    source: row.sourceType,
    reasonCodeId: row.reasonCodeId,
    reason: row.reason,
  });
  await new MachineRepository(db).saveStatus(machine);

  const from = open?.status ?? null;
  const to = change.status;
  stream.emit('status_changed', change.at, {
    machine_id: machine.id,
    machine_code: machine.machineCode,
    from,
    to,
    started: to === 'running' && from !== 'running',
    stopped: from === 'running' && to !== 'running',
    source_type: change.source,
    source_reference: change.sourceReference ?? null,
    reason_code_id: change.reasonCodeId ?? null,
    reason: change.reason ?? null,
    workstation_ids: machine.workstations.map((w) => w.workstationId),
  });

  const wasDown = from !== null && DOWNTIME_STATUSES.includes(from);
  const isDown = DOWNTIME_STATUSES.includes(to);
  const base = {
    machine: machine,
    source: eventSourceOf(change.source),
    sourceReference: change.sourceReference ?? null,
    actorId: change.actorId,
    at: change.at,
    now,
  };
  if (isDown && !wasDown) {
    const affected = await affectedReservations(db, machine.id, change.at);
    stream.emit('downtime_started', change.at, {
      machine_id: machine.id,
      machine_code: machine.machineCode,
      status: to,
      reason_code_id: change.reasonCodeId ?? null,
      reason: change.reason ?? null,
      workstation_ids: machine.workstations.map((w) => w.workstationId),
      affected_reservations: affected.map((a) => ({ ...a, end_at: a.end_at.toISOString() })),
    });
    await timeline(db, {
      ...base,
      type: 'downtime.started',
      summary: `Downtime started: ${to.replaceAll('_', ' ')}${change.reason ? ` — ${change.reason}` : ''}`,
      details: {
        status: to,
        reason_code_id: change.reasonCodeId ?? null,
        affected: affected.length,
      },
    });
  } else if (wasDown && !isDown) {
    const started = await downtimeStart(db, machine.id, change.at);
    const seconds = started ? (change.at.getTime() - started.getTime()) / 1000 : 0;
    stream.emit('downtime_ended', change.at, {
      machine_id: machine.id,
      machine_code: machine.machineCode,
      to,
      downtime_started_at: started?.toISOString() ?? null,
      duration_seconds: seconds,
    });
    await timeline(db, {
      ...base,
      type: 'downtime.ended',
      summary: `Downtime ended after ${Math.round(seconds / 60)} min (now ${to.replaceAll('_', ' ')})`,
      details: { to, duration_seconds: seconds },
    });
  } else if (!['sensor', 'integration', 'production'].includes(change.source)) {
    await timeline(db, {
      ...base,
      type: 'status.changed',
      summary: `Status ${from ? `${from.replaceAll('_', ' ')} → ` : ''}${to.replaceAll('_', ' ')}${change.reason ? ` — ${change.reason}` : ''}`,
      details: { from, to, reason_code_id: change.reasonCodeId ?? null },
    });
  }
  return { outcome, interval: row };
}

/** Start of the contiguous downtime run that ends at `at`. */
async function downtimeStart(db: Queryable, machineId: string, at: Date): Promise<Date | null> {
  const rows = await db
    .select({ status: stateIntervalTable.status, startedAt: stateIntervalTable.startedAt })
    .from(stateIntervalTable)
    .where(and(eq(stateIntervalTable.machineId, machineId), lt(stateIntervalTable.startedAt, at)))
    .orderBy(desc(stateIntervalTable.startedAt))
    .limit(50);
  let start: Date | null = null;
  for (const r of rows) {
    if (!DOWNTIME_STATUSES.includes(r.status)) break;
    start = r.startedAt;
  }
  return start;
}

/** Load reason names for intervals / board views. */
export async function reasonNames(
  db: Queryable,
  ids: (string | null)[],
): Promise<Map<string, { code: string; name: string }>> {
  const unique = [...new Set(ids.filter((i): i is string => !!i))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({
      id: downtimeReasonTable.id,
      code: downtimeReasonTable.code,
      name: downtimeReasonTable.name,
    })
    .from(downtimeReasonTable)
    .where(inArray(downtimeReasonTable.id, unique));
  return new Map(rows.map((r) => [r.id, { code: r.code, name: r.name }]));
}

/** Convenience: a fresh event stream for a machine. */
export const machineStream = (m: Machine) => EventStream.forMachine(m);
