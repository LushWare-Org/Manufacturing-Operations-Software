/**
 * Read models (plan §4.5, §4.6, §5.3). Pure reads inside a plant-scoped transaction;
 * utilization is computed from intervals on demand, so corrections apply immediately.
 */
import { and, asc, count, desc, eq, gte, inArray, isNull, like, lt, lte, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import {
  DOWNTIME_STATUSES,
  STATUS_CLASS,
  STOP_STATUSES,
  type MachineAvailability,
  type MachineDashboard,
  type MachineDetail,
  type OperatingHours,
  type StatusBoardEntry,
  type SuitabilityQuery,
  type SuitabilityResult,
  type UtilizationGroupBy,
  type UtilizationReport,
  type UtilizationRow,
} from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import type { Machine } from '../domain/machine';
import {
  OEE_NOTE,
  UTILIZATION_DEFINITIONS,
  addComponents,
  emptyComponents,
  freeWindows,
  spanSeconds,
  summarize,
  utilizationRow,
  type Components,
} from '../domain/operations';
import { Sensor } from '../domain/sensors';
import {
  AssetLocationRepository,
  AvailabilityPeriodRepository,
  MachineRepository,
  MeterRepository,
  type MachineListOptions,
} from '../infrastructure/machine-repositories';
import {
  assetLocationTable,
  assignmentTable,
  capabilityDefinitionTable,
  capabilityLimitTable,
  capabilityTable,
  machineCategoryTable,
  machineEventTable,
  machineManufacturerTable,
  machineTable,
  sensorReadingHourlyTable,
  sensorReadingTable,
  sensorTable,
  stateIntervalTable,
  violationTable,
} from '../infrastructure/machine-tables';
import {
  productionLineTable,
  siteRefTable,
  workCenterTable,
  workstationTable,
} from '../infrastructure/tables';
import { reasonNames } from './machine-ops';
import {
  assignmentView,
  eventView,
  iso,
  machineView,
  meterView,
  periodView,
  type MachineNames,
} from './machine-views';

// -- names -----------------------------------------------------------------------------------------
export async function machineNames(db: Queryable, machines: Machine[]): Promise<MachineNames> {
  const ids = (f: (m: Machine) => string | null) => [
    ...new Set(machines.map(f).filter((x): x is string => !!x)),
  ];
  // One query at a time: a transaction client cannot run queries concurrently.
  const cats = await (ids((m) => m.categoryId).length
    ? db
        .select({
          id: machineCategoryTable.id,
          code: machineCategoryTable.code,
          name: machineCategoryTable.name,
        })
        .from(machineCategoryTable)
        .where(
          inArray(
            machineCategoryTable.id,
            ids((m) => m.categoryId),
          ),
        )
    : []);
  const mans = await (ids((m) => m.manufacturerId).length
    ? db
        .select({ id: machineManufacturerTable.id, name: machineManufacturerTable.name })
        .from(machineManufacturerTable)
        .where(
          inArray(
            machineManufacturerTable.id,
            ids((m) => m.manufacturerId),
          ),
        )
    : []);
  const locs = await (ids((m) => m.locationId).length
    ? db
        .select({
          id: assetLocationTable.id,
          code: assetLocationTable.code,
          name: assetLocationTable.name,
        })
        .from(assetLocationTable)
        .where(
          inArray(
            assetLocationTable.id,
            ids((m) => m.locationId),
          ),
        )
    : []);
  return {
    categories: new Map(cats.map((c) => [c.id, c])),
    manufacturers: new Map(mans.map((c) => [c.id, c])),
    locations: new Map(locs.map((c) => [c.id, c])),
  };
}

export async function listMachineViews(db: Queryable, machines: Machine[]) {
  const names = await machineNames(db, machines);
  return machines.map((m) => machineView(m, names));
}

// -- detail ----------------------------------------------------------------------------------------
export async function machineDetail(
  db: Queryable,
  id: string,
  now: Date,
): Promise<{ machine: Machine; view: MachineDetail }> {
  const machine = await new MachineRepository(db).get(id);
  const names = await machineNames(db, [machine]);
  const path = machine.locationId
    ? await new AssetLocationRepository(db).path(machine.locationId)
    : [];
  const assignments = await db
    .select({ a: assignmentTable, code: workstationTable.code, name: workstationTable.name })
    .from(assignmentTable)
    .leftJoin(workstationTable, eq(workstationTable.id, assignmentTable.workstationId))
    .where(and(eq(assignmentTable.machineId, id), isNull(assignmentTable.effectiveTo)));
  const [sensors] = await db
    .select({ n: count() })
    .from(sensorTable)
    .where(and(eq(sensorTable.machineId, id), sql`${sensorTable.status} <> 'retired'`));
  const meters = await new MeterRepository(db).forMachine(id);
  const [violations] = await db
    .select({ n: count() })
    .from(violationTable)
    .where(and(eq(violationTable.machineId, id), isNull(violationTable.endedAt)));
  void now;
  return {
    machine,
    view: {
      ...machineView(machine, names),
      location_path: path,
      assignments: assignments.map((r) =>
        assignmentView(r.a, { workstation_code: r.code, workstation_name: r.name }),
      ),
      sensor_count: Number(sensors?.n ?? 0),
      meter_count: meters.length,
      open_violations: Number(violations?.n ?? 0),
    },
  };
}

// -- intervals -------------------------------------------------------------------------------------
export async function intervalsInWindow(db: Queryable, machineIds: string[], from: Date, to: Date) {
  if (machineIds.length === 0) return [];
  return db
    .select()
    .from(stateIntervalTable)
    .where(
      and(
        inArray(stateIntervalTable.machineId, machineIds),
        lt(stateIntervalTable.startedAt, to),
        sql`(${stateIntervalTable.endedAt} IS NULL OR ${stateIntervalTable.endedAt} > ${from.toISOString()})`,
      ),
    )
    .orderBy(asc(stateIntervalTable.startedAt));
}

// -- status board ----------------------------------------------------------------------------------
export async function statusBoard(
  db: Queryable,
  options: Omit<MachineListOptions, 'limit'>,
  now: Date,
): Promise<StatusBoardEntry[]> {
  const machines = await new MachineRepository(db).list({ ...options, limit: 2000 });
  if (machines.length === 0) return [];
  const ids = machines.map((m) => m.id);
  const names = await machineNames(db, machines);
  const reasons = await reasonNames(
    db,
    machines.map((m) => m.statusReasonCodeId),
  );
  const sensors = await db
    .select()
    .from(sensorTable)
    .where(and(inArray(sensorTable.machineId, ids), eq(sensorTable.status, 'active')));
  const stale = new Map<string, number>();
  for (const s of sensors.map((r) => Sensor.rehydrate(r))) {
    if (s.isStale(now)) stale.set(s.machineId!, (stale.get(s.machineId!) ?? 0) + 1);
  }
  const periods = await new AvailabilityPeriodRepository(db).inWindow(
    ids,
    now,
    new Date(now.getTime() + 1),
    true,
  );
  const blocked = new Set(periods.filter((p) => p.isExclusive).map((p) => p.machineId));
  return machines.map((m) => ({
    machine_id: m.id,
    site_id: m.siteId,
    machine_code: m.machineCode,
    name: m.name,
    category_name: names.categories?.get(m.categoryId)?.name ?? null,
    location_name: m.locationId ? (names.locations?.get(m.locationId)?.name ?? null) : null,
    lifecycle_status: m.lifecycleStatus,
    operational_status: m.operationalStatus,
    status_class: STATUS_CLASS[m.operationalStatus],
    status_since: iso(m.statusSince),
    status_source: m.statusSource,
    status_reason: m.statusReason,
    reason_name: m.statusReasonCodeId ? (reasons.get(m.statusReasonCodeId)?.name ?? null) : null,
    status_mode: m.statusMode,
    stale_sensors: stale.get(m.id) ?? 0,
    unavailable_now:
      m.lifecycleStatus !== 'active' ||
      STOP_STATUSES.includes(m.operationalStatus) ||
      blocked.has(m.id),
  }));
}

// -- utilization -----------------------------------------------------------------------------------
async function groupLabels(
  db: Queryable,
  groupBy: UtilizationGroupBy,
  keys: string[],
): Promise<Map<string, string>> {
  const ids = keys.filter((k) => k !== 'none');
  if (ids.length === 0) return new Map();
  const table = {
    line: productionLineTable,
    work_center: workCenterTable,
    plant: siteRefTable,
    category: machineCategoryTable,
  }[groupBy as 'line'];
  if (!table) return new Map();
  const rows = await db
    .select({ id: table.id, code: table.code, name: (table as typeof productionLineTable).name })
    .from(table)
    .where(inArray(table.id, ids));
  return new Map(rows.map((r) => [r.id, `${r.code} — ${r.name}`]));
}

export async function utilizationReport(
  db: Queryable,
  machines: Machine[],
  window: { from: Date; to: Date },
  groupBy: UtilizationGroupBy,
  thresholds: { low: number; high: number },
  now: Date,
): Promise<UtilizationReport> {
  const intervals = await intervalsInWindow(
    db,
    machines.map((m) => m.id),
    window.from,
    window.to,
  );
  const byMachine = new Map<string, typeof intervals>();
  for (const i of intervals) byMachine.set(i.machineId, [...(byMachine.get(i.machineId) ?? []), i]);
  const keyOf = (m: Machine) =>
    ({
      machine: m.id,
      line: m.productionLineId,
      work_center: m.workCenterId,
      plant: m.siteId,
      category: m.categoryId,
    })[groupBy] ?? 'none';
  const groups = new Map<string, Components>();
  let total = emptyComponents();
  for (const m of machines) {
    const c = summarize(byMachine.get(m.id) ?? [], window, m.createdAt, now);
    const key = keyOf(m);
    groups.set(key, addComponents(groups.get(key) ?? emptyComponents(), c));
    total = addComponents(total, c);
  }
  const labels =
    groupBy === 'machine'
      ? new Map(machines.map((m) => [m.id, `${m.machineCode} — ${m.name}`]))
      : await groupLabels(db, groupBy, [...groups.keys()]);
  const rows: UtilizationRow[] = [...groups.entries()]
    .map(([key, c]) =>
      utilizationRow(key, labels.get(key) ?? (key === 'none' ? 'Unassigned' : key), c, thresholds),
    )
    .sort((a, b) => a.label.localeCompare(b.label));
  return {
    from: iso(window.from),
    to: iso(window.to),
    group_by: groupBy,
    rows,
    total: utilizationRow('total', 'Total', total, thresholds),
    definitions: UTILIZATION_DEFINITIONS,
    oee: null,
    oee_note: OEE_NOTE,
  };
}

// -- availability ----------------------------------------------------------------------------------
export async function availability(
  db: Queryable,
  machines: Machine[],
  window: { from: Date; to: Date },
  now: Date,
): Promise<MachineAvailability[]> {
  const periods = await new AvailabilityPeriodRepository(db).inWindow(
    machines.map((m) => m.id),
    window.from,
    window.to,
  );
  return machines.map((m) => {
    const mine = periods.filter((p) => p.machineId === m.id);
    const active = mine.filter((p) => p.isExclusive);
    const lifecycleOk = m.lifecycleStatus === 'active';
    const free = lifecycleOk
      ? freeWindows(
          { start: window.from, end: window.to },
          active.map((p) => ({ start: p.startAt, end: p.endAt })),
        )
      : [];
    const coveringNow = active.find((p) => p.startAt <= now && p.endAt > now);
    const down = STOP_STATUSES.includes(m.operationalStatus);
    const reason = !lifecycleOk
      ? `Lifecycle: ${m.lifecycleStatus.replaceAll('_', ' ')}`
      : coveringNow
        ? `${coveringNow.availabilityType.replaceAll('_', ' ')}${coveringNow.reason ? ` — ${coveringNow.reason}` : ''}`
        : down
          ? `Status: ${m.operationalStatus.replaceAll('_', ' ')}`
          : null;
    return {
      machine_id: m.id,
      machine_code: m.machineCode,
      name: m.name,
      site_id: m.siteId,
      lifecycle_status: m.lifecycleStatus,
      operational_status: m.operationalStatus,
      available_now: reason === null,
      unavailable_reason: reason,
      periods: mine.map((p) =>
        periodView(
          p,
          p.status === 'active' &&
            p.availabilityType === 'reserved' &&
            p.startAt <= now &&
            p.endAt > now &&
            down,
        ),
      ),
      free_windows: free.map((w) => ({ start_at: iso(w.start), end_at: iso(w.end) })),
      available_seconds: spanSeconds(free),
    };
  });
}

// -- operating hours -------------------------------------------------------------------------------
export async function operatingHours(
  db: Queryable,
  machine: Machine,
  window: { from: Date; to: Date },
  now: Date,
): Promise<OperatingHours> {
  const meters = await new MeterRepository(db).forMachine(machine.id);
  const intervals = await intervalsInWindow(db, [machine.id], window.from, window.to);
  const c = summarize(intervals, window, machine.createdAt, now);
  const [lifetime] = await db
    .select({
      s: sql<string>`coalesce(sum(extract(epoch from (coalesce(${stateIntervalTable.endedAt}, ${now.toISOString()}::timestamptz) - ${stateIntervalTable.startedAt}))), 0)`,
    })
    .from(stateIntervalTable)
    .where(
      and(eq(stateIntervalTable.machineId, machine.id), eq(stateIntervalTable.status, 'running')),
    );
  const starts = intervals.filter(
    (i) => i.status === 'running' && i.startedAt >= window.from,
  ).length;
  // Running hours per calendar day (UTC).
  const daily = new Map<string, number>();
  const end = Math.min(window.to.getTime(), now.getTime());
  for (const i of intervals.filter((x) => x.status === 'running')) {
    let s = Math.max(i.startedAt.getTime(), window.from.getTime());
    const e = Math.min(i.endedAt?.getTime() ?? now.getTime(), end);
    while (s < e) {
      const dayEnd =
        new Date(new Date(s).toISOString().slice(0, 10) + 'T00:00:00Z').getTime() + 86_400_000;
      const chunk = Math.min(e, dayEnd) - s;
      const day = new Date(s).toISOString().slice(0, 10);
      daily.set(day, (daily.get(day) ?? 0) + chunk / 3_600_000);
      s += chunk;
    }
  }
  const h = (sec: number) => Math.round((sec / 3600) * 100) / 100;
  return {
    machine_id: machine.id,
    from: iso(window.from),
    to: iso(window.to),
    meters: meters.map(meterView),
    computed: {
      running_hours: h(c.seconds.running),
      setup_hours: h(c.seconds.setup),
      idle_hours: h(c.seconds.idle),
      lifetime_running_hours: h(Number(lifetime?.s ?? 0)),
      start_count: starts,
    },
    daily: [...daily.entries()]
      .sort()
      .map(([day, hours]) => ({ day, running_hours: Math.round(hours * 100) / 100 })),
  };
}

// -- dashboard -------------------------------------------------------------------------------------
export async function dashboard(
  db: Queryable,
  options: Omit<MachineListOptions, 'limit'>,
  now: Date,
): Promise<MachineDashboard> {
  const machines = await new MachineRepository(db).list({ ...options, limit: 5000 });
  const board = await statusBoard(db, options, now);
  const tally = (f: (m: Machine) => boolean) => machines.filter(f).length;
  const byLifecycle: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const m of machines) {
    byLifecycle[m.lifecycleStatus] = (byLifecycle[m.lifecycleStatus] ?? 0) + 1;
    if (m.lifecycleStatus === 'active' || m.lifecycleStatus === 'commissioning') {
      byStatus[m.operationalStatus] = (byStatus[m.operationalStatus] ?? 0) + 1;
    }
  }
  const window = { from: new Date(now.getTime() - 86_400_000), to: now };
  const util = await utilizationReport(
    db,
    machines.filter((m) => m.lifecycleStatus === 'active'),
    window,
    'plant',
    { low: 30, high: 85 },
    now,
  );
  const ids = machines.map((m) => m.id);
  const [violations] = ids.length
    ? await db
        .select({ n: count() })
        .from(violationTable)
        .where(and(inArray(violationTable.machineId, ids), isNull(violationTable.endedAt)))
    : [{ n: 0 }];
  const events = ids.length
    ? await db
        .select({ e: machineEventTable, code: machineTable.machineCode })
        .from(machineEventTable)
        .innerJoin(machineTable, eq(machineTable.id, machineEventTable.machineId))
        .where(inArray(machineEventTable.machineId, ids))
        .orderBy(desc(machineEventTable.occurredAt))
        .limit(15)
    : [];
  return {
    total: machines.length,
    by_lifecycle: byLifecycle,
    by_status: byStatus,
    running: tally((m) => m.lifecycleStatus === 'active' && m.operationalStatus === 'running'),
    idle: tally(
      (m) => m.lifecycleStatus === 'active' && STATUS_CLASS[m.operationalStatus] === 'idle',
    ),
    under_maintenance: tally((m) => m.operationalStatus === 'under_maintenance'),
    unplanned_downtime: tally((m) => DOWNTIME_STATUSES.includes(m.operationalStatus)),
    unavailable_now: board.filter((b) => b.unavailable_now && b.lifecycle_status === 'active')
      .length,
    stale_sensor_machines: board.filter((b) => b.stale_sensors > 0).length,
    open_violations: Number(violations?.n ?? 0),
    utilization: util.total,
    recent_events: events.map((r) => ({ ...eventView(r.e), machine_code: r.code })),
  };
}

// -- suitability -----------------------------------------------------------------------------------
export async function suitability(
  db: Queryable,
  q: SuitabilityQuery,
  now: Date,
): Promise<SuitabilityResult[]> {
  const machines = await new MachineRepository(db).list({
    limit: 2000,
    siteId: q.site_id ?? undefined,
    workCenterId: q.work_center_id ?? undefined,
  });
  const candidates = machines.filter((m) =>
    ['active', 'commissioning'].includes(m.lifecycleStatus),
  );
  if (candidates.length === 0) return [];
  const ids = candidates.map((m) => m.id);
  const caps = await db
    .select({ c: capabilityTable, code: capabilityDefinitionTable.code })
    .from(capabilityTable)
    .innerJoin(
      capabilityDefinitionTable,
      eq(capabilityDefinitionTable.id, capabilityTable.capabilityDefinitionId),
    )
    .where(and(inArray(capabilityTable.machineId, ids), isNull(capabilityTable.effectiveTo)));
  const limits = caps.length
    ? await db
        .select()
        .from(capabilityLimitTable)
        .where(
          inArray(
            capabilityLimitTable.capabilityId,
            caps.map((c) => c.c.id),
          ),
        )
    : [];
  const assignments = await db
    .select()
    .from(assignmentTable)
    .where(and(inArray(assignmentTable.machineId, ids), isNull(assignmentTable.effectiveTo)));
  let windowAvail: Map<string, boolean> | null = null;
  if (q.from && q.to) {
    const from = new Date(q.from);
    const to = new Date(q.to);
    const periods = await new AvailabilityPeriodRepository(db).inWindow(ids, from, to, true);
    windowAvail = new Map(
      candidates.map((m) => [
        m.id,
        m.lifecycleStatus === 'active' &&
          !periods.some((p) => p.machineId === m.id && p.isExclusive),
      ]),
    );
  }
  const results: SuitabilityResult[] = candidates.map((m) => {
    const unmet: string[] = [];
    for (const req of q.requirements) {
      const code = req.capability_code.trim().toUpperCase();
      const cap = caps.find((c) => c.c.machineId === m.id && c.code === code);
      if (!cap) {
        unmet.push(`${code}: capability missing`);
        continue;
      }
      for (const p of req.parameters ?? []) {
        const pc = p.code.trim().toUpperCase();
        const lim = limits.find((l) => l.capabilityId === cap.c.id && l.parameterCode === pc);
        if (!lim) {
          unmet.push(`${code}.${pc}: no limit declared`);
          continue;
        }
        if (p.unit && lim.unit && p.unit !== lim.unit) {
          unmet.push(`${code}.${pc}: unit ${p.unit} ≠ ${lim.unit}`);
          continue;
        }
        if (lim.limitKind === 'set') {
          const allowed = new Set(lim.allowedValues ?? []);
          const missing = (p.values ?? []).filter((v) => !allowed.has(v));
          if (missing.length) unmet.push(`${code}.${pc}: ${missing.join(', ')} not supported`);
          continue;
        }
        const inRange = (v: string) =>
          (lim.minimumValue == null || new Decimal(v).gte(lim.minimumValue)) &&
          (lim.maximumValue == null || new Decimal(v).lte(lim.maximumValue));
        for (const v of [p.value, p.min, p.max].filter((x): x is string => x != null)) {
          if (!inRange(v)) {
            unmet.push(
              `${code}.${pc}: ${v} outside ${lim.minimumValue ?? '−∞'}…${lim.maximumValue ?? '∞'}`,
            );
            break;
          }
        }
      }
    }
    const available = windowAvail ? (windowAvail.get(m.id) ?? false) : null;
    return {
      machine_id: m.id,
      machine_code: m.machineCode,
      machine_name: m.name,
      site_id: m.siteId,
      work_center_id: m.workCenterId,
      suitable: unmet.length === 0,
      unmet,
      lifecycle_status: m.lifecycleStatus,
      operational_status: m.operationalStatus,
      available_in_window: available,
      workstation_ids: assignments.filter((a) => a.machineId === m.id).map((a) => a.workstationId),
    };
  });
  void now;
  return (q.only_suitable ? results.filter((r) => r.suitable) : results).sort(
    (a, b) =>
      Number(b.suitable) - Number(a.suitable) ||
      Number(b.available_in_window) - Number(a.available_in_window) ||
      a.machine_code.localeCompare(b.machine_code),
  );
}

// -- sensor readings -------------------------------------------------------------------------------
export async function sensorReadings(
  db: Queryable,
  sensor: Sensor,
  window: { from: Date; to: Date },
  resolution: 'auto' | 'raw' | 'hour',
  limit: number,
) {
  const span = window.to.getTime() - window.from.getTime();
  const res: 'raw' | 'hour' =
    resolution === 'auto' ? (span > 2 * 86_400_000 ? 'hour' : 'raw') : resolution;
  if (res === 'raw') {
    const rows = await db
      .select()
      .from(sensorReadingTable)
      .where(
        and(
          eq(sensorReadingTable.sensorId, sensor.id),
          gte(sensorReadingTable.recordedAt, window.from),
          lt(sensorReadingTable.recordedAt, window.to),
        ),
      )
      .orderBy(desc(sensorReadingTable.recordedAt))
      .limit(limit);
    return {
      sensor_id: sensor.id,
      resolution: res,
      unit: sensor.unit,
      readings: rows.reverse().map((r) => ({
        sensor_id: r.sensorId,
        machine_id: r.machineId,
        recorded_at: iso(r.recordedAt),
        numeric_value: r.numericValue === null ? null : new Decimal(r.numericValue).toFixed(),
        text_value: r.textValue,
        unit: r.unit,
        quality: r.quality,
        received_at: iso(r.receivedAt),
      })),
      buckets: [],
    };
  }
  // Hourly: stored roll-ups, plus the not-yet-rolled-up hours computed from raw rows.
  const rolled = await db
    .select()
    .from(sensorReadingHourlyTable)
    .where(
      and(
        eq(sensorReadingHourlyTable.sensorId, sensor.id),
        gte(sensorReadingHourlyTable.bucketStart, window.from),
        lt(sensorReadingHourlyTable.bucketStart, window.to),
      ),
    )
    .orderBy(asc(sensorReadingHourlyTable.bucketStart))
    .limit(limit);
  const lastRolled = rolled.at(-1)?.bucketStart ?? window.from;
  const recent = await db.execute<{
    bucket_start: Date;
    reading_count: string;
    min_value: string | null;
    max_value: string | null;
    avg_value: string | null;
    last_value: string | null;
  }>(sql`
    SELECT date_trunc('hour', recorded_at) AS bucket_start, count(*) AS reading_count,
           min(numeric_value) AS min_value, max(numeric_value) AS max_value,
           round(avg(numeric_value), 6) AS avg_value,
           (array_agg(numeric_value ORDER BY recorded_at DESC))[1] AS last_value
      FROM resources.machine_sensor_reading
     WHERE sensor_id = ${sensor.id} AND recorded_at >= ${new Date(Math.max(lastRolled.getTime() + 3_600_000, window.from.getTime())).toISOString()}
       AND recorded_at < ${window.to.toISOString()}
     GROUP BY 1 ORDER BY 1`);
  const fmt = (v: string | null) => (v === null ? null : new Decimal(v).toFixed());
  const buckets = [
    ...rolled.map((r) => ({
      sensor_id: sensor.id,
      bucket_start: iso(r.bucketStart),
      reading_count: r.readingCount,
      min_value: fmt(r.minValue),
      max_value: fmt(r.maxValue),
      avg_value: fmt(r.avgValue),
      last_value: fmt(r.lastValue),
    })),
    ...recent.rows.map((r) => ({
      sensor_id: sensor.id,
      bucket_start: iso(new Date(r.bucket_start)),
      reading_count: Number(r.reading_count),
      min_value: fmt(r.min_value),
      max_value: fmt(r.max_value),
      avg_value: fmt(r.avg_value),
      last_value: fmt(r.last_value),
    })),
  ];
  return { sensor_id: sensor.id, resolution: res, unit: sensor.unit, readings: [], buckets };
}

// -- history ---------------------------------------------------------------------------------------
export async function machineHistory(
  db: Queryable,
  machineId: string,
  q: {
    from?: string;
    to?: string;
    event_type?: string;
    category?: string;
    cursor?: string | null;
    limit: number;
  },
) {
  const filters = [eq(machineEventTable.machineId, machineId)];
  if (q.from) filters.push(gte(machineEventTable.occurredAt, new Date(q.from)));
  if (q.to) filters.push(lte(machineEventTable.occurredAt, new Date(q.to)));
  if (q.event_type) filters.push(eq(machineEventTable.eventType, q.event_type));
  if (q.category)
    filters.push(like(machineEventTable.eventType, `${q.category.replace(/[%_\\]/g, '')}.%`));
  if (q.cursor) filters.push(lt(machineEventTable.id, q.cursor));
  const rows = await db
    .select()
    .from(machineEventTable)
    .where(and(...filters))
    .orderBy(desc(machineEventTable.id))
    .limit(q.limit + 1);
  return rows;
}
