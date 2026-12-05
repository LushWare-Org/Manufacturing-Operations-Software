/**
 * Read models (plan §5.1, §6). Every query runs in a transaction whose plant scope is the set
 * of plants where the caller holds the read permission (RLS does the filtering).
 */
import { sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type {
  AttendanceEvent,
  AttendanceEventQuery,
  AttendanceQuery,
  AttendanceRecord,
  CategoryKind,
  EmployeeAvailability,
  EmployeeListQuery,
  EmployeeQualificationStatus,
  MyWork,
  QualificationCheckBody,
  QualificationReport,
  RosterEntry,
  ShiftInstance,
  SkillMatrix,
  WorkforceAvailabilityQuery,
  WorkforceDashboard,
  WorkforceDashboardQuery,
  WorkingTimeSummary,
  WorkingTimeSummaryQuery,
  WorkOrderWorkforce,
} from '@mom/contracts';
import { NotFound } from '@mom/kernel';
import { decodeCursor, encodeCursor, type Queryable } from '@mom/service-kit';
import { availabilitySegments, availableMinutes } from '../domain/availability';
import { displayName } from '../domain/lifecycle';
import { applicableRequirements } from '../domain/qualification';
import {
  addDays,
  localDate,
  minutesBetween,
  monthStart,
  weekStart,
  zonedInstant,
} from '../domain/time';
import {
  csv,
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  uuidArray,
  where,
} from '../infrastructure/sql';
import { effectivePolicy } from './attendance';
import { taskViews, timeLogView, TASK_SELECT } from './assignments';
import {
  employeeSummaries,
  getSite,
  hiddenSummary,
  summary,
  todayIn,
  type EmployeeRow,
} from './common';
import { employeeViews } from './employees';
import {
  certificationRows,
  certificationViews,
  employeeSkills,
  qualify,
  requirementFacts,
  requirementView,
  targetChain,
  chainRequirements,
} from './qualifications';
import { scaleLevels } from './catalogs';

// -- employees -----------------------------------------------------------------------------------
export async function listEmployees(db: Queryable, q: z.output<typeof EmployeeListQuery>) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const statuses = csv(q.status);
  const after = decodeCursor(q.cursor);
  const list = await rows<EmployeeRow>(
    db,
    sql`SELECT e.* FROM workforce.employee e WHERE ${where([
      q.site_id
        ? sql`EXISTS (SELECT 1 FROM workforce.employee_site s WHERE s.employee_id = e.id AND s.site_id = ${q.site_id} AND s.status = 'active')`
        : null,
      q.department_id ? sql`e.department_id = ${q.department_id}` : null,
      q.job_title_id ? sql`e.job_title_id = ${q.job_title_id}` : null,
      q.employee_category_id ? sql`e.employee_category_id = ${q.employee_category_id}` : null,
      q.category_kind
        ? sql`e.employee_category_id IN (SELECT id FROM workforce.employee_category WHERE category_kind = ${q.category_kind})`
        : null,
      statuses.length
        ? sql`e.employment_status IN (${sql.join(
            statuses.map((s) => sql`${s}`),
            sql`, `,
          )})`
        : null,
      q.skill_id
        ? sql`EXISTS (SELECT 1 FROM workforce.employee_skill k WHERE k.employee_id = e.id AND k.skill_id = ${q.skill_id} AND k.status = 'active')`
        : null,
      q.manager_id ? sql`e.reporting_manager_id = ${q.manager_id}` : null,
      term
        ? sql`(e.employee_number ILIKE ${term} OR e.first_name ILIKE ${term} OR e.last_name ILIKE ${term}
                  OR e.preferred_name ILIKE ${term} OR e.work_email ILIKE ${term})`
        : null,
      after ? sql`e.id > ${after}` : null,
    ])} ORDER BY e.id LIMIT ${q.limit + 1}`,
  );
  const items = await employeeViews(db, list.slice(0, q.limit));
  const last = list.length > q.limit ? list[q.limit - 1] : undefined;
  return { items, next_cursor: last ? encodeCursor(last.id) : null };
}

export async function employmentHistory(db: Queryable, employeeId: string) {
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.employee_employment_event WHERE employee_id = ${employeeId} ORDER BY effective_date DESC, recorded_at DESC`,
  );
  return list.map((h) => ({
    id: h.id as string,
    employee_id: h.employee_id as string,
    event_type: h.event_type as never,
    effective_date: dayOrNull(h.effective_date)!,
    details: h.details as Record<string, unknown>,
    reason: (h.reason as string) ?? null,
    recorded_by: (h.recorded_by as string) ?? null,
    recorded_at: iso(h.recorded_at),
  }));
}

// -- skills and qualification --------------------------------------------------------------------
export async function skillMatrix(
  db: Queryable,
  q: {
    site_id?: string;
    department_id?: string;
    skill_category_id?: string;
    category_kind?: CategoryKind;
  },
  now: Date,
): Promise<SkillMatrix> {
  const skills = await rows<{
    id: string;
    code: string;
    name: string;
    proficiency_scale_id: string;
  }>(
    db,
    sql`SELECT id, code, name, proficiency_scale_id FROM workforce.skill WHERE status = 'active'
        ${q.skill_category_id ? sql`AND skill_category_id = ${q.skill_category_id}` : sql``} ORDER BY code`,
  );
  const levels = await scaleLevels(
    db,
    skills.map((s) => s.proficiency_scale_id),
  );
  const people = await rows<EmployeeRow>(
    db,
    sql`SELECT e.* FROM workforce.employee e WHERE ${where([
      sql`e.employment_status IN ('active', 'onboarding')`,
      q.site_id
        ? sql`EXISTS (SELECT 1 FROM workforce.employee_site s WHERE s.employee_id = e.id AND s.site_id = ${q.site_id} AND s.status = 'active')`
        : null,
      q.department_id ? sql`e.department_id = ${q.department_id}` : null,
      q.category_kind
        ? sql`e.employee_category_id IN (SELECT id FROM workforce.employee_category WHERE category_kind = ${q.category_kind})`
        : null,
    ])} ORDER BY e.last_name, e.first_name LIMIT 1000`,
  );
  const held = people.length
    ? await rows<{
        employee_id: string;
        skill_id: string;
        level_rank: number;
        status: string;
        valid_until: unknown;
      }>(
        db,
        sql`SELECT employee_id, skill_id, level_rank, status, valid_until FROM workforce.employee_skill
            WHERE employee_id = ANY(${uuidArray(people.map((p) => p.id))}) AND status <> 'revoked'`,
      )
    : [];
  const today = localDate(now, 'UTC');
  const scaleOf = new Map(skills.map((s) => [s.id, s.proficiency_scale_id]));
  return {
    skills: skills.map((s) => {
      const l = levels.get(s.proficiency_scale_id) ?? [];
      return {
        id: s.id,
        code: s.code,
        name: s.name,
        max_rank: Math.max(0, ...l.map((x) => x.rank)),
        levels: l,
      };
    }),
    rows: people.map((p) => ({
      employee: summary(p),
      skills: Object.fromEntries(
        held
          .filter((h) => h.employee_id === p.id && scaleOf.has(h.skill_id))
          .map((h) => {
            const name =
              levels.get(scaleOf.get(h.skill_id)!)?.find((l) => l.rank === h.level_rank)?.name ??
              `Level ${h.level_rank}`;
            const until = dayOrNull(h.valid_until);
            return [
              h.skill_id,
              {
                level_rank: h.level_rank,
                level_name: name,
                is_valid: h.status === 'active' && (!until || until >= today),
              },
            ];
          }),
      ),
    })),
  };
}

export async function qualificationStatus(
  db: Queryable,
  employeeId: string,
  now: Date,
): Promise<EmployeeQualificationStatus> {
  const e = await one<{ primary_site_id: string }>(
    db,
    sql`SELECT primary_site_id FROM workforce.employee WHERE id = ${employeeId}`,
  );
  if (!e) throw new NotFound('Employee not found', { code: 'EMPLOYEE_NOT_FOUND' });
  const site = await getSite(db, e.primary_site_id);
  const skills = await employeeSkills(db, employeeId, todayIn(site?.time_zone ?? 'UTC', now));
  const certifications = await certificationViews(
    db,
    await certificationRows(db, sql`c.employee_id = ${employeeId} AND c.status = 'active'`),
    now,
  );
  return {
    employee_id: employeeId,
    skills,
    certifications,
    valid_skill_count: skills.filter((s) => s.is_valid).length,
    valid_certification_count: certifications.filter(
      (c) => c.validity === 'valid' || c.validity === 'expiring',
    ).length,
    expiring_certification_count: certifications.filter((c) => c.validity === 'expiring').length,
    expired_certification_count: certifications.filter((c) => c.validity === 'expired').length,
  };
}

/** Qualification check / "find qualified and available employees" (plan §4.4, §4.8). */
export async function qualificationCheck(
  db: Queryable,
  body: z.output<typeof QualificationCheckBody>,
  now: Date,
): Promise<QualificationReport> {
  const site = await getSite(db, body.site_id);
  if (!site) throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
  const from = body.from ? new Date(body.from) : now;
  const to = body.to ? new Date(body.to) : new Date(from.getTime() + 60_000);
  const candidates = body.employee_ids?.length
    ? await rows<EmployeeRow>(
        db,
        sql`SELECT * FROM workforce.employee WHERE id = ANY(${uuidArray(body.employee_ids)})`,
      )
    : await rows<EmployeeRow>(
        db,
        sql`SELECT e.* FROM workforce.employee e WHERE e.employment_status = 'active' AND EXISTS (
              SELECT 1 FROM workforce.employee_site s WHERE s.employee_id = e.id AND s.site_id = ${body.site_id} AND s.status = 'active')
            ORDER BY e.last_name, e.first_name LIMIT 500`,
      );
  const { requirements, outcomes } = await qualify(
    db,
    candidates.map((c) => c.id),
    { type: body.target_type, id: body.target_id },
    body.assignment_role,
    { from, to },
    site.time_zone,
  );
  const availability = await teamAvailability(db, candidates, { from, to }, now);
  const results = candidates
    .map((c) => {
      const o = outcomes.get(c.id)!;
      const a = availability.get(c.id);
      return {
        employee: summary(c),
        status: o.status,
        unmet: o.unmet,
        availability: a?.status ?? null,
      };
    })
    .filter((r) => !body.only_qualified || r.status !== 'not_qualified')
    .filter((r) => !body.only_available || r.availability === 'available');
  const relevant = applicableRequirements(
    requirements.map(requirementFacts),
    body.assignment_role,
  ).map((r) => r.id);
  return {
    target_type: body.target_type,
    target_id: body.target_id,
    requirements: requirements
      .filter((r) => relevant.includes(r.id) || r.requirement_type === 'headcount')
      .map(requirementView),
    results,
  };
}

// -- shifts and rosters --------------------------------------------------------------------------
export async function shiftInstances(
  db: Queryable,
  q: { site_id?: string; from: string; to: string; shift_id?: string },
): Promise<ShiftInstance[]> {
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT i.*, s.code AS shift_code, s.name AS shift_name,
               (SELECT count(*)::int FROM workforce.roster_entry r WHERE r.shift_instance_id = i.id AND r.status = 'scheduled') AS rostered
        FROM workforce.shift_instance i JOIN workforce.shift s ON s.id = i.shift_id
        WHERE ${where([
          sql`i.work_date BETWEEN ${q.from}::date AND ${q.to}::date`,
          q.site_id ? sql`i.site_id = ${q.site_id}` : null,
          q.shift_id ? sql`i.shift_id = ${q.shift_id}` : null,
        ])} ORDER BY i.starts_at, s.code LIMIT 2000`,
  );
  return list.map((i) => ({
    id: i.id as string,
    site_id: i.site_id as string,
    shift: { id: i.shift_id as string, code: i.shift_code as string, name: i.shift_name as string },
    work_date: dayOrNull(i.work_date)!,
    starts_at: iso(i.starts_at),
    ends_at: iso(i.ends_at),
    time_zone: i.time_zone as string,
    planned_minutes: i.planned_minutes as number,
    paid_break_minutes: i.paid_break_minutes as number,
    unpaid_break_minutes: i.unpaid_break_minutes as number,
    breaks: i.breaks as ShiftInstance['breaks'],
    status: i.status as ShiftInstance['status'],
    rostered_count: i.rostered as number,
  }));
}

export async function roster(
  db: Queryable,
  q: {
    site_id?: string;
    from: string;
    to: string;
    shift_id?: string;
    department_id?: string;
    employee_id?: string;
    include_cancelled?: boolean;
  },
): Promise<RosterEntry[]> {
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT r.*, s.id AS shift_id, s.code AS shift_code, s.name AS shift_name, a.assignment_type
        FROM workforce.roster_entry r
        JOIN workforce.shift_instance i ON i.id = r.shift_instance_id
        JOIN workforce.shift s ON s.id = i.shift_id
        LEFT JOIN workforce.employee_shift_assignment a ON a.id = r.source_assignment_id
        WHERE ${where([
          sql`r.work_date BETWEEN ${q.from}::date AND ${q.to}::date`,
          q.include_cancelled ? null : sql`r.status = 'scheduled'`,
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          q.shift_id ? sql`s.id = ${q.shift_id}` : null,
          q.employee_id ? sql`r.employee_id = ${q.employee_id}` : null,
          q.department_id
            ? sql`r.employee_id IN (SELECT id FROM workforce.employee WHERE department_id = ${q.department_id})`
            : null,
        ])} ORDER BY r.starts_at, s.code, r.employee_id LIMIT 5000`,
  );
  const people = await employeeSummaries(
    db,
    list.map((r) => r.employee_id as string),
  );
  return list.map((r) => ({
    id: r.id as string,
    site_id: r.site_id as string,
    employee: people.get(r.employee_id as string) ?? hiddenSummary(r.employee_id as string),
    shift: { id: r.shift_id as string, code: r.shift_code as string, name: r.shift_name as string },
    shift_instance_id: r.shift_instance_id as string,
    work_date: dayOrNull(r.work_date)!,
    starts_at: iso(r.starts_at),
    ends_at: iso(r.ends_at),
    status: r.status as RosterEntry['status'],
    assignment_type: (r.assignment_type as RosterEntry['assignment_type']) ?? null,
  }));
}

// -- attendance ----------------------------------------------------------------------------------
export async function attendanceRecords(
  db: Queryable,
  q: z.output<typeof AttendanceQuery>,
): Promise<AttendanceRecord[]> {
  const statuses = csv(q.status);
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT a.*, s.id AS shift_id, s.code AS shift_code, s.name AS shift_name
        FROM workforce.attendance_record a
        LEFT JOIN workforce.shift_instance i ON i.id = a.shift_instance_id
        LEFT JOIN workforce.shift s ON s.id = i.shift_id
        WHERE ${where([
          sql`a.work_date BETWEEN ${q.from}::date AND ${q.to}::date`,
          q.site_id ? sql`a.site_id = ${q.site_id}` : null,
          q.employee_id ? sql`a.employee_id = ${q.employee_id}` : null,
          statuses.length
            ? sql`a.status IN (${sql.join(
                statuses.map((s) => sql`${s}`),
                sql`, `,
              )})`
            : null,
          q.exceptions_only ? sql`cardinality(a.exceptions) > 0` : null,
        ])} ORDER BY a.work_date DESC, a.scheduled_start_at NULLS LAST, a.employee_id LIMIT 5000`,
  );
  return attendanceViews(db, list);
}

async function attendanceViews(
  db: Queryable,
  list: Record<string, unknown>[],
): Promise<AttendanceRecord[]> {
  const people = await employeeSummaries(
    db,
    list.map((r) => r.employee_id as string),
  );
  return list.map((a) => ({
    id: a.id as string,
    site_id: a.site_id as string,
    employee: people.get(a.employee_id as string) ?? hiddenSummary(a.employee_id as string),
    work_date: dayOrNull(a.work_date)!,
    shift: a.shift_id
      ? { id: a.shift_id as string, code: a.shift_code as string, name: a.shift_name as string }
      : null,
    roster_entry_id: (a.roster_entry_id as string) ?? null,
    scheduled_start_at: isoOrNull(a.scheduled_start_at),
    scheduled_end_at: isoOrNull(a.scheduled_end_at),
    clock_in_at: isoOrNull(a.clock_in_at),
    clock_out_at: isoOrNull(a.clock_out_at),
    status: a.status as AttendanceRecord['status'],
    late_minutes: a.late_minutes as number,
    early_departure_minutes: a.early_departure_minutes as number,
    attended_minutes: a.attended_minutes as number,
    break_minutes: a.break_minutes as number,
    exceptions: a.exceptions as AttendanceRecord['exceptions'],
    event_count: a.event_count as number,
    is_corrected: a.is_corrected as boolean,
    reconciled_at: iso(a.reconciled_at),
  }));
}

export async function attendanceEvents(db: Queryable, q: z.output<typeof AttendanceEventQuery>) {
  const after = decodeCursor(q.cursor);
  const list = await rows<Record<string, unknown>>(
    db,
    sql`SELECT e.*, d.device_code,
               EXISTS (SELECT 1 FROM workforce.attendance_correction c WHERE c.event_id = e.id) AS is_voided
        FROM workforce.attendance_event e LEFT JOIN workforce.attendance_device d ON d.id = e.device_id
        WHERE ${where([
          q.site_id ? sql`e.site_id = ${q.site_id}` : null,
          q.employee_id ? sql`e.employee_id = ${q.employee_id}` : null,
          q.from ? sql`e.occurred_at >= ${new Date(q.from)}` : null,
          q.to ? sql`e.occurred_at < ${new Date(q.to)}` : null,
          q.match_status ? sql`e.match_status = ${q.match_status}` : null,
          q.validation_status ? sql`e.validation_status = ${q.validation_status}` : null,
          after ? sql`e.id < ${after}` : null,
        ])} ORDER BY e.id DESC LIMIT ${q.limit + 1}`,
  );
  const people = await employeeSummaries(
    db,
    list.map((e) => e.employee_id as string).filter(Boolean),
  );
  const items: AttendanceEvent[] = list.slice(0, q.limit).map((e) => ({
    id: e.id as string,
    site_id: e.site_id as string,
    employee: e.employee_id
      ? (people.get(e.employee_id as string) ?? hiddenSummary(e.employee_id as string))
      : null,
    integration_id: (e.integration_id as string) ?? null,
    device_id: (e.device_id as string) ?? null,
    device_code: (e.device_code as string) ?? null,
    event_type: e.event_type as AttendanceEvent['event_type'],
    occurred_at: iso(e.occurred_at),
    received_at: iso(e.received_at),
    identifier_type: (e.identifier_type as string) ?? null,
    identifier_value: (e.identifier_value as string) ?? null,
    external_event_id: (e.external_event_id as string) ?? null,
    source_type: e.source_type as AttendanceEvent['source_type'],
    match_status: e.match_status as AttendanceEvent['match_status'],
    validation_status: e.validation_status as AttendanceEvent['validation_status'],
    validation_note: (e.validation_note as string) ?? null,
    is_voided: e.is_voided as boolean,
    recorded_by: (e.recorded_by as string) ?? null,
  }));
  const last = list.length > q.limit ? list[q.limit - 1] : undefined;
  return { items, next_cursor: last ? encodeCursor(last.id as string) : null };
}

// -- working time --------------------------------------------------------------------------------
export async function workingTimeSummary(
  db: Queryable,
  q: z.output<typeof WorkingTimeSummaryQuery>,
): Promise<WorkingTimeSummary> {
  const list = await rows<{
    employee_id: string;
    site_id: string;
    work_date: unknown;
    scheduled_minutes: number;
    worked_minutes: number;
    regular_minutes: number;
    overtime_minutes: number;
    night_minutes: number;
    adjustment_minutes: number;
    status: string;
  }>(
    db,
    sql`SELECT employee_id, site_id, work_date, scheduled_minutes, worked_minutes, regular_minutes, overtime_minutes,
               night_minutes, adjustment_minutes, status
        FROM workforce.working_time_record w WHERE ${where([
          sql`w.work_date BETWEEN ${q.from}::date AND ${q.to}::date`,
          q.site_id ? sql`w.site_id = ${q.site_id}` : null,
          q.employee_id ? sql`w.employee_id = ${q.employee_id}` : null,
          q.status ? sql`w.status = ${q.status}` : null,
        ])}`,
  );
  const tasks = await rows<{ employee_id: string; day: string; minutes: number }>(
    db,
    sql`SELECT l.employee_id, (l.started_at AT TIME ZONE COALESCE(s.time_zone, 'UTC'))::date::text AS day, sum(l.minutes)::int AS minutes
        FROM workforce.task_time_log l LEFT JOIN workforce.site_ref s ON s.id = l.site_id
        WHERE ${where([
          sql`l.started_at >= ${q.from}::date - 1 AND l.started_at < ${q.to}::date + 2`,
          q.site_id ? sql`l.site_id = ${q.site_id}` : null,
          q.employee_id ? sql`l.employee_id = ${q.employee_id}` : null,
        ])} GROUP BY 1, 2`,
  );
  const period = (d: string) =>
    q.group === 'day' ? d : q.group === 'week' ? weekStart(d) : monthStart(d);
  const weekly = new Map<string, number | null>();
  const groups = new Map<
    string,
    {
      employee_id: string;
      period_start: string;
      records: number;
      scheduled: number;
      worked: number;
      regular: number;
      overtime: number;
      night: number;
      adjustment: number;
      task: number;
    }
  >();
  for (const r of list) {
    const d = dayOrNull(r.work_date)!;
    if (q.group === 'week' && !weekly.has(r.site_id))
      weekly.set(r.site_id, (await effectivePolicy(db, r.site_id)).weekly_regular_minutes);
    const key = `${r.employee_id}|${period(d)}`;
    const g = groups.get(key) ?? {
      employee_id: r.employee_id,
      period_start: period(d),
      records: 0,
      scheduled: 0,
      worked: 0,
      regular: 0,
      overtime: 0,
      night: 0,
      adjustment: 0,
      task: 0,
    };
    g.records += 1;
    g.scheduled += r.scheduled_minutes;
    g.worked += r.worked_minutes;
    g.regular += r.regular_minutes;
    g.overtime += r.overtime_minutes;
    g.night += r.night_minutes;
    g.adjustment += r.adjustment_minutes;
    groups.set(key, g);
  }
  for (const t of tasks) {
    if (t.day < q.from || t.day > q.to) continue;
    const g = groups.get(`${t.employee_id}|${period(t.day)}`);
    if (g) g.task += t.minutes;
  }
  const threshold = [...weekly.values()].find((v) => v !== null) ?? null;
  const people = await employeeSummaries(
    db,
    [...groups.values()].map((g) => g.employee_id),
  );
  return {
    group: q.group,
    rows: [...groups.values()]
      .sort(
        (a, b) =>
          a.period_start.localeCompare(b.period_start) ||
          a.employee_id.localeCompare(b.employee_id),
      )
      .map((g) => ({
        employee: people.get(g.employee_id) ?? hiddenSummary(g.employee_id),
        period_start: g.period_start,
        records: g.records,
        scheduled_minutes: g.scheduled,
        worked_minutes: g.worked,
        regular_minutes: g.regular,
        overtime_minutes: g.overtime,
        night_minutes: g.night,
        adjustment_minutes: g.adjustment,
        total_minutes: g.worked + g.adjustment,
        weekly_excess_minutes:
          q.group === 'week' && threshold !== null ? Math.max(0, g.worked - threshold) : null,
        task_minutes: g.task,
      })),
  };
}

// -- availability --------------------------------------------------------------------------------
/** Availability of employees over a window, from rosters, periods, attendance and assignments. */
export async function teamAvailability(
  db: Queryable,
  employees: EmployeeRow[],
  window: { from: Date; to: Date },
  now: Date,
): Promise<
  Map<
    string,
    Omit<EmployeeAvailability, 'employee' | 'site_id' | 'department_id' | 'category_kind'>
  >
> {
  const out = new Map<
    string,
    Omit<EmployeeAvailability, 'employee' | 'site_id' | 'department_id' | 'category_kind'>
  >();
  if (employees.length === 0) return out;
  const ids = uuidArray(employees.map((e) => e.id));
  const { from, to } = window;
  const rosterRows = await rows<{
    employee_id: string;
    starts_at: unknown;
    ends_at: unknown;
    shift_code: string;
  }>(
    db,
    sql`SELECT r.employee_id, r.starts_at, r.ends_at, s.code AS shift_code FROM workforce.roster_entry r
        JOIN workforce.shift_instance i ON i.id = r.shift_instance_id JOIN workforce.shift s ON s.id = i.shift_id
        WHERE r.employee_id = ANY(${ids}) AND r.status = 'scheduled' AND r.starts_at < ${to} AND r.ends_at > ${from}`,
  );
  const periods = await rows<{
    employee_id: string;
    id: string;
    availability_type: string;
    start_at: unknown;
    end_at: unknown;
  }>(
    db,
    sql`SELECT employee_id, id, availability_type, start_at, end_at FROM workforce.employee_availability_period
        WHERE employee_id = ANY(${ids}) AND approval_status = 'approved' AND start_at < ${to} AND end_at > ${from}`,
  );
  const absent = await rows<{
    employee_id: string;
    id: string;
    scheduled_start_at: unknown;
    scheduled_end_at: unknown;
  }>(
    db,
    sql`SELECT employee_id, id, scheduled_start_at, scheduled_end_at FROM workforce.attendance_record
        WHERE employee_id = ANY(${ids}) AND status = 'absent' AND scheduled_start_at < ${to} AND scheduled_end_at > ${from}`,
  );
  const tasks = await rows<{
    employee_id: string;
    id: string;
    start: unknown;
    end: unknown;
    label: string | null;
  }>(
    db,
    sql`SELECT t.employee_id, t.id, t.planned_start_at AS start,
               CASE WHEN t.status = 'in_progress' THEN GREATEST(t.planned_end_at, ${now}::timestamptz + interval '1 minute') ELSE t.planned_end_at END AS end,
               COALESCE(wo.work_order_number, t.external_reference) AS label
        FROM workforce.employee_task_assignment t LEFT JOIN workforce.work_order_ref wo ON wo.id = t.work_order_id
        WHERE t.employee_id = ANY(${ids}) AND t.is_exclusive AND t.status IN ('planned', 'in_progress', 'paused')
          AND t.planned_start_at < ${to}
        UNION ALL
        SELECT a.employee_id, a.id, a.start_at, COALESCE(a.end_at, ${to}::timestamptz), w.code
        FROM workforce.employee_workstation_assignment a JOIN workforce.workstation_ref w ON w.id = a.workstation_id
        WHERE a.employee_id = ANY(${ids}) AND a.status = 'active' AND a.assignment_type = 'scheduled'
          AND a.start_at < ${to} AND (a.end_at IS NULL OR a.end_at > ${from})`,
  );
  for (const e of employees) {
    const mine = <T extends { employee_id: string }>(list: T[]) =>
      list.filter((x) => x.employee_id === e.id);
    const segments = availabilitySegments({
      from,
      to,
      roster: mine(rosterRows).map((r) => ({
        start: toDate(r.starts_at),
        end: toDate(r.ends_at),
        reference: r.shift_code,
      })),
      periods: mine(periods).map((p) => ({
        start: toDate(p.start_at),
        end: toDate(p.end_at),
        reference: p.id,
        type: p.availability_type,
      })),
      attendanceAbsent: mine(absent).map((a) => ({
        start: toDate(a.scheduled_start_at),
        end: toDate(a.scheduled_end_at),
        reference: a.id,
      })),
      assignments: mine(tasks).map((t) => ({
        start: toDate(t.start),
        end: toDate(t.end),
        reference: t.label,
      })),
    });
    const current =
      mine(rosterRows).find((r) => toDate(r.starts_at) <= from && toDate(r.ends_at) > from) ??
      mine(rosterRows)[0];
    if (['terminated', 'archived', 'inactive', 'onboarding'].includes(e.employment_status)) {
      out.set(e.id, { status: 'unknown', current_shift: null, available_minutes: 0, segments: [] });
      continue;
    }
    out.set(e.id, {
      status: segments[0]?.status ?? 'off_shift',
      current_shift: current
        ? {
            shift_code: current.shift_code,
            starts_at: iso(current.starts_at),
            ends_at: iso(current.ends_at),
          }
        : null,
      available_minutes: availableMinutes(segments),
      segments: segments.map((s) => ({
        status: s.status,
        start_at: s.start.toISOString(),
        end_at: s.end.toISOString(),
        reference: s.reference,
      })),
    });
  }
  return out;
}

export async function availabilityBoard(
  db: Queryable,
  q: z.output<typeof WorkforceAvailabilityQuery>,
  now: Date,
): Promise<EmployeeAvailability[]> {
  const from = q.from ? new Date(q.from) : now;
  const to = q.to ? new Date(q.to) : new Date(from.getTime() + 60_000);
  const people = await rows<EmployeeRow & { category_kind: CategoryKind | null }>(
    db,
    sql`SELECT e.*, c.category_kind FROM workforce.employee e
        LEFT JOIN workforce.employee_category c ON c.id = e.employee_category_id
        WHERE ${where([
          sql`e.employment_status = 'active'`,
          q.site_id
            ? sql`EXISTS (SELECT 1 FROM workforce.employee_site s WHERE s.employee_id = e.id AND s.site_id = ${q.site_id} AND s.status = 'active')`
            : null,
          q.department_id ? sql`e.department_id = ${q.department_id}` : null,
          q.category_kind ? sql`c.category_kind = ${q.category_kind}` : null,
          q.shift_id
            ? sql`EXISTS (SELECT 1 FROM workforce.roster_entry r JOIN workforce.shift_instance i ON i.id = r.shift_instance_id
                                   WHERE r.employee_id = e.id AND i.shift_id = ${q.shift_id} AND r.status = 'scheduled'
                                     AND r.starts_at < ${to} AND r.ends_at > ${from})`
            : null,
        ])} ORDER BY e.last_name, e.first_name LIMIT 1000`,
  );
  const map = await teamAvailability(db, people, { from, to }, now);
  return people
    .map((p) => ({
      employee: summary(p),
      site_id: q.site_id ?? p.primary_site_id,
      department_id: p.department_id,
      category_kind: p.category_kind,
      ...map.get(p.id)!,
    }))
    .filter((a) => !q.status || a.status === q.status);
}

// -- work orders ---------------------------------------------------------------------------------
export async function workOrderWorkforce(
  db: Queryable,
  workOrderId: string,
): Promise<WorkOrderWorkforce> {
  const wo = await one<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.work_order_ref WHERE id = ${workOrderId}`,
  );
  if (!wo) throw new NotFound('Work order not found', { code: 'WORK_ORDER_NOT_FOUND' });
  const requirements = await chainRequirements(
    db,
    await targetChain(db, 'work_order', workOrderId),
  );
  const assignments = await taskViews(
    db,
    await rows(
      db,
      sql`${TASK_SELECT} WHERE t.work_order_id = ${workOrderId} ORDER BY t.planned_start_at, t.id`,
    ),
  );
  const open = assignments.filter((a) =>
    ['planned', 'in_progress', 'paused', 'completed'].includes(a.status),
  );
  const roles = new Map<string, number>();
  for (const r of requirements.filter((x) => x.requirement_type === 'headcount')) {
    roles.set(r.assignment_role!, Math.max(roles.get(r.assignment_role!) ?? 0, r.quantity ?? 0));
  }
  for (const a of open) if (!roles.has(a.assignment_role)) roles.set(a.assignment_role, 0);
  return {
    work_order: {
      id: wo.id as string,
      site_id: wo.site_id as string,
      work_order_number: wo.work_order_number as string,
      order_number: (wo.order_number as string) ?? null,
      status: wo.status as string,
      workstation_id: (wo.workstation_id as string) ?? null,
      work_center_id: wo.work_center_id as string,
      planned_start_at: isoOrNull(wo.planned_start_at),
      planned_end_at: isoOrNull(wo.planned_end_at),
    },
    requirements: requirements.map(requirementView),
    coverage: [...roles.entries()].map(([role, required]) => ({
      assignment_role: role as never,
      required,
      assigned: open.filter((a) => a.assignment_role === role && a.status !== 'completed').length,
    })),
    assignments,
  };
}

export async function listTasks(db: Queryable, condition: SQL, limit = 500) {
  return taskViews(
    db,
    await rows(
      db,
      sql`${TASK_SELECT} WHERE ${condition} ORDER BY t.planned_start_at DESC, t.id DESC LIMIT ${limit}`,
    ),
  );
}

// -- dashboard -----------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  q: z.output<typeof WorkforceDashboardQuery>,
  now: Date,
): Promise<WorkforceDashboard> {
  const filter = where([
    q.site_id
      ? sql`EXISTS (SELECT 1 FROM workforce.employee_site s WHERE s.employee_id = e.id AND s.site_id = ${q.site_id} AND s.status = 'active')`
      : null,
    q.department_id ? sql`e.department_id = ${q.department_id}` : null,
    q.employee_category_id ? sql`e.employee_category_id = ${q.employee_category_id}` : null,
    q.job_title_id ? sql`e.job_title_id = ${q.job_title_id}` : null,
  ]);
  const people = await rows<
    EmployeeRow & { category_kind: string | null; department_name: string | null }
  >(
    db,
    sql`SELECT e.*, c.category_kind, d.name AS department_name FROM workforce.employee e
        LEFT JOIN workforce.employee_category c ON c.id = e.employee_category_id
        LEFT JOIN workforce.department_ref d ON d.id = e.department_id
        WHERE ${filter} AND e.employment_status <> 'archived'`,
  );
  const active = people.filter((p) => p.employment_status === 'active');
  const ids = active.map((p) => p.id);
  const availability = await teamAvailability(
    db,
    active,
    { from: now, to: new Date(now.getTime() + 60_000) },
    now,
  );
  const site = q.site_id ? await getSite(db, q.site_id) : null;
  const today = todayIn(site?.time_zone ?? 'UTC', now);
  const idList = uuidArray(ids.length ? ids : ['00000000-0000-0000-0000-000000000000']);
  const count = async (query: SQL) => (await one<{ n: number }>(db, query))?.n ?? 0;
  const certs = await rows<{
    expires_on: unknown;
    renewal_warning_days: number;
    time_zone: string | null;
  }>(
    db,
    sql`SELECT c.expires_on, t.renewal_warning_days, s.time_zone FROM workforce.employee_certification c
        JOIN workforce.certification_type t ON t.id = c.certification_type_id LEFT JOIN workforce.site_ref s ON s.id = c.site_id
        WHERE c.employee_id = ANY(${idList}) AND c.status = 'active' AND c.expires_on IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM workforce.employee_certification n WHERE n.renews_certification_id = c.id)`,
  );
  let expired = 0;
  let expiring = 0;
  for (const c of certs) {
    const t = localDate(now, c.time_zone ?? 'UTC');
    const exp = dayOrNull(c.expires_on)!;
    if (exp < t) expired += 1;
    else if (exp <= addDays(t, c.renewal_warning_days)) expiring += 1;
  }
  const byShift = await rows<{ key: string; label: string; count: number }>(
    db,
    sql`SELECT s.id AS key, s.code || ' ' || s.name AS label, count(DISTINCT r.employee_id)::int AS count
        FROM workforce.roster_entry r JOIN workforce.shift_instance i ON i.id = r.shift_instance_id JOIN workforce.shift s ON s.id = i.shift_id
        WHERE r.employee_id = ANY(${idList}) AND r.status = 'scheduled' AND r.work_date = ${today}::date
        ${q.site_id ? sql`AND r.site_id = ${q.site_id}` : sql``} GROUP BY s.id, s.code, s.name ORDER BY s.code`,
  );
  const sites = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM workforce.site_ref`,
  );
  const bucket = <T>(list: T[], key: (x: T) => string | null, label: (k: string) => string) => {
    const m = new Map<string, number>();
    for (const x of list) {
      const k = key(x);
      if (k) m.set(k, (m.get(k) ?? 0) + 1);
    }
    return [...m.entries()]
      .map(([k, n]) => ({ key: k, label: label(k), count: n }))
      .sort((a, b) => b.count - a.count);
  };
  const tasksNow = await rows<{ employee_id: string; label: string | null; ws: string | null }>(
    db,
    sql`SELECT t.employee_id, COALESCE(wo.work_order_number, t.external_reference) AS label, w.code AS ws
        FROM workforce.employee_task_assignment t LEFT JOIN workforce.work_order_ref wo ON wo.id = t.work_order_id
        LEFT JOIN workforce.workstation_ref w ON w.id = t.workstation_id
        WHERE t.employee_id = ANY(${idList}) AND t.status = 'in_progress'`,
  );
  const statusOf = (id: string) => availability.get(id)?.status ?? 'unknown';
  return {
    total_employees: people.length,
    active_employees: active.length,
    operators: active.filter((p) => p.category_kind === 'operator').length,
    technicians: active.filter((p) => p.category_kind === 'technician').length,
    on_shift_now: active.filter((p) => !['off_shift', 'unknown'].includes(statusOf(p.id))).length,
    available_now: active.filter((p) => statusOf(p.id) === 'available').length,
    on_tasks_now: new Set(tasksNow.map((t) => t.employee_id)).size,
    absent_today:
      await count(sql`SELECT count(*)::int AS n FROM workforce.attendance_record WHERE employee_id = ANY(${idList})
                                  AND work_date = ${today}::date AND status = 'absent'`),
    on_leave_now: active.filter((p) => statusOf(p.id) === 'on_leave').length,
    expired_certifications: expired,
    expiring_certifications: expiring,
    attendance_exceptions_today:
      await count(sql`SELECT count(*)::int AS n FROM workforce.attendance_record WHERE employee_id = ANY(${idList})
                                  AND work_date = ${today}::date AND cardinality(exceptions) > 0`),
    pending_adjustments:
      await count(sql`SELECT count(*)::int AS n FROM workforce.working_time_adjustment WHERE status = 'requested'
                                  AND employee_id = ANY(${idList})`),
    pending_availability_requests:
      await count(sql`SELECT count(*)::int AS n FROM workforce.employee_availability_period
                                  WHERE approval_status = 'requested' AND employee_id = ANY(${idList})`),
    by_department: bucket(
      active,
      (p) => p.department_id,
      (k) => active.find((p) => p.department_id === k)?.department_name ?? k,
    ),
    by_plant: bucket(
      active,
      (p) => p.primary_site_id,
      (k) => {
        const s = sites.find((x) => x.id === k);
        return s ? `${s.code} ${s.name}` : k;
      },
    ),
    by_shift_today: byShift,
    by_status: bucket(
      active,
      (p) => statusOf(p.id),
      (k) => k.replaceAll('_', ' '),
    ),
    allocation: active.slice(0, 200).map((p) => {
      const t = tasksNow.find((x) => x.employee_id === p.id);
      return {
        employee: summary(p),
        status: statusOf(p.id),
        shift_code: availability.get(p.id)?.current_shift?.shift_code ?? null,
        task: t?.label ?? null,
        workstation: t?.ws ?? null,
      };
    }),
  };
}

// -- self service --------------------------------------------------------------------------------
export async function myWork(
  db: Queryable,
  employee: EmployeeRow | null,
  now: Date,
): Promise<MyWork> {
  if (!employee) {
    return {
      employee: null,
      roster: [],
      tasks: [],
      running_log: null,
      attendance: [],
      week_worked_minutes: 0,
      self_clock_allowed: false,
      last_event: null,
    };
  }
  const site = await getSite(db, employee.primary_site_id);
  const tz = site?.time_zone ?? 'UTC';
  const today = todayIn(tz, now);
  const [view] = await employeeViews(db, [employee]);
  const running = await one<Record<string, unknown>>(
    db,
    sql`SELECT * FROM workforce.task_time_log WHERE employee_id = ${employee.id} AND ended_at IS NULL`,
  );
  const week = weekStart(today);
  const worked = await one<{ n: number }>(
    db,
    sql`SELECT COALESCE(sum(worked_minutes + adjustment_minutes), 0)::int AS n FROM workforce.working_time_record
        WHERE employee_id = ${employee.id} AND work_date BETWEEN ${week}::date AND ${addDays(week, 6)}::date`,
  );
  const last = await one<{ event_type: string; occurred_at: unknown }>(
    db,
    sql`SELECT event_type, occurred_at FROM workforce.attendance_event e WHERE employee_id = ${employee.id}
          AND validation_status = 'valid' AND NOT EXISTS (SELECT 1 FROM workforce.attendance_correction c WHERE c.event_id = e.id)
        ORDER BY occurred_at DESC LIMIT 1`,
  );
  return {
    employee: view ?? null,
    roster: await roster(db, {
      from: addDays(today, -1),
      to: addDays(today, 13),
      employee_id: employee.id,
    }),
    tasks: await listTasks(
      db,
      sql`t.employee_id = ${employee.id} AND (t.status IN ('planned', 'in_progress', 'paused') OR t.updated_at > ${new Date(now.getTime() - 7 * 86_400_000)})`,
      100,
    ),
    running_log: running ? timeLogView(running) : null,
    attendance: await attendanceRecords(db, {
      from: addDays(today, -13),
      to: today,
      employee_id: employee.id,
    }),
    week_worked_minutes: worked?.n ?? 0,
    self_clock_allowed: (await effectivePolicy(db, employee.primary_site_id)).self_clock_allowed,
    last_event: last
      ? { event_type: last.event_type as never, occurred_at: iso(last.occurred_at) }
      : null,
  };
}

/** Clock-in window helper for dashboards: start of the plant's local day. */
export const startOfLocalDay = (date: string, timeZone: string) =>
  zonedInstant(date, '00:00', timeZone);
export { displayName, minutesBetween };
