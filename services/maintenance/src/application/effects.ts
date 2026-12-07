/**
 * What a work order's progress means for the records it serves (plan §4.2, §4.3, §4.6):
 *
 * - breakdown: start → in progress + repair started; complete → restored; the breakdown's open
 *   downtime follows the work (repair, waiting for parts, inspection/testing);
 * - preventive occurrence: complete → completed with compliance, schedule baseline moves on;
 *   cancel → missed;
 * - defect: complete → resolved; cancel → open again.
 *
 * Also the breakdown milestone writer shared by the breakdown commands and technician arrival.
 * These functions run inside the caller's transaction and record events on the env sink.
 */
import { sql } from 'drizzle-orm';
import type { BreakdownStatus, DowntimePhase } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { compliance as complianceOf } from '../domain/recurrence';
import {
  breakdownStatusAfter,
  MaintenanceRecord,
  milestoneViolation,
  type BreakdownTimes,
} from '../domain/rules';
import { dayOrNull, iso, isoOrNull, one, toDate, toDateOrNull } from '../infrastructure/sql';
import { conflict, guardedUpdate, invalid, notFound, siteDay } from './common';
import { currentPhase, openDowntime, switchPhase } from './downtime';
import type { Env } from './events';

// -- breakdowns ----------------------------------------------------------------------------------
export interface BreakdownRow {
  id: string;
  tenant_id: string;
  site_id: string;
  breakdown_number: string;
  machine_id: string;
  title: string;
  symptoms: string | null;
  description: string | null;
  severity: 'minor' | 'major' | 'critical';
  operational_impact: string;
  category_code_id: string | null;
  problem_code_id: string | null;
  cause_code_id: string | null;
  occurred_at: unknown;
  detected_at: unknown;
  reported_at: unknown;
  production_interrupted_at: unknown;
  response_at: unknown;
  repair_started_at: unknown;
  restored_at: unknown;
  verified_at: unknown;
  verified_by: string | null;
  verification_notes: string | null;
  returned_to_operation_at: unknown;
  immediate_actions: string | null;
  resolution: string | null;
  affected_orders: { production_order_id?: string | null; order_number: string }[];
  source: string;
  reported_by: string | null;
  is_repeat: boolean;
  previous_breakdown_id: string | null;
  status: BreakdownStatus;
  cancel_reason: string | null;
  attributes: Record<string, unknown>;
  version: number;
  created_at: unknown;
}

export async function getBreakdownRow(db: Queryable, id: string, forUpdate = false) {
  const b = await one<BreakdownRow>(
    db,
    sql`SELECT * FROM maintenance.breakdown WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!b) throw notFound('BREAKDOWN_NOT_FOUND', 'Breakdown not found');
  return b;
}

export const breakdownRecord = (b: BreakdownRow, created = false) =>
  MaintenanceRecord.of('Breakdown', 'breakdown', b, { created });

export const breakdownTimes = (b: BreakdownRow): BreakdownTimes => ({
  occurred_at: toDate(b.occurred_at),
  detected_at: toDate(b.detected_at),
  reported_at: toDate(b.reported_at),
  production_interrupted_at: toDateOrNull(b.production_interrupted_at),
  response_at: toDateOrNull(b.response_at),
  repair_started_at: toDateOrNull(b.repair_started_at),
  restored_at: toDateOrNull(b.restored_at),
  returned_to_operation_at: toDateOrNull(b.returned_to_operation_at),
});

/** Event payload of breakdown events (MaintenanceTimelineData + breakdown facts). */
export const breakdownData = (
  b: BreakdownRow,
  summary: string,
  extra: Record<string, unknown> = {},
) => ({
  breakdown_id: b.id,
  site_id: b.site_id,
  machine_id: b.machine_id,
  number: b.breakdown_number,
  title: b.title,
  summary,
  status: b.status,
  severity: b.severity,
  operational_impact: b.operational_impact,
  category_code_id: b.category_code_id,
  is_repeat: b.is_repeat,
  occurred_at: iso(b.occurred_at),
  response_at: isoOrNull(b.response_at),
  repair_started_at: isoOrNull(b.repair_started_at),
  restored_at: isoOrNull(b.restored_at),
  returned_to_operation_at: isoOrNull(b.returned_to_operation_at),
  ...extra,
});

export async function addBreakdownEvent(
  env: Env,
  b: BreakdownRow,
  e: {
    event_type: string;
    milestone?: string | null;
    occurred_at: Date;
    notes?: string | null;
    details?: object;
  },
) {
  await env.tx.execute(sql`
    INSERT INTO maintenance.breakdown_event (id, tenant_id, site_id, breakdown_id, event_type, milestone, occurred_at,
      notes, details, recorded_by, recorded_at)
    VALUES (${uuid7()}, ${env.tenantId}, ${b.site_id}, ${b.id}, ${e.event_type}, ${e.milestone ?? null},
      ${e.occurred_at}, ${e.notes ?? null}, ${JSON.stringify(e.details ?? {})}::jsonb, ${env.userId}, ${env.now})`);
}

const MILESTONE_COLUMN = {
  detected: 'detected_at',
  production_interrupted: 'production_interrupted_at',
  response: 'response_at',
  repair_started: 'repair_started_at',
  restored: 'restored_at',
  returned_to_operation: 'returned_to_operation_at',
} as const;
export type Milestone = keyof typeof MILESTONE_COLUMN;

/**
 * Record a milestone (plan §4.3): validated for order, moves the status forward, kept as a
 * breakdown event. A milestone already set is corrected (a `correction` event keeps the old
 * value); `onlyIfEmpty` makes automatic milestones never overwrite a manual one.
 */
export async function applyMilestone(
  env: Env,
  b: BreakdownRow,
  milestone: Milestone,
  at: Date,
  options: { notes?: string | null; onlyIfEmpty?: boolean; source?: string } = {},
): Promise<BreakdownRow> {
  if (!['reported', 'in_progress', 'restored'].includes(b.status)) {
    throw conflict('BREAKDOWN_NOT_OPEN', `Breakdown ${b.breakdown_number} is ${b.status}`);
  }
  const column = MILESTONE_COLUMN[milestone];
  const previous = toDateOrNull(b[column]);
  if (previous && options.onlyIfEmpty) return b;
  if (at > env.now) throw invalid('FUTURE_TIME', 'A milestone cannot be in the future', 'at');
  const times = { ...breakdownTimes(b), [column]: at };
  const violation = milestoneViolation(times);
  if (violation) {
    if (options.onlyIfEmpty) return b; // automatic milestone that does not fit: leave it to the user
    throw invalid(
      'MILESTONE_ORDER',
      violation.message,
      violation.field === column ? 'at' : violation.field,
    );
  }
  const status = breakdownStatusAfter(b.status, milestone);
  const r = breakdownRecord(b);
  const after: BreakdownRow = { ...b, [column]: at, status };
  r.event(
    milestone === 'restored' ? 'restored' : 'milestone_recorded',
    at,
    breakdownData(after, `${milestone.replace(/_/g, ' ')} at ${at.toISOString()}`, { milestone }),
    b.site_id,
  );
  if (status !== b.status)
    r.transition(milestone, b.status, status, env.now, options.notes ?? null);
  await guardedUpdate(
    env.tx,
    'breakdown',
    b.id,
    b.version,
    sql`${sql.raw(column)} = ${at}, status = ${status}, version = ${r.version}, updated_at = ${env.now},
        updated_by = ${env.userId}`,
  );
  await addBreakdownEvent(env, b, {
    event_type: previous ? 'correction' : 'milestone',
    milestone,
    occurred_at: at,
    notes: options.notes ?? null,
    details: {
      ...(previous ? { previous: previous.toISOString() } : {}),
      ...(options.source ? { source: options.source } : {}),
    },
  });
  env.sink(r);
  return getBreakdownRow(env.tx, b.id);
}

/** Switch the breakdown's open downtime to `phase` when it is in one of `from` (or any). */
async function moveBreakdownDowntime(
  env: Env,
  breakdownId: string,
  phase: DowntimePhase,
  at: Date,
  from?: readonly DowntimePhase[],
) {
  for (const d of await openDowntime(env.tx, { breakdown_id: breakdownId })) {
    const current = await currentPhase(env.tx, d.id);
    if (current && current !== phase && (!from || from.includes(current))) {
      await switchPhase(env, d, phase, at < env.now ? at : env.now);
    }
  }
}

// -- work order effects --------------------------------------------------------------------------
export interface WorkOrderLink {
  id: string;
  wo_number: string;
  site_id: string;
  breakdown_id: string | null;
  defect_id: string | null;
  pm_occurrence_id: string | null;
}

export async function onWorkOrderStarted(env: Env, wo: WorkOrderLink, at: Date) {
  if (!wo.breakdown_id) return;
  const b = await getBreakdownRow(env.tx, wo.breakdown_id, true);
  if (['reported', 'in_progress'].includes(b.status)) {
    await applyMilestone(env, b, 'repair_started', at, {
      onlyIfEmpty: true,
      source: wo.wo_number,
    });
  }
  await moveBreakdownDowntime(env, wo.breakdown_id, 'repair', at, [
    'waiting_technician',
    'diagnosis',
  ]);
}

export async function onWorkOrderWaitingForParts(env: Env, wo: WorkOrderLink, at: Date) {
  if (wo.breakdown_id) await moveBreakdownDowntime(env, wo.breakdown_id, 'waiting_parts', at);
}

export async function onWorkOrderResumed(env: Env, wo: WorkOrderLink, at: Date) {
  if (wo.breakdown_id)
    await moveBreakdownDowntime(env, wo.breakdown_id, 'repair', at, ['waiting_parts']);
}

export async function onWorkOrderCompleted(env: Env, wo: WorkOrderLink, at: Date) {
  if (wo.breakdown_id) {
    const b = await getBreakdownRow(env.tx, wo.breakdown_id, true);
    if (['reported', 'in_progress'].includes(b.status)) {
      await applyMilestone(env, b, 'restored', at, { onlyIfEmpty: true, source: wo.wo_number });
    }
    // Restored, not yet verified: the remaining downtime is inspection and testing.
    await moveBreakdownDowntime(env, wo.breakdown_id, 'inspection_testing', at, [
      'waiting_technician',
      'diagnosis',
      'repair',
      'waiting_parts',
    ]);
  }
  if (wo.pm_occurrence_id) await completeOccurrence(env, wo.pm_occurrence_id, at);
  if (wo.defect_id) await setDefectStatus(env, wo.defect_id, 'resolved', ['work_order_created']);
}

export async function onWorkOrderCancelled(env: Env, wo: WorkOrderLink, reason: string) {
  if (wo.pm_occurrence_id) await missOccurrence(env, wo.pm_occurrence_id, reason);
  if (wo.defect_id) await setDefectStatus(env, wo.defect_id, 'open', ['work_order_created']);
}

// -- defects -------------------------------------------------------------------------------------
async function setDefectStatus(env: Env, defectId: string, status: string, from: string[]) {
  const d = await one<{
    id: string;
    tenant_id: string;
    site_id: string;
    defect_number: string;
    machine_id: string;
    title: string;
    status: string;
    version: number;
  }>(
    env.tx,
    sql`SELECT id, tenant_id, site_id, defect_number, machine_id, title, status, version
        FROM maintenance.defect WHERE id = ${defectId} FOR UPDATE`,
  );
  if (!d || !from.includes(d.status)) return;
  const r = MaintenanceRecord.of('Defect', 'defect', d).transition(
    'work_order',
    d.status,
    status,
    env.now,
  );
  r.event(
    status === 'resolved' ? 'resolved' : 'reopened',
    env.now,
    {
      defect_id: d.id,
      site_id: d.site_id,
      machine_id: d.machine_id,
      number: d.defect_number,
      title: d.title,
      summary: `Defect ${status}`,
      status,
    },
    d.site_id,
  );
  await guardedUpdate(
    env.tx,
    'defect',
    d.id,
    d.version,
    sql`status = ${status}, version = ${r.version}, updated_at = ${env.now}, updated_by = ${env.userId}`,
  );
  env.sink(r);
}

// -- preventive occurrences ----------------------------------------------------------------------
export interface OccurrenceRow {
  id: string;
  tenant_id: string;
  site_id: string;
  schedule_id: string;
  plan_id: string;
  machine_id: string;
  sequence_no: number;
  due_on: unknown;
  due_meter: string | null;
  window_start: unknown;
  window_end: unknown;
  trigger_reason: 'calendar' | 'meter' | 'manual';
  status: 'open' | 'completed' | 'missed' | 'skipped' | 'cancelled';
  is_overdue: boolean;
  work_order_id: string | null;
  completed_at: unknown;
  completed_meter: string | null;
  compliance: string | null;
  version: number;
}

export const occurrenceRecord = (o: OccurrenceRow, created = false) =>
  MaintenanceRecord.of('PmOccurrence', 'preventive_schedule', o, { created });

export const occurrenceData = (o: OccurrenceRow, extra: Record<string, unknown> = {}) => ({
  occurrence_id: o.id,
  schedule_id: o.schedule_id,
  plan_id: o.plan_id,
  site_id: o.site_id,
  machine_id: o.machine_id,
  sequence_no: o.sequence_no,
  due_on: dayOrNull(o.due_on),
  due_meter: o.due_meter,
  window_start: dayOrNull(o.window_start),
  window_end: dayOrNull(o.window_end),
  trigger_reason: o.trigger_reason,
  work_order_id: o.work_order_id,
  status: o.status,
  ...extra,
});

/** Latest lifetime value of the schedule's meter (null without a meter or reading). */
export async function scheduleMeter(db: Queryable, scheduleId: string) {
  return one<{ lifetime_value: string; meter_tolerance: string | null }>(
    db,
    sql`SELECT m.lifetime_value::text AS lifetime_value, s.meter_tolerance::text AS meter_tolerance
        FROM maintenance.pm_schedule s LEFT JOIN maintenance.meter_ref m ON m.id = s.meter_id
        WHERE s.id = ${scheduleId}`,
  );
}

/** Completion of the occurrence's work order (plan §4.2, "Completion"). */
export async function completeOccurrence(env: Env, occurrenceId: string, at: Date) {
  const o = await one<OccurrenceRow>(
    env.tx,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${occurrenceId} FOR UPDATE`,
  );
  if (!o || o.status !== 'open') return;
  const meter = await scheduleMeter(env.tx, o.schedule_id);
  const completedMeter = meter?.lifetime_value ?? null;
  const completedOn = await siteDay(env.tx, o.site_id, at);
  const result = complianceOf(
    {
      trigger_reason: o.trigger_reason,
      due_on: dayOrNull(o.due_on),
      due_meter: o.due_meter,
      window_start: dayOrNull(o.window_start)!,
      window_end: dayOrNull(o.window_end)!,
    },
    completedOn,
    completedMeter,
    meter?.meter_tolerance ?? null,
  );
  const r = occurrenceRecord(o).transition('complete', 'open', 'completed', env.now);
  await guardedUpdate(
    env.tx,
    'pm_occurrence',
    o.id,
    o.version,
    sql`status = 'completed', completed_at = ${at}, completed_meter = ${completedMeter}, compliance = ${result},
        version = ${r.version}`,
  );
  // The baseline moves forward: floating calendars and meter intervals count from here.
  await env.tx.execute(sql`
    UPDATE maintenance.pm_schedule SET last_completed_at = ${at},
      last_completed_meter = COALESCE(${completedMeter}::numeric, last_completed_meter),
      updated_at = ${env.now}
    WHERE id = ${o.schedule_id}`);
  r.event(
    'completed',
    at,
    occurrenceData(
      { ...o, status: 'completed' },
      {
        completed_at: at.toISOString(),
        completed_meter: completedMeter,
        compliance: result,
      },
    ),
    o.site_id,
  );
  env.sink(r);
}

/** The occurrence's work order was cancelled: the occurrence is missed (counts in compliance). */
export async function missOccurrence(env: Env, occurrenceId: string, reason: string) {
  const o = await one<OccurrenceRow>(
    env.tx,
    sql`SELECT * FROM maintenance.pm_occurrence WHERE id = ${occurrenceId} FOR UPDATE`,
  );
  if (!o || o.status !== 'open') return;
  const r = occurrenceRecord(o).transition('miss', 'open', 'missed', env.now, reason);
  await guardedUpdate(
    env.tx,
    'pm_occurrence',
    o.id,
    o.version,
    sql`status = 'missed', version = ${r.version}`,
  );
  r.event('missed', env.now, occurrenceData({ ...o, status: 'missed' }, { reason }), o.site_id);
  env.sink(r);
}
