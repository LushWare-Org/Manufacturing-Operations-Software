/**
 * Machine time, utilization and OEE (plan §4.3, workflows B and C): one run per machine and
 * plant-local day computes the day bucket and its calendar shifts from the status ledger (or, for
 * machines without status data, calendar time minus the union of recorded downtime), first-pass
 * counts at the machine's workstations and resolved ideal cycle times. Also the reads that
 * aggregate stored results (sums of seconds, counts and ideal seconds, ratios recomputed).
 */
import { sql } from 'drizzle-orm';
import { type z } from 'zod';
import {
  CalculatePerformanceBody,
  type CalculationResultSummary,
  type CalculationRunStatus,
  type Completeness,
  type CpReliabilityRow,
  type IssueSeverity,
  type LossEntry,
  type MachinePerformanceRow,
  type MachinePeriodResult,
  type OeeAggregate,
  type OeeFigures,
  type OeeLossRow,
  type OeeTrendPoint,
  type PerformanceQuery,
  type PlannedTimeBasis,
  type TimeBreakdown,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { scheduledSpans, shiftWindows } from '../domain/calendar';
import { scheduleBasis } from '../domain/schedule';
import { energyWithin } from '../domain/costing';
import { amount, convert, D, Decimal, fmtN, ratio, ZERO } from '../domain/money';
import { computeOee, oeeLosses, type OeeResult } from '../domain/oee';
import { reliability } from '../domain/reliability';
import { CostRecord } from '../domain/rules';
import {
  accountFromManual,
  accountFromStatus,
  intervalsFrom,
  type TimeAccount,
} from '../domain/time-ledger';
import { addDays, buckets, type Span } from '../domain/time';
import { iso, one, rows, toDate, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  conflict,
  dayRange,
  enqueue,
  invalid,
  localDay,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  refs,
  siteZone,
  syncIssues,
  type IssueInput,
} from './common';
import { calendarDef, idealCandidates, loadClassification, loadClassificationRows } from './config';
import { scheduleWindow } from './schedules';
import { commandEnv, type Env } from './events';
import {
  energyReadings,
  MACHINE_COLUMNS,
  manualStops,
  primaryMachineOf,
  statusPoints,
  type MachineInfo,
} from './ledger';
import { closedPeriodOn } from './periods';
import { loadFx, RateBook } from './rates';
import { finishRun, startRun } from './runs';

const SEC = (ms: number) => (ms / 1000).toFixed(2);

interface BucketDef {
  bucket: 'day' | 'shift';
  label: string;
  start: number;
  end: number;
}

interface OutputGroup {
  workstation_id: string;
  item_id: string | null;
  order_id: string;
  operation_code: string | null;
  good: string;
  scrap: string;
  rework: string;
  at: unknown;
}

export type MachineCalcOutcome =
  | { ok: true; runId: string; status: CalculationRunStatus; changed: boolean }
  | { ok: false; reason: 'MACHINE_NOT_FOUND' | 'PERIOD_CLOSED'; period?: string };

/** Ideal seconds per unit: machine + item → machine → work center + item → work center → routing. */
function idealResolver(
  candidates: Awaited<ReturnType<typeof idealCandidates>>,
  machine: MachineInfo,
  routingRun: (orderId: string, code: string | null) => Decimal | null,
) {
  return (
    itemId: string | null,
    orderId: string,
    code: string | null,
  ): { seconds: Decimal; source: string } | null => {
    const pick = (f: (c: (typeof candidates)[number]) => boolean) => candidates.find(f);
    const hit =
      (itemId && pick((c) => c.machine_id === machine.id && c.item_id === itemId)) ||
      pick((c) => c.machine_id === machine.id && !c.item_id) ||
      (itemId &&
        machine.work_center_id &&
        pick((c) => c.work_center_id === machine.work_center_id && c.item_id === itemId)) ||
      (machine.work_center_id &&
        pick((c) => c.work_center_id === machine.work_center_id && !c.item_id)) ||
      null;
    if (hit) {
      return {
        seconds: D(hit.seconds_per_unit),
        source: hit.machine_id
          ? hit.item_id
            ? 'machine_item'
            : 'machine'
          : hit.item_id
            ? 'work_center_item'
            : 'work_center',
      };
    }
    const run = routingRun(orderId, code);
    return run && run.gt(0) ? { seconds: run.times(60), source: 'routing_standard' } : null;
  };
}

export async function calculateMachineDay(
  env: Env,
  machineId: string,
  onDay: string,
  options: { reason: string; allowClosed?: boolean },
): Promise<MachineCalcOutcome> {
  const machine = await one<MachineInfo>(
    env.tx,
    sql`SELECT ${MACHINE_COLUMNS} FROM cost_performance.machine_ref WHERE id = ${machineId}`,
  );
  if (!machine) return { ok: false, reason: 'MACHINE_NOT_FOUND' };
  const subject = { siteId: machine.site_id, type: 'machine_day', id: machine.id, day: onDay };
  const closed = await closedPeriodOn(env.tx, machine.site_id, onDay);
  if (closed && !options.allowClosed) {
    await syncIssues(
      env,
      { ...subject, runId: null },
      [
        {
          code: 'CLOSED_PERIOD_CHANGE',
          severity: 'warning',
          message: `Source data of ${machine.machine_code} on ${onDay} changed after period ${closed} was closed; it was not recalculated`,
          details: { period: closed, day: onDay, reason: options.reason },
        },
      ],
      { resolveMissing: false },
    );
    return { ok: false, reason: 'PERIOD_CLOSED', period: closed };
  }
  const tz = await siteZone(env.tx, machine.site_id);
  const policy = await loadPolicy(env.tx);
  const classification = await loadClassification(env.tx);
  const calendar = await calendarDef(env.tx, machine.site_id);
  const [dayStart, dayEnd] = dayRange(onDay, onDay, tz);
  const now = env.now.getTime();
  const runId = await startRun(env, {
    siteId: machine.site_id,
    runType: 'machine_performance',
    subjectType: 'machine_day',
    subjectId: machine.id,
    periodStart: onDay,
    periodEnd: onDay,
    reason: options.reason,
    configVersion: policy.version,
  });
  const dayIssues: IssueInput[] = [];
  const noCalendar = () =>
    dayIssues.push({
      code: 'NO_CALENDAR',
      severity: 'info',
      message:
        'The plant has no performance calendar: scheduled time is the day minus not-scheduled statuses',
      details: { day: onDay },
    });
  if (policy.planned_time_basis === 'calendar' && !calendar) noCalendar();
  const shifts = calendar ? shiftWindows(calendar, onDay, onDay, tz) : [];
  const bucketDefs: BucketDef[] = [
    { bucket: 'day', label: onDay, start: dayStart, end: dayEnd },
    ...shifts.map((s) => ({
      bucket: 'shift' as const,
      label: `${onDay} ${s.name}`,
      start: s.start,
      end: s.end,
    })),
  ];
  const from = Math.min(...bucketDefs.map((b) => b.start));
  const to = Math.max(...bucketDefs.map((b) => b.end));
  const calSpans: Span[] | null = calendar
    ? scheduledSpans(calendar, onDay, addDays(onDay, 1), tz)
    : null;

  // status or manual time basis
  const anyStatus = await one(
    env.tx,
    sql`SELECT 1 FROM cost_performance.machine_status_point WHERE machine_id = ${machine.id} LIMIT 1`,
  );
  const points = anyStatus
    ? (await statusPoints(env.tx, [machine.id], from, to)).get(machine.id)!
    : [];
  const intervals = anyStatus ? intervalsFrom(points, from, Math.min(to, Math.max(now, from))) : [];
  const stops = anyStatus
    ? []
    : ((await manualStops(env.tx, [machine.id], from, to, now)).get(machine.id) ?? []);

  // counts at the workstations where this machine is the primary
  const wsIds = machine.workstations.map((w) => w.workstation_id);
  const siblings = wsIds.length
    ? await rows<MachineInfo>(
        env.tx,
        sql`SELECT ${MACHINE_COLUMNS} FROM cost_performance.machine_ref
             WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(workstations) w
                            WHERE (w->>'workstation_id')::uuid = ANY(${uuidArray(wsIds)}))`,
      )
    : [];
  const countedWs = wsIds.filter((ws) => primaryMachineOf(ws, siblings) === machine.id);

  // planned time basis: the published schedule, the calendar or the statuses (plan §4.3)
  let basis: PlannedTimeBasis = policy.planned_time_basis;
  let planSpans: Span[] | null = null;
  let scheduleUsed: string[] = [];
  if (basis === 'schedule') {
    const window = await scheduleWindow(
      env.tx,
      machine.site_id,
      { machineId: machine.id, workstationIds: countedWs, workCenterId: machine.work_center_id },
      from,
      to,
    );
    const s = scheduleBasis(
      window.covered,
      window.operations,
      { machineId: machine.id, workstationIds: countedWs, workCenterId: machine.work_center_id },
      from,
      to,
    );
    if (s.kind === 'schedule') {
      planSpans = s.spans;
      scheduleUsed = window.schedules;
    } else {
      basis = calendar ? 'calendar' : 'status';
      dayIssues.push({
        code: s.reason,
        severity: 'info',
        message:
          s.reason === 'NO_SCHEDULE'
            ? `No published schedule covers ${onDay}: the ${basis} basis was used`
            : `The schedule plans the work center, not this machine: the ${basis} basis was used`,
        details: { day: onDay, basis },
      });
      if (!calendar) noCalendar();
    }
  }
  if (basis === 'calendar' && calendar) planSpans = calSpans;
  const outputs = countedWs.length
    ? await rows<OutputGroup>(
        env.tx,
        sql`SELECT workstation_id, item_id, order_id, operation_code, good_quantity::text AS good,
              scrap_quantity::text AS scrap, rework_quantity::text AS rework, occurred_at AS at
            FROM cost_performance.production_output_fact
            WHERE workstation_id = ANY(${uuidArray(countedWs)})
              AND occurred_at >= ${new Date(from)} AND occurred_at < ${new Date(to)}`,
      )
    : [];
  const candidates = await idealCandidates(env.tx, machine.site_id, onDay);
  const routingOps = new Map<string, { operation_code: string; run_minutes_per_unit: string }[]>();
  const orderIds = [...new Set(outputs.map((o) => o.order_id))];
  if (orderIds.length) {
    const list = await rows<{
      id: string;
      operations: { operation_code: string; run_minutes_per_unit: string }[] | null;
    }>(
      env.tx,
      sql`SELECT o.id, r.operations FROM cost_performance.production_order_ref o
          LEFT JOIN cost_performance.routing_ref r ON r.id = o.routing_id
          WHERE o.id = ANY(${uuidArray(orderIds)})`,
    );
    for (const r of list) routingOps.set(r.id, r.operations ?? []);
  }
  const resolveIdeal = idealResolver(candidates, machine, (orderId, code) => {
    const op = routingOps.get(orderId)?.find((o) => o.operation_code === code);
    return op ? D(op.run_minutes_per_unit) : null;
  });

  // cost inputs
  const book = await RateBook.load(env.tx, machine.site_id);
  const rate = book.machineFor({ id: machine.id, work_center_id: machine.work_center_id }, onDay);
  const fx = await loadFx(env.tx);
  const energy = (await energyReadings(env.tx, [machine.id], from, to)).get(machine.id) ?? [];
  const incidents = await rows<{ started_at: unknown; ended_at: unknown }>(
    env.tx,
    sql`SELECT started_at, ended_at FROM cost_performance.downtime_event
         WHERE machine_id = ${machine.id} AND started_at < ${new Date(to)}
           AND (ended_at IS NULL OR ended_at > ${new Date(from)})`,
  );
  if (!rate) {
    dayIssues.push({
      code: 'MISSING_MACHINE_RATE',
      severity: 'warning',
      message: `No machine rate for ${machine.machine_code} on ${onDay}: operating cost is not calculated`,
      details: { day: onDay },
    });
  }

  const results = bucketDefs.map((b) => {
    const issues: { code: string; severity: IssueSeverity; message: string }[] = [];
    const end = Math.min(b.end, Math.max(now, b.start));
    let account: TimeAccount | null;
    if (anyStatus) {
      account = accountFromStatus(b.start, b.end, intervals, planSpans, classification);
      if (end < b.end) {
        // the future part of the bucket is not yet known: it is not counted as unknown loss
        const future = accountFromStatus(
          end,
          b.end,
          [{ start: end, end: b.end, status: 'offline' }],
          planSpans,
          classification,
        );
        account.scheduled -= future.scheduled;
        account.plannedProduction -= future.scheduled;
        account.byClass.unknown = Math.max(0, account.byClass.unknown - future.scheduled);
        account.availabilityLoss = Math.max(0, account.availabilityLoss - future.scheduled);
        const u = account.losses.get('unknown') ?? 0;
        if (u > 0) account.losses.set('unknown', Math.max(0, u - future.scheduled));
      }
    } else {
      account = accountFromManual(b.start, end, stops, planSpans ?? calSpans);
      if (account) {
        issues.push({
          code: 'NO_TIME_DATA',
          severity: 'warning',
          message: 'No machine status data: calendar time minus recorded downtime was used',
        });
      }
    }
    const scopeOutputs = outputs.filter((o) => {
      const t = toDate(o.at).getTime();
      return t >= b.start && t < b.end;
    });
    let total = ZERO;
    let goodCount = ZERO;
    let scrapCount = ZERO;
    let reworkCount = ZERO;
    let idealMs: Decimal | null = ZERO;
    const sources = new Set<string>();
    for (const o of scopeOutputs) {
      const units = D(o.good).plus(o.scrap).plus(o.rework);
      total = total.plus(units);
      goodCount = goodCount.plus(o.good);
      scrapCount = scrapCount.plus(o.scrap);
      reworkCount = reworkCount.plus(o.rework);
      const ideal = resolveIdeal(o.item_id, o.order_id, o.operation_code);
      if (!ideal) idealMs = null;
      else {
        sources.add(ideal.source);
        if (idealMs !== null) idealMs = idealMs.plus(units.times(ideal.seconds).times(1000));
      }
    }
    let oee: OeeResult;
    if (account) {
      oee = computeOee({
        plannedProductionMs: account.plannedProduction,
        operatingMs: account.operating,
        scheduledMs: policy.utilization_basis === 'calendar' ? account.calendar : account.scheduled,
        calendarMs: account.calendar,
        totalCount: total,
        goodCount,
        idealMs,
      });
      for (const d of oee.diagnostics) issues.push(d);
      if (account.byClass.unknown > 0) {
        issues.push({
          code: 'UNKNOWN_STATUS_TIME',
          severity: 'warning',
          message: `${(account.byClass.unknown / 60_000).toFixed(0)} min of scheduled time had no known status (counted as availability loss)`,
        });
      }
    } else {
      oee = {
        availability: null,
        performance: null,
        quality: total.gt(0) ? ratio(goodCount.dividedBy(total)) : null,
        oee: null,
        utilization: null,
        calendarUtilization: null,
        suspect: false,
        diagnostics: [],
      };
      issues.push({
        code: 'NO_TIME_DATA',
        severity: 'error',
        message:
          'No machine status data and no performance calendar: time and OEE cannot be calculated',
      });
    }
    // losses
    const losses: LossEntry[] = [];
    if (account) {
      for (const [category, ms] of account.losses) {
        if (ms > 0) losses.push({ kind: 'availability', category, seconds: SEC(ms) });
      }
      const l = oeeLosses({
        plannedProductionMs: account.plannedProduction,
        operatingMs: account.operating,
        scheduledMs: account.scheduled,
        calendarMs: account.calendar,
        totalCount: total,
        goodCount,
        idealMs,
      });
      if (l.performance !== null && l.performance > 0) {
        losses.push({
          kind: 'performance',
          category: total.isZero() ? 'no_output' : 'speed_loss',
          seconds: SEC(l.performance),
        });
      }
      if (l.quality !== null && l.quality > 0) {
        losses.push({ kind: 'quality', category: 'defects_and_rework', seconds: SEC(l.quality) });
      }
    }
    // operating cost and energy
    const operatingSpans = account?.operatingSpans ?? [];
    const kwh = energy.length ? energyWithin(energy, [[b.start, b.end]]) : null;
    let operatingCost: Decimal | null = null;
    let energyCost: Decimal | null = null;
    if (rate && account) {
      const h = D(account.operating).dividedBy(3_600_000);
      let c = rate.method === 'metered' ? ZERO : h.times(rate.operating_hourly);
      c = c.plus(h.times(rate.consumables_hourly));
      if (
        !(rate.method === 'hourly' && rate.energy_included) &&
        rate.energy_rate_per_kwh !== null
      ) {
        const opKwh = energy.length ? energyWithin(energy, operatingSpans) : null;
        energyCost = opKwh === null ? null : opKwh.times(rate.energy_rate_per_kwh);
        if (opKwh === null) {
          issues.push({
            code: 'MISSING_ENERGY_DATA',
            severity: 'warning',
            message: 'No energy readings: energy cost is not included',
          });
        }
      }
      operatingCost = convert(
        c.plus(energyCost ?? ZERO),
        rate.currency,
        policy.base_currency,
        onDay,
        fx,
      );
      if (energyCost !== null)
        energyCost = convert(energyCost, rate.currency, policy.base_currency, onDay, fx);
      if (operatingCost === null) {
        issues.push({
          code: 'MISSING_EXCHANGE_RATE',
          severity: 'warning',
          message: `No exchange rate ${rate.currency} → ${policy.base_currency}`,
        });
      }
    }
    const errors = issues.some((i) => i.severity === 'error');
    const completeness: Completeness = !account
      ? 'incomplete'
      : errors || account.source === 'manual' || account.byClass.unknown > 0
        ? 'partial'
        : 'complete';
    const downtimeEvents = incidents.filter((i) => {
      const s = toDate(i.started_at).getTime();
      const e = i.ended_at ? toDate(i.ended_at).getTime() : now;
      return s < b.end && e > b.start;
    }).length;
    const time: TimeBreakdown = account
      ? {
          calendar_s: SEC(account.calendar),
          scheduled_s: SEC(account.scheduled),
          planned_production_s: SEC(account.plannedProduction),
          operating_s: SEC(account.operating),
          setup_s: SEC(account.byClass.setup),
          planned_stop_s: SEC(account.byClass.planned_stop),
          maintenance_s: SEC(account.byClass.maintenance),
          unplanned_stop_s: SEC(account.byClass.unplanned_stop),
          idle_s: SEC(account.byClass.idle),
          not_scheduled_s: SEC(account.byClass.not_scheduled),
          unknown_s: SEC(account.byClass.unknown),
          availability_loss_s: SEC(account.availabilityLoss),
          excluded_s: SEC(account.excluded),
        }
      : {
          calendar_s: SEC(b.end - b.start),
          scheduled_s: '0.00',
          planned_production_s: '0.00',
          operating_s: '0.00',
          setup_s: '0.00',
          planned_stop_s: '0.00',
          maintenance_s: '0.00',
          unplanned_stop_s: '0.00',
          idle_s: '0.00',
          not_scheduled_s: '0.00',
          unknown_s: SEC(b.end - b.start),
          availability_loss_s: '0.00',
          excluded_s: '0.00',
        };
    return {
      ...b,
      time,
      counts: { total, good: goodCount, scrap: scrapCount, rework: reworkCount },
      idealS: idealMs === null ? null : idealMs.dividedBy(1000),
      oee,
      operatingCost,
      kwh,
      energyCost,
      downtimeEvents,
      losses,
      completeness,
      issues,
      idealSource: sources.size ? [...sources].sort().join(',') : null,
    };
  });

  // issues of the day bucket become data-quality issues of the machine-day
  const day0 = results[0]!;
  const allIssues = [...dayIssues, ...day0.issues.map((i) => ({ ...i, details: { day: onDay } }))];
  const issueCount = await syncIssues(env, { ...subject, runId }, allIssues);
  const r6 = (v: Decimal | null) => fmtN(v === null ? null : ratio(v));
  const inputs = {
    machine: machine.id,
    day: onDay,
    policy_version: policy.version,
    status_points: points.length,
    manual_stops: stops.length,
    outputs: outputs.length,
    rate_id: rate?.id ?? null,
    calendar: calendar
      ? { shifts: calendar.shifts.length, closed: calendar.closedDates.includes(onDay) }
      : null,
    planned_time_basis: basis,
    schedules: scheduleUsed,
    results: results.map((r) => [
      r.bucket,
      r.label,
      r.time,
      r.counts.total.toFixed(),
      r.counts.good.toFixed(),
      r6(r.oee.availability),
      r6(r.oee.performance),
      r6(r.oee.quality),
      fmtN(r.operatingCost === null ? null : amount(r.operatingCost)),
      r.completeness,
      r.losses,
    ]),
  };
  const status: CalculationRunStatus =
    day0.completeness === 'complete' ? 'completed' : 'partially_completed';
  const outcome = await finishRun(env, runId, { status, inputs, issueCount });
  if (!outcome.changed) return { ok: true, runId, status: 'superseded', changed: false };

  await env.tx.execute(sql`
    UPDATE cost_performance.machine_period_result SET is_current = false
     WHERE machine_id = ${machine.id} AND is_current
       AND ((bucket = 'day' AND bucket_start = ${new Date(dayStart)})
         OR (bucket = 'shift' AND bucket_label LIKE ${`${onDay} %`}))`);
  for (const r of results) {
    await env.tx.execute(sql`
      INSERT INTO cost_performance.machine_period_result (id, tenant_id, site_id, run_id, machine_id, bucket, bucket_label,
        bucket_start, bucket_end, is_current, calendar_s, scheduled_s, planned_production_s, operating_s, setup_s,
        planned_stop_s, maintenance_s, unplanned_stop_s, idle_s, not_scheduled_s, unknown_s, availability_loss_s,
        excluded_s, total_count, good_count, scrap_count, rework_count, ideal_s, availability, performance, quality,
        oee, utilization, calendar_utilization, suspect, operating_cost, energy_kwh, energy_cost, currency,
        downtime_events, losses, completeness, issues, ideal_source, calculated_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${machine.site_id}, ${runId}, ${machine.id}, ${r.bucket}, ${r.label},
        ${new Date(r.start)}, ${new Date(r.end)}, true, ${r.time.calendar_s}, ${r.time.scheduled_s},
        ${r.time.planned_production_s}, ${r.time.operating_s}, ${r.time.setup_s}, ${r.time.planned_stop_s},
        ${r.time.maintenance_s}, ${r.time.unplanned_stop_s}, ${r.time.idle_s}, ${r.time.not_scheduled_s},
        ${r.time.unknown_s}, ${r.time.availability_loss_s}, ${r.time.excluded_s}, ${r.counts.total.toFixed()},
        ${r.counts.good.toFixed()}, ${r.counts.scrap.toFixed()}, ${r.counts.rework.toFixed()},
        ${r.idealS === null ? null : r.idealS.toFixed(2)}, ${r6(r.oee.availability)}, ${r6(r.oee.performance)},
        ${r6(r.oee.quality)}, ${r6(r.oee.oee)}, ${r6(r.oee.utilization)}, ${r6(r.oee.calendarUtilization)},
        ${r.oee.suspect}, ${r.operatingCost === null ? null : amount(r.operatingCost).toFixed()},
        ${r.kwh === null ? null : r.kwh.toDecimalPlaces(6).toFixed()},
        ${r.energyCost === null ? null : amount(r.energyCost).toFixed()}, ${policy.base_currency}, ${r.downtimeEvents},
        ${JSON.stringify(r.losses)}::jsonb, ${r.completeness}, ${JSON.stringify(r.issues)}::jsonb, ${r.idealSource},
        ${env.now})`);
  }

  const record = CostRecord.of('MachinePerformance', 'machine_performance', {
    id: machine.id,
    tenant_id: env.tenantId,
  });
  const figures = {
    machine_id: machine.id,
    machine_code: machine.machine_code,
    day: onDay,
    run_id: runId,
    availability: r6(day0.oee.availability),
    performance: r6(day0.oee.performance),
    quality: r6(day0.oee.quality),
    oee: r6(day0.oee.oee),
    utilization: r6(day0.oee.utilization),
    completeness: day0.completeness,
  };
  record.event('calculated', env.now, figures, machine.site_id);
  const target = (pct: string) => D(pct).dividedBy(100);
  if (
    day0.completeness === 'complete' &&
    day0.oee.oee !== null &&
    day0.oee.oee.lt(target(policy.oee_target_pct))
  ) {
    record.event(
      'oee_below_target',
      env.now,
      { ...figures, target: target(policy.oee_target_pct).toFixed() },
      machine.site_id,
    );
  }
  if (
    day0.completeness === 'complete' &&
    day0.oee.utilization !== null &&
    D(day0.time.scheduled_s).gt(0) &&
    day0.oee.utilization.lt(target(policy.utilization_target_pct))
  ) {
    record.event(
      'utilization_below_target',
      env.now,
      { ...figures, target: target(policy.utilization_target_pct).toFixed() },
      machine.site_id,
    );
  }
  env.sink(record);
  return { ok: true, runId, status, changed: true };
}

// -- command ---------------------------------------------------------------------------------------------
const SYNC_SUBJECTS = 62;

export const CalculatePerformance = defineCommand({
  type: 'cost_performance.CalculatePerformance.v1',
  permission: null,
  schema: CalculatePerformanceBody,
  async handle(b, ctx) {
    authorize(ctx.principal, P.CALCULATION_RUN, b.site_id);
    const env = commandEnv(ctx);
    const reason = b.reason?.trim() || 'manual';
    const machines = b.machine_ids?.length
      ? await rows<{ id: string; site_id: string }>(
          ctx.tx,
          sql`SELECT id, site_id FROM cost_performance.machine_ref WHERE id = ANY(${uuidArray(b.machine_ids)})`,
        )
      : await rows<{ id: string; site_id: string }>(
          ctx.tx,
          sql`SELECT id, site_id FROM cost_performance.machine_ref
               WHERE site_id = ${b.site_id} AND lifecycle_status NOT IN ('retired', 'disposed')`,
        );
    if (machines.some((m) => m.site_id !== b.site_id)) {
      throw invalid('SITE_MISMATCH', 'A machine belongs to another plant', 'machine_ids');
    }
    const days: string[] = [];
    for (let d = b.from; d <= b.to && days.length < 366; d = addDays(d, 1)) days.push(d);
    const out: CalculationResultSummary = { runs: [], queued: 0 };
    const allowClosed =
      ctx.principal.can(P.PERIOD_RECALCULATE_CLOSED, b.site_id) && Boolean(b.reason?.trim());
    if (machines.length * days.length <= SYNC_SUBJECTS) {
      for (const m of machines) {
        for (const d of days) {
          const r = await calculateMachineDay(env, m.id, d, { reason, allowClosed });
          if (!r.ok && r.reason === 'PERIOD_CLOSED') {
            throw conflict('PERIOD_CLOSED', `${d} is in the closed period ${r.period}`, {
              period: r.period,
            });
          }
          if (r.ok) out.runs.push({ id: r.runId, subject_id: m.id, status: r.status });
        }
      }
    } else {
      for (const m of machines) {
        for (const d of days)
          await enqueue(env, 'machine_day', m.id, reason, { day: d, siteId: b.site_id });
      }
      out.queued = machines.length * days.length;
    }
    ctx.audit({
      resourceType: 'machine_performance',
      resourceId: b.site_id,
      changes: {
        from: { from: null, to: b.from },
        to: { from: null, to: b.to },
        machines: { from: null, to: machines.length },
      },
    });
    return out;
  },
});

// -- reads -----------------------------------------------------------------------------------------------
interface PeriodRow {
  id: string;
  run_id: string;
  machine_id: string;
  site_id: string;
  bucket: 'day' | 'shift';
  bucket_label: string;
  bucket_start: unknown;
  bucket_end: unknown;
  calendar_s: string;
  scheduled_s: string;
  planned_production_s: string;
  operating_s: string;
  setup_s: string;
  planned_stop_s: string;
  maintenance_s: string;
  unplanned_stop_s: string;
  idle_s: string;
  not_scheduled_s: string;
  unknown_s: string;
  availability_loss_s: string;
  excluded_s: string;
  total_count: string;
  good_count: string;
  scrap_count: string;
  rework_count: string;
  ideal_s: string | null;
  availability: string | null;
  performance: string | null;
  quality: string | null;
  oee: string | null;
  utilization: string | null;
  calendar_utilization: string | null;
  suspect: boolean;
  operating_cost: string | null;
  energy_kwh: string | null;
  energy_cost: string | null;
  currency: string;
  downtime_events: number;
  losses: LossEntry[];
  completeness: Completeness;
  issues: MachinePeriodResult['issues'];
  ideal_source: string | null;
  calculated_at: unknown;
}

const TIME_KEYS = [
  'calendar_s',
  'scheduled_s',
  'planned_production_s',
  'operating_s',
  'setup_s',
  'planned_stop_s',
  'maintenance_s',
  'unplanned_stop_s',
  'idle_s',
  'not_scheduled_s',
  'unknown_s',
  'availability_loss_s',
  'excluded_s',
] as const;

const PERIOD_COLUMNS = sql`id, run_id, machine_id, site_id, bucket, bucket_label, bucket_start, bucket_end,
  calendar_s::text, scheduled_s::text, planned_production_s::text, operating_s::text, setup_s::text,
  planned_stop_s::text, maintenance_s::text, unplanned_stop_s::text, idle_s::text, not_scheduled_s::text,
  unknown_s::text, availability_loss_s::text, excluded_s::text, total_count::text, good_count::text,
  scrap_count::text, rework_count::text, ideal_s::text, availability::text, performance::text, quality::text,
  oee::text, utilization::text, calendar_utilization::text, suspect, operating_cost::text, energy_kwh::text,
  energy_cost::text, currency, downtime_events, losses, completeness, issues, ideal_source, calculated_at`;

const t = (v: string | null) => (v === null ? null : new Decimal(v).toFixed());

export interface PerfFilter {
  site_id?: string;
  machine_id?: string;
  production_line_id?: string;
  work_center_id?: string;
  from?: string;
  to?: string;
  bucket?: 'day' | 'shift';
}

/** Current period results matching the filter (default: last 7 days of the plant time zone). */
export async function periodRows(db: Queryable, q: PerfFilter, now: Date): Promise<PeriodRow[]> {
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const to = q.to ?? localDay(now, tz);
  const from = q.from ?? addDays(to, -6);
  const [a, b] = dayRange(from, to, tz);
  return rows<PeriodRow>(
    db,
    sql`SELECT ${PERIOD_COLUMNS} FROM cost_performance.machine_period_result r
        WHERE ${where([
          sql`r.is_current`,
          sql`r.bucket = ${q.bucket ?? 'day'}`,
          sql`r.bucket_start >= ${new Date(a)} AND r.bucket_start < ${new Date(b)}`,
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          q.machine_id ? sql`r.machine_id = ${q.machine_id}` : null,
          q.production_line_id || q.work_center_id
            ? sql`EXISTS (SELECT 1 FROM cost_performance.machine_ref m WHERE m.id = r.machine_id
                   ${q.production_line_id ? sql`AND m.production_line_id = ${q.production_line_id}` : sql``}
                   ${q.work_center_id ? sql`AND m.work_center_id = ${q.work_center_id}` : sql``})`
            : null,
        ])}
        ORDER BY r.bucket_start, r.machine_id
        LIMIT 20000`,
  );
}

/** Sums seconds, counts and ideal seconds, then recomputes the ratios (never averages percentages). */
export function aggregate(list: readonly PeriodRow[]): TimeBreakdown &
  OeeFigures & {
    completeness: Completeness;
    complete: number;
    operating_cost: Decimal | null;
    energy_kwh: Decimal | null;
  } {
  const sum = (k: keyof PeriodRow) => list.reduce((s, r) => s.plus(D(r[k] as string)), ZERO);
  const time = Object.fromEntries(
    TIME_KEYS.map((k) => [k, sum(k).toFixed(2)]),
  ) as unknown as TimeBreakdown;
  const total = sum('total_count');
  const good = sum('good_count');
  const idealKnown = list.every((r) => r.ideal_s !== null || D(r.total_count).isZero());
  const ideal = idealKnown ? list.reduce((s, r) => s.plus(D(r.ideal_s ?? 0)), ZERO) : null;
  const oee = computeOee({
    plannedProductionMs: D(time.planned_production_s).times(1000).toNumber(),
    operatingMs: D(time.operating_s).times(1000).toNumber(),
    scheduledMs: D(time.scheduled_s).times(1000).toNumber(),
    calendarMs: D(time.calendar_s).times(1000).toNumber(),
    totalCount: total,
    goodCount: good,
    idealMs: ideal === null ? null : ideal.times(1000),
  });
  const complete = list.filter((r) => r.completeness === 'complete').length;
  const costKnown = list.filter((r) => r.operating_cost !== null);
  const kwhKnown = list.filter((r) => r.energy_kwh !== null);
  return {
    ...time,
    availability: fmtN(oee.availability),
    performance: fmtN(oee.performance),
    quality: fmtN(oee.quality),
    oee: fmtN(oee.oee),
    utilization: fmtN(oee.utilization),
    calendar_utilization: fmtN(oee.calendarUtilization),
    total_count: total.toFixed(),
    good_count: good.toFixed(),
    scrap_count: sum('scrap_count').toFixed(),
    rework_count: sum('rework_count').toFixed(),
    ideal_s: ideal === null ? null : ideal.toFixed(2),
    suspect: oee.suspect || list.some((r) => r.suspect),
    completeness:
      list.length === 0
        ? 'incomplete'
        : complete === list.length
          ? 'complete'
          : list.some((r) => r.completeness !== 'incomplete')
            ? 'partial'
            : 'incomplete',
    complete,
    operating_cost: costKnown.length
      ? costKnown.reduce((s, r) => s.plus(D(r.operating_cost)), ZERO)
      : null,
    energy_kwh: kwhKnown.length ? kwhKnown.reduce((s, r) => s.plus(D(r.energy_kwh)), ZERO) : null,
  };
}

function periodView(
  r: PeriodRow,
  machine: (id: string) => MachinePeriodResult['machine'],
): MachinePeriodResult {
  return {
    id: r.id,
    run_id: r.run_id,
    machine: machine(r.machine_id),
    site_id: r.site_id,
    bucket: r.bucket,
    bucket_label: r.bucket_label,
    bucket_start: iso(r.bucket_start),
    bucket_end: iso(r.bucket_end),
    ...(Object.fromEntries(TIME_KEYS.map((k) => [k, r[k]])) as unknown as TimeBreakdown),
    availability: t(r.availability),
    performance: t(r.performance),
    quality: t(r.quality),
    oee: t(r.oee),
    utilization: t(r.utilization),
    calendar_utilization: t(r.calendar_utilization),
    total_count: t(r.total_count)!,
    good_count: t(r.good_count)!,
    scrap_count: t(r.scrap_count)!,
    rework_count: t(r.rework_count)!,
    ideal_s: r.ideal_s,
    suspect: r.suspect,
    operating_cost: t(r.operating_cost),
    energy_kwh: t(r.energy_kwh),
    energy_cost: t(r.energy_cost),
    currency: r.currency,
    downtime_events: r.downtime_events,
    losses: r.losses,
    completeness: r.completeness,
    issues: r.issues,
    ideal_source: r.ideal_source,
    calculated_at: iso(r.calculated_at),
  };
}

async function machineInfo(db: Queryable, ids: readonly string[]) {
  return new Map(
    (
      await rows<MachineInfo>(
        db,
        sql`SELECT ${MACHINE_COLUMNS} FROM cost_performance.machine_ref WHERE id = ANY(${uuidArray([...new Set(ids)])})`,
      )
    ).map((m) => [m.id, m]),
  );
}

/** Failures (closed unplanned breakdowns) and their repair durations per machine in [from, to). */
async function failures(db: Queryable, machineIds: readonly string[], from: Date, to: Date) {
  const list = machineIds.length
    ? await rows<{ machine_id: string; ms: string }>(
        db,
        sql`SELECT machine_id, (extract(epoch FROM ended_at - started_at) * 1000)::text AS ms
              FROM cost_performance.downtime_event
             WHERE machine_id = ANY(${uuidArray([...machineIds])}) AND NOT is_planned
               AND category = 'equipment_breakdown' AND ended_at IS NOT NULL
               AND started_at >= ${from} AND started_at < ${to}`,
      )
    : [];
  const out = new Map<string, number[]>();
  for (const r of list) out.set(r.machine_id, [...(out.get(r.machine_id) ?? []), Number(r.ms)]);
  return out;
}

async function maintenanceCost(
  db: Queryable,
  machineIds: readonly string[],
  from: Date,
  to: Date,
  base: string,
) {
  const list = machineIds.length
    ? await rows<{ machine_id: string; currency: string; amount: string }>(
        db,
        sql`SELECT machine_id, currency, sum(amount)::text AS amount FROM cost_performance.maintenance_cost_fact
             WHERE machine_id = ANY(${uuidArray([...machineIds])}) AND incurred_at >= ${from} AND incurred_at < ${to}
             GROUP BY machine_id, currency`,
      )
    : [];
  const fx = await loadFx(db);
  const out = new Map<string, Decimal | null>();
  const onDay = to.toISOString().slice(0, 10);
  for (const r of list) {
    const v = convert(D(r.amount), r.currency, base, onDay, fx);
    const prev = out.has(r.machine_id) ? out.get(r.machine_id)! : ZERO;
    out.set(r.machine_id, prev === null || v === null ? null : prev.plus(v));
  }
  return out;
}

export async function machinePerformanceList(
  db: Queryable,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<MachinePerformanceRow[]> {
  const list = await periodRows(db, { ...q, bucket: 'day' }, now);
  const byMachine = new Map<string, PeriodRow[]>();
  for (const r of list) byMachine.set(r.machine_id, [...(byMachine.get(r.machine_id) ?? []), r]);
  const info = await machineInfo(db, [...byMachine.keys()]);
  const machine = await refs(db, 'machine_ref', [...byMachine.keys()]);
  const policy = await loadPolicy(db);
  const starts = list.map((r) => toDate(r.bucket_start).getTime());
  const from = new Date(starts.length ? Math.min(...starts) : now.getTime());
  const to = new Date(
    list.length ? Math.max(...list.map((r) => toDate(r.bucket_end).getTime())) : now.getTime(),
  );
  const fails = await failures(db, [...byMachine.keys()], from, to);
  const maint = await maintenanceCost(db, [...byMachine.keys()], from, to, policy.base_currency);
  return [...byMachine.entries()]
    .map(([id, rs]) => {
      const a = aggregate(rs);
      const opHours = D(a.operating_s).dividedBy(3600);
      const rel = reliability(D(a.operating_s).times(1000).toNumber(), fails.get(id) ?? []);
      const m = maint.has(id) ? maint.get(id)! : ZERO;
      const { complete: _c, operating_cost, energy_kwh, ...figures } = a;
      return {
        ...figures,
        machine: machine(id)!,
        site_id: rs[0]!.site_id,
        work_center_id: info.get(id)?.work_center_id ?? null,
        production_line_id: info.get(id)?.production_line_id ?? null,
        days: rs.length,
        operating_cost: fmtN(operating_cost === null ? null : amount(operating_cost)),
        cost_per_operating_hour:
          operating_cost !== null && opHours.gt(0)
            ? amount(operating_cost.dividedBy(opHours)).toFixed()
            : null,
        energy_kwh: fmtN(energy_kwh),
        maintenance_cost: fmtN(m === null ? null : amount(m)),
        maintenance_cost_per_operating_hour:
          m !== null && opHours.gt(0) ? amount(m.dividedBy(opHours)).toFixed() : null,
        failures: rel.failures,
        mtbf_hours: fmtN(rel.mtbfHours?.toDecimalPlaces(2) ?? null),
        mttr_hours: fmtN(rel.mttrHours?.toDecimalPlaces(2) ?? null),
      };
    })
    .sort((x, y) => x.machine.code.localeCompare(y.machine.code));
}

export async function machinePeriods(
  db: Queryable,
  machineId: string,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<{ summary: MachinePerformanceRow | null; periods: MachinePeriodResult[] }> {
  const m = await one<{ site_id: string }>(
    db,
    sql`SELECT site_id FROM cost_performance.machine_ref WHERE id = ${machineId}`,
  );
  if (!m) throw notFound('MACHINE_NOT_FOUND', 'Machine not synchronized');
  const list = await periodRows(db, { ...q, site_id: m.site_id, machine_id: machineId }, now);
  const machine = await refs(db, 'machine_ref', [machineId]);
  const summary =
    (
      await machinePerformanceList(db, { ...q, site_id: m.site_id, machine_id: machineId }, now)
    )[0] ?? null;
  return { summary, periods: list.map((r) => periodView(r, (id) => machine(id)!)) };
}

export async function oeeAggregate(
  db: Queryable,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<OeeAggregate> {
  const list = await periodRows(db, q, now);
  const a = aggregate(list);
  const policy = await loadPolicy(db);
  const { complete, operating_cost: _o, energy_kwh: _e, ...figures } = a;
  return {
    ...figures,
    machines: new Set(list.map((r) => r.machine_id)).size,
    buckets: list.length,
    complete_buckets: complete,
    methodology: {
      planned_time_basis: policy.planned_time_basis,
      utilization_basis: policy.utilization_basis,
      formulas: {
        availability: 'operating time / planned production time',
        performance: 'Σ(total count × ideal cycle time) / operating time',
        quality: 'good count / total count (first pass; rework is not good)',
        oee: 'availability × performance × quality',
        utilization: `operating time / ${policy.utilization_basis === 'calendar' ? 'calendar' : 'scheduled'} time`,
        scheduled_time:
          policy.planned_time_basis === 'schedule'
            ? 'operations of the published schedule on the machine or its workstations (calendar or status basis where no schedule covers the day)'
            : policy.planned_time_basis === 'calendar'
              ? 'shift windows of the plant performance calendar'
              : 'calendar time − not-scheduled statuses',
        planned_production_time:
          'scheduled time − planned stops, excluded maintenance and idle without demand',
        aggregation:
          'seconds, counts and ideal seconds are summed, ratios recomputed (percentages are never averaged)',
      },
      classification: await loadClassificationRows(db),
      policy_version: policy.version,
    },
  };
}

export async function oeeTrend(
  db: Queryable,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<OeeTrendPoint[]> {
  const list = await periodRows(db, { ...q, bucket: 'day' }, now);
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const to = q.to ?? localDay(now, tz);
  const from = q.from ?? addDays(to, -6);
  return buckets(from, to, q.group, tz).map((b) => {
    const inside = list.filter((r) => {
      const s = toDate(r.bucket_start).getTime();
      return s >= b.start && s < b.end;
    });
    const a = aggregate(inside);
    const { complete: _c, operating_cost: _o, energy_kwh: _e, completeness: _x, ...f } = a;
    return {
      ...f,
      period: b.label,
      buckets: inside.length,
    } as OeeTrendPoint;
  });
}

export async function oeeLossAnalysis(
  db: Queryable,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<OeeLossRow[]> {
  const list = await periodRows(db, { ...q, bucket: 'day' }, now);
  const sums = new Map<string, Decimal>();
  for (const r of list) {
    for (const l of r.losses) {
      const k = `${l.kind}|${l.category}`;
      sums.set(k, (sums.get(k) ?? ZERO).plus(l.seconds));
    }
  }
  const total = [...sums.values()].reduce((s, v) => s.plus(v), ZERO);
  return [...sums.entries()]
    .map(([k, v]) => {
      const [kind, category] = k.split('|') as [OeeLossRow['kind'], string];
      return {
        kind,
        category,
        seconds: v.toFixed(2),
        share_pct: total.gt(0) ? v.dividedBy(total).times(100).toDecimalPlaces(1).toFixed() : null,
      };
    })
    .sort((a, b) => D(b.seconds).comparedTo(a.seconds));
}

export async function reliabilityList(
  db: Queryable,
  q: z.output<typeof PerformanceQuery>,
  now: Date,
): Promise<CpReliabilityRow[]> {
  return (await machinePerformanceList(db, q, now)).map((m) => {
    const rel = reliability(D(m.operating_s).times(1000).toNumber(), []);
    return {
      machine: m.machine,
      failures: m.failures,
      operating_hours: rel.operatingHours.toDecimalPlaces(2).toFixed(),
      repair_hours:
        m.mttr_hours !== null
          ? D(m.mttr_hours).times(m.failures).toDecimalPlaces(2).toFixed()
          : '0',
      mtbf_hours: m.mtbf_hours,
      mttr_hours: m.mttr_hours,
    };
  });
}

/** Day of a machine status change in its plant's time zone (used by consumers to queue machine-days). */
export async function machineDayOf(db: Queryable, machineId: string, at: Date): Promise<string> {
  const m = await one<{ site_id: string }>(
    db,
    sql`SELECT site_id FROM cost_performance.machine_ref WHERE id = ${machineId}`,
  );
  return localDay(at, m ? await siteZone(db, m.site_id) : 'UTC');
}

export type { PeriodRow };
