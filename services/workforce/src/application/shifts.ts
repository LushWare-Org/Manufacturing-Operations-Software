/**
 * Shifts, patterns, dated instances, shift assignments and rosters (plan §3.6, §4.5).
 * Instances are generated idempotently; rosters are rebuilt only for shifts that have not
 * started yet, so past rosters stay as history.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateShiftAssignmentBody,
  CreateShiftBody,
  CreateShiftPatternBody,
  EndShiftAssignmentBody,
  GenerateShiftInstancesBody,
  UpdateShiftBody,
  UpdateShiftPatternBody,
  type GenerationResult,
  type Shift,
  type ShiftAssignment,
  type ShiftPattern,
} from '@mom/contracts';
import { Conflict, NotFound, uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { CATALOG_LIFECYCLE, WorkforceRecord } from '../domain/lifecycle';
import {
  planInstance,
  resolveRosterShift,
  shiftShape,
  validatePattern,
  validateShift,
  type AssignmentForRoster,
  type BreakTemplate,
  type PatternForRoster,
} from '../domain/shifts';
import { addDays, daysBetween, formatTime, parseTime } from '../domain/time';
import { dayOrNull, hhmm, iso, one, rows, toDate, uuidArray } from '../infrastructure/sql';
import {
  authorize,
  CONFLICT_CODES,
  employeeSummaries,
  getEmployee,
  guardedUpdate,
  hiddenSummary,
  invalid,
  PERMISSIONS as P,
  requireActive,
  requireActiveSite,
  requireMembership,
  todayIn,
  withConflicts,
} from './common';

export const MAX_GENERATION_DAYS = 62;
const ROSTER_HORIZON_DAYS = 62;

// -- shift templates -----------------------------------------------------------------------------
export interface ShiftRow {
  id: string;
  tenant_id: string;
  site_id: string;
  code: string;
  name: string;
  start_time: string;
  end_time: string;
  crosses_midnight: boolean;
  duration_minutes: number;
  department_id: string | null;
  color: string | null;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function shiftBreaks(db: Queryable, shiftIds: string[]) {
  const map = new Map<string, (BreakTemplate & { sequence: number })[]>();
  if (shiftIds.length === 0) return map;
  for (const b of await rows<BreakTemplate & { shift_id: string; sequence: number }>(
    db,
    sql`SELECT shift_id, name, start_offset_minutes, duration_minutes, is_paid, sequence
        FROM workforce.shift_break WHERE shift_id = ANY(${uuidArray(shiftIds)}) ORDER BY shift_id, sequence`,
  )) {
    const list = map.get(b.shift_id) ?? [];
    list.push({
      name: b.name,
      start_offset_minutes: b.start_offset_minutes,
      duration_minutes: b.duration_minutes,
      is_paid: b.is_paid,
      sequence: b.sequence,
    });
    map.set(b.shift_id, list);
  }
  return map;
}

export async function shiftViews(db: Queryable, list: ShiftRow[]): Promise<Shift[]> {
  const breaks = await shiftBreaks(
    db,
    list.map((s) => s.id),
  );
  return list.map((s) => {
    const b = breaks.get(s.id) ?? [];
    const paid = b.filter((x) => x.is_paid).reduce((t, x) => t + x.duration_minutes, 0);
    const unpaid = b.filter((x) => !x.is_paid).reduce((t, x) => t + x.duration_minutes, 0);
    return {
      id: s.id,
      site_id: s.site_id,
      code: s.code,
      name: s.name,
      start_time: hhmm(s.start_time),
      end_time: hhmm(s.end_time),
      crosses_midnight: s.crosses_midnight,
      duration_minutes: s.duration_minutes,
      paid_break_minutes: paid,
      unpaid_break_minutes: unpaid,
      planned_minutes: s.duration_minutes - unpaid,
      department_id: s.department_id,
      color: s.color,
      breaks: b,
      status: s.status,
      version: s.version,
      created_at: iso(s.created_at),
      updated_at: iso(s.updated_at),
    };
  });
}

export async function getShift(db: Queryable, id: string, forUpdate = false): Promise<ShiftRow> {
  const s = await one<ShiftRow>(
    db,
    sql`SELECT * FROM workforce.shift WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!s) throw new NotFound('Shift not found', { code: 'SHIFT_NOT_FOUND' });
  return s;
}

const shiftView = async (db: Queryable, id: string) =>
  (await shiftViews(db, [await getShift(db, id)]))[0]!;

async function writeBreaks(
  ctx: CommandContext,
  shift: { id: string; site_id: string },
  breaks: BreakTemplate[],
) {
  await ctx.tx.execute(sql`DELETE FROM workforce.shift_break WHERE shift_id = ${shift.id}`);
  const sorted = [...breaks].sort((a, b) => a.start_offset_minutes - b.start_offset_minutes);
  for (const [i, b] of sorted.entries()) {
    await ctx.tx.execute(sql`
      INSERT INTO workforce.shift_break (id, tenant_id, site_id, shift_id, name, start_offset_minutes, duration_minutes, is_paid, sequence)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${shift.site_id}, ${shift.id}, ${b.name}, ${b.start_offset_minutes},
              ${b.duration_minutes}, ${b.is_paid}, ${i + 1})`);
  }
}

const CODE = /^[A-Z0-9][A-Z0-9._/-]*$/;
function code(value: string): string {
  const upper = value.trim().toUpperCase();
  if (!CODE.test(upper))
    throw invalid('INVALID_CODE', 'Code: letters, digits and . _ / - only', 'code');
  return upper;
}

const SHIFT_CODE_CONFLICT = {
  uq_shift_code: { code: 'CODE_EXISTS', message: 'The shift code is already used at this plant' },
};
const PATTERN_CODE_CONFLICT = {
  uq_shift_pattern_code: {
    code: 'CODE_EXISTS',
    message: 'The pattern code is already used at this plant',
  },
};

export const CreateShift = defineCommand({
  type: 'workforce.CreateShift.v1',
  permission: P.SHIFT_MANAGE,
  schema: CreateShiftBody,
  successStatus: 201,
  async handle(body, ctx) {
    await requireActiveSite(ctx.tx, body.site_id);
    validateShift(body);
    if (body.department_id) {
      const d = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.department_ref WHERE id = ${body.department_id}`,
      );
      if (!d) throw invalid('NOT_FOUND', 'Department not found', 'department_id');
    }
    const id = uuid7();
    const shape = shiftShape(body.start_time, body.end_time);
    await withConflicts(ctx, SHIFT_CODE_CONFLICT, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.shift (id, tenant_id, site_id, code, name, start_time, end_time, crosses_midnight,
          duration_minutes, department_id, color, status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id}, ${code(body.code)}, ${body.name}, ${body.start_time}, ${body.end_time},
          ${shape.crossesMidnight}, ${shape.durationMinutes}, ${body.department_id ?? null}, ${body.color ?? null}, 'active',
          1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await writeBreaks(ctx, { id, site_id: body.site_id }, body.breaks);
    ctx.track(
      WorkforceRecord.created('Shift', 'shift', id, ctx.tenantId).event(
        'created',
        ctx.now,
        { shift_id: id, code: code(body.code) },
        body.site_id,
      ),
    );
    return shiftView(ctx.tx, id);
  },
});

/** Re-plan instances of a shift that have not started yet and move their roster entries. */
async function replanFutureInstances(ctx: CommandContext, shiftId: string) {
  const shift = await getShift(ctx.tx, shiftId);
  const breaks = (await shiftBreaks(ctx.tx, [shiftId])).get(shiftId) ?? [];
  const template = { start_time: hhmm(shift.start_time), end_time: hhmm(shift.end_time), breaks };
  const instances = await rows<{ id: string; work_date: unknown; time_zone: string }>(
    ctx.tx,
    sql`SELECT id, work_date, time_zone FROM workforce.shift_instance
        WHERE shift_id = ${shiftId} AND status = 'scheduled' AND starts_at > ${ctx.now} ORDER BY work_date`,
  );
  await withConflicts(ctx, CONFLICT_CODES, async () => {
    for (const i of instances) {
      const plan = planInstance(template, dayOrNull(i.work_date)!, i.time_zone);
      await ctx.tx.execute(sql`
        UPDATE workforce.shift_instance SET starts_at = ${plan.startsAt}, ends_at = ${plan.endsAt},
          planned_minutes = ${plan.plannedMinutes}, paid_break_minutes = ${plan.paidBreakMinutes},
          unpaid_break_minutes = ${plan.unpaidBreakMinutes}, breaks = ${JSON.stringify(plan.breaks)}::jsonb
        WHERE id = ${i.id}`);
      await ctx.tx.execute(sql`
        UPDATE workforce.roster_entry SET starts_at = ${plan.startsAt}, ends_at = ${plan.endsAt}, updated_at = ${ctx.now}
        WHERE shift_instance_id = ${i.id} AND status = 'scheduled'`);
    }
  });
  return instances.length;
}

export const UpdateShift = defineCommand({
  type: 'workforce.UpdateShift.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateShiftBody }),
  async handle({ id, changes }, ctx) {
    const s = await getShift(ctx.tx, id, true);
    authorize(ctx.principal, P.SHIFT_MANAGE, s.site_id);
    const record = WorkforceRecord.existing('Shift', 'shift', s);
    ctx.requireVersion(record);
    const currentBreaks = (await shiftBreaks(ctx.tx, [id])).get(id) ?? [];
    const next = {
      start_time: changes.start_time ?? hhmm(s.start_time),
      end_time: changes.end_time ?? hhmm(s.end_time),
      breaks: changes.breaks ?? currentBreaks,
    };
    validateShift(next);
    const shape = shiftShape(next.start_time, next.end_time);
    const fields = (['name', 'department_id', 'color'] as const).filter(
      (f) => changes[f] !== undefined,
    );
    const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`start_time = ${next.start_time}`,
      sql`end_time = ${next.end_time}`,
      sql`crosses_midnight = ${shape.crossesMidnight}`,
      sql`duration_minutes = ${shape.durationMinutes}`,
    );
    record.event('updated', ctx.now, { shift_id: id, changes }, s.site_id);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'shift', id, record.persistedVersion, sql.join(sets, sql`, `));
    if (changes.breaks) await writeBreaks(ctx, s, changes.breaks);
    const timingChanged =
      changes.breaks !== undefined ||
      changes.start_time !== undefined ||
      changes.end_time !== undefined;
    if (timingChanged) await replanFutureInstances(ctx, id);
    ctx.track(record);
    return shiftView(ctx.tx, id);
  },
});

export const ChangeShiftStatus = defineCommand({
  type: 'workforce.ChangeShiftStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const s = await getShift(ctx.tx, id, true);
    authorize(ctx.principal, P.SHIFT_MANAGE, s.site_id);
    const record = WorkforceRecord.existing('Shift', 'shift', s);
    ctx.requireVersion(record);
    const to = CATALOG_LIFECYCLE.target(s.status, action);
    if (to === 'inactive') {
      const inUse = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.employee_shift_assignment
        WHERE shift_id = ${id} AND status = 'active' AND (effective_to IS NULL OR effective_to >= CURRENT_DATE) LIMIT 1`,
      );
      const inPattern = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.shift_pattern_day d JOIN workforce.shift_pattern p
        ON p.id = d.pattern_id WHERE d.shift_id = ${id} AND p.status = 'active' LIMIT 1`,
      );
      if (inUse || inPattern) {
        throw new Conflict('The shift is used by active assignments or patterns', {
          code: 'SHIFT_IN_USE',
        });
      }
      await ctx.tx
        .execute(sql`UPDATE workforce.roster_entry SET status = 'cancelled', updated_at = ${ctx.now}
        WHERE status = 'scheduled' AND shift_instance_id IN (SELECT id FROM workforce.shift_instance
          WHERE shift_id = ${id} AND starts_at > ${ctx.now})`);
      await ctx.tx.execute(sql`UPDATE workforce.shift_instance SET status = 'cancelled'
        WHERE shift_id = ${id} AND status = 'scheduled' AND starts_at > ${ctx.now}`);
    }
    record
      .event('status_changed', ctx.now, { shift_id: id, from: s.status, to }, s.site_id)
      .transition(action, s.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'shift',
      id,
      record.persistedVersion,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return shiftView(ctx.tx, id);
  },
});

// -- patterns ------------------------------------------------------------------------------------
export interface PatternRow {
  id: string;
  tenant_id: string;
  site_id: string;
  code: string;
  name: string;
  description: string | null;
  cycle_length_days: number;
  status: 'active' | 'inactive';
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export async function patternViews(db: Queryable, list: PatternRow[]): Promise<ShiftPattern[]> {
  const ids = list.map((p) => p.id);
  const days = ids.length
    ? await rows<{
        pattern_id: string;
        day_number: number;
        shift_id: string | null;
        shift_code: string | null;
      }>(
        db,
        sql`SELECT d.pattern_id, d.day_number, d.shift_id, s.code AS shift_code FROM workforce.shift_pattern_day d
            LEFT JOIN workforce.shift s ON s.id = d.shift_id WHERE d.pattern_id = ANY(${uuidArray(ids)}) ORDER BY d.day_number`,
      )
    : [];
  return list.map((p) => {
    const byDay = new Map(days.filter((d) => d.pattern_id === p.id).map((d) => [d.day_number, d]));
    return {
      id: p.id,
      site_id: p.site_id,
      code: p.code,
      name: p.name,
      description: p.description,
      cycle_length_days: p.cycle_length_days,
      days: Array.from({ length: p.cycle_length_days }, (_, i) => {
        const d = byDay.get(i + 1);
        return {
          day_number: i + 1,
          shift_id: d?.shift_id ?? null,
          shift_code: d?.shift_code ?? null,
        };
      }),
      status: p.status,
      version: p.version,
      created_at: iso(p.created_at),
      updated_at: iso(p.updated_at),
    };
  });
}

export async function getPattern(
  db: Queryable,
  id: string,
  forUpdate = false,
): Promise<PatternRow> {
  const p = await one<PatternRow>(
    db,
    sql`SELECT * FROM workforce.shift_pattern WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!p) throw new NotFound('Shift pattern not found', { code: 'PATTERN_NOT_FOUND' });
  return p;
}

async function writePatternDays(
  ctx: CommandContext,
  pattern: { id: string; site_id: string },
  days: { day_number: number; shift_id: string | null }[],
) {
  const shiftIds = [...new Set(days.map((d) => d.shift_id).filter((x): x is string => Boolean(x)))];
  if (shiftIds.length) {
    const found = await rows<{ id: string; site_id: string; status: string }>(
      ctx.tx,
      sql`SELECT id, site_id, status FROM workforce.shift WHERE id = ANY(${uuidArray(shiftIds)})`,
    );
    for (const sid of shiftIds) {
      const s = found.find((f) => f.id === sid);
      if (!s) throw invalid('SHIFT_NOT_FOUND', 'A shift of the pattern was not found', 'days');
      if (s.site_id !== pattern.site_id)
        throw invalid('WRONG_PLANT', 'Pattern shifts must belong to the same plant', 'days');
      if (s.status !== 'active')
        throw invalid('INACTIVE', 'A shift of the pattern is inactive', 'days');
    }
  }
  await ctx.tx.execute(
    sql`DELETE FROM workforce.shift_pattern_day WHERE pattern_id = ${pattern.id}`,
  );
  for (const d of days.filter((x) => x.shift_id)) {
    await ctx.tx.execute(sql`
      INSERT INTO workforce.shift_pattern_day (tenant_id, site_id, pattern_id, day_number, shift_id)
      VALUES (${ctx.tenantId}, ${pattern.site_id}, ${pattern.id}, ${d.day_number}, ${d.shift_id})`);
  }
}

const patternView = async (db: Queryable, id: string) =>
  (await patternViews(db, [await getPattern(db, id)]))[0]!;

export const CreateShiftPattern = defineCommand({
  type: 'workforce.CreateShiftPattern.v1',
  permission: P.SHIFT_MANAGE,
  schema: CreateShiftPatternBody,
  successStatus: 201,
  async handle(body, ctx) {
    await requireActiveSite(ctx.tx, body.site_id);
    validatePattern(body.cycle_length_days, body.days);
    const id = uuid7();
    await withConflicts(ctx, PATTERN_CODE_CONFLICT, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.shift_pattern (id, tenant_id, site_id, code, name, description, cycle_length_days, status,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id}, ${code(body.code)}, ${body.name}, ${body.description ?? null},
          ${body.cycle_length_days}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await writePatternDays(ctx, { id, site_id: body.site_id }, body.days);
    ctx.track(
      WorkforceRecord.created('ShiftPattern', 'shift', id, ctx.tenantId).event(
        'pattern_created',
        ctx.now,
        { shift_pattern_id: id },
        body.site_id,
      ),
    );
    return patternView(ctx.tx, id);
  },
});

export const UpdateShiftPattern = defineCommand({
  type: 'workforce.UpdateShiftPattern.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateShiftPatternBody }),
  async handle({ id, changes }, ctx) {
    const p = await getPattern(ctx.tx, id, true);
    authorize(ctx.principal, P.SHIFT_MANAGE, p.site_id);
    const record = WorkforceRecord.existing('ShiftPattern', 'shift', p);
    ctx.requireVersion(record);
    const cycle = changes.cycle_length_days ?? p.cycle_length_days;
    const current = (await patternViews(ctx.tx, [p]))[0]!.days;
    const days = changes.days ?? current;
    validatePattern(cycle, days);
    const fields = (['name', 'description', 'cycle_length_days'] as const).filter(
      (f) => changes[f] !== undefined,
    );
    const sets: SQL[] = fields.map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    record.event('pattern_updated', ctx.now, { shift_pattern_id: id }, p.site_id);
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(
      ctx.tx,
      'shift_pattern',
      id,
      record.persistedVersion,
      sql.join(sets, sql`, `),
    );
    if (changes.days || changes.cycle_length_days) {
      await writePatternDays(ctx, p, days);
      // Employees following the pattern get their future roster rebuilt.
      const employees = await rows<{ employee_id: string }>(
        ctx.tx,
        sql`SELECT DISTINCT employee_id FROM workforce.employee_shift_assignment WHERE shift_pattern_id = ${id} AND status = 'active'`,
      );
      const site = await requireActiveSite(ctx.tx, p.site_id);
      const today = todayIn(site.time_zone, ctx.now);
      await rebuildRoster(
        ctx,
        p.site_id,
        today,
        addDays(today, ROSTER_HORIZON_DAYS),
        employees.map((e) => e.employee_id),
      );
    }
    ctx.track(record);
    return patternView(ctx.tx, id);
  },
});

export const ChangeShiftPatternStatus = defineCommand({
  type: 'workforce.ChangeShiftPatternStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'deactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const p = await getPattern(ctx.tx, id, true);
    authorize(ctx.principal, P.SHIFT_MANAGE, p.site_id);
    const record = WorkforceRecord.existing('ShiftPattern', 'shift', p);
    ctx.requireVersion(record);
    const to = CATALOG_LIFECYCLE.target(p.status, action);
    if (to === 'inactive') {
      const inUse = await one(
        ctx.tx,
        sql`SELECT 1 FROM workforce.employee_shift_assignment WHERE shift_pattern_id = ${id}
        AND status = 'active' AND (effective_to IS NULL OR effective_to >= CURRENT_DATE) LIMIT 1`,
      );
      if (inUse)
        throw new Conflict('The pattern is used by active assignments', { code: 'PATTERN_IN_USE' });
    }
    record
      .event(
        'pattern_status_changed',
        ctx.now,
        { shift_pattern_id: id, from: p.status, to },
        p.site_id,
      )
      .transition(action, p.status, to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'shift_pattern',
      id,
      record.persistedVersion,
      sql`status = ${to}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return patternView(ctx.tx, id);
  },
});

// -- generation and rosters ----------------------------------------------------------------------
/** Create missing instances of the plant's active shifts for [from, to] (idempotent). */
export async function generateInstances(
  db: Queryable,
  tenantId: string,
  siteId: string,
  timeZone: string,
  from: string,
  to: string,
  now: Date,
): Promise<number> {
  const shifts = await rows<ShiftRow>(
    db,
    sql`SELECT * FROM workforce.shift WHERE site_id = ${siteId} AND status = 'active'`,
  );
  const breaks = await shiftBreaks(
    db,
    shifts.map((s) => s.id),
  );
  let created = 0;
  for (const s of shifts) {
    const template = {
      start_time: hhmm(s.start_time),
      end_time: hhmm(s.end_time),
      breaks: breaks.get(s.id) ?? [],
    };
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const plan = planInstance(template, d, timeZone);
      const result = await db.execute(sql`
        INSERT INTO workforce.shift_instance (id, tenant_id, site_id, shift_id, work_date, starts_at, ends_at, time_zone,
          planned_minutes, paid_break_minutes, unpaid_break_minutes, breaks, status, created_at)
        VALUES (${uuid7()}, ${tenantId}, ${siteId}, ${s.id}, ${d}, ${plan.startsAt}, ${plan.endsAt}, ${timeZone},
          ${plan.plannedMinutes}, ${plan.paidBreakMinutes}, ${plan.unpaidBreakMinutes}, ${JSON.stringify(plan.breaks)}::jsonb,
          'scheduled', ${now})
        ON CONFLICT (shift_id, work_date) DO NOTHING`);
      created += result.rowCount ?? 0;
    }
  }
  return created;
}

/**
 * Rebuild roster entries of the plant for instances in [from, to] that have not started yet:
 * cancel entries no longer wanted, add missing ones (optionally only for `employeeIds`).
 */
export async function rebuildRoster(
  ctx: { tx: Queryable; tenantId: string; now: Date },
  siteId: string,
  from: string,
  to: string,
  employeeIds?: string[],
): Promise<{ created: number; cancelled: number }> {
  const db = ctx.tx;
  const filter = employeeIds
    ? employeeIds.length
      ? sql`AND a.employee_id = ANY(${uuidArray(employeeIds)})`
      : sql`AND FALSE`
    : sql``;
  const instances = await rows<{
    id: string;
    shift_id: string;
    work_date: unknown;
    starts_at: unknown;
    ends_at: unknown;
  }>(
    db,
    sql`SELECT id, shift_id, work_date, starts_at, ends_at FROM workforce.shift_instance
        WHERE site_id = ${siteId} AND status = 'scheduled' AND work_date BETWEEN ${from}::date AND ${to}::date
          AND starts_at > ${ctx.now}`,
  );
  const byKey = new Map(instances.map((i) => [`${i.shift_id}|${dayOrNull(i.work_date)}`, i]));
  const assignments = await rows<AssignmentForRoster & { employee_id: string }>(
    db,
    sql`SELECT a.id, a.employee_id, a.assignment_type, a.shift_id, a.shift_pattern_id,
               a.pattern_anchor_date::text AS pattern_anchor_date, a.effective_from::text AS effective_from,
               a.effective_to::text AS effective_to
        FROM workforce.employee_shift_assignment a
        JOIN workforce.employee e ON e.id = a.employee_id AND e.employment_status = 'active'
        JOIN workforce.employee_site m ON m.employee_id = a.employee_id AND m.site_id = a.site_id AND m.status = 'active'
        WHERE a.site_id = ${siteId} AND a.status = 'active' AND a.effective_from <= ${to}::date
          AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date) ${filter}`,
  );
  const patternIds = [
    ...new Set(assignments.map((a) => a.shift_pattern_id).filter((x): x is string => Boolean(x))),
  ];
  const patterns = new Map<string, PatternForRoster>();
  if (patternIds.length) {
    const ps = await rows<{ id: string; cycle_length_days: number }>(
      db,
      sql`SELECT id, cycle_length_days FROM workforce.shift_pattern WHERE id = ANY(${uuidArray(patternIds)})`,
    );
    const days = await rows<{ pattern_id: string; day_number: number; shift_id: string | null }>(
      db,
      sql`SELECT pattern_id, day_number, shift_id FROM workforce.shift_pattern_day WHERE pattern_id = ANY(${uuidArray(patternIds)})`,
    );
    for (const p of ps) {
      patterns.set(p.id, {
        cycle_length_days: p.cycle_length_days,
        days: new Map(
          days.filter((d) => d.pattern_id === p.id).map((d) => [d.day_number, d.shift_id]),
        ),
      });
    }
  }
  const byEmployee = new Map<string, AssignmentForRoster[]>();
  for (const a of assignments)
    byEmployee.set(a.employee_id, [...(byEmployee.get(a.employee_id) ?? []), a]);

  const wanted = new Map<
    string,
    { employeeId: string; instance: (typeof instances)[number]; assignmentId: string }
  >();
  for (const [employeeId, list] of byEmployee) {
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const hit = resolveRosterShift(list, patterns, d);
      if (!hit) continue;
      const instance = byKey.get(`${hit.shiftId}|${d}`);
      if (instance)
        wanted.set(`${employeeId}|${instance.id}`, {
          employeeId,
          instance,
          assignmentId: hit.assignmentId,
        });
    }
  }
  const existing = await rows<{
    id: string;
    employee_id: string;
    shift_instance_id: string;
    source_assignment_id: string | null;
  }>(
    db,
    sql`SELECT r.id, r.employee_id, r.shift_instance_id, r.source_assignment_id FROM workforce.roster_entry r
        JOIN workforce.shift_instance i ON i.id = r.shift_instance_id
        WHERE r.site_id = ${siteId} AND r.status = 'scheduled' AND r.work_date BETWEEN ${from}::date AND ${to}::date
          AND i.starts_at > ${ctx.now} ${employeeIds ? sql`AND r.employee_id = ANY(${uuidArray(employeeIds)})` : sql``}`,
  );
  let cancelled = 0;
  const kept = new Set<string>();
  for (const e of existing) {
    const key = `${e.employee_id}|${e.shift_instance_id}`;
    const want = wanted.get(key);
    if (want && want.assignmentId === e.source_assignment_id && !kept.has(key)) {
      kept.add(key);
      continue;
    }
    await db.execute(
      sql`UPDATE workforce.roster_entry SET status = 'cancelled', updated_at = ${ctx.now} WHERE id = ${e.id}`,
    );
    cancelled += 1;
  }
  let created = 0;
  await withConflicts(ctx, CONFLICT_CODES, async () => {
    for (const [key, w] of [...wanted.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (kept.has(key)) continue;
      await db.execute(sql`
        INSERT INTO workforce.roster_entry (id, tenant_id, site_id, employee_id, shift_instance_id, work_date, starts_at,
          ends_at, source_assignment_id, status, created_at, updated_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${siteId}, ${w.employeeId}, ${w.instance.id}, ${dayOrNull(w.instance.work_date)},
          ${toDate(w.instance.starts_at)}, ${toDate(w.instance.ends_at)}, ${w.assignmentId}, 'scheduled', ${ctx.now}, ${ctx.now})`);
      created += 1;
    }
  });
  return { created, cancelled };
}

export const GenerateShiftInstances = defineCommand({
  type: 'workforce.GenerateShiftInstances.v1',
  permission: P.SHIFT_MANAGE,
  schema: GenerateShiftInstancesBody,
  async handle({ site_id, from, to }, ctx): Promise<GenerationResult> {
    const site = await requireActiveSite(ctx.tx, site_id);
    if (to < from) throw invalid('INVALID_RANGE', '"to" is before "from"', 'to');
    if (daysBetween(from, to) + 1 > MAX_GENERATION_DAYS) {
      throw invalid('RANGE_TOO_LARGE', `At most ${MAX_GENERATION_DAYS} days per request`, 'to');
    }
    const created = await generateInstances(
      ctx.tx,
      ctx.tenantId,
      site_id,
      site.time_zone,
      from,
      to,
      ctx.now,
    );
    const roster = await rebuildRoster(ctx, site_id, from, to);
    ctx.audit({ resourceType: 'shift_instance', resourceId: null });
    return {
      site_id,
      from,
      to,
      instances_created: created,
      roster_entries_created: roster.created,
      roster_entries_cancelled: roster.cancelled,
    };
  },
});

export const CancelShiftInstance = defineCommand({
  type: 'workforce.CancelShiftInstance.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const i = await one<{ id: string; site_id: string; status: string; starts_at: unknown }>(
      ctx.tx,
      sql`SELECT id, site_id, status, starts_at FROM workforce.shift_instance WHERE id = ${id} FOR UPDATE`,
    );
    if (!i) throw new NotFound('Shift instance not found', { code: 'NOT_FOUND' });
    authorize(ctx.principal, P.SHIFT_MANAGE, i.site_id);
    if (i.status !== 'scheduled')
      throw new Conflict('Already cancelled', { code: 'INVALID_STATE_TRANSITION' });
    if (toDate(i.starts_at) <= ctx.now)
      throw new Conflict('The shift has already started', { code: 'SHIFT_STARTED' });
    await ctx.tx.execute(
      sql`UPDATE workforce.shift_instance SET status = 'cancelled' WHERE id = ${id}`,
    );
    const r = await ctx.tx
      .execute(sql`UPDATE workforce.roster_entry SET status = 'cancelled', updated_at = ${ctx.now}
                                       WHERE shift_instance_id = ${id} AND status = 'scheduled'`);
    ctx.track(
      WorkforceRecord.existing('ShiftInstance', 'shift', {
        id,
        tenant_id: ctx.tenantId,
        version: 1,
      })
        .event(
          'instance_cancelled',
          ctx.now,
          {
            shift_instance_id: id,
            reason: reason ?? null,
            roster_entries_cancelled: r.rowCount ?? 0,
          },
          i.site_id,
        )
        .transition('cancel', 'scheduled', 'cancelled', ctx.now, reason ?? null),
    );
    return { id, status: 'cancelled', roster_entries_cancelled: r.rowCount ?? 0 };
  },
});

// -- shift assignments ---------------------------------------------------------------------------
interface AssignmentRow {
  id: string;
  tenant_id: string;
  site_id: string;
  employee_id: string;
  assignment_type: 'regular' | 'temporary';
  shift_id: string | null;
  shift_pattern_id: string | null;
  pattern_anchor_date: unknown;
  effective_from: unknown;
  effective_to: unknown;
  status: 'active' | 'cancelled';
  reason: string | null;
  version: number;
  created_at: unknown;
  created_by: string | null;
  shift_code: string | null;
  shift_name: string | null;
  pattern_code: string | null;
  pattern_name: string | null;
}

export async function shiftAssignmentRows(db: Queryable, condition: SQL): Promise<AssignmentRow[]> {
  return rows<AssignmentRow>(
    db,
    sql`SELECT a.*, s.code AS shift_code, s.name AS shift_name, p.code AS pattern_code, p.name AS pattern_name
        FROM workforce.employee_shift_assignment a
        LEFT JOIN workforce.shift s ON s.id = a.shift_id
        LEFT JOIN workforce.shift_pattern p ON p.id = a.shift_pattern_id
        WHERE ${condition} ORDER BY a.effective_from DESC, a.id DESC`,
  );
}

export async function shiftAssignmentViews(
  db: Queryable,
  list: AssignmentRow[],
): Promise<ShiftAssignment[]> {
  const people = await employeeSummaries(
    db,
    list.map((a) => a.employee_id),
  );
  return list.map((a) => ({
    id: a.id,
    site_id: a.site_id,
    employee: people.get(a.employee_id) ?? hiddenSummary(a.employee_id),
    assignment_type: a.assignment_type,
    shift: a.shift_id
      ? { id: a.shift_id, code: a.shift_code ?? '', name: a.shift_name ?? '' }
      : null,
    shift_pattern: a.shift_pattern_id
      ? { id: a.shift_pattern_id, code: a.pattern_code ?? '', name: a.pattern_name ?? '' }
      : null,
    pattern_anchor_date: dayOrNull(a.pattern_anchor_date),
    effective_from: dayOrNull(a.effective_from)!,
    effective_to: dayOrNull(a.effective_to),
    status: a.status,
    reason: a.reason,
    version: a.version,
    created_at: iso(a.created_at),
    created_by: a.created_by,
  }));
}

async function assignmentView(db: Queryable, id: string) {
  const [row] = await shiftAssignmentRows(db, sql`a.id = ${id}`);
  if (!row) throw new NotFound('Shift assignment not found', { code: 'NOT_FOUND' });
  return (await shiftAssignmentViews(db, [row]))[0]!;
}

async function rosterAfterChange(
  ctx: CommandContext,
  siteId: string,
  employeeId: string,
  from: string,
) {
  const site = await requireActiveSite(ctx.tx, siteId);
  const today = todayIn(site.time_zone, ctx.now);
  const start = from > today ? from : today;
  return rebuildRoster(ctx, siteId, start, addDays(today, ROSTER_HORIZON_DAYS), [employeeId]);
}

export const CreateShiftAssignment = defineCommand({
  type: 'workforce.CreateShiftAssignment.v1',
  permission: P.SHIFT_ASSIGN,
  schema: CreateShiftAssignmentBody.extend({ employee_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    requireActive(e);
    await requireActiveSite(ctx.tx, body.site_id);
    await requireMembership(ctx.tx, e, body.site_id);
    if (Boolean(body.shift_id) === Boolean(body.shift_pattern_id)) {
      throw invalid('INVALID_ASSIGNMENT', 'Give either a shift or a shift pattern', 'shift_id');
    }
    if (body.effective_to && body.effective_to < body.effective_from) {
      throw invalid('INVALID_RANGE', 'effective_to is before effective_from', 'effective_to');
    }
    if (body.assignment_type === 'temporary' && !body.effective_to) {
      throw invalid('END_REQUIRED', 'Temporary assignments need an end date', 'effective_to');
    }
    const target = body.shift_id
      ? await one<{ site_id: string; status: string }>(
          ctx.tx,
          sql`SELECT site_id, status FROM workforce.shift WHERE id = ${body.shift_id}`,
        )
      : await one<{ site_id: string; status: string }>(
          ctx.tx,
          sql`SELECT site_id, status FROM workforce.shift_pattern WHERE id = ${body.shift_pattern_id!}`,
        );
    const field = body.shift_id ? 'shift_id' : 'shift_pattern_id';
    if (!target) throw invalid('NOT_FOUND', 'Shift or pattern not found', field);
    if (target.site_id !== body.site_id)
      throw invalid('WRONG_PLANT', 'The shift belongs to another plant', field);
    if (target.status !== 'active')
      throw invalid('INACTIVE', 'The shift or pattern is inactive', field);
    const id = uuid7();
    await withConflicts(ctx, CONFLICT_CODES, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.employee_shift_assignment (id, tenant_id, site_id, employee_id, assignment_type, shift_id,
          shift_pattern_id, pattern_anchor_date, effective_from, effective_to, status, reason, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${body.site_id}, ${e.id}, ${body.assignment_type}, ${body.shift_id ?? null},
          ${body.shift_pattern_id ?? null}, ${body.shift_pattern_id ? (body.pattern_anchor_date ?? body.effective_from) : null},
          ${body.effective_from}, ${body.effective_to ?? null}, 'active', ${body.reason ?? null}, 1, ${ctx.now}, ${ctx.now},
          ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    const roster = await rosterAfterChange(ctx, body.site_id, e.id, body.effective_from);
    ctx.track(
      WorkforceRecord.created('EmployeeShiftAssignment', 'employee', id, ctx.tenantId).event(
        'shift_assigned',
        ctx.now,
        {
          employee_id: e.id,
          shift_assignment_id: id,
          assignment_type: body.assignment_type,
          shift_id: body.shift_id ?? null,
          shift_pattern_id: body.shift_pattern_id ?? null,
          effective_from: body.effective_from,
          effective_to: body.effective_to ?? null,
          roster_entries_created: roster.created,
        },
        body.site_id,
      ),
    );
    return assignmentView(ctx.tx, id);
  },
});

export const EndShiftAssignment = defineCommand({
  type: 'workforce.EndShiftAssignment.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['end', 'cancel']),
    effective_to: EndShiftAssignmentBody.shape.effective_to.nullish(),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, effective_to, reason }, ctx) {
    const [row] = await shiftAssignmentRows(ctx.tx, sql`a.id = ${id}`);
    if (!row) throw new NotFound('Shift assignment not found', { code: 'NOT_FOUND' });
    authorize(ctx.principal, P.SHIFT_ASSIGN, row.site_id);
    await getEmployee(ctx.tx, row.employee_id, { forUpdate: true });
    const record = WorkforceRecord.existing('EmployeeShiftAssignment', 'employee', row);
    ctx.requireVersion(record);
    if (row.status !== 'active')
      throw new Conflict('The assignment is cancelled', { code: 'INVALID_STATE_TRANSITION' });
    const from = dayOrNull(row.effective_from)!;
    let sets: SQL;
    if (action === 'end') {
      if (!effective_to) throw invalid('END_REQUIRED', 'An end date is required', 'effective_to');
      if (effective_to < from)
        throw invalid('INVALID_RANGE', 'The end date is before the start', 'effective_to');
      const current = dayOrNull(row.effective_to);
      if (current && effective_to > current)
        throw invalid('INVALID_RANGE', 'Assignments can only be shortened', 'effective_to');
      sets = sql`effective_to = ${effective_to}`;
    } else sets = sql`status = 'cancelled'`;
    record
      .event(
        'shift_assignment_changed',
        ctx.now,
        {
          employee_id: row.employee_id,
          shift_assignment_id: id,
          action,
          effective_to: effective_to ?? null,
          reason: reason ?? null,
        },
        row.site_id,
      )
      .transition(
        action,
        'active',
        action === 'cancel' ? 'cancelled' : 'active',
        ctx.now,
        reason ?? null,
      );
    await guardedUpdate(
      ctx.tx,
      'employee_shift_assignment',
      id,
      record.persistedVersion,
      sql`${sets}, version = ${record.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    await rosterAfterChange(
      ctx,
      row.site_id,
      row.employee_id,
      action === 'end' ? addDays(effective_to!, 1) : from,
    );
    ctx.track(record);
    return assignmentView(ctx.tx, id);
  },
});

export const SHIFT_COMMANDS = [
  CreateShift,
  UpdateShift,
  ChangeShiftStatus,
  CreateShiftPattern,
  UpdateShiftPattern,
  ChangeShiftPatternStatus,
  GenerateShiftInstances,
  CancelShiftInstance,
  CreateShiftAssignment,
  EndShiftAssignment,
];

// Re-exported for callers formatting templates.
export { formatTime, parseTime };
