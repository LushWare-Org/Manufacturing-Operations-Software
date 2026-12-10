/**
 * Event consumers of product-definition-service (docs/09 §9.8).
 *
 * Published: mom.product_definition.{item,bom,routing}.events.v1 and .state.v1
 * Consumed:  mom.organization.site.state.v1       → product_definition.site_ref
 *            mom.resources.work_center.state.v1    → product_definition.work_center_ref
 *            mom.resources.workstation.state.v1    → product_definition.workstation_ref
 *            mom.inventory.uom.state.v1            → product_definition.uom_ref
 *            mom.inventory.uom_conversion.state.v1 → product_definition.uom_conversion_ref
 *
 *   pnpm --filter @mom/product-definition-service consumers
 */
import {
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  SiteStateData,
  UomConversionStateData,
  UomStateData,
  WorkCenterStateData,
  WorkstationStateData,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
} from '@mom/service-kit';
import {
  siteRefTable,
  uomConversionRefTable,
  uomRefTable,
  workCenterRefTable,
  workstationRefTable,
} from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'product-definition.reference-data';
/** Inventory's unit catalog: BOM lines in another unit convert with it. */
export const UNITS_CONSUMER = 'product-definition.units';

export const uomRefHandler = referenceHandler(uomRefTable, (data) => {
  const u = UomStateData.parse(data);
  return {
    code: u.code,
    name: u.name,
    dimension: u.dimension,
    decimals: u.decimals,
    status: u.status,
  };
});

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

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const referenceData = new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
    .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
    .on(
      RESOURCES_TOPICS.WORK_CENTER_STATE,
      RESOURCES_EVENTS.WORK_CENTER_STATE,
      workCenterRefHandler,
    )
    .on(
      RESOURCES_TOPICS.WORKSTATION_STATE,
      RESOURCES_EVENTS.WORKSTATION_STATE,
      workstationRefHandler,
    );
  const units = new EventConsumer(db, UNITS_CONSUMER, options)
    .on(INVENTORY_TOPICS.UOM_STATE, INVENTORY_EVENTS.UOM_STATE, uomRefHandler)
    .on(
      INVENTORY_TOPICS.UOM_CONVERSION_STATE,
      INVENTORY_EVENTS.UOM_CONVERSION_STATE,
      uomConversionRefHandler,
    );
  return [referenceData, units];
}
