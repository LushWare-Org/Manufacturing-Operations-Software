import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import type {
  BomStateLine,
  BomType,
  DefinitionStatus,
  IssueMethod,
  ItemStatus,
  ItemType,
  OperationStatus,
  OrderStatus,
  PlannedDatesSource,
  ProcurementType,
  RecordType,
  ResourceStatus,
  RoutingStateOperation,
  Sequencing,
  SiteStatus,
  WorkOrderStatus,
  WorkstationAvailability,
  WorkstationStatus,
} from '@mom/contracts';

export const SCHEMA = 'production';
const production = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const qty = (name: string) => numeric(name, { precision: 18, scale: 6 });
const minutes = (name: string) => numeric(name, { precision: 12, scale: 4 });
const day = (name: string) => date(name, { mode: 'string' });

const audit = {
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
};
const projection = {
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
};

// -- projections -------------------------------------------------------------------------------
export const siteRefTable = production.table('site_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  timeZone: varchar('time_zone', { length: 64 }).notNull(),
  status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull(),
  ...projection,
});

export const itemRefTable = production.table('item_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  itemType: varchar('item_type', { length: 20 }).$type<ItemType>().notNull(),
  baseUom: varchar('base_uom', { length: 10 }).notNull(),
  procurement: varchar('procurement', { length: 20 }).$type<ProcurementType>().notNull(),
  status: varchar('status', { length: 20 }).$type<ItemStatus>().notNull(),
  ...projection,
});

export const workCenterRefTable = production.table('work_center_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<ResourceStatus>().notNull(),
  ...projection,
});

export const workstationRefTable = production.table('workstation_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<WorkstationStatus>().notNull(),
  availability: varchar('availability', { length: 20 }).$type<WorkstationAvailability>().notNull(),
  ...projection,
});

export const bomRefTable = production.table('bom_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  bomNumber: varchar('bom_number', { length: 40 }).notNull(),
  revision: integer('revision').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  bomType: varchar('bom_type', { length: 20 }).$type<BomType>().notNull(),
  baseQuantity: qty('base_quantity').notNull(),
  status: varchar('status', { length: 20 }).$type<DefinitionStatus>().notNull(),
  effectiveFrom: day('effective_from'),
  effectiveTo: day('effective_to'),
  lines: jsonb('lines').$type<BomStateLine[]>().notNull(),
  ...projection,
});

export const routingRefTable = production.table('routing_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  itemId: uuid('item_id').notNull(),
  siteId: uuid('site_id'),
  routingNumber: varchar('routing_number', { length: 40 }).notNull(),
  revision: integer('revision').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  sequencing: varchar('sequencing', { length: 20 }).$type<Sequencing>().notNull(),
  status: varchar('status', { length: 20 }).$type<DefinitionStatus>().notNull(),
  effectiveFrom: day('effective_from'),
  effectiveTo: day('effective_to'),
  operations: jsonb('operations').$type<RoutingStateOperation[]>().notNull(),
  dependencies: jsonb('dependencies')
    .$type<{ predecessor_id: string; successor_id: string }[]>()
    .notNull(),
  ...projection,
});

export const numberSequenceTable = production.table(
  'number_sequence',
  {
    tenantId: uuid('tenant_id').notNull(),
    sequenceKey: varchar('sequence_key', { length: 60 }).notNull(),
    nextValue: bigint('next_value', { mode: 'number' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.sequenceKey] })],
);

// -- orders ------------------------------------------------------------------------------------
export const productionOrderTable = production.table('production_order', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderNumber: varchar('order_number', { length: 40 }).notNull(),
  itemId: uuid('item_id').notNull(),
  itemCode: varchar('item_code', { length: 40 }).notNull(),
  itemName: varchar('item_name', { length: 200 }).notNull(),
  uom: varchar('uom', { length: 10 }).notNull(),
  bomId: uuid('bom_id'),
  bomNumber: varchar('bom_number', { length: 40 }),
  bomRevision: integer('bom_revision'),
  routingId: uuid('routing_id'),
  routingNumber: varchar('routing_number', { length: 40 }),
  routingRevision: integer('routing_revision'),
  plannedQuantity: qty('planned_quantity').notNull(),
  releasedQuantity: qty('released_quantity'),
  finishedGoodQuantity: qty('finished_good_quantity').notNull(),
  scrapQuantity: qty('scrap_quantity').notNull(),
  reworkPendingQuantity: qty('rework_pending_quantity').notNull(),
  priority: integer('priority').notNull(),
  status: varchar('status', { length: 20 }).$type<OrderStatus>().notNull(),
  heldFromStatus: varchar('held_from_status', { length: 20 }).$type<OrderStatus>(),
  plannedStartAt: ts('planned_start_at'),
  plannedEndAt: ts('planned_end_at'),
  actualStartAt: ts('actual_start_at'),
  actualEndAt: ts('actual_end_at'),
  snapshotAt: ts('snapshot_at'),
  notes: text('notes'),
  // Published schedule (planning projection, written only by the planning consumer).
  scheduleId: uuid('schedule_id'),
  scheduleNumber: varchar('schedule_number', { length: 40 }),
  scheduleVersionId: uuid('schedule_version_id'),
  scheduleVersionNo: integer('schedule_version_no'),
  scheduledStartAt: ts('scheduled_start_at'),
  scheduledEndAt: ts('scheduled_end_at'),
  schedulePublishedAt: ts('schedule_published_at'),
  ...audit,
});

export const operationTable = production.table('production_order_operation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderId: uuid('order_id').notNull(),
  sourceOperationId: uuid('source_operation_id').notNull(),
  operationCode: varchar('operation_code', { length: 20 }).notNull(),
  sequence: integer('sequence').notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  instructions: text('instructions'),
  documentId: uuid('document_id'),
  workCenterId: uuid('work_center_id').notNull(),
  workstationId: uuid('workstation_id'),
  setupMinutes: minutes('setup_minutes').notNull(),
  runMinutesPerUnit: minutes('run_minutes_per_unit').notNull(),
  plannedDurationMinutes: numeric('planned_duration_minutes', {
    precision: 18,
    scale: 4,
  }).notNull(),
  isMandatory: boolean('is_mandatory').notNull(),
  status: varchar('status', { length: 20 }).$type<OperationStatus>().notNull(),
  inputQuantity: qty('input_quantity').notNull(),
  processedQuantity: qty('processed_quantity').notNull(),
  goodQuantity: qty('good_quantity').notNull(),
  scrapQuantity: qty('scrap_quantity').notNull(),
  reworkQuantity: qty('rework_quantity').notNull(),
  actualStartAt: ts('actual_start_at'),
  actualEndAt: ts('actual_end_at'),
  // Published schedule (planning projection, written only by the planning consumer).
  scheduledStartAt: ts('scheduled_start_at'),
  scheduledEndAt: ts('scheduled_end_at'),
  scheduledResourceType: varchar('scheduled_resource_type', { length: 20 }),
  scheduledResourceId: uuid('scheduled_resource_id'),
  scheduledQuantity: qty('scheduled_quantity'),
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

export const dependencyTable = production.table(
  'production_order_operation_dependency',
  {
    tenantId: uuid('tenant_id').notNull(),
    siteId: uuid('site_id').notNull(),
    orderId: uuid('order_id').notNull(),
    predecessorId: uuid('predecessor_id').notNull(),
    successorId: uuid('successor_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.predecessorId, t.successorId] })],
);

export interface MaterialAlternative {
  item_id: string;
  quantity_per: string;
  uom: string;
  priority: number;
}

export const materialTable = production.table('production_order_material', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderId: uuid('order_id').notNull(),
  lineNo: integer('line_no').notNull(),
  itemId: uuid('item_id').notNull(),
  itemCode: varchar('item_code', { length: 40 }).notNull(),
  itemName: varchar('item_name', { length: 200 }).notNull(),
  uom: varchar('uom', { length: 10 }).notNull(),
  quantityPer: qty('quantity_per').notNull(),
  scrapPercentage: numeric('scrap_percentage', { precision: 7, scale: 4 }).notNull(),
  requiredQuantity: qty('required_quantity').notNull(),
  isOptional: boolean('is_optional').notNull(),
  consumeAtOperationId: uuid('consume_at_operation_id'),
  consumeAtOperationCode: varchar('consume_at_operation_code', { length: 20 }),
  issueMethod: varchar('issue_method', { length: 20 }).$type<IssueMethod>().notNull(),
  procurement: varchar('procurement', { length: 10 }).$type<'make' | 'buy'>().notNull(),
  phantomPath: jsonb('phantom_path').$type<string[]>().notNull(),
  alternatives: jsonb('alternatives').$type<MaterialAlternative[]>().notNull(),
  sourceBomId: uuid('source_bom_id').notNull(),
  sourceBomItemId: uuid('source_bom_item_id').notNull(),
});

export const workOrderTable = production.table('work_order', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderId: uuid('order_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  workOrderNumber: varchar('work_order_number', { length: 40 }).notNull(),
  workCenterId: uuid('work_center_id').notNull(),
  workstationId: uuid('workstation_id'),
  plannedQuantity: qty('planned_quantity').notNull(),
  processedQuantity: qty('processed_quantity').notNull(),
  goodQuantity: qty('good_quantity').notNull(),
  scrapQuantity: qty('scrap_quantity').notNull(),
  reworkQuantity: qty('rework_quantity').notNull(),
  status: varchar('status', { length: 20 }).$type<WorkOrderStatus>().notNull(),
  heldFromStatus: varchar('held_from_status', { length: 20 }).$type<WorkOrderStatus>(),
  plannedStartAt: ts('planned_start_at'),
  plannedEndAt: ts('planned_end_at'),
  actualStartAt: ts('actual_start_at'),
  actualEndAt: ts('actual_end_at'),
  assignedBy: uuid('assigned_by'),
  assignedAt: ts('assigned_at'),
  notes: text('notes'),
  plannedDatesSource: varchar('planned_dates_source', { length: 10 })
    .$type<PlannedDatesSource>()
    .notNull()
    .default('order'),
  ...audit,
});

export const recordTable = production.table('production_record', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  recordType: varchar('record_type', { length: 20 }).$type<RecordType>().notNull(),
  orderId: uuid('order_id').notNull(),
  operationId: uuid('operation_id').notNull(),
  workOrderId: uuid('work_order_id').notNull(),
  workstationId: uuid('workstation_id'),
  goodQuantity: qty('good_quantity').notNull(),
  scrapQuantity: qty('scrap_quantity').notNull(),
  reworkQuantity: qty('rework_quantity').notNull(),
  scrapReason: varchar('scrap_reason', { length: 100 }),
  occurredAt: ts('occurred_at').notNull(),
  recordedAt: ts('recorded_at').notNull(),
  recordedBy: uuid('recorded_by').notNull(),
  notes: text('notes'),
  reversesRecordId: uuid('reverses_record_id'),
});

/** Migration 0004: release approval (J §13.1, Saga 4). */
export const productionPolicyTable = production.table('production_policy', {
  tenantId: uuid('tenant_id').primaryKey(),
  releaseRequiresApproval: boolean('release_requires_approval').notNull().default(false),
  approvalEngine: varchar('approval_engine', { length: 20 }).notNull().default('module'),
  version: integer('version').notNull(),
  updatedAt: ts('updated_at').notNull(),
  updatedBy: uuid('updated_by'),
});
export const releaseRequestTable = production.table('release_request', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  orderId: uuid('order_id').notNull(),
  requestNumber: varchar('request_number', { length: 30 }).notNull(),
  status: varchar('status', { length: 30 }).notNull(),
  engine: varchar('engine', { length: 20 }).notNull(),
  reason: text('reason'),
  requestedBy: uuid('requested_by').notNull(),
  requestedAt: ts('requested_at').notNull(),
  decidedBy: uuid('decided_by'),
  decidedAt: ts('decided_at'),
  outcomeReason: text('outcome_reason'),
  version: integer('version').notNull(),
});

export const PRODUCTION_TABLES = [
  siteRefTable,
  itemRefTable,
  workCenterRefTable,
  workstationRefTable,
  bomRefTable,
  routingRefTable,
  numberSequenceTable,
  productionOrderTable,
  operationTable,
  dependencyTable,
  materialTable,
  workOrderTable,
  recordTable,
  productionPolicyTable,
  releaseRequestTable,
];
