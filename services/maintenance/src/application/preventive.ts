/**
 * Preventive maintenance (plan §4.2): procedures (step templates), plans (what to do: type,
 * priority, duration, skills, procedure, parts), schedules (per plan × machine: calendar and/or
 * meter trigger, tolerance, lead time) and occurrences (one per due date / meter value).
 *
 * Generation is idempotent: an occurrence is keyed by (schedule, sequence_no) and a schedule has
 * at most one open occurrence (both database-enforced); schedules are locked with SKIP LOCKED, so
 * concurrent scheduler runs, retries and meter readings never create duplicates. The next
 * occurrence is computed only after the open one is completed, missed or skipped. Plan and
 * schedule edits apply to future occurrences only: work orders carry their own copies.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreatePmPlanBody,
  CreateProcedureBody,
  CreateScheduleBody,
  type OccurrenceListQuery,
  type PlanListQuery,
  type ScheduleListQuery,
  SetPlanPartsBody,
  SetProcedureStepsBody,
  UpdatePmPlanBody,
  UpdateProcedureBody,
  UpdateScheduleBody,
  type MaintenanceProcedureDetail,
  type PmOccurrence,
  type PmPlan,
  type PmPlanDetail,
  type PmSchedule,
  type ProcedureStepInput,
  type UpcomingMaintenance,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type Database,
  type Queryable,
} from '@mom/service-kit';
import Decimal from 'decimal.js';
import { fmt, fmtOrNull } from '../domain/reliability';
import {
  addDays,
  evaluateSchedule,
  isOverdue,
  nextCalendarDue,
  nextMeterDue,
  scheduleProblem,
  type ScheduleState,
} from '../domain/recurrence';
import { MaintenanceRecord } from '../domain/rules';
import {
  day,
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDateOrNull,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  changed,
  authorize,
  authorizeAny,
  checkVersion,
  conflict,
  csv,
  findMachines,
  getSite,
  guardedUpdate,
  inList,
  invalid,
  itemRefs,
  localDay,
  machineRefs,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireActiveSite,
  requireItem,
  requireMachine,
  withConflicts,
} from './common';
import { requireType } from './catalog';
import { occurrenceData, occurrenceRecord, type OccurrenceRow } from './effects';
import { commandEnv, OutboxSink, systemEnv, type Env } from './events';
import {
  createWorkOrder,
  getWorkOrderRow,
  transitionWorkOrder,
  type PartInput,
} from './work-order-core';

// -- procedures ----------------------------------------------------------------------------------
interface ProcedureRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  revision: number;
  status: 'draft' | 'active' | 'retired';
  version: number;
  updated_at: unknown;
  step_count?: number;
}

const PROCEDURE_SELECT = sql`
  SELECT p.*, (SELECT count(*)::int FROM maintenance.procedure_step s WHERE s.procedure_id = p.id) AS step_count
  FROM maintenance.maintenance_procedure p`;

async function procedureRow(db: Queryable, id: string) {
  const p = await one<ProcedureRow>(db, sql`${PROCEDURE_SELECT} WHERE p.id = ${id}`);
  if (!p) throw notFound('PROCEDURE_NOT_FOUND', 'Procedure not found');
  return p;
}

const procedureView = (p: ProcedureRow) => ({
  id: p.id,
  code: p.code,
  name: p.name,
  description: p.description,
  revision: p.revision,
  status: p.status,
  step_count: p.step_count ?? 0,
  version: p.version,
  updated_at: iso(p.updated_at),
});

export async function listProcedures(db: Queryable, q: { status?: string; q?: string }) {
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const r = await rows<ProcedureRow>(
    db,
    sql`${PROCEDURE_SELECT} WHERE ${where([
      q.status ? sql`p.status = ${q.status}` : null,
      term ? sql`(p.code ILIKE ${term} OR p.name ILIKE ${term})` : null,
    ])} ORDER BY p.code`,
  );
  return { items: r.map(procedureView) };
}

export async function procedureDetail(
  db: Queryable,
  id: string,
): Promise<MaintenanceProcedureDetail> {
  const p = await procedureRow(db, id);
  const steps = await rows<{
    id: string;
    step_no: number;
    instruction: string;
    step_type: 'action' | 'check' | 'measurement';
    expected_value: string | null;
    unit: string | null;
    min_value: string | null;
    max_value: string | null;
    is_mandatory: boolean;
    estimated_minutes: number | null;
  }>(db, sql`SELECT * FROM maintenance.procedure_step WHERE procedure_id = ${id} ORDER BY step_no`);
  return {
    ...procedureView(p),
    steps: steps.map((s) => ({
      id: s.id,
      step_no: s.step_no,
      instruction: s.instruction,
      step_type: s.step_type,
      expected_value: s.expected_value,
      unit: s.unit,
      min_value: fmtOrNull(s.min_value),
      max_value: fmtOrNull(s.max_value),
      is_mandatory: s.is_mandatory,
      estimated_minutes: s.estimated_minutes,
    })),
  };
}

async function writeSteps(
  env: Env,
  procedureId: string,
  steps: z.output<typeof ProcedureStepInput>[],
) {
  for (const [i, s] of steps.entries()) {
    if (s.min_value != null && s.max_value != null && new Decimal(s.max_value).lt(s.min_value)) {
      throw invalid('INVALID_LIMITS', 'The maximum is below the minimum', `steps.${i}.max_value`);
    }
  }
  await env.tx.execute(
    sql`DELETE FROM maintenance.procedure_step WHERE procedure_id = ${procedureId}`,
  );
  for (const [i, s] of steps.entries()) {
    await env.tx.execute(sql`
      INSERT INTO maintenance.procedure_step (id, tenant_id, procedure_id, step_no, instruction, step_type,
        expected_value, unit, min_value, max_value, is_mandatory, estimated_minutes)
      VALUES (${uuid7()}, ${env.tenantId}, ${procedureId}, ${i + 1}, ${s.instruction}, ${s.step_type},
        ${s.expected_value ?? null}, ${s.unit ?? null}, ${s.min_value ?? null}, ${s.max_value ?? null}, ${s.is_mandatory},
        ${s.estimated_minutes ?? null})`);
  }
}

export const CreateProcedure = defineCommand({
  type: 'maintenance.CreateProcedure.v1',
  permission: null,
  schema: CreateProcedureBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorizeAny(ctx.principal, P.PM_MANAGE);
    const id = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO maintenance.maintenance_procedure (id, tenant_id, code, name, description, revision, status, version,
          created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null}, 1, 'draft', 1,
          ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    await writeSteps(commandEnv(ctx), id, b.steps);
    ctx.audit({ resourceType: 'maintenance_procedure', resourceId: id });
    return procedureDetail(ctx.tx, id);
  },
});

export const UpdateProcedure = defineCommand({
  type: 'maintenance.UpdateProcedure.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateProcedureBody }),
  async handle({ id, changes }, ctx) {
    authorizeAny(ctx.principal, P.PM_MANAGE);
    const p = await procedureRow(ctx.tx, id);
    checkVersion(ctx, p.version, `Procedure ${p.code}`);
    if (p.status === 'retired')
      throw conflict('PROCEDURE_RETIRED', `Procedure ${p.code} is retired`);
    const sets = (['name', 'description'] as const)
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${p.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'maintenance_procedure', id, p.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'maintenance_procedure', resourceId: id, changes: changed(changes) });
    return procedureDetail(ctx.tx, id);
  },
});

/** Replace the steps; an active procedure gets a new revision (work orders keep their copies). */
export const SetProcedureSteps = defineCommand({
  type: 'maintenance.SetProcedureSteps.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: SetProcedureStepsBody }),
  async handle({ id, body }, ctx) {
    authorizeAny(ctx.principal, P.PM_MANAGE);
    const p = await procedureRow(ctx.tx, id);
    checkVersion(ctx, p.version, `Procedure ${p.code}`);
    if (p.status === 'retired')
      throw conflict('PROCEDURE_RETIRED', `Procedure ${p.code} is retired`);
    if (p.status === 'active' && body.steps.length === 0) {
      throw invalid('STEPS_REQUIRED', 'An active procedure needs at least one step', 'steps');
    }
    await writeSteps(commandEnv(ctx), id, body.steps);
    await guardedUpdate(
      ctx.tx,
      'maintenance_procedure',
      id,
      p.version,
      sql`revision = ${p.status === 'active' ? p.revision + 1 : p.revision}, version = ${p.version + 1},
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'maintenance_procedure',
      resourceId: id,
      changes: changed({ steps: body.steps.length }),
    });
    return procedureDetail(ctx.tx, id);
  },
});

export const ChangeProcedureStatus = defineCommand({
  type: 'maintenance.ChangeProcedureStatus.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(['activate', 'retire']) }),
  async handle({ id, action }, ctx) {
    authorizeAny(ctx.principal, P.PM_MANAGE);
    const p = await procedureRow(ctx.tx, id);
    checkVersion(ctx, p.version, `Procedure ${p.code}`);
    const from = action === 'activate' ? ['draft'] : ['draft', 'active'];
    if (!from.includes(p.status))
      throw conflict('INVALID_STATE_TRANSITION', `Cannot ${action} a ${p.status} procedure`);
    if (action === 'activate' && (p.step_count ?? 0) === 0) {
      throw invalid(
        'STEPS_REQUIRED',
        'A procedure needs at least one step to be activated',
        'steps',
      );
    }
    const to = action === 'activate' ? 'active' : 'retired';
    await guardedUpdate(
      ctx.tx,
      'maintenance_procedure',
      id,
      p.version,
      sql`status = ${to}, version = ${p.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'maintenance_procedure',
      resourceId: id,
      changes: changed({ status: to }),
    });
    return procedureDetail(ctx.tx, id);
  },
});

// -- plans ---------------------------------------------------------------------------------------
interface PlanRow {
  id: string;
  tenant_id: string;
  site_id: string;
  plan_number: string;
  code: string;
  name: string;
  description: string | null;
  work_order_type_id: string;
  priority: number;
  procedure_id: string | null;
  estimated_minutes: number | null;
  required_skills: PmPlan['required_skills'];
  requires_shutdown: boolean;
  planned_downtime_minutes: number | null;
  status: PmPlan['status'];
  attributes: Record<string, unknown>;
  version: number;
  updated_at: unknown;
}

async function planRow(db: Queryable, id: string, forUpdate = false) {
  const p = await one<PlanRow>(
    db,
    sql`SELECT * FROM maintenance.pm_plan WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!p) throw notFound('PLAN_NOT_FOUND', 'Preventive plan not found');
  return p;
}

async function planViews(db: Queryable, list: PlanRow[]): Promise<PmPlan[]> {
  if (list.length === 0) return [];
  const types = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.work_order_type WHERE id = ANY(${uuidArray(list.map((p) => p.work_order_type_id))})`,
  );
  const procs = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.maintenance_procedure
        WHERE id = ANY(${uuidArray(list.map((p) => p.procedure_id).filter((x): x is string => Boolean(x)))})`,
  );
  const counts = await rows<{ plan_id: string; n: number }>(
    db,
    sql`SELECT plan_id, count(*)::int AS n FROM maintenance.pm_schedule WHERE plan_id = ANY(${uuidArray(list.map((p) => p.id))})
        GROUP BY plan_id`,
  );
  return list.map((p) => ({
    id: p.id,
    site_id: p.site_id,
    plan_number: p.plan_number,
    code: p.code,
    name: p.name,
    description: p.description,
    work_order_type: types.find((t) => t.id === p.work_order_type_id) ?? {
      id: p.work_order_type_id,
      code: '?',
      name: '?',
    },
    priority: p.priority,
    procedure: procs.find((x) => x.id === p.procedure_id) ?? null,
    estimated_minutes: p.estimated_minutes,
    required_skills: p.required_skills ?? [],
    requires_shutdown: p.requires_shutdown,
    planned_downtime_minutes: p.planned_downtime_minutes,
    status: p.status,
    schedule_count: counts.find((c) => c.plan_id === p.id)?.n ?? 0,
    version: p.version,
    updated_at: iso(p.updated_at),
  }));
}

export async function listPlans(db: Queryable, q: z.output<typeof PlanListQuery>) {
  const after = decodeCursor(q.cursor);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<PlanRow>(
    db,
    sql`SELECT * FROM maintenance.pm_plan p WHERE ${where([
      q.site_id ? sql`p.site_id = ${q.site_id}` : null,
      q.status ? sql`p.status = ${q.status}` : null,
      q.machine_id
        ? sql`EXISTS (SELECT 1 FROM maintenance.pm_schedule s WHERE s.plan_id = p.id AND s.machine_id = ${q.machine_id})`
        : null,
      term
        ? sql`(p.code ILIKE ${term} OR p.name ILIKE ${term} OR p.plan_number ILIKE ${term})`
        : null,
      after ? sql`p.id < ${after}` : null,
    ])} ORDER BY p.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await planViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

async function planParts(db: Queryable, planId: string) {
  const parts = await rows<{
    id: string;
    item_id: string;
    quantity: string;
    uom: string;
    notes: string | null;
  }>(
    db,
    sql`SELECT id, item_id, quantity::text AS quantity, uom, notes FROM maintenance.pm_plan_part WHERE plan_id = ${planId}
        ORDER BY id`,
  );
  return parts;
}

export async function planDetail(db: Queryable, id: string, now: Date): Promise<PmPlanDetail> {
  const p = await planRow(db, id);
  const [base] = await planViews(db, [p]);
  const parts = await planParts(db, id);
  const items = await itemRefs(
    db,
    parts.map((x) => x.item_id),
  );
  const schedules = await rows<ScheduleRow>(
    db,
    sql`SELECT * FROM maintenance.pm_schedule WHERE plan_id = ${id} ORDER BY created_at`,
  );
  const occ = await rows<OccurrenceRow>(
    db,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE plan_id = ${id} ORDER BY generated_at DESC LIMIT 50`,
  );
  return {
    ...base!,
    parts: parts.map((x) => ({
      id: x.id,
      item: items(x.item_id),
      quantity: fmt(x.quantity),
      uom: x.uom,
      notes: x.notes,
    })),
    schedules: await scheduleViews(db, schedules, now),
    recent_occurrences: await occurrenceViews(db, occ),
    attributes: p.attributes ?? {},
  };
}

async function writePlanParts(
  env: Env,
  plan: PlanRow,
  parts: z.output<typeof CreatePmPlanBody>['parts'],
) {
  const seen = new Set<string>();
  await env.tx.execute(sql`DELETE FROM maintenance.pm_plan_part WHERE plan_id = ${plan.id}`);
  for (const [i, part] of parts.entries()) {
    if (seen.has(part.item_id))
      throw invalid('DUPLICATE_ITEM', 'The item is listed twice', `parts.${i}.item_id`);
    seen.add(part.item_id);
    const item = await requireItem(env.tx, part.item_id, `parts.${i}.item_id`);
    await env.tx.execute(sql`
      INSERT INTO maintenance.pm_plan_part (id, tenant_id, site_id, plan_id, item_id, quantity, uom, notes)
      VALUES (${uuid7()}, ${env.tenantId}, ${plan.site_id}, ${plan.id}, ${part.item_id}, ${part.quantity},
        ${(part.uom ?? item.base_uom).toUpperCase()}, ${part.notes ?? null})`);
  }
}

async function requireActiveProcedure(db: Queryable, id: string | null | undefined) {
  if (!id) return;
  const p = await procedureRow(db, id);
  if (p.status !== 'active')
    throw invalid('PROCEDURE_NOT_ACTIVE', `Procedure ${p.code} is not active`, 'procedure_id');
}

export const CreatePlan = defineCommand({
  type: 'maintenance.CreatePmPlan.v1',
  permission: P.PM_MANAGE,
  schema: CreatePmPlanBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    const type = await requireType(ctx.tx, b.work_order_type_id);
    await requireActiveProcedure(ctx.tx, b.procedure_id);
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'pm_plan', 'PM-');
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO maintenance.pm_plan (id, tenant_id, site_id, plan_number, code, name, description, work_order_type_id,
          priority, procedure_id, estimated_minutes, required_skills, requires_shutdown, planned_downtime_minutes, status,
          attributes, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.code.toUpperCase()}, ${b.name}, ${b.description ?? null},
          ${type.id}, ${b.priority ?? type.default_priority}, ${b.procedure_id ?? null}, ${b.estimated_minutes ?? null},
          ${JSON.stringify(b.required_skills)}::jsonb, ${b.requires_shutdown}, ${b.planned_downtime_minutes ?? null}, 'draft',
          ${JSON.stringify(b.attributes)}::jsonb, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    const plan = await planRow(ctx.tx, id);
    await writePlanParts(commandEnv(ctx), plan, b.parts);
    ctx.audit({ resourceType: 'pm_plan', resourceId: id });
    return planDetail(ctx.tx, id, ctx.now);
  },
});

export const UpdatePlan = defineCommand({
  type: 'maintenance.UpdatePmPlan.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdatePmPlanBody }),
  async handle({ id, changes }, ctx) {
    const p = await planRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.code}`);
    if (p.status === 'retired') throw conflict('PLAN_RETIRED', `Plan ${p.code} is retired`);
    if (changes.work_order_type_id) await requireType(ctx.tx, changes.work_order_type_id);
    if (changes.procedure_id) await requireActiveProcedure(ctx.tx, changes.procedure_id);
    const simple = [
      'name',
      'description',
      'work_order_type_id',
      'priority',
      'procedure_id',
      'estimated_minutes',
      'requires_shutdown',
      'planned_downtime_minutes',
    ] as const;
    const sets: SQL[] = simple
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    if (changes.required_skills !== undefined)
      sets.push(sql`required_skills = ${JSON.stringify(changes.required_skills)}::jsonb`);
    if (changes.attributes !== undefined)
      sets.push(sql`attributes = ${JSON.stringify(changes.attributes)}::jsonb`);
    sets.push(
      sql`version = ${p.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'pm_plan', id, p.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'pm_plan', resourceId: id, changes: changed(changes) });
    return planDetail(ctx.tx, id, ctx.now);
  },
});

export const SetPlanParts = defineCommand({
  type: 'maintenance.SetPmPlanParts.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: SetPlanPartsBody }),
  async handle({ id, body }, ctx) {
    const p = await planRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.code}`);
    if (p.status === 'retired') throw conflict('PLAN_RETIRED', `Plan ${p.code} is retired`);
    await writePlanParts(commandEnv(ctx), p, body.parts);
    await guardedUpdate(
      ctx.tx,
      'pm_plan',
      id,
      p.version,
      sql`version = ${p.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({
      resourceType: 'pm_plan',
      resourceId: id,
      changes: changed({ parts: body.parts.length }),
    });
    return planDetail(ctx.tx, id, ctx.now);
  },
});

const PLAN_TRANSITIONS = {
  activate: { from: ['draft', 'suspended'], to: 'active' },
  suspend: { from: ['active'], to: 'suspended' },
  retire: { from: ['draft', 'active', 'suspended'], to: 'retired' },
} as const;

export const ChangePlanStatus = defineCommand({
  type: 'maintenance.ChangePmPlanStatus.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['activate', 'suspend', 'retire']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const p = await planRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, p.site_id);
    checkVersion(ctx, p.version, `Plan ${p.code}`);
    const t = PLAN_TRANSITIONS[action];
    if (!(t.from as readonly string[]).includes(p.status)) {
      throw conflict('INVALID_STATE_TRANSITION', `Cannot ${action} a ${p.status} plan`);
    }
    if (action === 'activate') {
      await requireType(ctx.tx, p.work_order_type_id);
      await requireActiveProcedure(ctx.tx, p.procedure_id);
    }
    const r = MaintenanceRecord.of('PmPlan', 'preventive_plan', p)
      .event(
        `${action === 'activate' ? 'activated' : action === 'suspend' ? 'suspended' : 'retired'}`,
        ctx.now,
        {
          plan_id: id,
          plan_number: p.plan_number,
          code: p.code,
          site_id: p.site_id,
          reason: reason ?? null,
        },
        p.site_id,
      )
      .transition(action, p.status, t.to, ctx.now, reason ?? null);
    await guardedUpdate(
      ctx.tx,
      'pm_plan',
      id,
      p.version,
      sql`status = ${t.to}, version = ${r.version}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(r);
    ctx.audit({ resourceType: 'pm_plan', resourceId: id, changes: changed({ status: t.to }) });
    return planDetail(ctx.tx, id, ctx.now);
  },
});

// -- schedules -----------------------------------------------------------------------------------
interface ScheduleRow {
  id: string;
  tenant_id: string;
  site_id: string;
  plan_id: string;
  machine_id: string;
  trigger_type: PmSchedule['trigger_type'];
  frequency: PmSchedule['frequency'];
  interval_count: number | null;
  start_on: unknown;
  basis: PmSchedule['basis'];
  meter_id: string | null;
  meter_interval: string | null;
  meter_tolerance: string | null;
  meter_lead: string | null;
  tolerance_before_days: number;
  tolerance_after_days: number;
  lead_days: number;
  last_completed_at: unknown;
  last_completed_meter: string | null;
  last_due_on: unknown;
  last_sequence_no: number;
  status: PmSchedule['status'];
  version: number;
}

async function scheduleRow(db: Queryable, id: string, forUpdate = false) {
  const s = await one<ScheduleRow>(
    db,
    sql`SELECT * FROM maintenance.pm_schedule WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!s) throw notFound('SCHEDULE_NOT_FOUND', 'Schedule not found');
  return s;
}

function scheduleState(s: ScheduleRow, timeZone: string | null | undefined): ScheduleState {
  const completed = toDateOrNull(s.last_completed_at);
  return {
    trigger_type: s.trigger_type,
    frequency: s.frequency,
    interval_count: s.interval_count,
    start_on: dayOrNull(s.start_on),
    basis: s.basis,
    meter_interval: s.meter_interval,
    meter_tolerance: s.meter_tolerance,
    meter_lead: s.meter_lead,
    tolerance_before_days: s.tolerance_before_days,
    tolerance_after_days: s.tolerance_after_days,
    lead_days: s.lead_days,
    last_completed_on: completed ? localDay(completed, timeZone) : null,
    last_completed_meter: s.last_completed_meter,
    last_due_on: dayOrNull(s.last_due_on),
  };
}

interface MeterRow {
  id: string;
  machine_id: string;
  meter_code: string | null;
  unit: string | null;
  lifetime_value: string;
  last_reading_at: unknown;
}

async function scheduleViews(db: Queryable, list: ScheduleRow[], now: Date): Promise<PmSchedule[]> {
  if (list.length === 0) return [];
  const machines = await machineRefs(
    db,
    list.map((s) => s.machine_id),
  );
  const plans = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.pm_plan WHERE id = ANY(${uuidArray([...new Set(list.map((s) => s.plan_id))])})`,
  );
  const meters = await rows<MeterRow>(
    db,
    sql`SELECT id, machine_id, meter_code, unit, lifetime_value::text AS lifetime_value, last_reading_at FROM maintenance.meter_ref
        WHERE id = ANY(${uuidArray(list.map((s) => s.meter_id).filter((x): x is string => Boolean(x)))})`,
  );
  const open = await rows<OccurrenceRow>(
    db,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE status = 'open' AND schedule_id = ANY(${uuidArray(list.map((s) => s.id))})`,
  );
  const openViews = await occurrenceViews(db, open);
  const zones = new Map<string, string | undefined>();
  for (const siteId of new Set(list.map((s) => s.site_id)))
    zones.set(siteId, (await getSite(db, siteId))?.time_zone);
  void now;
  return list.map((s) => {
    const plan = plans.find((p) => p.id === s.plan_id);
    const meter = meters.find((m) => m.id === s.meter_id);
    const occ = open.find((o) => o.schedule_id === s.id);
    const state = scheduleState(s, zones.get(s.site_id));
    return {
      id: s.id,
      plan_id: s.plan_id,
      plan_code: plan?.code ?? '?',
      plan_name: plan?.name ?? '?',
      machine: machines(s.machine_id, s.site_id),
      trigger_type: s.trigger_type,
      frequency: s.frequency,
      interval_count: s.interval_count,
      start_on: dayOrNull(s.start_on),
      basis: s.basis,
      meter: s.meter_id
        ? {
            id: s.meter_id,
            code: meter?.meter_code ?? null,
            unit: meter?.unit ?? null,
            lifetime_value: fmtOrNull(meter?.lifetime_value),
            last_reading_at: isoOrNull(meter?.last_reading_at),
          }
        : null,
      meter_interval: fmtOrNull(s.meter_interval),
      meter_tolerance: fmtOrNull(s.meter_tolerance),
      meter_lead: fmtOrNull(s.meter_lead),
      tolerance_before_days: s.tolerance_before_days,
      tolerance_after_days: s.tolerance_after_days,
      lead_days: s.lead_days,
      last_completed_at: isoOrNull(s.last_completed_at),
      last_completed_meter: fmtOrNull(s.last_completed_meter),
      next_due_on: occ ? dayOrNull(occ.due_on) : nextCalendarDue(state),
      next_due_meter: occ ? fmtOrNull(occ.due_meter) : fmtOrNull(nextMeterDue(state)),
      open_occurrence: openViews.find((o) => o.schedule_id === s.id) ?? null,
      status: s.status,
      version: s.version,
    };
  });
}

export async function listSchedules(
  db: Queryable,
  q: z.output<typeof ScheduleListQuery>,
  now: Date,
) {
  const list = await rows<ScheduleRow>(
    db,
    sql`SELECT * FROM maintenance.pm_schedule WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
      q.plan_id ? sql`plan_id = ${q.plan_id}` : null,
      q.status ? sql`status = ${q.status}` : null,
    ])} ORDER BY created_at LIMIT 1000`,
  );
  return { items: await scheduleViews(db, list, now) };
}

async function validateMeter(db: Queryable, meterId: string | null | undefined, machineId: string) {
  if (!meterId) return null;
  const m = await one<MeterRow>(
    db,
    sql`SELECT id, machine_id, meter_code, unit, lifetime_value::text AS lifetime_value, last_reading_at
        FROM maintenance.meter_ref WHERE id = ${meterId}`,
  );
  // Meters become known with their first reading; a meter without readings is accepted.
  if (m && m.machine_id !== machineId) {
    throw invalid('METER_NOT_ON_MACHINE', 'The meter belongs to another machine', 'meter_id');
  }
  return m;
}

export const CreateSchedule = defineCommand({
  type: 'maintenance.CreatePmSchedule.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: CreateScheduleBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const p = await planRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, p.site_id);
    if (p.status === 'retired') throw conflict('PLAN_RETIRED', `Plan ${p.code} is retired`);
    await requireMachine(ctx.tx, body.machine_id, p.site_id);
    const problem = scheduleProblem(body);
    if (problem) throw invalid('SCHEDULE_INVALID', problem.message, problem.field);
    const meter = await validateMeter(ctx.tx, body.meter_id, body.machine_id);
    const baseline =
      body.last_completed_meter ??
      (body.trigger_type !== 'calendar' ? meter?.lifetime_value : null) ??
      null;
    const site = await getSite(ctx.tx, p.site_id);
    const lastCompleted = body.last_completed_on
      ? new Date(`${body.last_completed_on}T12:00:00Z`)
      : null;
    if (body.last_completed_on && body.last_completed_on > localDay(ctx.now, site?.time_zone)) {
      throw invalid(
        'FUTURE_TIME',
        'The last completion cannot be in the future',
        'last_completed_on',
      );
    }
    const sid = uuid7();
    await withConflicts(() =>
      ctx.tx.execute(sql`
        INSERT INTO maintenance.pm_schedule (id, tenant_id, site_id, plan_id, machine_id, trigger_type, frequency,
          interval_count, start_on, basis, meter_id, meter_interval, meter_tolerance, meter_lead, tolerance_before_days,
          tolerance_after_days, lead_days, last_completed_at, last_completed_meter, status, version, created_at, updated_at,
          created_by, updated_by)
        VALUES (${sid}, ${ctx.tenantId}, ${p.site_id}, ${id}, ${body.machine_id}, ${body.trigger_type},
          ${body.trigger_type === 'meter' ? null : (body.frequency ?? null)},
          ${body.trigger_type === 'meter' ? null : (body.interval_count ?? null)},
          ${body.trigger_type === 'meter' ? null : (body.start_on ?? null)}, ${body.basis},
          ${body.trigger_type === 'calendar' ? null : (body.meter_id ?? null)},
          ${body.trigger_type === 'calendar' ? null : (body.meter_interval ?? null)}, ${body.meter_tolerance ?? null},
          ${body.meter_lead ?? null}, ${body.tolerance_before_days}, ${body.tolerance_after_days}, ${body.lead_days},
          ${lastCompleted}, ${baseline}, 'active', 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
    );
    ctx.audit({ resourceType: 'pm_schedule', resourceId: sid });
    return (await scheduleViews(ctx.tx, [await scheduleRow(ctx.tx, sid)], ctx.now))[0]!;
  },
});

export const UpdateSchedule = defineCommand({
  type: 'maintenance.UpdatePmSchedule.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateScheduleBody }),
  async handle({ id, changes }, ctx) {
    const s = await scheduleRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, s.site_id);
    checkVersion(ctx, s.version, 'The schedule');
    const merged = {
      trigger_type: s.trigger_type,
      frequency: changes.frequency !== undefined ? changes.frequency : s.frequency,
      interval_count:
        changes.interval_count !== undefined ? changes.interval_count : s.interval_count,
      start_on: dayOrNull(s.start_on),
      meter_id: s.meter_id,
      meter_interval:
        changes.meter_interval !== undefined ? changes.meter_interval : s.meter_interval,
    };
    const problem = scheduleProblem(merged);
    if (problem) throw invalid('SCHEDULE_INVALID', problem.message, problem.field);
    const fields = [
      'frequency',
      'interval_count',
      'basis',
      'meter_interval',
      'meter_tolerance',
      'meter_lead',
      'tolerance_before_days',
      'tolerance_after_days',
      'lead_days',
    ] as const;
    const sets: SQL[] = fields
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${s.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'pm_schedule', id, s.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'pm_schedule', resourceId: id, changes: changed(changes) });
    return (await scheduleViews(ctx.tx, [await scheduleRow(ctx.tx, id)], ctx.now))[0]!;
  },
});

export const ChangeScheduleStatus = defineCommand({
  type: 'maintenance.ChangePmScheduleStatus.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: z.enum(['suspend', 'resume']) }),
  async handle({ id, action }, ctx) {
    const s = await scheduleRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, s.site_id);
    checkVersion(ctx, s.version, 'The schedule');
    const to = action === 'suspend' ? 'suspended' : 'active';
    if (s.status === to)
      throw conflict('INVALID_STATE_TRANSITION', `The schedule is already ${to}`);
    if (to === 'active') await requireMachine(ctx.tx, s.machine_id, s.site_id);
    await guardedUpdate(
      ctx.tx,
      'pm_schedule',
      id,
      s.version,
      sql`status = ${to}, version = ${s.version + 1}, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.audit({ resourceType: 'pm_schedule', resourceId: id, changes: changed({ status: to }) });
    return (await scheduleViews(ctx.tx, [await scheduleRow(ctx.tx, id)], ctx.now))[0]!;
  },
});

// -- occurrences ---------------------------------------------------------------------------------
export async function occurrenceViews(
  db: Queryable,
  list: OccurrenceRow[],
): Promise<PmOccurrence[]> {
  if (list.length === 0) return [];
  const machines = await machineRefs(
    db,
    list.map((o) => o.machine_id),
  );
  const plans = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.pm_plan WHERE id = ANY(${uuidArray([...new Set(list.map((o) => o.plan_id))])})`,
  );
  const wos = await rows<{
    id: string;
    wo_number: string;
    status: PmOccurrence['status'] & string;
  }>(
    db,
    sql`SELECT id, wo_number, status FROM maintenance.work_order
        WHERE id = ANY(${uuidArray(list.map((o) => o.work_order_id).filter((x): x is string => Boolean(x)))})`,
  );
  return list.map((o) => {
    const plan = plans.find((p) => p.id === o.plan_id);
    const wo = wos.find((w) => w.id === o.work_order_id);
    return {
      id: o.id,
      schedule_id: o.schedule_id,
      plan: plan ?? { id: o.plan_id, code: '?', name: '?' },
      machine: machines(o.machine_id, o.site_id),
      sequence_no: o.sequence_no,
      due_on: dayOrNull(o.due_on),
      due_meter: fmtOrNull(o.due_meter),
      window_start: day(o.window_start),
      window_end: day(o.window_end),
      trigger_reason: o.trigger_reason,
      status: o.status,
      is_overdue: o.is_overdue,
      work_order: wo ? { id: wo.id, wo_number: wo.wo_number, status: wo.status as never } : null,
      generated_at: iso((o as unknown as { generated_at: unknown }).generated_at),
      completed_at: isoOrNull(o.completed_at),
      completed_meter: fmtOrNull(o.completed_meter),
      compliance: o.compliance as PmOccurrence['compliance'],
    };
  });
}

export async function listOccurrences(db: Queryable, q: z.output<typeof OccurrenceListQuery>) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const list = await rows<OccurrenceRow>(
    db,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE ${where([
      q.site_id ? sql`site_id = ${q.site_id}` : null,
      q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
      q.plan_id ? sql`plan_id = ${q.plan_id}` : null,
      statuses.length ? inList(sql`status`, statuses) : null,
      q.overdue !== undefined ? sql`is_overdue = ${q.overdue}` : null,
      q.from ? sql`window_end >= ${q.from}::date` : null,
      q.to ? sql`window_start <= ${q.to}::date` : null,
      after ? sql`id < ${after}` : null,
    ])} ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await occurrenceViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

/** Open occurrences plus the projected next due date / meter value of every active schedule. */
export async function upcoming(
  db: Queryable,
  q: { site_id?: string; machine_id?: string; days: number },
  now: Date,
): Promise<{ items: UpcomingMaintenance[] }> {
  const list = await rows<ScheduleRow>(
    db,
    sql`SELECT s.* FROM maintenance.pm_schedule s JOIN maintenance.pm_plan p ON p.id = s.plan_id
        WHERE s.status = 'active' AND p.status = 'active' AND ${where([
          q.site_id ? sql`s.site_id = ${q.site_id}` : null,
          q.machine_id ? sql`s.machine_id = ${q.machine_id}` : null,
        ])}`,
  );
  const views = await scheduleViews(db, list, now);
  const items: UpcomingMaintenance[] = [];
  for (const v of views) {
    const site = await getSite(db, v.machine.site_id);
    const horizon = addDays(localDay(now, site?.time_zone), q.days);
    const due = v.next_due_on;
    const meterDue = v.next_due_meter;
    if (!v.open_occurrence && !meterDue && (!due || due > horizon)) continue;
    items.push({
      schedule_id: v.id,
      plan: { id: v.plan_id, code: v.plan_code, name: v.plan_name },
      machine: v.machine,
      due_on: due,
      due_meter: meterDue,
      current_meter: v.meter?.lifetime_value ?? null,
      occurrence: v.open_occurrence,
      projected: !v.open_occurrence,
    });
  }
  items.sort((a, b) => (a.due_on ?? '9999').localeCompare(b.due_on ?? '9999'));
  return { items };
}

// -- generation ----------------------------------------------------------------------------------
/** Midnight of a plant-local day as an instant. */
export function zonedMidnight(dayStr: string, timeZone: string | null | undefined): Date {
  const utc = new Date(`${dayStr}T00:00:00Z`);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone ?? 'UTC',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(utc);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const asLocal = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour'),
      get('minute'),
      get('second'),
    );
    return new Date(utc.getTime() - (asLocal - utc.getTime()));
  } catch {
    return utc;
  }
}

export interface GenerationResult {
  generated: boolean;
  overdue: boolean;
  occurrence_id?: string;
  work_order_id?: string;
}

/**
 * Evaluate one (locked) schedule: flag its open occurrence overdue, or generate the next
 * occurrence and its approved work order when due (or when `manual`).
 */
export async function evaluateAndGenerate(
  env: Env,
  s: ScheduleRow,
  options: { manual?: boolean } = {},
): Promise<GenerationResult> {
  const plan = await planRow(env.tx, s.plan_id);
  const machine = (await findMachines(env.tx, [s.machine_id])).get(s.machine_id);
  const site = await getSite(env.tx, s.site_id);
  const today = localDay(env.now, site?.time_zone);
  const meter = s.meter_id
    ? await one<{ lifetime_value: string }>(
        env.tx,
        sql`SELECT lifetime_value::text AS lifetime_value FROM maintenance.meter_ref WHERE id = ${s.meter_id}`,
      )
    : null;
  const open = await one<OccurrenceRow>(
    env.tx,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE schedule_id = ${s.id} AND status = 'open' FOR UPDATE`,
  );
  if (open) {
    if (options.manual)
      throw conflict('OCCURRENCE_OPEN', 'The schedule already has an open occurrence');
    const overdue = isOverdue(
      {
        trigger_reason: open.trigger_reason,
        due_on: dayOrNull(open.due_on),
        due_meter: open.due_meter,
        window_start: day(open.window_start),
        window_end: day(open.window_end),
      },
      today,
      meter?.lifetime_value ?? null,
      s.meter_tolerance,
    );
    if (overdue && !open.is_overdue) {
      const r = occurrenceRecord(open);
      r.event('overdue', env.now, occurrenceData(open, { plan_code: plan.code }), open.site_id);
      await guardedUpdate(
        env.tx,
        'pm_occurrence',
        open.id,
        open.version,
        sql`is_overdue = true, overdue_at = ${env.now}, version = ${r.version}`,
      );
      env.sink(r);
      return { generated: false, overdue: true };
    }
    return { generated: false, overdue: false };
  }
  if (!options.manual) {
    if (s.status !== 'active' || plan.status !== 'active')
      return { generated: false, overdue: false };
    if (
      !machine ||
      ['retired', 'disposed', 'temporarily_decommissioned'].includes(machine.lifecycle_status)
    ) {
      return { generated: false, overdue: false };
    }
  } else if (plan.status === 'retired') {
    throw conflict('PLAN_NOT_ACTIVE', `Plan ${plan.code} is retired`);
  }
  const decision = evaluateSchedule(
    scheduleState(s, site?.time_zone),
    today,
    meter?.lifetime_value ?? null,
  );
  if (!decision.generate && !options.manual) return { generated: false, overdue: false };
  const reason = options.manual ? 'manual' : decision.reason!;
  const dueOn = options.manual
    ? decision.due_on && decision.due_on <= today
      ? decision.due_on
      : today
    : decision.due_on;
  const windowStart = options.manual ? today : decision.window_start;
  const windowEnd = options.manual ? addDays(today, s.tolerance_after_days) : decision.window_end;
  const sequence = s.last_sequence_no + 1;
  const occurrenceId = uuid7();
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO maintenance.pm_occurrence (id, tenant_id, site_id, schedule_id, plan_id, machine_id, sequence_no, due_on,
        due_meter, window_start, window_end, trigger_reason, status, generated_at, version)
      VALUES (${occurrenceId}, ${env.tenantId}, ${s.site_id}, ${s.id}, ${s.plan_id}, ${s.machine_id}, ${sequence}, ${dueOn},
        ${decision.due_meter?.toFixed() ?? null}, ${windowStart}, ${windowEnd}, ${reason}, 'open', ${env.now}, 1)`),
  );
  await env.tx.execute(sql`
    UPDATE maintenance.pm_schedule SET last_sequence_no = ${sequence}, last_due_on = COALESCE(${dueOn}::date, last_due_on),
      updated_at = ${env.now}
    WHERE id = ${s.id}`);
  const type = await one<{
    id: string;
    category: never;
    requires_approval: boolean;
    requires_inspection: boolean;
    default_priority: number;
    status: string;
  }>(env.tx, sql`SELECT * FROM maintenance.work_order_type WHERE id = ${plan.work_order_type_id}`);
  const parts = await planParts(env.tx, plan.id);
  const wo = await createWorkOrder(env, {
    site_id: s.site_id,
    machine_id: s.machine_id,
    type: type!,
    title: `${plan.name}`,
    description: plan.description,
    priority: plan.priority,
    planned_start_at: zonedMidnight(windowStart, site?.time_zone),
    planned_end_at: zonedMidnight(addDays(windowEnd, 1), site?.time_zone),
    estimated_minutes: plan.estimated_minutes,
    required_skills: plan.required_skills ?? [],
    requires_shutdown: plan.requires_shutdown,
    procedure_id: plan.procedure_id,
    parts: parts.map((p): PartInput => ({
      item_id: p.item_id,
      quantity: p.quantity,
      uom: p.uom,
      notes: p.notes,
      source: 'plan',
    })),
    attributes: {
      pm_plan_id: plan.id,
      pm_plan_number: plan.plan_number,
      pm_schedule_id: s.id,
      sequence_no: sequence,
    },
    source_type: 'preventive',
    pm_occurrence_id: occurrenceId,
    // The active plan is the authorization; generated work starts approved (plan §4.1).
    status: 'approved',
    requested_by: null,
  });
  await env.tx.execute(
    sql`UPDATE maintenance.pm_occurrence SET work_order_id = ${wo.id} WHERE id = ${occurrenceId}`,
  );
  const occ = (await one<OccurrenceRow>(
    env.tx,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${occurrenceId}`,
  ))!;
  env.sink(
    occurrenceRecord(occ, true)
      .event(
        'due',
        env.now,
        occurrenceData(occ, {
          plan_code: plan.code,
          plan_name: plan.name,
          wo_number: wo.wo_number,
        }),
        s.site_id,
      )
      .transition('generate', null, 'open', env.now, reason),
  );
  return { generated: true, overdue: false, occurrence_id: occurrenceId, work_order_id: wo.id };
}

export const GenerateOccurrence = defineCommand({
  type: 'maintenance.GeneratePmOccurrence.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  successStatus: 201,
  async handle({ id }, ctx) {
    const s = await scheduleRow(ctx.tx, id, true);
    authorize(ctx.principal, P.PM_MANAGE, s.site_id);
    await requireMachine(ctx.tx, s.machine_id, s.site_id);
    const result = await evaluateAndGenerate(commandEnv(ctx), s, { manual: true });
    ctx.audit({
      resourceType: 'pm_schedule',
      resourceId: id,
      changes: changed({ generated: result.occurrence_id }),
    });
    return (
      await occurrenceViews(ctx.tx, [
        (await one<OccurrenceRow>(
          ctx.tx,
          sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${result.occurrence_id!}`,
        ))!,
      ])
    )[0]!;
  },
});

/** Skip an open occurrence (with a reason); its work order is cancelled if not started. */
export const SkipOccurrence = defineCommand({
  type: 'maintenance.SkipPmOccurrence.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const o = await one<OccurrenceRow>(
      ctx.tx,
      sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${id} FOR UPDATE`,
    );
    if (!o) throw notFound('OCCURRENCE_NOT_FOUND', 'Occurrence not found');
    authorize(ctx.principal, P.PM_MANAGE, o.site_id);
    const why = reasonRequired(reason);
    if (o.status !== 'open') throw conflict('OCCURRENCE_NOT_OPEN', `The occurrence is ${o.status}`);
    const env = commandEnv(ctx);
    if (o.work_order_id) {
      const wo = await getWorkOrderRow(ctx.tx, o.work_order_id, true);
      if (
        ['in_progress', 'on_hold', 'awaiting_inspection', 'completed', 'closed'].includes(
          wo.status,
        ) ||
        wo.actual_start_at
      ) {
        throw conflict(
          'WORK_STARTED',
          `Work order ${wo.wo_number} has started; complete or cancel it instead`,
        );
      }
      // Mark skipped first so cancelling the work order does not count it as missed.
      await ctx.tx.execute(
        sql`UPDATE maintenance.pm_occurrence SET status = 'skipped', version = version + 1 WHERE id = ${id}`,
      );
      if (wo.status !== 'cancelled') {
        await transitionWorkOrder(env, wo, 'cancel', {
          reason: `Preventive occurrence skipped: ${why}`,
          set: [sql`cancel_reason = ${why}`],
        });
      }
    } else {
      await ctx.tx.execute(
        sql`UPDATE maintenance.pm_occurrence SET status = 'skipped', version = version + 1 WHERE id = ${id}`,
      );
    }
    ctx.track(
      occurrenceRecord(o)
        .event(
          'skipped',
          ctx.now,
          occurrenceData({ ...o, status: 'skipped' }, { reason: why }),
          o.site_id,
        )
        .transition('skip', 'open', 'skipped', ctx.now, why),
    );
    ctx.audit({
      resourceType: 'pm_occurrence',
      resourceId: id,
      changes: changed({ status: 'skipped', reason: why }),
    });
    return (
      await occurrenceViews(ctx.tx, [
        (await one<OccurrenceRow>(
          ctx.tx,
          sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${id}`,
        ))!,
      ])
    )[0]!;
  },
});

export const PREVENTIVE_COMMANDS = [
  CreateProcedure,
  UpdateProcedure,
  SetProcedureSteps,
  ChangeProcedureStatus,
  CreatePlan,
  UpdatePlan,
  SetPlanParts,
  ChangePlanStatus,
  CreateSchedule,
  UpdateSchedule,
  ChangeScheduleStatus,
  GenerateOccurrence,
  SkipOccurrence,
];

// -- scheduler -----------------------------------------------------------------------------------
export interface SchedulerResult {
  tenants: number;
  schedules: number;
  generated: number;
  overdue: number;
  failures: number;
}

/**
 * Evaluate active schedules of every organization (plan §4.2). Each schedule runs in its own
 * transaction, locked with SKIP LOCKED so a concurrent run or a meter reading handling the same
 * schedule is skipped rather than duplicated; one failing schedule does not stop the run.
 */
export async function runPreventiveScheduler(db: Database, now: Date): Promise<SchedulerResult> {
  const result: SchedulerResult = {
    tenants: 0,
    schedules: 0,
    generated: 0,
    overdue: 0,
    failures: 0,
  };
  const schedules = await db.systemTx((tx) =>
    rows<{ tenant_id: string; id: string }>(
      tx,
      sql`SELECT s.tenant_id, s.id FROM maintenance.pm_schedule s
          JOIN maintenance.pm_plan p ON p.id = s.plan_id
          WHERE (s.status = 'active' AND p.status = 'active')
             OR EXISTS (SELECT 1 FROM maintenance.pm_occurrence o WHERE o.schedule_id = s.id AND o.status = 'open' AND NOT o.is_overdue)
          ORDER BY s.tenant_id, s.id`,
    ),
  );
  result.tenants = new Set(schedules.map((s) => s.tenant_id)).size;
  for (const { tenant_id: tenantId, id } of schedules) {
    try {
      await db.tenantTx(tenantId, async (tx) => {
        const s = await one<ScheduleRow>(
          tx,
          sql`SELECT * FROM maintenance.pm_schedule WHERE id = ${id} FOR UPDATE SKIP LOCKED`,
        );
        if (!s) return;
        result.schedules += 1;
        const outbox = new OutboxSink();
        const r = await evaluateAndGenerate(systemEnv(tx, tenantId, now, outbox.sink), s);
        if (r.generated) result.generated += 1;
        if (r.overdue) result.overdue += 1;
        await outbox.flush(tx, db, { tenantId }, now);
      });
    } catch (error) {
      result.failures += 1;
      console.error(`preventive scheduling failed for schedule ${id}`, error);
    }
  }
  return result;
}

/** After a meter reading: evaluate the machine's meter schedules right away (same transaction). */
export async function evaluateMeterSchedules(env: Env, meterId: string) {
  const list = await rows<ScheduleRow>(
    env.tx,
    sql`SELECT * FROM maintenance.pm_schedule WHERE meter_id = ${meterId} AND status = 'active' AND trigger_type <> 'calendar'
        FOR UPDATE SKIP LOCKED`,
  );
  let generated = 0;
  for (const s of list) {
    if ((await evaluateAndGenerate(env, s)).generated) generated += 1;
  }
  return generated;
}

/** A machine left service: its schedules stop generating (open work orders stay). */
export async function suspendMachineSchedules(env: Env, machineId: string) {
  await env.tx.execute(sql`
    UPDATE maintenance.pm_schedule SET status = 'suspended', version = version + 1, updated_at = ${env.now}
    WHERE machine_id = ${machineId} AND status = 'active'`);
}
