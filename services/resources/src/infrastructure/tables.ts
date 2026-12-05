import { integer, numeric, pgSchema, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import type {
  ResourceStatus,
  SiteStatus,
  WorkstationAvailability,
  WorkstationStatus,
  WorkstationType,
} from '@mom/contracts';
import { MACHINE_TABLES } from './machine-tables';

export const SCHEMA = 'resources';
const resources = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

const audit = {
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
};

/** Read-only projection of organization's plants (mom.organization.site.state.v1). */
export const siteRefTable = resources.table('site_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  timeZone: varchar('time_zone', { length: 64 }).notNull(),
  status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

export const productionLineTable = resources.table('production_line', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  status: varchar('status', { length: 20 }).$type<ResourceStatus>().notNull(),
  ...audit,
});

export const workCenterTable = resources.table('work_center', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  workCenterType: varchar('work_center_type', { length: 40 }).notNull(),
  capacityUnits: integer('capacity_units').notNull(),
  efficiencyPct: numeric('efficiency_pct', { precision: 7, scale: 4 }).notNull(),
  status: varchar('status', { length: 20 }).$type<ResourceStatus>().notNull(),
  ...audit,
});

export const workstationTable = resources.table('workstation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  productionLineId: uuid('production_line_id'),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  workstationType: varchar('workstation_type', { length: 20 }).$type<WorkstationType>().notNull(),
  capacityUnits: integer('capacity_units').notNull(),
  status: varchar('status', { length: 20 }).$type<WorkstationStatus>().notNull(),
  availability: varchar('availability', { length: 20 }).$type<WorkstationAvailability>().notNull(),
  availabilityReason: text('availability_reason'),
  ...audit,
});

export * from './machine-tables';

export const RESOURCES_TABLES = [
  siteRefTable,
  productionLineTable,
  workCenterTable,
  workstationTable,
  ...MACHINE_TABLES,
];
