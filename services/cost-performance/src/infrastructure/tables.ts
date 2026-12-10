/**
 * Drizzle model of the cost-performance projections (migrations/0001-initial.ts). The reference
 * consumers write through it; everything else uses SQL (infrastructure/sql.ts) and is exercised
 * by the integration tests. `COST_PERFORMANCE_TABLES` is checked against the live database by
 * verifySchema, so the projections and the migration cannot drift apart silently.
 */
import { integer, jsonb, numeric, pgSchema, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

export const SCHEMA = 'cost_performance';
const cp = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const qty = (name: string) => numeric(name, { precision: 18, scale: 6 });
const v = (name: string, length: number) => varchar(name, { length });
const proj = () => ({
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

export const siteRefTable = cp.table('site_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: v('code', 40).notNull(),
  name: v('name', 200).notNull(),
  timeZone: v('time_zone', 64).notNull(),
  status: v('status', 20).notNull(),
  ...proj(),
});

export const itemRefTable = cp.table('item_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: v('code', 40).notNull(),
  name: v('name', 200).notNull(),
  itemType: v('item_type', 20).notNull(),
  baseUom: v('base_uom', 10).notNull(),
  status: v('status', 20).notNull(),
  ...proj(),
});

export const workCenterRefTable = cp.table('work_center_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: v('code', 40).notNull(),
  name: v('name', 200).notNull(),
  status: v('status', 20).notNull(),
  ...proj(),
});

export const workstationRefTable = cp.table('workstation_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  productionLineId: uuid('production_line_id'),
  code: v('code', 40).notNull(),
  name: v('name', 200).notNull(),
  status: v('status', 20).notNull(),
  ...proj(),
});

export const machineRefTable = cp.table('machine_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineCode: v('machine_code', 40).notNull(),
  name: v('name', 200).notNull(),
  categoryId: uuid('category_id'),
  workCenterId: uuid('work_center_id'),
  productionLineId: uuid('production_line_id'),
  lifecycleStatus: v('lifecycle_status', 30).notNull(),
  workstations: jsonb('workstations').notNull(),
  ...proj(),
});

export const employeeRefTable = cp.table('employee_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  employeeNumber: v('employee_number', 40).notNull(),
  displayName: v('display_name', 200).notNull(),
  employmentStatus: v('employment_status', 20).notNull(),
  primarySiteId: uuid('primary_site_id').notNull(),
  jobTitleId: uuid('job_title_id'),
  departmentId: uuid('department_id'),
  ...proj(),
});

export const routingRefTable = cp.table('routing_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  routingNumber: v('routing_number', 40).notNull(),
  revision: integer('revision').notNull(),
  status: v('status', 20).notNull(),
  operations: jsonb('operations').notNull(),
  ...proj(),
});

export const bomRefTable = cp.table('bom_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  bomNumber: v('bom_number', 40).notNull(),
  revision: integer('revision').notNull(),
  baseQuantity: qty('base_quantity').notNull(),
  status: v('status', 20).notNull(),
  lines: jsonb('lines').notNull(),
  ...proj(),
});

export const productionOrderRefTable = cp.table('production_order_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderNumber: v('order_number', 40).notNull(),
  itemId: uuid('item_id').notNull(),
  uom: v('uom', 10).notNull(),
  status: v('status', 20).notNull(),
  plannedQuantity: qty('planned_quantity').notNull(),
  releasedQuantity: qty('released_quantity'),
  finishedGoodQuantity: qty('finished_good_quantity').notNull(),
  scrapQuantity: qty('scrap_quantity').notNull(),
  bomId: uuid('bom_id'),
  routingId: uuid('routing_id'),
  plannedStartAt: ts('planned_start_at'),
  plannedEndAt: ts('planned_end_at'),
  actualStartAt: ts('actual_start_at'),
  actualEndAt: ts('actual_end_at'),
  ...proj(),
});

export const workOrderRefTable = cp.table('work_order_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderId: uuid('order_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  workOrderNumber: v('work_order_number', 40).notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  workstationId: uuid('workstation_id'),
  status: v('status', 30).notNull(),
  plannedQuantity: qty('planned_quantity').notNull(),
  actualStartAt: ts('actual_start_at'),
  actualEndAt: ts('actual_end_at'),
  ...proj(),
});

/** Projections with a version column, checked by verifySchema. */
export const COST_PERFORMANCE_TABLES = [
  siteRefTable,
  itemRefTable,
  workCenterRefTable,
  workstationRefTable,
  machineRefTable,
  employeeRefTable,
  routingRefTable,
  bomRefTable,
  productionOrderRefTable,
  workOrderRefTable,
];
