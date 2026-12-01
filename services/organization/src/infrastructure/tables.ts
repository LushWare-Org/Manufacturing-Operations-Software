import { integer, jsonb, pgSchema, timestamp, unique, uuid, varchar } from 'drizzle-orm/pg-core';
import type { SiteStatus, TenantStatus } from '@mom/contracts';

export const SCHEMA = 'organization';
const organization = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const tenantTable = organization.table('tenant', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull().unique('uq_tenant_code'),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<TenantStatus>().notNull(),
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
});

export const siteTable = organization.table(
  'site',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    code: varchar('code', { length: 40 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    timeZone: varchar('time_zone', { length: 64 }).notNull(),
    status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull(),
    address: jsonb('address').$type<Record<string, string>>().notNull().default({}),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [unique('uq_site_tenant_id_code').on(t.tenantId, t.code)],
);

export const ORGANIZATION_TABLES = [tenantTable, siteTable];
