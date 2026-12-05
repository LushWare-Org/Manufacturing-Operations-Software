/** Wire views (snake_case contracts) of the Machine & Asset aggregates and rows. */
import {
  STATUS_CLASS,
  type AssetLocation as AssetLocationView,
  type AvailabilityPeriod as AvailabilityPeriodView,
  type Machine as MachineView,
  type MachineCapability,
  type MachineEvent,
  type MachineSpecification,
  type Meter as MeterView,
  type MeterReading,
  type Sensor as SensorView,
  type SensorIntegration,
  type SensorThreshold,
  type StateInterval,
  type ThresholdViolation,
  type WorkstationAssignment,
} from '@mom/contracts';
import type {
  AssetLocation,
  AvailabilityPeriod,
  CatalogEntry,
  Machine,
  Meter,
} from '../domain/machine';
import type { Integration, Sensor, Threshold } from '../domain/sensors';
import type {
  assignmentTable,
  capabilityLimitTable,
  capabilityTable,
  machineEventTable,
  meterReadingTable,
  specificationTable,
  stateIntervalTable,
  violationTable,
} from '../infrastructure/machine-tables';

export const iso = (d: Date) => d.toISOString();
const isoN = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** numeric(18,6) → canonical decimal string without trailing zeros. */
export const dec = (v: string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  if (!v.includes('.')) return v;
  const t = v.replace(/0+$/, '').replace(/\.$/, '');
  return t === '-0' ? '0' : t;
};

const snake = (k: string) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

export function catalogView(e: CatalogEntry, extra: Record<string, unknown> = {}) {
  return {
    id: e.id,
    code: e.code,
    name: e.name,
    description: e.description,
    status: e.status,
    allowed_actions: e.allowedActions,
    ...Object.fromEntries(Object.entries(e.extra).map(([k, v]) => [snake(k), v])),
    ...extra,
    version: e.version,
    created_at: iso(e.createdAt),
    updated_at: iso(e.updatedAt),
  };
}

export function locationView(l: AssetLocation, machineCount?: number): AssetLocationView {
  return {
    id: l.id,
    site_id: l.siteId,
    parent_location_id: l.parentLocationId,
    code: l.code,
    name: l.name,
    location_type: l.locationType,
    description: l.description,
    status: l.status,
    ...(machineCount !== undefined ? { machine_count: machineCount } : {}),
    allowed_actions: l.allowedActions,
    version: l.version,
    created_at: iso(l.createdAt),
    updated_at: iso(l.updatedAt),
  };
}

export interface MachineNames {
  categories?: Map<string, { code: string; name: string }>;
  manufacturers?: Map<string, { name: string }>;
  locations?: Map<string, { code: string; name: string }>;
}

export function machineView(m: Machine, names: MachineNames = {}): MachineView {
  const cat = names.categories?.get(m.categoryId);
  const man = m.manufacturerId ? names.manufacturers?.get(m.manufacturerId) : undefined;
  const loc = m.locationId ? names.locations?.get(m.locationId) : undefined;
  return {
    id: m.id,
    site_id: m.siteId,
    machine_code: m.machineCode,
    asset_number: m.assetNumber,
    name: m.name,
    description: m.description,
    category_id: m.categoryId,
    ...(names.categories
      ? { category_code: cat?.code ?? null, category_name: cat?.name ?? null }
      : {}),
    manufacturer_id: m.manufacturerId,
    ...(names.manufacturers ? { manufacturer_name: man?.name ?? null } : {}),
    model: m.model,
    serial_number: m.serialNumber,
    year_built: m.yearBuilt,
    ownership_type: m.ownershipType,
    owner_name: m.ownerName,
    purchase_date: m.purchaseDate,
    installation_date: m.installationDate,
    commissioning_date: m.commissioningDate,
    warranty_start_date: m.warrantyStartDate,
    warranty_end_date: m.warrantyEndDate,
    criticality: m.criticality,
    parent_machine_id: m.parentMachineId,
    location_id: m.locationId,
    ...(names.locations
      ? { location_code: loc?.code ?? null, location_name: loc?.name ?? null }
      : {}),
    work_center_id: m.workCenterId,
    production_line_id: m.productionLineId,
    department_id: m.departmentId,
    lifecycle_status: m.lifecycleStatus,
    operational_status: m.operationalStatus,
    status_since: iso(m.statusSince),
    status_source: m.statusSource,
    status_reason_code_id: m.statusReasonCodeId,
    status_reason: m.statusReason,
    status_mode: m.statusMode,
    notes: m.notes,
    allowed_actions: m.allowedActions,
    version: m.version,
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt),
  };
}

type IntervalRow = typeof stateIntervalTable.$inferSelect;
export function intervalView(
  r: IntervalRow,
  now: Date,
  reasons?: Map<string, { code: string; name: string }>,
): StateInterval {
  const end = r.endedAt ?? now;
  const reason = r.reasonCodeId ? reasons?.get(r.reasonCodeId) : undefined;
  return {
    id: r.id,
    machine_id: r.machineId,
    status: r.status,
    status_class: STATUS_CLASS[r.status],
    started_at: iso(r.startedAt),
    ended_at: isoN(r.endedAt),
    duration_seconds: Math.max(0, (end.getTime() - r.startedAt.getTime()) / 1000),
    reason_code_id: r.reasonCodeId,
    ...(reasons ? { reason_code: reason?.code ?? null, reason_name: reason?.name ?? null } : {}),
    reason: r.reason,
    source_type: r.sourceType,
    source_reference: r.sourceReference,
    recorded_by: r.recordedBy,
    original_status: r.originalStatus,
    corrected_at: isoN(r.correctedAt),
  };
}

type AssignmentRow = typeof assignmentTable.$inferSelect;
export function assignmentView(
  r: AssignmentRow,
  extra: Partial<WorkstationAssignment> = {},
): WorkstationAssignment {
  return {
    id: r.id,
    machine_id: r.machineId,
    workstation_id: r.workstationId,
    assignment_type: r.assignmentType,
    effective_from: iso(r.effectiveFrom),
    effective_to: isoN(r.effectiveTo),
    reason: r.reason,
    ...extra,
  };
}

type SpecRow = typeof specificationTable.$inferSelect;
export function specView(r: SpecRow): MachineSpecification {
  return {
    id: r.id,
    machine_id: r.machineId,
    definition_id: r.definitionId,
    code: r.code,
    name: r.name,
    value_kind: r.valueKind,
    numeric_value: dec(r.numericValue),
    text_value: r.textValue,
    boolean_value: r.booleanValue,
    unit: r.unit,
    minimum_value: dec(r.minimumValue),
    maximum_value: dec(r.maximumValue),
    source: r.source,
    is_critical: r.isCritical,
    effective_from: iso(r.effectiveFrom),
    effective_to: isoN(r.effectiveTo),
    supersedes_id: r.supersedesId,
    change_reason: r.changeReason,
    created_by: r.createdBy,
  };
}

type CapRow = typeof capabilityTable.$inferSelect;
type LimitRow = typeof capabilityLimitTable.$inferSelect;
export function capabilityView(
  r: CapRow,
  def: { code: string; name: string; capabilityType: string } | undefined,
  limits: LimitRow[],
): MachineCapability {
  return {
    id: r.id,
    machine_id: r.machineId,
    capability_definition_id: r.capabilityDefinitionId,
    capability_code: def?.code ?? '',
    capability_name: def?.name ?? '',
    capability_type: (def?.capabilityType ?? 'other') as MachineCapability['capability_type'],
    notes: r.notes,
    configuration: r.configuration ?? null,
    limits: limits.map((l) => ({
      parameter_code: l.parameterCode,
      parameter_name: l.parameterName,
      limit_kind: l.limitKind,
      minimum_value: dec(l.minimumValue),
      maximum_value: dec(l.maximumValue),
      unit: l.unit,
      allowed_values: l.allowedValues ?? null,
    })),
    effective_from: iso(r.effectiveFrom),
    effective_to: isoN(r.effectiveTo),
    supersedes_id: r.supersedesId,
    change_reason: r.changeReason,
  };
}

export function periodView(p: AvailabilityPeriod, atRisk?: boolean): AvailabilityPeriodView {
  return {
    id: p.id,
    machine_id: p.machineId,
    availability_type: p.availabilityType,
    start_at: iso(p.startAt),
    end_at: iso(p.endAt),
    reason: p.reason,
    source_type: p.sourceType,
    source_reference: p.sourceReference,
    status: p.status,
    cancelled_reason: p.cancelledReason,
    ...(atRisk !== undefined ? { at_risk: atRisk } : {}),
    created_by: p.createdBy,
    version: p.version,
    created_at: iso(p.createdAt),
    updated_at: iso(p.updatedAt),
  };
}

export function meterView(m: Meter): MeterView {
  return {
    id: m.id,
    machine_id: m.machineId,
    code: m.code,
    name: m.name,
    meter_type: m.meterType,
    unit: m.unit,
    source: m.source,
    sensor_id: m.sensorId,
    max_rate_per_hour: dec(m.maxRatePerHour),
    lifetime_offset: dec(m.lifetimeOffset) ?? '0',
    current_value: dec(m.currentValue),
    current_lifetime_value: dec(m.currentLifetimeValue),
    current_reading_at: isoN(m.currentReadingAt),
    status: m.status,
    version: m.version,
    created_at: iso(m.createdAt),
    updated_at: iso(m.updatedAt),
  };
}

type ReadingRow = typeof meterReadingTable.$inferSelect;
export function readingView(r: ReadingRow): MeterReading {
  return {
    id: r.id,
    machine_id: r.machineId,
    meter_id: r.meterId,
    reading_type: r.readingType,
    value: dec(r.value)!,
    lifetime_value: dec(r.lifetimeValue)!,
    delta: dec(r.delta)!,
    recorded_at: iso(r.recordedAt),
    source_type: r.sourceType,
    source_reference: r.sourceReference,
    is_abnormal: r.isAbnormal,
    abnormal_reason: r.abnormalReason,
    corrects_reading_id: r.correctsReadingId,
    corrected_by_reading_id: r.correctedByReadingId,
    reason: r.reason,
    recorded_by: r.recordedBy,
    created_at: iso(r.createdAt),
  };
}

export function sensorView(s: Sensor, now: Date, machineCode?: string | null): SensorView {
  return {
    id: s.id,
    site_id: s.siteId,
    machine_id: s.machineId,
    ...(machineCode !== undefined ? { machine_code: machineCode } : {}),
    integration_id: s.integrationId,
    sensor_code: s.sensorCode,
    external_id: s.externalId,
    name: s.name,
    sensor_type: s.sensorType,
    measurement_type: s.measurementType,
    unit: s.unit,
    manufacturer_id: s.manufacturerId,
    model: s.model,
    serial_number: s.serialNumber,
    installation_date: s.installationDate,
    installed_at: isoN(s.installedAt),
    sampling_interval_seconds: s.samplingIntervalSeconds,
    stale_after_seconds: s.staleAfterSeconds,
    status: s.status,
    connectivity: s.connectivity,
    health_status: s.healthStatus,
    last_seen_at: isoN(s.lastSeenAt),
    last_recorded_at: isoN(s.lastRecordedAt),
    last_numeric_value: dec(s.lastNumericValue),
    last_text_value: s.lastTextValue,
    last_quality: s.lastQuality,
    is_stale: s.isStale(now),
    allowed_actions: s.allowedActions,
    version: s.version,
    created_at: iso(s.createdAt),
    updated_at: iso(s.updatedAt),
  };
}

export function thresholdView(t: Threshold): SensorThreshold {
  return {
    id: t.id,
    sensor_id: t.sensorId,
    threshold_type: t.thresholdType,
    severity: t.severity,
    value: dec(t.value)!,
    status: t.status,
    allowed_actions: t.allowedActions,
    version: t.version,
    created_at: iso(t.createdAt),
    updated_at: iso(t.updatedAt),
  };
}

type ViolationRow = typeof violationTable.$inferSelect;
export function violationView(v: ViolationRow, sensorCode?: string | null): ThresholdViolation {
  return {
    id: v.id,
    sensor_id: v.sensorId,
    ...(sensorCode !== undefined ? { sensor_code: sensorCode } : {}),
    machine_id: v.machineId,
    threshold_id: v.thresholdId,
    threshold_type: v.thresholdType,
    severity: v.severity,
    threshold_value: dec(v.thresholdValue)!,
    started_at: iso(v.startedAt),
    ended_at: isoN(v.endedAt),
    first_value: dec(v.firstValue)!,
    peak_value: dec(v.peakValue)!,
    last_value: dec(v.lastValue)!,
  };
}

export function integrationView(i: Integration, sensorCount?: number): SensorIntegration {
  return {
    id: i.id,
    site_id: i.siteId,
    code: i.code,
    name: i.name,
    integration_type: i.integrationType,
    key_hint: i.keyHint,
    status: i.status,
    last_used_at: isoN(i.lastUsedAt),
    ...(sensorCount !== undefined ? { sensor_count: sensorCount } : {}),
    version: i.version,
    created_at: iso(i.createdAt),
    updated_at: iso(i.updatedAt),
  };
}

type EventRow = typeof machineEventTable.$inferSelect;
export function eventView(e: EventRow): MachineEvent {
  return {
    id: e.id,
    machine_id: e.machineId,
    event_type: e.eventType,
    occurred_at: iso(e.occurredAt),
    source_type: e.sourceType,
    source_reference: e.sourceReference,
    summary: e.summary,
    details: e.details,
    is_correction: e.isCorrection,
    corrects_event_id: e.correctsEventId,
    recorded_by: e.recordedBy,
    created_at: iso(e.createdAt),
  };
}
