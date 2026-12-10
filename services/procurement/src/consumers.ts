/**
 * Event consumers of procurement-service (plan §8.2).
 *
 * Published: mom.procurement.{requisition,supplier,rfq,quotation,purchase_order,delivery,
 *            goods_receipt,approval}.events.v1, mom.procurement.supplier.state.v1
 * Consumed:
 *   mom.organization.site.state.v1          → procurement.site_ref
 *   mom.organization.department.state.v1    → procurement.department_ref
 *   mom.product_definition.item.state.v1    → procurement.item_ref
 *   mom.workforce.employee.state.v1         → procurement.employee_ref
 *   mom.inventory.uom_conversion.state.v1   → procurement.uom_conversion_ref
 *   mom.inventory.stock.below_reorder_level.v1        → demand signal (inventory_reorder)
 *   mom.inventory.reservation.shortage_detected.v1    → demand signals (production / maintenance shortage)
 *   mom.inventory.stock.procurement_receipt_processed.v1 → goods receipt posted / failed / reversed
 *   mom.quality.inspection.completed.v1     → supplier quality record (+ receipt line result)
 *   mom.quality.non_conformance.created.v1  → supplier quality record (NCR)
 *   mom.planning.material.procurement_requested.v1 → demand signal (production_shortage)
 *   mom.workflow.approval_request.{approved|rejected|returned|…}.v1 → approvals decided in
 *                                           Workflow & Approval (J §13.1)
 *
 * All handlers are idempotent: projections are version-guarded upserts, signals upsert by source
 * key, receipt answers act only in the matching receipt state, quality records upsert by source.
 */
import {
  DepartmentStateData,
  EmployeeStateData,
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  ItemStateData,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  ProcurementReceiptProcessedData,
  QUALITY_EVENTS,
  QUALITY_TOPICS,
  SiteStateData,
  UomConversionStateData,
  WORKFORCE_EVENTS,
  WORKFORCE_TOPICS,
  WORKFLOW_OUTCOME_EVENTS,
  WORKFLOW_TOPICS,
  WorkflowOutcomeData,
  type CloudEvent,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { applyWorkflowOutcome } from './application/approvals';
import { onBelowReorder, onShortage } from './application/demand';
import { OutboxSink, systemEnv, type Env } from './application/events';
import { onQualityOutcome, onReceiptProcessed } from './application/receipts';
import { onPlanningRequest } from './application/supply-feed';
import {
  departmentRefTable,
  employeeRefTable,
  itemRefTable,
  siteRefTable,
  uomConversionRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'procurement.reference-data';
export const DEMAND_CONSUMER = 'procurement.demand';
export const RECEIPT_ANSWER_CONSUMER = 'procurement.receipt-answers';
export const QUALITY_CONSUMER = 'procurement.supplier-quality';
export const PLANNING_CONSUMER = 'procurement.planning-requests';
/** Inventory's conversions: lines in a purchase unit other than the item's base unit. */
export const UNITS_CONSUMER = 'procurement.units';
export const WORKFLOW_OUTCOME_CONSUMER = 'procurement.workflow-outcomes';

export const uomConversionRefHandler = referenceHandler(uomConversionRefTable, (data) => {
  const c = UomConversionStateData.parse(data);
  return {
    itemId: c.item_id,
    fromUom: c.from_uom,
    toUom: c.to_uom,
    factor: c.factor,
    status: c.status,
  };
});

export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export const departmentRefHandler = referenceHandler(departmentRefTable, (data) => {
  const d = DepartmentStateData.parse(data);
  return { code: d.code, name: d.name, siteId: d.site_id, parentId: d.parent_id, status: d.status };
});

export const itemRefHandler = referenceHandler(itemRefTable, (data) => {
  const item = ItemStateData.parse(data);
  return {
    code: item.code,
    name: item.name,
    itemType: item.item_type,
    baseUom: item.base_uom.toUpperCase(),
    tracking: item.tracking ?? null,
    procurement: item.procurement ?? null,
    status: item.status,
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
    departmentId: e.department_id,
    userId: e.user_id,
  };
});

/** Runs `fn` with a system environment and flushes the events it records through the outbox. */
function withOutbox(
  db: Database,
  fn: (env: Env, event: CloudEvent) => Promise<unknown>,
): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const now = new Date();
    const outbox = new OutboxSink();
    await fn(systemEnv(tx, event.tenantid, now, outbox.sink), event);
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

export const belowReorderHandler = (db: Database) =>
  withOutbox(db, (env, e) => onBelowReorder(env, e.siteid, e.data));
export const shortageHandler = (db: Database) =>
  withOutbox(db, (env, e) => onShortage(env, e.siteid, e.data));
export const receiptProcessedHandler = (db: Database) =>
  withOutbox(db, (env, e) =>
    onReceiptProcessed(env, ProcurementReceiptProcessedData.parse(e.data)),
  );
export const inspectionHandler = (db: Database) =>
  withOutbox(db, (env, e) =>
    onQualityOutcome(env, 'inspection', e.data, e.siteid, new Date(e.time)),
  );
export const ncrHandler = (db: Database) =>
  withOutbox(db, (env, e) => onQualityOutcome(env, 'ncr', e.data, e.siteid, new Date(e.time)));

export const workflowOutcomeHandler = (db: Database) =>
  withOutbox(db, async (env, e) => {
    const d = WorkflowOutcomeData.safeParse(e.data);
    if (d.success) await applyWorkflowOutcome(env, d.data);
  });

export const planningRequestHandler = (db: Database) =>
  withOutbox(db, (env, e) => onPlanningRequest(env, e.data));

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
        ORGANIZATION_TOPICS.DEPARTMENT_STATE,
        ORGANIZATION_EVENTS.DEPARTMENT_STATE,
        departmentRefHandler,
      )
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(WORKFORCE_TOPICS.EMPLOYEE_STATE, WORKFORCE_EVENTS.EMPLOYEE_STATE, employeeRefHandler),
    new EventConsumer(db, DEMAND_CONSUMER, options)
      .on(
        INVENTORY_TOPICS.STOCK_EVENTS,
        INVENTORY_EVENTS.STOCK_BELOW_REORDER_LEVEL,
        belowReorderHandler(db),
      )
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_SHORTAGE_DETECTED,
        shortageHandler(db),
      ),
    new EventConsumer(db, RECEIPT_ANSWER_CONSUMER, options).on(
      INVENTORY_TOPICS.STOCK_EVENTS,
      INVENTORY_EVENTS.STOCK_PROCUREMENT_RECEIPT_PROCESSED,
      receiptProcessedHandler(db),
    ),
    new EventConsumer(db, QUALITY_CONSUMER, options)
      .on(
        QUALITY_TOPICS.INSPECTION_EVENTS,
        QUALITY_EVENTS.INSPECTION_COMPLETED,
        inspectionHandler(db),
      )
      .on(QUALITY_TOPICS.NCR_EVENTS, QUALITY_EVENTS.NCR_CREATED, ncrHandler(db)),
    new EventConsumer(db, PLANNING_CONSUMER, options).on(
      PLANNING_TOPICS.MATERIAL_EVENTS,
      PLANNING_EVENTS.MATERIAL_PROCUREMENT_REQUESTED,
      planningRequestHandler(db),
    ),
    new EventConsumer(db, UNITS_CONSUMER, options).on(
      INVENTORY_TOPICS.UOM_CONVERSION_STATE,
      INVENTORY_EVENTS.UOM_CONVERSION_STATE,
      uomConversionRefHandler,
    ),
  ];
}
