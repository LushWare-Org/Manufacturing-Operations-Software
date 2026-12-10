import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  smallint,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import type {
  BomType,
  DefinitionStatus,
  IssueMethod,
  ItemStatus,
  ItemType,
  ProcurementType,
  ResourceStatus,
  Sequencing,
  SiteStatus,
  TrackingMode,
  WorkstationAvailability,
  WorkstationStatus,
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

const audit = {
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
};
const qty = (name: string) => numeric(name, { precision: 18, scale: 6 });
const factor = (name: string) => numeric(name, { precision: 24, scale: 12 });
const minutes = (name: string) => numeric(name, { precision: 12, scale: 4 });
const day = (name: string) => date(name, { mode: 'string' });

const lifecycle = {
  status: varchar('status', { length: 20 }).$type<DefinitionStatus>().notNull(),
  effectiveFrom: day('effective_from'),
  effectiveTo: day('effective_to'),
  approvedAt: ts('approved_at'),
  approvedBy: uuid('approved_by'),
  activatedAt: ts('activated_at'),
  activatedBy: uuid('activated_by'),
};

/** Projection of resources' work centers (mom.resources.work_center.state.v1). */
export const workCenterRefTable = productDefinition.table('work_center_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<ResourceStatus>().notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

/** Projection of resources' workstations (mom.resources.workstation.state.v1). */
export const workstationRefTable = productDefinition.table('workstation_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<WorkstationStatus>().notNull(),
  availability: varchar('availability', { length: 20 }).$type<WorkstationAvailability>().notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

export const bomTable = productDefinition.table('bom', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  bomNumber: varchar('bom_number', { length: 40 }).notNull(),
  revision: integer('revision').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  bomType: varchar('bom_type', { length: 20 }).$type<BomType>().notNull(),
  baseQuantity: qty('base_quantity').notNull(),
  ...lifecycle,
  ...audit,
});

export const bomItemTable = productDefinition.table('bom_item', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  bomId: uuid('bom_id').notNull(),
  parentItemId: uuid('parent_item_id').notNull(),
  lineNo: integer('line_no').notNull(),
  componentItemId: uuid('component_item_id').notNull(),
  quantity: qty('quantity').notNull(),
  uom: varchar('uom', { length: 10 }).notNull(),
  scrapPercentage: numeric('scrap_percentage', { precision: 7, scale: 4 }).notNull(),
  isOptional: boolean('is_optional').notNull(),
  consumeAtOperation: varchar('consume_at_operation', { length: 20 }),
  issueMethod: varchar('issue_method', { length: 20 }).$type<IssueMethod>().notNull(),
  notes: text('notes'),
  /** Null: entered in the base unit (lines from before unit conversions). */
  baseUom: varchar('base_uom', { length: 10 }),
  conversionFactor: factor('conversion_factor').notNull(),
});

export const bomItemAlternativeTable = productDefinition.table('bom_item_alternative', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  bomId: uuid('bom_id').notNull(),
  bomItemId: uuid('bom_item_id').notNull(),
  alternativeItemId: uuid('alternative_item_id').notNull(),
  quantity: qty('quantity').notNull(),
  uom: varchar('uom', { length: 10 }).notNull(),
  priority: integer('priority').notNull(),
  notes: text('notes'),
  baseUom: varchar('base_uom', { length: 10 }),
  conversionFactor: factor('conversion_factor').notNull(),
});

/** Projections of inventory's unit catalog (mom.inventory.uom / uom_conversion state). */
export const uomRefTable = productDefinition.table('uom_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 10 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  dimension: varchar('dimension', { length: 10 }).notNull(),
  decimals: smallint('decimals').notNull(),
  status: varchar('status', { length: 10 }).notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});
export const uomConversionRefTable = productDefinition.table('uom_conversion_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id'),
  fromUom: varchar('from_uom', { length: 10 }).notNull(),
  toUom: varchar('to_uom', { length: 10 }).notNull(),
  factor: factor('factor').notNull(),
  status: varchar('status', { length: 10 }).notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

export const routingTable = productDefinition.table('routing', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  routingNumber: varchar('routing_number', { length: 40 }).notNull(),
  revision: integer('revision').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  sequencing: varchar('sequencing', { length: 20 }).$type<Sequencing>().notNull(),
  ...lifecycle,
  ...audit,
});

export const routingOperationTable = productDefinition.table('routing_operation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  routingId: uuid('routing_id').notNull(),
  operationCode: varchar('operation_code', { length: 20 }).notNull(),
  sequence: integer('sequence').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  instructions: text('instructions'),
  workCenterId: uuid('work_center_id').notNull(),
  workstationId: uuid('workstation_id'),
  setupMinutes: minutes('setup_minutes').notNull(),
  runMinutesPerUnit: minutes('run_minutes_per_unit').notNull(),
  isMandatory: boolean('is_mandatory').notNull(),
  documentId: uuid('document_id'),
});

export const routingDependencyTable = productDefinition.table(
  'routing_operation_dependency',
  {
    tenantId: uuid('tenant_id').notNull(),
    routingId: uuid('routing_id').notNull(),
    predecessorId: uuid('predecessor_id').notNull(),
    successorId: uuid('successor_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.predecessorId, t.successorId] })],
);

export const PRODUCT_DEFINITION_TABLES = [
  itemTable,
  siteRefTable,
  workCenterRefTable,
  workstationRefTable,
  bomTable,
  bomItemTable,
  bomItemAlternativeTable,
  uomRefTable,
  uomConversionRefTable,
  routingTable,
  routingOperationTable,
  routingDependencyTable,
];
