/**
 * Event consumers of product-definition-service (docs/09 §9.8).
 *
 * Published: mom.product_definition.{item,bom,routing}.events.v1 and .state.v1
 * Consumed:  mom.organization.site.state.v1       → product_definition.site_ref
 *            mom.resources.work_center.state.v1    → product_definition.work_center_ref
 *            mom.resources.workstation.state.v1    → product_definition.workstation_ref
 *
 *   pnpm --filter @mom/product-definition-service consumers
 */
import {
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  RESOURCES_EVENTS,
  RESOURCES_TOPICS,
  SiteStateData,
  WorkCenterStateData,
  WorkstationStateData,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
} from '@mom/service-kit';
import { siteRefTable, workCenterRefTable, workstationRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'product-definition.reference-data';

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
  return [referenceData];
}
