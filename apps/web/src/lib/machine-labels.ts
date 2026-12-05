/** Display labels and colors for Machine & Asset Management. */
import type {
  AvailabilityType,
  Connectivity,
  HealthStatus,
  LifecycleStatus,
  LocationType,
  MeasurementType,
  MeterType,
  OperationalStatus,
  OwnershipType,
  StatusClass,
  StatusMode,
} from '@mom/contracts';
import { MEASUREMENT_TYPES } from '@mom/contracts';

export const LIFECYCLE_LABELS: Record<LifecycleStatus, string> = {
  registered: 'Registered',
  commissioning: 'Commissioning',
  active: 'Active',
  temporarily_decommissioned: 'Decommissioned',
  retired: 'Retired',
  disposed: 'Disposed',
};

export const LIFECYCLE_COLORS: Record<LifecycleStatus, string> = {
  registered: 'gray',
  commissioning: 'yellow',
  active: 'teal',
  temporarily_decommissioned: 'orange',
  retired: 'gray',
  disposed: 'dark',
};

export const OPERATIONAL_LABELS: Record<OperationalStatus, string> = {
  running: 'Running',
  idle: 'Idle',
  setup: 'Setup',
  changeover: 'Changeover',
  planned_downtime: 'Planned downtime',
  unplanned_downtime: 'Unplanned downtime',
  under_maintenance: 'Under maintenance',
  faulted: 'Faulted',
  waiting_for_material: 'Waiting for material',
  waiting_for_operator: 'Waiting for operator',
  waiting_for_production: 'Waiting for work',
  offline: 'Offline',
  unknown: 'Unknown',
};

/**
 * Status badges use the reserved status roles (good / warning / serious / critical) and
 * always carry the text label, so color never carries the meaning alone.
 */
export const OPERATIONAL_COLORS: Record<OperationalStatus, string> = {
  running: 'green',
  idle: 'gray',
  setup: 'cyan',
  changeover: 'cyan',
  planned_downtime: 'blue',
  unplanned_downtime: 'red',
  under_maintenance: 'yellow',
  faulted: 'red',
  waiting_for_material: 'orange',
  waiting_for_operator: 'orange',
  waiting_for_production: 'gray',
  offline: 'dark',
  unknown: 'gray',
};

export const STATUS_CLASS_LABELS: Record<StatusClass, string> = {
  running: 'Running',
  idle: 'Idle / waiting',
  setup: 'Setup',
  planned_stop: 'Planned stop',
  maintenance: 'Maintenance',
  unplanned_stop: 'Unplanned stop',
  not_scheduled: 'Offline',
  unknown: 'Unknown',
};

/**
 * Timeline / mix colors. Three hues only (the validated all-pairs cap of the reference
 * palette: blue, aqua, orange); everything else is a neutral step, distinguished by
 * lightness, a legend, tooltips and a table — never by hue alone.
 */
export const STATUS_CLASS_FILL: Record<StatusClass, string> = {
  running: 'var(--viz-running)',
  setup: 'var(--viz-setup)',
  maintenance: 'var(--viz-planned)',
  planned_stop: 'var(--viz-planned)',
  unplanned_stop: 'var(--viz-unplanned)',
  idle: 'var(--viz-idle)',
  not_scheduled: 'var(--viz-offline)',
  unknown: 'var(--viz-unknown)',
};

export const STATUS_MODE_LABELS: Record<StatusMode, string> = {
  manual: 'Manual (operators set status)',
  automatic: 'Automatic (sensors / integrations)',
  production: 'Production (follows work orders)',
};

export const OWNERSHIP_LABELS: Record<OwnershipType, string> = {
  owned: 'Owned',
  leased: 'Leased',
  rented: 'Rented',
  customer_owned: 'Customer owned',
  other: 'Other',
};

export const LOCATION_TYPE_LABELS: Record<LocationType, string> = {
  building: 'Building',
  floor: 'Floor',
  area: 'Area',
  zone: 'Zone',
  line_area: 'Line area',
  cell: 'Cell',
  room: 'Room',
  yard: 'Yard',
  other: 'Other',
};

export const AVAILABILITY_LABELS: Record<AvailabilityType, string> = {
  reserved: 'Reserved',
  planned_maintenance: 'Planned maintenance',
  unavailable: 'Unavailable',
  restricted: 'Restricted (still usable)',
};

export const METER_TYPE_LABELS: Record<MeterType, string> = {
  running_hours: 'Running hours',
  engine_hours: 'Engine hours',
  spindle_hours: 'Spindle hours',
  operating_cycles: 'Operating cycles',
  production_cycles: 'Production cycles',
  start_stop_count: 'Start / stop count',
  energy: 'Energy',
  distance: 'Distance',
  other: 'Other',
};

export const CONNECTIVITY_COLORS: Record<Connectivity, string> = {
  online: 'green',
  stale: 'red',
  unknown: 'gray',
};

export const HEALTH_COLORS: Record<HealthStatus, string> = {
  ok: 'green',
  degraded: 'orange',
  faulty: 'red',
  unknown: 'gray',
};

export const measurementLabel = (t: MeasurementType) => MEASUREMENT_TYPES[t].label;

export const pct = (v: number | null | undefined) =>
  v === null || v === undefined ? '–' : `${v}%`;

export function hours(seconds: number): string {
  const h = seconds / 3600;
  return h >= 10 ? `${h.toFixed(0)} h` : `${h.toFixed(1)} h`;
}

export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)} h`;
  return `${(seconds / 86_400).toFixed(1)} d`;
}

/** `<input type="datetime-local">` value ↔ ISO string. */
export const toLocalInput = (d: Date) => {
  const off = d.getTimezoneOffset() * 60_000;
  return new Date(d.getTime() - off).toISOString().slice(0, 16);
};
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);
