/**
 * Event consumers of quality-service (plan §8.2). Every handler is idempotent: projections are
 * version- or time-guarded upserts, automatic inspections are keyed by `source_key`
 * (`receipt:{movement}:{lot}`, `operation:{id}`, `order:{id}:final`), instruction outcomes are
 * keyed by the instruction (= decision) id, and the inbox drops redeliveries.
 *
 * Consumed:
 *   mom.organization.site.state.v1                      → site_ref
 *   mom.product_definition.item.state.v1                → item_ref
 *   mom.resources.machine.state.v1                      → machine_ref
 *   mom.workforce.employee.state.v1                     → employee_ref
 *   mom.production.production_order.state.v1           → production_order_ref; completed → final inspection
 *   mom.production.operation.completed.v1              → in-process inspection
 *   mom.inventory.lot.created.v1 / status_changed.v1    → lot_ref; divergence detection
 *   mom.inventory.stock.received.v1                     → batch awaiting inspection + incoming inspection
 *   mom.inventory.lot.quality_instruction_processed.v1  → instruction outcome
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  EmployeeStateData,
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  ItemStateData,
  MACHINE_EVENTS,
  MACHINE_TOPICS,
  MachineStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  QualityInstructionProcessedData,
  SiteStateData,
  StockStatus,
  WORKFORCE_TOPICS,
  WORKFLOW_OUTCOME_EVENTS,
  WORKFLOW_TOPICS,
  WorkflowOutcomeData,
  type CloudEvent,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  upsertReference,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Queryable,
  type Tx,
} from '@mom/service-kit';
import { applyWorkflowOutcome } from './application/approvals';
import { applyInstructionOutcome, ensureBatch, lotStatusChanged } from './application/batches';
import { findItems, findLots, loadPolicy, type LotRow } from './application/common';
import { OutboxSink, systemEnv, type Env } from './application/events';
import { createInspection } from './application/inspections';
import { resolvePlan } from './application/plans';
import { one, rows } from './infrastructure/sql';
import {
  employeeRefTable,
  itemRefTable,
  machineRefTable,
  productionOrderRefTable,
  siteRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'quality.reference-data';
export const PRODUCTION_CONSUMER = 'quality.production';
export const INVENTORY_CONSUMER = 'quality.inventory';
/** Approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J §13.1). */
export const WORKFLOW_OUTCOME_CONSUMER = 'quality.workflow-outcomes';

export const workflowOutcomeHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    react(db, event, tx, async (env) => {
      const d = WorkflowOutcomeData.safeParse(event.data);
      if (d.success) await applyWorkflowOutcome(env, d.data);
    });

/** Run a reaction in the event's transaction with a system environment; flush its events. */
async function react(db: Database, event: CloudEvent, tx: Tx, fn: (env: Env) => Promise<void>) {
  const now = new Date();
  const outbox = new OutboxSink();
  await fn(systemEnv(tx, event.tenantid, now, outbox.sink));
  await outbox.flush(tx, db, { tenantId: event.tenantid, correlationId: event.correlationid }, now);
}

// -- reference data ------------------------------------------------------------------------------
export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export const itemRefHandler = referenceHandler(itemRefTable, (data) => {
  const item = ItemStateData.parse(data);
  return {
    code: item.code,
    name: item.name,
    itemType: item.item_type,
    baseUom: item.base_uom.toUpperCase(),
    tracking: item.tracking,
    status: item.status,
  };
});

export const machineRefHandler = referenceHandler(machineRefTable, (data) => {
  const m = MachineStateData.parse(data);
  return {
    siteId: m.site_id,
    machineCode: m.machine_code,
    name: m.name,
    categoryId: m.category_id,
    workCenterId: m.work_center_id,
    lifecycleStatus: m.lifecycle_status,
  };
});

export const employeeRefHandler = referenceHandler(employeeRefTable, (data) => {
  const e = EmployeeStateData.parse(data);
  return {
    employeeNumber: e.employee_number,
    displayName: e.display_name,
    employmentStatus: e.employment_status,
    primarySiteId: e.primary_site_id,
    siteIds: e.site_ids,
    userId: e.user_id,
  };
});

const orderFields = (o: ProductionOrderStateData) => ({
  siteId: o.site_id,
  orderNumber: o.order_number,
  itemId: o.item_id,
  uom: o.uom,
  status: o.status,
  plannedQuantity: o.planned_quantity,
  finishedGoodQuantity: o.finished_good_quantity,
  scrapQuantity: o.scrap_quantity,
  actualEndAt: o.actual_end_at ? new Date(o.actual_end_at) : null,
});

/** production_order_ref; the newest snapshot of a completed order creates its final inspection. */
export function productionOrderHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const o = ProductionOrderStateData.parse(event.data);
    await upsertReference(tx, productionOrderRefTable, event, () => orderFields(o));
    if (o.status !== 'completed') return;
    const current = await one<{ version: number; status: string }>(
      tx,
      sql`SELECT version, status FROM quality.production_order_ref WHERE id = ${o.order_id}`,
    );
    if (current && (current.version > event.aggregateversion || current.status !== 'completed'))
      return;
    await react(db, event, tx, (env) => finalInspection(env, o));
  };
}

async function finalInspection(env: Env, o: ProductionOrderStateData) {
  const policy = await loadPolicy(env.tx);
  if (!policy.inspection_on_order_completion) return;
  const plan = await resolvePlan(env.tx, {
    inspection_type: 'final',
    site_id: o.site_id,
    item_id: o.item_id,
    operation_code: null,
    machine_id: null,
    supplier_code: null,
    at: env.now,
  });
  if (!plan) return;
  // The order's lot is attached when the order produced exactly one (the usual case).
  const lots = await rows<LotRow>(
    env.tx,
    sql`SELECT * FROM quality.lot_ref WHERE production_order_id = ${o.order_id} AND item_id = ${o.item_id}`,
  );
  const lot = lots.length === 1 ? lots[0]! : null;
  await createInspection(env, {
    site_id: o.site_id,
    inspection_type: 'final',
    plan_id: plan.plan_id,
    item_id: o.item_id,
    lot_id: lot?.id ?? null,
    lot_number: lot?.lot_number ?? null,
    production_order_id: o.order_id,
    lot_quantity: o.finished_good_quantity,
    uom: o.uom,
    source_type: 'production_order',
    source_key: `order:${o.order_id}:final`,
  });
  if (lot) await ensureBatch(env, o.site_id, lot);
}

// -- production operations -----------------------------------------------------------------------
export const OperationCompletedData = z.looseObject({
  operation_id: z.uuid(),
  order_id: z.uuid(),
  operation_code: z.string(),
  good_quantity: z.string().nullish(),
});

export function operationCompletedHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const op = OperationCompletedData.parse(event.data);
    const order = await one<{ site_id: string; item_id: string; uom: string }>(
      tx,
      sql`SELECT site_id, item_id, uom FROM quality.production_order_ref WHERE id = ${op.order_id}`,
    );
    // The order snapshot is published before its operations run; a missing one is a lagging projection.
    if (!order)
      throw new Error(
        `Production order ${op.order_id} of operation ${op.operation_id} is not known yet`,
      );
    await react(db, event, tx, async (env) => {
      const policy = await loadPolicy(env.tx);
      if (!policy.inspection_on_operation) return;
      const siteId = event.siteid ?? order.site_id;
      const plan = await resolvePlan(env.tx, {
        inspection_type: 'in_process',
        site_id: siteId,
        item_id: order.item_id,
        operation_code: op.operation_code,
        machine_id: null,
        supplier_code: null,
        at: env.now,
      });
      if (!plan) return;
      await createInspection(env, {
        site_id: siteId,
        inspection_type: 'in_process',
        plan_id: plan.plan_id,
        item_id: order.item_id,
        production_order_id: op.order_id,
        operation_id: op.operation_id,
        operation_code: op.operation_code,
        lot_quantity: op.good_quantity && Number(op.good_quantity) > 0 ? op.good_quantity : null,
        uom: order.uom,
        source_type: 'production_operation',
        source_key: `operation:${op.operation_id}`,
      });
    });
  };
}

// -- inventory lots ------------------------------------------------------------------------------
export const LotCreatedData = z.looseObject({
  lot_id: z.uuid(),
  item_id: z.uuid(),
  lot_number: z.string(),
  origin: z.string().nullish(),
  quality_status: StockStatus.nullish(),
  supplier_code: z.string().nullish(),
  supplier_name: z.string().nullish(),
  supplier_lot_number: z.string().nullish(),
  purchase_order_reference: z.string().nullish(),
  production_order_id: z.uuid().nullish(),
});

export const LotStatusChangedData = z.looseObject({
  lot_id: z.uuid(),
  item_id: z.uuid(),
  lot_number: z.string(),
  to: StockStatus,
  quality_instruction_id: z.uuid().nullish(),
});

/** Upsert the descriptive fields of a lot; the status only when it is not older than the stored one. */
async function upsertLot(
  tx: Queryable,
  tenantId: string,
  lot: z.output<typeof LotCreatedData>,
  status: { value: string | null; at: Date | null },
) {
  await tx.execute(sql`
    INSERT INTO quality.lot_ref (id, tenant_id, item_id, lot_number, origin, supplier_code, supplier_name,
      supplier_lot_number, purchase_order_reference, production_order_id, inventory_status, status_changed_at, synced_at)
    VALUES (${lot.lot_id}, ${tenantId}, ${lot.item_id}, ${lot.lot_number}, ${lot.origin ?? null},
      ${lot.supplier_code ?? null}, ${lot.supplier_name ?? null}, ${lot.supplier_lot_number ?? null},
      ${lot.purchase_order_reference ?? null}, ${lot.production_order_id ?? null}, ${status.value}, ${status.at}, now())
    ON CONFLICT (id) DO UPDATE SET
      origin = COALESCE(EXCLUDED.origin, quality.lot_ref.origin),
      supplier_code = COALESCE(EXCLUDED.supplier_code, quality.lot_ref.supplier_code),
      supplier_name = COALESCE(EXCLUDED.supplier_name, quality.lot_ref.supplier_name),
      supplier_lot_number = COALESCE(EXCLUDED.supplier_lot_number, quality.lot_ref.supplier_lot_number),
      purchase_order_reference = COALESCE(EXCLUDED.purchase_order_reference, quality.lot_ref.purchase_order_reference),
      production_order_id = COALESCE(EXCLUDED.production_order_id, quality.lot_ref.production_order_id),
      inventory_status = CASE
        WHEN EXCLUDED.inventory_status IS NOT NULL AND (quality.lot_ref.status_changed_at IS NULL
          OR (EXCLUDED.status_changed_at IS NOT NULL AND EXCLUDED.status_changed_at >= quality.lot_ref.status_changed_at))
        THEN EXCLUDED.inventory_status ELSE quality.lot_ref.inventory_status END,
      status_changed_at = GREATEST(EXCLUDED.status_changed_at, quality.lot_ref.status_changed_at),
      synced_at = now()`);
}

export const lotCreatedHandler: EventHandler = async (event, tx) => {
  const lot = LotCreatedData.parse(event.data);
  // A creation snapshot carries the initial status but must not override a later status change.
  await upsertLot(tx, event.tenantid, lot, { value: lot.quality_status ?? null, at: null });
};

export function lotStatusHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const d = LotStatusChangedData.parse(event.data);
    const at = new Date(event.time);
    const stored = await one<{ status_changed_at: Date | null }>(
      tx,
      sql`SELECT status_changed_at FROM quality.lot_ref WHERE id = ${d.lot_id}`,
    );
    await upsertLot(
      tx,
      event.tenantid,
      { lot_id: d.lot_id, item_id: d.item_id, lot_number: d.lot_number },
      { value: d.to, at },
    );
    // A late, older change only completes the projection.
    if (stored?.status_changed_at && new Date(stored.status_changed_at) > at) return;
    await react(db, event, tx, (env) =>
      lotStatusChanged(env, {
        lot_id: d.lot_id,
        to: d.to,
        quality_instruction_id: d.quality_instruction_id ?? null,
      }),
    );
  };
}

export function instructionProcessedHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const d = QualityInstructionProcessedData.parse(event.data);
    await react(db, event, tx, (env) => applyInstructionOutcome(env, d));
  };
}

// -- inventory receipts --------------------------------------------------------------------------
export const StockReceivedData = z.looseObject({
  movement_id: z.uuid(),
  movement_type: z.string(),
  site_id: z.uuid(),
  is_reversal: z.boolean().nullish(),
  lines: z.array(
    z.looseObject({
      item_id: z.uuid(),
      quantity: z.string(),
      uom: z.string(),
      to_status: StockStatus.nullish(),
      lot_id: z.uuid().nullish(),
      lot_number: z.string().nullish(),
    }),
  ),
});

/**
 * Lots received into `inspection` status: the batch waits for inspection at the plant and, for
 * supplier receipts, an incoming inspection is created from the resolving plan (none → the batch
 * is flagged `plan_missing`). Production receipts wait for the order's final inspection.
 */
export function stockReceivedHandler(db: Database): EventHandler {
  return async (event, tx) => {
    const data = StockReceivedData.safeParse(event.data);
    if (!data.success || data.data.is_reversal) return;
    const mv = data.data;
    const lines = mv.lines.filter((l) => l.lot_id && l.to_status === 'inspection');
    if (!lines.length) return;
    await react(db, event, tx, async (env) => {
      const policy = await loadPolicy(env.tx);
      for (const line of lines) {
        const lotId = line.lot_id!;
        let lot = (await findLots(env.tx, [lotId])).get(lotId);
        if (!lot) {
          if (!line.lot_number)
            throw new Error(`Lot ${lotId} of movement ${mv.movement_id} is not known yet`);
          await upsertLot(
            env.tx,
            env.tenantId,
            { lot_id: lotId, item_id: line.item_id, lot_number: line.lot_number },
            { value: 'inspection', at: null },
          );
          lot = (await findLots(env.tx, [lotId])).get(lotId)!;
        }
        const incoming = mv.movement_type !== 'production_receipt' && policy.inspection_on_receipt;
        const plan = incoming
          ? await resolvePlan(env.tx, {
              inspection_type: 'incoming',
              site_id: mv.site_id,
              item_id: line.item_id,
              operation_code: null,
              machine_id: null,
              supplier_code: lot.supplier_code,
              at: env.now,
            })
          : null;
        await ensureBatch(env, mv.site_id, lot, {
          status: 'awaiting_inspection',
          ...(incoming ? { plan_missing: !plan } : {}),
        });
        if (!plan) continue;
        const item = (await findItems(env.tx, [line.item_id])).get(line.item_id);
        await createInspection(env, {
          site_id: mv.site_id,
          inspection_type: 'incoming',
          plan_id: plan.plan_id,
          item_id: line.item_id,
          lot_id: lot.id,
          lot_number: lot.lot_number,
          supplier_code: lot.supplier_code,
          supplier_name: lot.supplier_name,
          purchase_order_reference: lot.purchase_order_reference,
          lot_quantity: line.quantity,
          uom: line.uom ?? item?.base_uom ?? null,
          source_type: 'inventory_receipt',
          source_key: `receipt:${mv.movement_id}:${lot.id}`,
        });
      }
    });
  };
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const outcomes = new EventConsumer(db, WORKFLOW_OUTCOME_CONSUMER, options);
  for (const type of WORKFLOW_OUTCOME_EVENTS) {
    outcomes.on(WORKFLOW_TOPICS.REQUEST_EVENTS, type, workflowOutcomeHandler(db));
  }
  return [
    outcomes,
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(MACHINE_TOPICS.MACHINE_STATE, MACHINE_EVENTS.STATE, machineRefHandler)
      .on(WORKFORCE_TOPICS.EMPLOYEE_STATE, 'mom.workforce.employee.state.v1', employeeRefHandler),
    new EventConsumer(db, PRODUCTION_CONSUMER, options)
      .on(PRODUCTION_TOPICS.ORDER_STATE, PRODUCTION_EVENTS.ORDER_STATE, productionOrderHandler(db))
      .on(
        PRODUCTION_TOPICS.OPERATION_EVENTS,
        PRODUCTION_EVENTS.OPERATION_COMPLETED,
        operationCompletedHandler(db),
      ),
    new EventConsumer(db, INVENTORY_CONSUMER, options)
      .on(INVENTORY_TOPICS.LOT_EVENTS, INVENTORY_EVENTS.LOT_CREATED, lotCreatedHandler)
      .on(INVENTORY_TOPICS.LOT_EVENTS, INVENTORY_EVENTS.LOT_STATUS_CHANGED, lotStatusHandler(db))
      .on(
        INVENTORY_TOPICS.LOT_EVENTS,
        INVENTORY_EVENTS.LOT_QUALITY_INSTRUCTION_PROCESSED,
        instructionProcessedHandler(db),
      )
      .on(INVENTORY_TOPICS.STOCK_EVENTS, INVENTORY_EVENTS.STOCK_RECEIVED, stockReceivedHandler(db)),
  ];
}
