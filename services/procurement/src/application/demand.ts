/**
 * Demand signals (plan §4.2, §8): inventory's reorder alerts and reservation shortages become open
 * demand signals (one per source key; repeated alerts count occurrences, one open reorder signal
 * per plant and item). Planners convert signals into a draft requisition or dismiss them with a
 * reason; with `auto_requisition_from_signals` a draft requisition is created automatically.
 * Purchase orders are never created automatically.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ConvertSignalsBody,
  type DemandSignalQuery,
  DismissSignalBody,
  type DemandSignal,
  type DemandSource,
  type DemandStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Principal, type Queryable } from '@mom/service-kit';
import { D, fmtNum } from '../domain/money';
import { dayOrNull, iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  authorize,
  checkVersion,
  conflict,
  defaultCategory,
  findItems,
  invalid,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
  reasonRequired,
  requireActiveSite,
  requireDepartment,
  employeeOfUser,
  lineUnit,
  OWN_UNIT,
} from './common';
import { commandEnv, type Env } from './events';
import { insertRequisition, type PreparedLine } from './requisitions';

interface SignalRow {
  id: string;
  site_id: string;
  source_type: DemandSource;
  source_key: string;
  item_id: string;
  quantity: string;
  uom: string;
  needed_by: unknown;
  reference_type: string | null;
  reference_id: string | null;
  reference_number: string | null;
  status: DemandStatus;
  requisition_id: string | null;
  requisition_line_id: string | null;
  data: Record<string, unknown>;
  occurrences: number;
  first_seen_at: unknown;
  last_seen_at: unknown;
  version: number;
}
const COLUMNS =
  sql.raw(`id, site_id, source_type, source_key, item_id, quantity::text, uom, needed_by::text,
  reference_type, reference_id, reference_number, status, requisition_id, requisition_line_id, data, occurrences,
  first_seen_at, last_seen_at, version`);

async function views(db: Queryable, list: SignalRow[]): Promise<DemandSignal[]> {
  const items = await findItems(
    db,
    list.map((s) => s.item_id),
  );
  const reqIds = [
    ...new Set(list.map((s) => s.requisition_id).filter((x): x is string => Boolean(x))),
  ];
  const reqs = reqIds.length
    ? await rows<{ id: string; requisition_number: string }>(
        db,
        sql`SELECT id, requisition_number FROM procurement.requisition WHERE id = ANY(${uuidArray(reqIds)})`,
      )
    : [];
  const reqMap = new Map(reqs.map((r) => [r.id, r.requisition_number]));
  return list.map((s) => {
    const i = items.get(s.item_id);
    return {
      id: s.id,
      site_id: s.site_id,
      source_type: s.source_type,
      item: i
        ? { id: i.id, code: i.code, name: i.name }
        : { id: s.item_id, code: '?', name: '(unknown)' },
      quantity: fmtNum(s.quantity),
      uom: s.uom,
      needed_by: dayOrNull(s.needed_by),
      reference_type: s.reference_type,
      reference_id: s.reference_id,
      reference_number: s.reference_number,
      status: s.status,
      requisition_id: s.requisition_id,
      requisition_number: s.requisition_id ? (reqMap.get(s.requisition_id) ?? null) : null,
      occurrences: s.occurrences,
      first_seen_at: iso(s.first_seen_at),
      last_seen_at: iso(s.last_seen_at),
      data: s.data ?? {},
      version: s.version,
    };
  });
}

export async function listSignals(
  db: Queryable,
  principal: Principal,
  q: z.output<typeof DemandSignalQuery>,
) {
  const sites = principal.sitesWith(P.REQUISITION_READ);
  const list = await rows<SignalRow>(
    db,
    sql`SELECT ${COLUMNS} FROM procurement.demand_signal
        WHERE ${where([
          sites === null ? null : sql`site_id = ANY(${uuidArray([...sites])})`,
          q.site_id ? sql`site_id = ${q.site_id}` : null,
          sql`status = ${q.status ?? 'open'}`,
          q.source_type ? sql`source_type = ${q.source_type}` : null,
          q.item_id ? sql`item_id = ${q.item_id}` : null,
          q.cursor ? sql`id < ${q.cursor}` : null,
        ])}
        ORDER BY id DESC LIMIT ${q.limit + 1}`,
  );
  const more = list.length > q.limit;
  const page = list.slice(0, q.limit);
  return { items: await views(db, page), next_cursor: more ? (page.at(-1)?.id ?? null) : null };
}

// -- intake from inventory events ----------------------------------------------------------------
export interface SignalInput {
  site_id: string;
  source_type: DemandSource;
  source_key: string;
  item_id: string;
  quantity: string;
  uom: string | null;
  needed_by: string | null;
  reference_type: string | null;
  reference_id: string | null;
  reference_number: string | null;
  data: Record<string, unknown>;
}

/** Upsert of a signal; returns it when it was newly created (and still open). */
export async function recordSignal(env: Env, s: SignalInput): Promise<string | null> {
  const site = await one(env.tx, sql`SELECT id FROM procurement.site_ref WHERE id = ${s.site_id}`);
  if (!site) return null;
  const item = (await findItems(env.tx, [s.item_id])).get(s.item_id);
  const uom = s.uom ?? item?.base_uom ?? 'EA';
  if (s.source_type === 'inventory_reorder') {
    // One open reorder signal per plant and item: a repeated alert refreshes it.
    const open = await one<{ id: string }>(
      env.tx,
      sql`SELECT id FROM procurement.demand_signal WHERE site_id = ${s.site_id} AND item_id = ${s.item_id}
          AND status = 'open' AND source_type = 'inventory_reorder' FOR UPDATE`,
    );
    if (open) {
      await env.tx.execute(sql`
        UPDATE procurement.demand_signal SET quantity = ${s.quantity}, occurrences = occurrences + 1,
          last_seen_at = ${env.now}, data = ${JSON.stringify(s.data)}::jsonb, version = version + 1
        WHERE id = ${open.id}`);
      return null;
    }
  }
  const id = uuid7();
  const r = await env.tx.execute(sql`
    INSERT INTO procurement.demand_signal (id, tenant_id, site_id, source_type, source_key, item_id, quantity, uom,
      needed_by, reference_type, reference_id, reference_number, status, data, occurrences, first_seen_at,
      last_seen_at, version)
    VALUES (${id}, ${env.tenantId}, ${s.site_id}, ${s.source_type}, ${s.source_key}, ${s.item_id}, ${s.quantity},
      ${uom}, ${s.needed_by}, ${s.reference_type}, ${s.reference_id}, ${s.reference_number}, 'open',
      ${JSON.stringify(s.data)}::jsonb, 1, ${env.now}, ${env.now}, 1)
    ON CONFLICT (tenant_id, source_key) DO UPDATE SET
      quantity = CASE WHEN procurement.demand_signal.status = 'open' THEN EXCLUDED.quantity
        ELSE procurement.demand_signal.quantity END,
      occurrences = procurement.demand_signal.occurrences + 1, last_seen_at = EXCLUDED.last_seen_at,
      version = procurement.demand_signal.version + 1
    RETURNING (xmax = 0) AS inserted`);
  const inserted = Boolean((r.rows[0] as { inserted?: boolean } | undefined)?.inserted);
  if (!inserted) return null;
  const policy = await loadPolicy(env.tx);
  if (policy.auto_requisition_from_signals) {
    await convert(env, s.site_id, [id], {
      title: `Replenishment: ${item?.code ?? 'item'}`,
      department_id: null,
      priority: s.source_type === 'inventory_reorder' ? 'normal' : 'high',
    });
  }
  return id;
}

const SHORTAGE_SOURCE: Record<string, DemandSource> = {
  production_order: 'production_shortage',
  maintenance_work_order: 'maintenance_shortage',
};

export async function onBelowReorder(env: Env, siteId: string | null, d: Record<string, unknown>) {
  const site = (d.site_id as string) ?? siteId;
  const itemId = d.item_id as string | undefined;
  if (!site || !itemId) return;
  const qty = D((d.suggested_quantity as string) ?? '0');
  if (!qty.greaterThan(0)) return;
  await recordSignal(env, {
    site_id: site,
    source_type: 'inventory_reorder',
    source_key: `reorder:${site}:${itemId}:${env.now.toISOString()}`,
    item_id: itemId,
    quantity: qty.toFixed(),
    uom: (d.uom as string) ?? null,
    needed_by: null,
    reference_type: null,
    reference_id: null,
    reference_number: null,
    data: {
      available: d.available ?? null,
      reorder_point: d.reorder_point ?? null,
      item_code: d.item_code ?? null,
    },
  });
}

export async function onShortage(env: Env, siteId: string | null, d: Record<string, unknown>) {
  if (!siteId) return;
  const lines =
    (d.lines as { item_id: string; shortage: string; item_code?: string; line_id?: string }[]) ??
    [];
  const refType = (d.reference_type as string) ?? null;
  for (const l of lines) {
    if (!l.item_id || !D(l.shortage ?? '0').greaterThan(0)) continue;
    await recordSignal(env, {
      site_id: siteId,
      source_type: (refType && SHORTAGE_SOURCE[refType]) || 'other_shortage',
      source_key: `shortage:${d.reservation_id as string}:${l.item_id}`,
      item_id: l.item_id,
      quantity: D(l.shortage).toFixed(),
      uom: null,
      needed_by: (d.required_date as string) ?? null,
      reference_type: refType,
      reference_id: (d.reference_id as string) ?? null,
      reference_number: (d.reservation_number as string) ?? null,
      data: { reservation_id: d.reservation_id ?? null, item_code: l.item_code ?? null },
    });
  }
}

// -- conversion and dismissal --------------------------------------------------------------------
const REQ_SOURCE: Record<
  DemandSource,
  'inventory_reorder' | 'production_shortage' | 'maintenance_shortage' | 'operational_request'
> = {
  inventory_reorder: 'inventory_reorder',
  production_shortage: 'production_shortage',
  maintenance_shortage: 'maintenance_shortage',
  other_shortage: 'operational_request',
};

async function convert(
  env: Env,
  siteId: string,
  signalIds: readonly string[],
  head: {
    title: string | null;
    department_id: string | null;
    priority: 'low' | 'normal' | 'high' | 'urgent';
  },
) {
  const list = await rows<SignalRow>(
    env.tx,
    sql`SELECT ${COLUMNS} FROM procurement.demand_signal WHERE id = ANY(${uuidArray(signalIds)}) FOR UPDATE`,
  );
  if (list.length !== new Set(signalIds).size)
    throw invalid('SIGNAL_NOT_FOUND', 'A demand signal was not found', 'signal_ids');
  for (const s of list) {
    if (s.site_id !== siteId)
      throw invalid('MIXED_PLANTS', 'All signals must belong to one plant', 'signal_ids');
    if (s.status !== 'open') throw conflict('SIGNAL_NOT_OPEN', `A signal is already ${s.status}`);
  }
  const policy = await loadPolicy(env.tx);
  const items = await findItems(
    env.tx,
    list.map((s) => s.item_id),
  );
  const lines: PreparedLine[] = [];
  for (const s of list) {
    const item = items.get(s.item_id);
    lines.push({
      item_id: s.item_id,
      description: null,
      category_id: await defaultCategory(env.tx, item?.item_type ?? null),
      quantity: D(s.quantity).toFixed(),
      uom: s.uom,
      ...(item
        ? await lineUnit(env.tx, item, s.uom, D(s.quantity).toFixed(), 'signal_ids')
        : OWN_UNIT),
      needed_by: dayOrNull(s.needed_by),
      preferred_supplier_id: null,
      specification: null,
      estimated_unit_price: null,
      currency_code: policy.base_currency,
      estimated_amount: null,
      notes: null,
      source_type: s.source_type,
      source_reference_id: s.reference_id,
      source_reference_number: s.reference_number,
      demand_signal_id: s.id,
    });
  }
  const sources = new Set(list.map((s) => REQ_SOURCE[s.source_type]));
  const neededBy =
    lines
      .map((l) => l.needed_by)
      .filter((x): x is string => Boolean(x))
      .sort()[0] ?? null;
  const req = await insertRequisition(
    env,
    {
      site_id: siteId,
      title: head.title ?? `Replenishment (${list.length} item${list.length === 1 ? '' : 's'})`,
      requisition_type: 'standard',
      priority: head.priority,
      source_type: sources.size === 1 ? [...sources][0]! : 'operational_request',
      source_reference: list.length === 1 ? list[0]!.reference_number : null,
      department_id: head.department_id,
      requester_employee_id: env.userId
        ? ((await employeeOfUser(env.tx, env.userId))?.id ?? null)
        : null,
      needed_by: neededBy,
      justification: 'Created from demand signals',
      emergency_justification: null,
      currency_code: policy.base_currency,
      attributes: {},
    },
    lines,
  );
  await env.tx.execute(sql`
    UPDATE procurement.demand_signal s SET status = 'converted', requisition_id = ${req.id},
      requisition_line_id = l.id, resolved_at = ${env.now}, resolved_by = ${env.userId}, version = s.version + 1
    FROM procurement.requisition_line l
    WHERE l.requisition_id = ${req.id} AND l.demand_signal_id = s.id`);
  return req;
}

export const ConvertSignals = defineCommand({
  type: 'procurement.ConvertSignals.v1',
  permission: null,
  schema: ConvertSignalsBody,
  successStatus: 201,
  async handle(b, ctx) {
    const first = await one<{ site_id: string }>(
      ctx.tx,
      sql`SELECT site_id FROM procurement.demand_signal WHERE id = ${b.signal_ids[0]!}`,
    );
    if (!first) throw invalid('SIGNAL_NOT_FOUND', 'A demand signal was not found', 'signal_ids');
    authorize(ctx.principal, P.REQUISITION_CREATE, first.site_id);
    await requireActiveSite(ctx.tx, first.site_id);
    await requireDepartment(ctx.tx, b.department_id, 'department_id');
    const req = await convert(commandEnv(ctx), first.site_id, b.signal_ids, {
      title: b.title ?? null,
      department_id: b.department_id ?? null,
      priority: b.priority,
    });
    ctx.audit({
      resourceType: 'demand_signal',
      resourceId: req.id,
      changes: { converted: { from: null, to: b.signal_ids.join(',') } },
    });
    return { requisition_id: req.id, requisition_number: req.requisition_number };
  },
});

export const DismissSignal = defineCommand({
  type: 'procurement.DismissSignal.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }).extend(DismissSignalBody.shape),
  async handle({ id, reason }, ctx) {
    const s = await one<SignalRow>(
      ctx.tx,
      sql`SELECT ${COLUMNS} FROM procurement.demand_signal WHERE id = ${id} FOR UPDATE`,
    );
    if (!s) throw notFound('SIGNAL_NOT_FOUND', 'Demand signal not found');
    authorize(ctx.principal, P.REQUISITION_MANAGE, s.site_id);
    checkVersion(ctx, s.version, 'The demand signal');
    if (s.status !== 'open') throw conflict('SIGNAL_NOT_OPEN', `The signal is already ${s.status}`);
    const why = reasonRequired(reason);
    await ctx.tx.execute(sql`
      UPDATE procurement.demand_signal SET status = 'dismissed', resolved_at = ${ctx.now}, resolved_by = ${ctx.principal.id},
        resolution_reason = ${why}, version = version + 1 WHERE id = ${id}`);
    ctx.audit({
      resourceType: 'demand_signal',
      resourceId: id,
      changes: { status: { from: 'open', to: 'dismissed' } },
    });
    const after = await one<SignalRow>(
      ctx.tx,
      sql`SELECT ${COLUMNS} FROM procurement.demand_signal WHERE id = ${id}`,
    );
    return (await views(ctx.tx, [after!]))[0]!;
  },
});
