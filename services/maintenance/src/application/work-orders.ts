/**
 * Work orders (plan §4.1): creation, editing, the lifecycle actions with their rules (four-eyes
 * approval and inspection, completion data, open downtime blocks closing, reasons), the list with
 * filters and the detail view with everything recorded on the work order.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateMaintenanceWorkOrderBody,
  MaintenanceWorkOrderAction,
  type MaintenanceWorkOrderListQuery,
  UpdateMaintenanceWorkOrderBody,
  WorkOrderActionBody,
  type MaintenanceWorkOrder,
  type MaintenanceWorkOrderDetail,
} from '@mom/contracts';
import {
  decodeCursor,
  defineCommand,
  encodeCursor,
  type CommandContext,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import {
  ACTION_PERMISSION,
  completionGaps,
  OPEN_STATUSES,
  workOrderActions,
  workOrderTarget,
} from '../domain/rules';
import {
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  codeRefs,
  conflict,
  csv,
  differentPerson,
  employeeRefs,
  inList,
  invalid,
  machineRefs,
  PERMISSIONS as P,
  reasonRequired,
  requireCode,
  requireMachine,
} from './common';
import { requireTeam, requireType } from './catalog';
import { commandEnv } from './events';
import { workOrderAssignments } from './assignments';
import { commentViews, componentViews, findingViews, openMandatoryTasks, taskViews } from './tasks';
import {
  createWorkOrder,
  getWorkOrderRow,
  transitionWorkOrder,
  workOrderData,
  workOrderRecord,
  type WorkOrderRow,
} from './work-order-core';

// -- views ---------------------------------------------------------------------------------------
const isOverdue = (wo: WorkOrderRow, now: Date) =>
  OPEN_STATUSES.includes(wo.status) && wo.planned_end_at != null && toDate(wo.planned_end_at) < now;

export async function workOrderViews(
  db: Queryable,
  list: WorkOrderRow[],
  now: Date,
): Promise<MaintenanceWorkOrder[]> {
  if (list.length === 0) return [];
  const ids = list.map((w) => w.id);
  const machines = await machineRefs(
    db,
    list.map((w) => w.machine_id),
  );
  const types = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.work_order_type
        WHERE id = ANY(${uuidArray([...new Set(list.map((w) => w.work_order_type_id))])})`,
  );
  const teams = await rows<{ id: string; code: string; name: string }>(
    db,
    sql`SELECT id, code, name FROM maintenance.maintenance_team
        WHERE id = ANY(${uuidArray(list.map((w) => w.team_id).filter((x): x is string => Boolean(x)))})`,
  );
  const bds = await rows<{ id: string; breakdown_number: string }>(
    db,
    sql`SELECT id, breakdown_number FROM maintenance.breakdown
        WHERE id = ANY(${uuidArray(list.map((w) => w.breakdown_id).filter((x): x is string => Boolean(x)))})`,
  );
  const defects = await rows<{ id: string; defect_number: string }>(
    db,
    sql`SELECT id, defect_number FROM maintenance.defect
        WHERE id = ANY(${uuidArray(list.map((w) => w.defect_id).filter((x): x is string => Boolean(x)))})`,
  );
  const techs = await rows<{ work_order_id: string; employee_id: string }>(
    db,
    sql`SELECT DISTINCT work_order_id, employee_id FROM maintenance.work_order_assignment
        WHERE work_order_id = ANY(${uuidArray(ids)}) AND status <> 'cancelled'`,
  );
  const emp = await employeeRefs(
    db,
    techs.map((t) => t.employee_id),
  );
  return list.map((w) => {
    const type = types.find((t) => t.id === w.work_order_type_id);
    const team = teams.find((t) => t.id === w.team_id);
    const bd = bds.find((b) => b.id === w.breakdown_id);
    const df = defects.find((d) => d.id === w.defect_id);
    return {
      id: w.id,
      site_id: w.site_id,
      wo_number: w.wo_number,
      title: w.title,
      work_order_type: type ?? { id: w.work_order_type_id, code: '?', name: '?' },
      category: w.category,
      machine: machines(w.machine_id, w.site_id),
      priority: w.priority,
      status: w.status,
      source_type: w.source_type,
      breakdown: bd ? { id: bd.id, breakdown_number: bd.breakdown_number } : null,
      defect: df ? { id: df.id, defect_number: df.defect_number } : null,
      pm_occurrence_id: w.pm_occurrence_id,
      team: team ?? null,
      material_status: w.material_status,
      planned_start_at: isoOrNull(w.planned_start_at),
      planned_end_at: isoOrNull(w.planned_end_at),
      actual_start_at: isoOrNull(w.actual_start_at),
      actual_end_at: isoOrNull(w.actual_end_at),
      estimated_minutes: w.estimated_minutes,
      is_overdue: isOverdue(w, now),
      technicians: techs.filter((t) => t.work_order_id === w.id).map((t) => emp(t.employee_id)),
      requested_at: iso(w.requested_at),
      completed_at: isoOrNull(w.completed_at),
      closed_at: isoOrNull(w.closed_at),
      version: w.version,
      created_at: iso(w.created_at),
      updated_at: iso(w.updated_at),
    };
  });
}

export async function workOrderDetail(
  db: Queryable,
  id: string,
  principal: Principal,
  now: Date,
): Promise<MaintenanceWorkOrderDetail> {
  const w = await getWorkOrderRow(db, id);
  const [base] = await workOrderViews(db, [w], now);
  const codes = await codeRefs(db, [w.problem_code_id, w.cause_code_id, w.remedy_code_id]);
  const openDowntime = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM maintenance.downtime_event
        WHERE status = 'open' AND (work_order_id = ${id} OR (${w.breakdown_id}::uuid IS NOT NULL AND breakdown_id = ${w.breakdown_id}))`,
  );
  return {
    ...base!,
    description: w.description,
    instructions: w.instructions,
    required_skills: w.required_skills ?? [],
    requires_shutdown: w.requires_shutdown,
    status_before_hold: w.status_before_hold,
    requested_by: w.requested_by,
    submitted_by: w.submitted_by,
    submitted_at: isoOrNull(w.submitted_at),
    approved_by: w.approved_by,
    approved_at: isoOrNull(w.approved_at),
    completed_by: w.completed_by,
    completion_notes: w.completion_notes,
    unresolved_issues: w.unresolved_issues,
    problem_code: codes(w.problem_code_id),
    cause_code: codes(w.cause_code_id),
    remedy_code: codes(w.remedy_code_id),
    inspected_by: w.inspected_by,
    inspected_at: isoOrNull(w.inspected_at),
    inspection_notes: w.inspection_notes,
    closed_by: w.closed_by,
    hold_reason: w.hold_reason,
    cancel_reason: w.cancel_reason,
    reopen_count: w.reopen_count,
    requires_approval: w.requires_approval,
    requires_inspection: w.requires_inspection,
    attributes: w.attributes ?? {},
    tasks: await taskViews(db, id),
    findings: await findingViews(db, id),
    comments: await commentViews(db, id),
    components: await componentViews(db, id),
    assignments: await workOrderAssignments(db, id),
    open_downtime: (openDowntime?.n ?? 0) > 0,
    approval_engine: w.approval_engine,
    actions: workOrderActions(w).filter(
      (a) =>
        principal.can(ACTION_PERMISSION[a], w.site_id) &&
        // Decided in Workflow & Approval (J §13.1).
        !(w.approval_engine === 'workflow' && (a === 'approve' || a === 'reject')),
    ),
  };
}

export async function listWorkOrders(
  db: Queryable,
  q: z.output<typeof MaintenanceWorkOrderListQuery>,
  now: Date,
) {
  const after = decodeCursor(q.cursor);
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const list = await rows<WorkOrderRow>(
    db,
    sql`SELECT w.* FROM maintenance.work_order w WHERE ${where([
      q.site_id ? sql`w.site_id = ${q.site_id}` : null,
      statuses.length ? inList(sql`w.status`, statuses) : null,
      q.priority ? sql`w.priority = ${q.priority}` : null,
      q.category ? sql`w.category = ${q.category}` : null,
      q.work_order_type_id ? sql`w.work_order_type_id = ${q.work_order_type_id}` : null,
      q.machine_id ? sql`w.machine_id = ${q.machine_id}` : null,
      q.breakdown_id ? sql`w.breakdown_id = ${q.breakdown_id}` : null,
      q.source_type ? sql`w.source_type = ${q.source_type}` : null,
      q.open ? inList(sql`w.status`, OPEN_STATUSES) : null,
      q.overdue
        ? sql`(${inList(sql`w.status`, OPEN_STATUSES)} AND w.planned_end_at < ${now})`
        : null,
      q.unassigned
        ? sql`(${inList(sql`w.status`, ['approved', 'planned', 'scheduled'])} AND NOT EXISTS (
            SELECT 1 FROM maintenance.work_order_assignment a WHERE a.work_order_id = w.id AND a.status <> 'cancelled'))`
        : null,
      q.assigned_to
        ? sql`EXISTS (SELECT 1 FROM maintenance.work_order_assignment a
                      WHERE a.work_order_id = w.id AND a.employee_id = ${q.assigned_to} AND a.status <> 'cancelled')`
        : null,
      term ? sql`(w.wo_number ILIKE ${term} OR w.title ILIKE ${term})` : null,
      after ? sql`w.id < ${after}` : null,
    ])} ORDER BY w.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await workOrderViews(db, page, now),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

// -- commands ------------------------------------------------------------------------------------
export const CreateWorkOrder = defineCommand({
  type: 'maintenance.CreateWorkOrder.v1',
  permission: P.WO_CREATE,
  schema: CreateMaintenanceWorkOrderBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireMachine(ctx.tx, b.machine_id, b.site_id);
    const type = await requireType(ctx.tx, b.work_order_type_id);
    if (b.team_id) await requireTeam(ctx.tx, b.team_id, b.site_id);
    const env = commandEnv(ctx);
    let wo = await createWorkOrder(env, {
      site_id: b.site_id,
      machine_id: b.machine_id,
      type,
      title: b.title,
      description: b.description,
      instructions: b.instructions,
      priority: b.priority,
      planned_start_at: b.planned_start_at ? new Date(b.planned_start_at) : null,
      planned_end_at: b.planned_end_at ? new Date(b.planned_end_at) : null,
      estimated_minutes: b.estimated_minutes,
      required_skills: b.required_skills,
      requires_shutdown: b.requires_shutdown,
      team_id: b.team_id,
      procedure_id: b.procedure_id,
      tasks: b.tasks,
      parts: b.spare_parts.map((p) => ({ ...p, source: 'manual' as const })),
      attributes: b.attributes,
      source_type: 'manual',
      status: 'draft',
      requested_by: ctx.principal.id,
    });
    if (b.submit) wo = await submit(ctx, wo);
    ctx.audit({ resourceType: 'work_order', resourceId: wo.id });
    return workOrderDetail(ctx.tx, wo.id, ctx.principal, ctx.now);
  },
});

async function submit(ctx: CommandContext, wo: WorkOrderRow) {
  return transitionWorkOrder(commandEnv(ctx), wo, 'submit', {
    set: [
      sql`submitted_by = ${ctx.principal.id}`,
      sql`submitted_at = ${ctx.now}`,
      ...(wo.requires_approval ? [] : [sql`approved_at = ${ctx.now}`]),
    ],
  });
}

const EDITABLE_STATUSES = new Set([
  'draft',
  'submitted',
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
]);

export const UpdateWorkOrder = defineCommand({
  type: 'maintenance.UpdateWorkOrder.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateMaintenanceWorkOrderBody }),
  async handle({ id, changes }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    // The requester may still edit a draft; afterwards editing is planning.
    const ownDraft = wo.status === 'draft' && wo.requested_by === ctx.principal.id;
    authorize(ctx.principal, ownDraft ? P.WO_CREATE : P.WO_PLAN, wo.site_id);
    checkVersion(ctx, wo.version, `Work order ${wo.wo_number}`);
    if (!EDITABLE_STATUSES.has(wo.status)) {
      throw conflict('WORK_ORDER_NOT_EDITABLE', `Work order ${wo.wo_number} is ${wo.status}`);
    }
    const sets: SQL[] = [];
    const simple = [
      'title',
      'description',
      'instructions',
      'priority',
      'estimated_minutes',
      'requires_shutdown',
    ] as const;
    for (const f of simple)
      if (changes[f] !== undefined) sets.push(sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    if (
      changes.work_order_type_id !== undefined &&
      changes.work_order_type_id !== wo.work_order_type_id
    ) {
      if (wo.status !== 'draft' && wo.status !== 'submitted') {
        throw conflict('TYPE_LOCKED', 'The type can only change before approval');
      }
      const type = await requireType(ctx.tx, changes.work_order_type_id);
      sets.push(
        sql`work_order_type_id = ${type.id}`,
        sql`category = ${type.category}`,
        sql`requires_approval = ${type.requires_approval}`,
        sql`requires_inspection = ${type.requires_inspection}`,
      );
    }
    const start =
      changes.planned_start_at !== undefined
        ? changes.planned_start_at
        : isoOrNull(wo.planned_start_at);
    const end =
      changes.planned_end_at !== undefined ? changes.planned_end_at : isoOrNull(wo.planned_end_at);
    if (start && end && new Date(end) < new Date(start)) {
      throw invalid(
        'INVALID_RANGE',
        'The planned end is before the planned start',
        'planned_end_at',
      );
    }
    if (changes.planned_start_at !== undefined)
      sets.push(sql`planned_start_at = ${changes.planned_start_at ?? null}`);
    if (changes.planned_end_at !== undefined)
      sets.push(sql`planned_end_at = ${changes.planned_end_at ?? null}`);
    if (changes.required_skills !== undefined) {
      sets.push(sql`required_skills = ${JSON.stringify(changes.required_skills)}::jsonb`);
    }
    if (changes.attributes !== undefined)
      sets.push(sql`attributes = ${JSON.stringify(changes.attributes)}::jsonb`);
    if (changes.team_id !== undefined) {
      if (changes.team_id) await requireTeam(ctx.tx, changes.team_id, wo.site_id);
      sets.push(sql`team_id = ${changes.team_id ?? null}`);
    }
    if (sets.length === 0) return workOrderDetail(ctx.tx, id, ctx.principal, ctx.now);
    const r = workOrderRecord(wo).event(
      'updated',
      ctx.now,
      workOrderData(wo, `${wo.wo_number} updated`, { changes }),
      wo.site_id,
    );
    sets.push(
      sql`version = ${r.version}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await ctx.tx.execute(
      sql`UPDATE maintenance.work_order SET ${sql.join(sets, sql`, `)} WHERE id = ${id}`,
    );
    ctx.track(r);
    ctx.audit({ resourceType: 'work_order', resourceId: id, changes: changed(changes) });
    return workOrderDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const WorkOrderAction = defineCommand({
  type: 'maintenance.WorkOrderAction.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), action: MaintenanceWorkOrderAction, body: WorkOrderActionBody }),
  async handle({ id, action, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, ACTION_PERMISSION[action], wo.site_id);
    checkVersion(ctx, wo.version, `Work order ${wo.wo_number}`);
    // Refuse an action the current state does not allow before validating its data.
    workOrderTarget(wo, action, { passed: body.passed ?? true });
    const env = commandEnv(ctx);
    const me = ctx.principal.id;
    const at = body.at ? new Date(body.at) : ctx.now;
    if (at > ctx.now) throw invalid('FUTURE_TIME', 'The time cannot be in the future', 'at');
    const set: SQL[] = [];
    let reason = body.reason?.trim() || null;
    let passed: boolean | undefined;

    switch (action) {
      case 'submit':
        set.push(sql`submitted_by = ${me}`, sql`submitted_at = ${ctx.now}`);
        if (!wo.requires_approval) set.push(sql`approved_at = ${ctx.now}`);
        break;
      case 'approve':
        differentPerson(wo.requested_by, me, 'You cannot approve your own work request');
        set.push(sql`approved_by = ${me}`, sql`approved_at = ${ctx.now}`);
        break;
      case 'reject':
        differentPerson(wo.requested_by, me, 'You cannot reject your own work request');
        reason = reasonRequired(reason);
        break;
      case 'plan':
      case 'schedule': {
        const start = body.planned_start_at ?? isoOrNull(wo.planned_start_at);
        const end = body.planned_end_at ?? isoOrNull(wo.planned_end_at);
        if (action === 'schedule' && !start) {
          throw invalid(
            'PLANNED_START_REQUIRED',
            'Scheduling needs a planned start',
            'planned_start_at',
          );
        }
        if (start && end && new Date(end) < new Date(start)) {
          throw invalid(
            'INVALID_RANGE',
            'The planned end is before the planned start',
            'planned_end_at',
          );
        }
        set.push(sql`planned_start_at = ${start}`, sql`planned_end_at = ${end}`);
        if (body.team_id) {
          await requireTeam(ctx.tx, body.team_id, wo.site_id);
          set.push(sql`team_id = ${body.team_id}`);
        }
        break;
      }
      case 'hold':
        reason = reasonRequired(reason);
        set.push(sql`hold_reason = ${reason}`);
        break;
      case 'await_parts':
        set.push(sql`hold_reason = ${reason ?? 'Waiting for spare parts'}`);
        break;
      case 'resume':
        set.push(sql`hold_reason = NULL`);
        break;
      case 'complete': {
        const problem = await requireCode(
          ctx.tx,
          body.problem_code_id ?? wo.problem_code_id,
          'problem',
          'problem_code_id',
        );
        const cause = await requireCode(
          ctx.tx,
          body.cause_code_id ?? wo.cause_code_id,
          'cause',
          'cause_code_id',
        );
        const remedy = await requireCode(
          ctx.tx,
          body.remedy_code_id ?? wo.remedy_code_id,
          'remedy',
          'remedy_code_id',
        );
        const notes = body.completion_notes ?? wo.completion_notes;
        const gaps = completionGaps({
          category: wo.category,
          completion_notes: notes,
          problem_code_id: problem,
          remedy_code_id: remedy,
          open_mandatory_tasks: await openMandatoryTasks(ctx.tx, id),
        });
        if (gaps.length > 0) {
          throw invalid('COMPLETION_INCOMPLETE', gaps.map((g) => g.message).join('; '), undefined, {
            gaps,
          });
        }
        if (wo.actual_start_at && at < toDate(wo.actual_start_at)) {
          throw invalid('INVALID_RANGE', 'Completion cannot be before the work started', 'at');
        }
        set.push(
          sql`completion_notes = ${notes}`,
          sql`unresolved_issues = ${body.unresolved_issues ?? wo.unresolved_issues}`,
          sql`problem_code_id = ${problem}`,
          sql`cause_code_id = ${cause}`,
          sql`remedy_code_id = ${remedy}`,
          sql`completed_by = ${me}`,
          sql`completed_at = ${at}`,
          sql`actual_end_at = ${at}`,
        );
        break;
      }
      case 'inspect':
        differentPerson(wo.completed_by, me, 'You cannot inspect work you completed yourself');
        passed = body.passed ?? true;
        if (!passed) reason = reasonRequired(reason ?? body.inspection_notes);
        set.push(
          sql`inspected_by = ${me}`,
          sql`inspected_at = ${ctx.now}`,
          sql`inspection_notes = ${body.inspection_notes ?? reason}`,
        );
        if (!passed) set.push(sql`completed_at = NULL`, sql`actual_end_at = NULL`);
        break;
      case 'close': {
        const open = await one<{ downtime_number: string }>(
          ctx.tx,
          sql`SELECT downtime_number FROM maintenance.downtime_event
              WHERE status = 'open' AND (work_order_id = ${id}
                OR (${wo.breakdown_id}::uuid IS NOT NULL AND breakdown_id = ${wo.breakdown_id})) LIMIT 1`,
        );
        if (open) {
          throw conflict(
            'DOWNTIME_OPEN',
            `Downtime ${open.downtime_number} is still open; end it (or verify the breakdown) first`,
          );
        }
        set.push(sql`closed_by = ${me}`, sql`closed_at = ${ctx.now}`);
        break;
      }
      case 'reopen':
        reason = reasonRequired(reason);
        set.push(
          sql`reopen_count = reopen_count + 1`,
          sql`closed_by = NULL`,
          sql`closed_at = NULL`,
          sql`completed_at = NULL`,
          sql`actual_end_at = NULL`,
        );
        break;
      case 'cancel':
        reason = reasonRequired(reason);
        set.push(sql`cancel_reason = ${reason}`);
        break;
      case 'start':
        break;
    }
    await transitionWorkOrder(env, wo, action, { reason, at, passed, set });
    ctx.audit({ resourceType: 'work_order', resourceId: id, changes: changed({ action, reason }) });
    return workOrderDetail(ctx.tx, id, ctx.principal, ctx.now);
  },
});

export const WORK_ORDER_COMMANDS = [CreateWorkOrder, UpdateWorkOrder, WorkOrderAction];
