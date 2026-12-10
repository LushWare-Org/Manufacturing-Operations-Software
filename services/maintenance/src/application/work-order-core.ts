/**
 * Work order core shared by every module that creates or moves work orders (manual creation,
 * breakdowns, defects, the preventive scheduler, workforce and inventory consumers): row access,
 * creation with tasks and spare-part requirements, and the lifecycle transition with its
 * effects on breakdowns, downtime, preventive occurrences and defects.
 */
import { sql, type SQL } from 'drizzle-orm';
import type {
  MaintenanceWorkOrderStatus,
  MaterialStatus,
  RequiredSkill,
  WorkOrderCategory,
  WorkOrderSource,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import {
  holdMemory,
  MaintenanceRecord,
  workOrderTarget,
  type AnyWorkOrderAction,
} from '../domain/rules';
import { isoOrNull, one, rows } from '../infrastructure/sql';
import {
  conflict,
  guardedUpdate,
  invalid,
  loadPolicy,
  nextNumber,
  notFound,
  requireItem,
} from './common';
import {
  onWorkOrderCancelled,
  onWorkOrderCompleted,
  onWorkOrderResumed,
  onWorkOrderStarted,
  onWorkOrderWaitingForParts,
} from './effects';
import type { Env } from './events';
import { submitWorkOrder, withdrawWorkOrder } from './workflow-approvals';

export interface WorkOrderRow {
  id: string;
  tenant_id: string;
  site_id: string;
  wo_number: string;
  work_order_type_id: string;
  category: WorkOrderCategory;
  title: string;
  description: string | null;
  instructions: string | null;
  machine_id: string;
  priority: number;
  status: MaintenanceWorkOrderStatus;
  status_before_hold: MaintenanceWorkOrderStatus | null;
  source_type: WorkOrderSource;
  breakdown_id: string | null;
  defect_id: string | null;
  pm_occurrence_id: string | null;
  team_id: string | null;
  requested_by: string | null;
  requested_at: unknown;
  submitted_by: string | null;
  submitted_at: unknown;
  approved_by: string | null;
  approved_at: unknown;
  planned_start_at: unknown;
  planned_end_at: unknown;
  estimated_minutes: number | null;
  required_skills: RequiredSkill[];
  requires_shutdown: boolean;
  requires_approval: boolean;
  requires_inspection: boolean;
  material_status: MaterialStatus;
  actual_start_at: unknown;
  actual_end_at: unknown;
  completed_by: string | null;
  completed_at: unknown;
  completion_notes: string | null;
  unresolved_issues: string | null;
  problem_code_id: string | null;
  cause_code_id: string | null;
  remedy_code_id: string | null;
  inspected_by: string | null;
  inspected_at: unknown;
  inspection_notes: string | null;
  closed_by: string | null;
  closed_at: unknown;
  cancel_reason: string | null;
  hold_reason: string | null;
  reopen_count: number;
  attributes: Record<string, unknown>;
  /** Where a submitted work order waits for approval (J §13.1). */
  approval_engine: 'module' | 'workflow' | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
  created_by: string | null;
}

export async function getWorkOrderRow(
  db: Queryable,
  id: string,
  forUpdate = false,
): Promise<WorkOrderRow> {
  const wo = await one<WorkOrderRow>(
    db,
    sql`SELECT * FROM maintenance.work_order WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!wo) throw notFound('WORK_ORDER_NOT_FOUND', 'Work order not found');
  return wo;
}

export const workOrderRecord = (wo: WorkOrderRow, created = false) =>
  MaintenanceRecord.of('MaintenanceWorkOrder', 'work_order', wo, { created });

/** Event payload of work order events (MaintenanceTimelineData + work order facts). */
export const workOrderData = (
  wo: WorkOrderRow,
  summary: string,
  extra: Record<string, unknown> = {},
) => ({
  work_order_id: wo.id,
  wo_number: wo.wo_number,
  number: wo.wo_number,
  site_id: wo.site_id,
  machine_id: wo.machine_id,
  title: wo.title,
  summary,
  status: wo.status,
  work_order_type_id: wo.work_order_type_id,
  category: wo.category,
  priority: wo.priority,
  source_type: wo.source_type,
  breakdown_id: wo.breakdown_id,
  defect_id: wo.defect_id,
  pm_occurrence_id: wo.pm_occurrence_id,
  planned_start_at: isoOrNull(wo.planned_start_at),
  planned_end_at: isoOrNull(wo.planned_end_at),
  ...extra,
});

// -- creation ------------------------------------------------------------------------------------
export interface TaskInput {
  instruction: string;
  step_type: 'action' | 'check' | 'measurement';
  expected_value?: string | null;
  unit?: string | null;
  min_value?: string | null;
  max_value?: string | null;
  is_mandatory: boolean;
  estimated_minutes?: number | null;
  procedure_step_id?: string | null;
}

export interface PartInput {
  item_id: string;
  quantity: string;
  uom?: string | null;
  notes?: string | null;
  is_emergency?: boolean;
  source: 'plan' | 'manual';
}

export interface NewWorkOrder {
  site_id: string;
  machine_id: string;
  type: {
    id: string;
    category: WorkOrderCategory;
    requires_approval: boolean;
    requires_inspection: boolean;
    default_priority: number;
  };
  title: string;
  description?: string | null;
  instructions?: string | null;
  priority?: number | null;
  planned_start_at?: Date | null;
  planned_end_at?: Date | null;
  estimated_minutes?: number | null;
  required_skills?: RequiredSkill[];
  requires_shutdown?: boolean;
  team_id?: string | null;
  procedure_id?: string | null;
  tasks?: TaskInput[];
  parts?: PartInput[];
  attributes?: Record<string, unknown>;
  source_type: WorkOrderSource;
  breakdown_id?: string | null;
  defect_id?: string | null;
  pm_occurrence_id?: string | null;
  /** draft for manual requests; approved for generated work (the source is the authorization). */
  status: 'draft' | 'approved';
  /** The person the request is attributed to (four-eyes approval). */
  requested_by: string | null;
}

/** Tasks from an active procedure's steps (copied: later procedure edits never change work orders). */
export async function procedureTasks(db: Queryable, procedureId: string): Promise<TaskInput[]> {
  const p = await one<{ status: string; code: string }>(
    db,
    sql`SELECT status, code FROM maintenance.maintenance_procedure WHERE id = ${procedureId}`,
  );
  if (!p) throw invalid('PROCEDURE_NOT_FOUND', 'Procedure not found', 'procedure_id');
  if (p.status !== 'active') {
    throw invalid('PROCEDURE_NOT_ACTIVE', `Procedure ${p.code} is not active`, 'procedure_id');
  }
  const steps = await rows<{
    id: string;
    instruction: string;
    step_type: TaskInput['step_type'];
    expected_value: string | null;
    unit: string | null;
    min_value: string | null;
    max_value: string | null;
    is_mandatory: boolean;
    estimated_minutes: number | null;
  }>(
    db,
    sql`SELECT * FROM maintenance.procedure_step WHERE procedure_id = ${procedureId} ORDER BY step_no`,
  );
  return steps.map((s) => ({ ...s, procedure_step_id: s.id }));
}

export async function insertTasks(
  env: Env,
  wo: { id: string; site_id: string },
  tasks: TaskInput[],
) {
  if (tasks.length === 0) return;
  const max = await one<{ seq: number | null }>(
    env.tx,
    sql`SELECT max(seq) AS seq FROM maintenance.work_order_task WHERE work_order_id = ${wo.id}`,
  );
  let seq = max?.seq ?? 0;
  for (const t of tasks) {
    seq += 1;
    await env.tx.execute(sql`
      INSERT INTO maintenance.work_order_task (id, tenant_id, site_id, work_order_id, seq, description, task_type,
        expected_value, unit, min_value, max_value, is_mandatory, estimated_minutes, procedure_step_id, status, version)
      VALUES (${uuid7()}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${seq}, ${t.instruction}, ${t.step_type},
        ${t.expected_value ?? null}, ${t.unit ?? null}, ${t.min_value ?? null}, ${t.max_value ?? null},
        ${t.is_mandatory}, ${t.estimated_minutes ?? null}, ${t.procedure_step_id ?? null}, 'pending', 1)`);
  }
}

/** Spare-part requirements (maintenance plans parts; inventory owns stock). */
export async function insertRequirements(
  env: Env,
  wo: { id: string; site_id: string },
  parts: PartInput[],
): Promise<{ item_id: string; quantity: string; uom: string; is_emergency: boolean }[]> {
  const out: { item_id: string; quantity: string; uom: string; is_emergency: boolean }[] = [];
  if (parts.length === 0) return out;
  const max = await one<{ n: number | null }>(
    env.tx,
    sql`SELECT max(line_no) AS n FROM maintenance.material_requirement WHERE work_order_id = ${wo.id}`,
  );
  let line = max?.n ?? 0;
  const seen = new Set<string>();
  for (const [i, p] of parts.entries()) {
    if (seen.has(p.item_id)) {
      throw invalid('DUPLICATE_ITEM', 'The item is listed twice', `spare_parts.${i}.item_id`);
    }
    seen.add(p.item_id);
    const item = await requireItem(env.tx, p.item_id, `spare_parts.${i}.item_id`);
    line += 1;
    const uom = (p.uom ?? item.base_uom).toUpperCase();
    await env.tx.execute(sql`
      INSERT INTO maintenance.material_requirement (id, tenant_id, site_id, work_order_id, line_no, item_id, quantity,
        uom, source, is_emergency, notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${uuid7()}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${line}, ${p.item_id}, ${p.quantity}, ${uom},
        ${p.source}, ${p.is_emergency ?? false}, ${p.notes ?? null}, 1, ${env.now}, ${env.now}, ${env.userId},
        ${env.userId})`);
    out.push({
      item_id: p.item_id,
      quantity: p.quantity,
      uom,
      is_emergency: p.is_emergency ?? false,
    });
  }
  return out;
}

export async function createWorkOrder(env: Env, input: NewWorkOrder): Promise<WorkOrderRow> {
  if (
    input.planned_start_at &&
    input.planned_end_at &&
    input.planned_end_at < input.planned_start_at
  ) {
    throw invalid('INVALID_RANGE', 'The planned end is before the planned start', 'planned_end_at');
  }
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'work_order', 'MWO-');
  const approved = input.status === 'approved';
  await env.tx.execute(sql`
    INSERT INTO maintenance.work_order (id, tenant_id, site_id, wo_number, work_order_type_id, category, title,
      description, instructions, machine_id, priority, status, source_type, breakdown_id, defect_id, pm_occurrence_id,
      team_id, requested_by, requested_at, submitted_by, submitted_at, approved_at, planned_start_at, planned_end_at,
      estimated_minutes, required_skills, requires_shutdown, requires_approval, requires_inspection, material_status,
      attributes, version, created_at, updated_at, created_by, updated_by)
    VALUES (${id}, ${env.tenantId}, ${input.site_id}, ${number}, ${input.type.id}, ${input.type.category},
      ${input.title}, ${input.description ?? null}, ${input.instructions ?? null}, ${input.machine_id},
      ${input.priority ?? input.type.default_priority}, ${input.status}, ${input.source_type},
      ${input.breakdown_id ?? null}, ${input.defect_id ?? null}, ${input.pm_occurrence_id ?? null},
      ${input.team_id ?? null}, ${input.requested_by}, ${env.now}, ${approved ? input.requested_by : null},
      ${approved ? env.now : null}, ${approved ? env.now : null}, ${input.planned_start_at ?? null},
      ${input.planned_end_at ?? null}, ${input.estimated_minutes ?? null},
      ${JSON.stringify(input.required_skills ?? [])}::jsonb, ${input.requires_shutdown ?? false},
      ${input.type.requires_approval}, ${input.type.requires_inspection},
      ${(input.parts?.length ?? 0) > 0 ? 'pending' : 'none'}, ${JSON.stringify(input.attributes ?? {})}::jsonb,
      1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`);
  const wo = { id, site_id: input.site_id };
  const tasks = [
    ...(input.procedure_id ? await procedureTasks(env.tx, input.procedure_id) : []),
    ...(input.tasks ?? []),
  ];
  await insertTasks(env, wo, tasks);
  const parts = await insertRequirements(env, wo, input.parts ?? []);
  const row = await getWorkOrderRow(env.tx, id);
  const r = workOrderRecord(row, true)
    .event(
      'created',
      env.now,
      workOrderData(row, `Work order ${number} created: ${row.title}`),
      row.site_id,
    )
    .transition('create', null, row.status, env.now);
  env.sink(r);
  if (parts.length > 0) {
    // Materials are requested from the start; the reservation itself is made in inventory.
    env.sink(
      MaintenanceRecord.of('MaintenanceWorkOrder', 'materials', row, { created: true }).event(
        'requested',
        env.now,
        {
          work_order_id: id,
          wo_number: number,
          site_id: row.site_id,
          machine_id: row.machine_id,
          lines: parts,
        },
        row.site_id,
      ),
    );
  }
  return row;
}

// -- transitions ---------------------------------------------------------------------------------
const EVENT_NAME: Record<AnyWorkOrderAction, string> = {
  submit: 'submitted',
  approve: 'approved',
  reject: 'rejected',
  plan: 'planned',
  schedule: 'scheduled',
  start: 'started',
  task_started: 'started',
  assign: 'assigned',
  hold: 'held',
  resume: 'resumed',
  parts_ready: 'resumed',
  await_parts: 'awaiting_parts',
  parts_short: 'awaiting_parts',
  complete: 'completed',
  inspect: 'inspected',
  close: 'closed',
  reopen: 'reopened',
  cancel: 'cancelled',
};

export interface TransitionOptions {
  reason?: string | null;
  /** When the step happened (start, complete); default now. */
  at?: Date;
  passed?: boolean;
  /** Extra columns set with the status (already validated by the caller). */
  set?: SQL[];
  extra?: Record<string, unknown>;
  /** Applying a Workflow & Approval outcome (the local approve / reject is refused otherwise). */
  fromWorkflow?: boolean;
}

/**
 * Move a (locked) work order: target status, remembered hold status, columns, event, transition
 * log entry, then the effects on the breakdown, its downtime, the preventive occurrence and the
 * defect. Returns the updated row.
 */
export async function transitionWorkOrder(
  env: Env,
  wo: WorkOrderRow,
  action: AnyWorkOrderAction,
  options: TransitionOptions = {},
): Promise<WorkOrderRow> {
  const target = workOrderTarget(wo, action, { passed: options.passed });
  if (
    (action === 'approve' || action === 'reject') &&
    wo.approval_engine === 'workflow' &&
    !options.fromWorkflow
  ) {
    throw conflict(
      'APPROVAL_IN_WORKFLOW',
      `Work order ${wo.wo_number} is decided in Workflow & Approval`,
    );
  }
  const engine =
    action === 'submit' && target === 'submitted'
      ? (await loadPolicy(env.tx)).approval_engine
      : null;
  const at = options.at ?? env.now;
  const memory = holdMemory(wo, action);
  const sets: SQL[] = [sql`status = ${target}`, ...(options.set ?? [])];
  if (engine) sets.push(sql`approval_engine = ${engine}`);
  if (memory !== undefined) sets.push(sql`status_before_hold = ${memory}`);
  if (target === 'in_progress' && !wo.actual_start_at) sets.push(sql`actual_start_at = ${at}`);
  const r = workOrderRecord(wo);
  const name =
    action === 'inspect' && options.passed === false ? 'inspection_failed' : EVENT_NAME[action];
  const after = { ...wo, status: target };
  r.event(
    name,
    at,
    workOrderData(after, `${wo.wo_number} ${name.replace(/_/g, ' ')}`, {
      action,
      from_status: wo.status,
      reason: options.reason ?? null,
      ...(options.extra ?? {}),
    }),
    wo.site_id,
  );
  r.transition(action, wo.status, target, env.now, options.reason ?? null);
  sets.push(
    sql`version = ${r.version}`,
    sql`updated_at = ${env.now}`,
    sql`updated_by = ${env.userId}`,
  );
  await guardedUpdate(env.tx, 'work_order', wo.id, wo.version, sql.join(sets, sql`, `));
  env.sink(r);
  if (engine === 'workflow') submitWorkOrder(env, wo);
  if (action === 'cancel' && wo.status === 'submitted' && wo.approval_engine === 'workflow') {
    withdrawWorkOrder(env, wo, options.reason ?? 'Work order cancelled');
  }

  if (target === 'in_progress' && (action === 'start' || action === 'task_started')) {
    await onWorkOrderStarted(env, wo, at);
  } else if (target === 'awaiting_parts') {
    await onWorkOrderWaitingForParts(env, wo, at);
  } else if (wo.status === 'awaiting_parts' && (action === 'resume' || action === 'parts_ready')) {
    await onWorkOrderResumed(env, wo, at);
  }
  if (action === 'complete') await onWorkOrderCompleted(env, wo, at);
  if (action === 'cancel') await onWorkOrderCancelled(env, wo, options.reason ?? 'cancelled');
  return getWorkOrderRow(env.tx, wo.id);
}
