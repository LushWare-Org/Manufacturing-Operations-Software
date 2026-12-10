/**
 * Supply feed for Planning & Scheduling (docs/DEV_SECTIONS/I-planning-scheduling.md §1.3).
 *
 * `supply_feed_state` remembers, per purchase order, the digest of the open lines last published
 * as `mom.procurement.purchase_order.supply_changed.v1`, so the maintenance job publishes only
 * when outstanding quantities, dates or the order status change.
 */
import type { Migration } from '@mom/service-kit';

const S = 'procurement';

export const planningFeed: Migration = {
  id: '0002_planning_feed',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.supply_feed_state (
        tenant_id uuid NOT NULL,
        purchase_order_id uuid NOT NULL,
        digest varchar(64) NOT NULL,
        version integer NOT NULL,
        is_open boolean NOT NULL,
        published_at timestamptz NOT NULL,
        CONSTRAINT pk_supply_feed_state PRIMARY KEY (purchase_order_id)
      )`);
    await m.enableTenantRls(`${S}.supply_feed_state`);
    await m.grantServiceRoles({ schemas: [S], mutable: [`${S}.supply_feed_state`] });
  },
};
