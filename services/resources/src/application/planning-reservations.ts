/**
 * Planning reservations on the machine calendar (docs/DEV_SECTIONS/I-planning-scheduling.md
 * §12.2, §11 M12).
 *
 * Planning owns its reservations (the scheduling commitment); resources owns the machine
 * calendar. A published schedule appears there as `reserved` availability periods with
 * `source_type = planning` and `source_reference = <schedule id>`, so the machine screens,
 * availability figures and maintenance planning see when a machine is booked for production.
 *
 * - Each published version replaces the periods of the previous one (cancelled, with reason).
 * - Operations of one machine that overlap (parallel slots) become one period.
 * - Time already blocked on the machine by another exclusive period (planned maintenance,
 *   unavailability, a manual reservation) is left out of the planning period, and the overlap
 *   goes on the equipment timeline: resources never double-books a machine, and the clash is
 *   visible to the people who resolve it.
 * - A released schedule (archived or cancelled) cancels its periods.
 * - `planning_schedule_mirror` keeps the latest version per schedule: a late, repeated or
 *   post-release event changes nothing.
 * - Operations on a workstation are kept as planning's workstation bookings
 *   (`planning_workstation_reservation`, a read model replaced with each version and deleted on
 *   release): a workstation has capacity units instead of an exclusive calendar, so the
 *   workstation screen shows the planned load and where it exceeds the capacity.
 * Employee bookings are kept by workforce.
 */
import Decimal from 'decimal.js';
import { and, eq, gt, inArray, isNull, lt, ne } from 'drizzle-orm';
import {
  ScheduleReleasedData,
  SchedulePublishedData,
  type CloudEvent,
  type WorkstationPlanningLoad,
} from '@mom/contracts';
import { NotFound, uuid7, type AggregateRoot } from '@mom/kernel';
import { appendAggregates, type Actor, type Database, type Tx } from '@mom/service-kit';
import { AvailabilityPeriod, EventStream, type Machine } from '../domain/machine';
import {
  AvailabilityPeriodRepository,
  MachineRepository,
} from '../infrastructure/machine-repositories';
import {
  availabilityPeriodTable,
  planningScheduleMirrorTable,
  planningWorkstationReservationTable,
} from '../infrastructure/machine-tables';
import { workstationTable } from '../infrastructure/tables';
import { timeline } from './machine-ops';

const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
const PLANNING_ACTOR: Actor = {
  type: 'system',
  id: SYSTEM_USER,
  name: 'planning-reservations',
  onbehalfof: null,
};

interface Interval {
  start: number;
  end: number;
  labels: string[];
}

/** Merge overlapping intervals (adjacent ones stay separate periods). */
export function mergeOverlapping(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const iv of sorted) {
    const last = out.at(-1);
    if (last && iv.start < last.end) {
      last.end = Math.max(last.end, iv.end);
      last.labels.push(...iv.labels);
    } else {
      out.push({ ...iv, labels: [...iv.labels] });
    }
  }
  return out;
}

/** `iv` minus the blocked intervals; pieces shorter than a minute are dropped. */
export function subtract(
  iv: { start: number; end: number },
  blocked: { start: number; end: number }[],
): { start: number; end: number }[] {
  let pieces = [{ start: iv.start, end: iv.end }];
  for (const b of blocked) {
    pieces = pieces.flatMap((p) => {
      if (b.end <= p.start || b.start >= p.end) return [p];
      const rest = [];
      if (b.start > p.start) rest.push({ start: p.start, end: b.start });
      if (b.end < p.end) rest.push({ start: b.end, end: p.end });
      return rest;
    });
  }
  return pieces.filter((p) => p.end - p.start >= 60_000);
}

export async function mirrorPublishedSchedule(
  event: CloudEvent,
  tx: Tx,
  db: Database,
): Promise<void> {
  const data = SchedulePublishedData.parse(event.data);
  const at = new Date(event.time);
  const now = new Date();
  const m = planningScheduleMirrorTable;
  const newer = await tx
    .insert(m)
    .values({
      tenantId: event.tenantid,
      scheduleId: data.schedule_id,
      scheduleNumber: data.schedule_number,
      versionNo: data.version_no,
      publishedAt: at,
      releasedAt: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [m.tenantId, m.scheduleId],
      set: { versionNo: data.version_no, publishedAt: at, updatedAt: now },
      setWhere: and(isNull(m.releasedAt), lt(m.publishedAt, at)),
    })
    .returning({ id: m.scheduleId });
  // Older than what is mirrored, or the schedule was released: nothing to do.
  if (newer.length === 0) return;

  await replaceWorkstationBookings(tx, event.tenantid, data, now);
  const label = `${data.schedule_number} v${data.version_no}`;
  const changed: AggregateRoot[] = [];
  const machines = new Map<string, Machine | null>();
  const machine = async (id: string) => {
    if (!machines.has(id)) {
      try {
        machines.set(id, await new MachineRepository(tx).get(id, { forUpdate: true }));
      } catch (error) {
        if (!(error instanceof NotFound)) throw error;
        machines.set(id, null);
      }
    }
    return machines.get(id)!;
  };

  changed.push(
    ...(await cancelPeriods(tx, event.tenantid, data.schedule_id, `Superseded by ${label}`, now)),
  );

  const byMachine = new Map<string, Interval[]>();
  for (const op of data.operations) {
    if (op.resource_type !== 'machine' || !op.resource_id) continue;
    const list = byMachine.get(op.resource_id) ?? [];
    list.push({
      start: Date.parse(op.start_at),
      end: Date.parse(op.end_at),
      labels: [`${op.order_number} · ${op.operation_code ?? op.sequence}`],
    });
    byMachine.set(op.resource_id, list);
  }

  for (const [machineId, intervals] of [...byMachine].sort(([a], [b]) => a.localeCompare(b))) {
    const mc = await machine(machineId);
    // Unknown here (not registered as a machine) or retired: no calendar to write on.
    if (!mc || ['retired', 'disposed'].includes(mc.lifecycleStatus)) continue;
    const merged = mergeOverlapping(intervals);
    const from = new Date(Math.min(...merged.map((i) => i.start)));
    const to = new Date(Math.max(...merged.map((i) => i.end)));
    const blockers = await tx
      .select({
        id: availabilityPeriodTable.id,
        type: availabilityPeriodTable.availabilityType,
        start: availabilityPeriodTable.startAt,
        end: availabilityPeriodTable.endAt,
      })
      .from(availabilityPeriodTable)
      .where(
        and(
          eq(availabilityPeriodTable.machineId, machineId),
          eq(availabilityPeriodTable.status, 'active'),
          ne(availabilityPeriodTable.availabilityType, 'restricted'),
          lt(availabilityPeriodTable.startAt, to),
          gt(availabilityPeriodTable.endAt, from),
        ),
      );
    const blocked = blockers.map((b) => ({ start: b.start.getTime(), end: b.end.getTime() }));
    const stream = EventStream.forMachine(mc);
    const created: AvailabilityPeriod[] = [];
    const clipped: string[] = [];
    for (const iv of merged) {
      const pieces = subtract(iv, blocked);
      const kept = pieces.reduce((n, p) => n + (p.end - p.start), 0);
      if (kept < iv.end - iv.start) clipped.push(...iv.labels);
      for (const p of pieces) {
        const period = AvailabilityPeriod.create({
          machine: mc,
          availabilityType: 'reserved',
          startAt: new Date(p.start),
          endAt: new Date(p.end),
          reason: `Planning ${label}: ${iv.labels.join(', ')}`.slice(0, 1000),
          sourceType: 'planning',
          sourceReference: data.schedule_id,
          now,
          actorId: SYSTEM_USER,
        });
        period.markChanged(now);
        await new AvailabilityPeriodRepository(tx).save(period);
        stream.emit('availability_changed', now, { change: 'created', ...period.snapshot() });
        created.push(period);
      }
    }
    await timeline(tx, {
      machine: mc,
      type: 'availability.planning_reserved',
      summary: `Planning ${label}: ${created.length} reserved period(s)${clipped.length ? `; ${clipped.length} operation(s) overlap time already blocked` : ''}`,
      details: {
        schedule_id: data.schedule_id,
        version_id: data.version_id,
        period_ids: created.map((p) => p.id),
        overlapping_operations: clipped,
        blocked_by: blockers.map((b) => ({ period_id: b.id, availability_type: b.type })),
      },
      source: 'system',
      sourceReference: `planning:${data.schedule_number}`,
      actorId: null,
      at,
      now,
    });
    changed.push(...created, stream);
  }
  await appendAggregates(tx, db.platform, changed, outboxOptions(event), now);
}

export async function releasePlanningSchedule(
  event: CloudEvent,
  tx: Tx,
  db: Database,
): Promise<void> {
  const data = ScheduleReleasedData.parse(event.data);
  const at = new Date(event.time);
  const now = new Date();
  const m = planningScheduleMirrorTable;
  const released = await tx
    .insert(m)
    .values({
      tenantId: event.tenantid,
      scheduleId: data.schedule_id,
      scheduleNumber: data.schedule_number,
      versionNo: 0,
      publishedAt: null,
      releasedAt: at,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [m.tenantId, m.scheduleId],
      set: { releasedAt: at, updatedAt: now },
      setWhere: isNull(m.releasedAt),
    })
    .returning({ id: m.scheduleId });
  if (released.length === 0) return;
  await tx
    .delete(planningWorkstationReservationTable)
    .where(
      and(
        eq(planningWorkstationReservationTable.tenantId, event.tenantid),
        eq(planningWorkstationReservationTable.scheduleId, data.schedule_id),
      ),
    );
  const changed = await cancelPeriods(
    tx,
    event.tenantid,
    data.schedule_id,
    `Schedule ${data.schedule_number} ${data.status}`,
    now,
  );
  await appendAggregates(tx, db.platform, changed, outboxOptions(event), now);
}

/** The version's workstation operations replace the schedule's previous workstation bookings. */
async function replaceWorkstationBookings(
  tx: Tx,
  tenantId: string,
  data: SchedulePublishedData,
  now: Date,
): Promise<void> {
  const w = planningWorkstationReservationTable;
  await tx.delete(w).where(and(eq(w.tenantId, tenantId), eq(w.scheduleId, data.schedule_id)));
  const ops = data.operations.filter((o) => o.resource_type === 'workstation' && o.resource_id);
  if (ops.length === 0) return;
  const ids = [...new Set(ops.map((o) => o.resource_id!))];
  // Workstations unknown here (not yet projected, another tenant) are left out.
  const known = new Map(
    (
      await tx
        .select({ id: workstationTable.id, siteId: workstationTable.siteId })
        .from(workstationTable)
        .where(and(eq(workstationTable.tenantId, tenantId), inArray(workstationTable.id, ids)))
    ).map((r) => [r.id, r.siteId]),
  );
  const rows = ops
    .filter((o) => known.has(o.resource_id!))
    .map((o) => ({
      id: uuid7(),
      tenantId,
      siteId: known.get(o.resource_id!)!,
      workstationId: o.resource_id!,
      scheduleId: data.schedule_id,
      scheduleNumber: data.schedule_number,
      versionId: data.version_id,
      versionNo: data.version_no,
      scheduledOperationId: o.scheduled_operation_id,
      productionOrderId: o.production_order_id,
      orderNumber: o.order_number,
      operationCode: o.operation_code,
      quantity: o.quantity,
      startAt: new Date(o.start_at),
      endAt: new Date(o.end_at),
      createdAt: now,
    }));
  if (rows.length > 0) await tx.insert(w).values(rows);
}

/** Cancel the schedule's active planning periods; returns the changed aggregates. */
async function cancelPeriods(
  tx: Tx,
  tenantId: string,
  scheduleId: string,
  reason: string,
  now: Date,
): Promise<AggregateRoot[]> {
  const rows = await tx
    .select()
    .from(availabilityPeriodTable)
    .where(
      and(
        eq(availabilityPeriodTable.tenantId, tenantId),
        eq(availabilityPeriodTable.sourceType, 'planning'),
        eq(availabilityPeriodTable.sourceReference, scheduleId),
        eq(availabilityPeriodTable.status, 'active'),
      ),
    );
  if (rows.length === 0) return [];
  const repo = new AvailabilityPeriodRepository(tx);
  const machines = new MachineRepository(tx);
  const streams = new Map<string, EventStream>();
  const changed: AggregateRoot[] = [];
  for (const row of rows) {
    const period = AvailabilityPeriod.rehydrate(row);
    period.cancel(reason, now, SYSTEM_USER);
    await repo.save(period);
    changed.push(period);
    let stream = streams.get(period.machineId);
    if (!stream) {
      stream = EventStream.forMachine(await machines.get(period.machineId));
      streams.set(period.machineId, stream);
      changed.push(stream);
    }
    stream.emit('availability_changed', now, { change: 'cancelled', ...period.snapshot() });
  }
  return changed;
}

const outboxOptions = (event: CloudEvent) => ({
  tenantId: event.tenantid,
  actor: PLANNING_ACTOR,
  actorId: SYSTEM_USER,
  correlationId: event.correlationid,
});

interface Booking {
  start: number;
  end: number;
}

/** The most bookings (`b` included) running at the same moment during `b`. */
export function peakConcurrency(b: Booking, all: Booking[]): number {
  const overlapping = all.filter((o) => o.start < b.end && o.end > b.start);
  // The count only rises at a start, so the peak is at `b`'s start or at a later start inside it.
  const points = [b.start, ...overlapping.map((o) => o.start).filter((t) => t > b.start)];
  return Math.max(
    ...points.map((t) => overlapping.filter((o) => o.start <= t && o.end > t).length),
  );
}

/** Planning's bookings on a workstation between `from` and `to`. */
export async function workstationPlanningLoad(
  tx: Tx,
  ws: { id: string; capacityUnits: number },
  from: Date,
  to: Date,
): Promise<WorkstationPlanningLoad> {
  const w = planningWorkstationReservationTable;
  const inWindow = (a: Date, b: Date) =>
    tx
      .select()
      .from(w)
      .where(and(eq(w.workstationId, ws.id), lt(w.startAt, b), gt(w.endAt, a)))
      .orderBy(w.startAt, w.orderNumber);
  const rows = await inWindow(from, to);
  // Bookings that reach past the window still count towards concurrency inside it.
  const reach =
    rows.length === 0
      ? []
      : await inWindow(
          new Date(Math.min(...rows.map((r) => r.startAt.getTime()))),
          new Date(Math.max(...rows.map((r) => r.endAt.getTime()))),
        );
  const spans = reach.map((r) => ({ start: r.startAt.getTime(), end: r.endAt.getTime() }));
  const bookings = rows.map((r) => {
    const concurrent = peakConcurrency(
      { start: r.startAt.getTime(), end: r.endAt.getTime() },
      spans,
    );
    return {
      id: r.id,
      schedule_id: r.scheduleId,
      schedule_number: r.scheduleNumber,
      version_no: r.versionNo,
      scheduled_operation_id: r.scheduledOperationId,
      production_order_id: r.productionOrderId,
      order_number: r.orderNumber,
      operation_code: r.operationCode,
      quantity: new Decimal(r.quantity).toFixed(),
      start_at: r.startAt.toISOString(),
      end_at: r.endAt.toISOString(),
      concurrent,
      over_capacity: concurrent > ws.capacityUnits,
    };
  });
  const minutes = rows.reduce(
    (n, r) =>
      n +
      (Math.min(r.endAt.getTime(), to.getTime()) - Math.max(r.startAt.getTime(), from.getTime())) /
        60_000,
    0,
  );
  return {
    workstation_id: ws.id,
    capacity_units: ws.capacityUnits,
    from: from.toISOString(),
    to: to.toISOString(),
    booked_minutes: Math.round(minutes),
    over_capacity: bookings.some((b) => b.over_capacity),
    bookings,
  };
}
