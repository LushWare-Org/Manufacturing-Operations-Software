/**
 * Work-order and production-record commands (docs/DEV_SECTIONS/B §2.3 W4, §4.5–4.7).
 *
 * Every command locks the order row first (via loadExecution): recordings on any work
 * order of the order serialise, so "cannot process more than is available" holds under
 * concurrency. Records are inserted, never updated; a correction is a reversal.
 */
import Decimal from 'decimal.js';
import { z } from 'zod';
import {
  CreateWorkOrderBody,
  RecordProductionBody,
  ReverseRecordBody,
  UpdateWorkOrderBody,
  WORK_ORDER_ACTIONS,
  type WorkOrderAction,
} from '@mom/contracts';
import { ValidationFailed } from '@mom/kernel';
import { defineCommand, type CommandContext } from '@mom/service-kit';
import type { Execution } from '../domain/execution';
import type { Operation, Quantities } from '../domain/operation';
import { FINISHED } from '../domain/order';
import { ProductionRecord } from '../domain/record';
import { WorkOrder } from '../domain/work-order';
import {
  RecordRepository,
  ReferenceRepository,
  SnapshotRepository,
  WorkOrderRepository,
} from '../infrastructure/repositories';
import {
  PERMISSIONS,
  authorize,
  loadExecution,
  recordView,
  resourceRefs,
  saveExecution,
  workOrderView,
} from './common';
import { allocationProblems, conflict, fail, nextNumber, requireExecuting } from './orders';

const WORK_ORDER_ACTION_PERMISSION: Record<WorkOrderAction, string> = {
  start: PERMISSIONS.WORK_ORDER_EXECUTE,
  pause: PERMISSIONS.WORK_ORDER_EXECUTE,
  resume: PERMISSIONS.WORK_ORDER_EXECUTE,
  complete: PERMISSIONS.WORK_ORDER_COMPLETE,
  hold: PERMISSIONS.WORK_ORDER_MANAGE,
  release_hold: PERMISSIONS.WORK_ORDER_MANAGE,
  cancel: PERMISSIONS.WORK_ORDER_MANAGE,
  reject: PERMISSIONS.WORK_ORDER_MANAGE,
};

/** Records may be back-dated a little (shift-end entry), never future-dated. */
const BACKDATE_LIMIT_MS = 72 * 3600 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

async function view(ctx: CommandContext, exec: Execution, wo: WorkOrder) {
  const op = exec.operation(wo.operationId);
  const refs = await resourceRefs(ctx.tx, [wo.workCenterId], [wo.workstationId]);
  return workOrderView(wo, exec.order, op, refs, ctx.now);
}

/** Lock the work order's order and return both (404 outside the caller's plants). */
async function load(ctx: CommandContext, workOrderId: string, permission: string) {
  const { orderId } = await new WorkOrderRepository(ctx.tx).get(workOrderId);
  const exec = await loadExecution(ctx.tx, orderId);
  authorize(ctx, permission, exec.order.siteId);
  return { exec, wo: exec.workOrder(workOrderId) };
}

/** A workstation must exist here, belong to the operation's work center and be in use. */
async function checkWorkstation(
  ctx: CommandContext,
  op: Operation,
  workstationId: string,
  requireAvailable: boolean,
): Promise<void> {
  const ws = (await new ReferenceRepository(ctx.tx).workstations([workstationId])).get(
    workstationId,
  );
  if (!ws) fail('WORKSTATION_NOT_FOUND', 'Workstation not found');
  if (ws.workCenterId !== op.def.workCenterId) {
    fail(
      'WORKSTATION_WRONG_WORK_CENTER',
      `Workstation ${ws.code} does not belong to the work center of ${op.code}`,
    );
  }
  if (ws.status !== 'active')
    fail('WORKSTATION_UNAVAILABLE', `Workstation ${ws.code} is ${ws.status}`);
  if (requireAvailable && ws.availability !== 'available') {
    conflict('WORKSTATION_UNAVAILABLE', `Workstation ${ws.code} is ${ws.availability}`);
  }
}

function checkAllocation(exec: Execution): void {
  const problems = allocationProblems(exec);
  if (problems.length > 0) fail('WORK_ORDER_QUANTITY_EXCEEDED', problems[0]!.message, problems);
}

/** A manual work order: split an operation's quantity or replace a rejected work order. */
export const CreateWorkOrder = defineCommand({
  type: 'production.CreateWorkOrder.v1',
  permission: null,
  schema: CreateWorkOrderBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const { orderId } = await new SnapshotRepository(ctx.tx).operation(cmd.operation_id);
    const exec = await loadExecution(ctx.tx, orderId);
    const { order } = exec;
    authorize(ctx, PERMISSIONS.WORK_ORDER_MANAGE, order.siteId);
    if (!['planned', 'released', 'in_progress', 'on_hold'].includes(order.status)) {
      conflict(
        'ORDER_NOT_EDITABLE',
        `Work orders can be added to planned or released orders, not ${order.status}`,
      );
    }
    const op = exec.operation(cmd.operation_id);
    if (op.isTerminal) conflict('OPERATION_CLOSED', `Operation ${op.code} is ${op.status}`);
    if (cmd.workstation_id) await checkWorkstation(ctx, op, cmd.workstation_id, false);
    // Dates given are the user's; otherwise the operation's slot in the published schedule,
    // or the order's dates.
    const given = Boolean(cmd.planned_start_at || cmd.planned_end_at);
    const slot = op.schedule;
    const wo = WorkOrder.create({
      tenantId: order.tenantId,
      siteId: order.siteId,
      orderId: order.id,
      operationId: op.id,
      workOrderNumber: await nextNumber(ctx, 'WO'),
      workCenterId: op.def.workCenterId,
      workstationId: cmd.workstation_id ?? null,
      plannedQuantity: new Decimal(cmd.planned_quantity),
      status: order.status === 'planned' ? 'pending' : 'ready',
      plannedStartAt: cmd.planned_start_at
        ? new Date(cmd.planned_start_at)
        : given
          ? order.plannedStartAt
          : (slot?.startAt ?? order.plannedStartAt),
      plannedEndAt: cmd.planned_end_at
        ? new Date(cmd.planned_end_at)
        : given
          ? order.plannedEndAt
          : (slot?.endAt ?? order.plannedEndAt),
      plannedDatesSource: given ? 'user' : slot ? 'schedule' : 'order',
      notes: cmd.notes ?? null,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    exec.workOrders.push(wo);
    checkAllocation(exec);
    exec.recalculate(ctx.now);
    await saveExecution(ctx, exec);
    return view(ctx, exec, wo);
  },
});

export const UpdateWorkOrder = defineCommand({
  type: 'production.UpdateWorkOrder.v1',
  permission: null,
  schema: UpdateWorkOrderBody.extend({ work_order_id: z.uuid() }),
  async handle(cmd, ctx) {
    const { exec, wo } = await load(ctx, cmd.work_order_id, PERMISSIONS.WORK_ORDER_MANAGE);
    ctx.requireVersion(wo);
    if (cmd.workstation_id)
      await checkWorkstation(ctx, exec.operation(wo.operationId), cmd.workstation_id, false);
    const date = (v: string | null | undefined) =>
      v === undefined ? undefined : v === null ? null : new Date(v);
    wo.update(
      {
        workstationId: cmd.workstation_id,
        plannedQuantity:
          cmd.planned_quantity !== undefined ? new Decimal(cmd.planned_quantity) : undefined,
        plannedStartAt: date(cmd.planned_start_at),
        plannedEndAt: date(cmd.planned_end_at),
        notes: cmd.notes,
      },
      ctx.now,
      ctx.principal.id,
    );
    checkAllocation(exec);
    await saveExecution(ctx, exec);
    return view(ctx, exec, wo);
  },
});

/**
 * Hand a work order's dates back to planning (I §12.2): its operation's slot in the published
 * schedule, or the order's dates while there is none. From then on a new schedule moves it again.
 */
export const FollowPlanning = defineCommand({
  type: 'production.FollowPlanning.v1',
  permission: null,
  schema: z.strictObject({ work_order_id: z.uuid() }),
  async handle(cmd, ctx) {
    const { exec, wo } = await load(ctx, cmd.work_order_id, PERMISSIONS.WORK_ORDER_MANAGE);
    ctx.requireVersion(wo);
    const op = exec.operation(wo.operationId);
    wo.followPlanning(
      op.schedule,
      { start: exec.order.plannedStartAt, end: exec.order.plannedEndAt },
      ctx.now,
      ctx.principal.id,
    );
    await saveExecution(ctx, exec);
    return view(ctx, exec, wo);
  },
});

export const ChangeWorkOrderStatus = defineCommand({
  type: 'production.ChangeWorkOrderStatus.v1',
  permission: null,
  schema: z.strictObject({
    work_order_id: z.uuid(),
    action: z.enum(WORK_ORDER_ACTIONS),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const { exec, wo } = await load(
      ctx,
      cmd.work_order_id,
      WORK_ORDER_ACTION_PERMISSION[cmd.action],
    );
    ctx.requireVersion(wo);
    const { order } = exec;
    const op = exec.operation(wo.operationId);
    const reason = cmd.reason ?? ctx.meta.reason ?? null;
    if (FINISHED.includes(order.status))
      conflict('ORDER_NOT_EXECUTABLE', `Order ${order.orderNumber} is ${order.status}`);

    if (cmd.action === 'start' || cmd.action === 'resume') {
      requireExecuting(order);
      if (!wo.workstationId) fail('WORKSTATION_REQUIRED', 'Assign a workstation before starting');
      await checkWorkstation(ctx, op, wo.workstationId, true);
    }
    if (cmd.action === 'start') {
      if (!op.queue.gt(0) && !op.reworkQuantity.gt(0)) {
        conflict('NO_INPUT_AVAILABLE', `No units are available at ${op.code} yet`);
      }
      // The first start also starts the order.
      if (order.status === 'released')
        order.apply('start', ctx.now, ctx.principal.id, `Work order ${wo.workOrderNumber} started`);
    }
    if (cmd.action === 'complete') requireExecuting(order);
    wo.apply(cmd.action, ctx.now, ctx.principal.id, reason);
    exec.recalculate(ctx.now);
    await saveExecution(ctx, exec);
    return view(ctx, exec, wo);
  },
});

function quantities(cmd: z.output<typeof RecordProductionBody>): Quantities {
  const good = new Decimal(cmd.good_quantity);
  const scrap = new Decimal(cmd.scrap_quantity);
  const rework = new Decimal(cmd.rework_quantity);
  const field = (name: string, message: string) => ({ field: name, message, code: 'OUT_OF_RANGE' });
  const violations = [
    ...(good.isNegative() ? [field('good_quantity', 'Must not be negative')] : []),
    ...(scrap.isNegative() ? [field('scrap_quantity', 'Must not be negative')] : []),
    ...(rework.isNegative() ? [field('rework_quantity', 'Must not be negative')] : []),
  ];
  if (cmd.record_type === 'rework_resolution') {
    if (!rework.isZero())
      violations.push(field('rework_quantity', 'A rework resolution reports good and scrap units'));
    if (!good.plus(scrap).gt(0))
      violations.push(field('good_quantity', 'Resolve at least one unit'));
  } else if (!good.plus(scrap).plus(rework).gt(0)) {
    violations.push(field('good_quantity', 'Report at least one unit'));
  }
  if (scrap.gt(0) && !cmd.scrap_reason) {
    violations.push({
      field: 'scrap_reason',
      message: 'A scrap reason is required',
      code: 'REQUIRED',
    });
  }
  if (violations.length > 0)
    throw new ValidationFailed('Invalid production record', { violations });
  return cmd.record_type === 'rework_resolution'
    ? { good, scrap, rework: good.plus(scrap).neg() }
    : { good, scrap, rework };
}

function occurredAt(raw: string | null | undefined, now: Date): Date {
  if (!raw) return now;
  const at = new Date(raw);
  if (
    at.getTime() > now.getTime() + CLOCK_SKEW_MS ||
    at.getTime() < now.getTime() - BACKDATE_LIMIT_MS
  ) {
    fail(
      'OCCURRED_AT_OUT_OF_RANGE',
      'occurred_at must be within the last 72 hours and not in the future',
      [{ field: 'occurred_at', message: 'Out of range', code: 'OUT_OF_RANGE' }],
    );
  }
  return at;
}

/** POST /work-orders/{id}/records: output (good / scrap / rework) or rework resolution. */
export const RecordProduction = defineCommand({
  type: 'production.RecordProduction.v1',
  permission: null,
  schema: RecordProductionBody.extend({ work_order_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const q = quantities(cmd);
    const at = occurredAt(cmd.occurred_at, ctx.now);
    const { exec, wo } = await load(ctx, cmd.work_order_id, PERMISSIONS.WORK_ORDER_EXECUTE);
    const { order } = exec;
    const op = exec.operation(wo.operationId);
    requireExecuting(order);
    if (wo.status !== 'in_progress') {
      conflict(
        'WORK_ORDER_NOT_RUNNING',
        `Work order ${wo.workOrderNumber} is ${wo.status}; start or resume it first`,
      );
    }
    if (cmd.record_type === 'output') {
      const units = q.good.plus(q.scrap).plus(q.rework);
      if (units.gt(op.queue)) {
        fail(
          'QUANTITY_EXCEEDS_AVAILABLE',
          `Only ${op.queue.toFixed()} ${order.uom} are available at ${op.code}`,
          [
            {
              field: 'good_quantity',
              message: `At most ${op.queue.toFixed()} available`,
              code: 'QUANTITY_EXCEEDS_AVAILABLE',
            },
          ],
        );
      }
    } else if (q.good.plus(q.scrap).gt(op.reworkQuantity)) {
      fail(
        'REWORK_EXCEEDS_PENDING',
        `Only ${op.reworkQuantity.toFixed()} ${order.uom} are in rework at ${op.code}`,
        [
          {
            field: 'good_quantity',
            message: `At most ${op.reworkQuantity.toFixed()} in rework`,
            code: 'REWORK_EXCEEDS_PENDING',
          },
        ],
      );
    }
    exec.addQuantities(wo, q, ctx.now);
    exec.recalculate(ctx.now);
    const problems = exec.invariantProblems();
    if (problems.length > 0) fail(problems[0]!.code, problems[0]!.message, problems);
    const record = ProductionRecord.record({
      tenantId: order.tenantId,
      siteId: order.siteId,
      recordType: cmd.record_type,
      orderId: order.id,
      operationId: op.id,
      workOrderId: wo.id,
      workstationId: wo.workstationId,
      goodQuantity: q.good,
      scrapQuantity: q.scrap,
      reworkQuantity: q.rework,
      scrapReason: q.scrap.gt(0) ? (cmd.scrap_reason ?? null) : null,
      occurredAt: at,
      recordedBy: ctx.principal.id,
      notes: cmd.notes ?? null,
      reversesRecordId: null,
      now: ctx.now,
      context: {
        order_number: order.orderNumber,
        operation_code: op.code,
        item_id: order.itemId,
        uom: order.uom,
      },
    });
    await saveExecution(ctx, exec, [record]);
    const refs = await resourceRefs(ctx.tx, [wo.workCenterId], [wo.workstationId]);
    return {
      record: recordView(record, order, { id: op.id, code: op.code }, wo, refs, null),
      work_order: workOrderView(wo, order, op, refs, ctx.now),
    };
  },
});

/** POST /production-records/{id}/reverse: the exact negation of one record (once). */
export const ReverseRecord = defineCommand({
  type: 'production.ReverseRecord.v1',
  permission: null,
  schema: ReverseRecordBody.extend({ record_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const records = new RecordRepository(ctx.tx);
    const original = await records.get(cmd.record_id);
    const exec = await loadExecution(ctx.tx, original.s.orderId);
    const { order } = exec;
    authorize(ctx, PERMISSIONS.RECORD_CORRECT, order.siteId);
    if (original.s.recordType === 'reversal')
      conflict('RECORD_NOT_REVERSIBLE', 'A reversal cannot be reversed');
    if ((await records.reversals([original.id])).has(original.id)) {
      conflict('RECORD_ALREADY_REVERSED', 'This record has already been reversed');
    }
    if (FINISHED.includes(order.status)) {
      conflict('RECORD_NOT_REVERSIBLE', `Order ${order.orderNumber} is ${order.status}`);
    }
    const op = exec.operation(original.s.operationId);
    if (op.isTerminal) {
      conflict(
        'REVERSAL_CONFLICTS_DOWNSTREAM',
        `Operation ${op.code} is ${op.status}; its records are final`,
      );
    }
    const wo = exec.workOrder(original.s.workOrderId);
    exec.addQuantities(wo, original.negated, ctx.now);
    exec.recalculate(ctx.now);
    const problems = exec.invariantProblems();
    if (problems.length > 0) {
      fail(
        'REVERSAL_CONFLICTS_DOWNSTREAM',
        `Cannot reverse: ${problems[0]!.message} (units already moved on)`,
        problems,
      );
    }
    const negated = original.negated;
    const reversal = ProductionRecord.record({
      tenantId: order.tenantId,
      siteId: order.siteId,
      recordType: 'reversal',
      orderId: order.id,
      operationId: op.id,
      workOrderId: wo.id,
      workstationId: original.s.workstationId,
      goodQuantity: negated.good,
      scrapQuantity: negated.scrap,
      reworkQuantity: negated.rework,
      scrapReason: original.s.scrapReason,
      occurredAt: ctx.now,
      recordedBy: ctx.principal.id,
      notes: cmd.reason,
      reversesRecordId: original.id,
      now: ctx.now,
      context: {
        order_number: order.orderNumber,
        operation_code: op.code,
        item_id: order.itemId,
        uom: order.uom,
        reason: cmd.reason,
      },
    });
    await saveExecution(ctx, exec, [reversal]);
    const refs = await resourceRefs(
      ctx.tx,
      [wo.workCenterId],
      [wo.workstationId, original.s.workstationId],
    );
    return {
      record: recordView(reversal, order, { id: op.id, code: op.code }, wo, refs, null),
      work_order: workOrderView(wo, order, op, refs, ctx.now),
    };
  },
});

export const WORK_ORDER_COMMANDS = [
  CreateWorkOrder,
  UpdateWorkOrder,
  FollowPlanning,
  ChangeWorkOrderStatus,
  RecordProduction,
  ReverseRecord,
];
