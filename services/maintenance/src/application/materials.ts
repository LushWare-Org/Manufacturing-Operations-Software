/**
 * Spare parts (plan §4.5). Maintenance plans requirements; inventory owns stock. The web makes
 * reservations and issues in inventory with reference maintenance_work_order = work order id;
 * inventory events are projected here:
 *
 * - reservation.* → material_reservation_link (status, per item required / reserved / issued /
 *   shortage) → the work order's material status, and (policy) awaiting_parts on a shortage and
 *   back when it clears;
 * - stock.issued / received / scrapped / movement_reversed → material_transaction per ledger
 *   entry, exactly once (movement id + entry key), signed quantity and ledger value.
 *
 * Maintenance never changes stock.
 */
import Decimal from 'decimal.js';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AddSparePartBody,
  MAINTENANCE_RESERVATION_REFERENCE,
  type MaterialListQuery,
  UpdateSparePartBody,
  type MaterialRequirement,
  type MaterialStatus,
  type MaterialTransaction,
  type ReservationLink,
  type SparePartsView,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, type Queryable } from '@mom/service-kit';
import { fmt, fmtOrNull } from '../domain/reliability';
import { MaintenanceRecord } from '../domain/rules';
import { iso, one, rows, uuidArray, where } from '../infrastructure/sql';
import {
  changed,
  authorize,
  checkVersion,
  conflict,
  guardedUpdate,
  itemRefs,
  loadPolicy,
  notFound,
  PERMISSIONS as P,
} from './common';
import { commandEnv, type Env } from './events';
import {
  getWorkOrderRow,
  insertRequirements,
  transitionWorkOrder,
  workOrderData,
  type WorkOrderRow,
} from './work-order-core';

const D = (v: Decimal.Value | null | undefined) => new Decimal(v ?? 0);
const PLANNABLE = new Set([
  'draft',
  'submitted',
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
]);
const CLOSED_RESERVATION = new Set(['released', 'cancelled', 'expired', 'fully_issued']);
const SHORTAGE_HOLD = 'Spare parts shortage';

interface LinkLine {
  item_id: string;
  required: string | null;
  reserved: string | null;
  issued: string | null;
  shortage: string | null;
}

interface LinkRow {
  reservation_id: string;
  work_order_id: string;
  reservation_number: string | null;
  status: string;
  lines: LinkLine[];
  has_shortage: boolean;
  updated_at: unknown;
}

interface RequirementRow {
  id: string;
  work_order_id: string;
  site_id: string;
  line_no: number;
  item_id: string;
  quantity: string;
  uom: string;
  source: 'plan' | 'manual';
  is_emergency: boolean;
  notes: string | null;
  version: number;
}

interface TransactionRow {
  id: string;
  work_order_id: string;
  wo_number?: string | null;
  machine_id?: string | null;
  movement_id: string;
  movement_number: string;
  movement_type: string;
  is_reversal: boolean;
  item_id: string;
  quantity: string;
  uom: string;
  value: string | null;
  lot_id: string | null;
  serial_numbers: string[];
  occurred_at: unknown;
  posted_at: unknown;
}

// -- material status -----------------------------------------------------------------------------
/** Recompute the work order's material status from requirements, reservations and issues. */
export async function refreshMaterialStatus(
  env: Env,
  workOrderId: string,
): Promise<MaterialStatus> {
  const reqs = await rows<{ item_id: string; quantity: string }>(
    env.tx,
    sql`SELECT item_id, quantity::text AS quantity FROM maintenance.material_requirement WHERE work_order_id = ${workOrderId}`,
  );
  const links = await rows<LinkRow>(
    env.tx,
    sql`SELECT * FROM maintenance.material_reservation_link WHERE work_order_id = ${workOrderId}`,
  );
  const issued = await rows<{ item_id: string; q: string }>(
    env.tx,
    sql`SELECT item_id, (-sum(quantity))::text AS q FROM maintenance.material_transaction
        WHERE work_order_id = ${workOrderId} GROUP BY item_id`,
  );
  const open = links.filter((l) => !CLOSED_RESERVATION.has(l.status));
  let status: MaterialStatus;
  if (open.some((l) => l.has_shortage)) status = 'shortage';
  else if (
    reqs.length > 0 &&
    reqs.every((r) => D(issued.find((i) => i.item_id === r.item_id)?.q).gte(r.quantity))
  ) {
    status = 'issued';
  } else if (open.length > 0) status = 'reserved';
  else if (issued.some((i) => D(i.q).gt(0))) status = 'issued';
  else status = reqs.length > 0 ? 'pending' : 'none';
  await env.tx.execute(sql`
    UPDATE maintenance.work_order SET material_status = ${status} WHERE id = ${workOrderId} AND material_status <> ${status}`);
  return status;
}

/** Policy: a shortage puts open work on hold for parts; the shortage clearing resumes it. */
async function followShortage(
  env: Env,
  wo: WorkOrderRow,
  status: MaterialStatus,
  reservationNumber: string | null,
) {
  const policy = await loadPolicy(env.tx);
  if (!policy.auto_await_parts) return;
  const fresh = await getWorkOrderRow(env.tx, wo.id, true);
  if (
    status === 'shortage' &&
    ['approved', 'planned', 'scheduled', 'assigned', 'in_progress'].includes(fresh.status)
  ) {
    const reason = `${SHORTAGE_HOLD}${reservationNumber ? ` (${reservationNumber})` : ''}`;
    await transitionWorkOrder(env, fresh, 'parts_short', {
      reason,
      set: [sql`hold_reason = ${reason}`],
    });
  } else if (
    status !== 'shortage' &&
    fresh.status === 'awaiting_parts' &&
    (fresh.hold_reason ?? '').startsWith(SHORTAGE_HOLD)
  ) {
    await transitionWorkOrder(env, fresh, 'parts_ready', {
      reason: 'Spare parts allocated',
      set: [sql`hold_reason = NULL`],
    });
  }
}

// -- requirements --------------------------------------------------------------------------------
async function requirementViews(
  db: Queryable,
  list: RequirementRow[],
): Promise<MaterialRequirement[]> {
  const items = await itemRefs(
    db,
    list.map((r) => r.item_id),
  );
  return list.map((r) => ({
    id: r.id,
    line_no: r.line_no,
    item: items(r.item_id),
    quantity: fmt(r.quantity),
    uom: r.uom,
    source: r.source,
    is_emergency: r.is_emergency,
    notes: r.notes,
    version: r.version,
  }));
}

async function requirementRow(db: Queryable, id: string) {
  const r = await one<RequirementRow>(
    db,
    sql`SELECT * FROM maintenance.material_requirement WHERE id = ${id} FOR UPDATE`,
  );
  if (!r) throw notFound('REQUIREMENT_NOT_FOUND', 'Spare part requirement not found');
  return r;
}

function requirePlannable(wo: WorkOrderRow) {
  if (!PLANNABLE.has(wo.status)) {
    throw conflict(
      'WORK_ORDER_NOT_ACTIVE',
      `Spare parts of a ${wo.status} work order cannot change`,
    );
  }
}

export const AddSparePart = defineCommand({
  type: 'maintenance.AddSparePart.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), body: AddSparePartBody }),
  successStatus: 201,
  async handle({ id, body }, ctx) {
    const wo = await getWorkOrderRow(ctx.tx, id, true);
    authorize(ctx.principal, P.MATERIAL_PLAN, wo.site_id);
    requirePlannable(wo);
    const existing = await one<{ id: string }>(
      ctx.tx,
      sql`SELECT id FROM maintenance.material_requirement WHERE work_order_id = ${id} AND item_id = ${body.item_id}`,
    );
    if (existing) {
      throw conflict(
        'DUPLICATE_ITEM',
        'The item is already a requirement of the work order; change its quantity instead',
      );
    }
    const env = commandEnv(ctx);
    const lines = await insertRequirements(env, wo, [{ ...body, source: 'manual' }]);
    env.sink(
      MaintenanceRecord.of('MaintenanceWorkOrder', 'materials', wo).event(
        'requested',
        ctx.now,
        {
          work_order_id: id,
          wo_number: wo.wo_number,
          site_id: wo.site_id,
          machine_id: wo.machine_id,
          lines,
        },
        wo.site_id,
      ),
    );
    await refreshMaterialStatus(env, id);
    ctx.audit({
      resourceType: 'work_order',
      resourceId: id,
      changes: changed({ spare_part_added: body.item_id }),
    });
    return sparePartsView(ctx.tx, id);
  },
});

export const UpdateSparePart = defineCommand({
  type: 'maintenance.UpdateSparePart.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), changes: UpdateSparePartBody }),
  async handle({ id, changes }, ctx) {
    const r = await requirementRow(ctx.tx, id);
    const wo = await getWorkOrderRow(ctx.tx, r.work_order_id, true);
    authorize(ctx.principal, P.MATERIAL_PLAN, wo.site_id);
    checkVersion(ctx, r.version, `Spare part line ${r.line_no}`);
    requirePlannable(wo);
    const sets = (['quantity', 'is_emergency', 'notes'] as const)
      .filter((f) => changes[f] !== undefined)
      .map((f) => sql`${sql.raw(f)} = ${changes[f] ?? null}`);
    sets.push(
      sql`version = ${r.version + 1}`,
      sql`updated_at = ${ctx.now}`,
      sql`updated_by = ${ctx.principal.id}`,
    );
    await guardedUpdate(ctx.tx, 'material_requirement', id, r.version, sql.join(sets, sql`, `));
    await refreshMaterialStatus(commandEnv(ctx), wo.id);
    ctx.audit({ resourceType: 'material_requirement', resourceId: id, changes: changed(changes) });
    return sparePartsView(ctx.tx, wo.id);
  },
});

export const RemoveSparePart = defineCommand({
  type: 'maintenance.RemoveSparePart.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const r = await requirementRow(ctx.tx, id);
    const wo = await getWorkOrderRow(ctx.tx, r.work_order_id, true);
    authorize(ctx.principal, P.MATERIAL_PLAN, wo.site_id);
    checkVersion(ctx, r.version, `Spare part line ${r.line_no}`);
    requirePlannable(wo);
    const issued = await one<{ n: number }>(
      ctx.tx,
      sql`SELECT count(*)::int AS n FROM maintenance.material_transaction WHERE work_order_id = ${wo.id} AND item_id = ${r.item_id}`,
    );
    if ((issued?.n ?? 0) > 0) {
      throw conflict(
        'PART_ALREADY_ISSUED',
        'The part was already issued to the work order; return it in inventory instead',
      );
    }
    await ctx.tx.execute(sql`DELETE FROM maintenance.material_requirement WHERE id = ${id}`);
    await refreshMaterialStatus(commandEnv(ctx), wo.id);
    ctx.audit({
      resourceType: 'material_requirement',
      resourceId: id,
      changes: changed({ removed: r.item_id }),
    });
    return sparePartsView(ctx.tx, wo.id);
  },
});

export const MATERIAL_COMMANDS = [AddSparePart, UpdateSparePart, RemoveSparePart];

// -- views ---------------------------------------------------------------------------------------
async function transactionViews(
  db: Queryable,
  list: TransactionRow[],
): Promise<MaterialTransaction[]> {
  const items = await itemRefs(
    db,
    list.map((t) => t.item_id),
  );
  return list.map((t) => ({
    id: t.id,
    work_order_id: t.work_order_id,
    wo_number: t.wo_number ?? null,
    machine_id: t.machine_id ?? null,
    movement_id: t.movement_id,
    movement_number: t.movement_number,
    movement_type: t.movement_type,
    is_reversal: t.is_reversal,
    item: items(t.item_id),
    quantity: fmt(t.quantity),
    uom: t.uom,
    value: fmtOrNull(t.value),
    lot_id: t.lot_id,
    serial_numbers: t.serial_numbers ?? [],
    occurred_at: iso(t.occurred_at),
    posted_at: iso(t.posted_at),
  }));
}

const linkView = (l: LinkRow): ReservationLink => ({
  reservation_id: l.reservation_id,
  reservation_number: l.reservation_number,
  status: l.status,
  has_shortage: l.has_shortage,
  lines: (l.lines ?? []).map((x) => ({
    item_id: x.item_id,
    required: fmtOrNull(x.required),
    reserved: fmtOrNull(x.reserved),
    issued: fmtOrNull(x.issued),
    shortage: fmtOrNull(x.shortage),
  })),
  updated_at: iso(l.updated_at),
});

export async function sparePartsView(db: Queryable, workOrderId: string): Promise<SparePartsView> {
  const wo = await getWorkOrderRow(db, workOrderId);
  const reqs = await rows<RequirementRow>(
    db,
    sql`SELECT * FROM maintenance.material_requirement WHERE work_order_id = ${workOrderId} ORDER BY line_no`,
  );
  const links = await rows<LinkRow>(
    db,
    sql`SELECT * FROM maintenance.material_reservation_link WHERE work_order_id = ${workOrderId} ORDER BY updated_at`,
  );
  const tx = await rows<TransactionRow>(
    db,
    sql`SELECT * FROM maintenance.material_transaction WHERE work_order_id = ${workOrderId} ORDER BY posted_at, id`,
  );
  const itemIds = [
    ...new Set([
      ...reqs.map((r) => r.item_id),
      ...tx.map((t) => t.item_id),
      ...links.flatMap((l) => (l.lines ?? []).map((x) => x.item_id)),
    ]),
  ];
  const items = await itemRefs(db, itemIds);
  const openLinks = links.filter((l) => !CLOSED_RESERVATION.has(l.status));
  return {
    work_order_id: workOrderId,
    material_status: wo.material_status,
    requirements: await requirementViews(db, reqs),
    reservations: links.map(linkView),
    transactions: await transactionViews(
      db,
      tx.map((t) => ({ ...t, wo_number: wo.wo_number, machine_id: wo.machine_id })),
    ),
    summary: itemIds.map((itemId) => {
      const own = tx.filter((t) => t.item_id === itemId);
      const out = own.filter((t) => D(t.quantity).isNegative());
      const back = own.filter((t) => D(t.quantity).isPositive());
      const linesOf = openLinks.flatMap((l) => (l.lines ?? []).filter((x) => x.item_id === itemId));
      const reserved = linesOf.reduce(
        (s, x) => s.plus(D(x.reserved).minus(D(x.issued))),
        new Decimal(0),
      );
      const valued = own.every((t) => t.value !== null);
      return {
        item: items(itemId),
        required: fmt(
          reqs
            .filter((r) => r.item_id === itemId)
            .reduce((s, r) => s.plus(r.quantity), new Decimal(0)),
        ),
        reserved: fmt(Decimal.max(reserved, 0)),
        issued: fmt(out.reduce((s, t) => s.minus(t.quantity), new Decimal(0))),
        returned: fmt(back.reduce((s, t) => s.plus(t.quantity), new Decimal(0))),
        consumed: fmt(own.reduce((s, t) => s.minus(t.quantity), new Decimal(0))),
        value: valued ? fmt(own.reduce((s, t) => s.minus(t.value ?? 0), new Decimal(0))) : null,
        shortage: fmt(linesOf.reduce((s, x) => s.plus(D(x.shortage)), new Decimal(0))),
      };
    }),
  };
}

export async function listMaterials(db: Queryable, q: z.output<typeof MaterialListQuery>) {
  const list = await rows<TransactionRow>(
    db,
    sql`SELECT t.*, w.wo_number, w.machine_id FROM maintenance.material_transaction t
        JOIN maintenance.work_order w ON w.id = t.work_order_id
        WHERE ${where([
          q.site_id ? sql`t.site_id = ${q.site_id}` : null,
          q.machine_id ? sql`w.machine_id = ${q.machine_id}` : null,
          q.item_id ? sql`t.item_id = ${q.item_id}` : null,
          q.from ? sql`t.posted_at >= ${q.from}::date` : null,
          q.to ? sql`t.posted_at < ${q.to}::date + 1` : null,
        ])}
        ORDER BY t.posted_at DESC, t.id LIMIT ${q.limit}`,
  );
  return { items: await transactionViews(db, list) };
}

// -- inventory events ----------------------------------------------------------------------------
const LineData = z.looseObject({
  item_id: z.uuid(),
  quantity: z.string().nullish(),
  shortage: z.string().nullish(),
});
export const ReservationEventData = z.looseObject({
  reservation_id: z.uuid(),
  reservation_number: z.string().nullish(),
  reference_type: z.string().nullish(),
  reference_id: z.string().nullish(),
  status: z.string().nullish(),
  lines: z.array(LineData).nullish(),
});
export type ReservationEventData = z.infer<typeof ReservationEventData>;

const STATUS_AFTER: Record<string, string> = {
  created: 'draft',
  allocated: 'reserved',
  released: 'released',
  cancelled: 'cancelled',
  expired: 'expired',
};

async function workOrderFor(
  env: Env,
  referenceType: string | null | undefined,
  referenceId: string | null | undefined,
) {
  if (referenceType !== MAINTENANCE_RESERVATION_REFERENCE || !referenceId) return null;
  if (!/^[0-9a-f-]{36}$/i.test(referenceId)) return null;
  return one<WorkOrderRow>(
    env.tx,
    sql`SELECT * FROM maintenance.work_order WHERE id = ${referenceId} FOR UPDATE`,
  );
}

/** Apply an inventory reservation event for a maintenance work order (plan §8.2). */
export async function applyReservationEvent(
  env: Env,
  kind: string,
  data: ReservationEventData,
  occurredAt: Date,
) {
  let link = await one<LinkRow & { site_id: string }>(
    env.tx,
    sql`SELECT * FROM maintenance.material_reservation_link WHERE reservation_id = ${data.reservation_id} FOR UPDATE`,
  );
  const wo = link
    ? await getWorkOrderRow(env.tx, link.work_order_id, true)
    : await workOrderFor(env, data.reference_type, data.reference_id);
  if (!wo) return;
  if (!link) {
    await env.tx.execute(sql`
      INSERT INTO maintenance.material_reservation_link (reservation_id, tenant_id, site_id, work_order_id,
        reservation_number, status, lines, has_shortage, last_event_at, updated_at)
      VALUES (${data.reservation_id}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${data.reservation_number ?? null},
        'draft', '[]'::jsonb, false, ${occurredAt}, ${env.now})
      ON CONFLICT (reservation_id) DO NOTHING`);
    link = (await one<LinkRow & { site_id: string }>(
      env.tx,
      sql`SELECT * FROM maintenance.material_reservation_link WHERE reservation_id = ${data.reservation_id} FOR UPDATE`,
    ))!;
  }
  const lines = new Map<string, LinkLine>((link.lines ?? []).map((l) => [l.item_id, { ...l }]));
  const line = (itemId: string) => {
    let l = lines.get(itemId);
    if (!l) {
      l = { item_id: itemId, required: null, reserved: null, issued: null, shortage: null };
      lines.set(itemId, l);
    }
    return l;
  };
  const add = (a: string | null, b: string | null | undefined) => D(a).plus(D(b)).toFixed();
  let status = link.status;
  for (const l of data.lines ?? []) {
    const x = line(l.item_id);
    if (kind === 'created') x.required = add(x.required, l.quantity);
    if (kind === 'allocated') {
      x.reserved = add(x.reserved, l.quantity);
      if (x.shortage !== null)
        x.shortage = Decimal.max(D(x.shortage).minus(D(l.quantity)), 0).toFixed();
    }
    if (kind === 'shortage_detected') x.shortage = D(l.shortage).toFixed();
    if (kind === 'issued') x.issued = add(x.issued, l.quantity);
  }
  if (STATUS_AFTER[kind]) status = STATUS_AFTER[kind]!;
  if (kind === 'shortage_detected' && status === 'draft') status = 'reserved';
  if (kind === 'issued' && data.status) status = data.status;
  const next = [...lines.values()];
  const hasShortage = !CLOSED_RESERVATION.has(status) && next.some((x) => D(x.shortage).gt(0));
  await env.tx.execute(sql`
    UPDATE maintenance.material_reservation_link SET status = ${status}, lines = ${JSON.stringify(next)}::jsonb,
      has_shortage = ${hasShortage}, reservation_number = COALESCE(reservation_number, ${data.reservation_number ?? null}),
      last_event_at = GREATEST(last_event_at, ${occurredAt}), updated_at = ${env.now}
    WHERE reservation_id = ${data.reservation_id}`);
  const materialStatus = await refreshMaterialStatus(env, wo.id);
  await followShortage(env, wo, materialStatus, data.reservation_number ?? link.reservation_number);
}

const EntryData = z.looseObject({
  item_id: z.uuid(),
  location_id: z.string().nullish(),
  lot_id: z.string().nullish(),
  quantity: z.string(),
  value: z.string().nullish(),
});
const MovementLineData = z.looseObject({
  item_id: z.uuid(),
  uom: z.string().nullish(),
  lot_id: z.string().nullish(),
  serial_numbers: z.array(z.string()).nullish(),
});
export const StockEventData = z.looseObject({
  movement_id: z.uuid(),
  movement_number: z.string(),
  movement_type: z.string(),
  is_reversal: z.boolean().nullish(),
  reference_type: z.string().nullish(),
  reference_id: z.string().nullish(),
  reservation_id: z.string().nullish(),
  occurred_at: z.string(),
  posted_at: z.string(),
  lines: z.array(MovementLineData).nullish(),
  entries: z.array(EntryData).nullish(),
});
export type StockEventData = z.infer<typeof StockEventData>;

/** Movement types that move parts to or from a work order. */
const MATERIAL_TYPES = new Set([
  'material_issue',
  'material_return',
  'production_issue',
  'scrap',
  'write_off',
]);

/** Apply an inventory stock event: one material transaction per ledger entry, exactly once. */
export async function applyStockEvent(env: Env, data: StockEventData) {
  if (!MATERIAL_TYPES.has(data.movement_type)) return;
  let wo = await workOrderFor(env, data.reference_type, data.reference_id);
  if (!wo && data.reservation_id) {
    const link = await one<{ work_order_id: string }>(
      env.tx,
      sql`SELECT work_order_id FROM maintenance.material_reservation_link WHERE reservation_id = ${data.reservation_id}`,
    );
    if (link) wo = await getWorkOrderRow(env.tx, link.work_order_id, true);
  }
  if (!wo) return;
  const uomOf = new Map((data.lines ?? []).map((l) => [l.item_id, l.uom ?? '']));
  const serialsOf = new Map<string, string[]>();
  for (const l of data.lines ?? []) {
    serialsOf.set(l.item_id, [...(serialsOf.get(l.item_id) ?? []), ...(l.serial_numbers ?? [])]);
  }
  const items = await rows<{ id: string; item_type: string; base_uom: string }>(
    env.tx,
    sql`SELECT id, item_type, base_uom FROM maintenance.item_ref
        WHERE id = ANY(${uuidArray([...new Set((data.entries ?? []).map((e) => e.item_id))])})`,
  );
  const recorded: { item_id: string; quantity: string; value: string | null }[] = [];
  for (const [i, e] of (data.entries ?? []).entries()) {
    const quantity = D(e.quantity);
    if (quantity.isZero()) continue;
    const item = items.find((x) => x.id === e.item_id);
    const inserted = await env.tx.execute(sql`
      INSERT INTO maintenance.material_transaction (id, tenant_id, site_id, work_order_id, movement_id,
        movement_line_key, movement_number, movement_type, is_reversal, item_id, item_type, quantity, uom, value, lot_id,
        serial_numbers, occurred_at, posted_at, recorded_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${wo.site_id}, ${wo.id}, ${data.movement_id}, ${`${i}:${e.item_id}:${e.location_id ?? ''}:${e.lot_id ?? ''}`},
        ${data.movement_number}, ${data.movement_type}, ${data.is_reversal ?? false}, ${e.item_id},
        ${item?.item_type ?? null}, ${quantity.toFixed()}, ${uomOf.get(e.item_id) || item?.base_uom || ''},
        ${e.value ?? null}, ${e.lot_id ?? null},
        ${`{${(serialsOf.get(e.item_id) ?? []).map((s) => `"${s.replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[],
        ${data.occurred_at}, ${data.posted_at}, ${env.now})
      ON CONFLICT (movement_id, movement_line_key) DO NOTHING`);
    if ((inserted.rowCount ?? 0) > 0)
      recorded.push({ item_id: e.item_id, quantity: quantity.toFixed(), value: e.value ?? null });
  }
  if (recorded.length === 0) return;
  env.sink(
    MaintenanceRecord.of('MaintenanceWorkOrder', 'materials', wo).event(
      'consumed',
      new Date(data.posted_at),
      {
        ...workOrderData(
          wo,
          `Parts ${data.movement_type.replace('_', ' ')} ${data.movement_number}`,
        ),
        movement_id: data.movement_id,
        movement_number: data.movement_number,
        movement_type: data.movement_type,
        lines: recorded,
      },
      wo.site_id,
    ),
  );
  await refreshMaterialStatus(env, wo.id);
}
