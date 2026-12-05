/**
 * Attendance (plan §3.10, §4.6, §4.7, §4.11, §5.3): raw events (append-only), corrections,
 * deterministic reconciliation into attendance records and working-time records, devices,
 * integrations with API keys and batch ingestion.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AttendanceBatch,
  AttendanceCorrectionBody,
  CreateAttendanceDeviceBody,
  CreateAttendanceIntegrationBody,
  DEVICE_ACTIONS,
  ManualAttendanceEventBody,
  MAX_ATTENDANCE_BATCH,
  ReconcileAttendanceBody,
  SelfClockBody,
  UpdateAttendanceDeviceBody,
  type AttendanceDevice,
  type AttendanceEventType,
  type AttendanceIngestResult,
  type AttendanceIntegration,
} from '@mom/contracts';
import { Conflict, NotFound, PermissionDenied, uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import {
  DEFAULT_POLICY,
  isDuplicate,
  reconcile,
  timeValidation,
  type Interval,
  type PolicyFacts,
  type ReconciledRecord,
} from '../domain/attendance';
import { DEVICE_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import { addDays, daysBetween, localDate, zonedInstant } from '../domain/time';
import { calculateWorkingTime, CALCULATION_VERSION } from '../domain/working-time';
import {
  dayOrNull,
  hhmm,
  iso,
  isoOrNull,
  one,
  rows,
  textArray,
  toDate,
  uuidArray,
} from '../infrastructure/sql';
import {
  authorize,
  getEmployee,
  getSite,
  guardedUpdate,
  invalid,
  PERMISSIONS as P,
  reasonRequired,
  requireActiveSite,
  requireMembership,
  todayIn,
  withConflicts,
  type EmployeeRow,
} from './common';
import { commandSink, type Sink } from './events';

// -- policy --------------------------------------------------------------------------------------
export interface EffectivePolicy extends PolicyFacts {
  id: string | null;
  weekly_regular_minutes: number | null;
  self_clock_allowed: boolean;
}

/** The plant's active policy, else the organization default, else the built-in one. */
export async function effectivePolicy(db: Queryable, siteId: string): Promise<EffectivePolicy> {
  const p = await one<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.working_time_policy WHERE status = 'active' AND (site_id = ${siteId} OR site_id IS NULL)
        ORDER BY site_id NULLS LAST LIMIT 1`,
  );
  if (!p)
    return { ...DEFAULT_POLICY, id: null, weekly_regular_minutes: null, self_clock_allowed: false };
  return {
    id: p.id as string,
    overtime_basis: p.overtime_basis as PolicyFacts['overtime_basis'],
    daily_regular_minutes: p.daily_regular_minutes as number,
    weekly_regular_minutes: (p.weekly_regular_minutes as number) ?? null,
    night_start: hhmm(p.night_start),
    night_end: hhmm(p.night_end),
    late_grace_minutes: p.late_grace_minutes as number,
    early_leave_grace_minutes: p.early_leave_grace_minutes as number,
    clock_in_window_minutes: p.clock_in_window_minutes as number,
    clock_out_window_minutes: p.clock_out_window_minutes as number,
    missing_clock_out_after_minutes: p.missing_clock_out_after_minutes as number,
    rounding_minutes: p.rounding_minutes as number,
    self_clock_allowed: p.self_clock_allowed as boolean,
  };
}

// -- raw events ----------------------------------------------------------------------------------
const NOT_VOIDED = sql`NOT EXISTS (SELECT 1 FROM workforce.attendance_correction c WHERE c.event_id = e.id)`;

export interface NewEvent {
  siteId: string;
  employeeId: string | null;
  eventType: AttendanceEventType;
  occurredAt: Date;
  sourceType: 'device' | 'integration' | 'manual' | 'self_service' | 'correction' | 'import';
  integrationId?: string | null;
  deviceId?: string | null;
  identifierType?: string | null;
  identifierValue?: string | null;
  externalEventId?: string | null;
  recordedBy?: string | null;
}

/** Store a raw event with its validation (duplicate / invalid_time); never rejects it. */
export async function insertEvent(
  env: { tx: Queryable; tenantId: string; now: Date },
  e: NewEvent,
): Promise<{
  id: string;
  validation_status: 'valid' | 'duplicate' | 'invalid_time';
  note: string | null;
}> {
  let status: 'valid' | 'duplicate' | 'invalid_time' = 'valid';
  let note = timeValidation(e.occurredAt, env.now);
  if (note) status = 'invalid_time';
  else if (e.employeeId) {
    const near = await rows<{ event_type: string; occurred_at: unknown }>(
      env.tx,
      sql`SELECT e.event_type, e.occurred_at FROM workforce.attendance_event e
          WHERE e.employee_id = ${e.employeeId} AND e.validation_status = 'valid' AND ${NOT_VOIDED}
            AND e.occurred_at BETWEEN ${new Date(e.occurredAt.getTime() - 60_000)} AND ${new Date(e.occurredAt.getTime() + 60_000)}`,
    );
    if (
      isDuplicate(
        e.occurredAt,
        e.eventType,
        near.map((n) => ({ event_type: n.event_type, occurred_at: toDate(n.occurred_at) })),
      )
    ) {
      status = 'duplicate';
      note = 'Same event within 60 seconds';
    }
  }
  const id = uuid7();
  await env.tx.execute(sql`
    INSERT INTO workforce.attendance_event (id, tenant_id, site_id, employee_id, integration_id, device_id, event_type,
      occurred_at, received_at, identifier_type, identifier_value, external_event_id, source_type, match_status,
      validation_status, validation_note, recorded_by, created_at)
    VALUES (${id}, ${env.tenantId}, ${e.siteId}, ${e.employeeId}, ${e.integrationId ?? null}, ${e.deviceId ?? null},
      ${e.eventType}, ${e.occurredAt}, ${env.now}, ${e.identifierType ?? null}, ${e.identifierValue ?? null},
      ${e.externalEventId ?? null}, ${e.sourceType}, ${e.employeeId ? 'matched' : 'unmatched'}, ${status}, ${note},
      ${e.recordedBy ?? null}, ${env.now})`);
  return { id, validation_status: status, note };
}

// -- reconciliation ------------------------------------------------------------------------------
export interface ReconcileEnv {
  tx: Queryable;
  tenantId: string;
  now: Date;
  sink: Sink;
}

interface EntryRow {
  id: string;
  shift_instance_id: string;
  work_date: unknown;
  starts_at: unknown;
  ends_at: unknown;
  planned_minutes: number;
  breaks: { starts_at: string; ends_at: string; is_paid: boolean; name: string }[];
}

const RECORD_FIELDS = [
  'status',
  'clock_in_at',
  'clock_out_at',
  'late_minutes',
  'early_departure_minutes',
  'attended_minutes',
  'break_minutes',
  'exceptions',
  'event_count',
  'is_corrected',
] as const;

/**
 * Reconcile one employee at one plant for work dates [from, to] (plan §4.6). Locks the employee
 * row so concurrent runs serialise; upserts attendance records and recalculates their
 * working-time records (approved ones stay frozen).
 */
export async function reconcileEmployee(
  env: ReconcileEnv,
  employeeId: string,
  siteId: string,
  from: string,
  to: string,
): Promise<{ records: number; workingTime: number }> {
  const { tx, now } = env;
  await tx.execute(sql`SELECT 1 FROM workforce.employee WHERE id = ${employeeId} FOR UPDATE`);
  const site = await getSite(tx, siteId);
  if (!site) return { records: 0, workingTime: 0 };
  const tz = site.time_zone;
  const policy = await effectivePolicy(tx, siteId);
  const entries = await rows<EntryRow>(
    tx,
    sql`SELECT r.id, r.shift_instance_id, r.work_date, r.starts_at, r.ends_at, i.planned_minutes, i.breaks
        FROM workforce.roster_entry r JOIN workforce.shift_instance i ON i.id = r.shift_instance_id
        WHERE r.employee_id = ${employeeId} AND r.site_id = ${siteId} AND r.status = 'scheduled'
          AND r.work_date BETWEEN ${addDays(from, -1)}::date AND ${addDays(to, 1)}::date AND r.starts_at <= ${now}`,
  );
  const facts = entries.map((e) => ({
    id: e.id,
    shift_instance_id: e.shift_instance_id,
    work_date: dayOrNull(e.work_date)!,
    starts_at: toDate(e.starts_at),
    ends_at: toDate(e.ends_at),
  }));
  const dayStart = zonedInstant(addDays(from, -1), '00:00', tz);
  const dayEnd = zonedInstant(addDays(to, 2), '00:00', tz);
  const windowStart = new Date(
    Math.min(
      dayStart.getTime(),
      ...facts.map((f) => f.starts_at.getTime() - policy.clock_in_window_minutes * 60_000),
    ),
  );
  const windowEnd = new Date(
    Math.max(
      dayEnd.getTime(),
      ...facts.map((f) => f.ends_at.getTime() + policy.clock_out_window_minutes * 60_000),
    ),
  );
  const events = await rows<{
    id: string;
    event_type: AttendanceEventType;
    occurred_at: unknown;
    source_type: string;
    voided: boolean;
  }>(
    tx,
    sql`SELECT e.id, e.event_type, e.occurred_at, e.source_type, NOT ${NOT_VOIDED} AS voided
        FROM workforce.attendance_event e
        WHERE e.employee_id = ${employeeId} AND e.site_id = ${siteId} AND e.match_status = 'matched'
          AND e.validation_status = 'valid' AND e.occurred_at BETWEEN ${windowStart} AND ${windowEnd}`,
  );
  const live = events
    .filter((e) => !e.voided)
    .map((e) => ({ id: e.id, event_type: e.event_type, occurred_at: toDate(e.occurred_at) }));
  const correctedIds = new Set(
    events.filter((e) => e.source_type === 'correction').map((e) => e.id),
  );
  const voidedTimes = events.filter((e) => e.voided).map((e) => toDate(e.occurred_at));
  const leaves = (
    await rows<{ start_at: unknown; end_at: unknown }>(
      tx,
      sql`SELECT start_at, end_at FROM workforce.employee_availability_period
          WHERE employee_id = ${employeeId} AND approval_status = 'approved'
            AND availability_type IN ('leave', 'absence', 'training', 'temporarily_unavailable', 'other')
            AND start_at < ${windowEnd} AND end_at > ${windowStart}`,
    )
  ).map((l): Interval => ({ start: toDate(l.start_at), end: toDate(l.end_at) }));

  const computed = reconcile({
    entries: facts,
    events: live,
    leaves,
    policy,
    now,
    timeZone: tz,
  }).filter((r) => r.workDate >= from && r.workDate <= to);
  const existing = await rows<Record<string, unknown>>(
    tx,
    sql`SELECT * FROM workforce.attendance_record WHERE employee_id = ${employeeId} AND site_id = ${siteId}
        AND work_date BETWEEN ${from}::date AND ${to}::date FOR UPDATE`,
  );
  const findExisting = (r: ReconciledRecord) =>
    existing.find((x) =>
      r.rosterEntryId
        ? x.roster_entry_id === r.rosterEntryId
        : x.roster_entry_id === null && dayOrNull(x.work_date) === r.workDate,
    );

  const touched: { id: string; record: ReconciledRecord }[] = [];
  let changedCount = 0;
  for (const r of computed) {
    const eventsInRecord = live.filter(
      (e) => e.id === r.clockInEventId || e.id === r.clockOutEventId,
    );
    const windowFrom = r.scheduledStartAt
      ? r.scheduledStartAt.getTime() - policy.clock_in_window_minutes * 60_000
      : zonedInstant(r.workDate, '00:00', tz).getTime();
    const windowTo = r.scheduledEndAt
      ? r.scheduledEndAt.getTime() + policy.clock_out_window_minutes * 60_000
      : zonedInstant(addDays(r.workDate, 1), '00:00', tz).getTime();
    const isCorrected =
      eventsInRecord.some((e) => correctedIds.has(e.id)) ||
      voidedTimes.some((t) => t.getTime() >= windowFrom && t.getTime() <= windowTo);
    const values = {
      status: r.status,
      clock_in_at: r.clockInAt?.toISOString() ?? null,
      clock_out_at: r.clockOutAt?.toISOString() ?? null,
      late_minutes: r.lateMinutes,
      early_departure_minutes: r.earlyDepartureMinutes,
      attended_minutes: r.attendedMinutes,
      break_minutes: r.breakMinutes,
      exceptions: [...r.exceptions],
      event_count: r.eventCount,
      is_corrected: isCorrected,
    };
    const prior = findExisting(r);
    let id: string;
    if (prior) {
      id = prior.id as string;
      const before = {
        status: prior.status,
        clock_in_at: isoOrNull(prior.clock_in_at),
        clock_out_at: isoOrNull(prior.clock_out_at),
        late_minutes: prior.late_minutes,
        early_departure_minutes: prior.early_departure_minutes,
        attended_minutes: prior.attended_minutes,
        break_minutes: prior.break_minutes,
        exceptions: prior.exceptions,
        event_count: prior.event_count,
        is_corrected: prior.is_corrected,
      };
      const changed = RECORD_FIELDS.some(
        (f) => JSON.stringify(before[f]) !== JSON.stringify(values[f]),
      );
      await tx.execute(sql`
        UPDATE workforce.attendance_record SET status = ${r.status}, clock_in_at = ${r.clockInAt}, clock_out_at = ${r.clockOutAt},
          clock_in_event_id = ${r.clockInEventId}, clock_out_event_id = ${r.clockOutEventId}, late_minutes = ${r.lateMinutes},
          early_departure_minutes = ${r.earlyDepartureMinutes}, attended_minutes = ${r.attendedMinutes},
          break_minutes = ${r.breakMinutes}, exceptions = ${textArray(r.exceptions)}, event_count = ${r.eventCount},
          is_corrected = ${isCorrected}, scheduled_start_at = ${r.scheduledStartAt}, scheduled_end_at = ${r.scheduledEndAt},
          reconciled_at = ${now}, version = version + ${changed ? 1 : 0}
        WHERE id = ${id}`);
      if (changed) {
        changedCount += 1;
        env.sink(
          WorkforceRecord.existing('AttendanceRecord', 'attendance', {
            id,
            tenant_id: env.tenantId,
            version: prior.version as number,
          }).event(
            'record_reconciled',
            now,
            { attendance_record_id: id, employee_id: employeeId, work_date: r.workDate, ...values },
            siteId,
          ),
        );
      }
    } else {
      id = uuid7();
      await tx.execute(sql`
        INSERT INTO workforce.attendance_record (id, tenant_id, site_id, employee_id, roster_entry_id, shift_instance_id, work_date,
          scheduled_start_at, scheduled_end_at, clock_in_at, clock_out_at, clock_in_event_id, clock_out_event_id, status,
          late_minutes, early_departure_minutes, attended_minutes, break_minutes, exceptions, event_count, is_corrected,
          reconciled_at, version)
        VALUES (${id}, ${env.tenantId}, ${siteId}, ${employeeId}, ${r.rosterEntryId}, ${r.shiftInstanceId}, ${r.workDate},
          ${r.scheduledStartAt}, ${r.scheduledEndAt}, ${r.clockInAt}, ${r.clockOutAt}, ${r.clockInEventId}, ${r.clockOutEventId},
          ${r.status}, ${r.lateMinutes}, ${r.earlyDepartureMinutes}, ${r.attendedMinutes}, ${r.breakMinutes},
          ${textArray(r.exceptions)}, ${r.eventCount}, ${isCorrected}, ${now}, 1)`);
      changedCount += 1;
      env.sink(
        WorkforceRecord.created('AttendanceRecord', 'attendance', id, env.tenantId).event(
          'record_reconciled',
          now,
          { attendance_record_id: id, employee_id: employeeId, work_date: r.workDate, ...values },
          siteId,
        ),
      );
    }
    touched.push({ id, record: r });
  }
  // Unscheduled records whose events were all voided: reset (records are never deleted).
  for (const stale of existing.filter(
    (x) => !touched.some((t) => t.id === x.id) && x.roster_entry_id === null,
  )) {
    if ((stale.event_count as number) === 0) continue;
    await tx.execute(sql`
      UPDATE workforce.attendance_record SET clock_in_at = NULL, clock_out_at = NULL, clock_in_event_id = NULL,
        clock_out_event_id = NULL, status = 'unscheduled', late_minutes = 0, early_departure_minutes = 0,
        attended_minutes = 0, break_minutes = 0, exceptions = '{}', event_count = 0, is_corrected = true,
        reconciled_at = ${now}, version = version + 1
      WHERE id = ${stale.id as string}`);
    touched.push({
      id: stale.id as string,
      record: {
        rosterEntryId: null,
        shiftInstanceId: null,
        workDate: dayOrNull(stale.work_date)!,
        scheduledStartAt: null,
        scheduledEndAt: null,
        clockInAt: null,
        clockOutAt: null,
        clockInEventId: null,
        clockOutEventId: null,
        status: 'unscheduled',
        lateMinutes: 0,
        earlyDepartureMinutes: 0,
        attendedMinutes: 0,
        breakMinutes: 0,
        breakIntervals: [],
        exceptions: [],
        eventCount: 0,
      },
    });
    changedCount += 1;
  }
  const wt = await recalculateWorkingTime(env, employeeId, siteId, tz, policy, touched, entries);
  return { records: changedCount, workingTime: wt };
}

async function recalculateWorkingTime(
  env: ReconcileEnv,
  employeeId: string,
  siteId: string,
  timeZone: string,
  policy: EffectivePolicy,
  touched: { id: string; record: ReconciledRecord }[],
  entries: EntryRow[],
): Promise<number> {
  const { tx, now } = env;
  if (touched.length === 0) return 0;
  const ids = touched.map((t) => t.id);
  const existing = await rows<Record<string, unknown>>(
    tx,
    sql`SELECT * FROM workforce.working_time_record WHERE attendance_record_id = ANY(${uuidArray(ids)}) FOR UPDATE`,
  );
  const dates = [...new Set(touched.map((t) => t.record.workDate))];
  // Worked minutes at other plants on the same work dates count towards the daily threshold.
  const elsewhere = await rows<{ work_date: unknown; minutes: number }>(
    tx,
    sql`SELECT work_date, sum(worked_minutes)::int AS minutes FROM workforce.working_time_record
        WHERE employee_id = ${employeeId} AND work_date = ANY(${`{${dates.join(',')}}`}::date[])
          AND NOT (attendance_record_id = ANY(${uuidArray(ids)})) GROUP BY work_date`,
  );
  const running = new Map(elsewhere.map((e) => [dayOrNull(e.work_date)!, e.minutes]));
  const adjustments = new Map(
    (
      await rows<{ working_time_record_id: string; minutes: number }>(
        tx,
        sql`SELECT working_time_record_id, sum(minutes)::int AS minutes FROM workforce.working_time_adjustment
            WHERE status = 'approved' AND working_time_record_id IN
              (SELECT id FROM workforce.working_time_record WHERE attendance_record_id = ANY(${uuidArray(ids)}))
            GROUP BY working_time_record_id`,
      )
    ).map((a) => [a.working_time_record_id, a.minutes]),
  );
  let changed = 0;
  const ordered = [...touched].sort(
    (a, b) =>
      a.record.workDate.localeCompare(b.record.workDate) ||
      (a.record.clockInAt?.getTime() ?? 0) - (b.record.clockInAt?.getTime() ?? 0),
  );
  for (const { id, record } of ordered) {
    const entry = record.rosterEntryId
      ? entries.find((e) => e.id === record.rosterEntryId)
      : undefined;
    const prior = existing.find((x) => x.attendance_record_id === id);
    const earlier = running.get(record.workDate) ?? 0;
    const result = calculateWorkingTime({
      clockInAt: record.clockInAt,
      clockOutAt: record.clockOutAt,
      attendedMinutes: record.attendedMinutes,
      recordedBreaks: record.breakIntervals,
      schedule: entry ? { plannedMinutes: entry.planned_minutes, breaks: entry.breaks } : null,
      policy,
      timeZone,
      workedEarlierSameDay: earlier,
    });
    if (prior?.status === 'approved') {
      running.set(record.workDate, earlier + (prior.worked_minutes as number));
      continue;
    }
    running.set(record.workDate, earlier + result.workedMinutes);
    const values = [
      result.scheduledMinutes,
      result.attendedMinutes,
      result.paidBreakMinutes,
      result.unpaidBreakMinutes,
      result.workedMinutes,
      result.regularMinutes,
      result.overtimeMinutes,
      result.nightMinutes,
    ];
    const keys = [
      'scheduled_minutes',
      'attended_minutes',
      'paid_break_minutes',
      'unpaid_break_minutes',
      'worked_minutes',
      'regular_minutes',
      'overtime_minutes',
      'night_minutes',
    ];
    if (prior) {
      const same = keys.every((k, i) => prior[k] === values[i]);
      const adj = adjustments.get(prior.id as string) ?? 0;
      await tx.execute(sql`
        UPDATE workforce.working_time_record SET work_date = ${record.workDate}, scheduled_minutes = ${result.scheduledMinutes},
          attended_minutes = ${result.attendedMinutes}, paid_break_minutes = ${result.paidBreakMinutes},
          unpaid_break_minutes = ${result.unpaidBreakMinutes}, worked_minutes = ${result.workedMinutes},
          regular_minutes = ${result.regularMinutes}, overtime_minutes = ${result.overtimeMinutes},
          night_minutes = ${result.nightMinutes}, adjustment_minutes = ${adj}, calculated_at = ${now},
          calculation_version = ${CALCULATION_VERSION}, policy_id = ${policy.id}
        WHERE id = ${prior.id as string}`);
      if (!same) {
        changed += 1;
        env.sink(
          WorkforceRecord.existing('WorkingTimeRecord', 'working_time', {
            id: prior.id as string,
            tenant_id: env.tenantId,
            version: 1,
          }).event(
            'recorded',
            now,
            {
              working_time_record_id: prior.id,
              employee_id: employeeId,
              work_date: record.workDate,
              ...Object.fromEntries(keys.map((k, i) => [k, values[i]])),
            },
            siteId,
          ),
        );
      }
    } else {
      const wtId = uuid7();
      await tx.execute(sql`
        INSERT INTO workforce.working_time_record (id, tenant_id, site_id, employee_id, attendance_record_id, work_date,
          scheduled_minutes, attended_minutes, paid_break_minutes, unpaid_break_minutes, worked_minutes, regular_minutes,
          overtime_minutes, night_minutes, adjustment_minutes, status, calculated_at, calculation_version, policy_id)
        VALUES (${wtId}, ${env.tenantId}, ${siteId}, ${employeeId}, ${id}, ${record.workDate}, ${result.scheduledMinutes},
          ${result.attendedMinutes}, ${result.paidBreakMinutes}, ${result.unpaidBreakMinutes}, ${result.workedMinutes},
          ${result.regularMinutes}, ${result.overtimeMinutes}, ${result.nightMinutes}, 0, 'open', ${now},
          ${CALCULATION_VERSION}, ${policy.id})`);
      changed += 1;
      env.sink(
        WorkforceRecord.created('WorkingTimeRecord', 'working_time', wtId, env.tenantId).event(
          'recorded',
          now,
          {
            working_time_record_id: wtId,
            employee_id: employeeId,
            work_date: record.workDate,
            ...Object.fromEntries(keys.map((k, i) => [k, values[i]])),
          },
          siteId,
        ),
      );
    }
  }
  return changed;
}

/** Reconcile the local dates around `instants` (the day before and after, for night shifts). */
export async function reconcileAround(
  env: ReconcileEnv,
  employeeId: string,
  siteId: string,
  instants: Date[],
) {
  const site = await getSite(env.tx, siteId);
  if (!site || instants.length === 0) return { records: 0, workingTime: 0 };
  const days = instants.map((i) => localDate(i, site.time_zone)).sort();
  return reconcileEmployee(
    env,
    employeeId,
    siteId,
    addDays(days[0]!, -1),
    addDays(days.at(-1)!, 1),
  );
}

// -- self service --------------------------------------------------------------------------------
/**
 * The employee linked to the calling user. Self-service runs without workforce permissions:
 * the transaction's plant scope is widened only to find the link, then narrowed to the
 * employee's own plants.
 */
export async function linkedEmployee(tx: Queryable, userId: string): Promise<EmployeeRow | null> {
  await tx.execute(sql`SELECT set_config('app.site_ids', '*', true)`);
  const found = await one<{ id: string }>(
    tx,
    sql`SELECT id FROM workforce.employee WHERE user_id = ${userId}`,
  );
  if (!found) {
    await tx.execute(sql`SELECT set_config('app.site_ids', '{}', true)`);
    return null;
  }
  const sites = await rows<{ site_id: string }>(
    tx,
    sql`SELECT site_id FROM workforce.employee_site WHERE employee_id = ${found.id} AND status = 'active'`,
  );
  await tx.execute(
    sql`SELECT set_config('app.site_ids', ${`{${sites.map((s) => s.site_id).join(',')}}`}, true)`,
  );
  return getEmployee(tx, found.id);
}

export async function requireLinkedEmployee(ctx: CommandContext): Promise<EmployeeRow> {
  const e = await linkedEmployee(ctx.tx, ctx.principal.id);
  if (!e) {
    throw new PermissionDenied('Your user is not linked to an employee', {
      code: 'SELF_SERVICE_NOT_LINKED',
    });
  }
  return e;
}

// -- commands ------------------------------------------------------------------------------------
async function eventView(db: Queryable, id: string) {
  const e = await one<Record<string, unknown>>(
    db,
    sql`SELECT e.*, d.device_code, NOT ${NOT_VOIDED} AS is_voided FROM workforce.attendance_event e
        LEFT JOIN workforce.attendance_device d ON d.id = e.device_id WHERE e.id = ${id}`,
  );
  return {
    id,
    site_id: e!.site_id as string,
    employee_id: (e!.employee_id as string) ?? null,
    event_type: e!.event_type as string,
    occurred_at: iso(e!.occurred_at),
    source_type: e!.source_type as string,
    match_status: e!.match_status as string,
    validation_status: e!.validation_status as string,
    validation_note: (e!.validation_note as string) ?? null,
    device_code: (e!.device_code as string) ?? null,
    is_voided: Boolean(e!.is_voided),
  };
}

async function requireDevice(db: Queryable, deviceId: string, siteId: string) {
  const d = await one<{ site_id: string; status: string }>(
    db,
    sql`SELECT site_id, status FROM workforce.attendance_device WHERE id = ${deviceId}`,
  );
  if (!d) throw invalid('NOT_FOUND', 'Device not found', 'device_id');
  if (d.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The device belongs to another plant', 'device_id');
  if (d.status !== 'active') throw invalid('INACTIVE', 'The device is not active', 'device_id');
}

export const RecordAttendanceEvent = defineCommand({
  type: 'workforce.RecordAttendanceEvent.v1',
  permission: null,
  schema: ManualAttendanceEventBody.extend({ site_id: z.uuid().nullish() }),
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const siteId = body.site_id ?? e.primary_site_id;
    authorize(ctx.principal, P.ATTENDANCE_RECORD, siteId);
    await requireMembership(ctx.tx, e, siteId);
    if (body.device_id) await requireDevice(ctx.tx, body.device_id, siteId);
    const occurredAt = new Date(body.occurred_at);
    const result = await insertEvent(ctx, {
      siteId,
      employeeId: e.id,
      eventType: body.event_type,
      occurredAt,
      sourceType: 'manual',
      deviceId: body.device_id ?? null,
      recordedBy: ctx.principal.id,
    });
    if (result.validation_status === 'invalid_time') {
      throw invalid('INVALID_TIME', result.note ?? 'Invalid timestamp', 'occurred_at');
    }
    ctx.track(
      WorkforceRecord.created('AttendanceEvent', 'attendance', result.id, ctx.tenantId).event(
        'events_received',
        ctx.now,
        {
          employee_id: e.id,
          event_ids: [result.id],
          source_type: 'manual',
          accepted: result.validation_status === 'valid' ? 1 : 0,
          duplicates: result.validation_status === 'duplicate' ? 1 : 0,
          reason: body.reason ?? null,
        },
        siteId,
      ),
    );
    await reconcileAround({ ...ctx, sink: commandSink(ctx) }, e.id, siteId, [occurredAt]);
    return eventView(ctx.tx, result.id);
  },
});

export const SelfClock = defineCommand({
  type: 'workforce.SelfClock.v1',
  permission: null,
  schema: SelfClockBody,
  successStatus: 201,
  async handle(body, ctx) {
    const e = await requireLinkedEmployee(ctx);
    if (e.employment_status !== 'active') {
      throw new Conflict('Your employment is not active', { code: 'EMPLOYEE_NOT_ACTIVE' });
    }
    const policy = await effectivePolicy(ctx.tx, e.primary_site_id);
    if (!policy.self_clock_allowed) {
      throw new PermissionDenied('Self clock-in is not enabled at your plant', {
        code: 'SELF_CLOCK_DISABLED',
      });
    }
    await ctx.tx.execute(sql`SELECT 1 FROM workforce.employee WHERE id = ${e.id} FOR UPDATE`);
    const result = await insertEvent(ctx, {
      siteId: e.primary_site_id,
      employeeId: e.id,
      eventType: body.event_type,
      occurredAt: ctx.now,
      sourceType: 'self_service',
      recordedBy: ctx.principal.id,
    });
    ctx.track(
      WorkforceRecord.created('AttendanceEvent', 'attendance', result.id, ctx.tenantId).event(
        'events_received',
        ctx.now,
        {
          employee_id: e.id,
          event_ids: [result.id],
          source_type: 'self_service',
          accepted: result.validation_status === 'valid' ? 1 : 0,
          duplicates: result.validation_status === 'duplicate' ? 1 : 0,
        },
        e.primary_site_id,
      ),
    );
    await reconcileAround({ ...ctx, sink: commandSink(ctx) }, e.id, e.primary_site_id, [ctx.now]);
    return eventView(ctx.tx, result.id);
  },
});

export const CorrectAttendance = defineCommand({
  type: 'workforce.CorrectAttendance.v1',
  permission: null,
  schema: AttendanceCorrectionBody,
  successStatus: 201,
  async handle(body, ctx) {
    const reason = reasonRequired(body.reason);
    let siteId: string;
    let employeeId: string;
    let eventId: string | null = null;
    let newEventId: string | null = null;
    const instants: Date[] = [];
    let original: Record<string, unknown> | null = null;
    if (body.correction_type !== 'add_event') {
      if (!body.event_id) throw invalid('EVENT_REQUIRED', 'The event is required', 'event_id');
      // attendance_event is append-only (no UPDATE grant, so no row lock): serialize on the employee
      // and let uq_attendance_correction_void catch a concurrent second correction.
      original = await one<Record<string, unknown>>(
        ctx.tx,
        sql`SELECT * FROM workforce.attendance_event WHERE id = ${body.event_id}`,
      );
      if (!original) throw new NotFound('Attendance event not found', { code: 'NOT_FOUND' });
      if (original.employee_id) {
        await ctx.tx.execute(
          sql`SELECT 1 FROM workforce.employee WHERE id = ${original.employee_id as string} FOR UPDATE`,
        );
      }
      const voided = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.attendance_correction WHERE event_id = ${body.event_id}`,
      );
      if (voided)
        throw new Conflict('The event was already corrected', { code: 'EVENT_ALREADY_VOIDED' });
      eventId = body.event_id;
      instants.push(toDate(original.occurred_at));
    }
    if (body.correction_type === 'void_event') {
      siteId = original!.site_id as string;
      if (!original!.employee_id)
        throw invalid('UNMATCHED_EVENT', 'Unmatched events are matched, not voided', 'event_id');
      employeeId = original!.employee_id as string;
    } else {
      const target = body.employee_id ?? (original?.employee_id as string | undefined);
      if (!target) throw invalid('EMPLOYEE_REQUIRED', 'The employee is required', 'employee_id');
      const e = await getEmployee(ctx.tx, target, { forUpdate: true });
      employeeId = e.id;
      siteId = (original?.site_id as string | undefined) ?? e.primary_site_id;
      await requireMembership(ctx.tx, e, siteId);
      if (body.correction_type === 'match_event' && original!.match_status === 'matched') {
        throw new Conflict('The event is already matched', { code: 'EVENT_ALREADY_MATCHED' });
      }
      const eventType =
        body.correction_type === 'match_event'
          ? (original!.event_type as AttendanceEventType)
          : body.event_type;
      const occurred =
        body.correction_type === 'match_event'
          ? toDate(original!.occurred_at)
          : body.occurred_at
            ? new Date(body.occurred_at)
            : null;
      if (!eventType || !occurred)
        throw invalid('EVENT_DETAILS_REQUIRED', 'Event type and time are required', 'occurred_at');
      const inserted = await insertEvent(ctx, {
        siteId,
        employeeId,
        eventType,
        occurredAt: occurred,
        sourceType: 'correction',
        integrationId: null,
        deviceId: (original?.device_id as string) ?? null,
        recordedBy: ctx.principal.id,
      });
      if (inserted.validation_status === 'invalid_time')
        throw invalid('INVALID_TIME', inserted.note ?? 'Invalid time', 'occurred_at');
      newEventId = inserted.id;
      instants.push(occurred);
    }
    authorize(ctx.principal, P.ATTENDANCE_CORRECT, siteId);
    const correctionId = uuid7();
    await withConflicts(
      ctx,
      {
        uq_attendance_correction_void: {
          code: 'EVENT_ALREADY_VOIDED',
          message: 'The event was already corrected',
        },
      },
      () =>
        ctx.tx.execute(sql`
        INSERT INTO workforce.attendance_correction (id, tenant_id, site_id, employee_id, correction_type, event_id, new_event_id,
          reason, corrected_by, corrected_at)
        VALUES (${correctionId}, ${ctx.tenantId}, ${siteId}, ${employeeId}, ${body.correction_type}, ${eventId}, ${newEventId},
          ${reason}, ${ctx.principal.id}, ${ctx.now})`),
    );
    ctx.track(
      WorkforceRecord.created(
        'AttendanceCorrection',
        'attendance',
        correctionId,
        ctx.tenantId,
      ).event(
        'corrected',
        ctx.now,
        {
          correction_id: correctionId,
          employee_id: employeeId,
          correction_type: body.correction_type,
          event_id: eventId,
          new_event_id: newEventId,
          reason,
        },
        siteId,
      ),
    );
    await reconcileAround({ ...ctx, sink: commandSink(ctx) }, employeeId, siteId, instants);
    return {
      id: correctionId,
      correction_type: body.correction_type,
      event_id: eventId,
      new_event_id: newEventId,
      employee_id: employeeId,
    };
  },
});

export const MAX_RECONCILE_DAYS = 31;

export const ReconcileAttendance = defineCommand({
  type: 'workforce.ReconcileAttendance.v1',
  permission: P.ATTENDANCE_CORRECT,
  schema: ReconcileAttendanceBody,
  async handle({ site_id, from, to, employee_id }, ctx) {
    await requireActiveSite(ctx.tx, site_id);
    if (to < from) throw invalid('INVALID_RANGE', '"to" is before "from"', 'to');
    if (daysBetween(from, to) + 1 > MAX_RECONCILE_DAYS)
      throw invalid('RANGE_TOO_LARGE', `At most ${MAX_RECONCILE_DAYS} days`, 'to');
    const employees = employee_id
      ? [employee_id]
      : (
          await rows<{ employee_id: string }>(
            ctx.tx,
            sql`SELECT DISTINCT employee_id FROM workforce.employee_site WHERE site_id = ${site_id} ORDER BY employee_id`,
          )
        ).map((r) => r.employee_id);
    let records = 0;
    let workingTime = 0;
    for (const id of employees) {
      const r = await reconcileEmployee({ ...ctx, sink: commandSink(ctx) }, id, site_id, from, to);
      records += r.records;
      workingTime += r.workingTime;
    }
    ctx.audit({ resourceType: 'attendance_record', resourceId: null });
    return { employees: employees.length, records, working_time_records: workingTime };
  },
});

// -- devices -------------------------------------------------------------------------------------
export function deviceView(d: Record<string, unknown>): AttendanceDevice {
  const status = d.status as AttendanceDevice['status'];
  return {
    id: d.id as string,
    site_id: d.site_id as string,
    integration_id: (d.integration_id as string) ?? null,
    device_code: d.device_code as string,
    name: d.name as string,
    device_type: d.device_type as AttendanceDevice['device_type'],
    manufacturer: (d.manufacturer as string) ?? null,
    model: (d.model as string) ?? null,
    serial_number: (d.serial_number as string) ?? null,
    location_description: (d.location_description as string) ?? null,
    status,
    last_seen_at: isoOrNull(d.last_seen_at),
    allowed_actions: DEVICE_LIFECYCLE.allowedActions(status),
    version: d.version as number,
    created_at: iso(d.created_at),
  };
}

const getDevice = async (db: Queryable, id: string) => {
  const d = await one<
    Record<string, unknown> & {
      id: string;
      tenant_id: string;
      version: number;
      site_id: string;
      status: string;
    }
  >(db, sql`SELECT * FROM workforce.attendance_device WHERE id = ${id}`);
  if (!d) throw new NotFound('Device not found', { code: 'NOT_FOUND' });
  return d;
};

async function requireIntegrationAtSite(db: Queryable, integrationId: string, siteId: string) {
  const i = await one<{ site_id: string; status: string }>(
    db,
    sql`SELECT site_id, status FROM workforce.attendance_integration WHERE id = ${integrationId}`,
  );
  if (!i) throw invalid('NOT_FOUND', 'Integration not found', 'integration_id');
  if (i.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The integration belongs to another plant', 'integration_id');
}

const DEVICE_CODE_CONFLICT = {
  uq_attendance_device_code: { code: 'CODE_EXISTS', message: 'The device code is already used' },
};

export const CreateAttendanceDevice = defineCommand({
  type: 'workforce.CreateAttendanceDevice.v1',
  permission: P.ATTENDANCE_INTEGRATION,
  schema: CreateAttendanceDeviceBody,
  successStatus: 201,
  async handle(body, ctx) {
    await requireActiveSite(ctx.tx, body.site_id);
    if (body.integration_id)
      await requireIntegrationAtSite(ctx.tx, body.integration_id, body.site_id);
    const id = uuid7();
    const code = body.device_code.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._/-]*$/.test(code))
      throw invalid('INVALID_CODE', 'Code: letters, digits and . _ / - only', 'device_code');
    await withConflicts(ctx, DEVICE_CODE_CONFLICT, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.attendance_device (id, tenant_id, site_id, integration_id, device_code, name, device_type,
          manufacturer, model, serial_number, location_description, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id}, ${body.integration_id ?? null}, ${code}, ${body.name}, ${body.device_type},
          ${body.manufacturer ?? null}, ${body.model ?? null}, ${body.serial_number ?? null}, ${body.location_description ?? null},
          'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'attendance_device', resourceId: id });
    return deviceView(await getDevice(ctx.tx, id));
  },
});

export const UpdateAttendanceDevice = defineCommand({
  type: 'workforce.UpdateAttendanceDevice.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateAttendanceDeviceBody }),
  async handle({ id, changes }, ctx) {
    const d = await getDevice(ctx.tx, id);
    authorize(ctx.principal, P.ATTENDANCE_INTEGRATION, d.site_id);
    const record = WorkforceRecord.existing('AttendanceDevice', 'attendance', d);
    ctx.requireVersion(record);
    if (changes.integration_id)
      await requireIntegrationAtSite(ctx.tx, changes.integration_id, d.site_id);
    const fields = (
      [
        'integration_id',
        'name',
        'device_type',
        'manufacturer',
        'model',
        'serial_number',
        'location_description',
      ] as const
    ).filter((f) => changes[f] !== undefined);
    record.event('device_updated', ctx.now, { device_id: id }, d.site_id);
    const sets = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(
      ctx.tx,
      'attendance_device',
      id,
      record.persistedVersion,
      sql.join(sets, sql`, `),
    );
    return deviceView(await getDevice(ctx.tx, id));
  },
});

export const ChangeAttendanceDeviceStatus = defineCommand({
  type: 'workforce.ChangeAttendanceDeviceStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(DEVICE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const d = await getDevice(ctx.tx, id);
    authorize(ctx.principal, P.ATTENDANCE_INTEGRATION, d.site_id);
    const record = WorkforceRecord.existing('AttendanceDevice', 'attendance', d);
    ctx.requireVersion(record);
    const to = DEVICE_LIFECYCLE.target(d.status as AttendanceDevice['status'], action);
    record
      .event('device_status_changed', ctx.now, { device_id: id, from: d.status, to }, d.site_id)
      .transition(action, d.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'attendance_device',
      id,
      record.persistedVersion,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return deviceView(await getDevice(ctx.tx, id));
  },
});

// -- integrations and API keys -------------------------------------------------------------------
export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

function newKey(id: string) {
  const secret = randomBytes(32).toString('base64url');
  return { apiKey: `${id}.${secret}`, hash: hashSecret(secret), hint: `…${secret.slice(-4)}` };
}

/** Constant-time comparison of a presented secret with the stored SHA-256. */
export function secretMatches(secret: string, storedHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function integrationView(i: Record<string, unknown>): AttendanceIntegration {
  return {
    id: i.id as string,
    site_id: i.site_id as string,
    code: i.code as string,
    name: i.name as string,
    provider: (i.provider as string) ?? null,
    integration_type: i.integration_type as AttendanceIntegration['integration_type'],
    configuration: (i.configuration as Record<string, unknown>) ?? {},
    key_hint: i.key_hint as string,
    status: i.status as 'active' | 'revoked',
    last_used_at: isoOrNull(i.last_used_at),
    last_sync_at: isoOrNull(i.last_sync_at),
    version: i.version as number,
    created_at: iso(i.created_at),
  };
}

const getIntegration = async (db: Queryable, id: string) => {
  const i = await one<
    Record<string, unknown> & {
      id: string;
      tenant_id: string;
      version: number;
      site_id: string;
      status: string;
    }
  >(db, sql`SELECT * FROM workforce.attendance_integration WHERE id = ${id}`);
  if (!i) throw new NotFound('Integration not found', { code: 'NOT_FOUND' });
  return i;
};

const SECRET_KEYS = /secret|password|token|api[_-]?key|credential/i;

export const CreateAttendanceIntegration = defineCommand({
  type: 'workforce.CreateAttendanceIntegration.v1',
  permission: P.ATTENDANCE_INTEGRATION,
  schema: CreateAttendanceIntegrationBody,
  successStatus: 201,
  async handle(body, ctx) {
    await requireActiveSite(ctx.tx, body.site_id);
    const badKey = Object.keys(body.configuration).find((k) => SECRET_KEYS.test(k));
    if (badKey)
      throw invalid(
        'SECRET_IN_CONFIGURATION',
        'Do not store credentials in the configuration',
        `configuration.${badKey}`,
      );
    const code = body.code.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9._/-]*$/.test(code))
      throw invalid('INVALID_CODE', 'Code: letters, digits and . _ / - only', 'code');
    const id = uuid7();
    const key = newKey(id);
    await withConflicts(
      ctx,
      {
        uq_attendance_integration_code: {
          code: 'CODE_EXISTS',
          message: 'The integration code is already used',
        },
      },
      () =>
        ctx.tx.execute(sql`
        INSERT INTO workforce.attendance_integration (id, tenant_id, site_id, code, name, provider, integration_type, configuration,
          key_hash, key_hint, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id}, ${code}, ${body.name}, ${body.provider ?? null}, ${body.integration_type},
          ${JSON.stringify(body.configuration)}::jsonb, ${key.hash}, ${key.hint}, 'active', 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'attendance_integration', resourceId: id });
    // The key is shown once; the idempotency record stores only this response for replays.
    return { ...integrationView(await getIntegration(ctx.tx, id)), api_key: key.apiKey };
  },
});

export const IntegrationKeyAction = defineCommand({
  type: 'workforce.AttendanceIntegrationKeyAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(['rotate-key', 'revoke']) }),
  async handle({ id, action }, ctx) {
    const i = await getIntegration(ctx.tx, id);
    authorize(ctx.principal, P.ATTENDANCE_INTEGRATION, i.site_id);
    const record = WorkforceRecord.existing('AttendanceIntegration', 'attendance', i);
    ctx.requireVersion(record);
    if (i.status !== 'active')
      throw new Conflict('The integration is revoked', { code: 'INVALID_STATE_TRANSITION' });
    if (action === 'revoke') {
      record
        .event('integration_revoked', ctx.now, { integration_id: id }, i.site_id)
        .transition('revoke', 'active', 'revoked', ctx.now);
      await guardedUpdate(
        ctx.tx,
        'attendance_integration',
        id,
        record.persistedVersion,
        sql`status = 'revoked', version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
      );
      ctx.track(record);
      return integrationView(await getIntegration(ctx.tx, id));
    }
    const key = newKey(id);
    record.event('integration_key_rotated', ctx.now, { integration_id: id }, i.site_id);
    await guardedUpdate(
      ctx.tx,
      'attendance_integration',
      id,
      record.persistedVersion,
      sql`key_hash = ${key.hash}, key_hint = ${key.hint}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return { ...integrationView(await getIntegration(ctx.tx, id)), api_key: key.apiKey };
  },
});

/** Batch from an integration principal (plan §5.3). The integration id travels in the payload. */
export const IngestAttendanceBatch = defineCommand({
  type: 'workforce.IngestAttendanceBatch.v1',
  permission: P.ATTENDANCE_INGEST,
  // Integration principals hold only the ingest permission: scope the transaction by it.
  scopePermission: P.ATTENDANCE_INGEST,
  schema: AttendanceBatch.extend({ integration_id: z.uuid(), site_id: z.uuid() }),
  async handle(body, ctx): Promise<AttendanceIngestResult> {
    if (body.events.length > MAX_ATTENDANCE_BATCH) {
      throw invalid(
        'BATCH_TOO_LARGE',
        `At most ${MAX_ATTENDANCE_BATCH} events per batch`,
        'events',
      );
    }
    const integration = await getIntegration(ctx.tx, body.integration_id);
    if (integration.status !== 'active' || integration.site_id !== body.site_id) {
      throw new PermissionDenied('The integration is not active', { code: 'INVALID_API_KEY' });
    }
    const startedAt = ctx.now;
    const results: AttendanceIngestResult['results'] = [];
    const affected = new Map<string, Date[]>();
    const devices = new Map(
      (
        await rows<{ id: string; device_code: string; status: string }>(
          ctx.tx,
          sql`SELECT id, device_code, status FROM workforce.attendance_device WHERE site_id = ${body.site_id}`,
        )
      ).map((d) => [d.device_code, d]),
    );
    const seenDevices = new Set<string>();
    for (const [index, input] of body.events.entries()) {
      if (input.external_event_id) {
        const dup = await one<{ id: string }>(
          ctx.tx,
          sql`SELECT id FROM workforce.attendance_event WHERE tenant_id = ${ctx.tenantId}
              AND integration_id = ${body.integration_id} AND external_event_id = ${input.external_event_id}`,
        );
        if (dup) {
          results.push({
            index,
            status: 'duplicate',
            event_id: dup.id,
            reason: 'Already received',
          });
          continue;
        }
      }
      let deviceId: string | null = null;
      if (input.device_code) {
        const d = devices.get(input.device_code.toUpperCase());
        if (!d || d.status === 'retired') {
          results.push({ index, status: 'rejected', event_id: null, reason: 'Unknown device' });
          continue;
        }
        deviceId = d.id;
        seenDevices.add(d.id);
      }
      let employeeId: string | null = null;
      if (input.identifier_type && input.identifier_value) {
        const m = await one<{ employee_id: string }>(
          ctx.tx,
          sql`SELECT employee_id FROM workforce.employee_identifier
              WHERE identifier_type = ${input.identifier_type} AND value = ${input.identifier_value} AND status = 'active'
                AND (integration_id IS NULL OR integration_id = ${body.integration_id})
              ORDER BY integration_id NULLS LAST LIMIT 1`,
        );
        employeeId = m?.employee_id ?? null;
      } else if (input.employee_number) {
        employeeId =
          (
            await one<{ id: string }>(
              ctx.tx,
              sql`SELECT id FROM workforce.employee WHERE employee_number = ${input.employee_number}`,
            )
          )?.id ?? null;
      }
      if (employeeId) {
        const member = await one(
          ctx.tx,
          sql`SELECT 1 FROM workforce.employee_site WHERE employee_id = ${employeeId} AND site_id = ${body.site_id}`,
        );
        if (!member) employeeId = null;
      }
      const occurredAt = new Date(input.occurred_at);
      const inserted = await insertEvent(ctx, {
        siteId: body.site_id,
        employeeId,
        eventType: input.event_type,
        occurredAt,
        sourceType: deviceId ? 'device' : 'integration',
        integrationId: body.integration_id,
        deviceId,
        identifierType: input.identifier_type ?? (input.employee_number ? 'employee_number' : null),
        identifierValue: input.identifier_value ?? input.employee_number ?? null,
        externalEventId: input.external_event_id ?? null,
      });
      const status =
        inserted.validation_status === 'invalid_time'
          ? 'invalid'
          : inserted.validation_status === 'duplicate'
            ? 'duplicate'
            : employeeId
              ? 'accepted'
              : 'unmatched';
      results.push({
        index,
        status,
        event_id: inserted.id,
        reason: inserted.note ?? (employeeId ? null : 'No employee matches the identifier'),
      });
      if (status === 'accepted' && employeeId)
        affected.set(employeeId, [...(affected.get(employeeId) ?? []), occurredAt]);
    }
    for (const [employeeId, instants] of [...affected.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      await reconcileAround({ ...ctx, sink: commandSink(ctx) }, employeeId, body.site_id, instants);
    }
    const count = (s: string) => results.filter((r) => r.status === s).length;
    const summary = {
      received: body.events.length,
      accepted: count('accepted'),
      duplicates: count('duplicate'),
      invalid: count('invalid') + count('rejected'),
      unmatched: count('unmatched'),
    };
    await ctx.tx.execute(sql`
      INSERT INTO workforce.attendance_sync_log (id, tenant_id, site_id, integration_id, started_at, finished_at, received,
        accepted, duplicates, invalid, unmatched, status, error)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${body.site_id}, ${body.integration_id}, ${startedAt}, ${ctx.now}, ${summary.received},
        ${summary.accepted}, ${summary.duplicates}, ${summary.invalid}, ${summary.unmatched},
        ${summary.accepted + summary.duplicates === summary.received ? 'completed' : 'partial'}, NULL)`);
    await ctx.tx.execute(
      sql`UPDATE workforce.attendance_integration SET last_used_at = ${ctx.now}, last_sync_at = ${ctx.now} WHERE id = ${body.integration_id}`,
    );
    if (seenDevices.size) {
      await ctx.tx.execute(
        sql`UPDATE workforce.attendance_device SET last_seen_at = ${ctx.now} WHERE id = ANY(${uuidArray([...seenDevices])})`,
      );
    }
    ctx.track(
      WorkforceRecord.existing('AttendanceIntegration', 'attendance', {
        id: body.integration_id,
        tenant_id: ctx.tenantId,
        version: integration.version,
      }).event(
        'events_received',
        ctx.now,
        { integration_id: body.integration_id, ...summary },
        body.site_id,
      ),
    );
    ctx.audit({ resourceType: 'attendance_integration', resourceId: body.integration_id });
    return { ...summary, results };
  },
});

export const ATTENDANCE_COMMANDS = [
  RecordAttendanceEvent,
  SelfClock,
  CorrectAttendance,
  ReconcileAttendance,
  CreateAttendanceDevice,
  UpdateAttendanceDevice,
  ChangeAttendanceDeviceStatus,
  CreateAttendanceIntegration,
  IntegrationKeyAction,
  IngestAttendanceBatch,
];

export { todayIn };
