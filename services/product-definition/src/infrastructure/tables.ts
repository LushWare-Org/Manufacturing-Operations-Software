import {
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import type {
  ItemStatus,
  ItemType,
  ProcurementType,
  SiteStatus,
  TrackingMode,
} from '@mom/contracts';

export const SCHEMA = 'product_definition';
const productDefinition = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const itemTable = productDefinition.table(
  'item',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    code: varchar('code', { length: 40 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    itemType: varchar('item_type', { length: 20 }).$type<ItemType>().notNull(),
    baseUom: varchar('base_uom', { length: 10 }).notNull(),
    tracking: varchar('tracking', { length: 20 }).$type<TrackingMode>().notNull(),
    procurement: varchar('procurement', { length: 20 }).$type<ProcurementType>().notNull(),
    status: varchar('status', { length: 20 }).$type<ItemStatus>().notNull(),
    shelfLifeDays: integer('shelf_life_days'),
    attributes: jsonb('attributes').$type<Record<string, unknown>>().notNull().default({}),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [
    unique('uq_item_tenant_id_code').on(t.tenantId, t.code),
    index('ix_item_tenant_type_status').on(t.tenantId, t.itemType, t.status),
  ],
);

/** Read-only projection of organization's sites (mom.organization.site.state.v1). */
export const siteRefTable = productDefinition.table('site_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  timeZone: varchar('time_zone', { length: 64 }).notNull(),
  status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

export const PRODUCT_DEFINITION_TABLES = [itemTable, siteRefTable];
