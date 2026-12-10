/**
 * Availability views (plan §4.3–4.5): resources with their capacity profiles; machine and
 * workstation time (working calendar, maintenance, downtime, reservations, free time);
 * workforce rosters, absences, skills and assignments; skill coverage of labor requirements;
 * point checks; resource reservations; material readiness and procurement requests (planning
 * asks procurement; it never creates purchase documents itself).
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import {
  ProcurementRequestBody,
  type MaterialCheck,
  type PlanningResource,
  type ProcurementRequest,
  type Reservation,
  type ResourceAvailability,
  type ResourceAvailabilityCheck,
  type SkillCoverage,
  type WorkforceAvailability,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { PlanningRecord } from '../domain/rules';
import { clip, merge, subtract, totalMinutes, type Span } from '../domain/time';
import {
  day,
  dayOrNull,
  iso,
  isoOrNull,
  one,
  rows,
  toDate,
  uuidArray,
  where,
} from '../infrastructure/sql';
import {
  authorize,
  findOrders,
  invalid,
  inList,
  loadPolicy,
  localDay,
  nextNumber,
  PERMISSIONS as P,
  PLANNABLE_ORDER,
  refs,
  requireActiveSite,
  resourceRefs,
  siteZone,
} from './common';
import { laborRows } from './config';
import {
  activeReservations,
  employeeSpans,
  executingResources,
  loadResources,
  materialCheck,
  profiles,
  resourceTimes,
} from './context';
import { quantityToMake } from '../domain/materials';

const MAX_WINDOW = 62 * 86_400_000;
const iv = ([a, b]: Span) => ({ start: new Date(a).toISOString(), end: new Date(b).toISOString() });

function window(from: string, to: string) {
  const f = Date.parse(from);
  const t = Date.parse(to);
  if (!(t > f)) throw invalid('WINDOW_INVALID', 'The window must end after it starts', 'to');
  if (t - f > MAX_WINDOW)
    throw invalid('WINDOW_TOO_LONG', 'Ask for at most 62 days at a time', 'to');
  return { f, t };
}

export async function listResources(db: Queryable, siteId: string): Promise<PlanningResource[]> {
  const list = await loadResources(db, siteId);
  const wc = await refs(
    db,
    'work_center_ref',
    list.map((r) => r.work_center_id),
  );
  const cal = await refs(
    db,
    'planning_calendar',
    list.map((r) => r.calendar_id),
  );
  return list.map((r) => ({
    resource_type: r.resource_type,
    id: r.id,
    code: r.code,
    name: r.name,
    work_center: r.resource_type === 'work_center' ? null : wc(r.work_center_id),
    production_line_id: r.production_line_id,
    status: r.status,
    live_status: r.live_status,
    capacity_units: r.capacity_units,
    efficiency_pct: r.efficiency_pct,
    is_schedulable: r.schedulable,
    calendar: cal(r.calendar_id),
    profile_id: r.profile_id,
  }));
}

export async function resourceAvailability(
  db: Queryable,
  q: { site_id: string; from: string; to: string; work_center_id?: string },
  now: Date,
): Promise<ResourceAvailability[]> {
  const { f, t } = window(q.from, q.to);
  const policy = await loadPolicy(db);
  const all = await loadResources(db, q.site_id);
  const centers = all.filter(
    (r) => r.resource_type === 'work_center' && (!q.work_center_id || r.id === q.work_center_id),
  );
  const list = centers.flatMap((c) => executingResources(all, c.id));
  const times = await resourceTimes(db, q.site_id, all, f, t, policy, now.getTime());
  const reservations = await activeReservations(db, q.site_id, f, t, null);
  const wc = await refs(
    db,
    'work_center_ref',
    list.map((r) => r.work_center_id),
  );
  return list.map((r) => {
    const working = clip(times.working.get(r.id) ?? [], f, t);
    const blocks = times.blocks.get(r.id) ?? [];
    const res = reservations.filter((x) => x.resource_id === r.id);
    const blocked = merge(blocks.map((b) => [b.start, b.end] as const));
    const reserved = merge(
      res.map((x) => [toDate(x.start_at).getTime(), toDate(x.end_at).getTime()] as const),
    );
    const free = subtract(subtract(working, blocked), reserved);
    return {
      resource_type: r.resource_type,
      id: r.id,
      code: r.code,
      name: r.name,
      work_center: r.resource_type === 'work_center' ? null : wc(r.work_center_id),
      lifecycle_status: r.lifecycle_status,
      live_status: r.live_status,
      down_since: r.down_since,
      working: working.map(iv),
      maintenance: blocks
        .filter((b) => b.kind === 'maintenance')
        .map((b) => ({
          ...iv([b.start, b.end]),
          work_order_id: b.work_order_id ?? '',
          number: b.number ?? '',
          title: b.title ?? '',
          status: b.status ?? '',
        })),
      downtime: blocks.filter((b) => b.kind === 'downtime').map((b) => iv([b.start, b.end])),
      reservations: res.map((x) => ({
        ...iv([toDate(x.start_at).getTime(), toDate(x.end_at).getTime()]),
        reservation_id: x.id,
        schedule_id: x.schedule_id,
        version_id: x.version_id,
        order_number: x.order_number,
        operation_code: x.operation_code,
      })),
      free: free.map(iv),
      working_minutes: Math.round(totalMinutes(working) * r.capacity_units),
      reserved_minutes: Math.round(totalMinutes(clip(reserved, f, t))),
      free_minutes: Math.round(totalMinutes(free)),
      alternatives: list
        .filter((x) => x.id !== r.id && x.work_center_id === r.work_center_id && x.schedulable)
        .map((x) => ({ id: x.id, code: x.code, name: x.name })),
    };
  });
}

export async function workforceAvailability(
  db: Queryable,
  q: { site_id: string; from: string; to: string },
): Promise<WorkforceAvailability[]> {
  const { f, t } = window(q.from, q.to);
  const list = await profiles(db, q.site_id);
  const assignments = list.length
    ? await rows<{
        employee_id: string;
        start_at: unknown;
        end_at: unknown;
        order_number: string | null;
        operation_code: string | null;
      }>(
        db,
        sql`SELECT r.resource_id AS employee_id, r.start_at, r.end_at, o.order_number, o.operation_code
            FROM planning.resource_reservation r LEFT JOIN planning.scheduled_operation o ON o.id = r.scheduled_operation_id
            WHERE r.resource_type = 'employee' AND r.status = 'active' AND r.start_at < ${new Date(t)} AND r.end_at > ${new Date(f)}
              AND r.resource_id = ANY(${uuidArray(list.map((p) => p.id))})`,
      )
    : [];
  return list.map((p) => {
    const spans = employeeSpans(p, q.site_id, f, t);
    const mine = assignments.filter((a) => a.employee_id === p.id);
    return {
      employee_id: p.id,
      employee_number: p.employee_number ?? '?',
      display_name: p.display_name ?? '(unknown)',
      shifts: p.roster
        .filter(
          (r) =>
            r.site_id === q.site_id && Date.parse(r.ends_at) > f && Date.parse(r.starts_at) < t,
        )
        .map((r) => ({ start: r.starts_at, end: r.ends_at, shift_code: r.shift_code })),
      unavailable: p.unavailability
        .filter((u) => Date.parse(u.end_at) > f && Date.parse(u.start_at) < t)
        .map((u) => ({ start: u.start_at, end: u.end_at, type: u.type })),
      assignments: mine.map((a) => ({
        start: iso(a.start_at),
        end: iso(a.end_at),
        order_number: a.order_number,
        operation_code: a.operation_code,
      })),
      skills: p.skills.map((s) => ({
        skill_code: s.skill_code,
        level: s.level,
        valid_until: s.valid_until,
      })),
      certifications: p.certifications.map((c) => ({ code: c.code, expires_on: c.expires_on })),
      rostered_minutes: Math.round(totalMinutes(spans.roster)),
      assigned_minutes: Math.round(
        totalMinutes(
          clip(
            merge(
              mine.map((a) => [toDate(a.start_at).getTime(), toDate(a.end_at).getTime()] as const),
            ),
            f,
            t,
          ),
        ),
      ),
      profile_published_at: isoOrNull(p.published_at),
    };
  });
}

export async function skillCoverage(
  db: Queryable,
  q: { site_id: string; from: string; to: string },
  now: Date,
): Promise<SkillCoverage[]> {
  const { f, t } = window(q.from, q.to);
  const today = localDay(now, await siteZone(db, q.site_id));
  const rules = await laborRows(db, q.site_id, true);
  const people = await profiles(db, q.site_id);
  const wc = await refs(
    db,
    'work_center_ref',
    rules.map((r) => r.work_center_id),
  );
  return rules.map((r) => {
    const qualified = people.filter(
      (p) =>
        (!r.skill_code ||
          p.skills.some(
            (s) =>
              s.skill_code === r.skill_code &&
              s.level >= r.min_level &&
              (!s.valid_until || s.valid_until >= today),
          )) &&
        (!r.certification_code ||
          p.certifications.some(
            (c) => c.code === r.certification_code && (!c.expires_on || c.expires_on >= today),
          )),
    );
    const minutes = qualified.reduce(
      (s, p) => s + totalMinutes(employeeSpans(p, q.site_id, f, t).available),
      0,
    );
    return {
      requirement_id: r.id,
      work_center: wc(r.work_center_id)!,
      operation_code: r.operation_code,
      skill_code: r.skill_code,
      min_level: r.min_level,
      certification_code: r.certification_code,
      headcount: r.headcount,
      qualified_employees: qualified.length,
      qualified_rostered_minutes: Math.round(minutes),
      status:
        qualified.length === 0 ? 'gap' : qualified.length < r.headcount * 2 ? 'thin' : 'covered',
    };
  });
}

export async function checkAvailability(
  db: Queryable,
  b: {
    site_id: string;
    resource_type: string;
    resource_id: string;
    start_at: string;
    end_at: string;
  },
  now: Date,
): Promise<ResourceAvailabilityCheck> {
  const s = Date.parse(b.start_at);
  const e = Date.parse(b.end_at);
  if (!(e > s)) throw invalid('WINDOW_INVALID', 'The window must end after it starts', 'end_at');
  const reasons: ResourceAvailabilityCheck['reasons'] = [];
  const at = (a: number | null, z: number | null) => ({
    start: a === null ? null : new Date(a).toISOString(),
    end: z === null ? null : new Date(z).toISOString(),
  });
  if (b.resource_type === 'employee') {
    const p = (await profiles(db, b.site_id)).find((x) => x.id === b.resource_id);
    if (!p)
      return {
        available: false,
        reasons: [
          {
            code: 'NO_PROFILE',
            message: 'No workforce planning profile for this employee at the plant',
            start: null,
            end: null,
          },
        ],
      };
    const spans = employeeSpans(p, b.site_id, s, e);
    const covered = totalMinutes(spans.available);
    if (covered + 0.5 < (e - s) / 60_000)
      reasons.push({
        code: 'NOT_ROSTERED',
        message: 'Not rostered or absent for part of the time',
        ...at(s, e),
      });
  } else {
    const policy = await loadPolicy(db);
    const all = await loadResources(db, b.site_id);
    const r = all.find((x) => x.id === b.resource_id && x.resource_type === b.resource_type);
    if (!r) throw invalid('RESOURCE_NOT_FOUND', 'Resource not found in this plant', 'resource_id');
    if (!r.schedulable)
      reasons.push({
        code: 'NOT_SCHEDULABLE',
        message: `${r.code} is not schedulable (${r.status})`,
        start: null,
        end: null,
      });
    const times = await resourceTimes(db, b.site_id, [r], s, e, policy, now.getTime());
    const working = totalMinutes(clip(times.working.get(r.id) ?? [], s, e));
    if (working + 0.5 < (e - s) / 60_000)
      reasons.push({
        code: 'OUTSIDE_WORKING_TIME',
        message: 'Part of the time is outside the working calendar',
        ...at(s, e),
      });
    for (const x of times.blocks.get(r.id) ?? []) {
      if (x.start < e && x.end > s)
        reasons.push({
          code: x.kind === 'maintenance' ? 'MAINTENANCE' : 'DOWNTIME',
          message: x.label,
          ...at(x.start, x.end),
        });
    }
  }
  const res = await activeReservations(db, b.site_id, s, e, null, b.resource_id);
  for (const x of res) {
    reasons.push({
      code: 'RESERVED',
      message: `Reserved for ${x.order_number ?? '?'} ${x.operation_code ?? ''}`.trim(),
      ...at(toDate(x.start_at).getTime(), toDate(x.end_at).getTime()),
    });
  }
  return { available: reasons.length === 0, reasons };
}

export async function listReservations(
  db: Queryable,
  q: {
    site_id?: string;
    resource_id?: string;
    schedule_id?: string;
    from?: string;
    to?: string;
    status?: 'active' | 'released';
    limit: number;
  },
): Promise<Reservation[]> {
  const list = await rows<{
    id: string;
    site_id: string;
    resource_type: string;
    resource_id: string;
    slot_no: number;
    schedule_id: string;
    schedule_number: string;
    version_id: string;
    version_no: number;
    scheduled_operation_id: string;
    order_number: string | null;
    operation_code: string | null;
    start_at: unknown;
    end_at: unknown;
    status: 'active' | 'released';
    released_at: unknown;
    released_reason: string | null;
  }>(
    db,
    sql`SELECT r.id, r.site_id, r.resource_type, r.resource_id, r.slot_no, r.schedule_id, s.schedule_number, r.version_id,
               v.version_no, r.scheduled_operation_id, o.order_number, o.operation_code, r.start_at, r.end_at, r.status,
               r.released_at, r.released_reason
        FROM planning.resource_reservation r
        JOIN planning.production_schedule s ON s.id = r.schedule_id
        JOIN planning.schedule_version v ON v.id = r.version_id
        LEFT JOIN planning.scheduled_operation o ON o.id = r.scheduled_operation_id
        WHERE ${where([
          q.site_id ? sql`r.site_id = ${q.site_id}` : null,
          q.resource_id ? sql`r.resource_id = ${q.resource_id}` : null,
          q.schedule_id ? sql`r.schedule_id = ${q.schedule_id}` : null,
          q.from ? sql`r.end_at > ${new Date(q.from)}` : null,
          q.to ? sql`r.start_at < ${new Date(q.to)}` : null,
          sql`r.status = ${q.status ?? 'active'}`,
        ])}
        ORDER BY r.start_at LIMIT ${q.limit}`,
  );
  const res = await resourceRefs(
    db,
    list.filter((r) => r.resource_type !== 'employee').map((r) => r.resource_id),
  );
  const emp = await refs(
    db,
    'employee_ref',
    list.filter((r) => r.resource_type === 'employee').map((r) => r.resource_id),
  );
  return list.map((r) => ({
    ...r,
    resource: (r.resource_type === 'employee' ? emp(r.resource_id) : res(r.resource_id))!,
    start_at: iso(r.start_at),
    end_at: iso(r.end_at),
    released_at: isoOrNull(r.released_at),
  }));
}

// -- materials -----------------------------------------------------------------------------------
export async function materialsFor(
  db: Queryable,
  b: { site_id: string; plan_id?: string | null; production_order_ids?: string[] | null },
  now: Date,
): Promise<MaterialCheck> {
  const tz = await siteZone(db, b.site_id);
  const today = localDay(now, tz);
  let lines: { order_id: string; quantity: string | null; need: string | null }[];
  if (b.plan_id) {
    const plan = await one<{ site_id: string; period_start: unknown }>(
      db,
      sql`SELECT site_id, period_start FROM planning.production_plan WHERE id = ${b.plan_id}`,
    );
    if (!plan || plan.site_id !== b.site_id)
      throw invalid('PLAN_NOT_FOUND', 'Production plan not found in this plant', 'plan_id');
    lines = (
      await rows<{
        production_order_id: string;
        planned_quantity: string;
        planned_start_at: unknown;
      }>(
        db,
        sql`SELECT production_order_id, planned_quantity::text, planned_start_at FROM planning.production_plan_order WHERE plan_id = ${b.plan_id}`,
      )
    ).map((l) => ({
      order_id: l.production_order_id,
      quantity: l.planned_quantity,
      need: isoOrNull(l.planned_start_at)?.slice(0, 10) ?? day(plan.period_start),
    }));
  } else if (b.production_order_ids?.length) {
    lines = b.production_order_ids.map((id) => ({ order_id: id, quantity: null, need: null }));
  } else {
    lines = (
      await rows<{ id: string }>(
        db,
        sql`SELECT id FROM planning.production_order_ref WHERE site_id = ${b.site_id} AND ${inList(sql`status`, PLANNABLE_ORDER)} LIMIT 500`,
      )
    ).map((o) => ({ order_id: o.id, quantity: null, need: null }));
  }
  const orders = await findOrders(
    db,
    lines.map((l) => l.order_id),
  );
  return materialCheck(
    db,
    b.site_id,
    lines.flatMap((l) => {
      const o = orders.get(l.order_id);
      if (!o || o.site_id !== b.site_id) return [];
      const qty = quantityToMake(o.planned_quantity, o.finished_good_quantity, l.quantity);
      return [
        {
          order: o,
          quantity: qty,
          need_date: l.need ?? dayOrNull(o.planned_start_at) ?? dayOrNull(o.planned_end_at),
        },
      ];
    }),
    today,
    now,
  );
}

interface RequestRow {
  id: string;
  site_id: string;
  request_number: string;
  item_id: string;
  quantity: string;
  uom: string;
  need_date: unknown;
  plan_id: string | null;
  production_order_ids: string[];
  notes: string | null;
  status: 'requested';
  requested_by: string;
  requested_at: unknown;
}

async function requestViews(db: Queryable, list: RequestRow[]): Promise<ProcurementRequest[]> {
  const item = await refs(
    db,
    'item_ref',
    list.map((r) => r.item_id),
  );
  return list.map((r) => ({
    ...r,
    item: item(r.item_id)!,
    quantity: new Decimal(r.quantity).toFixed(),
    need_date: dayOrNull(r.need_date),
    production_order_ids: r.production_order_ids ?? [],
    requested_at: iso(r.requested_at),
  }));
}

export async function listProcurementRequests(
  db: Queryable,
  q: { site_id?: string; plan_id?: string },
) {
  const list = await rows<RequestRow>(
    db,
    sql`SELECT id, site_id, request_number, item_id, quantity::text, uom, need_date, plan_id, production_order_ids, notes, status,
               requested_by, requested_at
        FROM planning.material_procurement_request
        WHERE ${where([q.site_id ? sql`site_id = ${q.site_id}` : null, q.plan_id ? sql`plan_id = ${q.plan_id}` : null])}
        ORDER BY requested_at DESC LIMIT 500`,
  );
  return requestViews(db, list);
}

export const RequestProcurement = defineCommand({
  type: 'planning.RequestProcurement.v1',
  permission: null,
  schema: ProcurementRequestBody,
  successStatus: 201,
  async handle(b, ctx) {
    authorize(ctx.principal, P.MATERIAL_REQUEST, b.site_id);
    await requireActiveSite(ctx.tx, b.site_id);
    const item = await one<{ id: string; code: string; base_uom: string; status: string }>(
      ctx.tx,
      sql`SELECT id, code, base_uom, status FROM planning.item_ref WHERE id = ${b.item_id}`,
    );
    if (!item) throw invalid('ITEM_NOT_FOUND', 'Item not found', 'item_id');
    if (!(Number(b.quantity) > 0))
      throw invalid('QUANTITY_INVALID', 'The quantity must be positive', 'quantity');
    if (b.plan_id) {
      const p = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM planning.production_plan WHERE id = ${b.plan_id}`,
      );
      if (!p || p.site_id !== b.site_id)
        throw invalid('PLAN_NOT_FOUND', 'Production plan not found in this plant', 'plan_id');
    }
    const orders = await findOrders(ctx.tx, b.production_order_ids);
    for (const id of b.production_order_ids) {
      if (orders.get(id)?.site_id !== b.site_id)
        throw invalid(
          'ORDER_NOT_FOUND',
          'A production order was not found in this plant',
          'production_order_ids',
        );
    }
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'procurement_request', 'MPR-');
    const quantity = new Decimal(b.quantity).toFixed();
    await ctx.tx.execute(sql`
      INSERT INTO planning.material_procurement_request (id, tenant_id, site_id, request_number, item_id, quantity, uom,
        need_date, plan_id, production_order_ids, notes, status, requested_by, requested_at)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.item_id}, ${quantity}, ${item.base_uom},
        ${b.need_date ?? null}::date, ${b.plan_id ?? null}, ${`{${b.production_order_ids.join(',')}}`}::uuid[],
        ${b.notes ?? null}, 'requested', ${ctx.principal.id}, ${ctx.now})`);
    ctx.track(
      PlanningRecord.of(
        'MaterialProcurementRequest',
        'material',
        { id, tenant_id: ctx.tenantId },
        { created: true },
      ).event(
        'procurement_requested',
        ctx.now,
        {
          request_id: id,
          request_number: number,
          site_id: b.site_id,
          item_id: b.item_id,
          item_code: item.code,
          quantity,
          uom: item.base_uom,
          need_date: b.need_date ?? null,
          plan_id: b.plan_id ?? null,
          production_order_ids: b.production_order_ids,
        },
        b.site_id,
      ),
    );
    ctx.audit({
      resourceType: 'material_procurement_request',
      resourceId: id,
      changes: { item: { from: null, to: item.code }, quantity: { from: null, to: quantity } },
    });
    return (await listProcurementRequests(ctx.tx, { site_id: b.site_id })).find(
      (r) => r.id === id,
    )!;
  },
});
