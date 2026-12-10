/**
 * Production order commands (docs/DEV_SECTIONS/B §2.3 W3/W5, §4.4, §5.3).
 *
 * Creation is checked against the payload's plant by the bus; every other command
 * locks the order row, then authorizes against the order's plant with the action's
 * permission, checks the If-Match version and applies the action with its guards.
 */
import Decimal from 'decimal.js';
import { z } from 'zod';
import {
  CreateProductionOrderBody,
  OPERATION_ACTIONS,
  ORDER_ACTIONS,
  UpdateProductionOrderBody,
  type OrderAction,
} from '@mom/contracts';
import { InvalidStateTransition, NotFound, ValidationFailed, type Violation } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { Execution } from '../domain/execution';
import {
  EXECUTING,
  ORDER_LIFECYCLE,
  ProductionOrder,
  type DefinitionChoice,
} from '../domain/order';
import { OPEN_WORK_ORDER, WorkOrder } from '../domain/work-order';
import {
  NumberSequenceRepository,
  OrderRepository,
  RecordRepository,
  ReferenceRepository,
  SnapshotRepository,
  type BomRef,
  type RoutingRef,
} from '../infrastructure/repositories';
import { PERMISSIONS, authorize, loadExecution, orderView, saveExecution } from './common';
import {
  cancelAwaitingRelease,
  loadPolicy as loadReleasePolicy,
  requestRelease,
} from './release-approval';
import { buildSnapshot, definitionProblems } from './snapshot';

const ORDER_ACTION_PERMISSION: Record<OrderAction, string> = {
  confirm: PERMISSIONS.ORDER_CONFIRM,
  reopen: PERMISSIONS.ORDER_CONFIRM,
  reject: PERMISSIONS.ORDER_CONFIRM,
  plan: PERMISSIONS.ORDER_PLAN,
  release: PERMISSIONS.ORDER_RELEASE,
  unrelease: PERMISSIONS.ORDER_RELEASE,
  start: PERMISSIONS.WORK_ORDER_EXECUTE,
  hold: PERMISSIONS.ORDER_HOLD,
  resume: PERMISSIONS.ORDER_HOLD,
  complete: PERMISSIONS.ORDER_COMPLETE,
  close: PERMISSIONS.ORDER_CLOSE,
  cancel: PERMISSIONS.ORDER_CANCEL,
};

export function fail(code: string, message: string, violations: Violation[] = []): never {
  throw new ValidationFailed(message, { code, violations });
}

export function conflict(code: string, message: string): never {
  throw new InvalidStateTransition(message, { code });
}

/** Starting, recording and completing need a released (or running) order that is not held. */
export function requireExecuting(order: ProductionOrder): void {
  if (order.status === 'on_hold')
    conflict('ORDER_ON_HOLD', `Order ${order.orderNumber} is on hold`);
  if (!EXECUTING.includes(order.status)) {
    conflict('ORDER_NOT_EXECUTABLE', `Order ${order.orderNumber} is ${order.status}, not released`);
  }
}

export async function nextNumber(ctx: CommandContext, prefix: 'MO' | 'WO' | 'RR'): Promise<string> {
  const year = ctx.now.getUTCFullYear();
  const n = await new NumberSequenceRepository(ctx.tx).next(ctx.tenantId, `${prefix}-${year}`);
  return `${prefix}-${year}-${String(n).padStart(prefix === 'WO' ? 6 : 5, '0')}`;
}

const choice = (ref: BomRef | RoutingRef | null): DefinitionChoice | null =>
  ref
    ? {
        id: ref.id,
        number: 'bomNumber' in ref ? ref.bomNumber : ref.routingNumber,
        revision: ref.revision,
      }
    : null;

/** An explicitly chosen revision must be for this item and plant and approved/active. */
export async function chosen(
  refs: ReferenceRepository,
  kind: 'bom' | 'routing',
  id: string,
  order: { itemId: string; siteId: string },
): Promise<DefinitionChoice> {
  const ref = kind === 'bom' ? await refs.bom(id) : await refs.routing(id);
  const problems = definitionProblems(kind, ref, order, null);
  if (problems.length > 0) fail(problems[0]!.code, problems[0]!.message, problems);
  return choice(ref)!;
}

export const CreateProductionOrder = defineCommand({
  type: 'production.CreateProductionOrder.v1',
  permission: PERMISSIONS.ORDER_CREATE,
  schema: CreateProductionOrderBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const refs = new ReferenceRepository(ctx.tx);
    const site = await refs.site(cmd.site_id);
    if (!site) throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
    if (site.status !== 'active') fail('SITE_INACTIVE', 'The plant is inactive');
    const item = await refs.item(cmd.item_id);
    if (!item) throw new NotFound('Item not found', { code: 'ITEM_NOT_FOUND' });
    if (item.status !== 'active') fail('ITEM_NOT_ACTIVE', `Item ${item.code} is ${item.status}`);
    if (item.procurement === 'buy') {
      fail('ITEM_NOT_MANUFACTURABLE', `Item ${item.code} is purchased, not manufactured`);
    }
    const target = { itemId: item.id, siteId: cmd.site_id };
    const plannedStartAt = cmd.planned_start_at ? new Date(cmd.planned_start_at) : null;
    const day = (plannedStartAt ?? ctx.now).toISOString().slice(0, 10);
    const bom = cmd.bom_id
      ? await chosen(refs, 'bom', cmd.bom_id, target)
      : choice(await refs.effectiveBom(item.id, cmd.site_id, day, 'production'));
    const routing = cmd.routing_id
      ? await chosen(refs, 'routing', cmd.routing_id, target)
      : choice(await refs.effectiveRouting(item.id, cmd.site_id, day));
    const order = ProductionOrder.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      orderNumber: await nextNumber(ctx, 'MO'),
      item: { id: item.id, code: item.code, name: item.name, uom: item.baseUom },
      bom,
      routing,
      plannedQuantity: cmd.planned_quantity,
      plannedStartAt,
      plannedEndAt: cmd.planned_end_at ? new Date(cmd.planned_end_at) : null,
      priority: cmd.priority,
      notes: cmd.notes ?? null,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    await new OrderRepository(ctx.tx).save(order);
    ctx.track(order);
    return orderView(order, ctx.now);
  },
});

export const UpdateProductionOrder = defineCommand({
  type: 'production.UpdateProductionOrder.v1',
  permission: null,
  schema: UpdateProductionOrderBody.extend({ order_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new OrderRepository(ctx.tx);
    const order = await repo.get(cmd.order_id, { forUpdate: true });
    authorize(ctx, PERMISSIONS.ORDER_UPDATE, order.siteId);
    ctx.requireVersion(order);
    const refs = new ReferenceRepository(ctx.tx);
    const target = { itemId: order.itemId, siteId: order.siteId };
    const date = (v: string | null | undefined) =>
      v === undefined ? undefined : v === null ? null : new Date(v);
    order.update(
      {
        plannedQuantity: cmd.planned_quantity,
        bom:
          cmd.bom_id === undefined
            ? undefined
            : cmd.bom_id === null
              ? null
              : await chosen(refs, 'bom', cmd.bom_id, target),
        routing:
          cmd.routing_id === undefined
            ? undefined
            : cmd.routing_id === null
              ? null
              : await chosen(refs, 'routing', cmd.routing_id, target),
        plannedStartAt: date(cmd.planned_start_at),
        plannedEndAt: date(cmd.planned_end_at),
        priority: cmd.priority,
        notes: cmd.notes,
      },
      ctx.now,
      ctx.principal.id,
    );
    await repo.save(order);
    ctx.track(order);
    return orderView(order, ctx.now);
  },
});

// -- lifecycle -----------------------------------------------------------------------------------

async function confirm(ctx: CommandContext, exec: Execution, reason: string | null) {
  const { order } = exec;
  checkTransition(order, 'confirm');
  const refs = new ReferenceRepository(ctx.tx);
  const { snapshot, problems } = await buildSnapshot(refs, order, ctx.now);
  if (problems.length > 0)
    fail(problems[0]!.code, `Cannot confirm: ${problems[0]!.message}`, problems);
  // Snapshot rows first: the trigger admits them only while the order row is draft.
  await new SnapshotRepository(ctx.tx).insert(
    order,
    snapshot.operations,
    snapshot.dependencies,
    snapshot.materials,
  );
  order.apply('confirm', ctx.now, ctx.principal.id, reason, {
    operation_count: snapshot.operations.length,
    material_count: snapshot.materials.length,
  });
  await saveExecution(ctx, new Execution(order, snapshot.operations, snapshot.dependencies, []));
}

/** Fail on the state before running guards that would only add noise. */
function checkTransition(order: ProductionOrder, action: OrderAction): void {
  ORDER_LIFECYCLE.target(order.status, action);
}

async function plan(ctx: CommandContext, exec: Execution, reason: string | null) {
  const { order } = exec;
  if (!order.plannedStartAt || !order.plannedEndAt) {
    fail('PLANNED_DATES_REQUIRED', 'Set the planned start and end before planning', [
      { field: 'planned_start_at', message: 'Required to plan', code: 'REQUIRED' },
    ]);
  }
  order.apply('plan', ctx.now, ctx.principal.id, reason);
  for (const op of exec.operations) {
    exec.workOrders.push(
      WorkOrder.create({
        tenantId: order.tenantId,
        siteId: order.siteId,
        orderId: order.id,
        operationId: op.id,
        workOrderNumber: await nextNumber(ctx, 'WO'),
        workCenterId: op.def.workCenterId,
        workstationId: op.def.workstationId,
        plannedQuantity: order.plannedQuantity,
        status: 'pending',
        plannedStartAt: order.plannedStartAt,
        plannedEndAt: order.plannedEndAt,
        notes: null,
        now: ctx.now,
        actorId: ctx.principal.id,
      }),
    );
  }
}

/** Work-order allocations of an operation may not exceed the order quantity. */
export function allocationProblems(exec: Execution): Violation[] {
  const problems: Violation[] = [];
  for (const op of exec.operations) {
    const allocated = exec.workOrdersOf(op).reduce((a, w) => a.plus(w.allocation), new Decimal(0));
    if (allocated.gt(exec.order.plannedQuantity)) {
      problems.push({
        field: `operations[${op.code}]`,
        message: `Work orders of ${op.code} cover ${allocated.toFixed()}, more than the order's ${exec.order.plannedQuantity.toFixed()}`,
        code: 'WORK_ORDER_QUANTITY_EXCEEDED',
      });
    }
  }
  return problems;
}

async function release(ctx: CommandContext, exec: Execution, reason: string | null) {
  await releaseOrder(ctx.tx, exec, ctx.now, ctx.principal.id, reason);
}

/**
 * Every release check, then (unless `checkOnly`) the release itself: the order, its pending work
 * orders. Used by the release command, by a release approval in Production and by a Workflow &
 * Approval outcome (J §13.1), which re-check because time passed since the request.
 */
export async function releaseOrder(
  tx: Queryable,
  exec: Execution,
  now: Date,
  actorId: string,
  reason: string | null,
  options: { checkOnly?: boolean } = {},
) {
  const { order } = exec;
  const refs = new ReferenceRepository(tx);
  const problems: Violation[] = [];
  const item = await refs.item(order.itemId);
  if (item?.status !== 'active') {
    problems.push({
      field: 'item_id',
      message: `Item ${order.itemCode} is not active`,
      code: 'ITEM_NOT_ACTIVE',
    });
  }
  const centers = await refs.workCenters(exec.operations.map((o) => o.def.workCenterId));
  const stations = await refs.workstations(
    exec.workOrders.flatMap((w) => (w.workstationId ? [w.workstationId] : [])),
  );
  for (const op of exec.operations) {
    const wc = centers.get(op.def.workCenterId);
    if (wc?.status !== 'active') {
      problems.push({
        field: `operations[${op.code}]`,
        message: `Work center ${wc?.code ?? '?'} is inactive`,
        code: 'WORK_CENTER_INACTIVE',
      });
    }
    const open = exec.workOrdersOf(op).filter((w) => w.isOpen);
    if (op.def.isMandatory && open.length === 0) {
      problems.push({
        field: `operations[${op.code}]`,
        message: `Operation ${op.code} has no work order`,
        code: 'MISSING_WORK_ORDER',
      });
    }
    for (const wo of open) {
      const ws = wo.workstationId ? stations.get(wo.workstationId) : undefined;
      if (ws && ws.status !== 'active') {
        problems.push({
          field: `work_orders[${wo.workOrderNumber}]`,
          message: `Workstation ${ws.code} is ${ws.status}`,
          code: 'WORKSTATION_UNAVAILABLE',
        });
      }
    }
  }
  problems.push(...allocationProblems(exec));
  if (problems.length > 0)
    fail(problems[0]!.code, `Cannot release: ${problems[0]!.message}`, problems);
  if (options.checkOnly) return;
  const materials = await new SnapshotRepository(tx).materials(order.id);
  order.apply('release', now, actorId, reason, {
    // Inventory reserves from this (it can also GET /production-orders/{id}/materials).
    released_quantity: order.plannedQuantity.toFixed(),
    materials: materials.map((m) => ({
      item_id: m.itemId,
      required_quantity: new Decimal(m.requiredQuantity).toFixed(),
      uom: m.uom,
      issue_method: m.issueMethod,
      is_optional: m.isOptional,
    })),
  });
  for (const wo of exec.workOrders) if (wo.status === 'pending') wo.apply('release', now, actorId);
  exec.recalculate(now);
}

async function unrelease(ctx: CommandContext, exec: Execution, reason: string | null) {
  const started = exec.workOrders.some(
    (w) => !['pending', 'ready', 'cancelled', 'rejected'].includes(w.status),
  );
  const records = await new RecordRepository(ctx.tx).countForOrder(exec.order.id);
  if (started || records > 0)
    conflict('ORDER_HAS_STARTED', 'Work has started on this order; it cannot be unreleased');
  exec.order.apply('unrelease', ctx.now, ctx.principal.id, reason);
  for (const wo of exec.workOrders)
    if (wo.status === 'ready') wo.apply('unrelease', ctx.now, ctx.principal.id);
  exec.recalculate(ctx.now);
}

function complete(ctx: CommandContext, exec: Execution, reason: string | null) {
  const { order } = exec;
  checkTransition(order, 'complete');
  const problems = exec.orderCompletionProblems();
  if (problems.length > 0)
    fail('ORDER_NOT_COMPLETABLE', `Cannot complete: ${problems[0]!.message}`, problems);
  if (order.finishedGoodQuantity.lt(order.plannedQuantity) && !reason?.trim()) {
    fail(
      'REASON_REQUIRED',
      `Only ${order.finishedGoodQuantity.toFixed()} of ${order.plannedQuantity.toFixed()} made: give a reason to close short`,
      [{ field: 'reason', message: 'Required for a short close', code: 'REQUIRED' }],
    );
  }
  for (const op of exec.operations) {
    if (op.isTerminal) continue;
    // Only untouched optional operations remain (orderCompletionProblems).
    for (const wo of exec.workOrdersOf(op))
      if (wo.isOpen) wo.apply('cancel', ctx.now, ctx.principal.id, 'Operation skipped');
    op.finish('skip', ctx.now, 'Optional operation not performed');
  }
  exec.recalculate(ctx.now);
  order.apply('complete', ctx.now, ctx.principal.id, reason, {
    finished_good_quantity: order.finishedGoodQuantity.toFixed(),
    scrap_quantity: order.scrapQuantity.toFixed(),
  });
}

async function cancel(ctx: CommandContext, exec: Execution, reason: string | null) {
  checkTransition(exec.order, 'cancel');
  if ((await new RecordRepository(ctx.tx).countForOrder(exec.order.id)) > 0) {
    conflict('ORDER_HAS_RECORDS', 'Production was recorded on this order; complete it instead');
  }
  exec.order.apply('cancel', ctx.now, ctx.principal.id, reason);
  for (const wo of exec.workOrders)
    if (wo.isOpen) wo.apply('cancel', ctx.now, ctx.principal.id, reason);
  for (const op of exec.operations) if (!op.isTerminal) op.finish('cancel', ctx.now, reason);
}

export const ChangeOrderStatus = defineCommand({
  type: 'production.ChangeOrderStatus.v1',
  permission: null,
  schema: z.strictObject({
    order_id: z.uuid(),
    action: z.enum(ORDER_ACTIONS),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const exec = await loadExecution(ctx.tx, cmd.order_id);
    const { order } = exec;
    authorize(ctx, ORDER_ACTION_PERMISSION[cmd.action], order.siteId);
    ctx.requireVersion(order);
    const reason = cmd.reason ?? ctx.meta.reason ?? null;
    switch (cmd.action) {
      case 'confirm':
        await confirm(ctx, exec, reason);
        return orderView(order, ctx.now);
      case 'reopen':
        order.apply('reopen', ctx.now, ctx.principal.id, reason);
        await saveExecution(ctx, exec);
        // The header is draft again: now the snapshot may go.
        await new SnapshotRepository(ctx.tx).delete(order.id);
        return orderView(order, ctx.now);
      case 'plan':
        checkTransition(order, 'plan');
        await plan(ctx, exec, reason);
        break;
      case 'release': {
        checkTransition(order, 'release');
        const policy = await loadReleasePolicy(ctx.tx);
        if (policy.release_requires_approval) {
          // Saga 4: store the release as a pending request; the order stays planned (J §13.1).
          await requestRelease(ctx, exec, reason, policy);
          return orderView(order, ctx.now);
        }
        await release(ctx, exec, reason);
        break;
      }
      case 'unrelease':
        checkTransition(order, 'unrelease');
        await unrelease(ctx, exec, reason);
        break;
      case 'complete':
        complete(ctx, exec, reason);
        break;
      case 'cancel':
        await cancel(ctx, exec, reason);
        break;
      default:
        // reject, start, hold, resume, close: no guards beyond the state machine.
        order.apply(cmd.action, ctx.now, ctx.principal.id, reason);
    }
    await saveExecution(ctx, exec);
    if (order.status !== 'planned') {
      await cancelAwaitingRelease(ctx, order.id, `Order ${order.status}`);
    }
    return orderView(order, ctx.now);
  },
});

/** POST /production-orders/{id}/operations/{opId}/complete | skip (If-Match: operation version). */
export const ChangeOperationStatus = defineCommand({
  type: 'production.ChangeOperationStatus.v1',
  permission: null,
  schema: z.strictObject({
    order_id: z.uuid(),
    operation_id: z.uuid(),
    action: z.enum(OPERATION_ACTIONS),
    reason: z.string().trim().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const exec = await loadExecution(ctx.tx, cmd.order_id);
    authorize(ctx, PERMISSIONS.WORK_ORDER_COMPLETE, exec.order.siteId);
    const op = exec.operations.find((o) => o.id === cmd.operation_id);
    if (!op) throw new NotFound('Operation not found', { code: 'OPERATION_NOT_FOUND' });
    ctx.requireVersion(op);
    requireExecuting(exec.order);
    if (op.isTerminal) conflict('OPERATION_CLOSED', `Operation ${op.code} is ${op.status}`);
    const reason = cmd.reason ?? ctx.meta.reason ?? null;
    if (cmd.action === 'complete') {
      const problems = exec.completionProblems(op, true);
      if (problems.length > 0)
        fail(
          'OPERATION_NOT_COMPLETABLE',
          `Cannot complete ${op.code}: ${problems[0]!.message}`,
          problems,
        );
      if (op.queue.gt(0) && !reason?.trim()) {
        fail(
          'REASON_REQUIRED',
          `${op.queue.toFixed()} launched units were not started: give a reason to close short`,
          [{ field: 'reason', message: 'Required for a short close', code: 'REQUIRED' }],
        );
      }
    } else {
      const started = exec
        .workOrdersOf(op)
        .some((w) => ['in_progress', 'partially_completed', 'on_hold'].includes(w.status));
      if (op.def.isMandatory || op.processedQuantity.gt(0) || started) {
        fail('OPERATION_NOT_SKIPPABLE', `Operation ${op.code} is mandatory or has started`);
      }
    }
    for (const wo of exec.workOrdersOf(op)) {
      if (OPEN_WORK_ORDER.includes(wo.status))
        wo.apply('cancel', ctx.now, ctx.principal.id, `Operation ${cmd.action}`);
    }
    op.finish(cmd.action, ctx.now, reason);
    exec.recalculate(ctx.now);
    await saveExecution(ctx, exec);
    return {
      order: orderView(exec.order, ctx.now),
      operation_id: op.id,
      status: op.status,
      version: op.version,
    };
  },
});

export const ORDER_COMMANDS = [
  CreateProductionOrder,
  UpdateProductionOrder,
  ChangeOrderStatus,
  ChangeOperationStatus,
];
