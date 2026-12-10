/**
 * production-service repositories. Tenant and plant isolation come from RLS on the
 * transaction (tenant_isolation + site_scope). Aggregates are saved with a version
 * guard; snapshot rows and records are insert-only.
 */
import Decimal from 'decimal.js';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { OrderStatus, WorkOrderStatus } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import type { Dependency } from '../domain/execution';
import { Operation } from '../domain/operation';
import { ProductionOrder } from '../domain/order';
import { ProductionRecord } from '../domain/record';
import { WorkOrder } from '../domain/work-order';
import {
  bomRefTable,
  dependencyTable,
  itemRefTable,
  materialTable,
  numberSequenceTable,
  operationTable,
  productionOrderTable,
  recordTable,
  routingRefTable,
  siteRefTable,
  workCenterRefTable,
  workOrderTable,
  workstationRefTable,
} from './tables';

const d = (value: string) => new Decimal(value);
const dn = (value: string | null) => (value === null ? null : new Decimal(value));
const s = (value: Decimal) => value.toFixed();
const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');
const conflict = () =>
  new VersionConflict('The record was modified concurrently; reload and retry');

/** Version-guarded save of aggregates that changed (or are new). */
const changed = (a: { isNew: boolean; version: number; persistedVersion: number }) =>
  a.isNew || a.version !== a.persistedVersion;

// -- reference data ----------------------------------------------------------------------------
export type BomRef = typeof bomRefTable.$inferSelect;
export type RoutingRef = typeof routingRefTable.$inferSelect;
export type ItemRef = typeof itemRefTable.$inferSelect;
export type WorkCenterRef = typeof workCenterRefTable.$inferSelect;
export type WorkstationRef = typeof workstationRefTable.$inferSelect;

export class ReferenceRepository {
  constructor(private readonly db: Queryable) {}

  async site(id: string) {
    const [row] = await this.db.select().from(siteRefTable).where(eq(siteRefTable.id, id)).limit(1);
    return row ?? null;
  }

  async item(id: string): Promise<ItemRef | null> {
    return (await this.items([id])).get(id) ?? null;
  }

  async items(ids: readonly string[]): Promise<Map<string, ItemRef>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(itemRefTable)
      .where(inArray(itemRefTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async workCenters(ids: readonly string[]): Promise<Map<string, WorkCenterRef>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(workCenterRefTable)
      .where(inArray(workCenterRefTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async workstations(ids: readonly string[]): Promise<Map<string, WorkstationRef>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(workstationRefTable)
      .where(inArray(workstationRefTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async bom(id: string): Promise<BomRef | null> {
    const [row] = await this.db.select().from(bomRefTable).where(eq(bomRefTable.id, id)).limit(1);
    return row ?? null;
  }

  async routing(id: string): Promise<RoutingRef | null> {
    const [row] = await this.db
      .select()
      .from(routingRefTable)
      .where(eq(routingRefTable.id, id))
      .limit(1);
    return row ?? null;
  }

  /** Active, effective revision for the plant (plant-specific preferred over all-plants). */
  async effectiveBom(
    itemId: string,
    siteId: string,
    day: string,
    bomType?: 'production' | 'phantom',
  ): Promise<BomRef | null> {
    const t = bomRefTable;
    const [row] = await this.db
      .select()
      .from(t)
      .where(
        and(
          eq(t.itemId, itemId),
          eq(t.status, 'active'),
          or(eq(t.siteId, siteId), isNull(t.siteId)),
          bomType ? eq(t.bomType, bomType) : undefined,
          sql`(${t.effectiveFrom} IS NULL OR ${t.effectiveFrom} <= ${day}::date)`,
          sql`(${t.effectiveTo} IS NULL OR ${t.effectiveTo} >= ${day}::date)`,
        ),
      )
      .orderBy(sql`${t.siteId} NULLS LAST`, desc(t.revision))
      .limit(1);
    return row ?? null;
  }

  async effectiveRouting(itemId: string, siteId: string, day: string): Promise<RoutingRef | null> {
    const t = routingRefTable;
    const [row] = await this.db
      .select()
      .from(t)
      .where(
        and(
          eq(t.itemId, itemId),
          eq(t.status, 'active'),
          or(eq(t.siteId, siteId), isNull(t.siteId)),
          sql`(${t.effectiveFrom} IS NULL OR ${t.effectiveFrom} <= ${day}::date)`,
          sql`(${t.effectiveTo} IS NULL OR ${t.effectiveTo} >= ${day}::date)`,
        ),
      )
      .orderBy(sql`${t.siteId} NULLS LAST`, desc(t.revision))
      .limit(1);
    return row ?? null;
  }
}

/** Gap-free per-organization counters (row-locked by the upsert until commit). */
export class NumberSequenceRepository {
  constructor(private readonly db: Queryable) {}

  async next(tenantId: string, key: string): Promise<number> {
    const [row] = await this.db
      .insert(numberSequenceTable)
      .values({ tenantId, sequenceKey: key, nextValue: 1 })
      .onConflictDoUpdate({
        target: [numberSequenceTable.tenantId, numberSequenceTable.sequenceKey],
        set: { nextValue: sql`${numberSequenceTable.nextValue} + 1` },
      })
      .returning({ value: numberSequenceTable.nextValue });
    return Number(row!.value);
  }
}

// -- orders ------------------------------------------------------------------------------------
type OrderRow = typeof productionOrderTable.$inferSelect;

function toOrder(r: OrderRow): ProductionOrder {
  return ProductionOrder.rehydrate({
    ...r,
    schedule:
      r.scheduleId && r.scheduleVersionId && r.schedulePublishedAt
        ? {
            scheduleId: r.scheduleId,
            scheduleNumber: r.scheduleNumber ?? '',
            versionId: r.scheduleVersionId,
            versionNo: r.scheduleVersionNo ?? 0,
            startAt: r.scheduledStartAt,
            endAt: r.scheduledEndAt,
            publishedAt: r.schedulePublishedAt,
          }
        : null,
    plannedQuantity: d(r.plannedQuantity),
    releasedQuantity: dn(r.releasedQuantity),
    finishedGoodQuantity: d(r.finishedGoodQuantity),
    scrapQuantity: d(r.scrapQuantity),
    reworkPendingQuantity: d(r.reworkPendingQuantity),
  });
}

export interface OrderListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  statuses?: OrderStatus[];
  itemId?: string;
  q?: string;
  delayedAt?: Date;
}

export class OrderRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<ProductionOrder> {
    const query = this.db
      .select()
      .from(productionOrderTable)
      .where(eq(productionOrderTable.id, id))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Production order ${id} not found`, { code: 'ORDER_NOT_FOUND' });
    return toOrder(row);
  }

  async byIds(ids: readonly string[]): Promise<Map<string, ProductionOrder>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(productionOrderTable)
      .where(inArray(productionOrderTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, toOrder(r)]));
  }

  async list(options: OrderListOptions): Promise<ProductionOrder[]> {
    const t = productionOrderTable;
    const filters: (SQL | undefined)[] = [];
    if (options.after) filters.push(gt(t.id, options.after));
    if (options.siteId) filters.push(eq(t.siteId, options.siteId));
    if (options.statuses?.length) filters.push(inArray(t.status, options.statuses));
    if (options.itemId) filters.push(eq(t.itemId, options.itemId));
    if (options.delayedAt) {
      filters.push(lt(t.plannedEndAt, options.delayedAt));
      filters.push(sql`${t.status} NOT IN ('completed', 'closed', 'cancelled', 'rejected')`);
    }
    const q = options.q?.trim();
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      filters.push(
        or(ilike(t.orderNumber, pattern), ilike(t.itemCode, pattern), ilike(t.itemName, pattern)),
      );
    }
    const rows = await this.db
      .select()
      .from(t)
      .where(and(...filters))
      .orderBy(asc(t.id))
      .limit(options.limit);
    return rows.map(toOrder);
  }

  async countByStatus(): Promise<Record<string, number>> {
    const rows = await this.db
      .select({ status: productionOrderTable.status, n: count() })
      .from(productionOrderTable)
      .groupBy(productionOrderTable.status);
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  async save(order: ProductionOrder): Promise<void> {
    if (!changed(order)) return;
    const values = {
      bomId: order.bomId,
      bomNumber: order.bomNumber,
      bomRevision: order.bomRevision,
      routingId: order.routingId,
      routingNumber: order.routingNumber,
      routingRevision: order.routingRevision,
      plannedQuantity: s(order.plannedQuantity),
      releasedQuantity: order.releasedQuantity ? s(order.releasedQuantity) : null,
      finishedGoodQuantity: s(order.finishedGoodQuantity),
      scrapQuantity: s(order.scrapQuantity),
      reworkPendingQuantity: s(order.reworkPendingQuantity),
      priority: order.priority,
      status: order.status,
      heldFromStatus: order.heldFromStatus,
      plannedStartAt: order.plannedStartAt,
      plannedEndAt: order.plannedEndAt,
      actualStartAt: order.actualStartAt,
      actualEndAt: order.actualEndAt,
      snapshotAt: order.snapshotAt,
      notes: order.notes,
      version: order.version,
      updatedAt: order.updatedAt,
      updatedBy: order.updatedBy,
    };
    if (order.isNew) {
      await this.db.insert(productionOrderTable).values({
        ...values,
        id: order.id,
        tenantId: order.tenantId,
        siteId: order.siteId,
        orderNumber: order.orderNumber,
        itemId: order.itemId,
        itemCode: order.itemCode,
        itemName: order.itemName,
        uom: order.uom,
        createdAt: order.createdAt,
        createdBy: order.createdBy,
      });
    } else {
      const updated = await this.db
        .update(productionOrderTable)
        .set(values)
        .where(
          and(
            eq(productionOrderTable.id, order.id),
            eq(productionOrderTable.version, order.persistedVersion),
          ),
        )
        .returning({ id: productionOrderTable.id });
      if (updated.length === 0) throw conflict();
    }
    order.markPersisted();
  }
}

// -- operations, dependencies, materials -------------------------------------------------------
type OperationRow = typeof operationTable.$inferSelect;

function toOperation(r: OperationRow): Operation {
  return Operation.rehydrate({
    ...r,
    schedule:
      r.scheduledStartAt && r.scheduledEndAt
        ? {
            startAt: r.scheduledStartAt,
            endAt: r.scheduledEndAt,
            resourceType: r.scheduledResourceType,
            resourceId: r.scheduledResourceId,
            quantity: dn(r.scheduledQuantity),
          }
        : null,
    setupMinutes: d(r.setupMinutes).toFixed(),
    runMinutesPerUnit: d(r.runMinutesPerUnit).toFixed(),
    plannedDurationMinutes: d(r.plannedDurationMinutes).toFixed(),
    inputQuantity: d(r.inputQuantity),
    processedQuantity: d(r.processedQuantity),
    goodQuantity: d(r.goodQuantity),
    scrapQuantity: d(r.scrapQuantity),
    reworkQuantity: d(r.reworkQuantity),
  });
}

export type MaterialRow = typeof materialTable.$inferSelect;

export class SnapshotRepository {
  constructor(private readonly db: Queryable) {}

  async operations(orderIds: readonly string[]): Promise<Operation[]> {
    if (orderIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(operationTable)
      .where(inArray(operationTable.orderId, [...orderIds]))
      .orderBy(asc(operationTable.sequence));
    return rows.map(toOperation);
  }

  async operation(id: string): Promise<Operation> {
    const [row] = await this.db
      .select()
      .from(operationTable)
      .where(eq(operationTable.id, id))
      .limit(1);
    if (!row) throw new NotFound(`Operation ${id} not found`, { code: 'OPERATION_NOT_FOUND' });
    return toOperation(row);
  }

  async dependencies(orderIds: readonly string[]): Promise<(Dependency & { orderId: string })[]> {
    if (orderIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(dependencyTable)
      .where(inArray(dependencyTable.orderId, [...orderIds]));
    return rows.map((r) => ({
      orderId: r.orderId,
      predecessorId: r.predecessorId,
      successorId: r.successorId,
    }));
  }

  async materials(orderId: string): Promise<MaterialRow[]> {
    return this.db
      .select()
      .from(materialTable)
      .where(eq(materialTable.orderId, orderId))
      .orderBy(asc(materialTable.lineNo));
  }

  /** Insert the confirm snapshot (the order row must still be draft: trigger). */
  async insert(
    order: ProductionOrder,
    operations: Operation[],
    dependencies: Dependency[],
    materials: Omit<MaterialRow, 'tenantId' | 'siteId' | 'orderId'>[],
  ): Promise<void> {
    for (const op of operations) await this.saveOperation(op);
    if (dependencies.length > 0) {
      await this.db.insert(dependencyTable).values(
        dependencies.map((e) => ({
          tenantId: order.tenantId,
          siteId: order.siteId,
          orderId: order.id,
          ...e,
        })),
      );
    }
    if (materials.length > 0) {
      await this.db.insert(materialTable).values(
        materials.map((m) => ({
          ...m,
          tenantId: order.tenantId,
          siteId: order.siteId,
          orderId: order.id,
        })),
      );
    }
  }

  /** Remove the snapshot (the order row must be draft again: trigger). */
  async delete(orderId: string): Promise<void> {
    await this.db.delete(materialTable).where(eq(materialTable.orderId, orderId));
    await this.db.delete(dependencyTable).where(eq(dependencyTable.orderId, orderId));
    await this.db.delete(operationTable).where(eq(operationTable.orderId, orderId));
  }

  async saveOperation(op: Operation): Promise<void> {
    if (!changed(op)) return;
    const values = {
      status: op.status,
      inputQuantity: s(op.inputQuantity),
      processedQuantity: s(op.processedQuantity),
      goodQuantity: s(op.goodQuantity),
      scrapQuantity: s(op.scrapQuantity),
      reworkQuantity: s(op.reworkQuantity),
      actualStartAt: op.actualStartAt,
      actualEndAt: op.actualEndAt,
      version: op.version,
      updatedAt: op.updatedAt,
    };
    if (op.isNew) {
      await this.db.insert(operationTable).values({
        ...values,
        ...op.def,
        id: op.id,
        tenantId: op.tenantId,
        siteId: op.siteId,
        orderId: op.orderId,
        createdAt: op.createdAt,
      });
    } else {
      const updated = await this.db
        .update(operationTable)
        .set(values)
        .where(and(eq(operationTable.id, op.id), eq(operationTable.version, op.persistedVersion)))
        .returning({ id: operationTable.id });
      if (updated.length === 0) throw conflict();
    }
    op.markPersisted();
  }
}

// -- work orders -------------------------------------------------------------------------------
type WorkOrderRow = typeof workOrderTable.$inferSelect;

function toWorkOrder(r: WorkOrderRow): WorkOrder {
  return WorkOrder.rehydrate({
    ...r,
    plannedQuantity: d(r.plannedQuantity),
    processedQuantity: d(r.processedQuantity),
    goodQuantity: d(r.goodQuantity),
    scrapQuantity: d(r.scrapQuantity),
    reworkQuantity: d(r.reworkQuantity),
  });
}

export interface WorkOrderListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  orderId?: string;
  workCenterId?: string;
  workstationId?: string;
  statuses?: WorkOrderStatus[];
}

export class WorkOrderRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string): Promise<WorkOrder> {
    const [row] = await this.db
      .select()
      .from(workOrderTable)
      .where(eq(workOrderTable.id, id))
      .limit(1);
    if (!row) throw new NotFound(`Work order ${id} not found`, { code: 'WORK_ORDER_NOT_FOUND' });
    return toWorkOrder(row);
  }

  async byOrders(orderIds: readonly string[]): Promise<WorkOrder[]> {
    if (orderIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(workOrderTable)
      .where(inArray(workOrderTable.orderId, [...orderIds]))
      .orderBy(asc(workOrderTable.id));
    return rows.map(toWorkOrder);
  }

  async list(options: WorkOrderListOptions): Promise<WorkOrder[]> {
    const t = workOrderTable;
    const filters: SQL[] = [];
    if (options.after) filters.push(gt(t.id, options.after));
    if (options.siteId) filters.push(eq(t.siteId, options.siteId));
    if (options.orderId) filters.push(eq(t.orderId, options.orderId));
    if (options.workCenterId) filters.push(eq(t.workCenterId, options.workCenterId));
    if (options.workstationId) filters.push(eq(t.workstationId, options.workstationId));
    if (options.statuses?.length) filters.push(inArray(t.status, options.statuses));
    const rows = await this.db
      .select()
      .from(t)
      .where(and(...filters))
      .orderBy(asc(t.id))
      .limit(options.limit);
    return rows.map(toWorkOrder);
  }

  async countByStatus(): Promise<Record<string, number>> {
    const rows = await this.db
      .select({ status: workOrderTable.status, n: count() })
      .from(workOrderTable)
      .groupBy(workOrderTable.status);
    return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  }

  async save(wo: WorkOrder): Promise<void> {
    if (!changed(wo)) return;
    const values = {
      workstationId: wo.workstationId,
      plannedQuantity: s(wo.plannedQuantity),
      processedQuantity: s(wo.processedQuantity),
      goodQuantity: s(wo.goodQuantity),
      scrapQuantity: s(wo.scrapQuantity),
      reworkQuantity: s(wo.reworkQuantity),
      status: wo.status,
      heldFromStatus: wo.heldFromStatus,
      plannedStartAt: wo.plannedStartAt,
      plannedEndAt: wo.plannedEndAt,
      actualStartAt: wo.actualStartAt,
      actualEndAt: wo.actualEndAt,
      assignedBy: wo.assignedBy,
      assignedAt: wo.assignedAt,
      notes: wo.notes,
      plannedDatesSource: wo.plannedDatesSource,
      version: wo.version,
      updatedAt: wo.updatedAt,
      updatedBy: wo.updatedBy,
    };
    if (wo.isNew) {
      await this.db.insert(workOrderTable).values({
        ...values,
        id: wo.id,
        tenantId: wo.tenantId,
        siteId: wo.siteId,
        orderId: wo.orderId,
        operationId: wo.operationId,
        workOrderNumber: wo.workOrderNumber,
        workCenterId: wo.workCenterId,
        createdAt: wo.createdAt,
        createdBy: wo.createdBy,
      });
    } else {
      const updated = await this.db
        .update(workOrderTable)
        .set(values)
        .where(and(eq(workOrderTable.id, wo.id), eq(workOrderTable.version, wo.persistedVersion)))
        .returning({ id: workOrderTable.id });
      if (updated.length === 0) throw conflict();
    }
    wo.markPersisted();
  }
}

// -- records -----------------------------------------------------------------------------------
type RecordRow = typeof recordTable.$inferSelect;

function toRecord(r: RecordRow): ProductionRecord {
  return ProductionRecord.rehydrate({
    ...r,
    goodQuantity: d(r.goodQuantity),
    scrapQuantity: d(r.scrapQuantity),
    reworkQuantity: d(r.reworkQuantity),
  });
}

export interface RecordListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  orderId?: string;
  workOrderId?: string;
  workstationId?: string;
}

export class RecordRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string): Promise<ProductionRecord> {
    const [row] = await this.db.select().from(recordTable).where(eq(recordTable.id, id)).limit(1);
    if (!row) throw new NotFound(`Production record ${id} not found`, { code: 'RECORD_NOT_FOUND' });
    return toRecord(row);
  }

  async list(options: RecordListOptions): Promise<ProductionRecord[]> {
    const t = recordTable;
    const filters: SQL[] = [];
    if (options.after) filters.push(gt(t.id, options.after));
    if (options.siteId) filters.push(eq(t.siteId, options.siteId));
    if (options.orderId) filters.push(eq(t.orderId, options.orderId));
    if (options.workOrderId) filters.push(eq(t.workOrderId, options.workOrderId));
    if (options.workstationId) filters.push(eq(t.workstationId, options.workstationId));
    const rows = await this.db
      .select()
      .from(t)
      .where(and(...filters))
      .orderBy(asc(t.id))
      .limit(options.limit);
    return rows.map(toRecord);
  }

  /** id of the reversal of each record (when reversed). */
  async reversals(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: recordTable.id, reverses: recordTable.reversesRecordId })
      .from(recordTable)
      .where(inArray(recordTable.reversesRecordId, [...ids]));
    return new Map(rows.map((r) => [r.reverses!, r.id]));
  }

  async countForOrder(orderId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(recordTable)
      .where(eq(recordTable.orderId, orderId));
    return Number(row?.n ?? 0);
  }

  async insert(record: ProductionRecord): Promise<void> {
    const r = record.s;
    await this.db.insert(recordTable).values({
      ...r,
      goodQuantity: s(r.goodQuantity),
      scrapQuantity: s(r.scrapQuantity),
      reworkQuantity: s(r.reworkQuantity),
    });
    record.markPersisted();
  }
}
