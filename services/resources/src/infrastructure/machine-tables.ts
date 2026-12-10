/**
 * Drizzle model of the Machine & Asset tables (migration 0002_machine_asset). The drift
 * check (verifySchema) compares it with the migrated database column by column.
 */
import {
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
  AssignmentType,
  AvailabilitySource,
  AvailabilityStatus,
  AvailabilityType,
  CapabilityType,
  CatalogStatus,
  Connectivity,
  Criticality,
  DowntimeReasonCategory,
  HealthStatus,
  IntegrationStatus,
  IntegrationType,
  LifecycleStatus,
  LimitKind,
  LocationType,
  MachineEventSource,
  MeasurementType,
  MeterSource,
  MeterType,
  OperationalStatus,
  OwnershipType,
  ReadingQuality,
  ReadingSource,
  ReadingType,
  SensorStatus,
  SensorType,
  Severity,
  SpecSource,
  StatusMode,
  StatusSource,
  ThresholdType,
  ValueKind,
} from '@mom/contracts';

const resources = pgSchema('resources');
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const num = (name: string) => numeric(name, { precision: 18, scale: 6 });
const day = (name: string) => date(name, { mode: 'string' });

const audit = {
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
};

const catalogColumns = {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  status: varchar('status', { length: 20 }).$type<CatalogStatus>().notNull(),
  ...audit,
};

/** Projection of organization departments (mom.organization.department.state.v1). */
export const departmentRefTable = resources.table('department_ref', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id'),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).notNull(),
  version: integer('version').notNull(),
  syncedAt: ts('synced_at').notNull(),
});

// -- catalogs --------------------------------------------------------------------------------------
export const machineCategoryTable = resources.table('machine_category', catalogColumns);

export const machineManufacturerTable = resources.table('machine_manufacturer', {
  ...catalogColumns,
  website: varchar('website', { length: 300 }),
  countryCode: varchar('country_code', { length: 2 }),
});

export const downtimeReasonTable = resources.table('machine_downtime_reason', {
  ...catalogColumns,
  reasonCategory: varchar('reason_category', { length: 20 })
    .$type<DowntimeReasonCategory>()
    .notNull(),
});

export const capabilityDefinitionTable = resources.table('capability_definition', {
  ...catalogColumns,
  capabilityType: varchar('capability_type', { length: 20 }).$type<CapabilityType>().notNull(),
});

export const specificationDefinitionTable = resources.table('machine_specification_definition', {
  ...catalogColumns,
  categoryId: uuid('category_id'),
  valueKind: varchar('value_kind', { length: 10 }).$type<ValueKind>().notNull(),
  unit: varchar('unit', { length: 20 }),
  isCritical: boolean('is_critical').notNull(),
  sortOrder: integer('sort_order').notNull(),
});

// -- locations and machines ------------------------------------------------------------------------
export const assetLocationTable = resources.table('asset_location', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  parentLocationId: uuid('parent_location_id'),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  locationType: varchar('location_type', { length: 20 }).$type<LocationType>().notNull(),
  description: text('description'),
  status: varchar('status', { length: 20 }).$type<CatalogStatus>().notNull(),
  ...audit,
});

export const machineTable = resources.table('machine', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineCode: varchar('machine_code', { length: 40 }).notNull(),
  assetNumber: varchar('asset_number', { length: 60 }),
  name: varchar('name', { length: 200 }).notNull(),
  description: text('description'),
  categoryId: uuid('category_id').notNull(),
  manufacturerId: uuid('manufacturer_id'),
  model: varchar('model', { length: 120 }),
  serialNumber: varchar('serial_number', { length: 120 }),
  yearBuilt: integer('year_built'),
  ownershipType: varchar('ownership_type', { length: 20 }).$type<OwnershipType>().notNull(),
  ownerName: varchar('owner_name', { length: 200 }),
  purchaseDate: day('purchase_date'),
  installationDate: day('installation_date'),
  commissioningDate: day('commissioning_date'),
  warrantyStartDate: day('warranty_start_date'),
  warrantyEndDate: day('warranty_end_date'),
  criticality: varchar('criticality', { length: 1 }).$type<Criticality>().notNull(),
  parentMachineId: uuid('parent_machine_id'),
  locationId: uuid('location_id'),
  workCenterId: uuid('work_center_id'),
  productionLineId: uuid('production_line_id'),
  departmentId: uuid('department_id'),
  lifecycleStatus: varchar('lifecycle_status', { length: 30 }).$type<LifecycleStatus>().notNull(),
  operationalStatus: varchar('operational_status', { length: 30 })
    .$type<OperationalStatus>()
    .notNull(),
  statusSince: ts('status_since').notNull(),
  statusSource: varchar('status_source', { length: 20 }).$type<StatusSource>().notNull(),
  statusReasonCodeId: uuid('status_reason_code_id'),
  statusReason: text('status_reason'),
  statusMode: varchar('status_mode', { length: 20 }).$type<StatusMode>().notNull(),
  notes: text('notes'),
  ...audit,
});

export const locationHistoryTable = resources.table('machine_location_history', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  fromLocationId: uuid('from_location_id'),
  toLocationId: uuid('to_location_id').notNull(),
  effectiveFrom: ts('effective_from').notNull(),
  effectiveTo: ts('effective_to'),
  reason: text('reason'),
  movedBy: uuid('moved_by'),
  createdAt: ts('created_at').notNull(),
});

export const assignmentTable = resources.table('machine_workstation_assignment', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  workstationId: uuid('workstation_id').notNull(),
  assignmentType: varchar('assignment_type', { length: 20 }).$type<AssignmentType>().notNull(),
  effectiveFrom: ts('effective_from').notNull(),
  effectiveTo: ts('effective_to'),
  reason: text('reason'),
  createdBy: uuid('created_by'),
  endedBy: uuid('ended_by'),
  createdAt: ts('created_at').notNull(),
});

// -- specifications and capabilities ---------------------------------------------------------------
export const specificationTable = resources.table('machine_specification', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  definitionId: uuid('definition_id'),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  valueKind: varchar('value_kind', { length: 10 }).$type<ValueKind>().notNull(),
  numericValue: num('numeric_value'),
  textValue: varchar('text_value', { length: 500 }),
  booleanValue: boolean('boolean_value'),
  unit: varchar('unit', { length: 20 }),
  minimumValue: num('minimum_value'),
  maximumValue: num('maximum_value'),
  source: varchar('source', { length: 20 }).$type<SpecSource>().notNull(),
  isCritical: boolean('is_critical').notNull(),
  effectiveFrom: ts('effective_from').notNull(),
  effectiveTo: ts('effective_to'),
  supersedesId: uuid('supersedes_id'),
  changeReason: text('change_reason'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull(),
});

export const capabilityTable = resources.table('machine_capability', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  capabilityDefinitionId: uuid('capability_definition_id').notNull(),
  notes: text('notes'),
  configuration: jsonb('configuration').$type<Record<string, unknown>>(),
  effectiveFrom: ts('effective_from').notNull(),
  effectiveTo: ts('effective_to'),
  supersedesId: uuid('supersedes_id'),
  changeReason: text('change_reason'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull(),
});

export const capabilityLimitTable = resources.table('machine_capability_limit', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  capabilityId: uuid('capability_id').notNull(),
  parameterCode: varchar('parameter_code', { length: 40 }).notNull(),
  parameterName: varchar('parameter_name', { length: 200 }).notNull(),
  limitKind: varchar('limit_kind', { length: 10 }).$type<LimitKind>().notNull(),
  minimumValue: num('minimum_value'),
  maximumValue: num('maximum_value'),
  unit: varchar('unit', { length: 20 }),
  allowedValues: text('allowed_values').array(),
});

// -- status, availability, meters ------------------------------------------------------------------
export const stateIntervalTable = resources.table('machine_state_interval', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  status: varchar('status', { length: 30 }).$type<OperationalStatus>().notNull(),
  startedAt: ts('started_at').notNull(),
  endedAt: ts('ended_at'),
  reasonCodeId: uuid('reason_code_id'),
  reason: text('reason'),
  sourceType: varchar('source_type', { length: 20 }).$type<StatusSource>().notNull(),
  sourceReference: varchar('source_reference', { length: 200 }),
  recordedBy: uuid('recorded_by'),
  originalStatus: varchar('original_status', { length: 30 }).$type<OperationalStatus>(),
  correctedAt: ts('corrected_at'),
  correctedBy: uuid('corrected_by'),
  createdAt: ts('created_at').notNull(),
});

export const availabilityPeriodTable = resources.table('machine_availability_period', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  availabilityType: varchar('availability_type', { length: 30 })
    .$type<AvailabilityType>()
    .notNull(),
  startAt: ts('start_at').notNull(),
  endAt: ts('end_at').notNull(),
  reason: text('reason'),
  sourceType: varchar('source_type', { length: 20 }).$type<AvailabilitySource>().notNull(),
  sourceReference: varchar('source_reference', { length: 200 }),
  status: varchar('status', { length: 20 }).$type<AvailabilityStatus>().notNull(),
  cancelledReason: text('cancelled_reason'),
  ...audit,
});

export const meterTable = resources.table('machine_meter', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  meterType: varchar('meter_type', { length: 30 }).$type<MeterType>().notNull(),
  unit: varchar('unit', { length: 20 }).notNull(),
  source: varchar('source', { length: 10 }).$type<MeterSource>().notNull(),
  sensorId: uuid('sensor_id'),
  maxRatePerHour: num('max_rate_per_hour'),
  lifetimeOffset: num('lifetime_offset').notNull(),
  currentValue: num('current_value'),
  currentLifetimeValue: num('current_lifetime_value'),
  currentReadingAt: ts('current_reading_at'),
  status: varchar('status', { length: 20 }).$type<CatalogStatus>().notNull(),
  ...audit,
});

export const meterReadingTable = resources.table('machine_meter_reading', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  meterId: uuid('meter_id').notNull(),
  readingType: varchar('reading_type', { length: 20 }).$type<ReadingType>().notNull(),
  value: num('value').notNull(),
  lifetimeValue: num('lifetime_value').notNull(),
  delta: num('delta').notNull(),
  recordedAt: ts('recorded_at').notNull(),
  sourceType: varchar('source_type', { length: 20 }).$type<ReadingSource>().notNull(),
  sourceReference: varchar('source_reference', { length: 200 }),
  isAbnormal: boolean('is_abnormal').notNull(),
  abnormalReason: text('abnormal_reason'),
  correctsReadingId: uuid('corrects_reading_id'),
  correctedByReadingId: uuid('corrected_by_reading_id'),
  reason: text('reason'),
  recordedBy: uuid('recorded_by'),
  createdAt: ts('created_at').notNull(),
});

// -- sensors and telemetry -------------------------------------------------------------------------
export const integrationTable = resources.table('sensor_integration', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  code: varchar('code', { length: 40 }).notNull(),
  name: varchar('name', { length: 200 }).notNull(),
  integrationType: varchar('integration_type', { length: 20 }).$type<IntegrationType>().notNull(),
  keyHash: varchar('key_hash', { length: 64 }).notNull(),
  keyHint: varchar('key_hint', { length: 20 }).notNull(),
  status: varchar('status', { length: 20 }).$type<IntegrationStatus>().notNull(),
  lastUsedAt: ts('last_used_at'),
  ...audit,
});

export const sensorTable = resources.table('sensor', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id'),
  integrationId: uuid('integration_id'),
  sensorCode: varchar('sensor_code', { length: 40 }).notNull(),
  externalId: varchar('external_id', { length: 200 }),
  name: varchar('name', { length: 200 }).notNull(),
  sensorType: varchar('sensor_type', { length: 20 }).$type<SensorType>().notNull(),
  measurementType: varchar('measurement_type', { length: 30 }).$type<MeasurementType>().notNull(),
  unit: varchar('unit', { length: 20 }),
  manufacturerId: uuid('manufacturer_id'),
  model: varchar('model', { length: 120 }),
  serialNumber: varchar('serial_number', { length: 120 }),
  installationDate: day('installation_date'),
  installedAt: ts('installed_at'),
  samplingIntervalSeconds: integer('sampling_interval_seconds'),
  staleAfterSeconds: integer('stale_after_seconds').notNull(),
  status: varchar('status', { length: 20 }).$type<SensorStatus>().notNull(),
  connectivity: varchar('connectivity', { length: 10 }).$type<Connectivity>().notNull(),
  healthStatus: varchar('health_status', { length: 10 }).$type<HealthStatus>().notNull(),
  lastSeenAt: ts('last_seen_at'),
  lastRecordedAt: ts('last_recorded_at'),
  lastNumericValue: num('last_numeric_value'),
  lastTextValue: varchar('last_text_value', { length: 200 }),
  lastQuality: varchar('last_quality', { length: 10 }).$type<ReadingQuality>(),
  ...audit,
});

export const sensorReadingTable = resources.table('machine_sensor_reading', {
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  sensorId: uuid('sensor_id').notNull(),
  machineId: uuid('machine_id'),
  measurementType: varchar('measurement_type', { length: 30 }).notNull(),
  numericValue: num('numeric_value'),
  textValue: varchar('text_value', { length: 200 }),
  unit: varchar('unit', { length: 20 }),
  quality: varchar('quality', { length: 10 }).$type<ReadingQuality>().notNull(),
  recordedAt: ts('recorded_at').notNull(),
  receivedAt: ts('received_at').notNull(),
  integrationId: uuid('integration_id'),
  sourceReference: varchar('source_reference', { length: 200 }),
});

export const sensorReadingHourlyTable = resources.table('machine_sensor_reading_hourly', {
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  sensorId: uuid('sensor_id').notNull(),
  machineId: uuid('machine_id'),
  bucketStart: ts('bucket_start').notNull(),
  readingCount: integer('reading_count').notNull(),
  minValue: num('min_value'),
  maxValue: num('max_value'),
  avgValue: num('avg_value'),
  sumValue: numeric('sum_value', { precision: 24, scale: 6 }),
  lastValue: num('last_value'),
  lastRecordedAt: ts('last_recorded_at').notNull(),
});

export const thresholdTable = resources.table('sensor_threshold', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  sensorId: uuid('sensor_id').notNull(),
  thresholdType: varchar('threshold_type', { length: 10 }).$type<ThresholdType>().notNull(),
  severity: varchar('severity', { length: 10 }).$type<Severity>().notNull(),
  value: num('value').notNull(),
  status: varchar('status', { length: 20 }).$type<CatalogStatus>().notNull(),
  ...audit,
});

export const violationTable = resources.table('sensor_threshold_violation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  sensorId: uuid('sensor_id').notNull(),
  machineId: uuid('machine_id'),
  thresholdId: uuid('threshold_id').notNull(),
  thresholdType: varchar('threshold_type', { length: 10 }).$type<ThresholdType>().notNull(),
  severity: varchar('severity', { length: 10 }).$type<Severity>().notNull(),
  thresholdValue: num('threshold_value').notNull(),
  startedAt: ts('started_at').notNull(),
  endedAt: ts('ended_at'),
  firstValue: num('first_value').notNull(),
  peakValue: num('peak_value').notNull(),
  lastValue: num('last_value').notNull(),
  createdAt: ts('created_at').notNull(),
});

export const connectivityEventTable = resources.table('sensor_connectivity_event', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  sensorId: uuid('sensor_id').notNull(),
  machineId: uuid('machine_id'),
  connectivity: varchar('connectivity', { length: 10 }).$type<Connectivity>().notNull(),
  occurredAt: ts('occurred_at').notNull(),
  detail: text('detail'),
  createdAt: ts('created_at').notNull(),
});

// -- timeline --------------------------------------------------------------------------------------
export const machineEventTable = resources.table('machine_event', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id').notNull(),
  machineId: uuid('machine_id').notNull(),
  eventType: varchar('event_type', { length: 100 }).notNull(),
  occurredAt: ts('occurred_at').notNull(),
  sourceType: varchar('source_type', { length: 20 }).$type<MachineEventSource>().notNull(),
  sourceReference: varchar('source_reference', { length: 200 }),
  summary: varchar('summary', { length: 500 }).notNull(),
  details: jsonb('details').$type<Record<string, unknown>>().notNull(),
  isCorrection: boolean('is_correction').notNull(),
  correctsEventId: uuid('corrects_event_id'),
  recordedBy: uuid('recorded_by'),
  createdAt: ts('created_at').notNull(),
});

/** Latest planning schedule version mirrored as machine reservations (one row per schedule). */
export const planningScheduleMirrorTable = resources.table(
  'planning_schedule_mirror',
  {
    tenantId: uuid('tenant_id').notNull(),
    scheduleId: uuid('schedule_id').notNull(),
    scheduleNumber: varchar('schedule_number', { length: 40 }).notNull(),
    versionNo: integer('version_no').notNull(),
    publishedAt: ts('published_at'),
    releasedAt: ts('released_at'),
    updatedAt: ts('updated_at').notNull(),
  },
  (t) => [primaryKey({ name: 'pk_planning_schedule_mirror', columns: [t.tenantId, t.scheduleId] })],
);

/** Planning's workstation bookings of the published schedules (read model, �12.2). */
export const planningWorkstationReservationTable = resources.table(
  'planning_workstation_reservation',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    siteId: uuid('site_id').notNull(),
    workstationId: uuid('workstation_id').notNull(),
    scheduleId: uuid('schedule_id').notNull(),
    scheduleNumber: varchar('schedule_number', { length: 40 }).notNull(),
    versionId: uuid('version_id').notNull(),
    versionNo: integer('version_no').notNull(),
    scheduledOperationId: uuid('scheduled_operation_id').notNull(),
    productionOrderId: uuid('production_order_id').notNull(),
    orderNumber: varchar('order_number', { length: 40 }).notNull(),
    operationCode: varchar('operation_code', { length: 40 }),
    quantity: num('quantity').notNull(),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    createdAt: ts('created_at').notNull(),
  },
);

export const MACHINE_TABLES = [
  departmentRefTable,
  machineCategoryTable,
  machineManufacturerTable,
  downtimeReasonTable,
  capabilityDefinitionTable,
  specificationDefinitionTable,
  assetLocationTable,
  machineTable,
  locationHistoryTable,
  assignmentTable,
  specificationTable,
  capabilityTable,
  capabilityLimitTable,
  stateIntervalTable,
  availabilityPeriodTable,
  meterTable,
  meterReadingTable,
  integrationTable,
  sensorTable,
  sensorReadingTable,
  sensorReadingHourlyTable,
  thresholdTable,
  violationTable,
  connectivityEventTable,
  machineEventTable,
  planningScheduleMirrorTable,
  planningWorkstationReservationTable,
];
