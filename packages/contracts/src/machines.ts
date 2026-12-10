/**
 * Machine & Asset Management contract (docs/DEV_SECTIONS/C-machine-asset-management.md):
 * machines, catalogs, locations, specifications, capabilities, operational status,
 * utilization, availability, meters, sensors, telemetry and the equipment timeline.
 * Served by resources-service.
 */
import { z } from 'zod';
import { Decimal, DecimalString, IsoDate, IsoDateTime, Uuid } from './common';

const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().min(1).max(200);
const Description = z.string().max(4000);
const Reason = z.string().trim().max(1000);
const Unit = z.string().trim().min(1).max(20);

// -- enums -----------------------------------------------------------------------------------------
export const CatalogStatus = z.enum(['active', 'inactive']);
export type CatalogStatus = z.infer<typeof CatalogStatus>;
export const CATALOG_ACTIONS = ['activate', 'deactivate'] as const;
export type CatalogAction = (typeof CATALOG_ACTIONS)[number];

export const LifecycleStatus = z.enum([
  'registered',
  'commissioning',
  'active',
  'temporarily_decommissioned',
  'retired',
  'disposed',
]);
export type LifecycleStatus = z.infer<typeof LifecycleStatus>;
export const MACHINE_LIFECYCLE_ACTIONS = [
  'start_commissioning',
  'activate',
  'decommission',
  'retire',
  'dispose',
] as const;
export type MachineLifecycleAction = (typeof MACHINE_LIFECYCLE_ACTIONS)[number];

export const OPERATIONAL_STATUSES = [
  'running',
  'idle',
  'setup',
  'changeover',
  'planned_downtime',
  'unplanned_downtime',
  'under_maintenance',
  'faulted',
  'waiting_for_material',
  'waiting_for_operator',
  'waiting_for_production',
  'offline',
  'unknown',
] as const;
export const OperationalStatus = z.enum(OPERATIONAL_STATUSES);
export type OperationalStatus = z.infer<typeof OperationalStatus>;

/** How utilization classifies each status (§4.5). */
export const STATUS_CLASSES = [
  'running',
  'idle',
  'setup',
  'planned_stop',
  'maintenance',
  'unplanned_stop',
  'not_scheduled',
  'unknown',
] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];
export const STATUS_CLASS: Record<OperationalStatus, StatusClass> = {
  running: 'running',
  idle: 'idle',
  waiting_for_material: 'idle',
  waiting_for_operator: 'idle',
  waiting_for_production: 'idle',
  setup: 'setup',
  changeover: 'setup',
  planned_downtime: 'planned_stop',
  under_maintenance: 'maintenance',
  unplanned_downtime: 'unplanned_stop',
  faulted: 'unplanned_stop',
  offline: 'not_scheduled',
  unknown: 'unknown',
};
/** Statuses during which the machine cannot produce (availability "now"). */
export const STOP_STATUSES: readonly OperationalStatus[] = [
  'planned_downtime',
  'unplanned_downtime',
  'under_maintenance',
  'faulted',
  'offline',
];
export const DOWNTIME_STATUSES: readonly OperationalStatus[] = ['unplanned_downtime', 'faulted'];

export const StatusSource = z.enum([
  'manual',
  'sensor',
  'integration',
  'production',
  'maintenance',
  'system',
]);
export type StatusSource = z.infer<typeof StatusSource>;
export const StatusMode = z.enum(['manual', 'automatic', 'production']);
export type StatusMode = z.infer<typeof StatusMode>;

export const OwnershipType = z.enum(['owned', 'leased', 'rented', 'customer_owned', 'other']);
export type OwnershipType = z.infer<typeof OwnershipType>;
export const Criticality = z.enum(['A', 'B', 'C']);
export type Criticality = z.infer<typeof Criticality>;

export const LocationType = z.enum([
  'building',
  'floor',
  'area',
  'zone',
  'line_area',
  'cell',
  'room',
  'yard',
  'other',
]);
export type LocationType = z.infer<typeof LocationType>;

export const DowntimeReasonCategory = z.enum([
  'planned',
  'unplanned',
  'maintenance',
  'external',
  'quality',
  'other',
]);
export type DowntimeReasonCategory = z.infer<typeof DowntimeReasonCategory>;

export const CapabilityType = z.enum([
  'process',
  'material',
  'dimension',
  'weight',
  'precision',
  'speed',
  'power',
  'other',
]);
export type CapabilityType = z.infer<typeof CapabilityType>;

export const ValueKind = z.enum(['numeric', 'text', 'boolean']);
export type ValueKind = z.infer<typeof ValueKind>;
export const SpecSource = z.enum([
  'manufacturer_rated',
  'nameplate',
  'measured',
  'engineering',
  'other',
]);
export type SpecSource = z.infer<typeof SpecSource>;
export const LimitKind = z.enum(['range', 'set']);
export type LimitKind = z.infer<typeof LimitKind>;

export const AssignmentType = z.enum(['primary', 'secondary', 'alternative']);
export type AssignmentType = z.infer<typeof AssignmentType>;

export const AvailabilityType = z.enum([
  'reserved',
  'planned_maintenance',
  'unavailable',
  'restricted',
]);
export type AvailabilityType = z.infer<typeof AvailabilityType>;
export const AvailabilitySource = z.enum([
  'manual',
  'planning',
  'production',
  'maintenance',
  'system',
]);
export type AvailabilitySource = z.infer<typeof AvailabilitySource>;
export const AvailabilityStatus = z.enum(['active', 'cancelled']);
export type AvailabilityStatus = z.infer<typeof AvailabilityStatus>;

export const MeterType = z.enum([
  'running_hours',
  'engine_hours',
  'spindle_hours',
  'operating_cycles',
  'production_cycles',
  'start_stop_count',
  'energy',
  'distance',
  'other',
]);
export type MeterType = z.infer<typeof MeterType>;
export const HOUR_METERS: readonly MeterType[] = ['running_hours', 'engine_hours', 'spindle_hours'];
export const MeterSource = z.enum(['manual', 'sensor']);
export type MeterSource = z.infer<typeof MeterSource>;
export const ReadingType = z.enum(['reading', 'reset', 'replacement', 'correction']);
export type ReadingType = z.infer<typeof ReadingType>;
export const ReadingSource = z.enum(['manual', 'sensor', 'integration', 'maintenance', 'system']);
export type ReadingSource = z.infer<typeof ReadingSource>;

export const SensorType = z.enum(['physical', 'virtual', 'plc_tag', 'gateway_channel']);
export type SensorType = z.infer<typeof SensorType>;
export const SensorStatus = z.enum(['active', 'inactive', 'retired']);
export type SensorStatus = z.infer<typeof SensorStatus>;
export const SENSOR_ACTIONS = ['activate', 'deactivate', 'retire'] as const;
export type SensorAction = (typeof SENSOR_ACTIONS)[number];
export const Connectivity = z.enum(['unknown', 'online', 'stale']);
export type Connectivity = z.infer<typeof Connectivity>;
export const HealthStatus = z.enum(['unknown', 'ok', 'degraded', 'faulty']);
export type HealthStatus = z.infer<typeof HealthStatus>;
export const ReadingQuality = z.enum(['good', 'uncertain', 'bad']);
export type ReadingQuality = z.infer<typeof ReadingQuality>;

export const IntegrationType = z.enum([
  'mqtt_bridge',
  'opc_ua_gateway',
  'scada',
  'plc_gateway',
  'rest',
  'iot_platform',
  'edge_device',
  'other',
]);
export type IntegrationType = z.infer<typeof IntegrationType>;
export const IntegrationStatus = z.enum(['active', 'revoked']);
export type IntegrationStatus = z.infer<typeof IntegrationStatus>;

export const ThresholdType = z.enum(['max', 'min']);
export type ThresholdType = z.infer<typeof ThresholdType>;
export const Severity = z.enum(['warning', 'critical']);
export type Severity = z.infer<typeof Severity>;

export const MachineEventSource = z.enum([
  'user',
  'system',
  'integration',
  'sensor',
  'production',
  'maintenance',
]);
export type MachineEventSource = z.infer<typeof MachineEventSource>;

// -- measurement catalog (§4.9) --------------------------------------------------------------------
export interface MeasurementDefinition {
  label: string;
  kind: 'numeric' | 'text';
  /** Canonical unit; null = the sensor declares its own (type "other"). */
  unit: string | null;
  /** Accepted units → factor and offset to the canonical unit (canonical = v × factor + offset). */
  conversions: Record<string, { factor: string; offset?: string }>;
}

const same = (unit: string) => ({ [unit]: { factor: '1' } });

export const MEASUREMENT_TYPES = {
  temperature: {
    label: 'Temperature',
    kind: 'numeric',
    unit: 'C',
    conversions: {
      ...same('C'),
      K: { factor: '1', offset: '-273.15' },
      F: { factor: '0.5555555555555556', offset: '-17.77777777777778' },
    },
  },
  vibration: {
    label: 'Vibration (velocity RMS)',
    kind: 'numeric',
    unit: 'mm/s',
    conversions: { ...same('mm/s'), 'in/s': { factor: '25.4' } },
  },
  pressure: {
    label: 'Pressure',
    kind: 'numeric',
    unit: 'bar',
    conversions: {
      ...same('bar'),
      kPa: { factor: '0.01' },
      MPa: { factor: '10' },
      psi: { factor: '0.0689475729' },
    },
  },
  hydraulic_pressure: {
    label: 'Hydraulic pressure',
    kind: 'numeric',
    unit: 'bar',
    conversions: { ...same('bar'), MPa: { factor: '10' }, psi: { factor: '0.0689475729' } },
  },
  air_pressure: {
    label: 'Air pressure',
    kind: 'numeric',
    unit: 'bar',
    conversions: { ...same('bar'), kPa: { factor: '0.01' }, psi: { factor: '0.0689475729' } },
  },
  humidity: { label: 'Humidity', kind: 'numeric', unit: '%RH', conversions: same('%RH') },
  current: {
    label: 'Current',
    kind: 'numeric',
    unit: 'A',
    conversions: { ...same('A'), mA: { factor: '0.001' } },
  },
  voltage: {
    label: 'Voltage',
    kind: 'numeric',
    unit: 'V',
    conversions: { ...same('V'), kV: { factor: '1000' } },
  },
  power: {
    label: 'Power',
    kind: 'numeric',
    unit: 'kW',
    conversions: { ...same('kW'), W: { factor: '0.001' }, MW: { factor: '1000' } },
  },
  energy: {
    label: 'Energy',
    kind: 'numeric',
    unit: 'kWh',
    conversions: { ...same('kWh'), Wh: { factor: '0.001' }, MWh: { factor: '1000' } },
  },
  rpm: { label: 'Speed (RPM)', kind: 'numeric', unit: 'rpm', conversions: same('rpm') },
  flow_rate: {
    label: 'Flow rate',
    kind: 'numeric',
    unit: 'l/min',
    conversions: { ...same('l/min'), 'm3/h': { factor: '16.6666666666666667' } },
  },
  cycle_count: { label: 'Cycle count', kind: 'numeric', unit: 'count', conversions: same('count') },
  production_count: {
    label: 'Production count',
    kind: 'numeric',
    unit: 'count',
    conversions: same('count'),
  },
  running_state: { label: 'Running state', kind: 'text', unit: null, conversions: {} },
  alarm: { label: 'Alarm', kind: 'text', unit: null, conversions: {} },
  error_code: { label: 'Error code', kind: 'text', unit: null, conversions: {} },
  other: { label: 'Other', kind: 'numeric', unit: null, conversions: {} },
} as const satisfies Record<string, MeasurementDefinition>;

export type MeasurementType = keyof typeof MEASUREMENT_TYPES;
export const MeasurementType = z.enum(
  Object.keys(MEASUREMENT_TYPES) as [MeasurementType, ...MeasurementType[]],
);

/** Running-state signal values (case-insensitive) → operational status. */
export const RUNNING_STATE_MAP: Record<string, OperationalStatus> = {
  running: 'running',
  run: 'running',
  '1': 'running',
  idle: 'idle',
  stopped: 'idle',
  '0': 'idle',
  setup: 'setup',
  changeover: 'changeover',
  fault: 'faulted',
  faulted: 'faulted',
  alarm: 'faulted',
  off: 'offline',
  offline: 'offline',
};

// -- shared view pieces ----------------------------------------------------------------------------
const Audit = {
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
};

/** Transition-log entry, as in resources.ts (status history of lifecycles). */
const CatalogBase = {
  id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: CatalogStatus,
  allowed_actions: z.array(z.enum(CATALOG_ACTIONS)),
  ...Audit,
};

// -- catalogs --------------------------------------------------------------------------------------
export const CreateMachineCategoryBody = z.strictObject({
  code: Code,
  name: Name,
  description: Description.nullish(),
});
export type CreateMachineCategoryBody = z.input<typeof CreateMachineCategoryBody>;
export const UpdateMachineCategoryBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
});
export type UpdateMachineCategoryBody = z.input<typeof UpdateMachineCategoryBody>;
export const MachineCategory = z.object({ ...CatalogBase, machine_count: z.number().optional() });
export type MachineCategory = z.infer<typeof MachineCategory>;

export const CreateManufacturerBody = z.strictObject({
  code: Code,
  name: Name,
  description: Description.nullish(),
  website: z.string().trim().max(300).nullish(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/)
    .nullish(),
});
export type CreateManufacturerBody = z.input<typeof CreateManufacturerBody>;
export const UpdateManufacturerBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  website: z.string().trim().max(300).nullable().optional(),
  country_code: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/)
    .nullable()
    .optional(),
});
export type UpdateManufacturerBody = z.input<typeof UpdateManufacturerBody>;
export const MachineManufacturer = z.object({
  ...CatalogBase,
  website: z.string().nullable(),
  country_code: z.string().nullable(),
});
export type MachineManufacturer = z.infer<typeof MachineManufacturer>;

export const CreateDowntimeReasonBody = z.strictObject({
  code: Code,
  name: Name,
  description: Description.nullish(),
  reason_category: DowntimeReasonCategory.default('unplanned'),
});
export type CreateDowntimeReasonBody = z.input<typeof CreateDowntimeReasonBody>;
export const UpdateDowntimeReasonBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  reason_category: DowntimeReasonCategory.optional(),
});
export type UpdateDowntimeReasonBody = z.input<typeof UpdateDowntimeReasonBody>;
export const DowntimeReason = z.object({ ...CatalogBase, reason_category: DowntimeReasonCategory });
export type DowntimeReason = z.infer<typeof DowntimeReason>;

export const CreateCapabilityDefinitionBody = z.strictObject({
  code: Code,
  name: Name,
  description: Description.nullish(),
  capability_type: CapabilityType.default('process'),
});
export type CreateCapabilityDefinitionBody = z.input<typeof CreateCapabilityDefinitionBody>;
export const UpdateCapabilityDefinitionBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  capability_type: CapabilityType.optional(),
});
export type UpdateCapabilityDefinitionBody = z.input<typeof UpdateCapabilityDefinitionBody>;
export const CapabilityDefinition = z.object({ ...CatalogBase, capability_type: CapabilityType });
export type CapabilityDefinition = z.infer<typeof CapabilityDefinition>;

export const CreateSpecificationDefinitionBody = z.strictObject({
  code: Code,
  name: Name,
  description: Description.nullish(),
  category_id: Uuid.nullish(),
  value_kind: ValueKind.default('numeric'),
  unit: Unit.nullish(),
  is_critical: z.boolean().default(false),
  sort_order: z.number().int().min(0).max(10000).default(100),
});
export type CreateSpecificationDefinitionBody = z.input<typeof CreateSpecificationDefinitionBody>;
export const UpdateSpecificationDefinitionBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  category_id: Uuid.nullable().optional(),
  unit: Unit.nullable().optional(),
  is_critical: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(10000).optional(),
});
export type UpdateSpecificationDefinitionBody = z.input<typeof UpdateSpecificationDefinitionBody>;
export const SpecificationDefinition = z.object({
  ...CatalogBase,
  category_id: Uuid.nullable(),
  value_kind: ValueKind,
  unit: z.string().nullable(),
  is_critical: z.boolean(),
  sort_order: z.number().int(),
});
export type SpecificationDefinition = z.infer<typeof SpecificationDefinition>;

export const CatalogListQuery = z.object({
  status: CatalogStatus.optional(),
  q: z.string().max(100).optional(),
  category_id: Uuid.optional(),
});
export type CatalogListQuery = z.input<typeof CatalogListQuery>;

// -- locations -------------------------------------------------------------------------------------
export const CreateAssetLocationBody = z.strictObject({
  site_id: Uuid,
  parent_location_id: Uuid.nullish(),
  code: Code,
  name: Name,
  location_type: LocationType.default('area'),
  description: Description.nullish(),
});
export type CreateAssetLocationBody = z.input<typeof CreateAssetLocationBody>;
export const UpdateAssetLocationBody = z.strictObject({
  name: Name.optional(),
  location_type: LocationType.optional(),
  description: Description.nullable().optional(),
  parent_location_id: Uuid.nullable().optional(),
});
export type UpdateAssetLocationBody = z.input<typeof UpdateAssetLocationBody>;
export const AssetLocation = z.object({
  id: Uuid,
  site_id: Uuid,
  parent_location_id: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
  location_type: LocationType,
  description: z.string().nullable(),
  status: CatalogStatus,
  machine_count: z.number().int().optional(),
  allowed_actions: z.array(z.enum(CATALOG_ACTIONS)),
  ...Audit,
});
export type AssetLocation = z.infer<typeof AssetLocation>;
export const AssetLocationListQuery = z.object({
  site_id: Uuid.optional(),
  status: CatalogStatus.optional(),
  q: z.string().max(100).optional(),
});
export type AssetLocationListQuery = z.input<typeof AssetLocationListQuery>;

// -- machines --------------------------------------------------------------------------------------
const MachineFields = {
  asset_number: z.string().trim().min(1).max(60),
  name: Name,
  description: Description,
  category_id: Uuid,
  manufacturer_id: Uuid,
  model: z.string().trim().max(120),
  serial_number: z.string().trim().min(1).max(120),
  year_built: z.number().int().min(1900).max(2200),
  ownership_type: OwnershipType,
  owner_name: z.string().trim().max(200),
  purchase_date: IsoDate,
  installation_date: IsoDate,
  commissioning_date: IsoDate,
  warranty_start_date: IsoDate,
  warranty_end_date: IsoDate,
  criticality: Criticality,
  parent_machine_id: Uuid,
  location_id: Uuid,
  work_center_id: Uuid,
  production_line_id: Uuid,
  department_id: Uuid,
  status_mode: StatusMode,
  notes: Description,
};

export const CreateMachineBody = z.strictObject({
  site_id: Uuid,
  machine_code: Code,
  name: MachineFields.name,
  category_id: MachineFields.category_id,
  asset_number: MachineFields.asset_number.nullish(),
  description: MachineFields.description.nullish(),
  manufacturer_id: MachineFields.manufacturer_id.nullish(),
  model: MachineFields.model.nullish(),
  serial_number: MachineFields.serial_number.nullish(),
  year_built: MachineFields.year_built.nullish(),
  ownership_type: OwnershipType.default('owned'),
  owner_name: MachineFields.owner_name.nullish(),
  purchase_date: IsoDate.nullish(),
  installation_date: IsoDate.nullish(),
  commissioning_date: IsoDate.nullish(),
  warranty_start_date: IsoDate.nullish(),
  warranty_end_date: IsoDate.nullish(),
  criticality: Criticality.default('B'),
  parent_machine_id: Uuid.nullish(),
  location_id: Uuid.nullish(),
  work_center_id: Uuid.nullish(),
  production_line_id: Uuid.nullish(),
  department_id: Uuid.nullish(),
  status_mode: StatusMode.default('manual'),
  notes: Description.nullish(),
});
export type CreateMachineBody = z.input<typeof CreateMachineBody>;

/** Location is changed with POST /machines/{id}/relocate, never here. */
export const UpdateMachineBody = z.strictObject({
  name: Name.optional(),
  category_id: Uuid.optional(),
  asset_number: MachineFields.asset_number.nullable().optional(),
  description: Description.nullable().optional(),
  manufacturer_id: Uuid.nullable().optional(),
  model: MachineFields.model.nullable().optional(),
  serial_number: MachineFields.serial_number.nullable().optional(),
  year_built: MachineFields.year_built.nullable().optional(),
  ownership_type: OwnershipType.optional(),
  owner_name: MachineFields.owner_name.nullable().optional(),
  purchase_date: IsoDate.nullable().optional(),
  installation_date: IsoDate.nullable().optional(),
  commissioning_date: IsoDate.nullable().optional(),
  warranty_start_date: IsoDate.nullable().optional(),
  warranty_end_date: IsoDate.nullable().optional(),
  criticality: Criticality.optional(),
  parent_machine_id: Uuid.nullable().optional(),
  work_center_id: Uuid.nullable().optional(),
  production_line_id: Uuid.nullable().optional(),
  department_id: Uuid.nullable().optional(),
  status_mode: StatusMode.optional(),
  notes: Description.nullable().optional(),
});
export type UpdateMachineBody = z.input<typeof UpdateMachineBody>;

export const Machine = z.object({
  id: Uuid,
  site_id: Uuid,
  machine_code: z.string(),
  asset_number: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  category_id: Uuid,
  category_code: z.string().nullable().optional(),
  category_name: z.string().nullable().optional(),
  manufacturer_id: Uuid.nullable(),
  manufacturer_name: z.string().nullable().optional(),
  model: z.string().nullable(),
  serial_number: z.string().nullable(),
  year_built: z.number().int().nullable(),
  ownership_type: OwnershipType,
  owner_name: z.string().nullable(),
  purchase_date: z.string().nullable(),
  installation_date: z.string().nullable(),
  commissioning_date: z.string().nullable(),
  warranty_start_date: z.string().nullable(),
  warranty_end_date: z.string().nullable(),
  criticality: Criticality,
  parent_machine_id: Uuid.nullable(),
  location_id: Uuid.nullable(),
  location_code: z.string().nullable().optional(),
  location_name: z.string().nullable().optional(),
  work_center_id: Uuid.nullable(),
  production_line_id: Uuid.nullable(),
  department_id: Uuid.nullable(),
  lifecycle_status: LifecycleStatus,
  operational_status: OperationalStatus,
  status_since: z.string(),
  status_source: StatusSource,
  status_reason_code_id: Uuid.nullable(),
  status_reason: z.string().nullable(),
  status_mode: StatusMode,
  notes: z.string().nullable(),
  allowed_actions: z.array(z.enum(MACHINE_LIFECYCLE_ACTIONS)),
  ...Audit,
});
export type Machine = z.infer<typeof Machine>;

export const WorkstationAssignment = z.object({
  id: Uuid,
  machine_id: Uuid,
  workstation_id: Uuid,
  workstation_code: z.string().nullable().optional(),
  workstation_name: z.string().nullable().optional(),
  machine_code: z.string().nullable().optional(),
  machine_name: z.string().nullable().optional(),
  assignment_type: AssignmentType,
  effective_from: z.string(),
  effective_to: z.string().nullable(),
  reason: z.string().nullable(),
});
export type WorkstationAssignment = z.infer<typeof WorkstationAssignment>;

export const LocationRef = z.object({ id: Uuid, code: z.string(), name: z.string() });
export type LocationRef = z.infer<typeof LocationRef>;

export const MachineDetail = Machine.extend({
  location_path: z.array(LocationRef),
  assignments: z.array(WorkstationAssignment),
  sensor_count: z.number().int(),
  meter_count: z.number().int(),
  open_violations: z.number().int(),
});
export type MachineDetail = z.infer<typeof MachineDetail>;

export const MachineListQuery = z.object({
  site_id: Uuid.optional(),
  category_id: Uuid.optional(),
  lifecycle_status: LifecycleStatus.optional(),
  operational_status: OperationalStatus.optional(),
  location_id: Uuid.optional(),
  work_center_id: Uuid.optional(),
  production_line_id: Uuid.optional(),
  include_retired: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type MachineListQuery = z.input<typeof MachineListQuery>;

export const RelocateMachineBody = z.strictObject({
  location_id: Uuid,
  reason: Reason.nullish(),
  effective_at: IsoDateTime.nullish(),
});
export type RelocateMachineBody = z.input<typeof RelocateMachineBody>;

export const LocationHistoryEntry = z.object({
  id: Uuid,
  from_location_id: Uuid.nullable(),
  from_location: LocationRef.nullable(),
  to_location_id: Uuid,
  to_location: LocationRef.nullable(),
  effective_from: z.string(),
  effective_to: z.string().nullable(),
  reason: z.string().nullable(),
  moved_by: Uuid.nullable(),
});
export type LocationHistoryEntry = z.infer<typeof LocationHistoryEntry>;

export const AssignWorkstationBody = z.strictObject({
  workstation_id: Uuid,
  assignment_type: AssignmentType.default('primary'),
  reason: Reason.nullish(),
});
export type AssignWorkstationBody = z.input<typeof AssignWorkstationBody>;
export const ReasonBody = z.strictObject({ reason: Reason.nullish() });
export type ReasonBody = z.input<typeof ReasonBody>;

// -- specifications --------------------------------------------------------------------------------
export const SpecificationInput = z.strictObject({
  definition_id: Uuid.nullish(),
  code: Code.optional(),
  name: Name.optional(),
  value_kind: ValueKind.optional(),
  numeric_value: Decimal.nullish(),
  text_value: z.string().trim().max(500).nullish(),
  boolean_value: z.boolean().nullish(),
  unit: Unit.nullish(),
  minimum_value: Decimal.nullish(),
  maximum_value: Decimal.nullish(),
  source: SpecSource.default('manufacturer_rated'),
  is_critical: z.boolean().optional(),
  change_reason: Reason.nullish(),
});
export type SpecificationInput = z.input<typeof SpecificationInput>;

export const ReviseSpecificationBody = z.strictObject({
  numeric_value: Decimal.nullish(),
  text_value: z.string().trim().max(500).nullish(),
  boolean_value: z.boolean().nullish(),
  unit: Unit.nullish(),
  minimum_value: Decimal.nullish(),
  maximum_value: Decimal.nullish(),
  is_critical: z.boolean().optional(),
  change_reason: Reason.nullish(),
});
export type ReviseSpecificationBody = z.input<typeof ReviseSpecificationBody>;

export const MachineSpecification = z.object({
  id: Uuid,
  machine_id: Uuid,
  definition_id: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
  value_kind: ValueKind,
  numeric_value: DecimalString.nullable(),
  text_value: z.string().nullable(),
  boolean_value: z.boolean().nullable(),
  unit: z.string().nullable(),
  minimum_value: DecimalString.nullable(),
  maximum_value: DecimalString.nullable(),
  source: SpecSource,
  is_critical: z.boolean(),
  effective_from: z.string(),
  effective_to: z.string().nullable(),
  supersedes_id: Uuid.nullable(),
  change_reason: z.string().nullable(),
  created_by: Uuid.nullable(),
});
export type MachineSpecification = z.infer<typeof MachineSpecification>;

// -- capabilities ----------------------------------------------------------------------------------
export const CapabilityLimitInput = z
  .strictObject({
    parameter_code: Code,
    parameter_name: Name.optional(),
    limit_kind: LimitKind.default('range'),
    minimum_value: Decimal.nullish(),
    maximum_value: Decimal.nullish(),
    unit: Unit.nullish(),
    allowed_values: z.array(z.string().trim().min(1).max(100)).max(100).nullish(),
  })
  .refine(
    (l) =>
      l.limit_kind === 'set'
        ? (l.allowed_values?.length ?? 0) > 0
        : l.minimum_value != null || l.maximum_value != null,
    { message: 'A range needs a minimum or maximum; a set needs values' },
  );
export type CapabilityLimitInput = z.input<typeof CapabilityLimitInput>;

export const CapabilityInput = z.strictObject({
  capability_definition_id: Uuid,
  notes: Description.nullish(),
  configuration: z.record(z.string(), z.unknown()).nullish(),
  limits: z.array(CapabilityLimitInput).max(50).default([]),
  change_reason: Reason.nullish(),
});
export type CapabilityInput = z.input<typeof CapabilityInput>;
export const ReviseCapabilityBody = CapabilityInput.omit({ capability_definition_id: true });
export type ReviseCapabilityBody = z.input<typeof ReviseCapabilityBody>;

export const CapabilityLimit = z.object({
  parameter_code: z.string(),
  parameter_name: z.string(),
  limit_kind: LimitKind,
  minimum_value: DecimalString.nullable(),
  maximum_value: DecimalString.nullable(),
  unit: z.string().nullable(),
  allowed_values: z.array(z.string()).nullable(),
});
export type CapabilityLimit = z.infer<typeof CapabilityLimit>;

export const MachineCapability = z.object({
  id: Uuid,
  machine_id: Uuid,
  capability_definition_id: Uuid,
  capability_code: z.string(),
  capability_name: z.string(),
  capability_type: CapabilityType,
  notes: z.string().nullable(),
  configuration: z.record(z.string(), z.unknown()).nullable(),
  limits: z.array(CapabilityLimit),
  effective_from: z.string(),
  effective_to: z.string().nullable(),
  supersedes_id: Uuid.nullable(),
  change_reason: z.string().nullable(),
});
export type MachineCapability = z.infer<typeof MachineCapability>;

export const SuitabilityRequirement = z.strictObject({
  capability_code: Code,
  parameters: z
    .array(
      z.strictObject({
        code: Code,
        /** The machine's range must contain this value. */
        value: Decimal.nullish(),
        /** The machine's range must cover [min, max]. */
        min: Decimal.nullish(),
        max: Decimal.nullish(),
        /** The machine's set must contain every listed value. */
        values: z.array(z.string().trim().min(1).max(100)).max(50).nullish(),
        unit: Unit.nullish(),
      }),
    )
    .max(30)
    .default([]),
});
export type SuitabilityRequirement = z.input<typeof SuitabilityRequirement>;

export const SuitabilityQuery = z.strictObject({
  site_id: Uuid.nullish(),
  work_center_id: Uuid.nullish(),
  requirements: z.array(SuitabilityRequirement).min(1).max(20),
  from: IsoDateTime.nullish(),
  to: IsoDateTime.nullish(),
  only_suitable: z.boolean().default(true),
});
export type SuitabilityQuery = z.input<typeof SuitabilityQuery>;

export const SuitabilityResult = z.object({
  machine_id: Uuid,
  machine_code: z.string(),
  machine_name: z.string(),
  site_id: Uuid,
  work_center_id: Uuid.nullable(),
  suitable: z.boolean(),
  unmet: z.array(z.string()),
  lifecycle_status: LifecycleStatus,
  operational_status: OperationalStatus,
  available_in_window: z.boolean().nullable(),
  workstation_ids: z.array(Uuid),
});
export type SuitabilityResult = z.infer<typeof SuitabilityResult>;

// -- operational status ----------------------------------------------------------------------------
export const StatusTransitionBody = z.strictObject({
  status: OperationalStatus,
  reason_code_id: Uuid.nullish(),
  reason: Reason.nullish(),
  occurred_at: IsoDateTime.nullish(),
  /** Defaults to manual; integrations/maintenance set their source. */
  source_type: StatusSource.exclude(['system']).optional(),
  source_reference: z.string().trim().max(200).nullish(),
});
export type StatusTransitionBody = z.input<typeof StatusTransitionBody>;

export const StatusOutcome = z.enum(['changed', 'unchanged', 'ignored', 'stale']);
export type StatusOutcome = z.infer<typeof StatusOutcome>;

export const StateInterval = z.object({
  id: Uuid,
  machine_id: Uuid,
  status: OperationalStatus,
  status_class: z.enum(STATUS_CLASSES),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  duration_seconds: z.number(),
  reason_code_id: Uuid.nullable(),
  reason_code: z.string().nullable().optional(),
  reason_name: z.string().nullable().optional(),
  reason: z.string().nullable(),
  source_type: StatusSource,
  source_reference: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  original_status: OperationalStatus.nullable(),
  corrected_at: z.string().nullable(),
});
export type StateInterval = z.infer<typeof StateInterval>;

export const StatusChangeResult = z.object({
  outcome: StatusOutcome,
  machine: Machine,
  interval: StateInterval.nullable(),
});
export type StatusChangeResult = z.infer<typeof StatusChangeResult>;

export const AssignDowntimeReasonBody = z.strictObject({
  reason_code_id: Uuid.nullable(),
  reason: Reason.nullish(),
});
export type AssignDowntimeReasonBody = z.input<typeof AssignDowntimeReasonBody>;
export const ReclassifyIntervalBody = z.strictObject({
  status: OperationalStatus,
  reason: Reason.min(1),
});
export type ReclassifyIntervalBody = z.input<typeof ReclassifyIntervalBody>;

export const TimeWindowQuery = z.object({
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});
export type TimeWindowQuery = z.input<typeof TimeWindowQuery>;

export const StatusBoardEntry = z.object({
  machine_id: Uuid,
  site_id: Uuid,
  machine_code: z.string(),
  name: z.string(),
  category_name: z.string().nullable(),
  location_name: z.string().nullable(),
  lifecycle_status: LifecycleStatus,
  operational_status: OperationalStatus,
  status_class: z.enum(STATUS_CLASSES),
  status_since: z.string(),
  status_source: StatusSource,
  status_reason: z.string().nullable(),
  reason_name: z.string().nullable(),
  status_mode: StatusMode,
  stale_sensors: z.number().int(),
  unavailable_now: z.boolean(),
});
export type StatusBoardEntry = z.infer<typeof StatusBoardEntry>;

// -- utilization -----------------------------------------------------------------------------------
export const UtilizationGroupBy = z.enum(['machine', 'line', 'work_center', 'plant', 'category']);
export type UtilizationGroupBy = z.infer<typeof UtilizationGroupBy>;
export const UtilizationQuery = TimeWindowQuery.extend({
  site_id: Uuid.optional(),
  category_id: Uuid.optional(),
  group_by: UtilizationGroupBy.default('machine'),
  low_threshold: z.coerce.number().min(0).max(100).default(30),
  high_threshold: z.coerce.number().min(0).max(100).default(85),
});
export type UtilizationQuery = z.input<typeof UtilizationQuery>;

export const UtilizationRow = z.object({
  key: z.string(),
  label: z.string(),
  machine_count: z.number().int(),
  seconds: z.record(z.enum(STATUS_CLASSES), z.number()),
  calendar_seconds: z.number(),
  available_seconds: z.number(),
  planned_production_seconds: z.number(),
  unplanned_stop_count: z.number().int(),
  utilization_pct: z.number().nullable(),
  availability_pct: z.number().nullable(),
  calendar_utilization_pct: z.number().nullable(),
  band: z.enum(['low', 'normal', 'high', 'no_data']),
});
export type UtilizationRow = z.infer<typeof UtilizationRow>;

export const UtilizationReport = z.object({
  from: z.string(),
  to: z.string(),
  group_by: UtilizationGroupBy,
  rows: z.array(UtilizationRow),
  total: UtilizationRow,
  definitions: z.record(z.string(), z.string()),
  oee: z.null(),
  oee_note: z.string(),
});
export type UtilizationReport = z.infer<typeof UtilizationReport>;

// -- availability ----------------------------------------------------------------------------------
export const CreateAvailabilityPeriodBody = z.strictObject({
  availability_type: AvailabilityType,
  start_at: IsoDateTime,
  end_at: IsoDateTime,
  reason: Reason.nullish(),
  source_type: AvailabilitySource.exclude(['system']).default('manual'),
  source_reference: z.string().trim().max(200).nullish(),
});
export type CreateAvailabilityPeriodBody = z.input<typeof CreateAvailabilityPeriodBody>;
export const UpdateAvailabilityPeriodBody = z.strictObject({
  start_at: IsoDateTime.optional(),
  end_at: IsoDateTime.optional(),
  reason: Reason.nullable().optional(),
});
export type UpdateAvailabilityPeriodBody = z.input<typeof UpdateAvailabilityPeriodBody>;

export const AvailabilityPeriod = z.object({
  id: Uuid,
  machine_id: Uuid,
  availability_type: AvailabilityType,
  start_at: z.string(),
  end_at: z.string(),
  reason: z.string().nullable(),
  source_type: AvailabilitySource,
  source_reference: z.string().nullable(),
  status: AvailabilityStatus,
  cancelled_reason: z.string().nullable(),
  at_risk: z.boolean().optional(),
  created_by: Uuid.nullable(),
  ...Audit,
});
export type AvailabilityPeriod = z.infer<typeof AvailabilityPeriod>;

export const MachineAvailability = z.object({
  machine_id: Uuid,
  machine_code: z.string(),
  name: z.string(),
  site_id: Uuid,
  lifecycle_status: LifecycleStatus,
  operational_status: OperationalStatus,
  available_now: z.boolean(),
  unavailable_reason: z.string().nullable(),
  periods: z.array(AvailabilityPeriod),
  free_windows: z.array(z.object({ start_at: z.string(), end_at: z.string() })),
  available_seconds: z.number(),
});
export type MachineAvailability = z.infer<typeof MachineAvailability>;
export const AvailabilityQuery = TimeWindowQuery.extend({
  site_id: Uuid.optional(),
  category_id: Uuid.optional(),
  production_line_id: Uuid.optional(),
  work_center_id: Uuid.optional(),
});
export type AvailabilityQuery = z.input<typeof AvailabilityQuery>;

// -- meters ----------------------------------------------------------------------------------------
export const CreateMeterBody = z.strictObject({
  code: Code,
  name: Name,
  meter_type: MeterType,
  unit: Unit,
  source: MeterSource.default('manual'),
  sensor_id: Uuid.nullish(),
  max_rate_per_hour: Decimal.nullish(),
  initial_value: Decimal.nullish(),
});
export type CreateMeterBody = z.input<typeof CreateMeterBody>;
export const UpdateMeterBody = z.strictObject({
  name: Name.optional(),
  max_rate_per_hour: Decimal.nullable().optional(),
  sensor_id: Uuid.nullable().optional(),
  status: CatalogStatus.optional(),
});
export type UpdateMeterBody = z.input<typeof UpdateMeterBody>;

export const Meter = z.object({
  id: Uuid,
  machine_id: Uuid,
  code: z.string(),
  name: z.string(),
  meter_type: MeterType,
  unit: z.string(),
  source: MeterSource,
  sensor_id: Uuid.nullable(),
  max_rate_per_hour: DecimalString.nullable(),
  lifetime_offset: DecimalString,
  current_value: DecimalString.nullable(),
  current_lifetime_value: DecimalString.nullable(),
  current_reading_at: z.string().nullable(),
  status: CatalogStatus,
  ...Audit,
});
export type Meter = z.infer<typeof Meter>;

export const RecordMeterReadingBody = z.strictObject({
  meter_id: Uuid,
  value: Decimal,
  reading_type: ReadingType.default('reading'),
  recorded_at: IsoDateTime.nullish(),
  reason: Reason.nullish(),
  source_type: ReadingSource.exclude(['system']).default('manual'),
  source_reference: z.string().trim().max(200).nullish(),
});
export type RecordMeterReadingBody = z.input<typeof RecordMeterReadingBody>;

export const MeterReading = z.object({
  id: Uuid,
  machine_id: Uuid,
  meter_id: Uuid,
  reading_type: ReadingType,
  value: DecimalString,
  lifetime_value: DecimalString,
  delta: DecimalString,
  recorded_at: z.string(),
  source_type: ReadingSource,
  source_reference: z.string().nullable(),
  is_abnormal: z.boolean(),
  abnormal_reason: z.string().nullable(),
  corrects_reading_id: Uuid.nullable(),
  corrected_by_reading_id: Uuid.nullable(),
  reason: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  created_at: z.string(),
});
export type MeterReading = z.infer<typeof MeterReading>;
export const MeterReadingQuery = TimeWindowQuery.extend({
  meter_id: Uuid.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});
export type MeterReadingQuery = z.input<typeof MeterReadingQuery>;

export const OperatingHours = z.object({
  machine_id: Uuid,
  from: z.string(),
  to: z.string(),
  meters: z.array(Meter),
  computed: z.object({
    running_hours: z.number(),
    setup_hours: z.number(),
    idle_hours: z.number(),
    lifetime_running_hours: z.number(),
    start_count: z.number().int(),
  }),
  daily: z.array(z.object({ day: z.string(), running_hours: z.number() })),
});
export type OperatingHours = z.infer<typeof OperatingHours>;

// -- sensors ---------------------------------------------------------------------------------------
export const CreateSensorBody = z.strictObject({
  site_id: Uuid,
  sensor_code: Code,
  name: Name,
  sensor_type: SensorType.default('physical'),
  measurement_type: MeasurementType,
  unit: Unit.nullish(),
  machine_id: Uuid.nullish(),
  integration_id: Uuid.nullish(),
  external_id: z.string().trim().min(1).max(200).nullish(),
  manufacturer_id: Uuid.nullish(),
  model: z.string().trim().max(120).nullish(),
  serial_number: z.string().trim().max(120).nullish(),
  installation_date: IsoDate.nullish(),
  sampling_interval_seconds: z.number().int().min(1).max(86400).nullish(),
  stale_after_seconds: z
    .number()
    .int()
    .min(10)
    .max(7 * 86400)
    .default(300),
});
export type CreateSensorBody = z.input<typeof CreateSensorBody>;
export const UpdateSensorBody = z.strictObject({
  name: Name.optional(),
  sensor_type: SensorType.optional(),
  integration_id: Uuid.nullable().optional(),
  external_id: z.string().trim().min(1).max(200).nullable().optional(),
  manufacturer_id: Uuid.nullable().optional(),
  model: z.string().trim().max(120).nullable().optional(),
  serial_number: z.string().trim().max(120).nullable().optional(),
  installation_date: IsoDate.nullable().optional(),
  sampling_interval_seconds: z.number().int().min(1).max(86400).nullable().optional(),
  stale_after_seconds: z
    .number()
    .int()
    .min(10)
    .max(7 * 86400)
    .optional(),
  health_status: HealthStatus.optional(),
});
export type UpdateSensorBody = z.input<typeof UpdateSensorBody>;
export const InstallSensorBody = z.strictObject({ machine_id: Uuid, reason: Reason.nullish() });
export type InstallSensorBody = z.input<typeof InstallSensorBody>;

export const Sensor = z.object({
  id: Uuid,
  site_id: Uuid,
  machine_id: Uuid.nullable(),
  machine_code: z.string().nullable().optional(),
  integration_id: Uuid.nullable(),
  sensor_code: z.string(),
  external_id: z.string().nullable(),
  name: z.string(),
  sensor_type: SensorType,
  measurement_type: MeasurementType,
  unit: z.string().nullable(),
  manufacturer_id: Uuid.nullable(),
  model: z.string().nullable(),
  serial_number: z.string().nullable(),
  installation_date: z.string().nullable(),
  installed_at: z.string().nullable(),
  sampling_interval_seconds: z.number().int().nullable(),
  stale_after_seconds: z.number().int(),
  status: SensorStatus,
  connectivity: Connectivity,
  health_status: HealthStatus,
  last_seen_at: z.string().nullable(),
  last_recorded_at: z.string().nullable(),
  last_numeric_value: DecimalString.nullable(),
  last_text_value: z.string().nullable(),
  last_quality: ReadingQuality.nullable(),
  is_stale: z.boolean(),
  allowed_actions: z.array(z.enum(SENSOR_ACTIONS)),
  ...Audit,
});
export type Sensor = z.infer<typeof Sensor>;
export const SensorListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  integration_id: Uuid.optional(),
  status: SensorStatus.optional(),
  measurement_type: MeasurementType.optional(),
  stale: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type SensorListQuery = z.input<typeof SensorListQuery>;

export const SensorReading = z.object({
  sensor_id: Uuid,
  machine_id: Uuid.nullable(),
  recorded_at: z.string(),
  numeric_value: DecimalString.nullable(),
  text_value: z.string().nullable(),
  unit: z.string().nullable(),
  quality: ReadingQuality,
  received_at: z.string(),
});
export type SensorReading = z.infer<typeof SensorReading>;
export const SensorReadingBucket = z.object({
  sensor_id: Uuid,
  bucket_start: z.string(),
  reading_count: z.number().int(),
  min_value: DecimalString.nullable(),
  max_value: DecimalString.nullable(),
  avg_value: DecimalString.nullable(),
  last_value: DecimalString.nullable(),
});
export type SensorReadingBucket = z.infer<typeof SensorReadingBucket>;
export const SensorReadingQuery = TimeWindowQuery.extend({
  resolution: z.enum(['auto', 'raw', 'hour']).default('auto'),
  limit: z.coerce.number().int().min(1).max(10000).default(2000),
});
export type SensorReadingQuery = z.input<typeof SensorReadingQuery>;
export const SensorReadings = z.object({
  sensor_id: Uuid,
  resolution: z.enum(['raw', 'hour']),
  unit: z.string().nullable(),
  readings: z.array(SensorReading),
  buckets: z.array(SensorReadingBucket),
});
export type SensorReadings = z.infer<typeof SensorReadings>;

export const CreateThresholdBody = z.strictObject({
  threshold_type: ThresholdType,
  severity: Severity.default('warning'),
  value: Decimal,
});
export type CreateThresholdBody = z.input<typeof CreateThresholdBody>;
export const UpdateThresholdBody = z.strictObject({ value: Decimal });
export type UpdateThresholdBody = z.input<typeof UpdateThresholdBody>;
export const SensorThreshold = z.object({
  id: Uuid,
  sensor_id: Uuid,
  threshold_type: ThresholdType,
  severity: Severity,
  value: DecimalString,
  status: CatalogStatus,
  allowed_actions: z.array(z.enum(CATALOG_ACTIONS)),
  ...Audit,
});
export type SensorThreshold = z.infer<typeof SensorThreshold>;
export const ThresholdViolation = z.object({
  id: Uuid,
  sensor_id: Uuid,
  sensor_code: z.string().nullable().optional(),
  machine_id: Uuid.nullable(),
  threshold_id: Uuid,
  threshold_type: ThresholdType,
  severity: Severity,
  threshold_value: DecimalString,
  started_at: z.string(),
  ended_at: z.string().nullable(),
  first_value: DecimalString,
  peak_value: DecimalString,
  last_value: DecimalString,
});
export type ThresholdViolation = z.infer<typeof ThresholdViolation>;
export const ConnectivityEvent = z.object({
  id: Uuid,
  sensor_id: Uuid,
  machine_id: Uuid.nullable(),
  connectivity: Connectivity,
  occurred_at: z.string(),
  detail: z.string().nullable(),
});
export type ConnectivityEvent = z.infer<typeof ConnectivityEvent>;

export const MachineTelemetry = z.object({
  machine_id: Uuid,
  sensors: z.array(Sensor),
  open_violations: z.array(ThresholdViolation),
});
export type MachineTelemetry = z.infer<typeof MachineTelemetry>;

// -- integrations and ingestion --------------------------------------------------------------------
export const CreateIntegrationBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  integration_type: IntegrationType.default('edge_device'),
});
export type CreateIntegrationBody = z.input<typeof CreateIntegrationBody>;
export const SensorIntegration = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  integration_type: IntegrationType,
  key_hint: z.string(),
  status: IntegrationStatus,
  last_used_at: z.string().nullable(),
  sensor_count: z.number().int().optional(),
  ...Audit,
});
export type SensorIntegration = z.infer<typeof SensorIntegration>;
/** Returned once at creation / rotation: the API key is never shown again. */
export const IntegrationWithKey = SensorIntegration.extend({ api_key: z.string() });
export type IntegrationWithKey = z.infer<typeof IntegrationWithKey>;

export const TelemetryReadingInput = z.strictObject({
  /** Sensor code or the sensor's external id (e.g. PLC tag path). */
  sensor: z.string().trim().min(1).max(200),
  recorded_at: IsoDateTime,
  value: z.union([z.number().finite(), z.string().max(200), z.boolean()]),
  unit: z.string().trim().max(20).nullish(),
  quality: ReadingQuality.default('good'),
  message_id: z.string().trim().max(200).nullish(),
});
export type TelemetryReadingInput = z.input<typeof TelemetryReadingInput>;
export const TelemetryBatch = z.strictObject({
  readings: z.array(z.unknown()).min(1),
  health: z
    .array(
      z.strictObject({ sensor: z.string().trim().min(1).max(200), health_status: HealthStatus }),
    )
    .max(1000)
    .optional(),
});
export type TelemetryBatch = z.input<typeof TelemetryBatch>;
export const TelemetryResult = z.object({
  accepted: z.number().int(),
  duplicates: z.number().int(),
  rejected: z.array(z.object({ index: z.number().int(), code: z.string(), message: z.string() })),
});
export type TelemetryResult = z.infer<typeof TelemetryResult>;
export const MAX_TELEMETRY_BATCH = 1000;

// -- equipment history -----------------------------------------------------------------------------
export const MachineEvent = z.object({
  id: Uuid,
  machine_id: Uuid,
  event_type: z.string(),
  occurred_at: z.string(),
  source_type: MachineEventSource,
  source_reference: z.string().nullable(),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()),
  is_correction: z.boolean(),
  corrects_event_id: Uuid.nullable(),
  recorded_by: Uuid.nullable(),
  created_at: z.string(),
});
export type MachineEvent = z.infer<typeof MachineEvent>;
export const MachineEventQuery = TimeWindowQuery.extend({
  event_type: z.string().max(100).optional(),
  category: z.string().max(40).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type MachineEventQuery = z.input<typeof MachineEventQuery>;
/** External history events, e.g. maintenance work orders until maintenance-service exists. */
export const RecordMachineEventBody = z.strictObject({
  event_type: z
    .string()
    .trim()
    .regex(/^(maintenance|inspection|calibration|note|incident|production)\.[a-z_]{2,50}$/),
  occurred_at: IsoDateTime.nullish(),
  summary: z.string().trim().min(1).max(500),
  details: z.record(z.string(), z.unknown()).default({}),
  source_type: MachineEventSource.exclude(['system', 'sensor']).default('user'),
  source_reference: z.string().trim().max(200).nullish(),
  corrects_event_id: Uuid.nullish(),
});
export type RecordMachineEventBody = z.input<typeof RecordMachineEventBody>;

// -- dashboard -------------------------------------------------------------------------------------
export const MachineDashboard = z.object({
  total: z.number().int(),
  by_lifecycle: z.record(z.string(), z.number()),
  by_status: z.record(z.string(), z.number()),
  running: z.number().int(),
  idle: z.number().int(),
  under_maintenance: z.number().int(),
  unplanned_downtime: z.number().int(),
  unavailable_now: z.number().int(),
  stale_sensor_machines: z.number().int(),
  open_violations: z.number().int(),
  utilization: UtilizationRow,
  recent_events: z.array(MachineEvent.extend({ machine_code: z.string() })),
});
export type MachineDashboard = z.infer<typeof MachineDashboard>;
export const DashboardQuery = z.object({
  site_id: Uuid.optional(),
  category_id: Uuid.optional(),
  location_id: Uuid.optional(),
});
export type DashboardQuery = z.input<typeof DashboardQuery>;

// -- async contract --------------------------------------------------------------------------------
/**
 * `data` of mom.resources.machine.state.v1 (compacted, versioned master data). Operational
 * status is volatile and travels on the events topic (status_changed, downtime_*), so a
 * status change never invalidates a projection or an If-Match version.
 */
export const MachineStateData = z.object({
  machine_id: Uuid,
  site_id: Uuid,
  machine_code: z.string(),
  name: z.string(),
  category_id: Uuid,
  work_center_id: Uuid.nullable(),
  production_line_id: Uuid.nullable(),
  location_id: Uuid.nullable(),
  lifecycle_status: LifecycleStatus,
  workstations: z.array(z.object({ workstation_id: Uuid, assignment_type: AssignmentType })),
});
export type MachineStateData = z.infer<typeof MachineStateData>;

export const MACHINE_EVENTS = {
  REGISTERED: 'mom.resources.machine.registered.v1',
  STATUS_CHANGED: 'mom.resources.machine.status_changed.v1',
  DOWNTIME_STARTED: 'mom.resources.machine.downtime_started.v1',
  DOWNTIME_ENDED: 'mom.resources.machine.downtime_ended.v1',
  METER_READING_RECORDED: 'mom.resources.machine.meter_reading_recorded.v1',
  /** Reason assignment or reclassification of a status interval (docs/DEV_SECTIONS/K §1.3). */
  STATUS_INTERVAL_CORRECTED: 'mom.resources.machine.status_interval_corrected.v1',
  STATE: 'mom.resources.machine.state.v1',
  SENSOR_THRESHOLD_EXCEEDED: 'mom.resources.sensor.threshold_exceeded.v1',
  SENSOR_DISCONNECTED: 'mom.resources.sensor.disconnected.v1',
} as const;

export const MACHINE_TOPICS = {
  MACHINE_EVENTS: 'mom.resources.machine.events.v1',
  MACHINE_STATE: 'mom.resources.machine.state.v1',
  SENSOR_EVENTS: 'mom.resources.sensor.events.v1',
} as const;
