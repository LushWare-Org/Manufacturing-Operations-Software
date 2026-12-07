/**
 * Material reservations (plan §5.5, §5.7): soft demand per line, hard allocations on balance
 * buckets (balance.reserved), FIFO/FEFO with expiry exclusions, partial allocation, approvals with
 * separation of duties, issue against allocations through the posting engine, release and expiry.
 *
 * Concurrency: candidates are locked FOR UPDATE in id order and re-read after the lock, so two
 * requests for the last stock serialise; the CHECK reserved ≤ on_hand backs it up.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateReservationBody,
  IssueReservationBody,
  type IssueReservationResult,
  type MaterialReservation,
  type MaterialReservationDetail,
  type ReservationLine,
  type ReservationListQuery,
  type ReservationStatus,
} from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { defineCommand, decodeCursor, encodeCursor, type Queryable } from '@mom/service-kit';
import { allocate, type AllocationCandidate } from '../domain/allocation';
import { D, type Decimal, fmt, min } from '../domain/quantities';
import { InventoryRecord, RESERVATION_LIFECYCLE, reservationActions } from '../domain/rules';
import {
  csv,
  dayOrNull,
  escapeLike,
  iso,
  isoOrNull,
  one,
  rows,
  textArray,
  uuidArray,
  where,
} from '../infrastructure/sql';
import { checkCompatibility } from './catalog';
import {
  authorize,
  conflict,
  findItems,
  findLocations,
  findLots,
  getItem,
  invalid,
  itemRefs,
  loadPolicy,
  localDay,
  locationRefs,
  lotRefs,
  nextNumber,
  notFound,
  PERMISSIONS as P,
  requireActiveSite,
  requireUsableLocation,
  strategyOf,
  toBaseQuantity,
} from './common';
import { commandEnv, type Env } from './events';
import {
  afterStockChange,
  consumptionReference,
  ensureConsumptionRecord,
  getMovementRow,
  insertMovement,
  postMovement,
} from './ledger';
import { checkVersion, requireMachine, requireOrder } from './movements';
import { movementViews } from './queries';

// -- rows ----------------------------------------------------------------------------------------
export interface ReservationRow {
  id: string;
  tenant_id: string;
  site_id: string;
  reservation_number: string;
  reference_type: MaterialReservation['reference_type'];
  reference_id: string | null;
  reference_number: string | null;
  production_order_id: string | null;
  machine_id: string | null;
  warehouse_id: string | null;
  priority: number;
  required_date: unknown;
  expires_at: unknown;
  status: ReservationStatus;
  requested_by: string | null;
  decided_by: string | null;
  decided_at: unknown;
  decision_note: string | null;
  release_reason: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
  created_by: string | null;
}

interface LineRow {
  id: string;
  reservation_id: string;
  line_no: number;
  item_id: string;
  uom: string;
  required_quantity: string;
  reserved_quantity: string;
  issued_quantity: string;
  location_id: string | null;
  lot_id: string | null;
  expiry_not_before: unknown;
  compatibility_override_reason: string | null;
  version: number;
}

interface AllocationRow {
  id: string;
  reservation_line_id: string;
  balance_id: string;
  item_id: string;
  location_id: string;
  lot_id: string | null;
  allocated_quantity: string;
  open_quantity: string;
  issued_quantity: string;
  status: 'open' | 'closed';
  allocated_at: unknown;
}

export async function getReservationRow(db: Queryable, id: string, forUpdate = false) {
  const r = await one<ReservationRow>(
    db,
    sql`SELECT * FROM inventory.material_reservation WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!r) throw notFound('RESERVATION_NOT_FOUND', 'Reservation not found');
  return r;
}

const reservationLines = (db: Queryable, ids: readonly string[]) =>
  ids.length === 0
    ? Promise.resolve([] as LineRow[])
    : rows<LineRow>(
        db,
        sql`SELECT * FROM inventory.material_reservation_line WHERE reservation_id = ANY(${uuidArray([...ids])})
            ORDER BY reservation_id, line_no`,
      );

const lineAllocations = (db: Queryable, lineIds: readonly string[], openOnly = false) =>
  lineIds.length === 0
    ? Promise.resolve([] as AllocationRow[])
    : rows<AllocationRow>(
        db,
        sql`SELECT * FROM inventory.material_reservation_allocation
            WHERE reservation_line_id = ANY(${uuidArray([...lineIds])}) ${openOnly ? sql`AND status = 'open'` : sql``}
            ORDER BY allocated_at, id`,
      );

// -- views ---------------------------------------------------------------------------------------
function lineFigures(l: LineRow) {
  const required = D(l.required_quantity);
  const reserved = D(l.reserved_quantity);
  const issued = D(l.issued_quantity);
  const remaining = required.minus(issued);
  return { required, reserved, issued, remaining, shortage: remaining.minus(reserved) };
}

function summary(r: ReservationRow, lines: LineRow[]): MaterialReservation {
  const figures = lines.map(lineFigures);
  const outstanding = figures.reduce((a, f) => a.plus(f.remaining), D(0));
  const reserved = figures.reduce((a, f) => a.plus(f.reserved), D(0));
  const unallocated = figures.some((f) => f.shortage.greaterThan(0));
  return {
    id: r.id,
    site_id: r.site_id,
    reservation_number: r.reservation_number,
    reference_type: r.reference_type,
    reference_id: r.reference_id,
    reference_number: r.reference_number,
    production_order_id: r.production_order_id,
    machine_id: r.machine_id,
    warehouse_id: r.warehouse_id,
    priority: r.priority,
    required_date: dayOrNull(r.required_date),
    expires_at: isoOrNull(r.expires_at),
    status: r.status,
    allocation_status:
      !unallocated || outstanding.isZero() ? 'full' : reserved.greaterThan(0) ? 'partial' : 'none',
    requested_by: r.requested_by,
    decided_by: r.decided_by,
    decided_at: isoOrNull(r.decided_at),
    decision_note: r.decision_note,
    release_reason: r.release_reason,
    notes: r.notes,
    line_count: lines.length,
    allowed_actions: reservationActions(r.status, {
      issued: figures.some((f) => f.issued.greaterThan(0)),
      unallocated,
      open: reserved.greaterThan(0),
    }),
    version: r.version,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

export async function reservationViews(
  db: Queryable,
  list: ReservationRow[],
): Promise<MaterialReservation[]> {
  const lines = await reservationLines(
    db,
    list.map((r) => r.id),
  );
  return list.map((r) =>
    summary(
      r,
      lines.filter((l) => l.reservation_id === r.id),
    ),
  );
}

export async function reservationDetail(
  db: Queryable,
  id: string,
): Promise<MaterialReservationDetail> {
  const r = await getReservationRow(db, id);
  const lines = await reservationLines(db, [id]);
  const allocations = await lineAllocations(
    db,
    lines.map((l) => l.id),
  );
  const item = await itemRefs(
    db,
    lines.map((l) => l.item_id),
  );
  const location = await locationRefs(
    db,
    allocations.map((a) => a.location_id),
  );
  const lot = await lotRefs(
    db,
    allocations.map((a) => a.lot_id),
  );
  return {
    ...summary(r, lines),
    lines: lines.map((l): ReservationLine => {
      const f = lineFigures(l);
      return {
        id: l.id,
        line_no: l.line_no,
        item: item(l.item_id),
        uom: l.uom,
        required_quantity: fmt(f.required),
        reserved_quantity: fmt(f.reserved),
        issued_quantity: fmt(f.issued),
        remaining_quantity: fmt(f.remaining),
        shortage_quantity: fmt(f.shortage.greaterThan(0) ? f.shortage : 0),
        location_id: l.location_id,
        lot_id: l.lot_id,
        expiry_not_before: dayOrNull(l.expiry_not_before),
        compatibility_override_reason: l.compatibility_override_reason,
        allocations: allocations
          .filter((a) => a.reservation_line_id === l.id)
          .map((a) => ({
            id: a.id,
            balance_id: a.balance_id,
            location: location(a.location_id),
            lot: lot(a.lot_id),
            allocated_quantity: fmt(a.allocated_quantity),
            open_quantity: fmt(a.open_quantity),
            issued_quantity: fmt(a.issued_quantity),
            status: a.status,
            allocated_at: iso(a.allocated_at),
          })),
      };
    }),
  };
}

export async function listReservations(db: Queryable, q: z.output<typeof ReservationListQuery>) {
  const statuses = csv(q.status);
  const term = q.q ? `%${escapeLike(q.q)}%` : null;
  const after = decodeCursor(q.cursor);
  const list = await rows<ReservationRow>(
    db,
    sql`SELECT r.* FROM inventory.material_reservation r WHERE ${where([
      q.site_id ? sql`r.site_id = ${q.site_id}` : null,
      statuses.length
        ? sql`r.status IN (${sql.join(
            statuses.map((s) => sql`${s}`),
            sql`, `,
          )})`
        : null,
      q.reference_type ? sql`r.reference_type = ${q.reference_type}` : null,
      q.production_order_id ? sql`r.production_order_id = ${q.production_order_id}` : null,
      q.reference_id ? sql`r.reference_id = ${q.reference_id}` : null,
      q.item_id
        ? sql`EXISTS (SELECT 1 FROM inventory.material_reservation_line l WHERE l.reservation_id = r.id AND l.item_id = ${q.item_id})`
        : null,
      term ? sql`(r.reservation_number ILIKE ${term} OR r.reference_number ILIKE ${term})` : null,
      after ? sql`r.id < ${after}` : null,
    ])} ORDER BY r.id DESC LIMIT ${q.limit + 1}`,
  );
  const page = list.slice(0, q.limit);
  return {
    items: await reservationViews(db, page),
    next_cursor: list.length > q.limit ? encodeCursor(page[page.length - 1]!.id) : null,
  };
}

// -- allocation ----------------------------------------------------------------------------------
const record = (r: ReservationRow, created = false) =>
  InventoryRecord.of('MaterialReservation', 'reservation', r, { created });

/**
 * Allocate free available stock to every line's unallocated quantity (plan §5.5). Returns the
 * shortage per line (base units).
 */
export async function allocateReservation(env: Env, r: ReservationRow, rec: InventoryRecord) {
  const site = await requireActiveSite(env.tx, r.site_id);
  const today = localDay(env.now, site.time_zone);
  const policy = await loadPolicy(env.tx);
  const lines = await reservationLines(env.tx, [r.id]);
  const items = await findItems(
    env.tx,
    lines.map((l) => l.item_id),
  );
  const allocated: { line_id: string; item_id: string; quantity: string; picks: number }[] = [];
  const shortages: { line_id: string; item_id: string; item_code: string; shortage: string }[] = [];
  const touched = new Set<string>();
  for (const l of lines) {
    const f = lineFigures(l);
    const need = f.shortage;
    if (need.lessThanOrEqualTo(0)) continue;
    const item = items.get(l.item_id)!;
    const requiredDate = dayOrNull(r.required_date);
    const notBefore = [today, requiredDate, dayOrNull(l.expiry_not_before)]
      .filter((x): x is string => Boolean(x))
      .sort()
      .at(-1)!;
    const candidates = await rows<{
      balance_id: string;
      location_id: string;
      location_code: string;
      lot_id: string | null;
      expires_on: unknown;
      received_on: unknown;
      last_receipt_at: unknown;
      free: string;
    }>(
      env.tx,
      sql`SELECT b.id AS balance_id, b.location_id, l.full_code AS location_code, b.lot_id, lt.expires_on,
                 lt.received_on, b.last_receipt_at, (b.on_hand - b.reserved)::text AS free
          FROM inventory.inventory_balance b
          JOIN inventory.storage_location l ON l.id = b.location_id
          JOIN inventory.warehouse w ON w.id = b.warehouse_id
          LEFT JOIN inventory.inventory_lot lt ON lt.id = b.lot_id
          WHERE b.site_id = ${r.site_id} AND b.item_id = ${l.item_id} AND b.stock_status = 'available'
            AND b.on_hand > b.reserved AND l.status = 'active' AND w.status = 'active'
            AND w.warehouse_type NOT IN ('quarantine', 'scrap')
            ${r.warehouse_id ? sql`AND b.warehouse_id = ${r.warehouse_id}` : sql``}
            ${l.location_id ? sql`AND b.location_id = ${l.location_id}` : sql``}
            ${l.lot_id ? sql`AND b.lot_id = ${l.lot_id}` : sql``}
          ORDER BY b.id FOR UPDATE OF b`,
    );
    const list: AllocationCandidate[] = candidates.map((c) => ({
      balance_id: c.balance_id,
      location_id: c.location_id,
      location_code: c.location_code,
      lot_id: c.lot_id,
      expires_on: dayOrNull(c.expires_on),
      received_on: dayOrNull(c.received_on),
      last_receipt_at: isoOrNull(c.last_receipt_at),
      free: c.free,
    }));
    const { picks, shortage } = allocate(list, need, strategyOf(item, policy), {
      notExpiringBefore: notBefore,
    });
    let total = D(0);
    for (const p of picks) {
      await env.tx.execute(sql`
        UPDATE inventory.inventory_balance SET reserved = reserved + ${fmt(p.quantity)}, updated_at = ${env.now}
        WHERE id = ${p.balance_id}`);
      await env.tx.execute(sql`
        INSERT INTO inventory.material_reservation_allocation (id, tenant_id, site_id, reservation_line_id, balance_id,
          item_id, location_id, lot_id, allocated_quantity, open_quantity, issued_quantity, status, allocated_at)
        VALUES (${uuid7()}, ${env.tenantId}, ${r.site_id}, ${l.id}, ${p.balance_id}, ${l.item_id}, ${p.location_id},
          ${p.lot_id}, ${fmt(p.quantity)}, ${fmt(p.quantity)}, 0, 'open', ${env.now})`);
      total = total.plus(p.quantity);
    }
    if (total.greaterThan(0)) {
      await env.tx.execute(sql`
        UPDATE inventory.material_reservation_line SET reserved_quantity = reserved_quantity + ${fmt(total)},
          version = version + 1 WHERE id = ${l.id}`);
      allocated.push({
        line_id: l.id,
        item_id: l.item_id,
        quantity: fmt(total),
        picks: picks.length,
      });
      touched.add(l.item_id);
    }
    if (shortage.greaterThan(0)) {
      shortages.push({
        line_id: l.id,
        item_id: l.item_id,
        item_code: item.code,
        shortage: fmt(shortage),
      });
    }
  }
  if (allocated.length > 0) {
    rec.event(
      'allocated',
      env.now,
      {
        reservation_id: r.id,
        reservation_number: r.reservation_number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        lines: allocated,
      },
      r.site_id,
    );
  }
  if (shortages.length > 0) {
    rec.event(
      'shortage_detected',
      env.now,
      {
        reservation_id: r.id,
        reservation_number: r.reservation_number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        production_order_id: r.production_order_id,
        required_date: dayOrNull(r.required_date),
        lines: shortages,
      },
      r.site_id,
    );
  }
  await afterStockChange(env, r.site_id, [...touched]);
  return shortages;
}

/** Give every open allocation back to free stock. */
export async function freeAllocations(env: Env, r: ReservationRow): Promise<string[]> {
  const lines = await reservationLines(env.tx, [r.id]);
  const open = await rows<AllocationRow>(
    env.tx,
    sql`SELECT a.* FROM inventory.material_reservation_allocation a
        WHERE a.reservation_line_id = ANY(${uuidArray(lines.map((l) => l.id).concat('00000000-0000-0000-0000-000000000000'))})
          AND a.status = 'open' ORDER BY a.balance_id`,
  );
  for (const a of open) {
    await env.tx.execute(sql`
      UPDATE inventory.inventory_balance SET reserved = reserved - ${fmt(a.open_quantity)}, updated_at = ${env.now}
      WHERE id = ${a.balance_id}`);
    await env.tx.execute(sql`
      UPDATE inventory.material_reservation_allocation SET open_quantity = 0, status = 'closed', closed_at = ${env.now}
      WHERE id = ${a.id}`);
  }
  await env.tx.execute(sql`
    UPDATE inventory.material_reservation_line SET reserved_quantity = 0, version = version + 1
    WHERE reservation_id = ${r.id} AND reserved_quantity > 0`);
  const items = [...new Set(open.map((a) => a.item_id))];
  await afterStockChange(env, r.site_id, items);
  return items;
}

async function setStatus(
  env: Env,
  r: ReservationRow,
  rec: InventoryRecord,
  to: ReservationStatus,
  extra: ReturnType<typeof sql> | null = null,
) {
  // Every status change is a new version, whether or not it also recorded an event.
  const next = rec.isNew ? 1 : rec.persistedVersion + 1;
  const result = await env.tx.execute(sql`
    UPDATE inventory.material_reservation SET status = ${to}, version = ${next}, updated_at = ${env.now},
      updated_by = ${env.userId} ${extra ? sql`, ${extra}` : sql``}
    WHERE id = ${r.id} AND version = ${rec.persistedVersion}`);
  if ((result.rowCount ?? 0) !== 1 && !rec.isNew) {
    throw conflict(
      'VERSION_CONFLICT',
      'The reservation was modified concurrently; reload and retry',
    );
  }
}

/** Approval needed (policy) → pending_approval; else reserved and allocated. */
async function submit(env: Env, r: ReservationRow, rec: InventoryRecord, reason: string | null) {
  const policy = await loadPolicy(env.tx);
  if (policy.reservation_approval_types.includes(r.reference_type)) {
    const to = RESERVATION_LIFECYCLE.target(r.status, 'request_approval');
    rec.transition('submit', r.status, to, env.now, reason);
    await setStatus(env, r, rec, to);
    return;
  }
  const to = RESERVATION_LIFECYCLE.target(r.status, 'submit');
  rec.transition('submit', r.status, to, env.now, reason);
  await setStatus(env, r, rec, to);
  await allocateReservation(env, { ...r, status: to }, rec);
}

// -- commands ------------------------------------------------------------------------------------
export const CreateReservation = defineCommand({
  type: 'inventory.CreateReservation.v1',
  permission: P.RESERVATION_CREATE,
  schema: CreateReservationBody,
  successStatus: 201,
  async handle(b, ctx) {
    await requireActiveSite(ctx.tx, b.site_id);
    if (b.reference_type === 'production_order' && !b.production_order_id) {
      throw invalid(
        'REFERENCE_REQUIRED',
        'A production order reservation needs production_order_id',
        'production_order_id',
      );
    }
    let referenceNumber = b.reference_number ?? null;
    if (b.production_order_id) {
      const order = await requireOrder(ctx.tx, b.production_order_id, b.site_id);
      if (['closed', 'cancelled', 'rejected'].includes(order.status)) {
        throw invalid(
          'ORDER_NOT_OPEN',
          `Production order ${order.order_number} is ${order.status}`,
          'production_order_id',
        );
      }
      referenceNumber ??= order.order_number;
    }
    const machine = b.machine_id ? await requireMachine(ctx.tx, b.machine_id, b.site_id) : null;
    if (b.warehouse_id) {
      const w = await one<{ site_id: string }>(
        ctx.tx,
        sql`SELECT site_id FROM inventory.warehouse WHERE id = ${b.warehouse_id}`,
      );
      if (!w || w.site_id !== b.site_id)
        throw invalid('WRONG_PLANT', 'The warehouse belongs to another plant', 'warehouse_id');
    }
    const locations = await findLocations(
      ctx.tx,
      b.lines.map((l) => l.location_id ?? '').filter(Boolean),
    );
    const lots = await findLots(
      ctx.tx,
      b.lines.map((l) => l.lot_id ?? null),
    );
    const prepared = [];
    for (const [i, l] of b.lines.entries()) {
      const f = `lines.${i}`;
      const item = await getItem(ctx.tx, l.item_id, `${f}.item_id`);
      const qty = await toBaseQuantity(ctx.tx, item, String(l.quantity), l.uom, `${f}.quantity`);
      if (l.location_id)
        requireUsableLocation(locations.get(l.location_id), b.site_id, `${f}.location_id`);
      if (l.lot_id) {
        const lot = lots.get(l.lot_id);
        if (!lot || lot.item_id !== item.id)
          throw invalid('LOT_ITEM_MISMATCH', 'The lot belongs to another item', `${f}.lot_id`);
      }
      if (machine)
        await checkCompatibility(
          ctx.tx,
          item,
          machine,
          l.compatibility_override_reason,
          `${f}.item_id`,
        );
      prepared.push({ l, item, qty });
    }
    const id = uuid7();
    const number = await nextNumber(ctx.tx, ctx.tenantId, 'reservation', 'RS-');
    await ctx.tx.execute(sql`
      INSERT INTO inventory.material_reservation (id, tenant_id, site_id, reservation_number, reference_type, reference_id,
        reference_number, production_order_id, machine_id, warehouse_id, priority, required_date, expires_at, status,
        requested_by, notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${ctx.tenantId}, ${b.site_id}, ${number}, ${b.reference_type},
        ${b.reference_id ?? b.production_order_id ?? null}, ${referenceNumber}, ${b.production_order_id ?? null},
        ${b.machine_id ?? null}, ${b.warehouse_id ?? null}, ${b.priority}, ${b.required_date ?? null},
        ${b.expires_at ?? null}, 'draft', ${ctx.principal.id}, ${b.notes ?? null}, 1, ${ctx.now}, ${ctx.now},
        ${ctx.principal.id}, ${ctx.principal.id})`);
    for (const [i, p] of prepared.entries()) {
      await ctx.tx.execute(sql`
        INSERT INTO inventory.material_reservation_line (id, tenant_id, site_id, reservation_id, line_no, item_id, uom,
          required_quantity, location_id, lot_id, expiry_not_before, compatibility_override_reason, version)
        VALUES (${uuid7()}, ${ctx.tenantId}, ${b.site_id}, ${id}, ${i + 1}, ${p.item.id}, ${p.item.base_uom},
          ${fmt(p.qty.base)}, ${p.l.location_id ?? null}, ${p.l.lot_id ?? null}, ${p.l.expiry_not_before ?? null},
          ${p.l.compatibility_override_reason?.trim() || null}, 1)`);
    }
    const env = commandEnv(ctx);
    const r = await getReservationRow(ctx.tx, id, true);
    const rec = record(r, true);
    rec.event(
      'created',
      ctx.now,
      {
        reservation_id: id,
        reservation_number: number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        reference_number: referenceNumber,
        production_order_id: r.production_order_id,
        machine_id: r.machine_id,
        required_date: b.required_date ?? null,
        lines: prepared.map((p) => ({
          item_id: p.item.id,
          item_code: p.item.code,
          quantity: fmt(p.qty.base),
          uom: p.item.base_uom,
        })),
      },
      b.site_id,
    );
    rec.transition('create', null, 'draft', ctx.now);
    // A reservation for an order or a maintenance job starts its consumption plan.
    const ref = consumptionReference(r);
    if (ref) {
      const cr = await ensureConsumptionRecord(env, b.site_id, ref);
      for (const p of prepared) {
        await ctx.tx.execute(sql`
          INSERT INTO inventory.consumption_plan_line (id, tenant_id, site_id, record_id, item_id, planned_quantity, uom,
            source, updated_at)
          VALUES (${uuid7()}, ${ctx.tenantId}, ${b.site_id}, ${cr.id}, ${p.item.id}, ${fmt(p.qty.base)}, ${p.item.base_uom},
            'reservation', ${ctx.now})
          ON CONFLICT ON CONSTRAINT uq_consumption_plan_line_item DO UPDATE
            SET planned_quantity = inventory.consumption_plan_line.planned_quantity + EXCLUDED.planned_quantity,
                updated_at = EXCLUDED.updated_at
            WHERE inventory.consumption_plan_line.source = 'reservation'`);
      }
    }
    if (b.submit) await submit(env, r, rec, null);
    ctx.track(rec);
    ctx.audit({ resourceType: 'material_reservation', resourceId: id });
    return reservationDetail(ctx.tx, id);
  },
});

type Action = 'submit' | 'approve' | 'reject' | 'allocate' | 'release' | 'cancel';
const ACTION_PERMISSION: Record<Action, string> = {
  submit: P.RESERVATION_CREATE,
  approve: P.RESERVATION_APPROVE,
  reject: P.RESERVATION_APPROVE,
  allocate: P.RESERVATION_CREATE,
  release: P.RESERVATION_RELEASE,
  cancel: P.RESERVATION_CREATE,
};

export const ReservationAction = defineCommand({
  type: 'inventory.ReservationAction.v1',
  permission: null,
  schema: z.object({
    id: z.uuid(),
    action: z.enum(['submit', 'approve', 'reject', 'allocate', 'release', 'cancel']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle({ id, action, reason }, ctx) {
    const r = await getReservationRow(ctx.tx, id, true);
    authorize(ctx.principal, ACTION_PERMISSION[action], r.site_id);
    checkVersion(ctx, r.version, `Reservation ${r.reservation_number}`);
    const env = commandEnv(ctx);
    const rec = record(r);
    const note = reason?.trim() || null;
    switch (action) {
      case 'submit':
        await submit(env, r, rec, note);
        break;
      case 'approve':
      case 'reject': {
        if (r.requested_by === ctx.principal.id || r.created_by === ctx.principal.id) {
          throw conflict(
            'SELF_APPROVAL',
            'A reservation cannot be decided by the person who requested it',
          );
        }
        const to = RESERVATION_LIFECYCLE.target(r.status, action);
        if (action === 'reject' && !note)
          throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
        rec.transition(action, r.status, to, ctx.now, note);
        await setStatus(
          env,
          r,
          rec,
          to,
          sql`decided_by = ${ctx.principal.id}, decided_at = ${ctx.now}, decision_note = ${note}`,
        );
        if (action === 'approve') await allocateReservation(env, { ...r, status: to }, rec);
        else
          rec.event(
            'cancelled',
            ctx.now,
            {
              reservation_id: id,
              reservation_number: r.reservation_number,
              reference_type: r.reference_type,
              reference_id: r.reference_id,
              reason: note,
            },
            r.site_id,
          );
        break;
      }
      case 'allocate': {
        if (r.status !== 'reserved' && r.status !== 'partially_issued') {
          throw conflict('INVALID_STATE_TRANSITION', `Cannot allocate a ${r.status} reservation`);
        }
        await allocateReservation(env, r, rec);
        await ctx.tx.execute(sql`
          UPDATE inventory.material_reservation SET version = version + 1, updated_at = ${ctx.now} WHERE id = ${id}`);
        break;
      }
      case 'release':
      case 'cancel': {
        const to = RESERVATION_LIFECYCLE.target(r.status, action);
        if (action === 'cancel') {
          const issued = await one(
            ctx.tx,
            sql`SELECT 1 FROM inventory.material_reservation_line WHERE reservation_id = ${id} AND issued_quantity > 0`,
          );
          if (issued)
            throw conflict(
              'RESERVATION_ISSUED',
              'Material was already issued; release the rest instead',
            );
        }
        if (action === 'release' && !note)
          throw invalid('REASON_REQUIRED', 'A reason is required', 'reason');
        await freeAllocations(env, r);
        rec.transition(action, r.status, to, ctx.now, note);
        rec.event(
          action === 'release' ? 'released' : 'cancelled',
          ctx.now,
          {
            reservation_id: id,
            reservation_number: r.reservation_number,
            reference_type: r.reference_type,
            reference_id: r.reference_id,
            production_order_id: r.production_order_id,
            reason: note,
          },
          r.site_id,
        );
        await setStatus(
          env,
          r,
          rec,
          to,
          action === 'release' ? sql`release_reason = ${note}` : null,
        );
        break;
      }
    }
    ctx.track(rec);
    ctx.audit({ resourceType: 'material_reservation', resourceId: id });
    return reservationDetail(ctx.tx, id);
  },
});

/** Issue reserved material (plan §5.7): consumes allocations in allocation order. */
export const IssueReservation = defineCommand({
  type: 'inventory.IssueReservation.v1',
  permission: null,
  schema: IssueReservationBody.extend({ id: z.uuid() }),
  async handle(b, ctx): Promise<IssueReservationResult> {
    const r = await getReservationRow(ctx.tx, b.id, true);
    authorize(ctx.principal, P.RESERVATION_ISSUE, r.site_id);
    checkVersion(ctx, r.version, `Reservation ${r.reservation_number}`);
    if (r.status !== 'reserved' && r.status !== 'partially_issued') {
      throw conflict('INVALID_STATE_TRANSITION', `Cannot issue against a ${r.status} reservation`);
    }
    const env = commandEnv(ctx);
    const lines = await reservationLines(ctx.tx, [r.id]);
    const items = await findItems(
      ctx.tx,
      lines.map((l) => l.item_id),
    );
    const allocations = await lineAllocations(
      ctx.tx,
      lines.map((l) => l.id),
      true,
    );
    const movementLines = [];
    const perLine = new Map<string, Decimal>();
    for (const [i, input] of b.lines.entries()) {
      const f = `lines.${i}`;
      const line = lines.find((l) => l.id === input.reservation_line_id);
      if (!line)
        throw invalid(
          'LINE_NOT_FOUND',
          'The line does not belong to this reservation',
          `${f}.reservation_line_id`,
        );
      const item = items.get(line.item_id)!;
      const qty = await toBaseQuantity(
        ctx.tx,
        item,
        String(input.quantity),
        input.uom,
        `${f}.quantity`,
      );
      const already = perLine.get(line.id) ?? D(0);
      const open = D(line.reserved_quantity).minus(already);
      if (qty.base.greaterThan(open)) {
        throw conflict(
          'ISSUE_EXCEEDS_RESERVATION',
          `Line ${line.line_no}: ${fmt(qty.base)} ${item.base_uom} exceeds the open reserved quantity ${fmt(open)}`,
          { reservation_line_id: line.id, open: fmt(open), requested: fmt(qty.base) },
        );
      }
      perLine.set(line.id, already.plus(qty.base));
      const serials = input.serial_numbers ?? [];
      let serialRows: {
        serial_number: string;
        location_id: string | null;
        lot_id: string | null;
      }[] = [];
      if (item.tracking === 'serial') {
        if (!qty.base.equals(serials.length)) {
          throw invalid(
            'SERIAL_COUNT_MISMATCH',
            `Give ${fmt(qty.base)} serial numbers`,
            `${f}.serial_numbers`,
          );
        }
        serialRows = await rows(
          ctx.tx,
          sql`SELECT serial_number, location_id, lot_id FROM inventory.serial_number
              WHERE item_id = ${item.id} AND serial_number = ANY(${textArray(serials)}) AND status = 'in_stock'`,
        );
      }
      let remaining = qty.base;
      for (const a of allocations.filter((x) => x.reservation_line_id === line.id)) {
        if (remaining.lessThanOrEqualTo(0)) break;
        const free = D(a.open_quantity);
        if (free.lessThanOrEqualTo(0)) continue;
        let take = min(free, remaining);
        let picked: string[] = [];
        if (item.tracking === 'serial') {
          picked = serialRows
            .filter((s) => s.location_id === a.location_id && s.lot_id === a.lot_id)
            .map((s) => s.serial_number)
            .slice(0, take.toNumber());
          serialRows = serialRows.filter((s) => !picked.includes(s.serial_number));
          take = D(picked.length);
          if (take.isZero()) continue;
        }
        a.open_quantity = fmt(free.minus(take));
        await ctx.tx.execute(sql`
          UPDATE inventory.inventory_balance SET reserved = reserved - ${fmt(take)}, updated_at = ${ctx.now}
          WHERE id = ${a.balance_id}`);
        await ctx.tx.execute(sql`
          UPDATE inventory.material_reservation_allocation SET open_quantity = open_quantity - ${fmt(take)},
            issued_quantity = issued_quantity + ${fmt(take)},
            status = CASE WHEN open_quantity - ${fmt(take)} = 0 THEN 'closed' ELSE 'open' END,
            closed_at = CASE WHEN open_quantity - ${fmt(take)} = 0 THEN ${ctx.now}::timestamptz ELSE NULL END
          WHERE id = ${a.id}`);
        movementLines.push({
          item_id: item.id,
          quantity: fmt(take),
          uom: item.base_uom,
          conversion_factor: '1',
          base_quantity: fmt(take),
          base_uom: item.base_uom,
          from_location_id: a.location_id,
          from_status: 'available' as const,
          lot_id: a.lot_id,
          serial_numbers: picked,
          reservation_line_id: line.id,
        });
        remaining = remaining.minus(take);
      }
      if (remaining.greaterThan(0)) {
        throw conflict(
          item.tracking === 'serial' ? 'SERIAL_NOT_IN_STOCK' : 'ISSUE_EXCEEDS_RESERVATION',
          item.tracking === 'serial'
            ? 'Some serial numbers are not in the reserved locations'
            : `Line ${line.line_no}: the allocations do not cover ${fmt(qty.base)}`,
        );
      }
      await ctx.tx.execute(sql`
        UPDATE inventory.material_reservation_line SET reserved_quantity = reserved_quantity - ${fmt(qty.base)},
          issued_quantity = issued_quantity + ${fmt(qty.base)}, version = version + 1
        WHERE id = ${line.id}`);
    }
    const movementId = await insertMovement(
      env,
      {
        site_id: r.site_id,
        movement_type: r.production_order_id ? 'production_issue' : 'material_issue',
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        reference_number: r.reference_number,
        production_order_id: r.production_order_id,
        reservation_id: r.id,
        machine_id: r.machine_id,
        occurred_at: b.occurred_at ? new Date(b.occurred_at) : ctx.now,
        notes: b.notes ?? null,
      },
      movementLines,
    );
    await postMovement(env, movementId, { created: true });
    const after = await reservationLines(ctx.tx, [r.id]);
    const complete = after.every((l) =>
      D(l.issued_quantity).greaterThanOrEqualTo(D(l.required_quantity)),
    );
    const rec = record(r);
    const to: ReservationStatus = complete ? 'fully_issued' : 'partially_issued';
    rec.transition(complete ? 'complete' : 'issue', r.status, to, ctx.now);
    const mv = await getMovementRow(env, movementId);
    rec.event(
      'issued',
      ctx.now,
      {
        reservation_id: r.id,
        reservation_number: r.reservation_number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        production_order_id: r.production_order_id,
        movement_id: movementId,
        movement_number: mv.movement_number,
        status: to,
        lines: [...perLine.entries()].map(([lineId, q]) => ({
          reservation_line_id: lineId,
          item_id: lines.find((l) => l.id === lineId)!.item_id,
          quantity: fmt(q),
        })),
      },
      r.site_id,
    );
    await setStatus(env, r, rec, to);
    ctx.track(rec);
    ctx.audit({ resourceType: 'material_reservation', resourceId: r.id });
    return {
      reservation: await reservationDetail(ctx.tx, r.id),
      movement: (await movementViews(ctx.tx, [mv]))[0]!,
    };
  },
});

/** Release (or cancel when nothing was issued yet) every open reservation of an order. */
export async function releaseOrderReservations(
  env: Env,
  orderId: string,
  reason: string,
): Promise<number> {
  const list = await rows<ReservationRow>(
    env.tx,
    sql`SELECT * FROM inventory.material_reservation WHERE production_order_id = ${orderId}
          AND status IN ('draft', 'pending_approval', 'reserved', 'partially_issued') ORDER BY id FOR UPDATE`,
  );
  for (const r of list) {
    const rec = record(r);
    await freeAllocations(env, r);
    const to: ReservationStatus = r.status === 'partially_issued' ? 'released' : 'cancelled';
    rec.transition(to === 'released' ? 'release' : 'cancel', r.status, to, env.now, reason);
    rec.event(
      to === 'released' ? 'released' : 'cancelled',
      env.now,
      {
        reservation_id: r.id,
        reservation_number: r.reservation_number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        production_order_id: orderId,
        reason,
      },
      r.site_id,
    );
    await setStatus(env, r, rec, to, to === 'released' ? sql`release_reason = ${reason}` : null);
    env.sink(rec);
  }
  return list.length;
}

/** Expire reservations whose `expires_at` passed (maintenance job). */
export async function expireReservations(env: Env): Promise<number> {
  const list = await rows<ReservationRow>(
    env.tx,
    sql`SELECT * FROM inventory.material_reservation WHERE status IN ('reserved', 'partially_issued')
          AND expires_at IS NOT NULL AND expires_at < ${env.now} ORDER BY id FOR UPDATE SKIP LOCKED`,
  );
  for (const r of list) {
    const rec = record(r);
    await freeAllocations(env, r);
    const to = RESERVATION_LIFECYCLE.target(r.status, 'expire');
    rec.transition('expire', r.status, to, env.now, 'expires_at passed');
    rec.event(
      'expired',
      env.now,
      {
        reservation_id: r.id,
        reservation_number: r.reservation_number,
        reference_type: r.reference_type,
        reference_id: r.reference_id,
        production_order_id: r.production_order_id,
        expires_at: isoOrNull(r.expires_at),
      },
      r.site_id,
    );
    await setStatus(env, r, rec, to);
    env.sink(rec);
  }
  return list.length;
}

export const RESERVATION_COMMANDS = [CreateReservation, ReservationAction, IssueReservation];
