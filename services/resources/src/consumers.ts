/**
 * Event consumers of resources-service (docs/09 §9.8).
 *
 * Published: mom.resources.{production_line,work_center,workstation}.events.v1,
 *            mom.resources.{work_center,workstation}.state.v1
 * Consumed:  mom.organization.site.state.v1 → resources.site_ref projection
 */
import { ORGANIZATION_EVENTS, ORGANIZATION_TOPICS, SiteStateData } from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
} from '@mom/service-kit';
import { siteRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'resources.reference-data';

export const siteRefHandler = referenceHandler(siteRefTable, (data) => {
  const site = SiteStateData.parse(data);
  return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
});

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options).on(
      ORGANIZATION_TOPICS.SITE_STATE,
      ORGANIZATION_EVENTS.SITE_STATE,
      siteRefHandler,
    ),
  ];
}
