/**
 * Event consumers of product-definition-service (docs/09 §9.8).
 *
 * Published: mom.product_definition.item.events.v1, mom.product_definition.item.state.v1
 * Consumed:  mom.organization.site.state.v1 → product_definition.site_ref projection
 *
 *   pnpm --filter @mom/product-definition-service consumers
 */
import { ORGANIZATION_EVENTS, ORGANIZATION_TOPICS, SiteStateData } from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  type Database,
  type EventConsumerOptions,
} from '@mom/service-kit';
import { siteRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'product-definition.reference-data';

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const referenceData = new EventConsumer(db, REFERENCE_DATA_CONSUMER, options).on(
    ORGANIZATION_TOPICS.SITE_STATE,
    ORGANIZATION_EVENTS.SITE_STATE,
    referenceHandler(siteRefTable, (data) => {
      const site = SiteStateData.parse(data);
      return { code: site.code, name: site.name, timeZone: site.time_zone, status: site.status };
    }),
  );
  return [referenceData];
}
