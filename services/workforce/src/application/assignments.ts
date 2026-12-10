/**
 * Workstation and task assignments (plan §3.9, §4.9, §4.10): checks run with the employee row
 * locked; exclusion constraints stop overlaps that slip through concurrency.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  AssignWorkOrderBody,
  CreateTaskAssignmentBody,
  CreateWorkstationAssignmentBody,
  EndAssignmentBody,
  ReassignTaskBody,
  TaskActionBody,
  UpdateTaskAssignmentBody,
  type AssignmentRole,
  type EmployeeWorkstationAssignment,
  type AssignmentQualificationStatus,
  type RequirementTargetType,
  type TaskAssignment,
  type TaskAssignmentStatus,
  type TaskTimeLog,
} from '@mom/contracts';
import {
  Conflict,
  InvalidStateTransition,
  NotFound,
  PermissionDenied,
  uuid7,
  type JsonObject,
} from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { TASK_LIFECYCLE, taskAllowedActions, WorkforceRecord } from '../domain/lifecycle';
import { minutesBetween } from '../domain/time';
import { iso, isoOrNull, one, rows, toDate, toDateOrNull } from '../infrastructure/sql';
import { blockingPeriod } from './availability';
import {
  authorize,
  CONFLICT_CODES,
  employeeSummaries,
  getEmployee,
  getSite,
  hiddenSummary,
  invalid,
  PERMISSIONS as P,
  reasonRequired,
  requireActive,
  requireMembership,
  withConflicts,
  type EmployeeRow,
} from './common';
import { linkedEmployee } from './attendance';
import { qualificationSnapshot, qualify, taskSkillRequirements } from './qualifications';
import type { RequirementFacts } from '../domain/qualification';
import { commandSink, type Sink } from './events';

/** Roles that occupy the person (others — supervision, inspection — may overlap). */
const NON_EXCLUSIVE: AssignmentRole[] = ['supervisor', 'inspector'];
export const OPEN_WORK_ORDER = [
  'pending',
  'ready',
  'in_progress',
  'partially_completed',
  'on_hold',
];
const OPEN_TASK: TaskAssignmentStatus[] = ['planned', 'in_progress', 'paused'];

interface CheckResult {
  status: AssignmentQualificationStatus;
  snapshot: JsonObject | null;
  overrideReason: string | null;
  warnings: string[];
}

/**
 * Shared assignment checks (plan §4.9): active employee in the plant, no approved
 * unavailability, qualification (override with permission + reason), off-shift warning.
 */
async function checkAssignment(
  ctx: CommandContext,
  e: EmployeeRow,
  input: {
    siteId: string;
    target: { type: RequirementTargetType; id: string } | null;
    role: AssignmentRole | null;
    from: Date;
    to: Date | null;
    overrideReason: string | null | undefined;
    enforceQualification: boolean;
    /** Requirements carried by the task itself (maintenance work order skills). */
    extra?: RequirementFacts[];
  },
): Promise<CheckResult> {
  requireActive(e);
  await requireMembership(ctx.tx, e, input.siteId);
  const blocked = await blockingPeriod(ctx.tx, e.id, input.from, input.to);
  if (blocked) {
    throw new Conflict(
      `The employee is unavailable (${blocked.availability_type.replaceAll('_', ' ')})`,
      {
        code: 'EMPLOYEE_UNAVAILABLE',
        details: { period_id: blocked.id, availability_type: blocked.availability_type },
      },
    );
  }
  const warnings: string[] = [];
  const onShift = await one(
    ctx.tx,
    sql`SELECT 1 FROM workforce.roster_entry WHERE employee_id = ${e.id} AND status = 'scheduled'
        AND starts_at <= ${input.from} AND ends_at > ${input.from}`,
  );
  if (!onShift) warnings.push('off_shift');
  if (!input.target && !input.extra?.length)
    return { status: 'not_required', snapshot: null, overrideReason: null, warnings };
  const site = await getSite(ctx.tx, input.siteId);
  const to = input.to ?? input.from;
  const { outcomes } = await qualify(
    ctx.tx,
    [e.id],
    input.target,
    input.role,
    { from: input.from, to },
    site?.time_zone ?? 'UTC',
    input.extra ?? [],
  );
  const outcome = outcomes.get(e.id)!;
  const snapshot = qualificationSnapshot(outcome, ctx.now) as unknown as JsonObject;
  if (outcome.status !== 'not_qualified')
    return {
      status: outcome.status as AssignmentQualificationStatus,
      snapshot,
      overrideReason: null,
      warnings,
    };
  if (!input.enforceQualification)
    return { status: 'not_required', snapshot, overrideReason: null, warnings };
  const reason = input.overrideReason?.trim();
  if (!reason || !ctx.principal.can(P.TASK_OVERRIDE, input.siteId)) {
    throw new Conflict('The employee is not qualified for this assignment', {
      code: 'NOT_QUALIFIED',
      details: { unmet: outcome.unmet, override_requires: P.TASK_OVERRIDE },
    });
  }
  return { status: 'overridden', snapshot, overrideReason: reason, warnings };
}

// -- workstation assignments ---------------------------------------------------------------------
export const WS_SELECT = sql`
  SELECT a.*, w.code AS ws_code, w.name AS ws_name, wc.id AS wc_id, wc.code AS wc_code, wc.name AS wc_name
  FROM workforce.employee_workstation_assignment a
  JOIN workforce.workstation_ref w ON w.id = a.workstation_id
  LEFT JOIN workforce.work_center_ref wc ON wc.id = w.work_center_id`;

export async function workstationAssignmentViews(
  db: Queryable,
  list: Record<string, unknown>[],
  now: Date,
): Promise<EmployeeWorkstationAssignment[]> {
  const people = await employeeSummaries(
    db,
    list.map((a) => a.employee_id as string),
  );
  return list.map((a) => {
    const start = toDate(a.start_at);
    const end = toDateOrNull(a.end_at);
    return {
      id: a.id as string,
      site_id: a.site_id as string,
      employee: people.get(a.employee_id as string) ?? hiddenSummary(a.employee_id as string),
      workstation: {
        id: a.workstation_id as string,
        code: a.ws_code as string,
        name: a.ws_name as string,
      },
      work_center: a.wc_id
        ? { id: a.wc_id as string, code: a.wc_code as string, name: a.wc_name as string }
        : null,
      assignment_type: a.assignment_type as EmployeeWorkstationAssignment['assignment_type'],
      start_at: start.toISOString(),
      end_at: end?.toISOString() ?? null,
      status: a.status as EmployeeWorkstationAssignment['status'],
      qualification_status: a.qualification_status as AssignmentQualificationStatus,
      override_reason: (a.override_reason as string) ?? null,
      reason: (a.reason as string) ?? null,
      is_current: a.status === 'active' && start <= now && (!end || end > now),
      assigned_by: (a.assigned_by as string) ?? null,
      ended_at: isoOrNull(a.ended_at),
      version: a.version as number,
      created_at: iso(a.created_at),
    };
  });
}

const wsView = async (db: Queryable, id: string, now: Date) =>
  (
    await workstationAssignmentViews(db, await rows(db, sql`${WS_SELECT} WHERE a.id = ${id}`), now)
  )[0]!;

export const CreateWorkstationAssignment = defineCommand({
  type: 'workforce.CreateWorkstationAssignment.v1',
  permission: null,
  schema: CreateWorkstationAssignmentBody.extend({ employee_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const ws = await one<{ id: string; site_id: string; work_center_id: string; status: string }>(
      ctx.tx,
      sql`SELECT id, site_id, work_center_id, status FROM workforce.workstation_ref WHERE id = ${body.workstation_id}`,
    );
    if (!ws) throw invalid('WORKSTATION_NOT_FOUND', 'Workstation not found', 'workstation_id');
    authorize(ctx.principal, P.ASSIGNMENT_MANAGE, ws.site_id);
    if (ws.status !== 'active')
      throw invalid('INACTIVE', 'The workstation is not active', 'workstation_id');
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const start = body.start_at ? new Date(body.start_at) : ctx.now;
    const end = body.end_at ? new Date(body.end_at) : null;
    if (end && end <= start)
      throw invalid('INVALID_RANGE', 'The end must be after the start', 'end_at');
    if (body.assignment_type === 'scheduled' && !end)
      throw invalid('END_REQUIRED', 'Scheduled assignments need an end', 'end_at');
    const check = await checkAssignment(ctx, e, {
      siteId: ws.site_id,
      target: { type: 'workstation', id: ws.id },
      role: 'operator',
      from: start,
      to: end,
      overrideReason: body.override_reason,
      enforceQualification: body.assignment_type !== 'training',
    });
    if (body.assignment_type === 'default') {
      // A new default replaces the previous one.
      await ctx.tx.execute(sql`
        UPDATE workforce.employee_workstation_assignment
        SET status = 'ended', end_at = GREATEST(start_at + interval '1 second', ${start}::timestamptz),
            ended_at = ${ctx.now}, ended_by = ${ctx.principal.id}, version = version + 1, updated_at = ${ctx.now}
        WHERE employee_id = ${e.id} AND status = 'active' AND assignment_type = 'default'`);
    }
    const id = uuid7();
    await withConflicts(ctx, CONFLICT_CODES, () =>
      ctx.tx.execute(sql`
        INSERT INTO workforce.employee_workstation_assignment (id, tenant_id, site_id, employee_id, workstation_id, work_center_id,
          assignment_type, start_at, end_at, status, qualification_status, qualification, override_reason, reason, assigned_by,
          version, created_at, updated_at)
        VALUES (${id}, ${ctx.tenantId}, ${ws.site_id}, ${e.id}, ${ws.id}, ${ws.work_center_id}, ${body.assignment_type}, ${start},
          ${end}, 'active', ${check.status}, ${check.snapshot ? JSON.stringify(check.snapshot) : null}::jsonb,
          ${check.overrideReason}, ${body.reason ?? null}, ${ctx.principal.id}, 1, ${ctx.now}, ${ctx.now})`),
    );
    ctx.track(
      WorkforceRecord.created(
        'WorkstationAssignment',
        'workstation_assignment',
        id,
        ctx.tenantId,
      ).event(
        'assigned',
        ctx.now,
        {
          assignment_id: id,
          employee_id: e.id,
          workstation_id: ws.id,
          assignment_type: body.assignment_type,
          start_at: start.toISOString(),
          end_at: end?.toISOString() ?? null,
          qualification_status: check.status,
        },
        ws.site_id,
      ),
    );
    return { ...(await wsView(ctx.tx, id, ctx.now)), warnings: check.warnings };
  },
});

export const EndWorkstationAssignment = defineCommand({
  type: 'workforce.EndWorkstationAssignment.v1',
  permission: null,
  schema: EndAssignmentBody.extend({ id: z.uuid(), action: z.enum(['end', 'cancel']) }),
  async handle({ id, action, end_at, reason }, ctx) {
    const a = await one<
      Record<string, unknown> & { id: string; tenant_id: string; version: number; site_id: string }
    >(
      ctx.tx,
      sql`SELECT * FROM workforce.employee_workstation_assignment WHERE id = ${id} FOR UPDATE`,
    );
    if (!a) throw new NotFound('Workstation assignment not found', { code: 'NOT_FOUND' });
    authorize(ctx.principal, P.ASSIGNMENT_MANAGE, a.site_id);
    const record = WorkforceRecord.existing('WorkstationAssignment', 'workstation_assignment', a);
    ctx.requireVersion(record);
    if (a.status !== 'active')
      throw new InvalidStateTransition(`The assignment is ${String(a.status)}`);
    const start = toDate(a.start_at);
    let sets: SQL;
    if (action === 'cancel') {
      if (start <= ctx.now)
        throw new Conflict('Started assignments are ended, not cancelled', {
          code: 'INVALID_STATE_TRANSITION',
        });
      sets = sql`status = 'cancelled'`;
    } else {
      const end = end_at ? new Date(end_at) : ctx.now;
      if (end <= start) throw invalid('INVALID_RANGE', 'The end must be after the start', 'end_at');
      sets = sql`status = 'ended', end_at = ${end}`;
    }
    record
      .event(
        action === 'cancel' ? 'cancelled' : 'ended',
        ctx.now,
        { assignment_id: id, employee_id: a.employee_id, reason: reason ?? null },
        a.site_id,
      )
      .transition(
        action,
        'active',
        action === 'cancel' ? 'cancelled' : 'ended',
        ctx.now,
        reason ?? null,
      );
    await ctx.tx
      .execute(sql`UPDATE workforce.employee_workstation_assignment SET ${sets}, ended_at = ${ctx.now},
      ended_by = ${ctx.principal.id}, version = ${record.version}, updated_at = ${ctx.now}
      WHERE id = ${id} AND version = ${record.persistedVersion}`);
    ctx.track(record);
    return wsView(ctx.tx, id, ctx.now);
  },
});

// -- task assignments ----------------------------------------------------------------------------
export const TASK_SELECT = sql`
  SELECT t.*, wo.work_order_number, wo.order_id AS wo_order_id, wo.order_number, wo.status AS wo_status,
         ws.code AS ws_code, ws.name AS ws_name
  FROM workforce.employee_task_assignment t
  LEFT JOIN workforce.work_order_ref wo ON wo.id = t.work_order_id
  LEFT JOIN workforce.workstation_ref ws ON ws.id = t.workstation_id`;

export async function taskViews(
  db: Queryable,
  list: Record<string, unknown>[],
): Promise<TaskAssignment[]> {
  const people = await employeeSummaries(
    db,
    list.map((t) => t.employee_id as string),
  );
  return list.map((t) => ({
    id: t.id as string,
    site_id: t.site_id as string,
    employee: people.get(t.employee_id as string) ?? hiddenSummary(t.employee_id as string),
    task_source: t.task_source as TaskAssignment['task_source'],
    work_order: t.work_order_id
      ? {
          id: t.work_order_id as string,
          work_order_number: (t.work_order_number as string) ?? '',
          order_id: t.wo_order_id as string,
          order_number: (t.order_number as string) ?? null,
          status: (t.wo_status as string) ?? 'unknown',
        }
      : null,
    operation_id: (t.operation_id as string) ?? null,
    workstation: t.workstation_id
      ? {
          id: t.workstation_id as string,
          code: (t.ws_code as string) ?? '',
          name: (t.ws_name as string) ?? '',
        }
      : null,
    external_reference: (t.external_reference as string) ?? null,
    assignment_role: t.assignment_role as AssignmentRole,
    responsibility: (t.responsibility as string) ?? null,
    is_exclusive: t.is_exclusive as boolean,
    planned_start_at: iso(t.planned_start_at),
    planned_end_at: iso(t.planned_end_at),
    actual_start_at: isoOrNull(t.actual_start_at),
    actual_end_at: isoOrNull(t.actual_end_at),
    worked_minutes: t.worked_minutes as number,
    status: t.status as TaskAssignmentStatus,
    qualification_status: t.qualification_status as AssignmentQualificationStatus,
    qualification: (t.qualification as TaskAssignment['qualification']) ?? null,
    override_reason: (t.override_reason as string) ?? null,
    replaces_assignment_id: (t.replaces_assignment_id as string) ?? null,
    cancel_reason: (t.cancel_reason as string) ?? null,
    assigned_by: (t.assigned_by as string) ?? null,
    allowed_actions: taskAllowedActions(t.status as TaskAssignmentStatus),
    version: t.version as number,
    created_at: iso(t.created_at),
    updated_at: iso(t.updated_at),
  }));
}

export const taskView = async (db: Queryable, id: string) => {
  const r = await rows(db, sql`${TASK_SELECT} WHERE t.id = ${id}`);
  if (!r[0]) throw new NotFound('Task assignment not found', { code: 'NOT_FOUND' });
  return (await taskViews(db, r))[0]!;
};

interface NewTask {
  siteId: string;
  employee: EmployeeRow;
  taskSource: 'production' | 'maintenance' | 'other';
  workOrder: { id: string; order_id: string; operation_id: string } | null;
  workstationId: string | null;
  /** Maintenance: the machine worked on (qualification target machine → category). */
  machineId?: string | null;
  requiredSkills?: RequirementFacts[];
  externalReference: string | null;
  role: AssignmentRole;
  responsibility: string | null;
  from: Date;
  to: Date;
  overrideReason: string | null | undefined;
  replaces: string | null;
}

async function insertTask(
  ctx: CommandContext,
  t: NewTask,
): Promise<{ id: string; warnings: string[] }> {
  if (t.to <= t.from)
    throw invalid('INVALID_RANGE', 'The planned end must be after the start', 'planned_end_at');
  const target = t.workOrder
    ? { type: 'work_order' as const, id: t.workOrder.id }
    : t.workstationId
      ? { type: 'workstation' as const, id: t.workstationId }
      : t.machineId
        ? { type: 'machine' as const, id: t.machineId }
        : null;
  const check = await checkAssignment(ctx, t.employee, {
    extra: t.requiredSkills ?? [],
    siteId: t.siteId,
    target,
    role: t.role,
    from: t.from,
    to: t.to,
    overrideReason: t.overrideReason,
    enforceQualification: true,
  });
  const exclusive = !NON_EXCLUSIVE.includes(t.role);
  if (exclusive) {
    const overlap = await one<{ id: string }>(
      ctx.tx,
      sql`SELECT id FROM workforce.employee_task_assignment WHERE employee_id = ${t.employee.id} AND is_exclusive
          AND status IN ('planned', 'in_progress', 'paused') AND planned_start_at < ${t.to} AND planned_end_at > ${t.from}
          ${t.replaces ? sql`AND id <> ${t.replaces}` : sql``} LIMIT 1`,
    );
    if (overlap) {
      throw new Conflict('The employee already has an overlapping assignment', {
        code: 'ASSIGNMENT_CONFLICT',
        details: { assignment_id: overlap.id },
      });
    }
  }
  // Planning booked the employee for another order at that time (I §12.2): an exclusive task
  // takes them away from it, so it needs a reason (and the override permission).
  let planningOverride: string | null = null;
  if (exclusive) {
    const booked = await one<{
      schedule_number: string;
      order_number: string;
      operation_code: string | null;
    }>(
      ctx.tx,
      sql`SELECT schedule_number, order_number, operation_code FROM workforce.planning_employee_reservation
          WHERE employee_id = ${t.employee.id} AND start_at < ${t.to} AND end_at > ${t.from}
            ${t.workOrder ? sql`AND production_order_id <> ${t.workOrder.order_id}` : sql``}
          ORDER BY start_at LIMIT 1`,
    );
    if (booked) {
      const reason = t.overrideReason?.trim();
      if (!reason || !ctx.principal.can(P.TASK_OVERRIDE, t.siteId)) {
        throw new Conflict(
          `Planning booked the employee for ${booked.order_number}${booked.operation_code ? ` · ${booked.operation_code}` : ''} (${booked.schedule_number}) at that time`,
          {
            code: 'PLANNING_BOOKING_CONFLICT',
            details: { ...booked, override_requires: P.TASK_OVERRIDE },
          },
        );
      }
      planningOverride = reason;
      check.warnings.push('planning_booking');
    }
  }
  const overrideReason = check.overrideReason ?? planningOverride;
  const id = uuid7();
  await withConflicts(ctx, CONFLICT_CODES, () =>
    ctx.tx.execute(sql`
      INSERT INTO workforce.employee_task_assignment (id, tenant_id, site_id, employee_id, task_source, work_order_id,
        production_order_id, operation_id, workstation_id, external_reference, assignment_role, responsibility, is_exclusive,
        planned_start_at, planned_end_at, worked_minutes, status, qualification_status, qualification, override_reason,
        replaces_assignment_id, assigned_by, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${t.siteId}, ${t.employee.id}, ${t.taskSource}, ${t.workOrder?.id ?? null},
        ${t.workOrder?.order_id ?? null}, ${t.workOrder?.operation_id ?? null}, ${t.workstationId}, ${t.externalReference},
        ${t.role}, ${t.responsibility}, ${exclusive}, ${t.from}, ${t.to}, 0, 'planned', ${check.status},
        ${check.snapshot ? JSON.stringify(check.snapshot) : null}::jsonb, ${overrideReason}, ${t.replaces},
        ${ctx.principal.id}, 1, ${ctx.now}, ${ctx.now}, ${ctx.principal.id}, ${ctx.principal.id})`),
  );
  ctx.track(
    WorkforceRecord.created('TaskAssignment', 'task_assignment', id, ctx.tenantId).event(
      'assigned',
      ctx.now,
      {
        assignment_id: id,
        employee_id: t.employee.id,
        task_source: t.taskSource,
        work_order_id: t.workOrder?.id ?? null,
        external_reference: t.externalReference,
        machine_id: t.machineId ?? null,
        assignment_role: t.role,
        planned_start_at: t.from.toISOString(),
        planned_end_at: t.to.toISOString(),
        qualification_status: check.status,
        replaces_assignment_id: t.replaces,
      },
      t.siteId,
    ),
  );
  return { id, warnings: check.warnings };
}

async function openWorkOrder(db: Queryable, id: string) {
  const wo = await one<{
    id: string;
    site_id: string;
    order_id: string;
    operation_id: string;
    workstation_id: string | null;
    status: string;
    planned_start_at: unknown;
    planned_end_at: unknown;
  }>(
    db,
    sql`SELECT id, site_id, order_id, operation_id, workstation_id, status, planned_start_at, planned_end_at
        FROM workforce.work_order_ref WHERE id = ${id}`,
  );
  if (!wo) throw new NotFound('Work order not found', { code: 'WORK_ORDER_NOT_FOUND' });
  if (!OPEN_WORK_ORDER.includes(wo.status)) {
    throw new Conflict(`The work order is ${wo.status}`, {
      code: 'WORK_ORDER_NOT_OPEN',
      details: { status: wo.status },
    });
  }
  return wo;
}

export const AssignWorkOrder = defineCommand({
  type: 'workforce.AssignWorkOrder.v1',
  permission: null,
  schema: AssignWorkOrderBody.extend({ work_order_id: z.uuid() }),
  successStatus: 201,
  async handle(body, ctx) {
    const wo = await openWorkOrder(ctx.tx, body.work_order_id);
    authorize(ctx.principal, P.TASK_CREATE, wo.site_id);
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    const from = body.planned_start_at
      ? new Date(body.planned_start_at)
      : toDateOrNull(wo.planned_start_at);
    const to = body.planned_end_at
      ? new Date(body.planned_end_at)
      : toDateOrNull(wo.planned_end_at);
    if (!from || !to)
      throw invalid(
        'WINDOW_REQUIRED',
        'The work order has no planned window; give one',
        'planned_start_at',
      );
    const { id, warnings } = await insertTask(ctx, {
      siteId: wo.site_id,
      employee: e,
      taskSource: 'production',
      workOrder: wo,
      workstationId: wo.workstation_id,
      externalReference: null,
      role: body.assignment_role,
      responsibility: body.responsibility ?? null,
      from,
      to,
      overrideReason: body.override_reason,
      replaces: null,
    });
    return { ...(await taskView(ctx.tx, id)), warnings };
  },
});

export const CreateTaskAssignment = defineCommand({
  type: 'workforce.CreateTaskAssignment.v1',
  permission: P.TASK_CREATE,
  schema: CreateTaskAssignmentBody,
  successStatus: 201,
  async handle(body, ctx) {
    const e = await getEmployee(ctx.tx, body.employee_id, { forUpdate: true });
    if (body.workstation_id) {
      const ws = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM workforce.workstation_ref WHERE id = ${body.workstation_id}`,
      );
      if (!ws) throw invalid('WORKSTATION_NOT_FOUND', 'Workstation not found', 'workstation_id');
      if (ws.site_id !== body.site_id)
        throw invalid('WRONG_PLANT', 'The workstation belongs to another plant', 'workstation_id');
    }
    if (body.machine_id) {
      const m = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM workforce.machine_ref WHERE id = ${body.machine_id}`,
      );
      if (m && m.site_id !== body.site_id)
        throw invalid('WRONG_PLANT', 'The machine belongs to another plant', 'machine_id');
    }
    const requiredSkills = await taskSkillRequirements(ctx.tx, body.required_skills ?? []);
    const { id, warnings } = await insertTask(ctx, {
      machineId: body.machine_id ?? null,
      requiredSkills,
      siteId: body.site_id,
      employee: e,
      taskSource: body.task_source,
      workOrder: null,
      workstationId: body.workstation_id ?? null,
      externalReference: body.external_reference,
      role: body.assignment_role,
      responsibility: body.responsibility ?? null,
      from: new Date(body.planned_start_at),
      to: new Date(body.planned_end_at),
      overrideReason: body.override_reason,
      replaces: null,
    });
    return { ...(await taskView(ctx.tx, id)), warnings };
  },
});

async function lockTask(db: Queryable, id: string) {
  const t = await one<
    Record<string, unknown> & {
      id: string;
      tenant_id: string;
      version: number;
      site_id: string;
      employee_id: string;
      status: TaskAssignmentStatus;
    }
  >(db, sql`SELECT * FROM workforce.employee_task_assignment WHERE id = ${id} FOR UPDATE`);
  if (!t) throw new NotFound('Task assignment not found', { code: 'NOT_FOUND' });
  return t;
}

export const UpdateTaskAssignment = defineCommand({
  type: 'workforce.UpdateTaskAssignment.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateTaskAssignmentBody }),
  async handle({ id, changes }, ctx) {
    const t = await lockTask(ctx.tx, id);
    authorize(ctx.principal, P.TASK_UPDATE, t.site_id);
    const record = WorkforceRecord.existing('TaskAssignment', 'task_assignment', t);
    ctx.requireVersion(record);
    if (!['planned', 'paused'].includes(t.status)) {
      throw new InvalidStateTransition(`Cannot change a ${t.status} assignment`);
    }
    const from = changes.planned_start_at
      ? new Date(changes.planned_start_at)
      : toDate(t.planned_start_at);
    const to = changes.planned_end_at ? new Date(changes.planned_end_at) : toDate(t.planned_end_at);
    if (to <= from)
      throw invalid('INVALID_RANGE', 'The planned end must be after the start', 'planned_end_at');
    const e = await getEmployee(ctx.tx, t.employee_id, { forUpdate: true });
    const role = changes.assignment_role ?? (t.assignment_role as AssignmentRole);
    const blocked = await blockingPeriod(ctx.tx, e.id, from, to);
    if (blocked)
      throw new Conflict('The employee is unavailable', {
        code: 'EMPLOYEE_UNAVAILABLE',
        details: { period_id: blocked.id },
      });
    const exclusive = !NON_EXCLUSIVE.includes(role);
    const sets: SQL[] = [
      sql`planned_start_at = ${from}`,
      sql`planned_end_at = ${to}`,
      sql`assignment_role = ${role}`,
      sql`is_exclusive = ${exclusive}`,
    ];
    if (changes.responsibility !== undefined)
      sets.push(sql`responsibility = ${changes.responsibility}`);
    record.event(
      'changed',
      ctx.now,
      {
        assignment_id: id,
        employee_id: t.employee_id,
        planned_start_at: from.toISOString(),
        planned_end_at: to.toISOString(),
        assignment_role: role,
      },
      t.site_id,
    );
    sets.push(
      sql`version = ${record.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await withConflicts(ctx, CONFLICT_CODES, async () => {
      const r = await ctx.tx
        .execute(sql`UPDATE workforce.employee_task_assignment SET ${sql.join(sets, sql`, `)}
        WHERE id = ${id} AND version = ${record.persistedVersion}`);
      if ((r.rowCount ?? 0) !== 1)
        throw new Conflict('Modified concurrently', { code: 'VERSION_CONFLICT' });
    });
    ctx.track(record);
    return taskView(ctx.tx, id);
  },
});

/** Close the running labour log of an employee (if any) at `at`. */
export async function closeRunningLog(
  db: Queryable,
  employeeId: string,
  at: Date,
  by: string | null,
) {
  const log = await one<{ id: string; task_assignment_id: string; started_at: unknown }>(
    db,
    sql`SELECT id, task_assignment_id, started_at FROM workforce.task_time_log WHERE employee_id = ${employeeId} AND ended_at IS NULL FOR UPDATE`,
  );
  if (!log) return null;
  const started = toDate(log.started_at);
  const end = at < started ? started : at;
  await db.execute(sql`UPDATE workforce.task_time_log SET ended_at = ${end}, minutes = ${Math.max(0, minutesBetween(started, end))},
                       ended_by = ${by} WHERE id = ${log.id}`);
  await db.execute(sql`UPDATE workforce.employee_task_assignment SET worked_minutes =
                       (SELECT COALESCE(sum(minutes), 0) FROM workforce.task_time_log WHERE task_assignment_id = ${log.task_assignment_id})
                       WHERE id = ${log.task_assignment_id}`);
  return log.task_assignment_id;
}

const actionAt = (at: string | null | undefined, now: Date) => {
  if (!at) return now;
  const d = new Date(at);
  if (d.getTime() > now.getTime() + 5 * 60_000)
    throw invalid('INVALID_TIME', 'The time is in the future', 'at');
  if (d.getTime() < now.getTime() - 24 * 3_600_000)
    throw invalid('INVALID_TIME', 'At most 24 hours back', 'at');
  return d;
};

/**
 * Apply a lifecycle action to an assignment (plan §4.10). Shared by commands and the
 * work-order consumer; `source` identifies who closed the labour log.
 */
export async function applyTaskAction(
  env: { tx: Queryable; tenantId: string; now: Date; sink: Sink; actorId: string | null },
  t: Awaited<ReturnType<typeof lockTask>>,
  action: 'start' | 'pause' | 'complete' | 'cancel',
  at: Date,
  reason: string | null,
  source: 'user' | 'supervisor' | 'production_event' | 'system',
) {
  const to = TASK_LIFECYCLE.target(t.status, action);
  const { tx } = env;
  const record = WorkforceRecord.existing('TaskAssignment', 'task_assignment', t);
  if (action === 'start') {
    if (t.work_order_id) {
      const wo = await one<{ status: string }>(
        tx,
        sql`SELECT status FROM workforce.work_order_ref WHERE id = ${t.work_order_id as string}`,
      );
      if (!wo || !OPEN_WORK_ORDER.includes(wo.status)) {
        throw new Conflict('The work order is not open', {
          code: 'TASK_NOT_STARTABLE',
          details: { status: wo?.status ?? null },
        });
      }
    }
    const paused = await closeRunningLog(tx, t.employee_id, at, env.actorId);
    if (paused && paused !== t.id) {
      const other = await lockTask(tx, paused);
      if (other.status === 'in_progress') {
        const o = WorkforceRecord.existing('TaskAssignment', 'task_assignment', other);
        o.event(
          'paused',
          env.now,
          {
            assignment_id: other.id,
            employee_id: other.employee_id,
            task_source: other.task_source ?? null,
            work_order_id: other.work_order_id ?? null,
            external_reference: other.external_reference ?? null,
            at: at.toISOString(),
            reason: 'Started another task',
          },
          other.site_id,
        ).transition('pause', 'in_progress', 'paused', env.now, 'Started another task');
        await tx.execute(sql`UPDATE workforce.employee_task_assignment SET status = 'paused', version = ${o.version}, updated_at = ${env.now}
                             WHERE id = ${other.id}`);
        env.sink(o);
      }
    }
    await withConflicts({ tx }, CONFLICT_CODES, () =>
      tx.execute(sql`INSERT INTO workforce.task_time_log (id, tenant_id, site_id, employee_id, task_assignment_id, started_at,
        minutes, source, created_at) VALUES (${uuid7()}, ${env.tenantId}, ${t.site_id}, ${t.employee_id}, ${t.id}, ${at}, 0, ${source}, ${env.now})`),
    );
  } else {
    const running = await one<{ id: string }>(
      tx,
      sql`SELECT id FROM workforce.task_time_log WHERE task_assignment_id = ${t.id} AND ended_at IS NULL`,
    );
    if (running) await closeRunningLog(tx, t.employee_id, at, env.actorId);
  }
  const workedMinutes =
    action === 'complete'
      ? ((
          await one<{ m: number }>(
            tx,
            sql`SELECT COALESCE(sum(minutes), 0)::int AS m FROM workforce.task_time_log WHERE task_assignment_id = ${t.id}`,
          )
        )?.m ?? 0)
      : null;
  const sets: SQL[] = [sql`status = ${to}`];
  if (action === 'start') sets.push(sql`actual_start_at = COALESCE(actual_start_at, ${at})`);
  if (action === 'complete') sets.push(sql`actual_end_at = ${at}`);
  if (action === 'cancel') sets.push(sql`cancel_reason = ${reason}`);
  const eventName = {
    start: 'started',
    pause: 'paused',
    complete: 'completed',
    cancel: 'cancelled',
  }[action];
  record
    .event(
      eventName,
      env.now,
      {
        assignment_id: t.id,
        employee_id: t.employee_id,
        task_source: t.task_source ?? null,
        work_order_id: t.work_order_id ?? null,
        external_reference: t.external_reference ?? null,
        at: at.toISOString(),
        reason,
        source,
        ...(action === 'complete' ? { worked_minutes: workedMinutes } : {}),
      },
      t.site_id,
    )
    .transition(action, t.status, to, env.now, reason);
  sets.push(sql`version = ${record.version}`, sql`updated_at = ${env.now}`);
  const r =
    await tx.execute(sql`UPDATE workforce.employee_task_assignment SET ${sql.join(sets, sql`, `)}
    WHERE id = ${t.id} AND version = ${record.persistedVersion}`);
  if ((r.rowCount ?? 0) !== 1)
    throw new Conflict('Modified concurrently', { code: 'VERSION_CONFLICT' });
  env.sink(record);
  return record;
}

export const TaskAction = defineCommand({
  type: 'workforce.TaskAssignmentAction.v1',
  permission: null,
  schema: TaskActionBody.extend({
    id: z.uuid(),
    action: z.enum(['start', 'pause', 'complete', 'cancel']),
  }),
  async handle({ id, action, reason, at }, ctx) {
    // Self-service first: an employee may start/pause/complete their own work.
    let self = false;
    const peek = await one<{ site_id: string; employee_id: string }>(
      ctx.tx,
      sql`SELECT site_id, employee_id FROM workforce.employee_task_assignment WHERE id = ${id}`,
    );
    if (
      !peek ||
      !ctx.principal.can(action === 'cancel' ? P.TASK_CANCEL : P.TASK_UPDATE, peek.site_id)
    ) {
      if (action === 'cancel') {
        if (peek) authorize(ctx.principal, P.TASK_CANCEL, peek.site_id);
        throw new NotFound('Task assignment not found', { code: 'NOT_FOUND' });
      }
      const me = await linkedEmployee(ctx.tx, ctx.principal.id);
      const mine = me
        ? await one<{ employee_id: string }>(
            ctx.tx,
            sql`SELECT employee_id FROM workforce.employee_task_assignment WHERE id = ${id}`,
          )
        : null;
      if (!me || !mine || mine.employee_id !== me.id) {
        if (peek)
          throw new PermissionDenied(`Missing permission ${P.TASK_UPDATE}`, {
            details: { permission: P.TASK_UPDATE },
          });
        throw new NotFound('Task assignment not found', { code: 'NOT_FOUND' });
      }
      self = true;
    }
    const t = await lockTask(ctx.tx, id);
    await ctx.tx.execute(
      sql`SELECT 1 FROM workforce.employee WHERE id = ${t.employee_id} FOR UPDATE`,
    );
    const record = WorkforceRecord.existing('TaskAssignment', 'task_assignment', t);
    ctx.requireVersion(record);
    const why = action === 'cancel' ? reasonRequired(reason) : (reason ?? null);
    await applyTaskAction(
      {
        tx: ctx.tx,
        tenantId: ctx.tenantId,
        now: ctx.now,
        sink: commandSink(ctx),
        actorId: ctx.principal.id,
      },
      t,
      action,
      actionAt(at, ctx.now),
      why,
      self ? 'user' : 'supervisor',
    );
    return taskView(ctx.tx, id);
  },
});

export const ReassignTask = defineCommand({
  type: 'workforce.ReassignTask.v1',
  permission: null,
  schema: ReassignTaskBody.extend({ id: z.uuid() }),
  async handle({ id, employee_id, reason, override_reason }, ctx) {
    const t = await lockTask(ctx.tx, id);
    authorize(ctx.principal, P.TASK_UPDATE, t.site_id);
    authorize(ctx.principal, P.TASK_CANCEL, t.site_id);
    const record = WorkforceRecord.existing('TaskAssignment', 'task_assignment', t);
    ctx.requireVersion(record);
    if (employee_id === t.employee_id)
      throw invalid('SAME_EMPLOYEE', 'Choose another employee', 'employee_id');
    if (!['planned', 'paused'].includes(t.status))
      throw new InvalidStateTransition(`Cannot reassign a ${t.status} assignment`);
    const why = reasonRequired(reason);
    await applyTaskAction(
      {
        tx: ctx.tx,
        tenantId: ctx.tenantId,
        now: ctx.now,
        sink: commandSink(ctx),
        actorId: ctx.principal.id,
      },
      t,
      'cancel',
      ctx.now,
      `Reassigned: ${why}`,
      'supervisor',
    );
    const e = await getEmployee(ctx.tx, employee_id, { forUpdate: true });
    const wo = t.work_order_id ? await openWorkOrder(ctx.tx, t.work_order_id as string) : null;
    const from = toDate(t.planned_start_at);
    const start = from < ctx.now && t.status === 'paused' ? ctx.now : from;
    const end = toDate(t.planned_end_at);
    const { id: newId, warnings } = await insertTask(ctx, {
      siteId: t.site_id,
      employee: e,
      taskSource: t.task_source as NewTask['taskSource'],
      workOrder: wo,
      workstationId: (t.workstation_id as string) ?? null,
      externalReference: (t.external_reference as string) ?? null,
      role: t.assignment_role as AssignmentRole,
      responsibility: (t.responsibility as string) ?? null,
      from: start < end ? start : from,
      to: end,
      overrideReason: override_reason,
      replaces: id,
    });
    return { ...(await taskView(ctx.tx, newId)), warnings };
  },
});

export function timeLogView(l: Record<string, unknown>): TaskTimeLog {
  return {
    id: l.id as string,
    task_assignment_id: l.task_assignment_id as string,
    employee_id: l.employee_id as string,
    started_at: iso(l.started_at),
    ended_at: isoOrNull(l.ended_at),
    minutes: l.minutes as number,
    source: l.source as TaskTimeLog['source'],
  };
}

/**
 * Work-order lifecycle from production (plan §4.10): completed / cancelled / rejected close
 * running logs at the event time; started assignments complete, never-started ones cancel.
 */
export async function closeWorkOrderAssignments(
  env: { tx: Queryable; tenantId: string; now: Date; sink: Sink },
  workOrderId: string,
  outcome: 'completed' | 'cancelled' | 'rejected',
  at: Date,
): Promise<number> {
  const open = await rows<{ id: string; employee_id: string }>(
    env.tx,
    sql`SELECT id, employee_id FROM workforce.employee_task_assignment
        WHERE work_order_id = ${workOrderId} AND status IN ('planned', 'in_progress', 'paused') ORDER BY employee_id, id`,
  );
  for (const o of open) {
    await env.tx.execute(
      sql`SELECT 1 FROM workforce.employee WHERE id = ${o.employee_id} FOR UPDATE`,
    );
    const t = await lockTask(env.tx, o.id);
    const actionEnv = { ...env, actorId: null };
    if (t.status === 'planned') {
      await applyTaskAction(
        actionEnv,
        t,
        'cancel',
        at,
        `Work order ${outcome}`,
        'production_event',
      );
    } else {
      await applyTaskAction(
        actionEnv,
        t,
        'complete',
        at,
        `Work order ${outcome}`,
        'production_event',
      );
    }
  }
  return open.length;
}

export const ASSIGNMENT_COMMANDS = [
  CreateWorkstationAssignment,
  EndWorkstationAssignment,
  AssignWorkOrder,
  CreateTaskAssignment,
  UpdateTaskAssignment,
  TaskAction,
  ReassignTask,
];

export { OPEN_TASK };
