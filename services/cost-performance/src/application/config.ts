/**
 * Configuration (plan §6.1, workflow E): cost policy, status classifications, downtime reasons,
 * performance calendars and ideal cycle times. Organization-level settings need
 * `config.manage`; plant-owned ones are authorized in their plant.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateDowntimeReasonCodeBody,
  CreateIdealCycleTimeBody,
  PutCalendarBody,
  PutStatusClassificationsBody,
  UpdateCostPolicyBody,
  UpdateDowntimeReasonCodeBody,
  UpdateIdealCycleTimeBody,
  type CostPolicy,
  type DowntimeReasonCode,
  type IdealCycleTime,
  type PerformanceCalendar,
  type PerformanceShift,
  type StatusClassification,
  type StatusClassificationRow,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { checkShifts, type CalendarDef } from '../domain/calendar';
import {
  classificationOf,
  DEFAULT_CLASSIFICATION,
  type Classification,
} from '../domain/classification';
import { day, dayOrNull, iso, one, rows, where } from '../infrastructure/sql';
import {
  authorize,
  changed,
  checkVersion,
  DEFAULT_POLICY,
  diff,
  guardedUpdate,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  refs,
  requireSite,
  touch,
  withConflicts,
} from './common';
import { commandEnv } from './events';

// -- policy --------------------------------------------------------------------------------------------
export const getPolicy = (db: Queryable): Promise<CostPolicy> => loadPolicy(db);

export const UpdatePolicy = defineCommand({
  type: 'cost_performance.UpdatePolicy.v1',
  permission: P.CONFIG_MANAGE,
  schema: UpdateCostPolicyBody,
  async handle(b, ctx) {
    const current = await loadPolicy(ctx.tx);
    checkVersion(ctx, current.version, 'The cost policy');
    const { version: _v, updated_at: _u, ...settings } = current;
    const next = { ...DEFAULT_POLICY, ...settings };
    for (const [k, v] of Object.entries(b)) {
      if (v !== undefined) (next as Record<string, unknown>)[k] = v;
    }
    await ctx.tx.execute(sql`
      INSERT INTO cost_performance.cost_policy (tenant_id, base_currency, inventory_currency, money_scale,
        variance_threshold_pct, oee_target_pct, utilization_target_pct, planned_time_basis, utilization_basis,
        charge_setup_time, sod_enabled, overtime_premium_enabled, version, updated_at, updated_by)
      VALUES (${ctx.tenantId}, ${next.base_currency}, ${next.inventory_currency}, ${next.money_scale},
        ${next.variance_threshold_pct}, ${next.oee_target_pct}, ${next.utilization_target_pct},
        ${next.planned_time_basis}, ${next.utilization_basis}, ${next.charge_setup_time}, ${next.sod_enabled},
        ${next.overtime_premium_enabled}, ${current.version + 1}, ${ctx.now}, ${ctx.principal.id})
      ON CONFLICT (tenant_id) DO UPDATE SET base_currency = EXCLUDED.base_currency,
        inventory_currency = EXCLUDED.inventory_currency, money_scale = EXCLUDED.money_scale,
        variance_threshold_pct = EXCLUDED.variance_threshold_pct, oee_target_pct = EXCLUDED.oee_target_pct,
        utilization_target_pct = EXCLUDED.utilization_target_pct,
        planned_time_basis = EXCLUDED.planned_time_basis, utilization_basis = EXCLUDED.utilization_basis,
        charge_setup_time = EXCLUDED.charge_setup_time, sod_enabled = EXCLUDED.sod_enabled,
        overtime_premium_enabled = EXCLUDED.overtime_premium_enabled, version = EXCLUDED.version,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({
      resourceType: 'cost_policy',
      resourceId: ctx.tenantId,
      changes: diff(settings as unknown as Record<string, unknown>, b as Record<string, unknown>),
    });
    return loadPolicy(ctx.tx);
  },
});

// -- status classification -----------------------------------------------------------------------------
type StoredClass = StatusClassificationRow;

/** Tenant rows override the defaults per operational status. */
export async function loadClassificationRows(db: Queryable): Promise<StatusClassification[]> {
  const stored = await rows<StoredClass>(
    db,
    sql`SELECT operational_status, time_class, oee_treatment, downtime_category, is_planned
          FROM cost_performance.status_classification ORDER BY operational_status`,
  );
  const byStatus = new Map(stored.map((r) => [r.operational_status, r]));
  const out: StatusClassification[] = DEFAULT_CLASSIFICATION.map((d) => {
    const s = byStatus.get(d.operational_status);
    byStatus.delete(d.operational_status);
    return s ? { ...s, is_default: false } : { ...d, is_default: true };
  });
  for (const s of byStatus.values()) out.push({ ...s, is_default: false });
  return out;
}

export async function loadClassification(db: Queryable): Promise<Classification> {
  return classificationOf(await loadClassificationRows(db));
}

export const PutStatusClassifications = defineCommand({
  type: 'cost_performance.PutStatusClassifications.v1',
  permission: P.CONFIG_MANAGE,
  schema: PutStatusClassificationsBody,
  async handle(b, ctx) {
    const statuses = b.rows.map((r) => r.operational_status);
    if (new Set(statuses).size !== statuses.length) {
      throw invalid('STATUS_DUPLICATE', 'A status is listed twice', 'rows');
    }
    for (const r of b.rows) {
      if (r.time_class === 'operating' && r.oee_treatment !== 'operating') {
        throw invalid(
          'CLASSIFICATION_INVALID',
          `${r.operational_status}: the operating class must count as operating time`,
          'rows',
        );
      }
      if (r.oee_treatment === 'operating' && r.time_class !== 'operating') {
        throw invalid(
          'CLASSIFICATION_INVALID',
          `${r.operational_status}: only the operating class counts as operating time`,
          'rows',
        );
      }
    }
    const before = await loadClassificationRows(ctx.tx);
    await ctx.tx.execute(sql`DELETE FROM cost_performance.status_classification`);
    for (const r of b.rows) {
      await ctx.tx.execute(sql`
        INSERT INTO cost_performance.status_classification (tenant_id, operational_status, time_class,
          oee_treatment, downtime_category, is_planned, updated_at, updated_by)
        VALUES (${ctx.tenantId}, ${r.operational_status}, ${r.time_class}, ${r.oee_treatment},
          ${r.downtime_category}, ${r.is_planned}, ${ctx.now}, ${ctx.principal.id})`);
    }
    ctx.audit({
      resourceType: 'status_classification',
      resourceId: ctx.tenantId,
      changes: { rows: { from: before as never, to: b.rows as never } },
    });
    return loadClassificationRows(ctx.tx);
  },
});

// -- downtime reasons ----------------------------------------------------------------------------------
interface ReasonRow {
  id: string;
  code: string;
  name: string;
  parent_id: string | null;
  category: DowntimeReasonCode['category'];
  is_planned: boolean;
  status: 'active' | 'inactive';
  version: number;
}

export async function listReasons(db: Queryable): Promise<DowntimeReasonCode[]> {
  const list = await rows<ReasonRow>(
    db,
    sql`SELECT id, code, name, parent_id, category, is_planned, status, version
          FROM cost_performance.downtime_reason ORDER BY code`,
  );
  const byId = new Map(list.map((r) => [r.id, r]));
  const path = (r: ReasonRow): string => {
    const names: string[] = [r.name];
    let p = r.parent_id ? byId.get(r.parent_id) : undefined;
    for (let n = 0; p && n < 10; n += 1) {
      names.unshift(p.name);
      p = p.parent_id ? byId.get(p.parent_id) : undefined;
    }
    return names.join(' › ');
  };
  return list.map((r) => ({ ...r, path: path(r) }));
}

async function reasonView(db: Queryable, id: string): Promise<DowntimeReasonCode> {
  const r = (await listReasons(db)).find((x) => x.id === id);
  if (!r) throw notFound('REASON_NOT_FOUND', 'Downtime reason not found');
  return r;
}

export const CreateDowntimeReason = defineCommand({
  type: 'cost_performance.CreateDowntimeReason.v1',
  permission: P.CONFIG_MANAGE,
  schema: CreateDowntimeReasonCodeBody,
  successStatus: 201,
  async handle(b, ctx) {
    if (b.parent_id) {
      const parent = await one(
        ctx.tx,
        sql`SELECT id FROM cost_performance.downtime_reason WHERE id = ${b.parent_id}`,
      );
      if (!parent) throw invalid('PARENT_NOT_FOUND', 'Parent reason not found', 'parent_id');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.downtime_reason (id, tenant_id, code, name, parent_id, category, is_planned,
          status, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code}, ${b.name}, ${b.parent_id ?? null}, ${b.category},
          ${b.is_planned}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'downtime_reason', resourceId: id, changes: changed(b) });
    return reasonView(ctx.tx, id);
  },
});

export const UpdateDowntimeReason = defineCommand({
  type: 'cost_performance.UpdateDowntimeReason.v1',
  permission: P.CONFIG_MANAGE,
  schema: z.object({ id: z.string().uuid(), changes: UpdateDowntimeReasonCodeBody }),
  async handle({ id, changes: c }, ctx) {
    const current = await reasonView(ctx.tx, id);
    checkVersion(ctx, current.version, 'The downtime reason');
    await guardedUpdate(
      ctx.tx,
      'downtime_reason',
      id,
      current.version,
      sql`name = ${c.name ?? current.name}, category = ${c.category ?? current.category},
          is_planned = ${c.is_planned ?? current.is_planned}, status = ${c.status ?? current.status},
          ${touch(commandEnv(ctx))}`,
    );
    ctx.audit({
      resourceType: 'downtime_reason',
      resourceId: id,
      changes: diff(current as unknown as Record<string, unknown>, c),
    });
    return reasonView(ctx.tx, id);
  },
});

// -- performance calendars -----------------------------------------------------------------------------
interface CalendarRow {
  site_id: string;
  name: string;
  shifts: PerformanceShift[];
  closed_dates: string[];
  version: number;
  updated_at: unknown;
}

export async function getCalendar(
  db: Queryable,
  siteId: string,
): Promise<PerformanceCalendar | null> {
  const r = await one<CalendarRow>(
    db,
    sql`SELECT site_id, name, shifts, closed_dates, version, updated_at
          FROM cost_performance.performance_calendar WHERE site_id = ${siteId}`,
  );
  return r ? { ...r, updated_at: iso(r.updated_at) } : null;
}

export async function calendarDef(db: Queryable, siteId: string): Promise<CalendarDef | null> {
  const c = await getCalendar(db, siteId);
  return c ? { shifts: c.shifts, closedDates: c.closed_dates } : null;
}

export const PutCalendar = defineCommand({
  type: 'cost_performance.PutCalendar.v1',
  permission: null,
  schema: PutCalendarBody.extend({ site_id: z.string().uuid() }),
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    const problems = checkShifts(b.shifts);
    if (problems.length > 0) throw invalid('SHIFT_OVERLAP', problems[0]!, 'shifts', { problems });
    const current = await getCalendar(ctx.tx, b.site_id);
    if (current) checkVersion(ctx, current.version, 'The calendar');
    const closed = [...new Set(b.closed_dates)].sort();
    await ctx.tx.execute(sql`
      INSERT INTO cost_performance.performance_calendar (id, tenant_id, site_id, name, shifts, closed_dates,
        version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${b.site_id}, ${b.name}, ${JSON.stringify(b.shifts)}::jsonb,
        ${JSON.stringify(closed)}::jsonb, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})
      ON CONFLICT (tenant_id, site_id) DO UPDATE SET name = EXCLUDED.name, shifts = EXCLUDED.shifts,
        closed_dates = EXCLUDED.closed_dates, version = cost_performance.performance_calendar.version + 1,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`);
    ctx.audit({
      resourceType: 'performance_calendar',
      resourceId: b.site_id,
      changes: diff((current ?? {}) as Record<string, unknown>, {
        name: b.name,
        shifts: b.shifts,
        closed_dates: closed,
      }),
    });
    return (await getCalendar(ctx.tx, b.site_id))!;
  },
});

// -- ideal cycle times ---------------------------------------------------------------------------------
interface IdealRow {
  id: string;
  site_id: string;
  machine_id: string | null;
  work_center_id: string | null;
  item_id: string | null;
  seconds_per_unit: string;
  effective_from: unknown;
  effective_to: unknown;
  status: 'active' | 'inactive';
  notes: string | null;
  version: number;
}
const IDEAL_COLUMNS = sql`id, site_id, machine_id, work_center_id, item_id, seconds_per_unit::text,
  effective_from, effective_to, status, notes, version`;

async function idealViews(db: Queryable, list: IdealRow[]): Promise<IdealCycleTime[]> {
  const [machine, wc, item] = [
    await refs(
      db,
      'machine_ref',
      list.map((r) => r.machine_id),
    ),
    await refs(
      db,
      'work_center_ref',
      list.map((r) => r.work_center_id),
    ),
    await refs(
      db,
      'item_ref',
      list.map((r) => r.item_id),
    ),
  ];
  return list.map((r) => ({
    id: r.id,
    site_id: r.site_id,
    machine: machine(r.machine_id),
    work_center: wc(r.work_center_id),
    item: item(r.item_id),
    seconds_per_unit: r.seconds_per_unit,
    effective_from: day(r.effective_from),
    effective_to: dayOrNull(r.effective_to),
    status: r.status,
    notes: r.notes,
    version: r.version,
  }));
}

export async function listIdealCycleTimes(
  db: Queryable,
  q: { site_id?: string; machine_id?: string },
): Promise<IdealCycleTime[]> {
  const list = await rows<IdealRow>(
    db,
    sql`SELECT ${IDEAL_COLUMNS} FROM cost_performance.ideal_cycle_time
        WHERE ${where([
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
        ])}
        ORDER BY effective_from DESC, id LIMIT 500`,
  );
  return idealViews(db, list);
}

async function idealView(db: Queryable, id: string): Promise<IdealCycleTime> {
  const r = await one<IdealRow>(
    db,
    sql`SELECT ${IDEAL_COLUMNS} FROM cost_performance.ideal_cycle_time WHERE id = ${id}`,
  );
  if (!r) throw notFound('IDEAL_CYCLE_TIME_NOT_FOUND', 'Ideal cycle time not found');
  return (await idealViews(db, [r]))[0]!;
}

export const CreateIdealCycleTime = defineCommand({
  type: 'cost_performance.CreateIdealCycleTime.v1',
  permission: null,
  schema: CreateIdealCycleTimeBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CONFIG_MANAGE, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    if (b.machine_id) {
      const m = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM cost_performance.machine_ref WHERE id = ${b.machine_id}`,
      );
      if (!m) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', 'machine_id');
      if (m.site_id !== b.site_id)
        throw invalid('SITE_MISMATCH', 'The machine belongs to another plant', 'machine_id');
    }
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO cost_performance.ideal_cycle_time (id, tenant_id, site_id, machine_id, work_center_id,
          item_id, seconds_per_unit, effective_from, effective_to, status, notes, version, created_at,
          updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${b.machine_id ?? null}, ${b.work_center_id ?? null},
          ${b.item_id ?? null}, ${b.seconds_per_unit}, ${b.effective_from}, ${b.effective_to ?? null}, 'active',
          ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'ideal_cycle_time', resourceId: id, changes: changed(b) });
    return idealView(ctx.tx, id);
  },
});

export const UpdateIdealCycleTime = defineCommand({
  type: 'cost_performance.UpdateIdealCycleTime.v1',
  permission: null,
  schema: z.object({ id: z.string().uuid(), changes: UpdateIdealCycleTimeBody }),
  async handle({ id, changes: c }, ctx) {
    const current = await idealView(ctx.tx, id);
    authorize(ctx.principal, P.CONFIG_MANAGE, current.site_id);
    checkVersion(ctx, current.version, 'The ideal cycle time');
    await withConflicts(() =>
      guardedUpdate(
        ctx.tx,
        'ideal_cycle_time',
        id,
        current.version,
        sql`seconds_per_unit = ${c.seconds_per_unit ?? current.seconds_per_unit},
            effective_to = ${c.effective_to === undefined ? current.effective_to : c.effective_to},
            status = ${c.status ?? current.status},
            notes = ${c.notes === undefined ? current.notes : c.notes}, ${touch(commandEnv(ctx))}`,
      ),
    );
    ctx.audit({
      resourceType: 'ideal_cycle_time',
      resourceId: id,
      changes: diff(current as unknown as Record<string, unknown>, c),
    });
    return idealView(ctx.tx, id);
  },
});

/** Candidate ideal cycle times of a plant effective on `onDay` (resolution in machine-performance). */
export interface IdealCandidate {
  machine_id: string | null;
  work_center_id: string | null;
  item_id: string | null;
  seconds_per_unit: string;
  id: string;
}
export const idealCandidates = (db: Queryable, siteId: string, onDay: string) =>
  rows<IdealCandidate>(
    db,
    sql`SELECT id, machine_id, work_center_id, item_id, seconds_per_unit::text
          FROM cost_performance.ideal_cycle_time
         WHERE site_id = ${siteId} AND status = 'active' AND effective_from <= ${onDay}
           AND (effective_to IS NULL OR effective_to >= ${onDay})
         ORDER BY effective_from DESC`,
  );
