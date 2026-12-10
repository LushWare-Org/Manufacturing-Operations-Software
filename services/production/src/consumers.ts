/**
 * Event consumers of production-service (docs/09 §9.8, docs/DEV_SECTIONS/B §5.6).
 *
 * Published: mom.production.{production_order,operation,work_order,production_record}.events.v1,
 *            mom.production.production_order.state.v1, mom.production.work_order.state.v1 (workforce)
 * Consumed (compacted state topics → local projections, version-guarded upserts):
 *   mom.organization.site.state.v1           → production.site_ref
 *   mom.product_definition.item.state.v1     → production.item_ref
 *   mom.product_definition.bom.state.v1      → production.bom_ref (full revision content)
 *   mom.product_definition.routing.state.v1  → production.routing_ref (full revision content)
 *   mom.resources.work_center.state.v1       → production.work_center_ref
 *   mom.resources.workstation.state.v1       → production.workstation_ref
 * Consumed (planning, consumer production.planning):
 *   mom.planning.schedule.published.v1       → schedule_* columns of orders and operations
 *                                              (production's own planned dates stay untouched)
 *   mom.planning.schedule.released.v1        → those columns cleared (archived / cancelled)
 * Consumed (workflow, consumer production.workflow):
 *   mom.workflow.production_change.execution_requested.v1 → the approved change applied to the
 *     order; answered with production_order.change_executed / change_execution_failed
 */
import {
  BomStateData,
  ItemStateData,
  MANUFACTURING_DEFINITION_EVENTS,
  MANUFACTURING_DEFINITION_TOPICS,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PRODUCT_DEFINITION_EVENTS,
  PRODUCT_DEFINITION_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  RoutingStateData,
  SiteStateData,
  WorkCenterStateData,
  WORKFLOW_EVENTS,
  WORKFLOW_OUTCOME_EVENTS,
  WORKFLOW_TOPICS,
  WorkstationStateData,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
} from '@mom/service-kit';
import { applyPublishedSchedule, releaseSchedule } from './application/planning-schedule';
import { onReleaseOutcome } from './application/release-approval';
import { executeWorkflowChange } from './application/workflow-changes';
import {
  bomRefTable,
  itemRefTable,
  routingRefTable,
  siteRefTable,
  workCenterRefTable,
  workstationRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'production.reference-data';
export const PLANNING_CONSUMER = 'production.planning';
export const WORKFLOW_CONSUMER = 'production.workflow';
/** Release requests decided in Workflow & Approval (docs/DEV_SECTIONS/J §13.1). */
export const WORKFLOW_OUTCOME_CONSUMER = 'production.workflow-outcomes';

export const releaseOutcomeHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    onReleaseOutcome(event, tx, db);

export const changeExecutionHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    executeWorkflowChange(event, tx, db);

export const schedulePublishedHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    applyPublishedSchedule(event, tx, db);
export const scheduleReleasedHandler =
  (db: Database): EventHandler =>
  (event, tx) =>
    releaseSchedule(event, tx, db);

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
    baseUom: item.base_uom,
    procurement: item.procurement,
    status: item.status,
  };
});

export const workCenterRefHandler = referenceHandler(workCenterRefTable, (data) => {
  const wc = WorkCenterStateData.parse(data);
  return { siteId: wc.site_id, code: wc.code, name: wc.name, status: wc.status };
});

export const workstationRefHandler = referenceHandler(workstationRefTable, (data) => {
  const ws = WorkstationStateData.parse(data);
  return {
    siteId: ws.site_id,
    workCenterId: ws.work_center_id,
    code: ws.code,
    name: ws.name,
    status: ws.status,
    availability: ws.availability,
  };
});

export const bomRefHandler = referenceHandler(bomRefTable, (data) => {
  const bom = BomStateData.parse(data);
  return {
    itemId: bom.item_id,
    siteId: bom.site_id,
    bomNumber: bom.bom_number,
    revision: bom.revision,
    name: bom.name,
    bomType: bom.bom_type,
    baseQuantity: bom.base_quantity,
    status: bom.status,
    effectiveFrom: bom.effective_from,
    effectiveTo: bom.effective_to,
    lines: bom.lines,
  };
});

export const routingRefHandler = referenceHandler(routingRefTable, (data) => {
  const routing = RoutingStateData.parse(data);
  return {
    itemId: routing.item_id,
    siteId: routing.site_id,
    routingNumber: routing.routing_number,
    revision: routing.revision,
    name: routing.name,
    sequencing: routing.sequencing,
    status: routing.status,
    effectiveFrom: routing.effective_from,
    effectiveTo: routing.effective_to,
    operations: routing.operations,
    dependencies: routing.dependencies,
  };
});

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const outcomes = new EventConsumer(db, WORKFLOW_OUTCOME_CONSUMER, options);
  for (const type of WORKFLOW_OUTCOME_EVENTS) {
    outcomes.on(WORKFLOW_TOPICS.REQUEST_EVENTS, type, releaseOutcomeHandler(db));
  }
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        PRODUCT_DEFINITION_TOPICS.ITEM_STATE,
        PRODUCT_DEFINITION_EVENTS.ITEM_STATE,
        itemRefHandler,
      )
      .on(
        MANUFACTURING_DEFINITION_TOPICS.BOM_STATE,
        MANUFACTURING_DEFINITION_EVENTS.BOM_STATE,
        bomRefHandler,
      )
      .on(
        MANUFACTURING_DEFINITION_TOPICS.ROUTING_STATE,
        MANUFACTURING_DEFINITION_EVENTS.ROUTING_STATE,
        routingRefHandler,
      )
      .on(
        RESOURCES_TOPICS.WORK_CENTER_STATE,
        RESOURCES_EVENTS.WORK_CENTER_STATE,
        workCenterRefHandler,
      )
      .on(
        RESOURCES_TOPICS.WORKSTATION_STATE,
        RESOURCES_EVENTS.WORKSTATION_STATE,
        workstationRefHandler,
      ),
    new EventConsumer(db, PLANNING_CONSUMER, options)
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_PUBLISHED,
        schedulePublishedHandler(db),
      )
      .on(
        PLANNING_TOPICS.SCHEDULE_EVENTS,
        PLANNING_EVENTS.SCHEDULE_RELEASED,
        scheduleReleasedHandler(db),
      ),
    new EventConsumer(db, WORKFLOW_CONSUMER, options).on(
      WORKFLOW_TOPICS.CHANGE_EVENTS,
      WORKFLOW_EVENTS.CHANGE_EXECUTION_REQUESTED,
      changeExecutionHandler(db),
    ),
    outcomes,
  ];
}
