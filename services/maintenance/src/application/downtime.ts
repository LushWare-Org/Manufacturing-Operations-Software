/**
 * Downtime (plan §4.6): events with phase intervals. Intervals of one event never overlap and only
 * one is open (database-enforced); switching phase closes the open interval and opens the next at
 * the same instant. Work order duration is never treated as downtime — only these intervals count.
 * Availability unions overlapping intervals of different events (domain/reliability.ts).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateDowntimeBody,
  type DowntimeListQuery,
  DowntimePhaseBody,
  EndDowntimeBody,
  type Availability,
  type DowntimeCategory,
  type DowntimeEvent,
  type DowntimeEventData,
  type DowntimePhase,
  type DowntimeSource,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { decodeCursor, defineCommand, encodeCursor, type Queryable } from '@mom/service-kit';
import { availability, type DowntimeSpan } from '../domain/reliability';
import { MaintenanceRecord } from '../domain/rules';
import {
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  conflict,
  guardedUpdate,
  invalid,
  machineRefs,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  requireMachine,
  withConflicts,
} from './common';
import { commandEnv, type Env } from './events';

export interface DowntimeRow {
  id: string;
  tenant_id: string;
  site_id: string;
  downtime_number: string;
  machine_id: string;
  is_planned: boolean;
  event_category: DowntimeCategory;
  breakdown_id: string | null;
  work_order_id: string | null;
  reason: string | null;
  source: DowntimeSource;
  status: 'open' | 'closed';
  started_at: unknown;
  ended_at: unknown;
  version: number;
}

interface IntervalRow {
  id: string;
  downtime_event_id: string;
  machine_id: string;
  phase: DowntimePhase;
  started_at: unknown;
  ended_at: unknown;
  notes: string | null;
}

export async function getDowntimeRow(db: Queryable, id: string, forUpdate = false) {
  const r = await one<DowntimeRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_event WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!r) throw notFound('DOWNTIME_NOT_FOUND', 'Downtime event not found');
  return r;
}

/** Open downtime events matching the filter (locked for update). */
export async function openDowntime(
  db: Queryable,
  f: { machine_id?: string; breakdown_id?: string; work_order_id?: string },
): Promise<DowntimeRow[]> {
  return rows<DowntimeRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_event WHERE status = 'open' AND ${where([
      f.machine_id ? sql`machine_id = ${f.machine_id}` : null,
      f.breakdown_id ? sql`breakdown_id = ${f.breakdown_id}` : null,
      f.work_order_id ? sql`work_order_id = ${f.work_order_id}` : null,
    ])} ORDER BY started_at FOR UPDATE`,
  );
}

async function openInterval(db: Queryable, eventId: string) {
  return one<IntervalRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_interval WHERE downtime_event_id = ${eventId} AND ended_at IS NULL`,
  );
}

const record = (d: DowntimeRow, created = false) =>
  MaintenanceRecord.of('DowntimeEvent', 'downtime', d, { created });

async function eventData(
  db: Queryable,
  d: DowntimeRow,
  phase: DowntimePhase | null,
  at: Date,
): Promise<DowntimeEventData> {
  const other = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM maintenance.downtime_event
        WHERE machine_id = ${d.machine_id} AND status = 'open' AND id <> ${d.id}`,
  );
  const started = toDate(d.started_at);
  const ended = toDateOrNull(d.ended_at);
  return {
    downtime_event_id: d.id,
    downtime_number: d.downtime_number,
    site_id: d.site_id,
    machine_id: d.machine_id,
    is_planned: d.is_planned,
    event_category: d.event_category,
    phase,
    breakdown_id: d.breakdown_id,
    work_order_id: d.work_order_id,
    at: at.toISOString(),
    started_at: started.toISOString(),
    ended_at: ended ? ended.toISOString() : null,
    duration_minutes: ended ? Math.round((ended.getTime() - started.getTime()) / 60000) : null,
    reason: d.reason,
    machine_has_open_downtime: (other?.n ?? 0) > 0 || d.status === 'open',
  };
}

export interface StartDowntimeInput {
  site_id: string;
  machine_id: string;
  is_planned: boolean;
  event_category: DowntimeCategory;
  phase: DowntimePhase;
  started_at: Date;
  ended_at?: Date | null;
  breakdown_id?: string | null;
  work_order_id?: string | null;
  reason?: string | null;
  notes?: string | null;
  source: DowntimeSource;
}

/** Open a downtime event with its first interval (closed right away when `ended_at` is given). */
export async function startDowntime(env: Env, input: StartDowntimeInput): Promise<DowntimeRow> {
  if (input.started_at > env.now) {
    throw invalid('FUTURE_TIME', 'Downtime cannot start in the future', 'started_at');
  }
  if (input.ended_at && input.ended_at <= input.started_at) {
    throw invalid('INVALID_RANGE', 'The end must be after the start', 'ended_at');
  }
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'downtime', 'DT-');
  const closed = Boolean(input.ended_at);
  await env.tx.execute(sql`
    INSERT INTO maintenance.downtime_event (id, tenant_id, site_id, downtime_number, machine_id, is_planned,
      event_category, breakdown_id, work_order_id, reason, source, status, started_at, ended_at, version,
      created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${input.machine_id}, ${input.is_planned},
      ${input.event_category}, ${input.breakdown_id ?? null}, ${input.work_order_id ?? null}, ${input.reason ?? null},
      ${input.source}, ${closed ? 'closed' : 'open'}, ${input.started_at}, ${input.ended_at ?? null}, 1, ${env.now},
      ${env.now}, ${env.userId}, ${env.userId})`);
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO maintenance.downtime_interval (id, tenant_id, site_id, downtime_event_id, machine_id, phase,
        started_at, ended_at, notes, recorded_by, created_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${input.site_id}, ${id}, ${input.machine_id}, ${input.phase},
        ${input.started_at}, ${input.ended_at ?? null}, ${input.notes ?? null}, ${env.userId}, ${env.now})`),
  );
  const d = await getDowntimeRow(env.tx, id);
  const r = record(d, true).event(
    'started',
    input.started_at,
    await eventData(env.tx, d, input.phase, input.started_at),
    d.site_id,
  );
  if (closed) {
    r.event('ended', input.ended_at!, await eventData(env.tx, d, null, input.ended_at!), d.site_id);
  }
  r.transition('start', null, closed ? 'closed' : 'open', env.now, input.reason ?? null);
  env.sink(r);
  return d;
}

/**
 * Close the open interval at `at` and open `phase` (same instant). When `at` is the open
 * interval's start, its phase is corrected in place instead (no zero-length interval).
 */
export async function switchPhase(
  env: Env,
  d: DowntimeRow,
  phase: DowntimePhase,
  at: Date,
  notes?: string | null,
): Promise<boolean> {
  if (d.status !== 'open')
    throw conflict('DOWNTIME_CLOSED', `Downtime ${d.downtime_number} has ended`);
  const open = await openInterval(env.tx, d.id);
  if (!open)
    throw conflict('DOWNTIME_CLOSED', `Downtime ${d.downtime_number} has no open interval`);
  if (open.phase === phase) return false;
  const start = toDate(open.started_at);
  if (at < start) {
    throw invalid(
      'INVALID_RANGE',
      'The phase change cannot be before the current phase started',
      'at',
    );
  }
  if (at > env.now) throw invalid('FUTURE_TIME', 'The phase change cannot be in the future', 'at');
  if (at.getTime() === start.getTime()) {
    await env.tx.execute(
      sql`UPDATE maintenance.downtime_interval SET phase = ${phase} WHERE id = ${open.id}`,
    );
  } else {
    await env.tx.execute(
      sql`UPDATE maintenance.downtime_interval SET ended_at = ${at} WHERE id = ${open.id}`,
    );
    await withConflicts(() =>
      env.tx.execute(sql`
        INSERT INTO maintenance.downtime_interval (id, tenant_id, site_id, downtime_event_id, machine_id, phase,
          started_at, ended_at, notes, recorded_by, created_at)
        VALUES (${uuid7()}, ${env.tenantId}, ${d.site_id}, ${d.id}, ${d.machine_id}, ${phase}, ${at}, NULL,
          ${notes ?? null}, ${env.userId}, ${env.now})`),
    );
  }
  const r = record(d).event('phase_changed', at, await eventData(env.tx, d, phase, at), d.site_id);
  await guardedUpdate(
    env.tx,
    'downtime_event',
    d.id,
    d.version,
    sql`version = ${r.version}, updated_at = ${env.now}, updated_by = ${env.userId}`,
  );
  env.sink(r);
  return true;
}

/** End the open interval and the event at `at`. */
export async function endDowntime(
  env: Env,
  d: DowntimeRow,
  at: Date,
  notes?: string | null,
): Promise<DowntimeRow> {
  if (d.status !== 'open')
    throw conflict('DOWNTIME_CLOSED', `Downtime ${d.downtime_number} has already ended`);
  const open = await openInterval(env.tx, d.id);
  if (open && at <= toDate(open.started_at)) {
    throw invalid('INVALID_RANGE', 'The end must be after the current phase started', 'at');
  }
  if (at > env.now) throw invalid('FUTURE_TIME', 'Downtime cannot end in the future', 'at');
  if (open) {
    await env.tx.execute(sql`
      UPDATE maintenance.downtime_interval SET ended_at = ${at},
        notes = COALESCE(${notes ?? null}, notes) WHERE id = ${open.id}`);
  }
  const r = record(d);
  r.transition('end', 'open', 'closed', env.now, notes ?? null);
  const after = { ...d, status: 'closed' as const, ended_at: at };
  r.event('ended', at, await eventData(env.tx, after, null, at), d.site_id);
  await guardedUpdate(
    env.tx,
    'downtime_event',
    d.id,
    d.version,
    sql`status = 'closed', ended_at = ${at}, version = ${r.version}, updated_at = ${env.now}, updated_by = ${env.userId}`,
  );
  env.sink(r);
  return getDowntimeRow(env.tx, d.id);
}

/** Current phase of the event's open interval. */
export async function currentPhase(db: Queryable, eventId: string): Promise<DowntimePhase | null> {
  return (await openInterval(db, eventId))?.phase ?? null;
}

// -- commands ------------------------------------------------------------------------------------
export const CreateDowntime = defineCommand({
  type: 'maintenance.CreateDowntime.v1',
  permission: P.DOWNTIME_RECORD,
  schema: CreateDowntimeBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireMachine(ctx.tx, b.machine_id, b.site_id);
    if (b.breakdown_id) {
      const bd = await one<{ machine_id: string }>(
        ctx.tx,
        sql`SELECT machine_id FROM maintenance.breakdown WHERE id = ${b.breakdown_id}`,
      );
      if (!bd || bd.machine_id !== b.machine_id) {
        throw invalid('BREAKDOWN_NOT_FOUND', 'Breakdown of this machine not found', 'breakdown_id');
      }
    }
    if (b.work_order_id) {
      const wo = await one<{ machine_id: string; status: string; wo_number: string }>(
        ctx.tx,
        sql`SELECT machine_id, status, wo_number FROM maintenance.work_order WHERE id = ${b.work_order_id}`,
      );
      if (!wo || wo.machine_id !== b.machine_id) {
        throw invalid(
          'WORK_ORDER_NOT_FOUND',
          'Work order of this machine not found',
          'work_order_id',
        );
      }
      // Downtime can still be recorded after the fact on a completed work order, never on a
      // closed or cancelled one (its costs and KPIs are final).
      if (wo.status === 'closed' || wo.status === 'cancelled') {
        throw conflict('WORK_ORDER_CLOSED', `Work order ${wo.wo_number} is ${wo.status}`);
      }
    }
    const d = await startDowntime(commandEnv(ctx), {
      site_id: b.site_id,
      machine_id: b.machine_id,
      is_planned: b.is_planned,
      event_category: b.event_category,
      phase: b.phase,
      started_at: new Date(b.started_at),
      ended_at: b.ended_at ? new Date(b.ended_at) : null,
      breakdown_id: b.breakdown_id ?? null,
      work_order_id: b.work_order_id ?? null,
      reason: b.reason ?? null,
      notes: b.notes ?? null,
      source: 'manual',
    });
    ctx.audit({ resourceType: 'downtime_event', resourceId: d.id });
    return downtimeDetail(ctx.tx, d.id, ctx.now);
  },
});

export const SwitchDowntimePhase = defineCommand({
  type: 'maintenance.SwitchDowntimePhase.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: DowntimePhaseBody }),
  async handle({ id, body }, ctx) {
    const d = await getDowntimeRow(ctx.tx, id, true);
    authorize(ctx.principal, P.DOWNTIME_RECORD, d.site_id);
    checkVersion(ctx, d.version, `Downtime ${d.downtime_number}`);
    await switchPhase(
      commandEnv(ctx),
      d,
      body.phase,
      body.at ? new Date(body.at) : ctx.now,
      body.notes,
    );
    ctx.audit({
      resourceType: 'downtime_event',
      resourceId: id,
      changes: changed({ phase: body.phase }),
    });
    return downtimeDetail(ctx.tx, id, ctx.now);
  },
});

export const EndDowntime = defineCommand({
  type: 'maintenance.EndDowntime.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: EndDowntimeBody }),
  async handle({ id, body }, ctx) {
    const d = await getDowntimeRow(ctx.tx, id, true);
    authorize(ctx.principal, P.DOWNTIME_RECORD, d.site_id);
    checkVersion(ctx, d.version, `Downtime ${d.downtime_number}`);
    await endDowntime(commandEnv(ctx), d, body.at ? new Date(body.at) : ctx.now, body.notes);
    ctx.audit({ resourceType: 'downtime_event', resourceId: id });
    return downtimeDetail(ctx.tx, id, ctx.now);
  },
});

export const DOWNTIME_COMMANDS = [CreateDowntime, SwitchDowntimePhase, EndDowntime];

// -- queries -------------------------------------------------------------------------------------
export async function downtimeViews(
  db: Queryable,
  list: DowntimeRow[],
  now: Date,
): Promise<DowntimeEvent[]> {
  if (list.length === 0) return [];
  const ids = list.map((d) => d.id);
  const intervals = await rows<IntervalRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_interval WHERE downtime_event_id = ANY(${uuidArray(ids)})
        ORDER BY started_at`,
  );
  const machines = await machineRefs(
    db,
    list.map((d) => d.machine_id),
  );
  const bds = await rows<{ id: string; breakdown_number: string }>(
    db,
    sql`SELECT id, breakdown_number FROM maintenance.breakdown
        WHERE id = ANY(${uuidArray(list.map((d) => d.breakdown_id).filter((x): x is string => Boolean(x)))})`,
  );
  const wos = await rows<{ id: string; wo_number: string }>(
    db,
    sql`SELECT id, wo_number FROM maintenance.work_order
        WHERE id = ANY(${uuidArray(list.map((d) => d.work_order_id).filter((x): x is string => Boolean(x)))})`,
  );
  const minutesOf = (i: IntervalRow) =>
    Math.round(
      ((toDateOrNull(i.ended_at) ?? now).getTime() - toDate(i.started_at).getTime()) / 60000,
    );
  return list.map((d) => {
    const own = intervals.filter((i) => i.downtime_event_id === d.id);
    const open = own.find((i) => i.ended_at === null || i.ended_at === undefined);
    const bd = bds.find((b) => b.id === d.breakdown_id);
    const wo = wos.find((w) => w.id === d.work_order_id);
    return {
      id: d.id,
      site_id: d.site_id,
      downtime_number: d.downtime_number,
      machine: machines(d.machine_id, d.site_id),
      is_planned: d.is_planned,
      event_category: d.event_category,
      breakdown: bd ? { id: bd.id, breakdown_number: bd.breakdown_number } : null,
      work_order: wo ? { id: wo.id, wo_number: wo.wo_number } : null,
      reason: d.reason,
      source: d.source,
      status: d.status,
      started_at: iso(d.started_at),
      ended_at: isoOrNull(d.ended_at),
      minutes: own.reduce((t, i) => t + minutesOf(i), 0),
      current_phase: open?.phase ?? null,
      intervals: own.map((i) => ({
        id: i.id,
        phase: i.phase,
        started_at: iso(i.started_at),
        ended_at: isoOrNull(i.ended_at),
        minutes: minutesOf(i),
        notes: i.notes,
      })),
      version: d.version,
    };
  });
}

export async function downtimeDetail(db: Queryable, id: string, now: Date) {
  return (await downtimeViews(db, [await getDowntimeRow(db, id)], now))[0]!;
}

export async function listDowntime(
  db: Queryable,
  q: z.output<typeof DowntimeListQuery>,
  now: Date,
) {
  const after = decodeCursor(q.cursor);
  const list = await rows<DowntimeRow>(
    db,
    sql`SELECT * FROM maintenance.downtime_event WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
      q.status ? sql`status = ${q.status}` : null,
      q.is_planned !== undefined ? sql`is_planned = ${q.is_planned}` : null,
      q.event_category ? sql`event_category = ${q.event_category}` : null,
      q.breakdown_id ? sql`breakdown_id = ${q.breakdown_id}` : null,
      q.work_order_id ? sql`work_order_id = ${q.work_order_id}` : null,
      q.from ? sql`COALESCE(ended_at, 'infinity') >= ${q.from}::date` : null,
      q.to ? sql`started_at < ${q.to}::date + 1` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await downtimeViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

/** Downtime intervals of machines overlapping [from, to). */
export async function intervalSpans(
  db: Queryable,
  filter: { machine_ids?: string[]; site_id?: string },
  from: Date,
  to: Date,
): Promise<(DowntimeSpan & { machine_id: string })[]> {
  const r = await rows<{
    machine_id: string;
    started_at: unknown;
    ended_at: unknown;
    phase: string;
    is_planned: boolean;
  }>(
    db,
    sql`SELECT i.machine_id, i.started_at, i.ended_at, i.phase, e.is_planned
        FROM maintenance.downtime_interval i JOIN maintenance.downtime_event e ON e.id = i.downtime_event_id
        WHERE ${where([
          filter.machine_ids ? sql`i.machine_id = ANY(${uuidArray(filter.machine_ids)})` : null,
          filter.site_id ? sql`i.site_id = ${filter.site_id}` : null,
          sql`i.started_at < ${to}`,
          sql`(i.ended_at IS NULL OR i.ended_at > ${from})`,
        ])}`,
  );
  return r.map((i) => ({
    machine_id: i.machine_id,
    start: toDate(i.started_at).getTime(),
    end: toDateOrNull(i.ended_at)?.getTime() ?? null,
    planned: i.is_planned,
    phase: i.phase,
  }));
}

/** Window [from, to) from optional dates (default: last 30 days up to now). */
export function window(
  q: { from?: string; to?: string },
  now: Date,
  days = 30,
): { from: Date; to: Date } {
  const to = q.to ? new Date(`${q.to}T00:00:00Z`) : now;
  const toEnd = q.to ? new Date(to.getTime() + 86_400_000) : to;
  const from = q.from
    ? new Date(`${q.from}T00:00:00Z`)
    : new Date(toEnd.getTime() - days * 86_400_000);
  if (toEnd <= from) throw invalid('INVALID_RANGE', 'The period end must be after its start', 'to');
  return { from, to: toEnd };
}

export async function machineAvailability(
  db: Queryable,
  machineId: string,
  q: { from?: string; to?: string },
  now: Date,
): Promise<Availability> {
  const w = window(q, now);
  const spans = await intervalSpans(db, { machine_ids: [machineId] }, w.from, w.to);
  const a = availability(spans, w.from.getTime(), w.to.getTime(), now.getTime());
  return {
    machine_id: machineId,
    from: w.from.toISOString(),
    to: w.to.toISOString(),
    period_minutes: a.period_minutes,
    planned_downtime_minutes: a.planned_minutes,
    unplanned_downtime_minutes: a.unplanned_minutes,
    availability_percent: a.availability_percent,
    by_phase: a.by_phase,
  };
}
