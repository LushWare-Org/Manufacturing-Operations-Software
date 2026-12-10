/**
 * Planning context (plan §6.1): reads the projections and configuration of one plant and turns
 * them into what the evaluators and the scheduling engine need — schedulable resources with their
 * working time, blocks and existing reservations, orders as jobs with routing operations,
 * candidate resources, labor needs, material readiness and the workforce. Nothing here writes.
 */
import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import {
  DOWNTIME_STATUSES,
  PRIORITY_RANK,
  type MaterialCheck,
  type PlanningPolicy,
  type PriorityLevel,
  type SchedulingStrategy,
} from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { ALWAYS, expandCalendar, type CalendarDef } from '../domain/calendar';
import {
  lineRequirement,
  net,
  operationQuantityToMake,
  quantityToMake,
  type Demand,
  type Position,
  type Supply,
} from '../domain/materials';
import { LEVEL_SCORE } from '../domain/priority';
import type {
  Candidate,
  ChangeoverDef,
  LaborNeed,
  ProblemEmployee,
  ProblemJob,
  ProblemOperation,
  ProblemResource,
  SchedulingProblem,
} from '../domain/scheduler/types';
import { DAY, HOUR, MINUTE, clip, merge, subtract, zoned, type Span } from '../domain/time';
import {
  dayOrNull,
  isoOrNull,
  one,
  rows,
  toDate,
  toDateOrNull,
  uuidArray,
  inSequence,
} from '../infrastructure/sql';
import { endOfDay, findOrders, localDay, type OrderRow } from './common';
import { calendarDefs, changeoverRows, compatRows, laborRows } from './config';

// -- resources -----------------------------------------------------------------------------------
export interface SiteResource {
  resource_type: 'machine' | 'workstation' | 'work_center';
  id: string;
  code: string;
  name: string;
  work_center_id: string | null;
  production_line_id: string | null;
  status: string;
  lifecycle_status: string | null;
  live_status: string | null;
  down_since: string | null;
  workstation_ids: string[];
  capacity_units: number;
  efficiency: number;
  efficiency_pct: string;
  schedulable: boolean;
  calendar_id: string | null;
  profile_id: string | null;
}

const MACHINE_PLANNABLE = ['active', 'commissioning'];

export async function loadResources(db: Queryable, siteId: string): Promise<SiteResource[]> {
  const [machines, stations, centers, profiles] = await inSequence([
    () =>
      rows<{
        id: string;
        machine_code: string;
        name: string;
        work_center_id: string | null;
        production_line_id: string | null;
        lifecycle_status: string;
        workstation_ids: string[];
        status: string | null;
        down_since: unknown;
      }>(
        db,
        sql`SELECT m.id, m.machine_code, m.name, m.work_center_id, m.production_line_id, m.lifecycle_status,
                 m.workstation_ids, s.status, s.down_since
          FROM planning.machine_ref m LEFT JOIN planning.machine_status_ref s ON s.id = m.id
          WHERE m.site_id = ${siteId} AND m.lifecycle_status NOT IN ('retired', 'disposed')
          ORDER BY m.machine_code`,
      ),
    () =>
      rows<{
        id: string;
        code: string;
        name: string;
        work_center_id: string;
        production_line_id: string | null;
        status: string;
        availability: string;
      }>(
        db,
        sql`SELECT id, code, name, work_center_id, production_line_id, status, availability
          FROM planning.workstation_ref WHERE site_id = ${siteId} AND status <> 'retired' ORDER BY code`,
      ),
    () =>
      rows<{ id: string; code: string; name: string; status: string }>(
        db,
        sql`SELECT id, code, name, status FROM planning.work_center_ref WHERE site_id = ${siteId} ORDER BY code`,
      ),
    () =>
      rows<{
        id: string;
        resource_id: string;
        calendar_id: string | null;
        capacity_units: number;
        efficiency_pct: string;
        is_schedulable: boolean;
      }>(
        db,
        sql`SELECT id, resource_id, calendar_id, capacity_units, efficiency_pct::text, is_schedulable
          FROM planning.resource_capacity_profile WHERE site_id = ${siteId}`,
      ),
  ]);
  const profile = new Map(profiles.map((p) => [p.resource_id, p]));
  const withProfile = (
    base: Omit<
      SiteResource,
      | 'capacity_units'
      | 'efficiency'
      | 'efficiency_pct'
      | 'schedulable'
      | 'calendar_id'
      | 'profile_id'
    >,
    defaultSchedulable: boolean,
  ): SiteResource => {
    const p = profile.get(base.id);
    return {
      ...base,
      capacity_units: p?.capacity_units ?? 1,
      efficiency: p ? Number(p.efficiency_pct) / 100 : 1,
      efficiency_pct: p?.efficiency_pct ?? '100.0000',
      schedulable: defaultSchedulable && (p?.is_schedulable ?? true),
      calendar_id: p?.calendar_id ?? null,
      profile_id: p?.id ?? null,
    };
  };
  return [
    ...machines.map((m) =>
      withProfile(
        {
          resource_type: 'machine',
          id: m.id,
          code: m.machine_code,
          name: m.name,
          work_center_id: m.work_center_id,
          production_line_id: m.production_line_id,
          status: m.lifecycle_status,
          lifecycle_status: m.lifecycle_status,
          live_status: m.status,
          down_since: isoOrNull(m.down_since),
          workstation_ids: m.workstation_ids ?? [],
        },
        MACHINE_PLANNABLE.includes(m.lifecycle_status),
      ),
    ),
    ...stations.map((w) =>
      withProfile(
        {
          resource_type: 'workstation',
          id: w.id,
          code: w.code,
          name: w.name,
          work_center_id: w.work_center_id,
          production_line_id: w.production_line_id,
          status: w.status,
          lifecycle_status: null,
          live_status: w.availability,
          down_since: null,
          workstation_ids: [],
        },
        w.status === 'active',
      ),
    ),
    ...centers.map((c) =>
      withProfile(
        {
          resource_type: 'work_center',
          id: c.id,
          code: c.code,
          name: c.name,
          work_center_id: c.id,
          production_line_id: null,
          status: c.status,
          lifecycle_status: null,
          live_status: null,
          down_since: null,
          workstation_ids: [],
        },
        c.status === 'active',
      ),
    ),
  ];
}

/**
 * The resources that execute operations of a work center: its machines, else its workstations,
 * else the work center itself (capacity units = parallel slots).
 */
export function executingResources(
  all: readonly SiteResource[],
  workCenterId: string,
): SiteResource[] {
  const machines = all.filter(
    (r) => r.resource_type === 'machine' && r.work_center_id === workCenterId,
  );
  if (machines.length > 0) return machines;
  const stations = all.filter(
    (r) => r.resource_type === 'workstation' && r.work_center_id === workCenterId,
  );
  if (stations.length > 0) return stations;
  return all.filter((r) => r.resource_type === 'work_center' && r.id === workCenterId);
}

export const resourceKey = (type: string, id: string, slot: number) => `${type}:${id}:${slot}`;
export const parseKey = (key: string) => {
  const [resource_type, resource_id, slot] = key.split(':');
  return {
    resource_type: resource_type as SiteResource['resource_type'],
    resource_id: resource_id!,
    slot_no: Number(slot ?? 1),
  };
};

// -- working time and blocks ---------------------------------------------------------------------
export interface Block {
  start: number;
  end: number;
  label: string;
  kind: 'maintenance' | 'downtime';
  work_order_id?: string;
  number?: string;
  title?: string;
  status?: string;
}

export interface ResourceTimes {
  working: Map<string, Span[]>;
  blocks: Map<string, Block[]>;
  warnings: string[];
  defaultCalendarId: string | null;
}

export async function resourceTimes(
  db: Queryable,
  siteId: string,
  resources: readonly SiteResource[],
  from: number,
  to: number,
  policy: PlanningPolicy,
  now: number,
  extraBlocks: readonly { resource_id: string; start: number; end: number; label: string }[] = [],
): Promise<ResourceTimes> {
  const warnings: string[] = [];
  const def = await one<{ id: string }>(
    db,
    sql`SELECT id FROM planning.planning_calendar
        WHERE site_id = ${siteId} AND is_default AND status = 'active' LIMIT 1`,
  );
  const defs = await calendarDefs(db, [
    ...(def ? [def.id] : []),
    ...resources.map((r) => r.calendar_id).filter((x): x is string => Boolean(x)),
  ]);
  if (!def)
    warnings.push(
      'NO_DEFAULT_CALENDAR: the plant has no default working calendar; 24/7 is assumed',
    );
  const expanded = new Map<string, Span[]>();
  const spansOf = (calId: string | null): Span[] => {
    const key = calId ?? '*';
    let s = expanded.get(key);
    if (!s) {
      const cal: CalendarDef = (calId && defs.get(calId)) || (def && defs.get(def.id)) || ALWAYS;
      s = expandCalendar(cal, from, to);
      expanded.set(key, s);
    }
    return s;
  };
  const working = new Map<string, Span[]>();
  for (const r of resources) working.set(r.id, spansOf(r.calendar_id));

  const blocks = new Map<string, Block[]>();
  const add = (id: string, b: Block) => blocks.set(id, [...(blocks.get(id) ?? []), b]);
  const repairUntil = (since: number) => Math.max(now, since) + policy.assumed_repair_hours * HOUR;

  const windows = await rows<{
    id: string;
    machine_id: string;
    wo_number: string;
    title: string | null;
    status: string;
    category: string | null;
    planned_start_at: unknown;
    planned_end_at: unknown;
  }>(
    db,
    sql`SELECT id, machine_id, wo_number, title, status, category, planned_start_at, planned_end_at
        FROM planning.maintenance_window
        WHERE site_id = ${siteId} AND status NOT IN ('completed', 'closed', 'cancelled', 'rejected')
          AND (planned_end_at IS NULL OR planned_end_at > ${new Date(from)})
          AND (planned_start_at IS NULL OR planned_start_at < ${new Date(to)})`,
  );
  for (const w of windows) {
    const s = toDateOrNull(w.planned_start_at)?.getTime() ?? null;
    let e = toDateOrNull(w.planned_end_at)?.getTime() ?? null;
    const started = ['in_progress', 'started', 'on_hold'].includes(w.status);
    if (s === null && !started) continue;
    const start = s ?? now;
    if (e === null || (started && e < now)) e = repairUntil(start);
    if (e <= start) continue;
    add(w.machine_id, {
      start,
      end: e,
      label: `Maintenance ${w.wo_number}${w.title ? ` — ${w.title}` : ''}`,
      kind: 'maintenance',
      work_order_id: w.id,
      number: w.wo_number,
      title: w.title ?? '',
      status: w.status,
    });
  }
  for (const r of resources) {
    if (
      r.resource_type === 'machine' &&
      r.live_status &&
      (DOWNTIME_STATUSES as readonly string[]).includes(r.live_status)
    ) {
      const since = r.down_since ? Date.parse(r.down_since) : now;
      add(r.id, {
        start: since,
        end: repairUntil(since),
        label: `Down (${r.live_status.replace(/_/g, ' ')})`,
        kind: 'downtime',
      });
    }
    if (r.resource_type === 'machine' && r.lifecycle_status === 'temporarily_decommissioned') {
      add(r.id, { start: from, end: to, label: 'Temporarily decommissioned', kind: 'downtime' });
    }
    if (r.resource_type === 'workstation' && r.live_status && r.live_status !== 'available') {
      add(r.id, {
        start: now,
        end: repairUntil(now),
        label: `Workstation ${r.live_status}`,
        kind: 'downtime',
      });
    }
  }
  for (const b of extraBlocks)
    add(b.resource_id, { start: b.start, end: b.end, label: b.label, kind: 'downtime' });
  return { working, blocks, warnings, defaultCalendarId: def?.id ?? null };
}

export interface ReservationRow {
  id: string;
  resource_type: string;
  resource_id: string;
  slot_no: number;
  schedule_id: string;
  version_id: string;
  scheduled_operation_id: string;
  start_at: unknown;
  end_at: unknown;
  order_number: string | null;
  operation_code: string | null;
}

export async function activeReservations(
  db: Queryable,
  siteId: string | null,
  from: number,
  to: number,
  excludeScheduleId: string | null,
  resourceId?: string,
): Promise<ReservationRow[]> {
  return rows<ReservationRow>(
    db,
    sql`SELECT r.id, r.resource_type, r.resource_id, r.slot_no, r.schedule_id, r.version_id,
               r.scheduled_operation_id, r.start_at, r.end_at, o.order_number, o.operation_code
        FROM planning.resource_reservation r
        LEFT JOIN planning.scheduled_operation o ON o.id = r.scheduled_operation_id
        WHERE r.status = 'active' AND r.start_at < ${new Date(to)} AND r.end_at > ${new Date(from)}
          ${siteId ? sql`AND r.site_id = ${siteId}` : sql``}
          ${excludeScheduleId ? sql`AND r.schedule_id <> ${excludeScheduleId}` : sql``}
          ${resourceId ? sql`AND r.resource_id = ${resourceId}` : sql``}
        ORDER BY r.start_at`,
  );
}

// -- materials -----------------------------------------------------------------------------------
export interface MaterialInput {
  order: OrderRow;
  quantity: Decimal;
  need_date: string | null;
}

const RELEASED = ['released', 'in_progress', 'on_hold'];

export async function materialCheck(
  db: Queryable,
  siteId: string,
  inputs: readonly MaterialInput[],
  today: string,
  now: Date,
): Promise<MaterialCheck> {
  const bomIds = [
    ...new Set(inputs.map((i) => i.order.bom_id).filter((x): x is string => Boolean(x))),
  ];
  const boms = bomIds.length
    ? await rows<{
        id: string;
        base_quantity: string;
        lines: {
          component_item_id: string;
          quantity: string;
          scrap_percentage: string;
          is_optional: boolean;
        }[];
      }>(
        db,
        sql`SELECT id, base_quantity::text, lines FROM planning.bom_ref WHERE id = ANY(${uuidArray(bomIds)})`,
      )
    : [];
  const bom = new Map(boms.map((b) => [b.id, b]));
  const orderIds = inputs.map((i) => i.order.id);
  const shortages = orderIds.length
    ? await rows<{ production_order_id: string; item_id: string; shortage: string }>(
        db,
        sql`SELECT production_order_id, item_id, SUM(shortage_quantity)::text AS shortage
            FROM planning.order_material_shortage
            WHERE production_order_id = ANY(${uuidArray(orderIds)}) GROUP BY production_order_id, item_id`,
      )
    : [];
  const shortageOf = new Map(
    shortages.map((s) => [`${s.production_order_id}|${s.item_id}`, new Decimal(s.shortage)]),
  );
  const items = await rows<{ id: string; code: string; name: string; base_uom: string }>(
    db,
    sql`SELECT id, code, name, base_uom FROM planning.item_ref
        WHERE id = ANY(${uuidArray([...new Set([...inputs.map((i) => i.order.item_id), ...boms.flatMap((b) => b.lines.map((l) => l.component_item_id))])])})`,
  );
  const itemMap = new Map(
    items.map((i) => [i.id, { id: i.id, code: i.code, name: i.name, uom: i.base_uom }]),
  );
  const orderItem = (id: string) => {
    const i = itemMap.get(id);
    return i ? { id: i.id, code: i.code, name: i.name } : null;
  };
  const demands: Demand[] = [];
  const noBom: { order_id: string; order_number: string; order_item: Demand['order_item'] }[] = [];
  for (const i of inputs) {
    const b = i.order.bom_id ? bom.get(i.order.bom_id) : undefined;
    if (!b) {
      noBom.push({
        order_id: i.order.id,
        order_number: i.order.order_number,
        order_item: orderItem(i.order.item_id),
      });
      continue;
    }
    const reserved = RELEASED.includes(i.order.status);
    for (const l of b.lines) {
      if (l.is_optional) continue;
      const q = lineRequirement(l.quantity, b.base_quantity, l.scrap_percentage, i.quantity);
      if (q.lte(0)) continue;
      demands.push({
        order_id: i.order.id,
        order_number: i.order.order_number,
        order_item: orderItem(i.order.item_id),
        item_id: l.component_item_id,
        quantity: q,
        need_date: i.need_date,
        reserved,
        reported_shortage: reserved
          ? (shortageOf.get(`${i.order.id}|${l.component_item_id}`) ?? null)
          : null,
      });
    }
  }
  const itemIds = [...new Set(demands.map((d) => d.item_id))];
  const positions = new Map<string, Position>();
  const supply: Supply[] = [];
  if (itemIds.length > 0) {
    const pos = await rows<{
      item_id: string;
      on_hand: string;
      reserved: string;
      available: string;
      as_of: unknown;
    }>(
      db,
      sql`SELECT item_id, on_hand::text, reserved::text, available::text, as_of FROM planning.stock_position
          WHERE site_id = ${siteId} AND item_id = ANY(${uuidArray(itemIds)})`,
    );
    for (const p of pos) {
      positions.set(p.item_id, {
        on_hand: new Decimal(p.on_hand),
        reserved: new Decimal(p.reserved),
        available: new Decimal(p.available),
        as_of: isoOrNull(p.as_of),
      });
    }
    const inc = await rows<{
      purchase_order_id: string;
      po_number: string;
      item_id: string;
      outstanding_quantity: string;
      expected_date: unknown;
    }>(
      db,
      sql`SELECT purchase_order_id, po_number, item_id, outstanding_quantity::text, expected_date
          FROM planning.incoming_supply WHERE site_id = ${siteId} AND item_id = ANY(${uuidArray(itemIds)})`,
    );
    for (const s of inc) {
      supply.push({
        purchase_order_id: s.purchase_order_id,
        po_number: s.po_number,
        item_id: s.item_id,
        quantity: new Decimal(s.outstanding_quantity),
        expected_date: dayOrNull(s.expected_date),
      });
    }
  }
  const { materials, readiness } = net(today, demands, positions, supply, itemMap, noBom);
  const withBom = readiness.filter((r) => r.status !== 'no_bom');
  const ready = withBom.filter((r) => r.status === 'ready').length;
  return {
    as_of: now.toISOString(),
    materials,
    readiness,
    readiness_pct: withBom.length > 0 ? ((ready * 100) / withBom.length).toFixed(1) : null,
  };
}

// -- orders as jobs ------------------------------------------------------------------------------
export interface JobInput {
  order_id: string;
  quantity?: string | null;
  due_date?: string | null;
  planned_start_at?: string | null;
  priority_level?: PriorityLevel | null;
}

interface RoutingOp {
  id: string;
  operation_code: string;
  sequence: number;
  name: string;
  work_center_id: string;
  workstation_id: string | null;
  setup_minutes: string;
  run_minutes_per_unit: string;
}

export interface Pin {
  resource: string | null;
  start: number;
  end: number;
  reason: string;
}

export interface BuildOptions {
  siteId: string;
  timeZone: string;
  horizonStart: number;
  horizonEnd: number;
  now: number;
  strategy: SchedulingStrategy;
  policy: PlanningPolicy;
  jobs: readonly JobInput[];
  /** Reservations of this schedule are not "busy" (they belong to the version being replaced). */
  excludeScheduleId: string | null;
  pins?: ReadonlyMap<string, Pin>;
  blocked?: readonly { resource_id: string; start: number; end: number; label: string }[];
}

export interface BuiltProblem {
  problem: SchedulingProblem;
  orders: Map<string, OrderRow>;
  resources: SiteResource[];
  times: ResourceTimes;
  materials: MaterialCheck;
  sources: Record<string, string | null>;
  digest: string;
}

const pinKey = (orderId: string, opKey: string) => `${orderId}|${opKey}`;
export { pinKey };

export async function buildProblem(db: Queryable, o: BuildOptions): Promise<BuiltProblem> {
  const warnings: string[] = [];
  const resources = await loadResources(db, o.siteId);
  const times = await resourceTimes(
    db,
    o.siteId,
    resources,
    o.horizonStart,
    o.horizonEnd,
    o.policy,
    o.now,
    o.blocked,
  );
  warnings.push(...times.warnings);
  const reservations = await activeReservations(
    db,
    o.siteId,
    o.horizonStart,
    o.horizonEnd,
    o.excludeScheduleId,
  );

  // resources × slots
  const problemResources: ProblemResource[] = [];
  for (const r of resources) {
    for (let slot = 1; slot <= Math.max(1, r.capacity_units); slot += 1) {
      const key = resourceKey(r.resource_type, r.id, slot);
      problemResources.push({
        key,
        resource_type: r.resource_type,
        resource_id: r.id,
        slot_no: slot,
        code: r.capacity_units > 1 ? `${r.code}#${slot}` : r.code,
        name: r.name,
        work_center_id: r.work_center_id,
        efficiency: r.efficiency > 0 ? r.efficiency : 1,
        schedulable: r.schedulable,
        working: times.working.get(r.id) ?? [],
        blocks: (times.blocks.get(r.id) ?? []).map((b) => ({
          start: b.start,
          end: b.end,
          label: b.label,
        })),
        busy: reservations
          .filter(
            (x) =>
              x.resource_id === r.id && x.resource_type === r.resource_type && x.slot_no === slot,
          )
          .map((x) => ({
            start: toDate(x.start_at).getTime(),
            end: toDate(x.end_at).getTime(),
            label: `Reserved: ${x.order_number ?? '?'} ${x.operation_code ?? ''}`.trim(),
          })),
      });
    }
  }

  // orders, routings, progress, priorities
  const orders = await findOrders(
    db,
    o.jobs.map((j) => j.order_id),
  );
  const routingIds = [
    ...new Set(
      [...orders.values()].map((x) => x.routing_id).filter((x): x is string => Boolean(x)),
    ),
  ];
  const routings = routingIds.length
    ? await rows<{
        id: string;
        status: string;
        operations: RoutingOp[];
        dependencies: { predecessor_id: string; successor_id: string }[];
      }>(
        db,
        sql`SELECT id, status, operations, dependencies FROM planning.routing_ref WHERE id = ANY(${uuidArray(routingIds)})`,
      )
    : [];
  const routing = new Map(routings.map((r) => [r.id, r]));
  const orderIds = [...orders.keys()];
  const progress = orderIds.length
    ? await rows<{
        order_id: string;
        operation_code: string;
        status: string;
        good_quantity: string | null;
      }>(
        db,
        sql`SELECT order_id, operation_code, status, good_quantity::text FROM planning.operation_progress
            WHERE order_id = ANY(${uuidArray(orderIds)})`,
      )
    : [];
  const progressOf = new Map(progress.map((p) => [`${p.order_id}|${p.operation_code}`, p]));
  const priorities = orderIds.length
    ? await rows<{
        production_order_id: string;
        priority_level: PriorityLevel;
        effective_score: string;
        due_date: unknown;
      }>(
        db,
        sql`SELECT production_order_id, priority_level, effective_score::text, due_date FROM planning.order_priority
            WHERE production_order_id = ANY(${uuidArray(orderIds)})`,
      )
    : [];
  const priority = new Map(priorities.map((p) => [p.production_order_id, p]));
  const [compat, labor, changeovers] = await inSequence([
    () => compatRows(db, o.siteId, true),
    () => laborRows(db, o.siteId, true),
    () => changeoverRows(db, o.siteId, true),
  ]);

  // materials
  const today = localDay(o.now, o.timeZone);
  const qtyOf = (j: JobInput, ord: OrderRow) =>
    quantityToMake(ord.planned_quantity, ord.finished_good_quantity, j.quantity);
  const materials = await materialCheck(
    db,
    o.siteId,
    o.jobs.flatMap((j) => {
      const ord = orders.get(j.order_id);
      if (!ord) return [];
      const need =
        j.planned_start_at?.slice(0, 10) ?? dayOrNull(ord.planned_start_at) ?? j.due_date ?? null;
      return [{ order: ord, quantity: qtyOf(j, ord), need_date: need }];
    }),
    today,
    new Date(o.now),
  );
  const readiness = new Map(materials.readiness.map((r) => [r.production_order_id, r]));

  const jobs: ProblemJob[] = [];
  for (const j of o.jobs) {
    const ord = orders.get(j.order_id);
    if (!ord) {
      warnings.push(
        `ORDER_NOT_SYNCHRONISED: production order ${j.order_id} is not in the planning projection`,
      );
      continue;
    }
    const pr = priority.get(ord.id);
    const level: PriorityLevel = pr?.priority_level ?? j.priority_level ?? 'normal';
    const dueDay = dayOrNull(pr?.due_date) ?? j.due_date ?? null;
    const due = dueDay
      ? endOfDay(dueDay, o.timeZone)
      : (toDateOrNull(ord.planned_end_at)?.getTime() ?? null);
    const rd = readiness.get(ord.id);
    const job: ProblemJob = {
      order_id: ord.id,
      order_number: ord.order_number,
      item_id: ord.item_id,
      quantity: qtyOf(j, ord).toNumber(),
      release_at: j.planned_start_at ? Date.parse(j.planned_start_at) : null,
      due_at: due,
      priority_level: level,
      priority_rank: PRIORITY_RANK[level],
      priority_score: pr ? Number(pr.effective_score) : LEVEL_SCORE[level],
      created_at: toDate(ord.synced_at).getTime(),
      material: {
        ready_at: rd?.ready_date ? zoned(rd.ready_date, '00:00', o.timeZone) : null,
        short: rd?.status === 'short',
        status: rd?.status ?? 'no_bom',
      },
      operations: [],
      build_error: null,
    };
    jobs.push(job);
    const rt = ord.routing_id ? routing.get(ord.routing_id) : undefined;
    if (!rt) {
      job.build_error = {
        code: 'NO_ROUTING',
        message: ord.routing_id
          ? `The routing of ${ord.order_number} is not synchronised yet`
          : `${ord.order_number} has no routing`,
      };
      continue;
    }
    const ops = [...rt.operations].sort((a, b) => a.sequence - b.sequence);
    const preds = new Map<string, string[]>();
    if (rt.dependencies.length > 0) {
      for (const d of rt.dependencies)
        preds.set(d.successor_id, [...(preds.get(d.successor_id) ?? []), d.predecessor_id]);
    } else {
      const seqs = [...new Set(ops.map((x) => x.sequence))].sort((a, b) => a - b);
      for (const op of ops) {
        const i = seqs.indexOf(op.sequence);
        if (i > 0)
          preds.set(
            op.id,
            ops.filter((x) => x.sequence === seqs[i - 1]).map((x) => x.id),
          );
      }
    }
    for (const op of ops) {
      const pg = progressOf.get(`${ord.id}|${op.operation_code}`);
      if (pg && ['completed', 'skipped', 'cancelled'].includes(pg.status)) continue;
      // Remaining quantity of the operation: what is not yet through it (its own good output, or
      // the order's finished goods — every operation made at least those).
      const qty = operationQuantityToMake(
        ord.planned_quantity,
        ord.finished_good_quantity,
        pg?.good_quantity ?? '0',
        j.quantity,
      ).toNumber();
      if (qty <= 0) continue;
      const { candidates, rejected } = candidatesFor(resources, op, ord.item_id, compat);
      const pin = o.pins?.get(pinKey(ord.id, op.id)) ?? null;
      const operation: ProblemOperation = {
        key: op.id,
        code: op.operation_code,
        name: op.name,
        sequence: op.sequence,
        work_center_id: op.work_center_id,
        setup_minutes:
          pg && ['in_progress', 'partially_completed'].includes(pg.status)
            ? 0
            : Number(op.setup_minutes),
        run_minutes_per_unit: Number(op.run_minutes_per_unit),
        quantity: qty,
        predecessors: preds.get(op.id) ?? [],
        candidates,
        rejected,
        labor: laborFor(labor, op, ord.item_id),
        pinned: pin,
        in_progress: Boolean(pg && ['in_progress', 'partially_completed'].includes(pg.status)),
      };
      job.operations.push(operation);
    }
  }

  const employees = await loadEmployees(
    db,
    o.siteId,
    o.horizonStart,
    o.horizonEnd,
    today,
    o.excludeScheduleId,
  );
  if (employees.length === 0 && jobs.some((j) => j.operations.some((x) => x.labor.length > 0))) {
    warnings.push(
      'NO_WORKFORCE_PROFILES: no workforce planning profiles are synchronised for the plant',
    );
  }
  const problem: SchedulingProblem = {
    horizon_start: o.horizonStart,
    horizon_end: o.horizonEnd,
    now: o.now,
    strategy: o.strategy,
    resources: problemResources,
    jobs,
    employees,
    changeovers: changeovers.map<ChangeoverDef>((c) => ({
      work_center_id: c.work_center_id,
      from_item_id: c.from_item_id,
      to_item_id: c.to_item_id,
      minutes: Number(c.setup_minutes),
    })),
    warnings,
  };
  const sources = await sourceTimes(db, o.siteId);
  return {
    problem,
    orders,
    resources,
    times,
    materials,
    sources,
    digest: createHash('sha256').update(JSON.stringify(problem)).digest('hex'),
  };
}

function candidatesFor(
  resources: readonly SiteResource[],
  op: RoutingOp,
  itemId: string,
  rules: Awaited<ReturnType<typeof compatRows>>,
): { candidates: Candidate[]; rejected: ProblemOperation['rejected'] } {
  let pool = executingResources(resources, op.work_center_id);
  if (op.workstation_id) {
    const atStation = pool.filter(
      (r) =>
        r.id === op.workstation_id ||
        (r.resource_type === 'machine' && r.workstation_ids.includes(op.workstation_id!)),
    );
    if (atStation.length > 0) pool = atStation;
  }
  const candidates: Candidate[] = [];
  const rejected: ProblemOperation['rejected'] = [];
  for (const r of pool) {
    const matching = rules
      .filter(
        (x) =>
          x.machine_id === r.id &&
          (!x.work_center_id || x.work_center_id === op.work_center_id) &&
          (!x.operation_code || x.operation_code === op.operation_code) &&
          (!x.item_id || x.item_id === itemId),
      )
      .sort((a, b) => specificity(b) - specificity(a));
    const rule = matching[0];
    for (let slot = 1; slot <= Math.max(1, r.capacity_units); slot += 1) {
      const key = resourceKey(r.resource_type, r.id, slot);
      const code = r.capacity_units > 1 ? `${r.code}#${slot}` : r.code;
      if (!r.schedulable) {
        rejected.push({
          resource: key,
          code,
          outcome: 'not_schedulable',
          note: `${r.code} is not schedulable (${r.status})`,
        });
        continue;
      }
      if (rule?.rule_type === 'excluded') {
        rejected.push({
          resource: key,
          code,
          outcome: 'excluded',
          note: rule.reason ?? 'Excluded by a compatibility rule',
        });
        continue;
      }
      candidates.push({
        resource: key,
        rate_factor: rule ? Number(rule.rate_factor) : 1,
        setup_minutes: rule?.setup_minutes ? Number(rule.setup_minutes) : null,
        preferred: rule?.rule_type === 'preferred',
      });
    }
  }
  return { candidates, rejected };
}

const specificity = (x: {
  work_center_id: string | null;
  operation_code: string | null;
  item_id: string | null;
}) => (x.item_id ? 4 : 0) + (x.operation_code ? 2 : 0) + (x.work_center_id ? 1 : 0);

function laborFor(
  rules: Awaited<ReturnType<typeof laborRows>>,
  op: RoutingOp,
  itemId: string,
): LaborNeed[] {
  const matching = rules.filter(
    (r) =>
      r.work_center_id === op.work_center_id &&
      (!r.operation_code || r.operation_code === op.operation_code) &&
      (!r.item_id || r.item_id === itemId),
  );
  // The most specific rule per skill / certification wins.
  const best = new Map<string, (typeof matching)[number]>();
  for (const r of matching) {
    const k = `${r.skill_code ?? ''}|${r.certification_code ?? ''}`;
    const cur = best.get(k);
    if (!cur || specificity(r) > specificity(cur)) best.set(k, r);
  }
  return [...best.values()].map((r) => ({
    skill_code: r.skill_code,
    min_level: r.min_level,
    certification_code: r.certification_code,
    headcount: r.headcount,
    mandatory: r.is_mandatory,
  }));
}

// -- workforce -----------------------------------------------------------------------------------
export interface ProfileRow {
  id: string;
  employee_number: string | null;
  display_name: string | null;
  primary_site_id: string;
  site_ids: string[];
  employment_status: string;
  skills: { skill_code: string; level: number; valid_until: string | null }[];
  certifications: { code: string; expires_on: string | null }[];
  roster: { site_id: string; shift_code: string | null; starts_at: string; ends_at: string }[];
  unavailability: { type: string; start_at: string; end_at: string }[];
  published_at: unknown;
}

export async function profiles(db: Queryable, siteId: string): Promise<ProfileRow[]> {
  return rows<ProfileRow>(
    db,
    sql`SELECT p.id, e.employee_number, e.display_name, p.primary_site_id, p.site_ids, p.employment_status,
               p.skills, p.certifications, p.roster, p.unavailability, p.published_at
        FROM planning.employee_planning_profile p LEFT JOIN planning.employee_ref e ON e.id = p.id
        WHERE (p.primary_site_id = ${siteId} OR ${siteId} = ANY(p.site_ids))
          AND p.employment_status IN ('active', 'onboarding')
        ORDER BY e.employee_number NULLS LAST`,
  );
}

export function employeeSpans(p: ProfileRow, siteId: string, from: number, to: number) {
  const roster = merge(
    p.roster
      .filter((r) => r.site_id === siteId)
      .map((r) => [Date.parse(r.starts_at), Date.parse(r.ends_at)] as const)
      .filter(([s, e]) => e > s),
  );
  const off = merge(
    p.unavailability.map((u) => [Date.parse(u.start_at), Date.parse(u.end_at)] as const),
  );
  return { roster: clip(roster, from, to), available: clip(subtract(roster, off), from, to) };
}

async function loadEmployees(
  db: Queryable,
  siteId: string,
  from: number,
  to: number,
  today: string,
  excludeScheduleId: string | null,
): Promise<ProblemEmployee[]> {
  const list = await profiles(db, siteId);
  if (list.length === 0) return [];
  const busy = await rows<{ resource_id: string; start_at: unknown; end_at: unknown }>(
    db,
    sql`SELECT resource_id, start_at, end_at FROM planning.resource_reservation
        WHERE resource_type = 'employee' AND status = 'active'
          AND start_at < ${new Date(to)} AND end_at > ${new Date(from)}
          ${excludeScheduleId ? sql`AND schedule_id <> ${excludeScheduleId}` : sql``}`,
  );
  return list.map((p) => ({
    id: p.id,
    name: p.display_name ?? p.employee_number ?? p.id,
    skills: p.skills
      .filter((s) => !s.valid_until || s.valid_until >= today)
      .map((s) => ({ code: s.skill_code, level: s.level })),
    certifications: p.certifications
      .filter((c) => !c.expires_on || c.expires_on >= today)
      .map((c) => c.code),
    available: employeeSpans(p, siteId, from, to).available,
    busy: busy
      .filter((b) => b.resource_id === p.id)
      .map((b) => [toDate(b.start_at).getTime(), toDate(b.end_at).getTime()] as const),
  }));
}

// -- freshness -----------------------------------------------------------------------------------
export async function sourceTimes(
  db: Queryable,
  siteId: string,
): Promise<Record<string, string | null>> {
  const r = await one<Record<string, unknown>>(
    db,
    sql`SELECT
      (SELECT MAX(synced_at) FROM planning.production_order_ref WHERE site_id = ${siteId}) AS production_orders,
      (SELECT MAX(synced_at) FROM planning.routing_ref) AS routings,
      (SELECT MAX(synced_at) FROM planning.machine_ref WHERE site_id = ${siteId}) AS machines,
      (SELECT MAX(as_of) FROM planning.machine_status_ref) AS machine_status,
      (SELECT MAX(as_of) FROM planning.maintenance_window WHERE site_id = ${siteId}) AS maintenance,
      (SELECT MAX(as_of) FROM planning.stock_position WHERE site_id = ${siteId}) AS stock,
      (SELECT MAX(as_of) FROM planning.incoming_supply WHERE site_id = ${siteId}) AS incoming_supply,
      (SELECT MAX(published_at) FROM planning.employee_planning_profile
        WHERE primary_site_id = ${siteId} OR ${siteId} = ANY(site_ids)) AS workforce`,
  );
  return Object.fromEntries(Object.entries(r ?? {}).map(([k, v]) => [k, isoOrNull(v)]));
}

/** Warnings for sources older than the policy allows. */
export function staleWarnings(
  sources: Record<string, string | null>,
  policy: PlanningPolicy,
  now: number,
): string[] {
  const limit = policy.stale_snapshot_hours * HOUR;
  return Object.entries(sources)
    .filter(
      ([k, v]) =>
        v !== null &&
        now - Date.parse(v) > limit &&
        ['machine_status', 'stock', 'workforce'].includes(k),
    )
    .map(([k, v]) => `STALE_${k.toUpperCase()}: last update ${v}`);
}

export const horizonDays = (start: number, end: number) =>
  Math.max(1, Math.round((end - start) / DAY));
export { MINUTE };
