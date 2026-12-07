/**
 * Work order execution details (plan §5.6): tasks and checklists (from procedures or ad hoc),
 * findings, comments and replaced components. Findings, comments and components are append-only
 * history; tasks are recorded once done and can be re-recorded until the work order completes.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddCommentBody,
  AddComponentReplacementBody,
  AddFindingBody,
  AddTasksBody,
  RecordTaskBody,
  UpdateTaskBody,
  type ComponentReplacement,
  type WorkOrderComment,
  type WorkOrderFinding,
  type WorkOrderTask,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { fmt, fmtOrNull } from '../domain/reliability';
import { measurementResult } from '../domain/rules';
import { iso, isoOrNull, one, rows } from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  codeRefs,
  conflict,
  guardedUpdate,
  invalid,
  itemRefs,
  notFound,
  PERMISSIONS as P,
  requireItem,
} from './common';
import { commandEnv } from './events';
import {
  getWorkOrderRow,
  insertTasks,
  workOrderData,
  workOrderRecord,
  type WorkOrderRow,
} from './work-order-core';

/** Statuses in which execution details may still be recorded. */
const RECORDABLE = new Set([
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
  'awaiting_inspection',
]);
const EDITABLE = new Set(['draft', 'submitted', ...RECORDABLE]);

function requireRecordable(wo: WorkOrderRow) {
  if (!RECORDABLE.has(wo.status)) {
    throw conflict('WORK_ORDER_NOT_ACTIVE', `Work order ${wo.wo_number} is ${wo.status}`);
  }
}

// -- tasks ---------------------------------------------------------------------------------------
interface TaskRow {
  id: string;
  work_order_id: string;
  site_id: string;
  seq: number;
  description: string;
  task_type: WorkOrderTask['task_type'];
  expected_value: string | null;
  unit: string | null;
  min_value: string | null;
  max_value: string | null;
  is_mandatory: boolean;
  estimated_minutes: number | null;
  procedure_step_id: string | null;
  status: WorkOrderTask['status'];
  result: WorkOrderTask['result'];
  measured_value: string | null;
  result_notes: string | null;
  completed_by: string | null;
  completed_at: unknown;
  version: number;
}

const taskView = (t: TaskRow): WorkOrderTask => ({
  id: t.id,
  seq: t.seq,
  description: t.description,
  task_type: t.task_type,
  expected_value: t.expected_value,
  unit: t.unit,
  min_value: fmtOrNull(t.min_value),
  max_value: fmtOrNull(t.max_value),
  is_mandatory: t.is_mandatory,
  estimated_minutes: t.estimated_minutes,
  from_procedure: t.procedure_step_id !== null,
  status: t.status,
  result: t.result,
  measured_value: fmtOrNull(t.measured_value),
  result_notes: t.result_notes,
  completed_by: t.completed_by,
  completed_at: isoOrNull(t.completed_at),
  version: t.version,
});

export async function taskViews(db: Queryable, workOrderId: string) {
  const r = await rows<TaskRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_task WHERE work_order_id = ${workOrderId} ORDER BY seq`,
  );
  return r.map(taskView);
}

async function taskRow(db: Queryable, id: string) {
  const t = await one<TaskRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_task WHERE id = ${id} FOR UPDATE`,
  );
  if (!t) throw notFound('TASK_NOT_FOUND', 'Task not found');
  return t;
}

export const AddTasks = defineCommand({
  type: 'maintenance.AddWorkOrderTasks.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddTasksBody }),
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WO_PLAN, wo.site_id);
    if (!EDITABLE.has(wo.status))
      throw conflict('WORK_ORDER_NOT_ACTIVE', `Work order ${wo.wo_number} is ${wo.status}`);
    await insertTasks(commandEnv(ctx), wo, body.tasks);
    ctx.audit({
      resourceType: 'work_order',
      resourceId: id,
      changes: changed({ tasks_added: body.tasks.length }),
    });
    return { items: await taskViews(ctx.tx, id) };
  },
});

export const UpdateTask = defineCommand({
  type: 'maintenance.UpdateWorkOrderTask.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateTaskBody }),
  async handle({ id, changes }, ctx) {
    const t = await taskRow(ctx.tx, id);
    const wo = await getWorkOrderRow(ctx.tx, t.work_order_id, true);
    authorize(ctx.principal, P.WO_PLAN, wo.site_id);
    checkVersion(ctx, t.version, `Task ${t.seq}`);
    if (!EDITABLE.has(wo.status))
      throw conflict('WORK_ORDER_NOT_ACTIVE', `Work order ${wo.wo_number} is ${wo.status}`);
    if (t.procedure_step_id && changes.description !== undefined) {
      throw conflict('TASK_FROM_PROCEDURE', 'Tasks copied from a procedure keep their instruction');
    }
    const sets = (['description', 'is_mandatory', 'estimated_minutes'] as const)
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(sql`version = ${t.version + 1}`);
    await guardedUpdate(ctx.tx, 'work_order_task', id, t.version, sql.join(sets, sql`, `));
    ctx.audit({ resourceType: 'work_order_task', resourceId: id, changes: changed(changes) });
    return taskView(await taskRow(ctx.tx, id));
  },
});

export const RecordTask = defineCommand({
  type: 'maintenance.RecordWorkOrderTask.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: RecordTaskBody }),
  async handle({ id, body }, ctx) {
    const t = await taskRow(ctx.tx, id);
    const wo = await getWorkOrderRow(ctx.tx, t.work_order_id, true);
    authorize(ctx.principal, P.WO_EXECUTE, wo.site_id);
    checkVersion(ctx, t.version, `Task ${t.seq}`);
    if (wo.status !== 'in_progress' && wo.status !== 'awaiting_inspection') {
      throw conflict(
        'WORK_ORDER_NOT_STARTED',
        `Start work order ${wo.wo_number} before recording tasks`,
      );
    }
    if (
      (body.status === 'not_applicable' || body.status === 'skipped') &&
      t.is_mandatory &&
      !body.result_notes
    ) {
      throw invalid(
        'REASON_REQUIRED',
        'A mandatory task that is not done needs a note',
        'result_notes',
      );
    }
    let result = body.result ?? null;
    if (t.task_type === 'measurement' && body.status === 'done') {
      if (body.measured_value === null || body.measured_value === undefined) {
        throw invalid(
          'VALUE_REQUIRED',
          'A measurement task needs the measured value',
          'measured_value',
        );
      }
      // The limits decide unless the technician recorded a result explicitly.
      result = result ?? measurementResult(body.measured_value, t.min_value, t.max_value);
    }
    if (t.task_type === 'check' && body.status === 'done' && !result) {
      throw invalid('RESULT_REQUIRED', 'A check needs a pass or fail result', 'result');
    }
    await guardedUpdate(
      ctx.tx,
      'work_order_task',
      id,
      t.version,
      sql`status = ${body.status}, result = ${result}, measured_value = ${body.measured_value ?? null},
          result_notes = ${body.result_notes ?? null}, completed_by = ${ctx.principal.id}, completed_at = ${ctx.now},
          version = ${t.version + 1}`,
    );
    if (result === 'fail') {
      // A failed check is a finding, so it shows up in the equipment history.
      await ctx.tx.execute(sql`
        INSERT INTO maintenance.work_order_finding (id, tenant_id, site_id, work_order_id, finding_type, description,
          severity, recorded_by, recorded_at)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${wo.site_id}, ${wo.id},
          ${t.task_type === 'measurement' ? 'measurement' : 'defect'},
          ${`Task ${t.seq} failed: ${t.description}${body.measured_value != null ? ` (measured ${body.measured_value}${t.unit ? ` ${t.unit}` : ''})` : ''}`},
          'medium', ${ctx.principal.id}, ${ctx.now})`);
    }
    ctx.audit({
      resourceType: 'work_order_task',
      resourceId: id,
      changes: changed({ status: body.status, result }),
    });
    return taskView(await taskRow(ctx.tx, id));
  },
});

// -- findings ------------------------------------------------------------------------------------
interface FindingRow {
  id: string;
  finding_type: WorkOrderFinding['finding_type'];
  description: string;
  severity: WorkOrderFinding['severity'];
  failure_code_id: string | null;
  component: string | null;
  recorded_by: string | null;
  recorded_at: unknown;
}

export async function findingViews(
  db: Queryable,
  workOrderId: string,
): Promise<WorkOrderFinding[]> {
  const r = await rows<FindingRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_finding WHERE work_order_id = ${workOrderId} ORDER BY recorded_at, id`,
  );
  const codes = await codeRefs(
    db,
    r.map((f) => f.failure_code_id),
  );
  return r.map((f) => ({
    id: f.id,
    finding_type: f.finding_type,
    description: f.description,
    severity: f.severity,
    failure_code: codes(f.failure_code_id),
    component: f.component,
    recorded_by: f.recorded_by,
    recorded_at: iso(f.recorded_at),
  }));
}

export const AddFinding = defineCommand({
  type: 'maintenance.AddWorkOrderFinding.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddFindingBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WO_EXECUTE, wo.site_id);
    requireRecordable(wo);
    if (body.failure_code_id) {
      const c = await one<{ status: string }>(
        ctx.tx,
        sql`SELECT status FROM maintenance.failure_code WHERE id = ${body.failure_code_id}`,
      );
      if (!c || c.status !== 'active') {
        throw invalid(
          'FAILURE_CODE_INVALID',
          'Failure code not found or inactive',
          'failure_code_id',
        );
      }
    }
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.work_order_finding (id, tenant_id, site_id, work_order_id, finding_type, description,
        severity, failure_code_id, component, recorded_by, recorded_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${wo.site_id}, ${id}, ${body.finding_type}, ${body.description},
        ${body.severity ?? null}, ${body.failure_code_id ?? null}, ${body.component ?? null}, ${ctx.principal.id},
        ${ctx.now})`);
    ctx.audit({
      resourceType: 'work_order',
      resourceId: id,
      changes: changed({ finding: body.finding_type }),
    });
    return { items: await findingViews(ctx.tx, id) };
  },
});

// -- comments ------------------------------------------------------------------------------------
export async function commentViews(
  db: Queryable,
  workOrderId: string,
): Promise<WorkOrderComment[]> {
  const r = await rows<{
    id: string;
    body: string;
    created_by: string | null;
    created_at: unknown;
  }>(
    db,
    sql`SELECT id, body, created_by, created_at FROM maintenance.work_order_comment
        WHERE work_order_id = ${workOrderId} ORDER BY created_at, id`,
  );
  return r.map((c) => ({ ...c, created_at: iso(c.created_at) }));
}

export const AddComment = defineCommand({
  type: 'maintenance.AddWorkOrderComment.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddCommentBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id);
    authorize(ctx.principal, P.WO_READ, wo.site_id);
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.work_order_comment (id, tenant_id, site_id, work_order_id, body, created_by, created_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${wo.site_id}, ${id}, ${body.body}, ${ctx.principal.id}, ${ctx.now})`);
    ctx.audit({ resourceType: 'work_order', resourceId: id, changes: changed({ comment: true }) });
    return { items: await commentViews(ctx.tx, id) };
  },
});

// -- component replacements ----------------------------------------------------------------------
interface ComponentRow {
  id: string;
  component: string;
  removed_item_id: string | null;
  removed_serial: string | null;
  installed_item_id: string | null;
  installed_serial: string | null;
  quantity: string;
  removed_condition: ComponentReplacement['removed_condition'];
  disposition: ComponentReplacement['disposition'];
  notes: string | null;
  recorded_by: string | null;
  recorded_at: unknown;
}

export async function componentViews(
  db: Queryable,
  workOrderId: string,
): Promise<ComponentReplacement[]> {
  const r = await rows<ComponentRow>(
    db,
    sql`SELECT * FROM maintenance.work_order_component_replacement WHERE work_order_id = ${workOrderId}
        ORDER BY recorded_at, id`,
  );
  const items = await itemRefs(
    db,
    r.flatMap((c) => [c.removed_item_id, c.installed_item_id]),
  );
  return r.map((c) => ({
    id: c.id,
    component: c.component,
    removed_item: c.removed_item_id ? items(c.removed_item_id) : null,
    removed_serial: c.removed_serial,
    installed_item: c.installed_item_id ? items(c.installed_item_id) : null,
    installed_serial: c.installed_serial,
    quantity: fmt(c.quantity),
    removed_condition: c.removed_condition,
    disposition: c.disposition,
    notes: c.notes,
    recorded_by: c.recorded_by,
    recorded_at: iso(c.recorded_at),
  }));
}

export const AddComponentReplacement = defineCommand({
  type: 'maintenance.AddComponentReplacement.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddComponentReplacementBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.WO_EXECUTE, wo.site_id);
    requireRecordable(wo);
    if (body.removed_item_id) await requireItem(ctx.tx, body.removed_item_id, 'removed_item_id');
    if (body.installed_item_id)
      await requireItem(ctx.tx, body.installed_item_id, 'installed_item_id');
    await ctx.tx.execute(sql`
      INSERT INTO maintenance.work_order_component_replacement (id, tenant_id, site_id, work_order_id, component,
        removed_item_id, removed_serial, installed_item_id, installed_serial, quantity, removed_condition, disposition,
        notes, recorded_by, recorded_at)
      VALUES (${uuid7()}, ${ctx.tenantId}, ${wo.site_id}, ${id}, ${body.component}, ${body.removed_item_id ?? null},
        ${body.removed_serial ?? null}, ${body.installed_item_id ?? null}, ${body.installed_serial ?? null},
        ${body.quantity}, ${body.removed_condition}, ${body.disposition}, ${body.notes ?? null}, ${ctx.principal.id},
        ${ctx.now})`);
    ctx.track(
      workOrderRecord(wo).event(
        'component_replaced',
        ctx.now,
        workOrderData(wo, `Component replaced: ${body.component}`, {
          component: body.component,
          removed_serial: body.removed_serial ?? null,
          installed_serial: body.installed_serial ?? null,
          removed_condition: body.removed_condition,
        }),
        wo.site_id,
      ),
    );
    await ctx.tx.execute(sql`
      UPDATE maintenance.work_order SET version = version + 1, updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}
      WHERE id = ${id}`);
    ctx.audit({
      resourceType: 'work_order',
      resourceId: id,
      changes: changed({ component: body.component }),
    });
    return { items: await componentViews(ctx.tx, id) };
  },
});

/** Number of mandatory tasks not done (not_applicable / skipped with a note count as handled). */
export async function openMandatoryTasks(db: Queryable, workOrderId: string): Promise<number> {
  const r = await one<{ n: number }>(
    db,
    sql`SELECT count(*)::int AS n FROM maintenance.work_order_task
        WHERE work_order_id = ${workOrderId} AND is_mandatory AND status = 'pending'`,
  );
  return r?.n ?? 0;
}

export const TASK_COMMANDS = [
  AddTasks,
  UpdateTask,
  RecordTask,
  AddFinding,
  AddComment,
  AddComponentReplacement,
];
