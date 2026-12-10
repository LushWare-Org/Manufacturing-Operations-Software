/**
 * Shared pieces of the production application layer: permissions, plant-scoped
 * authorization, loading an order's execution state under its row lock, saving every
 * changed aggregate, and the resource views.
 */
import Decimal from 'decimal.js';
import type {
  ItemSummary,
  OrderMaterial,
  OrderOperation,
  ProductionOrder as OrderView,
  ProductionRecord as RecordView,
  WorkOrder as WorkOrderView,
} from '@mom/contracts';
import { PermissionDenied } from '@mom/kernel';
import type { CommandContext, Queryable } from '@mom/service-kit';
import { Execution } from '../domain/execution';
import { type Operation } from '../domain/operation';
import type { ProductionOrder } from '../domain/order';
import type { ProductionRecord } from '../domain/record';
import type { WorkOrder } from '../domain/work-order';
import {
  OrderRepository,
  RecordRepository,
  ReferenceRepository,
  SnapshotRepository,
  WorkOrderRepository,
  type MaterialRow,
  type WorkCenterRef,
  type WorkstationRef,
} from '../infrastructure/repositories';

export const PERMISSIONS = {
  ORDER_READ: 'production.order.read',
  ORDER_CREATE: 'production.order.create',
  ORDER_UPDATE: 'production.order.update',
  ORDER_CONFIRM: 'production.order.confirm',
  ORDER_PLAN: 'production.order.plan',
  ORDER_RELEASE: 'production.order.release',
  ORDER_HOLD: 'production.order.hold',
  ORDER_COMPLETE: 'production.order.complete',
  ORDER_CLOSE: 'production.order.close',
  ORDER_CANCEL: 'production.order.cancel',
  WORK_ORDER_READ: 'production.work_order.read',
  WORK_ORDER_MANAGE: 'production.work_order.manage',
  WORK_ORDER_EXECUTE: 'production.work_order.execute',
  WORK_ORDER_COMPLETE: 'production.work_order.complete',
  RECORD_CORRECT: 'production.record.correct',
} as const;

/** Plant-aware permission check against the record's plant. */
export function authorize(ctx: CommandContext, permission: string, siteId: string): void {
  if (!ctx.principal.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}

/**
 * Lock the order row (serialises every execution command of one order), then load
 * its operations, dependency graph and work orders.
 */
export async function loadExecution(tx: Queryable, orderId: string): Promise<Execution> {
  const order = await new OrderRepository(tx).get(orderId, { forUpdate: true });
  return readExecution(tx, order);
}

/** Same without the lock, for reads. */
export async function readExecution(tx: Queryable, order: ProductionOrder): Promise<Execution> {
  const snapshots = new SnapshotRepository(tx);
  // One query at a time: a transaction client cannot run queries concurrently.
  const operations = await snapshots.operations([order.id]);
  const dependencies = await snapshots.dependencies([order.id]);
  const workOrders = await new WorkOrderRepository(tx).byOrders([order.id]);
  return new Execution(order, operations, dependencies, workOrders);
}

/** Save every changed aggregate (header, operations, work orders, new records) and track it. */
export async function saveExecution(
  ctx: CommandContext,
  exec: Execution,
  records: ProductionRecord[] = [],
): Promise<void> {
  await new OrderRepository(ctx.tx).save(exec.order);
  ctx.track(exec.order);
  const snapshots = new SnapshotRepository(ctx.tx);
  for (const op of exec.operations) {
    await snapshots.saveOperation(op);
    ctx.track(op);
  }
  const workOrders = new WorkOrderRepository(ctx.tx);
  for (const wo of exec.workOrders) {
    await workOrders.save(wo);
    ctx.track(wo);
  }
  const recordRepo = new RecordRepository(ctx.tx);
  for (const record of records) {
    await recordRepo.insert(record);
    ctx.track(record);
  }
}

// -- views ---------------------------------------------------------------------------------------
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const q = (d: Decimal) => d.toFixed();

export function orderItem(order: ProductionOrder): ItemSummary {
  return { id: order.itemId, code: order.itemCode, name: order.itemName, base_uom: order.uom };
}

export function orderView(order: ProductionOrder, now: Date): OrderView {
  return {
    id: order.id,
    site_id: order.siteId,
    order_number: order.orderNumber,
    item: orderItem(order),
    uom: order.uom,
    bom: order.bomId
      ? { id: order.bomId, number: order.bomNumber!, revision: order.bomRevision! }
      : null,
    routing: order.routingId
      ? { id: order.routingId, number: order.routingNumber!, revision: order.routingRevision! }
      : null,
    planned_quantity: q(order.plannedQuantity),
    released_quantity: order.releasedQuantity ? q(order.releasedQuantity) : null,
    finished_good_quantity: q(order.finishedGoodQuantity),
    scrap_quantity: q(order.scrapQuantity),
    rework_pending_quantity: q(order.reworkPendingQuantity),
    priority: order.priority,
    status: order.status,
    held_from_status: order.heldFromStatus,
    planned_start_at: iso(order.plannedStartAt),
    planned_end_at: iso(order.plannedEndAt),
    actual_start_at: iso(order.actualStartAt),
    actual_end_at: iso(order.actualEndAt),
    snapshot_at: iso(order.snapshotAt),
    notes: order.notes,
    schedule: order.schedule
      ? {
          schedule_id: order.schedule.scheduleId,
          schedule_number: order.schedule.scheduleNumber,
          version_id: order.schedule.versionId,
          version_no: order.schedule.versionNo,
          start_at: iso(order.schedule.startAt),
          end_at: iso(order.schedule.endAt),
          published_at: order.schedule.publishedAt.toISOString(),
        }
      : null,
    is_delayed: order.isDelayed(now),
    is_behind_schedule: order.isBehindSchedule(now),
    quantity_progress_pct: order.quantityProgressPct,
    allowed_actions: order.allowedActions,
    version: order.version,
    created_at: order.createdAt.toISOString(),
    updated_at: order.updatedAt.toISOString(),
    created_by: order.createdBy,
  };
}

export interface ResourceRefs {
  workCenters: Map<string, WorkCenterRef>;
  workstations: Map<string, WorkstationRef>;
}

export async function resourceRefs(
  db: Queryable,
  workCenterIds: (string | null)[],
  workstationIds: (string | null)[],
): Promise<ResourceRefs> {
  const ref = new ReferenceRepository(db);
  const present = (ids: (string | null)[]) => ids.filter((id): id is string => id !== null);
  return {
    workCenters: await ref.workCenters(present(workCenterIds)),
    workstations: await ref.workstations(present(workstationIds)),
  };
}

function summary(id: string, row: { code: string; name: string; status: string } | undefined) {
  return {
    id,
    code: row?.code ?? '?',
    name: row?.name ?? 'Unknown',
    status: row?.status ?? 'unknown',
  };
}

export function operationView(
  exec: Execution,
  op: Operation,
  refs: ResourceRefs,
  now: Date,
): OrderOperation {
  const allowed: ('complete' | 'skip')[] = [];
  if (!op.isTerminal && ['released', 'in_progress'].includes(exec.order.status)) {
    if (exec.completionProblems(op, true).length === 0) allowed.push('complete');
    if (!op.def.isMandatory && op.processedQuantity.isZero()) allowed.push('skip');
  }
  return {
    id: op.id,
    order_id: op.orderId,
    operation_code: op.code,
    sequence: op.def.sequence,
    name: op.def.name,
    description: op.def.description,
    instructions: op.def.instructions,
    document_id: op.def.documentId,
    work_center: summary(op.def.workCenterId, refs.workCenters.get(op.def.workCenterId)),
    workstation: op.def.workstationId
      ? summary(op.def.workstationId, refs.workstations.get(op.def.workstationId))
      : null,
    setup_minutes: op.def.setupMinutes,
    run_minutes_per_unit: op.def.runMinutesPerUnit,
    planned_duration_minutes: op.def.plannedDurationMinutes,
    is_mandatory: op.def.isMandatory,
    predecessor_ids: exec.predecessors(op).map((p) => p.id),
    status: op.status,
    input_quantity: q(op.inputQuantity),
    processed_quantity: q(op.processedQuantity),
    good_quantity: q(op.goodQuantity),
    scrap_quantity: q(op.scrapQuantity),
    rework_quantity: q(op.reworkQuantity),
    queue_quantity: q(op.queue),
    actual_start_at: iso(op.actualStartAt),
    actual_end_at: iso(op.actualEndAt),
    schedule: op.schedule
      ? {
          start_at: op.schedule.startAt.toISOString(),
          end_at: op.schedule.endAt.toISOString(),
          resource_type: op.schedule.resourceType,
          resource_id: op.schedule.resourceId,
          quantity: op.schedule.quantity ? q(op.schedule.quantity) : null,
        }
      : null,
    is_behind_schedule: op.isBehindSchedule(now),
    allowed_actions: allowed,
    version: op.version,
  };
}

export function workOrderView(
  wo: WorkOrder,
  order: ProductionOrder,
  op: Operation,
  refs: ResourceRefs,
  now: Date,
): WorkOrderView {
  return {
    id: wo.id,
    site_id: wo.siteId,
    order_id: order.id,
    order_number: order.orderNumber,
    order_status: order.status,
    item: orderItem(order),
    uom: order.uom,
    operation_id: op.id,
    operation_code: op.code,
    operation_name: op.def.name,
    operation_status: op.status,
    work_order_number: wo.workOrderNumber,
    work_center: summary(wo.workCenterId, refs.workCenters.get(wo.workCenterId)),
    workstation: wo.workstationId
      ? summary(wo.workstationId, refs.workstations.get(wo.workstationId))
      : null,
    planned_quantity: q(wo.plannedQuantity),
    processed_quantity: q(wo.processedQuantity),
    good_quantity: q(wo.goodQuantity),
    scrap_quantity: q(wo.scrapQuantity),
    rework_quantity: q(wo.reworkQuantity),
    remaining_quantity: q(wo.remaining),
    available_quantity: q(op.queue),
    operation_rework_quantity: q(op.reworkQuantity),
    status: wo.status,
    held_from_status: wo.heldFromStatus,
    planned_start_at: iso(wo.plannedStartAt),
    planned_end_at: iso(wo.plannedEndAt),
    actual_start_at: iso(wo.actualStartAt),
    actual_end_at: iso(wo.actualEndAt),
    planned_dates_source: wo.plannedDatesSource,
    is_delayed: wo.isDelayed(now),
    priority: order.priority,
    notes: wo.notes,
    instructions: op.def.instructions,
    allowed_actions: wo.allowedActions,
    version: wo.version,
    created_at: wo.createdAt.toISOString(),
    updated_at: wo.updatedAt.toISOString(),
  };
}

/** Views of work orders loaded in bulk (queue screens): orders, operations, resources. */
export async function workOrderViews(
  db: Queryable,
  workOrders: WorkOrder[],
  now: Date,
): Promise<WorkOrderView[]> {
  const orderIds = [...new Set(workOrders.map((w) => w.orderId))];
  const orders = await new OrderRepository(db).byIds(orderIds);
  const operations = new Map(
    (await new SnapshotRepository(db).operations(orderIds)).map((o) => [o.id, o]),
  );
  const refs = await resourceRefs(
    db,
    workOrders.map((w) => w.workCenterId),
    workOrders.map((w) => w.workstationId),
  );
  return workOrders.map((w) =>
    workOrderView(w, orders.get(w.orderId)!, operations.get(w.operationId)!, refs, now),
  );
}

export function recordView(
  record: ProductionRecord,
  order: ProductionOrder,
  op: { id: string; code: string },
  wo: WorkOrder,
  refs: ResourceRefs,
  reversedBy: string | null,
): RecordView {
  const r = record.s;
  return {
    id: record.id,
    site_id: r.siteId,
    record_type: r.recordType,
    order_id: r.orderId,
    order_number: order.orderNumber,
    operation_id: op.id,
    operation_code: op.code,
    work_order_id: wo.id,
    work_order_number: wo.workOrderNumber,
    workstation: r.workstationId
      ? summary(r.workstationId, refs.workstations.get(r.workstationId))
      : null,
    good_quantity: q(r.goodQuantity),
    scrap_quantity: q(r.scrapQuantity),
    rework_quantity: q(r.reworkQuantity),
    scrap_reason: r.scrapReason,
    occurred_at: r.occurredAt.toISOString(),
    recorded_at: r.recordedAt.toISOString(),
    recorded_by: r.recordedBy,
    notes: r.notes,
    reverses_record_id: r.reversesRecordId,
    reversed_by_record_id: reversedBy,
  };
}

export async function recordViews(
  db: Queryable,
  records: ProductionRecord[],
): Promise<RecordView[]> {
  const orderIds = [...new Set(records.map((r) => r.s.orderId))];
  const orders = await new OrderRepository(db).byIds(orderIds);
  const operations = new Map(
    (await new SnapshotRepository(db).operations(orderIds)).map((o) => [o.id, o]),
  );
  const workOrders = new Map(
    (await new WorkOrderRepository(db).byOrders(orderIds)).map((w) => [w.id, w]),
  );
  const refs = await resourceRefs(
    db,
    [],
    records.map((r) => r.s.workstationId),
  );
  const reversals = await new RecordRepository(db).reversals(records.map((r) => r.id));
  return records.map((r) =>
    recordView(
      r,
      orders.get(r.s.orderId)!,
      operations.get(r.s.operationId)!,
      workOrders.get(r.s.workOrderId)!,
      refs,
      reversals.get(r.id) ?? null,
    ),
  );
}

export function materialView(
  m: MaterialRow,
  items: Map<string, { itemType: string }>,
): OrderMaterial {
  return {
    id: m.id,
    line_no: m.lineNo,
    item: {
      id: m.itemId,
      code: m.itemCode,
      name: m.itemName,
      base_uom: m.uom,
      ...(items.get(m.itemId)
        ? { item_type: items.get(m.itemId)!.itemType as ItemSummary['item_type'] }
        : {}),
    },
    uom: m.uom,
    quantity_per: new Decimal(m.quantityPer).toFixed(),
    scrap_percentage: new Decimal(m.scrapPercentage).toFixed(),
    required_quantity: new Decimal(m.requiredQuantity).toFixed(),
    is_optional: m.isOptional,
    consume_at_operation_id: m.consumeAtOperationId,
    consume_at_operation_code: m.consumeAtOperationCode,
    issue_method: m.issueMethod,
    procurement: m.procurement,
    phantom_path: m.phantomPath,
    alternatives: m.alternatives,
  };
}
