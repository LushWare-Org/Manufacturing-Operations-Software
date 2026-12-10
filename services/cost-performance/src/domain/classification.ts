/**
 * Default classification of machine operational statuses (plan §4.3): time class, OEE treatment,
 * downtime category and planned flag. Organizations override it per status
 * (`status_classification`); the formulas stay the same.
 */
import type {
  CpDowntimeCategory,
  OeeTreatment,
  StatusClassificationRow,
  TimeClass,
} from '@mom/contracts';

const row = (
  operational_status: string,
  time_class: TimeClass,
  oee_treatment: OeeTreatment,
  downtime_category: CpDowntimeCategory | null,
  is_planned: boolean,
): StatusClassificationRow => ({
  operational_status,
  time_class,
  oee_treatment,
  downtime_category,
  is_planned,
});

export const DEFAULT_CLASSIFICATION: readonly StatusClassificationRow[] = [
  row('running', 'operating', 'operating', null, false),
  row('setup', 'setup', 'availability_loss', 'setup_changeover', true),
  row('changeover', 'setup', 'availability_loss', 'setup_changeover', true),
  row('planned_downtime', 'planned_stop', 'excluded', 'planned_shutdown', true),
  row('under_maintenance', 'maintenance', 'excluded', 'preventive_maintenance', true),
  row('unplanned_downtime', 'unplanned_stop', 'availability_loss', 'equipment_breakdown', false),
  row('faulted', 'unplanned_stop', 'availability_loss', 'equipment_breakdown', false),
  row('waiting_for_material', 'unplanned_stop', 'availability_loss', 'material_shortage', false),
  row('waiting_for_operator', 'unplanned_stop', 'availability_loss', 'workforce_shortage', false),
  row('idle', 'idle', 'excluded', null, false),
  row('waiting_for_production', 'idle', 'excluded', null, false),
  row('offline', 'not_scheduled', 'excluded', null, true),
  row('unknown', 'unknown', 'availability_loss', null, false),
];

export type Classification = ReadonlyMap<string, StatusClassificationRow>;

/** Defaults overlaid with the organization's rows. */
export function classificationOf(rows: readonly StatusClassificationRow[]): Classification {
  const map = new Map(DEFAULT_CLASSIFICATION.map((r) => [r.operational_status, r]));
  for (const r of rows) map.set(r.operational_status, r);
  return map;
}

/** Unmapped statuses are treated as `unknown` (a loss, flagged), never silently as running. */
export const classify = (c: Classification, status: string | null): StatusClassificationRow =>
  (status ? c.get(status) : undefined) ?? c.get('unknown')!;

/** A status opens a downtime incident when it is neither running, idle nor unscheduled. */
export const isDowntimeClass = (r: StatusClassificationRow) =>
  r.time_class !== 'operating' &&
  r.time_class !== 'idle' &&
  r.time_class !== 'not_scheduled' &&
  r.time_class !== 'unknown';
