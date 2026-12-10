/**
 * Downtime registry (plan §6.5, workflow D). One incident per machine and start (rule 15):
 * - resources status changes open / close incidents (authoritative machine time);
 * - maintenance downtime links to the overlapping incident, or creates its own when none overlaps;
 * - manual reports for machines / lines without status integration, refused on overlap.
 * Users classify, resolve, close and verify (verifier ≠ reporter). OEE time never comes from the
 * registry when the machine has status data, so availability losses are never counted twice.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ClassifyDowntimeBody,
  type CpDowntimeListQuery,
  RecordDowntimeBody,
  ResolveDowntimeBody,
  type CpDowntimeCategory,
  type CpDowntimeEvent,
  type CpDowntimeStatus,
  type DowntimeAnalysis,
  type StatusClassificationRow,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { classify, isDowntimeClass } from '../domain/classification';
import { amount, convert, D, type Decimal, ZERO } from '../domain/money';
import { CostRecord, DOWNTIME_FROM, downtimeActions, guard } from '../domain/rules';
import { iso, isoOrNull, one, rows, toDate, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  checkSod,
  checkVersion,
  conflict,
  csv,
  cursorWhere,
  dayRange,
  enqueueMachineDays,
  invalid,
  localDay,
  loadPolicy,
  nextNumber,
  notFound,
  page,
  PERMISSIONS as P,
  refs,
  refuseAgent,
  requireSite,
  siteZone,
  textList,
  touch,
  withConflicts,
} from './common';
import { idealCandidates, loadClassification } from './config';
import { commandEnv, type Env } from './events';
import { loadFx, RateBook } from './rates';

// -- rows and views ------------------------------------------------------------------------------------
interface DowntimeRow {
  id: string;
  tenant_id: string;
  number: string;
  site_id: string;
  machine_id: string | null;
  production_line_id: string | null;
  started_at: unknown;
  ended_at: unknown;
  category: CpDowntimeCategory;
  reason_id: string | null;
  is_planned: boolean;
  status: CpDowntimeStatus;
  source: CpDowntimeEvent['source'];
  source_refs: CpDowntimeEvent['source_refs'];
  operational_status: string | null;
  maintenance_work_order_id: string | null;
  production_order_ids: string[];
  evidence_document_ids: string[];
  reported_by: string | null;
  verified_by: string | null;
  verified_at: unknown;
  resolution: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
}

const COLUMNS = sql`id, tenant_id, number, site_id, machine_id, production_line_id, started_at, ended_at, category,
  reason_id, is_planned, status, source, source_refs, operational_status, maintenance_work_order_id,
  production_order_ids, evidence_document_ids, reported_by, verified_by, verified_at, resolution, notes, version,
  created_at`;

async function load(db: Queryable, id: string): Promise<DowntimeRow> {
  const r = await one<DowntimeRow>(
    db,
    sql`SELECT ${COLUMNS} FROM cost_performance.downtime_event WHERE id = ${id}`,
  );
  if (!r) throw notFound('DOWNTIME_NOT_FOUND', 'Downtime incident not found');
  return r;
}

const durationMs = (r: DowntimeRow, now: number) =>
  (r.ended_at ? toDate(r.ended_at).getTime() : now) - toDate(r.started_at).getTime();

/** Views with the direct cost and lost-output estimate (plan §4.4). */
async function views(
  db: Queryable,
  list: DowntimeRow[],
  now: Date,
  detail: boolean,
): Promise<CpDowntimeEvent[]> {
  const machine = await refs(
    db,
    'machine_ref',
    list.map((r) => r.machine_id),
  );
  const reason = await refs(
    db,
    'downtime_reason',
    list.map((r) => r.reason_id),
  );
  const policy = detail ? await loadPolicy(db) : null;
  const fx = detail ? await loadFx(db) : [];
  const out: CpDowntimeEvent[] = [];
  for (const r of list) {
    const ms = durationMs(r, now.getTime());
    let directCost: Decimal | null = null;
    let lostUnits: Decimal | null = null;
    let lostValue: Decimal | null = null;
    if (detail && policy && r.machine_id) {
      const onDay = localDay(toDate(r.started_at), await siteZone(db, r.site_id));
      const m = await one<{ id: string; work_center_id: string | null }>(
        db,
        sql`SELECT id, work_center_id FROM cost_performance.machine_ref WHERE id = ${r.machine_id}`,
      );
      const book = await RateBook.load(db, r.site_id);
      const rate = m ? book.machineFor(m, onDay) : null;
      const maint = r.maintenance_work_order_id
        ? await rows<{ currency: string; amount: string }>(
            db,
            sql`SELECT currency, sum(amount)::text AS amount FROM cost_performance.maintenance_cost_fact
                 WHERE work_order_id = ${r.maintenance_work_order_id} GROUP BY currency`,
          )
        : [];
      let sum: Decimal | null = ZERO;
      for (const x of maint) {
        const v = convert(D(x.amount), x.currency, policy.base_currency, onDay, fx);
        sum = sum === null || v === null ? null : sum.plus(v);
      }
      if (rate && sum !== null) {
        const idle = convert(
          D(ms).dividedBy(3_600_000).times(rate.downtime_hourly),
          rate.currency,
          policy.base_currency,
          onDay,
          fx,
        );
        directCost = idle === null ? null : sum.plus(idle);
      } else if (!rate && maint.length && sum !== null) {
        directCost = sum;
      }
      const candidates = await idealCandidates(db, r.site_id, onDay);
      const ideal =
        candidates.find((c) => c.machine_id === r.machine_id && !c.item_id) ??
        candidates.find(
          (c) => m?.work_center_id && c.work_center_id === m.work_center_id && !c.item_id,
        );
      if (ideal && !r.is_planned) {
        lostUnits = D(ms).dividedBy(1000).dividedBy(ideal.seconds_per_unit).toDecimalPlaces(2);
        const orderId = r.production_order_ids[0];
        const item = orderId
          ? await one<{ item_id: string }>(
              db,
              sql`SELECT item_id FROM cost_performance.production_order_ref WHERE id = ${orderId}`,
            )
          : null;
        const std = item ? book.standardFor(item.item_id, onDay) : null;
        if (std) {
          const unit = D(std.material_per_unit)
            .plus(std.labor_per_unit)
            .plus(std.machine_per_unit)
            .plus(std.overhead_per_unit);
          lostValue = convert(lostUnits.times(unit), std.currency, policy.base_currency, onDay, fx);
        }
      }
    }
    out.push({
      id: r.id,
      number: r.number,
      site_id: r.site_id,
      machine: machine(r.machine_id),
      production_line_id: r.production_line_id,
      started_at: iso(r.started_at),
      ended_at: isoOrNull(r.ended_at),
      duration_s: r.ended_at ? (ms / 1000).toFixed(0) : null,
      category: r.category,
      reason: reason(r.reason_id),
      is_planned: r.is_planned,
      status: r.status,
      source: r.source,
      source_refs: r.source_refs,
      operational_status: r.operational_status,
      maintenance_work_order_id: r.maintenance_work_order_id,
      production_order_ids: r.production_order_ids,
      evidence_document_ids: r.evidence_document_ids,
      reported_by: r.reported_by,
      verified_by: r.verified_by,
      verified_at: isoOrNull(r.verified_at),
      resolution: r.resolution,
      notes: r.notes,
      direct_cost: directCost === null ? null : amount(directCost).toFixed(),
      estimated_lost_units: lostUnits === null ? null : lostUnits.toFixed(),
      estimated_lost_value: lostValue === null ? null : amount(lostValue).toFixed(),
      allowed_actions: downtimeActions(r.status),
      version: r.version,
    });
  }
  return out;
}

export async function getDowntime(db: Queryable, id: string, now: Date) {
  return (await views(db, [await load(db, id)], now, true))[0]!;
}

function filters(q: z.output<typeof CpDowntimeListQuery>, tz: string) {
  const statuses = csv(q.status);
  const categories = csv(q.category);
  const [a, b] =
    q.from || q.to ? dayRange(q.from ?? '2000-01-01', q.to ?? '2999-12-31', tz) : [null, null];
  return where([
    q.site_id ? sql`site_id = ${q.site_id}` : null,
    q.machine_id ? sql`machine_id = ${q.machine_id}` : null,
    statuses.length ? sql`status = ANY(${textList(statuses)})` : null,
    categories.length ? sql`category = ANY(${textList(categories)})` : null,
    q.planned !== undefined ? sql`is_planned = ${q.planned}` : null,
    q.source ? sql`source = ${q.source}` : null,
    a !== null ? sql`(ended_at IS NULL OR ended_at > ${new Date(a)})` : null,
    b !== null ? sql`started_at < ${new Date(b)}` : null,
  ]);
}

export async function listDowntime(
  db: Queryable,
  q: z.output<typeof CpDowntimeListQuery>,
  now: Date,
) {
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const list = await rows<DowntimeRow>(
    db,
    sql`SELECT ${COLUMNS} FROM cost_performance.downtime_event
        WHERE ${filters(q, tz)} AND ${where([cursorWhere(q.cursor, 'started_at')])}
        ORDER BY started_at DESC, id DESC LIMIT ${q.limit + 1}`,
  );
  return page(await views(db, list, now, false), q.limit, (v) => v.started_at);
}

export async function downtimeAnalysis(
  db: Queryable,
  q: z.output<typeof CpDowntimeListQuery>,
  now: Date,
): Promise<DowntimeAnalysis> {
  const tz = q.site_id ? await siteZone(db, q.site_id) : 'UTC';
  const list = await rows<DowntimeRow>(
    db,
    sql`SELECT ${COLUMNS} FROM cost_performance.downtime_event WHERE ${filters(q, tz)}
        ORDER BY started_at LIMIT 20000`,
  );
  const machine = await refs(
    db,
    'machine_ref',
    list.map((r) => r.machine_id),
  );
  const reason = await refs(
    db,
    'downtime_reason',
    list.map((r) => r.reason_id),
  );
  const n = now.getTime();
  const group = (key: (r: DowntimeRow) => string, label: (k: string) => string) => {
    const m = new Map<string, { events: number; ms: number }>();
    for (const r of list) {
      const k = key(r);
      const g = m.get(k) ?? { events: 0, ms: 0 };
      g.events += 1;
      g.ms += durationMs(r, n);
      m.set(k, g);
    }
    return [...m.entries()]
      .map(([k, g]) => ({
        key: k,
        label: label(k),
        events: g.events,
        seconds: (g.ms / 1000).toFixed(0),
      }))
      .sort((a, b) => Number(b.seconds) - Number(a.seconds));
  };
  const total = list.reduce((s, r) => s + durationMs(r, n), 0);
  const planned = list.filter((r) => r.is_planned).reduce((s, r) => s + durationMs(r, n), 0);
  const machineLabel = (id: string) => {
    const m = id ? machine(id) : null;
    return m ? `${m.code} ${m.name}` : 'Production line';
  };
  const recurring = group(
    (r) => `${r.machine_id ?? ''}|${r.reason_id ?? r.category}`,
    (k) => {
      const [m, x] = k.split('|') as [string, string];
      const reasonRef = /^[0-9a-f-]{36}$/.test(x) ? reason(x) : null;
      return `${machineLabel(m)} · ${reasonRef ? reasonRef.name : x.replace(/_/g, ' ')}`;
    },
  ).filter((g) => g.events >= 3);
  return {
    total_s: (total / 1000).toFixed(0),
    planned_s: (planned / 1000).toFixed(0),
    unplanned_s: ((total - planned) / 1000).toFixed(0),
    events: list.length,
    average_s: list.length ? (total / list.length / 1000).toFixed(0) : null,
    direct_cost: null,
    by_category: group(
      (r) => r.category,
      (k) => k.replace(/_/g, ' '),
    ),
    by_reason: group(
      (r) => r.reason_id ?? '',
      (k) => (k ? (reason(k)?.name ?? k) : 'Not classified'),
    ),
    by_machine: group((r) => r.machine_id ?? '', machineLabel),
    by_day: group(
      (r) => localDay(toDate(r.started_at), tz),
      (k) => k,
    ).sort((a, b) => a.key.localeCompare(b.key)),
    recurring,
  };
}

// -- writers shared by consumers and commands ----------------------------------------------------------
function recordEvent(
  env: Env,
  r: { id: string; site_id: string; version?: number },
  name: string,
  data: Record<string, unknown>,
) {
  env.sink(
    CostRecord.of('DowntimeEvent', 'downtime_event', {
      id: r.id,
      tenant_id: env.tenantId,
      version: r.version,
    }).event(name, env.now, { downtime_id: r.id, ...data }, r.site_id),
  );
}

interface NewIncident {
  siteId: string;
  machineId: string | null;
  productionLineId?: string | null;
  startedAt: Date;
  endedAt: Date | null;
  category: CpDowntimeCategory;
  reasonId?: string | null;
  planned: boolean;
  source: CpDowntimeEvent['source'];
  sourceRefs: CpDowntimeEvent['source_refs'];
  operationalStatus?: string | null;
  resourcesReasonCodeId?: string | null;
  maintenanceWorkOrderId?: string | null;
  productionOrderIds?: string[];
  evidenceDocumentIds?: string[];
  reportedBy?: string | null;
  notes?: string | null;
}

/** Inserts an incident; returns null when the machine already has one starting at that instant. */
async function insertIncident(env: Env, i: NewIncident): Promise<string | null> {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'downtime', 'DT-');
  const r = await one<{ id: string }>(
    env.tx,
    sql`INSERT INTO cost_performance.downtime_event (id, tenant_id, site_id, number, machine_id, production_line_id,
          started_at, ended_at, category, reason_id, is_planned, status, source, source_refs, operational_status,
          resources_reason_code_id, maintenance_work_order_id, production_order_ids, evidence_document_ids,
          reported_by, notes, version, created_at, updated_at, created_by, updated_by)
        VALUES (${id}, ${env.tenantId}, ${i.siteId}, ${number}, ${i.machineId}, ${i.productionLineId ?? null},
          ${i.startedAt}, ${i.endedAt}, ${i.category}, ${i.reasonId ?? null}, ${i.planned},
          ${i.endedAt ? 'closed' : 'open'}, ${i.source}, ${JSON.stringify(i.sourceRefs)}::jsonb,
          ${i.operationalStatus ?? null}, ${i.resourcesReasonCodeId ?? null}, ${i.maintenanceWorkOrderId ?? null},
          ${uuidArray(i.productionOrderIds ?? [])}, ${uuidArray(i.evidenceDocumentIds ?? [])}, ${i.reportedBy ?? null},
          ${i.notes ?? null}, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
        ON CONFLICT (tenant_id, machine_id, started_at) WHERE machine_id IS NOT NULL DO NOTHING
        RETURNING id`,
  );
  if (!r) return null;
  recordEvent(env, { id, site_id: i.siteId }, 'recorded', {
    number,
    machine_id: i.machineId,
    started_at: i.startedAt.toISOString(),
    ended_at: i.endedAt?.toISOString() ?? null,
    category: i.category,
    is_planned: i.planned,
    source: i.source,
  });
  if (i.endedAt) {
    recordEvent(env, { id, site_id: i.siteId }, 'closed', { ended_at: i.endedAt.toISOString() });
  }
  return id;
}

/** Resources status change → open / close incidents of the machine (idempotent on machine + start). */
export async function onStatusChange(
  env: Env,
  e: {
    machineId: string;
    siteId: string;
    to: string;
    at: Date;
    reasonCodeId: string | null;
    reason: string | null;
    eventId: string;
  },
  classification?:
    Map<string, StatusClassificationRow> | ReadonlyMap<string, StatusClassificationRow>,
): Promise<void> {
  const c = classification ?? (await loadClassification(env.tx));
  const row = classify(c, e.to);
  // close the open status-driven incident (a later status ends it)
  const open = await one<{
    id: string;
    site_id: string;
    started_at: unknown;
    operational_status: string | null;
  }>(
    env.tx,
    sql`SELECT id, site_id, started_at, operational_status FROM cost_performance.downtime_event
         WHERE machine_id = ${e.machineId} AND source = 'resources' AND ended_at IS NULL AND started_at < ${e.at}
         ORDER BY started_at DESC LIMIT 1`,
  );
  if (open && open.operational_status !== e.to) {
    await env.tx.execute(sql`
      UPDATE cost_performance.downtime_event SET ended_at = ${e.at},
        status = CASE WHEN status = 'open' THEN 'closed' ELSE status END,
        version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
      WHERE id = ${open.id}`);
    recordEvent(env, open, 'closed', { ended_at: e.at.toISOString(), source: 'resources' });
  }
  if (!isDowntimeClass(row) || (open && open.operational_status === e.to)) return;
  await insertIncident(env, {
    siteId: e.siteId,
    machineId: e.machineId,
    startedAt: e.at,
    endedAt: null,
    category: row.downtime_category ?? 'other',
    planned: row.is_planned,
    source: 'resources',
    sourceRefs: [{ type: 'machine_status_event', id: e.eventId }],
    operationalStatus: e.to,
    resourcesReasonCodeId: e.reasonCodeId,
    notes: e.reason,
  });
  // a maintenance downtime already recorded on its own for this time is now covered by this incident
  await linkMaintenanceRefs(env, e.machineId);
}

/** A corrected status interval (resources) updates the incident starting at the interval start. */
export async function onIntervalCorrected(
  env: Env,
  e: {
    machineId: string;
    siteId: string;
    startedAt: Date;
    endedAt: Date | null;
    status: string;
    reason: string | null;
  },
): Promise<void> {
  const c = await loadClassification(env.tx);
  const row = classify(c, e.status);
  const existing = await one<{
    id: string;
    site_id: string;
    status: CpDowntimeStatus;
    version: number;
  }>(
    env.tx,
    sql`SELECT id, site_id, status, version FROM cost_performance.downtime_event
         WHERE machine_id = ${e.machineId} AND started_at = ${e.startedAt}`,
  );
  if (existing) {
    if (existing.status === 'verified') return; // verified incidents keep their verified facts
    await env.tx.execute(sql`
      UPDATE cost_performance.downtime_event SET operational_status = ${e.status},
        category = ${isDowntimeClass(row) ? (row.downtime_category ?? 'other') : sql`category`},
        is_planned = ${isDowntimeClass(row) ? row.is_planned : sql`is_planned`},
        ended_at = COALESCE(${e.endedAt}, ended_at),
        status = CASE WHEN ${e.endedAt}::timestamptz IS NOT NULL AND status = 'open' THEN 'closed' ELSE status END,
        notes = concat_ws(E'\n', notes, ${`Status corrected in resources to ${e.status}${e.reason ? `: ${e.reason}` : ''}`}::text),
        version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
      WHERE id = ${existing.id}`);
    recordEvent(env, existing, 'classified', { operational_status: e.status, corrected: true });
    return;
  }
  if (!isDowntimeClass(row)) return;
  await insertIncident(env, {
    siteId: e.siteId,
    machineId: e.machineId,
    startedAt: e.startedAt,
    endedAt: e.endedAt,
    category: row.downtime_category ?? 'other',
    planned: row.is_planned,
    source: 'resources',
    sourceRefs: [{ type: 'status_interval_correction', id: e.machineId }],
    operationalStatus: e.status,
    notes: e.reason,
  });
}

const MAINTENANCE_CATEGORY: Record<string, CpDowntimeCategory> = {
  breakdown: 'equipment_breakdown',
  preventive: 'preventive_maintenance',
  corrective: 'corrective_maintenance',
  inspection: 'preventive_maintenance',
  other: 'other',
};

/** Links unlinked maintenance downtime of a machine to the overlapping incidents. */
async function linkMaintenanceRefs(env: Env, machineId: string) {
  const refsList = await rows<{
    id: string;
    downtime_number: string | null;
    work_order_id: string | null;
    started_at: unknown;
    ended_at: unknown;
  }>(
    env.tx,
    sql`SELECT id, downtime_number, work_order_id, started_at, ended_at FROM cost_performance.maintenance_downtime_ref
         WHERE machine_id = ${machineId} AND linked_downtime_id IS NULL`,
  );
  for (const m of refsList) {
    const start = toDate(m.started_at);
    const end = m.ended_at ? toDate(m.ended_at) : env.now;
    const target = await one<{ id: string; site_id: string }>(
      env.tx,
      sql`SELECT id, site_id FROM cost_performance.downtime_event
           WHERE machine_id = ${machineId} AND source <> 'maintenance' AND started_at < ${end}
             AND (ended_at IS NULL OR ended_at > ${start})
           ORDER BY started_at LIMIT 1`,
    );
    if (!target) continue;
    await attach(env, target.id, m);
  }
}

async function attach(
  env: Env,
  incidentId: string,
  m: { id: string; downtime_number: string | null; work_order_id: string | null },
) {
  await env.tx.execute(sql`
    UPDATE cost_performance.downtime_event SET
      source_refs = CASE WHEN source_refs @> ${JSON.stringify([{ id: m.id }])}::jsonb THEN source_refs
                         ELSE source_refs || ${JSON.stringify([{ type: 'maintenance_downtime', id: m.id, ref: m.downtime_number }])}::jsonb END,
      maintenance_work_order_id = COALESCE(maintenance_work_order_id, ${m.work_order_id}),
      version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${incidentId}`);
  await env.tx.execute(sql`
    UPDATE cost_performance.maintenance_downtime_ref SET linked_downtime_id = ${incidentId} WHERE id = ${m.id}`);
}

/** Maintenance downtime (started / phase changed / ended): link, or create a maintenance incident. */
export async function onMaintenanceDowntime(
  env: Env,
  d: {
    downtime_event_id: string;
    downtime_number: string;
    site_id: string;
    machine_id: string;
    is_planned: boolean;
    event_category: string;
    breakdown_id: string | null;
    work_order_id: string | null;
    started_at: string;
    ended_at: string | null;
    reason: string | null;
  },
  at: Date,
): Promise<void> {
  const start = new Date(d.started_at);
  const end = d.ended_at ? new Date(d.ended_at) : null;
  const ref = await one<{ linked_downtime_id: string | null; as_of: unknown }>(
    env.tx,
    sql`INSERT INTO cost_performance.maintenance_downtime_ref (id, tenant_id, site_id, machine_id, downtime_number,
          work_order_id, breakdown_id, is_planned, event_category, started_at, ended_at, reason, as_of, synced_at)
        VALUES (${d.downtime_event_id}, ${env.tenantId}, ${d.site_id}, ${d.machine_id}, ${d.downtime_number},
          ${d.work_order_id}, ${d.breakdown_id}, ${d.is_planned}, ${d.event_category}, ${start}, ${end}, ${d.reason},
          ${at}, ${env.now})
        ON CONFLICT (id) DO UPDATE SET
          work_order_id = CASE WHEN excluded.as_of >= cost_performance.maintenance_downtime_ref.as_of THEN excluded.work_order_id ELSE cost_performance.maintenance_downtime_ref.work_order_id END,
          ended_at = CASE WHEN excluded.as_of >= cost_performance.maintenance_downtime_ref.as_of THEN excluded.ended_at ELSE cost_performance.maintenance_downtime_ref.ended_at END,
          is_planned = excluded.is_planned, event_category = excluded.event_category, reason = excluded.reason,
          as_of = GREATEST(cost_performance.maintenance_downtime_ref.as_of, excluded.as_of), synced_at = excluded.synced_at
        RETURNING linked_downtime_id, as_of`,
  );
  const m = {
    id: d.downtime_event_id,
    downtime_number: d.downtime_number,
    work_order_id: d.work_order_id,
  };
  const linkEnd = end ?? env.now;
  if (ref?.linked_downtime_id) {
    const own = await one<{
      id: string;
      site_id: string;
      source: string;
      status: CpDowntimeStatus;
    }>(
      env.tx,
      sql`SELECT id, site_id, source, status FROM cost_performance.downtime_event WHERE id = ${ref.linked_downtime_id}`,
    );
    if (own?.source === 'maintenance' && end && own.status === 'open') {
      await env.tx.execute(sql`
        UPDATE cost_performance.downtime_event SET ended_at = ${end}, status = 'closed',
          maintenance_work_order_id = COALESCE(maintenance_work_order_id, ${d.work_order_id}),
          version = version + 1, updated_at = ${env.now}, updated_by = ${env.userId}
        WHERE id = ${own.id}`);
      recordEvent(env, own, 'closed', { ended_at: end.toISOString(), source: 'maintenance' });
    } else if (own) {
      await attach(env, own.id, m);
    }
    return;
  }
  const overlapping = await one<{ id: string }>(
    env.tx,
    sql`SELECT id FROM cost_performance.downtime_event
         WHERE machine_id = ${d.machine_id} AND started_at < ${linkEnd} AND (ended_at IS NULL OR ended_at > ${start})
         ORDER BY started_at LIMIT 1`,
  );
  if (overlapping) {
    await attach(env, overlapping.id, m);
    return;
  }
  const category =
    d.breakdown_id && !d.is_planned
      ? 'equipment_breakdown'
      : (MAINTENANCE_CATEGORY[d.event_category] ?? 'other');
  const id = await insertIncident(env, {
    siteId: d.site_id,
    machineId: d.machine_id,
    startedAt: start,
    endedAt: end,
    category,
    planned: d.is_planned,
    source: 'maintenance',
    sourceRefs: [{ type: 'maintenance_downtime', id: d.downtime_event_id, ref: d.downtime_number }],
    maintenanceWorkOrderId: d.work_order_id,
    notes: d.reason,
  });
  if (id) {
    await env.tx.execute(sql`
      UPDATE cost_performance.maintenance_downtime_ref SET linked_downtime_id = ${id} WHERE id = ${d.downtime_event_id}`);
  }
}

// -- commands ------------------------------------------------------------------------------------------
async function reasonDefaults(db: Queryable, reasonId: string | null | undefined) {
  if (!reasonId) return null;
  const r = await one<{ category: CpDowntimeCategory; is_planned: boolean; status: string }>(
    db,
    sql`SELECT category, is_planned, status FROM cost_performance.downtime_reason WHERE id = ${reasonId}`,
  );
  if (!r) throw invalid('REASON_NOT_FOUND', 'Downtime reason not found', 'reason_id');
  if (r.status !== 'active')
    throw invalid('REASON_INACTIVE', 'The downtime reason is inactive', 'reason_id');
  return r;
}

/** Machines without status data use the registry for OEE: their machine-days are recalculated. */
async function requeue(
  env: Env,
  r: { machine_id: string | null; started_at: unknown; ended_at: unknown },
) {
  if (!r.machine_id) return;
  await enqueueMachineDays(
    env,
    r.machine_id,
    toDate(r.started_at),
    r.ended_at ? toDate(r.ended_at) : env.now,
    'downtime registry changed',
  );
}

export const RecordDowntime = defineCommand({
  type: 'cost_performance.RecordDowntime.v1',
  permission: null,
  schema: RecordDowntimeBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.DOWNTIME_RECORD, b.site_id);
    await requireSite(ctx.tx, b.site_id);
    if (b.machine_id) {
      const m = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM cost_performance.machine_ref WHERE id = ${b.machine_id}`,
      );
      if (!m) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', 'machine_id');
      if (m.site_id !== b.site_id)
        throw invalid('SITE_MISMATCH', 'The machine belongs to another plant', 'machine_id');
    }
    const start = new Date(b.started_at);
    const end = b.ended_at ? new Date(b.ended_at) : null;
    if (start.getTime() > ctx.now.getTime() + 5 * 60_000) {
      throw invalid('START_IN_FUTURE', 'Downtime cannot start in the future', 'started_at');
    }
    if (b.machine_id) {
      const overlap = await one<{ id: string; number: string }>(
        ctx.tx,
        sql`SELECT id, number FROM cost_performance.downtime_event
             WHERE machine_id = ${b.machine_id} AND started_at < ${end ?? new Date(8.64e15)}
               AND (ended_at IS NULL OR ended_at > ${start})
             LIMIT 1`,
      );
      if (overlap) {
        throw conflict(
          'DOWNTIME_OVERLAP',
          `The machine already has incident ${overlap.number} in this time; classify or extend it instead`,
          { downtime_id: overlap.id },
        );
      }
    }
    const reason = await reasonDefaults(ctx.tx, b.reason_id);
    const env = commandEnv(ctx);
    const id = await withConflicts(() =>
      insertIncident(env, {
        siteId: b.site_id,
        machineId: b.machine_id ?? null,
        productionLineId: b.production_line_id ?? null,
        startedAt: start,
        endedAt: end,
        category: b.category ?? reason?.category ?? 'other',
        reasonId: b.reason_id ?? null,
        planned: b.is_planned ?? reason?.is_planned ?? false,
        source: 'manual',
        sourceRefs: [],
        maintenanceWorkOrderId: b.maintenance_work_order_id ?? null,
        productionOrderIds: b.production_order_ids,
        evidenceDocumentIds: b.evidence_document_ids,
        reportedBy: ctx.principal.id,
        notes: b.notes ?? null,
      }),
    );
    if (!id)
      throw conflict(
        'DOWNTIME_EXISTS',
        'The machine already has an incident starting at this time',
      );
    const row = await load(ctx.tx, id);
    await requeue(env, row);
    ctx.audit({
      resourceType: 'downtime_event',
      resourceId: id,
      changes: { status: { from: null, to: row.status } },
    });
    return getDowntime(ctx.tx, id, ctx.now);
  },
});

const ActionSchema = z.discriminatedUnion('action', [
  ClassifyDowntimeBody.extend({ id: z.string().uuid(), action: z.literal('classify') }),
  ResolveDowntimeBody.extend({ id: z.string().uuid(), action: z.literal('resolve') }),
  z.object({
    id: z.string().uuid(),
    action: z.literal('close'),
    ended_at: z.string().datetime({ offset: true }).nullish(),
  }),
  z.object({
    id: z.string().uuid(),
    action: z.literal('verify'),
    notes: z.string().max(4000).nullish(),
  }),
]);

async function act(ctx: CommandContext, b: z.output<typeof ActionSchema>) {
  const r = await load(ctx.tx, b.id);
  authorize(
    ctx.principal,
    b.action === 'verify' ? P.DOWNTIME_VERIFY : P.DOWNTIME_RECORD,
    r.site_id,
  );
  checkVersion(ctx, r.version, 'The downtime incident');
  guard(DOWNTIME_FROM, b.action, r.status, 'downtime incident');
  const env = commandEnv(ctx);
  let to: CpDowntimeStatus = r.status;
  const changes: Record<string, unknown> = {};
  if (b.action === 'classify') {
    const reason = await reasonDefaults(ctx.tx, b.reason_id);
    const set = {
      reason_id: b.reason_id === undefined ? r.reason_id : b.reason_id,
      category: b.category ?? reason?.category ?? r.category,
      is_planned: b.is_planned ?? reason?.is_planned ?? r.is_planned,
      production_order_ids: b.production_order_ids ?? r.production_order_ids,
      evidence_document_ids: b.evidence_document_ids ?? r.evidence_document_ids,
      notes: b.notes === undefined ? r.notes : b.notes,
    };
    Object.assign(changes, set);
    await ctx.tx.execute(sql`
      UPDATE cost_performance.downtime_event SET reason_id = ${set.reason_id}, category = ${set.category},
        is_planned = ${set.is_planned}, production_order_ids = ${uuidArray(set.production_order_ids)},
        evidence_document_ids = ${uuidArray(set.evidence_document_ids)}, notes = ${set.notes}, ${touch(env)}
      WHERE id = ${r.id}`);
    recordEvent(env, r, 'classified', {
      category: set.category,
      is_planned: set.is_planned,
      reason_id: set.reason_id,
    });
  } else if (b.action === 'resolve' || b.action === 'close') {
    const endText = b.ended_at ?? null;
    let end = endText ? new Date(endText) : r.ended_at ? toDate(r.ended_at) : null;
    if (b.action === 'close' && !end) {
      if (r.source === 'resources') {
        throw conflict(
          'STATUS_STILL_DOWN',
          'The machine is still in this status in resources; the incident closes when it changes',
        );
      }
      end = ctx.now;
    }
    if (end && end.getTime() <= toDate(r.started_at).getTime()) {
      throw invalid('END_BEFORE_START', 'End must be after start', 'ended_at');
    }
    if (endText && r.source === 'resources' && r.ended_at) {
      throw invalid(
        'END_FROM_STATUS',
        'The end of a status-driven incident comes from resources',
        'ended_at',
      );
    }
    if (end && r.status === 'open') to = 'closed';
    const resolution = b.action === 'resolve' ? b.resolution : r.resolution;
    Object.assign(changes, { ended_at: end?.toISOString() ?? null, resolution });
    await ctx.tx.execute(sql`
      UPDATE cost_performance.downtime_event SET ended_at = ${end}, status = ${to}, resolution = ${resolution},
        ${touch(env)} WHERE id = ${r.id}`);
    if (to === 'closed' && r.status === 'open')
      recordEvent(env, r, 'closed', { ended_at: end!.toISOString() });
  } else {
    refuseAgent(ctx.principal);
    checkSod(await loadPolicy(ctx.tx), r.reported_by, ctx.principal.id, 'reported the downtime');
    to = 'verified';
    await ctx.tx.execute(sql`
      UPDATE cost_performance.downtime_event SET status = 'verified', verified_by = ${ctx.principal.id},
        verified_at = ${ctx.now}, notes = COALESCE(${b.notes ?? null}, notes), ${touch(env)}
      WHERE id = ${r.id}`);
    recordEvent(env, r, 'verified', { verified_by: ctx.principal.id });
  }
  if (to !== r.status) {
    ctx.track(
      CostRecord.of('DowntimeEvent', 'downtime_event', {
        id: r.id,
        tenant_id: ctx.tenantId,
        version: r.version,
      }).transition(b.action, r.status, to, ctx.now),
    );
  }
  await requeue(env, await load(ctx.tx, r.id));
  ctx.audit({
    resourceType: 'downtime_event',
    resourceId: r.id,
    changes: Object.fromEntries(
      Object.entries({ ...changes, status: to }).map(([k, v]) => [
        k,
        { from: (r as unknown as Record<string, unknown>)[k] as never, to: v as never },
      ]),
    ),
  });
  return getDowntime(ctx.tx, r.id, ctx.now);
}

export const DowntimeActionCommand = defineCommand({
  type: 'cost_performance.DowntimeAction.v1',
  permission: null,
  schema: ActionSchema,
  handle: (b, ctx) => act(ctx, b),
});

export const openDowntimeCount = async (db: Queryable, siteId?: string) =>
  Number(
    (
      await one<{ n: number }>(
        db,
        sql`SELECT count(*)::int AS n FROM cost_performance.downtime_event
             WHERE status = 'open' ${siteId ? sql`AND site_id = ${siteId}` : sql``}`,
      )
    )?.n ?? 0,
  );
