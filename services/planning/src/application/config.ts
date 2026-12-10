/**
 * Planning configuration (plan §5.2): policy, working calendars with weekly shifts and date
 * exceptions, resource capacity profiles, machine compatibility rules, operation labor
 * requirements and changeover rules. Planning owns these; the resources themselves stay in
 * resources-service and are only referenced.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CalendarExceptionBody,
  CapacityProfileBody,
  ChangeoverRuleBody,
  CompatibilityRuleBody,
  CreateCalendarBody,
  LaborRequirementBody,
  PlanningPolicyBody,
  ReplaceShiftsBody,
  UpdateCalendarBody,
  UpdateCapacityProfileBody,
  UpdateChangeoverRuleBody,
  UpdateCompatibilityRuleBody,
  UpdateLaborRequirementBody,
  type CalendarShiftInput,
  type CapacityProfile,
  type ChangeoverRule,
  type CompatibilityRule,
  type LaborRequirement,
  type PlanningCalendar,
  type PlanningPolicy,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { weeklyMinutes, type CalendarDef } from '../domain/calendar';
import { day, hhmm, rows, one, where } from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkVersion,
  DEFAULT_POLICY,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  patchSet,
  PERMISSIONS as P,
  refs,
  requireActiveSite,
  resourceRefs,
  touch,
  withConflicts,
} from './common';

// -- policy --------------------------------------------------------------------------------------
export const getPolicy = (db: Queryable): Promise<PlanningPolicy> => loadPolicy(db);

export const PutPolicy = defineCommand({
  type: 'planning.PutPolicy.v1',
  permission: P.CONFIG_MANAGE,
  schema: PlanningPolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The planning policy');
    const { version: _v, updated_at: _u, ...settings } = current;
    const given = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined));
    const next = { ...DEFAULT_POLICY, ...settings, ...given };
    if (Object.values(next.priority_weights).reduce((s, w) => s + w, 0) <= 0) {
      throw invalid(
        'WEIGHTS_REQUIRED',
        'At least one priority factor needs a weight',
        'priority_weights',
      );
    }
    await ctx.tx.execute(sql`
      INSERT INTO planning.planning_policy (tenant_id, settings, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${JSON.stringify(next)}::jsonb, ${current.version + 1}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings, version = EXCLUDED.version,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({ resourceType: 'planning_policy', resourceId: ctx.tenantId, changes: changed(b) });
    return loadPolicy(ctx.tx);
  },
});

// -- calendars -----------------------------------------------------------------------------------
interface CalendarRow {
  id: string;
  site_id: string;
  code: string;
  name: string;
  time_zone: string;
  is_default: boolean;
  status: 'active' | 'inactive';
  version: number;
}

const CAL = sql`SELECT id, site_id, code, name, time_zone, is_default, status, version FROM planning.planning_calendar`;

export async function calendarShifts(db: Queryable, calendarIds: readonly string[]) {
  if (calendarIds.length === 0) return [];
  return rows<{
    id: string;
    calendar_id: string;
    day_of_week: number;
    shift_code: string;
    start_time: string;
    end_time: string;
    break_minutes: number;
  }>(
    db,
    sql`SELECT id, calendar_id, day_of_week, shift_code, start_time::text, end_time::text, break_minutes
        FROM planning.planning_calendar_shift
        WHERE calendar_id IN (${sql.join(
          calendarIds.map((i) => sql`${i}`),
          sql`, `,
        )})
        ORDER BY day_of_week, start_time`,
  );
}

export async function calendarExceptions(
  db: Queryable,
  calendarIds: readonly string[],
  from?: string,
  to?: string,
) {
  if (calendarIds.length === 0) return [];
  return rows<{
    id: string;
    calendar_id: string;
    exception_date: unknown;
    exception_type: 'closed' | 'custom_hours' | 'extra_shift';
    start_time: string | null;
    end_time: string | null;
    break_minutes: number;
    reason: string | null;
  }>(
    db,
    sql`SELECT id, calendar_id, exception_date, exception_type, start_time::text, end_time::text,
               break_minutes, reason
        FROM planning.planning_calendar_exception
        WHERE ${where([
          sql`calendar_id IN (${sql.join(
            calendarIds.map((i) => sql`${i}`),
            sql`, `,
          )})`,
          from ? sql`exception_date >= ${from}::date` : null,
          to ? sql`exception_date <= ${to}::date` : null,
        ])}
        ORDER BY exception_date`,
  );
}

/** Calendar definitions (for expansion) by id. */
export async function calendarDefs(
  db: Queryable,
  calendarIds: readonly string[],
): Promise<Map<string, CalendarDef>> {
  const unique = [...new Set(calendarIds)];
  if (unique.length === 0) return new Map();
  const cals = await rows<CalendarRow>(
    db,
    sql`${CAL} WHERE id IN (${sql.join(
      unique.map((i) => sql`${i}`),
      sql`, `,
    )})`,
  );
  const shifts = await calendarShifts(db, unique);
  const exceptions = await calendarExceptions(db, unique);
  return new Map(
    cals.map((c) => [
      c.id,
      {
        time_zone: c.time_zone,
        shifts: shifts
          .filter((s) => s.calendar_id === c.id)
          .map((s) => ({
            day_of_week: s.day_of_week,
            start_time: hhmm(s.start_time),
            end_time: hhmm(s.end_time),
            break_minutes: s.break_minutes,
          })),
        exceptions: exceptions
          .filter((e) => e.calendar_id === c.id)
          .map((e) => ({
            exception_date: day(e.exception_date),
            exception_type: e.exception_type,
            start_time: e.start_time ? hhmm(e.start_time) : null,
            end_time: e.end_time ? hhmm(e.end_time) : null,
            break_minutes: e.break_minutes,
          })),
      },
    ]),
  );
}

export async function calendarView(db: Queryable, id: string): Promise<PlanningCalendar> {
  const c = await one<CalendarRow>(db, sql`${CAL} WHERE id = ${id}`);
  if (!c) throw notFound('CALENDAR_NOT_FOUND', 'Calendar not found');
  const shifts = await calendarShifts(db, [id]);
  const exceptions = await calendarExceptions(db, [id]);
  const s = shifts.map((x) => ({
    id: x.id,
    day_of_week: x.day_of_week,
    shift_code: x.shift_code,
    start_time: hhmm(x.start_time),
    end_time: hhmm(x.end_time),
    break_minutes: x.break_minutes,
  }));
  return {
    ...c,
    weekly_minutes: weeklyMinutes(s),
    shifts: s,
    exceptions: exceptions.map((e) => ({
      id: e.id,
      exception_date: day(e.exception_date),
      exception_type: e.exception_type,
      start_time: e.start_time ? hhmm(e.start_time) : null,
      end_time: e.end_time ? hhmm(e.end_time) : null,
      break_minutes: e.break_minutes,
      reason: e.reason,
    })),
  };
}

export async function listCalendars(db: Queryable, q: { site_id?: string; status?: string }) {
  const list = await rows<{ id: string }>(
    db,
    sql`SELECT id FROM planning.planning_calendar
        WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null, q.status ? sql`status = ${q.status}` : null])}
        ORDER BY code`,
  );
  const views: PlanningCalendar[] = [];
  for (const c of list) views.push(await calendarView(db, c.id));
  return views;
}

/** One shift code per weekday; start = end is a 24-hour shift (ends the next day). */
function checkShifts(shifts: z.output<typeof ReplaceShiftsBody>['shifts']) {
  const keys = new Set<string>();
  for (const s of shifts) {
    const k = `${s.day_of_week}|${s.shift_code}`;
    if (keys.has(k))
      throw invalid(
        'SHIFT_DUPLICATE',
        `Shift ${s.shift_code} is listed twice on day ${s.day_of_week}`,
        'shifts',
      );
    keys.add(k);
  }
}

async function writeShifts(
  ctx: CommandContext,
  siteId: string,
  calendarId: string,
  shifts: z.output<typeof ReplaceShiftsBody>['shifts'],
) {
  await ctx.tx.execute(
    sql`DELETE FROM planning.planning_calendar_shift WHERE calendar_id = ${calendarId}`,
  );
  for (const s of shifts) {
    await ctx.tx.execute(sql`
      INSERT INTO planning.planning_calendar_shift (id, tenant_id, site_id, calendar_id, day_of_week,
        shift_code, start_time, end_time, break_minutes)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${siteId}, ${calendarId}, ${s.day_of_week}, ${s.shift_code},
        ${s.start_time}::time, ${s.end_time}::time, ${s.break_minutes})`);
  }
}

function validZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const CreateCalendar = defineCommand({
  type: 'planning.CreateCalendar.v1',
  permission: null,
  schema: CreateCalendarBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, b.site_id);
    const site = await requireActiveSite(ctx.tx, b.site_id);
    const tz = b.time_zone ?? site.time_zone;
    if (!validZone(tz)) throw invalid('TIME_ZONE_INVALID', 'Unknown time zone', 'time_zone');
    checkShifts(b.shifts);
    const id = uuid7();
    await withConflicts(async () => {
      await ctx.tx.execute(sql`
        INSERT INTO planning.planning_calendar (id, tenant_id, site_id, code, name, time_zone, is_default,
          status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.code}, ${b.name}, ${tz}, ${b.is_default}, 'active', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`);
      await writeShifts(ctx, b.site_id, id, b.shifts);
    });
    ctx.audit({
      resourceType: 'planning_calendar',
      resourceId: id,
      changes: changed({ code: b.code, name: b.name }),
    });
    return calendarView(ctx.tx, id);
  },
});

async function calendarRow(ctx: CommandContext, id: string) {
  const c = await one<CalendarRow>(ctx.tx, sql`${CAL} WHERE id = ${id} FOR UPDATE`);
  if (!c) throw notFound('CALENDAR_NOT_FOUND', 'Calendar not found');
  authorize(ctx.principal, P.CONFIG_MANAGE, c.site_id);
  return c;
}

export const UpdateCalendar = defineCommand({
  type: 'planning.UpdateCalendar.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCalendarBody }),
  async handle({ id, changes }, ctx) {
    const c = await calendarRow(ctx, id);
    checkVersion(ctx, c.version, `Calendar ${c.code}`);
    if (changes.time_zone && !validZone(changes.time_zone)) {
      throw invalid('TIME_ZONE_INVALID', 'Unknown time zone', 'time_zone');
    }
    const set = patchSet(changes, ['name', 'time_zone', 'is_default', 'status']);
    await withConflicts(() =>
      guardedUpdate(
        ctx.tx,
        'planning_calendar',
        id,
        c.version,
        sql.join([...set, touch(ctx)], sql`, `),
      ),
    );
    ctx.audit({ resourceType: 'planning_calendar', resourceId: id, changes: changed(changes) });
    return calendarView(ctx.tx, id);
  },
});

export const ReplaceCalendarShifts = defineCommand({
  type: 'planning.ReplaceCalendarShifts.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(ReplaceShiftsBody.shape),
  async handle({ id, shifts }, ctx) {
    const c = await calendarRow(ctx, id);
    checkVersion(ctx, c.version, `Calendar ${c.code}`);
    checkShifts(shifts);
    await withConflicts(() => writeShifts(ctx, c.site_id, id, shifts));
    await guardedUpdate(ctx.tx, 'planning_calendar', id, c.version, touch(ctx));
    ctx.audit({
      resourceType: 'planning_calendar',
      resourceId: id,
      changes: {
        shifts: {
          from: null,
          to: shifts
            .map((s: CalendarShiftInput) => `${s.day_of_week} ${s.start_time}-${s.end_time}`)
            .join(', '),
        },
      },
    });
    return calendarView(ctx.tx, id);
  },
});

export const AddCalendarException = defineCommand({
  type: 'planning.AddCalendarException.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(CalendarExceptionBody.shape),
  successStatus: 201,
  async handle({ id, ...b }, ctx) {
    const c = await calendarRow(ctx, id);
    if (b.exception_type !== 'closed' && (!b.start_time || !b.end_time)) {
      throw invalid(
        'TIMES_REQUIRED',
        'Custom hours and extra shifts need a start and end time',
        'start_time',
      );
    }
    if (b.exception_type === 'closed' || b.exception_type === 'custom_hours') {
      // One closing / replacement per date: replace the previous one.
      await ctx.tx.execute(sql`
        DELETE FROM planning.planning_calendar_exception
        WHERE calendar_id = ${id} AND exception_date = ${b.exception_date}::date
          AND exception_type IN ('closed', 'custom_hours')`);
    }
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO planning.planning_calendar_exception (id, tenant_id, site_id, calendar_id, exception_date,
          exception_type, start_time, end_time, break_minutes, reason, created_at, created_by)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${c.site_id}, ${id}, ${b.exception_date}::date, ${b.exception_type},
          ${b.exception_type === 'closed' ? null : b.start_time}::time, ${b.exception_type === 'closed' ? null : b.end_time}::time,
          ${b.break_minutes}, ${b.reason ?? null}, ${ctx.now}, ${ctx.principal.id})`),
    );
    await guardedUpdate(ctx.tx, 'planning_calendar', id, c.version, touch(ctx));
    ctx.audit({
      resourceType: 'planning_calendar',
      resourceId: id,
      changes: changed({ exception: `${b.exception_date} ${b.exception_type}` }),
    });
    return calendarView(ctx.tx, id);
  },
});

export const RemoveCalendarException = defineCommand({
  type: 'planning.RemoveCalendarException.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), exception_id: z.uuid() }),
  async handle({ id, exception_id }, ctx) {
    const c = await calendarRow(ctx, id);
    const r = await ctx.tx.execute(
      sql`DELETE FROM planning.planning_calendar_exception WHERE id = ${exception_id} AND calendar_id = ${id}`,
    );
    if ((r.rowCount ?? 0) === 0)
      throw notFound('EXCEPTION_NOT_FOUND', 'Calendar exception not found');
    await guardedUpdate(ctx.tx, 'planning_calendar', id, c.version, touch(ctx));
    ctx.audit({
      resourceType: 'planning_calendar',
      resourceId: id,
      changes: changed({ removed_exception: exception_id }),
    });
    return calendarView(ctx.tx, id);
  },
});

// -- capacity profiles ---------------------------------------------------------------------------
interface ProfileRow {
  id: string;
  site_id: string;
  resource_type: 'machine' | 'workstation' | 'work_center';
  resource_id: string;
  calendar_id: string | null;
  capacity_units: number;
  efficiency_pct: string;
  is_schedulable: boolean;
  utilization_target_pct: string;
  notes: string | null;
  version: number;
}
const PROFILE = sql`SELECT id, site_id, resource_type, resource_id, calendar_id, capacity_units,
  efficiency_pct::text, is_schedulable, utilization_target_pct::text, notes, version
  FROM planning.resource_capacity_profile`;

async function profileViews(db: Queryable, list: ProfileRow[]): Promise<CapacityProfile[]> {
  const res = await resourceRefs(
    db,
    list.map((p) => p.resource_id),
  );
  const cal = await refs(
    db,
    'planning_calendar',
    list.map((p) => p.calendar_id),
  );
  return list.map((p) => ({
    id: p.id,
    site_id: p.site_id,
    resource_type: p.resource_type,
    resource: res(p.resource_id)!,
    calendar: cal(p.calendar_id),
    capacity_units: p.capacity_units,
    efficiency_pct: p.efficiency_pct,
    is_schedulable: p.is_schedulable,
    utilization_target_pct: p.utilization_target_pct,
    notes: p.notes,
    version: p.version,
  }));
}

export async function listProfiles(db: Queryable, q: { site_id?: string }) {
  const list = await rows<ProfileRow>(
    db,
    sql`${PROFILE} WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null])} ORDER BY resource_type, resource_id`,
  );
  return profileViews(db, list);
}

async function profileView(db: Queryable, id: string) {
  const p = await one<ProfileRow>(db, sql`${PROFILE} WHERE id = ${id}`);
  if (!p) throw notFound('PROFILE_NOT_FOUND', 'Capacity profile not found');
  return (await profileViews(db, [p]))[0]!;
}

async function requireResource(db: Queryable, siteId: string, type: string, id: string) {
  const table =
    type === 'machine'
      ? 'machine_ref'
      : type === 'workstation'
        ? 'workstation_ref'
        : 'work_center_ref';
  const r = await one<{ site_id: string }>(
    db,
    sql`SELECT site_id FROM ${sql.raw(`planning.${table}`)} WHERE id = ${id}`,
  );
  if (!r)
    throw invalid(
      'RESOURCE_NOT_FOUND',
      `The ${type.replace('_', ' ')} was not found (not synchronised yet?)`,
      'resource_id',
    );
  if (r.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The resource belongs to another plant', 'resource_id');
}

async function requireCalendar(db: Queryable, siteId: string, id: string | null | undefined) {
  if (!id) return;
  const c = await one<{ site_id: string; status: string }>(
    db,
    sql`SELECT site_id, status FROM planning.planning_calendar WHERE id = ${id}`,
  );
  if (!c || c.site_id !== siteId)
    throw invalid('CALENDAR_NOT_FOUND', 'Calendar not found in this plant', 'calendar_id');
  if (c.status !== 'active')
    throw invalid('CALENDAR_INACTIVE', 'The calendar is inactive', 'calendar_id');
}

const positive = (v: string | undefined | null, field: string, max = 300) => {
  if (v === undefined || v === null) return;
  const n = Number(v);
  if (!(n > 0) || n > max)
    throw invalid('VALUE_OUT_OF_RANGE', `${field} must be above 0 and at most ${max}`, field);
};

export const CreateCapacityProfile = defineCommand({
  type: 'planning.CreateCapacityProfile.v1',
  permission: null,
  schema: CapacityProfileBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    await requireResource(ctx.tx, b.site_id, b.resource_type, b.resource_id);
    await requireCalendar(ctx.tx, b.site_id, b.calendar_id);
    positive(b.efficiency_pct, 'efficiency_pct');
    positive(b.utilization_target_pct, 'utilization_target_pct', 200);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO planning.resource_capacity_profile (id, tenant_id, site_id, resource_type, resource_id,
          calendar_id, capacity_units, efficiency_pct, is_schedulable, utilization_target_pct, notes,
          version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.resource_type}, ${b.resource_id}, ${b.calendar_id ?? null},
          ${b.capacity_units}, ${b.efficiency_pct}, ${b.is_schedulable}, ${b.utilization_target_pct}, ${b.notes ?? null},
          1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'resource_capacity_profile', resourceId: id, changes: changed(b) });
    return profileView(ctx.tx, id);
  },
});

export const UpdateCapacityProfile = defineCommand({
  type: 'planning.UpdateCapacityProfile.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateCapacityProfileBody }),
  async handle({ id, changes }, ctx) {
    const p = await one<ProfileRow>(ctx.tx, sql`${PROFILE} WHERE id = ${id} FOR UPDATE`);
    if (!p) throw notFound('PROFILE_NOT_FOUND', 'Capacity profile not found');
    authorize(ctx.principal, P.CONFIG_MANAGE, p.site_id);
    checkVersion(ctx, p.version, 'The capacity profile');
    await requireCalendar(ctx.tx, p.site_id, changes.calendar_id);
    positive(changes.efficiency_pct, 'efficiency_pct');
    positive(changes.utilization_target_pct, 'utilization_target_pct', 200);
    const set = patchSet(changes, [
      'calendar_id',
      'capacity_units',
      'efficiency_pct',
      'is_schedulable',
      'utilization_target_pct',
      'notes',
    ]);
    await guardedUpdate(
      ctx.tx,
      'resource_capacity_profile',
      id,
      p.version,
      sql.join([...set, touch(ctx)], sql`, `),
    );
    ctx.audit({
      resourceType: 'resource_capacity_profile',
      resourceId: id,
      changes: changed(changes),
    });
    return profileView(ctx.tx, id);
  },
});

// -- compatibility, labor, changeovers -----------------------------------------------------------
type RuleKind = 'compat' | 'labor' | 'changeover';
const RULE_TABLE: Record<RuleKind, string> = {
  compat: 'machine_compatibility_rule',
  labor: 'operation_labor_requirement',
  changeover: 'changeover_rule',
};

interface CompatRow {
  id: string;
  site_id: string;
  work_center_id: string | null;
  operation_code: string | null;
  item_id: string | null;
  machine_id: string;
  rule_type: 'allowed' | 'preferred' | 'excluded';
  rate_factor: string;
  setup_minutes: string | null;
  reason: string | null;
  status: 'active' | 'inactive';
  version: number;
}
interface LaborRow {
  id: string;
  site_id: string;
  work_center_id: string;
  operation_code: string | null;
  item_id: string | null;
  skill_code: string | null;
  min_level: number;
  certification_code: string | null;
  headcount: number;
  is_mandatory: boolean;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
}
interface ChangeoverRow {
  id: string;
  site_id: string;
  work_center_id: string | null;
  from_item_id: string | null;
  to_item_id: string | null;
  setup_minutes: string;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
}

const SELECT: Record<RuleKind, string> = {
  compat: `id, site_id, work_center_id, operation_code, item_id, machine_id, rule_type, rate_factor::text,
    setup_minutes::text, reason, status, version`,
  labor: `id, site_id, work_center_id, operation_code, item_id, skill_code, min_level, certification_code,
    headcount, is_mandatory, notes, status, version`,
  changeover: `id, site_id, work_center_id, from_item_id, to_item_id, setup_minutes::text, notes, status, version`,
};

export async function compatRows(db: Queryable, siteId: string | null, activeOnly = false) {
  return rows<CompatRow>(
    db,
    sql`SELECT ${sql.raw(SELECT.compat)} FROM planning.machine_compatibility_rule
        WHERE ${where([siteId ? sql`site_id = ${siteId}` : null, activeOnly ? sql`status = 'active'` : null])}
        ORDER BY created_at`,
  );
}
export async function laborRows(db: Queryable, siteId: string | null, activeOnly = false) {
  return rows<LaborRow>(
    db,
    sql`SELECT ${sql.raw(SELECT.labor)} FROM planning.operation_labor_requirement
        WHERE ${where([siteId ? sql`site_id = ${siteId}` : null, activeOnly ? sql`status = 'active'` : null])}
        ORDER BY created_at`,
  );
}
export async function changeoverRows(db: Queryable, siteId: string | null, activeOnly = false) {
  return rows<ChangeoverRow>(
    db,
    sql`SELECT ${sql.raw(SELECT.changeover)} FROM planning.changeover_rule
        WHERE ${where([siteId ? sql`site_id = ${siteId}` : null, activeOnly ? sql`status = 'active'` : null])}
        ORDER BY created_at`,
  );
}

async function compatViews(db: Queryable, list: CompatRow[]): Promise<CompatibilityRule[]> {
  const wc = await refs(
    db,
    'work_center_ref',
    list.map((r) => r.work_center_id),
  );
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  const m = await refs(
    db,
    'machine_ref',
    list.map((r) => r.machine_id),
  );
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    work_center: wc(r.work_center_id),
    operation_code: r.operation_code,
    item: item(r.item_id),
    machine: m(r.machine_id)!,
    rule_type: r.rule_type,
    rate_factor: r.rate_factor,
    setup_minutes: r.setup_minutes,
    reason: r.reason,
    status: r.status,
    version: r.version,
  }));
}
async function laborViews(db: Queryable, list: LaborRow[]): Promise<LaborRequirement[]> {
  const wc = await refs(
    db,
    'work_center_ref',
    list.map((r) => r.work_center_id),
  );
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    work_center: wc(r.work_center_id)!,
    operation_code: r.operation_code,
    item: item(r.item_id),
    skill_code: r.skill_code,
    min_level: r.min_level,
    certification_code: r.certification_code,
    headcount: r.headcount,
    is_mandatory: r.is_mandatory,
    notes: r.notes,
    status: r.status,
    version: r.version,
  }));
}
async function changeoverViews(db: Queryable, list: ChangeoverRow[]): Promise<ChangeoverRule[]> {
  const wc = await refs(
    db,
    'work_center_ref',
    list.map((r) => r.work_center_id),
  );
  const item = await refs(
    db,
    'item_ref',
    list.flatMap((r) => [r.from_item_id, r.to_item_id]),
  );
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    work_center: wc(r.work_center_id),
    from_item: item(r.from_item_id),
    to_item: item(r.to_item_id),
    setup_minutes: r.setup_minutes,
    notes: r.notes,
    status: r.status,
    version: r.version,
  }));
}

export const listCompatibility = async (db: Queryable, q: { site_id?: string; status?: string }) =>
  compatViews(
    db,
    (await compatRows(db, q.site_id ?? null)).filter((r) => !q.status || r.status === q.status),
  );
export const listLabor = async (db: Queryable, q: { site_id?: string; status?: string }) =>
  laborViews(
    db,
    (await laborRows(db, q.site_id ?? null)).filter((r) => !q.status || r.status === q.status),
  );
export const listChangeovers = async (db: Queryable, q: { site_id?: string; status?: string }) =>
  changeoverViews(
    db,
    (await changeoverRows(db, q.site_id ?? null)).filter((r) => !q.status || r.status === q.status),
  );

async function ruleView(db: Queryable, kind: RuleKind, id: string) {
  const r = await one(
    db,
    sql`SELECT ${sql.raw(SELECT[kind])} FROM ${sql.raw(`planning.${RULE_TABLE[kind]}`)} WHERE id = ${id}`,
  );
  if (!r) throw notFound('RULE_NOT_FOUND', 'Rule not found');
  if (kind === 'compat') return (await compatViews(db, [r as unknown as CompatRow]))[0]!;
  if (kind === 'labor') return (await laborViews(db, [r as unknown as LaborRow]))[0]!;
  return (await changeoverViews(db, [r as unknown as ChangeoverRow]))[0]!;
}

async function checkRefs(db: Queryable, siteId: string, b: Record<string, unknown>) {
  if (b.work_center_id)
    await requireResource(db, siteId, 'work_center', b.work_center_id as string);
  if (b.machine_id) await requireResource(db, siteId, 'machine', b.machine_id as string);
  for (const f of ['item_id', 'from_item_id', 'to_item_id']) {
    if (!b[f]) continue;
    const i = await one(db, sql`SELECT id FROM planning.item_ref WHERE id = ${b[f] as string}`);
    if (!i) throw invalid('ITEM_NOT_FOUND', 'Item not found', f);
  }
  if (b.rate_factor !== undefined) positive(b.rate_factor as string, 'rate_factor', 10);
  if (
    b.setup_minutes !== undefined &&
    b.setup_minutes !== null &&
    !(Number(b.setup_minutes) >= 0)
  ) {
    throw invalid('VALUE_OUT_OF_RANGE', 'Setup minutes cannot be negative', 'setup_minutes');
  }
}

const COLUMNS: Record<RuleKind, string[]> = {
  compat: [
    'work_center_id',
    'operation_code',
    'item_id',
    'machine_id',
    'rule_type',
    'rate_factor',
    'setup_minutes',
    'reason',
  ],
  labor: [
    'work_center_id',
    'operation_code',
    'item_id',
    'skill_code',
    'min_level',
    'certification_code',
    'headcount',
    'is_mandatory',
    'notes',
  ],
  changeover: ['work_center_id', 'from_item_id', 'to_item_id', 'setup_minutes', 'notes'],
};

function createRule<S extends z.ZodType<Record<string, unknown> & { site_id: string }>>(
  kind: RuleKind,
  type: string,
  schema: S,
) {
  return defineCommand({
    type,
    permission: null,
    schema,
    successStatus: 201,
    async handle(b: z.output<S>, ctx) {
      authorize(ctx.principal, P.CONFIG_MANAGE, b.site_id);
      await requireActiveSite(ctx.tx, b.site_id);
      await checkRefs(ctx.tx, b.site_id, b);
      if (kind === 'labor' && !b.skill_code && !b.certification_code) {
        throw invalid(
          'SKILL_OR_CERTIFICATION_REQUIRED',
          'Give a skill or a certification',
          'skill_code',
        );
      }
      const id = uuid7();
      const cols = COLUMNS[kind];
      await withConflicts(() =>
        ctx.tx.execute(sql`
          INSERT INTO ${sql.raw(`planning.${RULE_TABLE[kind]}`)} (id, tenant_id, site_id, ${sql.raw(cols.join(', '))},
            status, version, created_at, updated_at, created_by, updated_by)
          VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${sql.join(
            cols.map((c) => sql`${(b[c] as never) ?? null}`),
            sql`, `,
          )},
            'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
      );
      ctx.audit({ resourceType: RULE_TABLE[kind], resourceId: id, changes: changed(b) });
      return ruleView(ctx.tx, kind, id);
    },
  });
}

function updateRule<S extends z.ZodType<Record<string, unknown>>>(
  kind: RuleKind,
  type: string,
  schema: S,
) {
  return defineCommand({
    type,
    permission: null,
    schema: z.object({ id: z.uuid(), changes: schema }),
    async handle({ id, changes }: { id: string; changes: z.output<S> }, ctx) {
      const r = await one<{
        site_id: string;
        version: number;
        skill_code?: string | null;
        certification_code?: string | null;
      }>(
        ctx.tx,
        sql`SELECT * FROM ${sql.raw(`planning.${RULE_TABLE[kind]}`)} WHERE id = ${id} FOR UPDATE`,
      );
      if (!r) throw notFound('RULE_NOT_FOUND', 'Rule not found');
      authorize(ctx.principal, P.CONFIG_MANAGE, r.site_id);
      checkVersion(ctx, r.version, 'The rule');
      await checkRefs(ctx.tx, r.site_id, changes);
      if (kind === 'labor') {
        const skill = changes.skill_code !== undefined ? changes.skill_code : r.skill_code;
        const cert =
          changes.certification_code !== undefined
            ? changes.certification_code
            : r.certification_code;
        if (!skill && !cert)
          throw invalid(
            'SKILL_OR_CERTIFICATION_REQUIRED',
            'Give a skill or a certification',
            'skill_code',
          );
      }
      const set = patchSet(changes, [...COLUMNS[kind], 'status']);
      await guardedUpdate(
        ctx.tx,
        RULE_TABLE[kind],
        id,
        r.version,
        sql.join([...set, touch(ctx)], sql`, `),
      );
      ctx.audit({ resourceType: RULE_TABLE[kind], resourceId: id, changes: changed(changes) });
      return ruleView(ctx.tx, kind, id);
    },
  });
}

export const CreateCompatibilityRule = createRule(
  'compat',
  'planning.CreateCompatibilityRule.v1',
  CompatibilityRuleBody,
);
export const UpdateCompatibilityRule = updateRule(
  'compat',
  'planning.UpdateCompatibilityRule.v1',
  UpdateCompatibilityRuleBody,
);
export const CreateLaborRequirement = createRule(
  'labor',
  'planning.CreateLaborRequirement.v1',
  LaborRequirementBody,
);
export const UpdateLaborRequirement = updateRule(
  'labor',
  'planning.UpdateLaborRequirement.v1',
  UpdateLaborRequirementBody,
);
export const CreateChangeoverRule = createRule(
  'changeover',
  'planning.CreateChangeoverRule.v1',
  ChangeoverRuleBody,
);
export const UpdateChangeoverRule = updateRule(
  'changeover',
  'planning.UpdateChangeoverRule.v1',
  UpdateChangeoverRuleBody,
);
