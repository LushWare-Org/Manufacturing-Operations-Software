/**
 * Projection of planning's published schedule onto production orders and operations
 * (docs/DEV_SECTIONS/I-planning-scheduling.md §11 M12).
 *
 * Planning owns the schedule, production owns the order. A published version therefore
 * never touches production's own planned dates: it fills the separate `schedule_*` /
 * `scheduled_*` columns, which only this handler writes and which do not change the
 * order's version (users editing the order are not interrupted by a re-plan).
 *
 * Ordering: an event applies to an order only when it is newer than what the order holds
 * (by publish time, or a later version of the same schedule). Redelivered and late events
 * are therefore no-ops, even when an order moves from one schedule to another.
 *
 * - Orders in the event get its window (first start, last end) and their operations' slots.
 *   Operations of such an order that the version leaves out are cleared unless they have
 *   already started (a started or finished operation keeps the slot it ran in).
 * - Orders this schedule held before but the new version leaves out lose their schedule.
 * - A released schedule (archived or cancelled) is removed from every order that still holds
 *   it; an order that has moved to a schedule published later keeps that one. Events of one
 *   schedule share a partition key, so a release is never overtaken by that schedule's own
 *   earlier publication.
 * - Work orders of affected orders that have not started and whose dates no user set follow
 *   their operation's slot, or go back to the order's dates when the operation has none
 *   (`planned_dates_source`). They change through the domain, so their `updated` event and
 *   state snapshot reach the outbox as for any edit.
 */
import {
  ScheduleReleasedData,
  SchedulePublishedData,
  type CloudEvent,
  type OperationStatus,
} from '@mom/contracts';
import { appendAggregates, type Actor, type Database, type Tx } from '@mom/service-kit';
import type { AggregateRoot } from '@mom/kernel';
import { and, eq, inArray, isNull, lt, lte, notInArray, or, type SQL } from 'drizzle-orm';
import {
  OrderRepository,
  SnapshotRepository,
  WorkOrderRepository,
} from '../infrastructure/repositories';
import { operationTable, productionOrderTable } from '../infrastructure/tables';

const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
const PLANNING_ACTOR: Actor = {
  type: 'system',
  id: SYSTEM_USER,
  name: 'planning-schedule',
  onbehalfof: null,
};

type ScheduledOp = SchedulePublishedData['operations'][number];

const NOT_STARTED: OperationStatus[] = ['pending', 'ready'];

const CLEARED_OPERATION = {
  scheduledStartAt: null,
  scheduledEndAt: null,
  scheduledResourceType: null,
  scheduledResourceId: null,
  scheduledQuantity: null,
};

const CLEARED_ORDER = {
  scheduleId: null,
  scheduleNumber: null,
  scheduleVersionId: null,
  scheduleVersionNo: null,
  scheduledStartAt: null,
  scheduledEndAt: null,
  schedulePublishedAt: null,
};

export async function applyPublishedSchedule(
  event: CloudEvent,
  tx: Tx,
  db: Database,
): Promise<void> {
  const affected = await projectPublished(event, tx);
  await syncWorkOrders(event, tx, db, affected);
}

/** The schedule was archived or cancelled: orders that still hold it lose it. */
export async function releaseSchedule(event: CloudEvent, tx: Tx, db: Database): Promise<void> {
  const data = ScheduleReleasedData.parse(event.data);
  const o = productionOrderTable;
  const affected = await clear(
    tx,
    and(
      eq(o.scheduleId, data.schedule_id),
      lte(o.schedulePublishedAt, new Date(event.time)),
    ) as SQL,
  );
  await syncWorkOrders(event, tx, db, affected);
}

/** Update orders and operations; returns the orders whose schedule changed. */
async function projectPublished(event: CloudEvent, tx: Tx): Promise<string[]> {
  const data = SchedulePublishedData.parse(event.data);
  const publishedAt = new Date(event.time);
  const o = productionOrderTable;
  // The event is newer than what the order holds.
  const newer = or(
    isNull(o.schedulePublishedAt),
    lt(o.schedulePublishedAt, publishedAt),
    and(eq(o.scheduleId, data.schedule_id), lt(o.scheduleVersionNo, data.version_no)),
  ) as SQL;

  const byOrder = new Map<string, ScheduledOp[]>();
  for (const op of data.operations) {
    const list = byOrder.get(op.production_order_id) ?? [];
    list.push(op);
    byOrder.set(op.production_order_id, list);
  }

  const affected: string[] = [];
  for (const [orderId, ops] of byOrder) {
    const starts = ops.map((op) => new Date(op.start_at).getTime());
    const ends = ops.map((op) => new Date(op.end_at).getTime());
    const updated = await tx
      .update(o)
      .set({
        scheduleId: data.schedule_id,
        scheduleNumber: data.schedule_number,
        scheduleVersionId: data.version_id,
        scheduleVersionNo: data.version_no,
        scheduledStartAt: new Date(Math.min(...starts)),
        scheduledEndAt: new Date(Math.max(...ends)),
        schedulePublishedAt: publishedAt,
      })
      .where(and(eq(o.id, orderId), newer))
      .returning({ id: o.id });
    // Unknown order (not yet projected here) or an older event: nothing to do.
    if (updated.length === 0) continue;
    affected.push(orderId);

    await tx
      .update(operationTable)
      .set(CLEARED_OPERATION)
      .where(and(eq(operationTable.orderId, orderId), inArray(operationTable.status, NOT_STARTED)));
    for (const op of ops) {
      await tx
        .update(operationTable)
        .set({
          scheduledStartAt: new Date(op.start_at),
          scheduledEndAt: new Date(op.end_at),
          scheduledResourceType: op.resource_type,
          scheduledResourceId: op.resource_id,
          scheduledQuantity: op.quantity,
        })
        .where(
          and(
            eq(operationTable.orderId, orderId),
            op.operation_code
              ? eq(operationTable.operationCode, op.operation_code)
              : eq(operationTable.sequence, op.sequence),
          ),
        );
    }
  }

  // Orders this schedule placed before that the new version no longer contains.
  const kept = [...byOrder.keys()];
  const dropped = await clear(
    tx,
    and(
      eq(o.scheduleId, data.schedule_id),
      lt(o.scheduleVersionNo, data.version_no),
      kept.length > 0 ? notInArray(o.id, kept) : undefined,
    ) as SQL,
  );
  return [...affected, ...dropped];
}

/** Work orders of the orders follow their operations' slots (or the order's dates). */
async function syncWorkOrders(
  event: CloudEvent,
  tx: Tx,
  db: Database,
  orderIds: string[],
): Promise<void> {
  if (orderIds.length === 0) return;
  const now = new Date();
  const orders = new OrderRepository(tx);
  const operations = new Map(
    (await new SnapshotRepository(tx).operations(orderIds)).map((op) => [op.id, op]),
  );
  const repo = new WorkOrderRepository(tx);
  const changed: AggregateRoot[] = [];
  for (const orderId of orderIds) {
    const order = await orders.get(orderId);
    for (const wo of await repo.byOrders([orderId])) {
      const slot = operations.get(wo.operationId)?.schedule;
      const moved = slot
        ? wo.followSchedule(slot.startAt, slot.endAt, now)
        : wo.followOrder(order.plannedStartAt, order.plannedEndAt, now);
      if (!moved) continue;
      await repo.save(wo);
      changed.push(wo);
    }
  }
  await appendAggregates(
    tx,
    db.platform,
    changed,
    {
      tenantId: event.tenantid,
      actor: PLANNING_ACTOR,
      actorId: SYSTEM_USER,
      correlationId: event.correlationid,
    },
    now,
  );
}

/** Remove the schedule from the matching orders and from their operations not yet started. */
async function clear(tx: Tx, where: SQL): Promise<string[]> {
  const dropped = await tx
    .update(productionOrderTable)
    .set(CLEARED_ORDER)
    .where(where)
    .returning({ id: productionOrderTable.id });
  if (dropped.length === 0) return [];
  await tx
    .update(operationTable)
    .set(CLEARED_OPERATION)
    .where(
      and(
        inArray(
          operationTable.orderId,
          dropped.map((d) => d.id),
        ),
        inArray(operationTable.status, NOT_STARTED),
      ),
    );
  return dropped.map((d) => d.id);
}
