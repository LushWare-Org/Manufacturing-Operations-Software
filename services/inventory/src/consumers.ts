/**
 * Event consumers of inventory-service (plan §8.2).
 *
 * Published: mom.inventory.{stock,reservation,consumption,lot,adjustment,item,warehouse}.events.v1,
 *            mom.inventory.warehouse.state.v1
 * Consumed (compacted state topics → local projections, version-guarded upserts):
 *   mom.organization.site.state.v1             → inventory.site_ref
 *   mom.product_definition.item.state.v1       → inventory.item_ref
 *   mom.resources.machine.state.v1             → inventory.machine_ref
 *   mom.production.production_order.state.v1   → inventory.production_order_ref; a cancelled or
 *        rejected order releases its reservations; a closed order releases them and closes its
 *        consumption record
 *   mom.quality.batch.disposition_instructed.v1 → the lot's quality status (system change), answered
 *        with mom.inventory.lot.quality_instruction_processed.v1 (quality plan §8.3)
 *   mom.procurement.goods_receipt.posting_requested.v1 / reversal_requested.v1 → a purchase_receipt
 *        movement (or its reversal) keyed by the goods receipt, answered with
 *        mom.inventory.stock.procurement_receipt_processed.v1 (procurement plan §8.3)
 */
import { sql } from 'drizzle-orm';
import {
  BatchInstructionData,
  GoodsReceiptPostingData,
  GoodsReceiptReversalData,
  ItemStateData,
  MACHINE_EVENTS,
  MACHINE_TOPICS,
  MachineStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  PROCUREMENT_EVENTS,
  PROCUREMENT_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  QUALITY_EVENTS,
  QUALITY_TOPICS,
  SiteStateData,
  type CloudEvent,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  upsertReference,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { closeRecord } from './application/consumption';
import { OutboxSink, systemEnv } from './application/events';
import type { ConsumptionRecordRow } from './application/ledger';
import { answer, applyReceiptPosting, applyReceiptReversal } from './application/procurement';
import { applyQualityInstruction } from './application/quality';
import { releaseOrderReservations } from './application/reservations';
import { one } from './infrastructure/sql';
import {
  itemRefTable,
  machineRefTable,
  productionOrderRefTable,
  siteRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'inventory.reference-data';
export const PRODUCTION_ORDER_CONSUMER = 'inventory.production-orders';
export const QUALITY_INSTRUCTION_CONSUMER = 'inventory.quality-instructions';
export const PROCUREMENT_RECEIPT_CONSUMER = 'inventory.procurement-receipts';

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
    procurement: item.procurement,
    status: item.status,
    shelfLifeDays: item.shelf_life_days ?? null,
  };
});

export const machineRefHandler = referenceHandler(machineRefTable, (data) => {
  const m = MachineStateData.parse(data);
  return {
    siteId: m.site_id,
    machineCode: m.machine_code,
    name: m.name,
    categoryId: m.category_id,
    lifecycleStatus: m.lifecycle_status,
  };
});

const RELEASING = new Set(['cancelled', 'rejected', 'closed']);

export function productionOrderHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const order = ProductionOrderStateData.parse(event.data);
    await upsertReference(tx, productionOrderRefTable, event, () => ({
      siteId: order.site_id,
      orderNumber: order.order_number,
      itemId: order.item_id,
      uom: order.uom,
      status: order.status,
      plannedQuantity: order.planned_quantity,
      finishedGoodQuantity: order.finished_good_quantity,
    }));
    if (!RELEASING.has(order.status)) return;
    // Only act on the newest snapshot (an older redelivery must not undo anything).
    const current = await one<{ version: number; status: string }>(
      tx,
      sql`SELECT version, status FROM inventory.production_order_ref WHERE id = ${order.order_id}`,
    );
    if (current && (current.version > event.aggregateversion || current.status !== order.status))
      return;
    const now = new Date();
    const outbox = new OutboxSink();
    const env = systemEnv(tx, event.tenantid, now, outbox.sink);
    await releaseOrderReservations(
      env,
      order.order_id,
      `Production order ${order.order_number} ${order.status}`,
    );
    if (order.status === 'closed') {
      const record = await one<ConsumptionRecordRow>(
        tx,
        sql`SELECT * FROM inventory.consumption_record WHERE production_order_id = ${order.order_id}
              AND status = 'open' FOR UPDATE`,
      );
      if (record) await closeRecord(env, record, `Production order ${order.order_number} closed`);
    }
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

/** Apply a quality instruction to its lot and answer it (idempotent: a repeat answers already_applied). */
export function qualityInstructionHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const data = BatchInstructionData.parse(event.data);
    const now = new Date();
    const outbox = new OutboxSink();
    await applyQualityInstruction({ ...systemEnv(tx, event.tenantid, now, outbox.sink), tx }, data);
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

/** Apply a goods receipt posting or reversal instruction and answer it (idempotent). */
export function procurementReceiptHandler(db: Database): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const now = new Date();
    const outbox = new OutboxSink();
    const env = { ...systemEnv(tx, event.tenantid, now, outbox.sink), tx };
    if (event.type === PROCUREMENT_EVENTS.GOODS_RECEIPT_REVERSAL_REQUESTED) {
      const data = GoodsReceiptReversalData.parse(event.data);
      const result = await applyReceiptReversal(env, data);
      answer(
        outbox.sink,
        event.tenantid,
        now,
        data.site_id,
        data.goods_receipt_id,
        'reversal',
        result,
        data.attempt,
      );
    } else {
      const data = GoodsReceiptPostingData.parse(event.data);
      const result = await applyReceiptPosting(env, data);
      answer(
        outbox.sink,
        event.tenantid,
        now,
        data.site_id,
        data.goods_receipt_id,
        'receipt',
        result,
        data.attempt,
      );
    }
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(MACHINE_TOPICS.MACHINE_STATE, MACHINE_EVENTS.STATE, machineRefHandler),
    new EventConsumer(db, PRODUCTION_ORDER_CONSUMER, options).on(
      PRODUCTION_TOPICS.ORDER_STATE,
      PRODUCTION_EVENTS.ORDER_STATE,
      productionOrderHandler(db),
    ),
    new EventConsumer(db, QUALITY_INSTRUCTION_CONSUMER, options).on(
      QUALITY_TOPICS.BATCH_EVENTS,
      QUALITY_EVENTS.BATCH_DISPOSITION_INSTRUCTED,
      qualityInstructionHandler(db),
    ),
    new EventConsumer(db, PROCUREMENT_RECEIPT_CONSUMER, options)
      .on(
        PROCUREMENT_TOPICS.GOODS_RECEIPT_EVENTS,
        PROCUREMENT_EVENTS.GOODS_RECEIPT_POSTING_REQUESTED,
        procurementReceiptHandler(db),
      )
      .on(
        PROCUREMENT_TOPICS.GOODS_RECEIPT_EVENTS,
        PROCUREMENT_EVENTS.GOODS_RECEIPT_REVERSAL_REQUESTED,
        procurementReceiptHandler(db),
      ),
  ];
}
