/**
 * The posting engine (plan §5.3, §5.4): the only writer of ledger entries, balances, valuation
 * and serial state. Every stock change — movements, reservation issues, adjustments, the expiry
 * job — goes through `postMovement` / `reverseMovement` inside the caller's transaction.
 *
 * Concurrency: balance buckets are locked (upsert … DO UPDATE) in a deterministic key order and
 * free stock is checked on the locked rows; the database CHECKs (on_hand ≥ 0, reserved ≤ on_hand)
 * are the last line of defence. Auto-picked candidates are locked FOR UPDATE in id order.
 */
import { sql } from 'drizzle-orm';
import type { MovementType, StockStatus } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { allocate, type AllocationCandidate } from '../domain/allocation';
import { D, type Decimal, fmt, money } from '../domain/quantities';
import {
  ANY_STATUS_OUTBOUND,
  defaultReceiptStatus,
  direction,
  InventoryRecord,
  SERIAL_EXIT_STATUS,
} from '../domain/rules';
import { valuateInbound, valuateOutbound, type ValuationState } from '../domain/valuation';
import { dayOrNull, iso, isoOrNull, one, rows, textArray, uuidArray } from '../infrastructure/sql';
import {
  conflict,
  findItems,
  findLocations,
  findLots,
  invalid,
  localDay,
  nextNumber,
  notFound,
  requireActiveSite,
  requireUsableLocation,
  shelfLife,
  strategyOf,
  loadPolicy,
  withConflicts,
  type ItemRow,
  type LocationRow,
  type LotRow,
} from './common';
import type { Env } from './events';

// -- rows ----------------------------------------------------------------------------------------
export interface MovementRow {
  id: string;
  tenant_id: string;
  site_id: string;
  movement_number: string;
  movement_type: MovementType;
  status: 'draft' | 'posted' | 'cancelled';
  reference_type: string | null;
  reference_id: string | null;
  reference_number: string | null;
  production_order_id: string | null;
  reservation_id: string | null;
  adjustment_id: string | null;
  machine_id: string | null;
  supplier_code: string | null;
  supplier_name: string | null;
  reversal_of_id: string | null;
  is_reversal: boolean;
  external_source: string | null;
  external_id: string | null;
  occurred_at: unknown;
  posted_at: unknown;
  posted_by: string | null;
  reason: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
  created_by: string | null;
  updated_by: string | null;
}

export interface MovementLineRow {
  id: string;
  site_id: string;
  movement_id: string;
  line_no: number;
  item_id: string;
  quantity: string;
  uom: string;
  conversion_factor: string;
  base_quantity: string;
  base_uom: string;
  from_location_id: string | null;
  to_location_id: string | null;
  from_status: StockStatus | null;
  to_status: StockStatus | null;
  lot_id: string | null;
  lot_number: string | null;
  lot_details: Record<string, string | null> | null;
  serial_numbers: string[];
  unit_cost: string | null;
  reservation_line_id: string | null;
  reason_code: string | null;
  notes: string | null;
}

export async function getMovementRow(env: Pick<Env, 'tx'>, id: string, forUpdate = false) {
  const mv = await one<MovementRow>(
    env.tx,
    sql`SELECT * FROM inventory.stock_movement WHERE id = ${id} ${forUpdate ? sql`FOR UPDATE` : sql``}`,
  );
  if (!mv) throw notFound('MOVEMENT_NOT_FOUND', 'Movement not found');
  return mv;
}

export async function movementLines(env: Pick<Env, 'tx'>, movementIds: readonly string[]) {
  if (movementIds.length === 0) return [];
  return rows<MovementLineRow>(
    env.tx,
    sql`SELECT * FROM inventory.stock_movement_line WHERE movement_id = ANY(${uuidArray([...new Set(movementIds)])})
        ORDER BY movement_id, line_no`,
  );
}

// -- writing drafts ------------------------------------------------------------------------------
export interface NewMovement {
  site_id: string;
  movement_type: MovementType;
  reference_type?: string | null;
  reference_id?: string | null;
  reference_number?: string | null;
  production_order_id?: string | null;
  reservation_id?: string | null;
  adjustment_id?: string | null;
  machine_id?: string | null;
  supplier_code?: string | null;
  supplier_name?: string | null;
  occurred_at: Date;
  reason?: string | null;
  notes?: string | null;
  external_source?: string | null;
  external_id?: string | null;
  reversal_of_id?: string | null;
}

export interface NewLine {
  item_id: string;
  quantity: string;
  uom: string;
  conversion_factor: string;
  base_quantity: string;
  base_uom: string;
  from_location_id?: string | null;
  to_location_id?: string | null;
  from_status?: StockStatus | null;
  to_status?: StockStatus | null;
  lot_id?: string | null;
  lot_number?: string | null;
  lot_details?: Record<string, string | null> | null;
  serial_numbers?: string[];
  unit_cost?: string | null;
  reservation_line_id?: string | null;
  reason_code?: string | null;
  notes?: string | null;
}

/** Insert a draft movement with its lines; returns the movement id. */
export async function insertMovement(env: Env, h: NewMovement, lines: NewLine[]): Promise<string> {
  const id = uuid7();
  const number = await nextNumber(env.tx, env.tenantId, 'movement', 'MV-');
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO inventory.stock_movement (id, tenant_id, site_id, movement_number, movement_type, status,
        reference_type, reference_id, reference_number, production_order_id, reservation_id, adjustment_id,
        machine_id, supplier_code, supplier_name, reversal_of_id, is_reversal, external_source, external_id,
        occurred_at, reason, notes, version, created_at, updated_at, created_by, updated_by)
      VALUES (${id}, ${env.tenantId}, ${h.site_id}, ${number}, ${h.movement_type}, 'draft',
        ${h.reference_type ?? null}, ${h.reference_id ?? null}, ${h.reference_number ?? null},
        ${h.production_order_id ?? null}, ${h.reservation_id ?? null}, ${h.adjustment_id ?? null},
        ${h.machine_id ?? null}, ${h.supplier_code ?? null}, ${h.supplier_name ?? null},
        ${h.reversal_of_id ?? null}, ${Boolean(h.reversal_of_id)}, ${h.external_source ?? null},
        ${h.external_id ?? null}, ${h.occurred_at}, ${h.reason ?? null}, ${h.notes ?? null}, 1,
        ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`),
  );
  const values = lines.map(
    (
      l,
      i,
    ) => sql`(${uuid7()}, ${env.tenantId}, ${h.site_id}, ${id}, ${i + 1}, ${l.item_id}, ${l.quantity},
      ${l.uom}, ${l.conversion_factor}, ${l.base_quantity}, ${l.base_uom}, ${l.from_location_id ?? null},
      ${l.to_location_id ?? null}, ${l.from_status ?? null}, ${l.to_status ?? null}, ${l.lot_id ?? null},
      ${l.lot_number ?? null}, ${l.lot_details ? JSON.stringify(l.lot_details) : null}::jsonb,
      ${textArray(l.serial_numbers ?? [])}, ${l.unit_cost ?? null}, ${l.reservation_line_id ?? null},
      ${l.reason_code ?? null}, ${l.notes ?? null})`,
  );
  // A count that matched everywhere posts a movement without lines (the record of the count).
  if (values.length > 0) {
    await env.tx.execute(sql`
      INSERT INTO inventory.stock_movement_line (id, tenant_id, site_id, movement_id, line_no, item_id, quantity,
        uom, conversion_factor, base_quantity, base_uom, from_location_id, to_location_id, from_status, to_status,
        lot_id, lot_number, lot_details, serial_numbers, unit_cost, reservation_line_id, reason_code, notes)
      VALUES ${sql.join(values, sql`, `)}`);
  }
  return id;
}

// -- deltas --------------------------------------------------------------------------------------
type Kind = 'in' | 'out' | 'internal';

interface Delta {
  line_id: string;
  item: ItemRow;
  warehouse_id: string;
  location_id: string;
  lot_id: string | null;
  status: StockStatus;
  qty: Decimal;
  kind: Kind;
  /** Inbound unit cost given on the line. */
  line_cost: string | null;
  /** Preset cost and value (reversals). */
  preset?: { unit_cost: string | null; value: string | null };
  receipt: boolean;
}

interface OutboundPick {
  lot_id: string | null;
  qty: Decimal;
}

const ISSUE_TYPES = new Set<MovementType>(['production_issue', 'material_issue', 'sales_dispatch']);
const RECEIPT_TYPES = new Set<MovementType>([
  'purchase_receipt',
  'production_receipt',
  'customer_return',
  'material_return',
  'adjustment',
]);

/** Effective direction of a line: adjustments go in or out by their location. */
function lineDirection(
  type: MovementType,
  line: MovementLineRow,
): 'in' | 'out' | 'transfer' | 'status' {
  const d = direction(type);
  if (d === 'both') return line.to_location_id ? 'in' : 'out';
  return d;
}

const LOT_ORIGIN: Partial<Record<MovementType, string>> = {
  purchase_receipt: 'purchase',
  production_receipt: 'production',
  customer_return: 'return',
  material_return: 'return',
  adjustment: 'adjustment',
};

function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Existing lot of the item with this number, or a new one (inbound lines). */
async function resolveInboundLot(
  env: Env,
  mv: MovementRow,
  line: MovementLineRow,
  item: ItemRow,
  status: StockStatus,
  today: string,
): Promise<{ lot: LotRow; created: boolean }> {
  const existing = await one<LotRow>(
    env.tx,
    sql`SELECT * FROM inventory.inventory_lot WHERE item_id = ${item.id} AND lot_number = ${line.lot_number}`,
  );
  if (existing) return { lot: existing, created: false };
  const details = line.lot_details ?? {};
  const life = shelfLife(item);
  const manufactured =
    details.manufactured_on ?? (mv.movement_type === 'production_receipt' ? today : null);
  const expires = details.expires_on ?? (life ? addDays(manufactured ?? today, life) : null);
  const id = uuid7();
  await withConflicts(() =>
    env.tx.execute(sql`
      INSERT INTO inventory.inventory_lot (id, tenant_id, item_id, lot_number, origin, supplier_code,
        supplier_name, supplier_lot_number, manufacturer_lot_number, manufactured_on, expires_on, received_on,
        quality_status, purchase_order_reference, production_order_id, version, created_at, updated_at,
        created_by, updated_by)
      VALUES (${id}, ${env.tenantId}, ${item.id}, ${line.lot_number}, ${LOT_ORIGIN[mv.movement_type] ?? 'manual'},
        ${mv.supplier_code}, ${mv.supplier_name}, ${details.supplier_lot_number ?? null},
        ${details.manufacturer_lot_number ?? null}, ${manufactured}, ${expires}, ${today}, ${status},
        ${mv.reference_type === 'purchase_order' ? mv.reference_number : null}, ${mv.production_order_id},
        1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})`),
  );
  const lot = (await findLots(env.tx, [id])).get(id)!;
  env.sink(
    InventoryRecord.of('InventoryLot', 'lot', lot, { created: true }).event(
      'created',
      env.now,
      {
        lot_id: id,
        item_id: item.id,
        item_code: item.code,
        lot_number: lot.lot_number,
        origin: lot.origin,
        expires_on: dayOrNull(lot.expires_on),
        quality_status: status,
        movement_id: mv.id,
        supplier_code: lot.supplier_code,
        supplier_name: lot.supplier_name,
        supplier_lot_number: lot.supplier_lot_number,
        purchase_order_reference: lot.purchase_order_reference,
        production_order_id: lot.production_order_id,
      },
      mv.site_id,
    ),
  );
  return { lot, created: true };
}

interface SerialRow {
  id: string;
  serial_number: string;
  item_id: string;
  lot_id: string | null;
  status: string;
  site_id: string | null;
  location_id: string | null;
  stock_status: StockStatus | null;
  version: number;
}

async function loadSerials(env: Env, itemId: string, numbers: readonly string[]) {
  if (numbers.length === 0) return new Map<string, SerialRow>();
  const r = await rows<SerialRow>(
    env.tx,
    sql`SELECT * FROM inventory.serial_number WHERE item_id = ${itemId}
        AND serial_number = ANY(${textArray(numbers)}) ORDER BY id FOR UPDATE`,
  );
  return new Map(r.map((s) => [s.serial_number, s]));
}

function requireSerials(item: ItemRow, line: MovementLineRow): string[] {
  if (item.tracking !== 'serial') return [];
  const serials = line.serial_numbers ?? [];
  if (serials.length === 0) {
    throw invalid(
      'SERIALS_REQUIRED',
      `Item ${item.code} needs serial numbers`,
      `lines.${line.line_no - 1}.serial_numbers`,
    );
  }
  if (new Set(serials).size !== serials.length) {
    throw invalid(
      'SERIAL_DUPLICATE',
      'A serial number is listed twice',
      `lines.${line.line_no - 1}.serial_numbers`,
    );
  }
  if (!D(line.base_quantity).equals(serials.length)) {
    throw invalid(
      'SERIAL_COUNT_MISMATCH',
      `Quantity ${fmt(line.base_quantity)} does not match ${serials.length} serial numbers`,
      `lines.${line.line_no - 1}.serial_numbers`,
    );
  }
  return serials;
}

/** Which stock leaves a location: explicit lot, serials, or auto-picked lots (plan §5.3 step 2). */
async function outboundPicks(
  env: Env,
  mv: MovementRow,
  line: MovementLineRow,
  item: ItemRow,
  location: LocationRow,
  status: StockStatus,
  today: string,
  strategy: 'fifo' | 'fefo',
  lots: Map<string, LotRow>,
): Promise<OutboundPick[]> {
  const base = D(line.base_quantity);
  const field = `lines.${line.line_no - 1}`;
  if (item.tracking === 'serial') {
    const serials = requireSerials(item, line);
    const found = await loadSerials(env, item.id, serials);
    const byLot = new Map<string | null, Decimal>();
    for (const s of serials) {
      const row = found.get(s);
      if (
        !row ||
        row.status !== 'in_stock' ||
        row.location_id !== location.id ||
        row.stock_status !== status ||
        (line.lot_id && row.lot_id !== line.lot_id)
      ) {
        throw conflict(
          'SERIAL_NOT_IN_STOCK',
          `Serial ${s} is not in stock at ${location.full_code} (${status})`,
          {
            serial_number: s,
          },
        );
      }
      byLot.set(row.lot_id, (byLot.get(row.lot_id) ?? D(0)).plus(1));
    }
    return [...byLot.entries()].map(([lot_id, qty]) => ({ lot_id, qty }));
  }
  if (item.tracking === 'lot' && !line.lot_id) {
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
          LEFT JOIN inventory.inventory_lot lt ON lt.id = b.lot_id
          WHERE b.item_id = ${item.id} AND b.location_id = ${location.id} AND b.stock_status = ${status}
            AND b.on_hand > b.reserved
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
    const { picks, shortage } = allocate(list, base, strategy, {
      notExpiringBefore: ISSUE_TYPES.has(mv.movement_type) ? today : null,
    });
    if (shortage.greaterThan(0)) {
      const free = list.reduce((acc, c) => acc.plus(D(c.free)), D(0));
      throw conflict(
        'INSUFFICIENT_STOCK',
        `Not enough ${status} stock of ${item.code} at ${location.full_code}: requested ${fmt(base)}, usable ${fmt(base.minus(shortage))}`,
        { item_id: item.id, location_id: location.id, requested: fmt(base), available: fmt(free) },
      );
    }
    return picks.map((p) => ({ lot_id: p.lot_id, qty: p.quantity }));
  }
  if (line.lot_id && ISSUE_TYPES.has(mv.movement_type)) {
    const lot = lots.get(line.lot_id);
    const expires = lot ? dayOrNull(lot.expires_on) : null;
    if (expires && expires < today) {
      throw invalid(
        'LOT_EXPIRED',
        `Lot ${lot!.lot_number} expired on ${expires}`,
        `${field}.lot_id`,
      );
    }
  }
  return [{ lot_id: line.lot_id, qty: base }];
}

// -- applying deltas -----------------------------------------------------------------------------
interface Bucket {
  id: string;
  on_hand: Decimal;
  reserved: Decimal;
  received: boolean;
}

interface Applied {
  entries: {
    delta: Delta;
    balance_id: string;
    unit_cost: string | null;
    value: string | null;
    balance_after: string;
  }[];
}

const bucketKey = (d: Delta) => `${d.item.id}|${d.location_id}|${d.lot_id ?? '-'}|${d.status}`;

async function applyDeltas(
  env: Env,
  mv: MovementRow,
  deltas: Delta[],
  reversal: boolean,
): Promise<Applied> {
  // 1. lock / create buckets in key order
  const buckets = new Map<string, Bucket>();
  const keyed = deltas.map((d) => ({ d, key: bucketKey(d) }));
  const unique = [...new Map(keyed.map((k) => [k.key, k.d])).entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );
  for (const [key, d] of unique) {
    const row = await one<{ id: string; on_hand: string; reserved: string }>(
      env.tx,
      sql`INSERT INTO inventory.inventory_balance (id, tenant_id, site_id, warehouse_id, location_id, item_id,
            lot_id, stock_status, on_hand, reserved, last_movement_at, updated_at)
          VALUES (${uuid7()}, ${env.tenantId}, ${mv.site_id}, ${d.warehouse_id}, ${d.location_id}, ${d.item.id},
            ${d.lot_id}, ${d.status}, 0, 0, ${env.now}, ${env.now})
          ON CONFLICT ON CONSTRAINT uq_inventory_balance_bucket
          DO UPDATE SET updated_at = inventory.inventory_balance.updated_at
          RETURNING id, on_hand::text, reserved::text`,
    );
    buckets.set(key, {
      id: row!.id,
      on_hand: D(row!.on_hand),
      reserved: D(row!.reserved),
      received: false,
    });
  }

  // 2. lock valuations in item order
  const valuations = new Map<string, ValuationState>();
  for (const itemId of [...new Set(deltas.map((d) => d.item.id))].sort()) {
    const v = await one<{ quantity: string; value: string; average_unit_cost: string }>(
      env.tx,
      sql`INSERT INTO inventory.item_valuation (id, tenant_id, site_id, item_id, quantity, value, average_unit_cost, updated_at)
          VALUES (${uuid7()}, ${env.tenantId}, ${mv.site_id}, ${itemId}, 0, 0, 0, ${env.now})
          ON CONFLICT ON CONSTRAINT uq_item_valuation_site_item
          DO UPDATE SET updated_at = inventory.item_valuation.updated_at
          RETURNING quantity::text, value::text, average_unit_cost::text`,
    );
    valuations.set(itemId, {
      quantity: D(v!.quantity),
      value: D(v!.value),
      average: D(v!.average_unit_cost),
    });
  }

  // 3. apply in line order with free-stock checks
  const applied: Applied = { entries: [] };
  for (const { d, key } of keyed) {
    const b = buckets.get(key)!;
    if (d.qty.lessThan(0)) {
      const free = b.on_hand.minus(b.reserved);
      if (free.lessThan(d.qty.abs())) {
        throw conflict(
          reversal ? 'CANNOT_REVERSE' : 'INSUFFICIENT_STOCK',
          reversal
            ? `The stock of ${d.item.code} received by this movement is no longer free (free ${fmt(free)}, needed ${fmt(d.qty.abs())})`
            : `Not enough free ${d.status} stock of ${d.item.code}: requested ${fmt(d.qty.abs())}, free ${fmt(free)}`,
          {
            item_id: d.item.id,
            location_id: d.location_id,
            lot_id: d.lot_id,
            stock_status: d.status,
            requested: fmt(d.qty.abs()),
            available: fmt(free),
          },
        );
      }
    }
    b.on_hand = b.on_hand.plus(d.qty);
    if (d.receipt && d.qty.greaterThan(0)) b.received = true;

    const state = valuations.get(d.item.id)!;
    let unitCost: Decimal | null;
    let value: Decimal | null;
    if (d.preset) {
      unitCost = d.preset.unit_cost === null ? null : D(d.preset.unit_cost);
      value = d.preset.value === null ? null : D(d.preset.value);
      if (d.kind !== 'internal') {
        state.quantity = state.quantity.plus(d.qty);
        state.value = money(state.value.plus(value ?? 0));
        if (state.quantity.lessThanOrEqualTo(0)) {
          state.quantity = D(0);
          state.value = D(0);
        } else {
          state.average = state.value.dividedBy(state.quantity).toDecimalPlaces(6);
          if (state.average.lessThan(0)) state.average = D(0);
        }
      }
    } else if (d.kind === 'in') {
      const r = valuateInbound(state, d.qty, d.line_cost, d.item.standard_cost);
      Object.assign(state, r.state);
      unitCost = r.unitCost;
      value = money(d.qty.times(r.unitCost));
    } else if (d.kind === 'out') {
      const r = valuateOutbound(state, d.qty.abs());
      Object.assign(state, r.state);
      unitCost = r.unitCost;
      value = r.value.negated();
    } else {
      unitCost = state.average;
      value = money(d.qty.times(state.average));
    }
    if (state.value.lessThan(0)) state.value = D(0);
    applied.entries.push({
      delta: d,
      balance_id: b.id,
      unit_cost: unitCost === null ? null : fmt(unitCost),
      value: value === null ? null : fmt(value),
      balance_after: fmt(b.on_hand),
    });
  }

  // 4. persist balances, valuations and ledger entries
  for (const b of buckets.values()) {
    await env.tx.execute(sql`
      UPDATE inventory.inventory_balance SET on_hand = ${fmt(b.on_hand)}, last_movement_at = ${env.now},
        updated_at = ${env.now} ${b.received ? sql`, last_receipt_at = ${env.now}` : sql``}
      WHERE id = ${b.id}`);
  }
  for (const [itemId, v] of valuations) {
    await env.tx.execute(sql`
      UPDATE inventory.item_valuation SET quantity = ${fmt(v.quantity)}, value = ${fmt(money(v.value))},
        average_unit_cost = ${fmt(v.average.toDecimalPlaces(6))}, updated_at = ${env.now}
      WHERE site_id = ${mv.site_id} AND item_id = ${itemId}`);
  }
  if (applied.entries.length > 0) {
    const values = applied.entries.map(
      (
        e,
      ) => sql`(${uuid7()}, ${env.tenantId}, ${mv.site_id}, ${mv.id}, ${e.delta.line_id}, ${mv.movement_type},
        ${e.balance_id}, ${e.delta.item.id}, ${e.delta.warehouse_id}, ${e.delta.location_id}, ${e.delta.lot_id},
        ${e.delta.status}, ${fmt(e.delta.qty)}, ${e.unit_cost}, ${e.value}, ${e.balance_after}, ${env.now}, ${env.userId})`,
    );
    await withConflicts(() =>
      env.tx.execute(sql`
        INSERT INTO inventory.inventory_ledger_entry (id, tenant_id, site_id, movement_id, movement_line_id,
          movement_type, balance_id, item_id, warehouse_id, location_id, lot_id, stock_status, quantity,
          unit_cost, value, balance_after, posted_at, posted_by)
        VALUES ${sql.join(values, sql`, `)}`),
    );
  }
  return applied;
}

// -- serials -------------------------------------------------------------------------------------
async function moveSerials(
  env: Env,
  mv: MovementRow,
  line: MovementLineRow,
  item: ItemRow,
  dir: 'in' | 'out' | 'transfer' | 'status',
  lotId: string | null,
): Promise<void> {
  if (item.tracking !== 'serial') return;
  const serials = requireSerials(item, line);
  const found = await loadSerials(env, item.id, serials);
  for (const s of serials) {
    const row = found.get(s);
    let id = row?.id ?? null;
    const fromStatus = row?.status ?? null;
    const fromLocation = row?.location_id ?? null;
    if (dir === 'in') {
      if (row && row.status === 'in_stock') {
        throw conflict('SERIAL_EXISTS', `Serial ${s} of ${item.code} is already in stock`, {
          serial_number: s,
        });
      }
      if (!row) {
        id = uuid7();
        await withConflicts(() =>
          env.tx.execute(sql`
            INSERT INTO inventory.serial_number (id, tenant_id, item_id, serial_number, lot_id, status, site_id,
              location_id, stock_status, last_movement_id, version, created_at, updated_at)
            VALUES (${id}, ${env.tenantId}, ${item.id}, ${s}, ${lotId}, 'in_stock', ${mv.site_id},
              ${line.to_location_id}, ${line.to_status}, ${mv.id}, 1, ${env.now}, ${env.now})`),
        );
      } else {
        await env.tx.execute(sql`
          UPDATE inventory.serial_number SET status = 'in_stock', site_id = ${mv.site_id},
            location_id = ${line.to_location_id}, stock_status = ${line.to_status},
            lot_id = COALESCE(${lotId}::uuid, lot_id), last_movement_id = ${mv.id},
            version = version + 1, updated_at = ${env.now}
          WHERE id = ${row.id}`);
      }
    } else if (dir === 'out') {
      const exit = SERIAL_EXIT_STATUS[mv.movement_type] ?? 'written_off';
      await env.tx.execute(sql`
        UPDATE inventory.serial_number SET status = ${exit}, location_id = NULL, stock_status = NULL,
          last_movement_id = ${mv.id}, version = version + 1, updated_at = ${env.now}
        WHERE id = ${row!.id}`);
    } else {
      await env.tx.execute(sql`
        UPDATE inventory.serial_number SET location_id = ${line.to_location_id ?? line.from_location_id},
          stock_status = ${line.to_status}, last_movement_id = ${mv.id}, version = version + 1,
          updated_at = ${env.now}
        WHERE id = ${row!.id}`);
    }
    const toStatus =
      dir === 'out' ? (SERIAL_EXIT_STATUS[mv.movement_type] ?? 'written_off') : 'in_stock';
    await env.tx.execute(sql`
      INSERT INTO inventory.serial_movement (id, tenant_id, site_id, serial_id, movement_id, movement_line_id,
        from_location_id, to_location_id, from_status, to_status, occurred_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${mv.site_id}, ${id}, ${mv.id}, ${line.id}, ${fromLocation},
        ${dir === 'out' ? null : (line.to_location_id ?? line.from_location_id)}, ${fromStatus}, ${toStatus}, ${env.now})`);
  }
}

// -- posting -------------------------------------------------------------------------------------
export interface PostResult {
  movement: MovementRow;
  record: InventoryRecord;
  touchedItems: string[];
}

const EVENT_NAME: Record<string, string> = {
  in: 'received',
  out: 'issued',
  transfer: 'transferred',
  status: 'status_changed',
  both: 'adjusted',
};

function eventName(type: MovementType): string {
  if (type === 'scrap' || type === 'write_off') return 'scrapped';
  return EVENT_NAME[direction(type)]!;
}

/**
 * Post a draft movement: resolve lots, pick stock, lock and update balances, write the ledger,
 * valuation, serials, genealogy and consumption links, mark it posted and record the events.
 */
export async function postMovement(
  env: Env,
  movementId: string,
  options: { created?: boolean } = {},
): Promise<PostResult> {
  const mv = await getMovementRow(env, movementId, true);
  if (mv.status !== 'draft') {
    throw conflict('MOVEMENT_NOT_DRAFT', `Movement ${mv.movement_number} is ${mv.status}`);
  }
  const lines = await movementLines(env, [mv.id]);
  const site = await requireActiveSite(env.tx, mv.site_id);
  const today = localDay(env.now, site.time_zone);
  const policy = await loadPolicy(env.tx);
  const items = await findItems(
    env.tx,
    lines.map((l) => l.item_id),
  );
  const locations = await findLocations(
    env.tx,
    lines
      .flatMap((l) => [l.from_location_id, l.to_location_id])
      .filter((x): x is string => Boolean(x)),
  );
  const lots = await findLots(
    env.tx,
    lines.map((l) => l.lot_id),
  );
  const type = mv.movement_type;

  const deltas: Delta[] = [];
  const lineLots = new Map<string, string | null>();
  for (const line of lines) {
    const item = items.get(line.item_id)!;
    const field = `lines.${line.line_no - 1}`;
    const dir = lineDirection(type, line);
    if (
      (type === 'purchase_receipt' || type === 'production_receipt') &&
      item.status !== 'active'
    ) {
      throw invalid('ITEM_NOT_ACTIVE', `Item ${item.code} is ${item.status}`, `${field}.item_id`);
    }
    if (item.tracking !== 'lot' && (line.lot_id || line.lot_number)) {
      throw invalid('LOT_NOT_ALLOWED', `Item ${item.code} is not lot-tracked`, `${field}.lot_id`);
    }
    const base = D(line.base_quantity);

    if (dir === 'in') {
      const to = requireUsableLocation(
        locations.get(line.to_location_id ?? ''),
        mv.site_id,
        `${field}.to_location_id`,
        item,
      );
      let lot = line.lot_id ? (lots.get(line.lot_id) ?? null) : null;
      const status =
        line.to_status ??
        defaultReceiptStatus({
          type,
          inspectionOnReceipt: Boolean(item.inspection_on_receipt),
          warehouseType: to.warehouse_type,
          lotStatus: lot?.quality_status ?? null,
        });
      if (item.tracking === 'lot' && !lot) {
        if (!line.lot_number)
          throw invalid('LOT_REQUIRED', `Item ${item.code} needs a lot`, `${field}.lot_number`);
        const resolved = await resolveInboundLot(env, mv, line, item, status, today);
        lot = resolved.lot;
        lots.set(lot.id, lot);
      }
      const lotId = lot?.id ?? null;
      await env.tx.execute(sql`
        UPDATE inventory.stock_movement_line SET lot_id = ${lotId}, to_status = ${status} WHERE id = ${line.id}`);
      line.lot_id = lotId;
      line.to_status = status;
      if (lot && RECEIPT_TYPES.has(type)) {
        await env.tx.execute(sql`
          UPDATE inventory.inventory_lot SET received_on = COALESCE(received_on, ${today}::date) WHERE id = ${lot.id}`);
      }
      lineLots.set(line.id, lotId);
      deltas.push({
        line_id: line.id,
        item,
        warehouse_id: to.warehouse_id,
        location_id: to.id,
        lot_id: lotId,
        status,
        qty: base,
        kind: 'in',
        line_cost: line.unit_cost,
        receipt: true,
      });
      continue;
    }

    // outbound side (out, transfer, status)
    const from = requireUsableLocation(
      locations.get(line.from_location_id ?? ''),
      mv.site_id,
      `${field}.from_location_id`,
    );
    const fromStatus: StockStatus = line.from_status ?? 'available';
    if (
      dir === 'out' &&
      fromStatus !== 'available' &&
      !ANY_STATUS_OUTBOUND.has(type) &&
      type !== 'adjustment'
    ) {
      throw conflict(
        'STOCK_NOT_AVAILABLE',
        `Only available stock can be used for ${type.replace('_', ' ')} (requested ${fromStatus})`,
      );
    }
    let to: LocationRow = from;
    let toStatus: StockStatus = fromStatus;
    if (dir === 'transfer') {
      to = requireUsableLocation(
        locations.get(line.to_location_id ?? ''),
        mv.site_id,
        `${field}.to_location_id`,
        item,
      );
      if (to.id === from.id)
        throw invalid(
          'INVALID_MOVEMENT',
          'Source and destination are the same location',
          `${field}.to_location_id`,
        );
      if (type === 'bin_transfer' && to.warehouse_id !== from.warehouse_id) {
        throw invalid(
          'INVALID_MOVEMENT',
          'A bin transfer stays inside one warehouse; use a warehouse transfer',
          `${field}.to_location_id`,
        );
      }
      if (type === 'warehouse_transfer' && to.warehouse_id === from.warehouse_id) {
        throw invalid(
          'INVALID_MOVEMENT',
          'A warehouse transfer moves stock to another warehouse',
          `${field}.to_location_id`,
        );
      }
    }
    if (dir === 'status') {
      if (!line.to_status || line.to_status === fromStatus) {
        throw invalid(
          'INVALID_MOVEMENT',
          'A status change needs a different target status',
          `${field}.to_status`,
        );
      }
      toStatus = line.to_status;
    }
    const picks = await outboundPicks(
      env,
      mv,
      line,
      item,
      from,
      fromStatus,
      today,
      strategyOf(item, policy),
      lots,
    );
    await env.tx.execute(sql`
      UPDATE inventory.stock_movement_line SET from_status = ${fromStatus},
        to_status = ${dir === 'out' ? null : toStatus}, to_location_id = ${dir === 'out' ? null : to.id}
      WHERE id = ${line.id}`);
    line.from_status = fromStatus;
    line.to_status = dir === 'out' ? null : toStatus;
    line.to_location_id = dir === 'out' ? null : to.id;
    lineLots.set(line.id, picks.length === 1 ? picks[0]!.lot_id : line.lot_id);
    for (const p of picks) {
      deltas.push({
        line_id: line.id,
        item,
        warehouse_id: from.warehouse_id,
        location_id: from.id,
        lot_id: p.lot_id,
        status: fromStatus,
        qty: p.qty.negated(),
        kind: dir === 'out' ? 'out' : 'internal',
        line_cost: null,
        receipt: false,
      });
      if (dir !== 'out') {
        deltas.push({
          line_id: line.id,
          item,
          warehouse_id: to.warehouse_id,
          location_id: to.id,
          lot_id: p.lot_id,
          status: toStatus,
          qty: p.qty,
          kind: 'internal',
          line_cost: null,
          receipt: false,
        });
      }
    }
  }

  const applied = await applyDeltas(env, mv, deltas, false);

  for (const line of lines) {
    const item = items.get(line.item_id)!;
    await moveSerials(
      env,
      mv,
      line,
      item,
      lineDirection(type, line),
      lineLots.get(line.id) ?? line.lot_id,
    );
  }
  await linkGenealogy(env, mv, applied);

  const record = InventoryRecord.of('StockMovement', 'stock', mv, { created: options.created });
  await env.tx.execute(sql`
    UPDATE inventory.stock_movement SET status = 'posted', posted_at = ${env.now}, posted_by = ${env.userId},
      version = ${options.created ? mv.version : mv.version + 1}, updated_at = ${env.now}, updated_by = ${env.userId}
    WHERE id = ${mv.id}`);
  const posted = await getMovementRow(env, mv.id);
  record.event(
    eventName(type),
    env.now,
    movementEventData(posted, lines, applied, items),
    mv.site_id,
  );
  env.sink(record);

  const touched = [...new Set(lines.map((l) => l.item_id))];
  await linkConsumption(env, posted, lines);
  await afterStockChange(env, mv.site_id, touched);
  return { movement: posted, record, touchedItems: touched };
}

function movementEventData(
  mv: MovementRow,
  lines: MovementLineRow[],
  applied: Applied,
  items: Map<string, ItemRow>,
) {
  return {
    movement_id: mv.id,
    movement_number: mv.movement_number,
    movement_type: mv.movement_type,
    site_id: mv.site_id,
    is_reversal: mv.is_reversal,
    reversal_of_id: mv.reversal_of_id,
    reference_type: mv.reference_type,
    reference_id: mv.reference_id,
    reference_number: mv.reference_number,
    production_order_id: mv.production_order_id,
    reservation_id: mv.reservation_id,
    adjustment_id: mv.adjustment_id,
    machine_id: mv.machine_id,
    occurred_at: iso(mv.occurred_at),
    posted_at: iso(mv.posted_at),
    lines: lines.map((l) => ({
      line_id: l.id,
      item_id: l.item_id,
      item_code: items.get(l.item_id)?.code ?? null,
      quantity: fmt(l.base_quantity),
      uom: l.base_uom,
      from_location_id: l.from_location_id,
      to_location_id: l.to_location_id,
      from_status: l.from_status,
      to_status: l.to_status,
      lot_id: l.lot_id,
      lot_number: l.lot_number,
      serial_numbers: l.serial_numbers ?? [],
    })),
    entries: applied.entries.map((e) => ({
      item_id: e.delta.item.id,
      location_id: e.delta.location_id,
      lot_id: e.delta.lot_id,
      stock_status: e.delta.status,
      quantity: fmt(e.delta.qty),
      unit_cost: e.unit_cost,
      value: e.value,
      balance_after: e.balance_after,
    })),
  };
}

// -- reversal ------------------------------------------------------------------------------------
interface EntryRow {
  movement_line_id: string;
  item_id: string;
  warehouse_id: string;
  location_id: string;
  lot_id: string | null;
  stock_status: StockStatus;
  quantity: string;
  unit_cost: string | null;
  value: string | null;
}

/** Post the exact opposite of a posted movement (plan §5.4). */
export async function reverseMovement(
  env: Env,
  originalId: string,
  reason: string,
  occurredAt: Date,
): Promise<PostResult> {
  const original = await getMovementRow(env, originalId, true);
  if (original.status !== 'posted') {
    throw conflict('CANNOT_REVERSE', `Movement ${original.movement_number} is ${original.status}`);
  }
  if (original.is_reversal) throw conflict('CANNOT_REVERSE', 'A reversal cannot be reversed');
  const existing = await one(
    env.tx,
    sql`SELECT 1 FROM inventory.stock_movement WHERE reversal_of_id = ${original.id}`,
  );
  if (existing)
    throw conflict('ALREADY_REVERSED', `Movement ${original.movement_number} was already reversed`);

  const lines = await movementLines(env, [original.id]);
  const id = await insertMovement(
    env,
    {
      site_id: original.site_id,
      movement_type: original.movement_type,
      reference_type: original.reference_type,
      reference_id: original.reference_id,
      reference_number: original.reference_number,
      production_order_id: original.production_order_id,
      reservation_id: original.reservation_id,
      adjustment_id: original.adjustment_id,
      machine_id: original.machine_id,
      supplier_code: original.supplier_code,
      supplier_name: original.supplier_name,
      occurred_at: occurredAt,
      reason,
      notes: `Reversal of ${original.movement_number}`,
      reversal_of_id: original.id,
    },
    lines.map((l) => ({
      item_id: l.item_id,
      quantity: fmt(l.quantity),
      uom: l.uom,
      conversion_factor: fmt(l.conversion_factor),
      base_quantity: fmt(l.base_quantity),
      base_uom: l.base_uom,
      // the reversal reads in the opposite direction
      from_location_id: l.to_location_id,
      to_location_id: l.from_location_id,
      from_status: l.to_status,
      to_status: l.from_status,
      lot_id: l.lot_id,
      lot_number: l.lot_number,
      serial_numbers: l.serial_numbers,
      unit_cost: l.unit_cost === null ? null : fmt(l.unit_cost),
      reservation_line_id: l.reservation_line_id,
      reason_code: l.reason_code,
      notes: l.notes,
    })),
  );
  const mv = await getMovementRow(env, id, true);
  const newLines = await movementLines(env, [id]);
  const lineMap = new Map(
    lines.map((l) => [l.id, newLines.find((n) => n.line_no === l.line_no)!.id]),
  );
  const entries = await rows<EntryRow>(
    env.tx,
    sql`SELECT movement_line_id, item_id, warehouse_id, location_id, lot_id, stock_status, quantity::text,
               unit_cost::text, value::text
        FROM inventory.inventory_ledger_entry WHERE movement_id = ${original.id} ORDER BY seq`,
  );
  const items = await findItems(
    env.tx,
    entries.map((e) => e.item_id),
  );
  const dir = direction(original.movement_type);
  const deltas: Delta[] = entries.map((e) => ({
    line_id: lineMap.get(e.movement_line_id)!,
    item: items.get(e.item_id)!,
    warehouse_id: e.warehouse_id,
    location_id: e.location_id,
    lot_id: e.lot_id,
    status: e.stock_status,
    qty: D(e.quantity).negated(),
    kind:
      dir === 'transfer' || dir === 'status'
        ? 'internal'
        : D(e.quantity).greaterThan(0)
          ? 'in'
          : 'out',
    line_cost: null,
    preset: { unit_cost: e.unit_cost, value: e.value === null ? null : fmt(D(e.value).negated()) },
    receipt: false,
  }));
  // Take stock out before putting it back so a reversed transfer checks the destination first.
  deltas.sort((a, b) =>
    a.qty.isNegative() === b.qty.isNegative() ? 0 : a.qty.isNegative() ? -1 : 1,
  );
  const applied = await applyDeltas(env, mv, deltas, true);
  await restoreSerials(env, original, mv, lineMap);
  await reverseReservationIssue(env, original, lines);

  const record = InventoryRecord.of('StockMovement', 'stock', mv, { created: true });
  await env.tx.execute(sql`
    UPDATE inventory.stock_movement SET status = 'posted', posted_at = ${env.now}, posted_by = ${env.userId},
      updated_at = ${env.now} WHERE id = ${mv.id}`);
  const posted = await getMovementRow(env, mv.id);
  record.event(
    'movement_reversed',
    env.now,
    {
      ...movementEventData(posted, newLines, applied, items),
      original_movement_number: original.movement_number,
      reason,
    },
    mv.site_id,
  );
  env.sink(record);
  const touched = [...new Set(lines.map((l) => l.item_id))];
  await linkConsumption(env, posted, newLines);
  await afterStockChange(env, mv.site_id, touched);
  return { movement: posted, record, touchedItems: touched };
}

async function restoreSerials(
  env: Env,
  original: MovementRow,
  reversal: MovementRow,
  lineMap: Map<string, string>,
): Promise<void> {
  const moves = await rows<{
    serial_id: string;
    movement_line_id: string;
    from_location_id: string | null;
    to_location_id: string | null;
    from_status: string | null;
    to_status: string;
  }>(
    env.tx,
    sql`SELECT serial_id, movement_line_id, from_location_id, to_location_id, from_status, to_status
        FROM inventory.serial_movement WHERE movement_id = ${original.id} ORDER BY occurred_at DESC, id`,
  );
  if (moves.length === 0) return;
  const lines = new Map((await movementLines(env, [original.id])).map((l) => [l.id, l]));
  for (const m of moves) {
    const line = lines.get(m.movement_line_id)!;
    const status = m.from_status ?? 'written_off';
    const inStock = status === 'in_stock';
    // stock status the serial had before the original movement
    const stockStatus = inStock ? (line.from_status ?? 'available') : null;
    await env.tx.execute(sql`
      UPDATE inventory.serial_number SET status = ${status},
        location_id = ${inStock ? m.from_location_id : null}, stock_status = ${stockStatus},
        last_movement_id = ${reversal.id}, version = version + 1, updated_at = ${env.now}
      WHERE id = ${m.serial_id}`);
    await env.tx.execute(sql`
      INSERT INTO inventory.serial_movement (id, tenant_id, site_id, serial_id, movement_id, movement_line_id,
        from_location_id, to_location_id, from_status, to_status, occurred_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${reversal.site_id}, ${m.serial_id}, ${reversal.id},
        ${lineMap.get(m.movement_line_id)!}, ${m.to_location_id}, ${inStock ? m.from_location_id : null},
        ${m.to_status}, ${status}, ${env.now})`);
  }
}

/** Reversing a reservation issue gives the quantity back to free stock (not to the reservation). */
async function reverseReservationIssue(env: Env, original: MovementRow, lines: MovementLineRow[]) {
  if (!original.reservation_id) return;
  for (const l of lines) {
    if (!l.reservation_line_id) continue;
    let remaining = D(l.base_quantity);
    await env.tx.execute(sql`
      UPDATE inventory.material_reservation_line
      SET issued_quantity = GREATEST(issued_quantity - ${fmt(remaining)}, 0), version = version + 1
      WHERE id = ${l.reservation_line_id}`);
    const allocations = await rows<{ id: string; issued_quantity: string }>(
      env.tx,
      sql`SELECT id, issued_quantity::text FROM inventory.material_reservation_allocation
          WHERE reservation_line_id = ${l.reservation_line_id} AND issued_quantity > 0
          ORDER BY allocated_at DESC, id DESC FOR UPDATE`,
    );
    // allocated_quantity stays as history; allocated − open − issued is what went back to stock.
    for (const a of allocations) {
      if (remaining.lessThanOrEqualTo(0)) break;
      const take = D(a.issued_quantity).lessThan(remaining) ? D(a.issued_quantity) : remaining;
      await env.tx.execute(sql`
        UPDATE inventory.material_reservation_allocation SET issued_quantity = issued_quantity - ${fmt(take)}
        WHERE id = ${a.id}`);
      remaining = remaining.minus(take);
    }
  }
  await env.tx.execute(sql`
    UPDATE inventory.material_reservation r SET status = CASE
        WHEN EXISTS (SELECT 1 FROM inventory.material_reservation_line l WHERE l.reservation_id = r.id AND l.issued_quantity > 0)
        THEN 'partially_issued' ELSE 'reserved' END,
      version = version + 1, updated_at = ${env.now}
    WHERE r.id = ${original.reservation_id} AND r.status IN ('partially_issued', 'fully_issued')`);
}

// -- side effects --------------------------------------------------------------------------------
/** Parent lots issued to the order → lots received from the order (plan §5.12). */
async function linkGenealogy(env: Env, mv: MovementRow, applied: Applied): Promise<void> {
  if (!mv.production_order_id) return;
  const mine = [
    ...new Map(
      applied.entries
        .filter((e) => e.delta.lot_id)
        .map((e) => [e.delta.lot_id!, e.delta.qty.abs()] as const),
    ).entries(),
  ];
  if (mine.length === 0) return;
  const issued = (type: MovementType) =>
    rows<{ lot_id: string; quantity: string }>(
      env.tx,
      sql`SELECT e.lot_id, ABS(SUM(e.quantity))::text AS quantity
          FROM inventory.inventory_ledger_entry e JOIN inventory.stock_movement m ON m.id = e.movement_id
          WHERE m.production_order_id = ${mv.production_order_id} AND m.movement_type = ${type}
            AND e.lot_id IS NOT NULL
          GROUP BY e.lot_id HAVING SUM(e.quantity) <> 0`,
    );
  let pairs: { parent: string; child: string; quantity: string | null }[] = [];
  if (mv.movement_type === 'production_receipt' && !mv.is_reversal) {
    const parents = await issued('production_issue');
    pairs = parents.flatMap((p) =>
      mine.map(([child]) => ({ parent: p.lot_id, child, quantity: fmt(p.quantity) })),
    );
  } else if (mv.movement_type === 'production_issue' && !mv.is_reversal) {
    const children = await issued('production_receipt');
    pairs = mine.flatMap(([parent, qty]) =>
      children.map((c) => ({ parent, child: c.lot_id, quantity: fmt(qty) })),
    );
  }
  for (const p of pairs.filter((x) => x.parent !== x.child)) {
    await env.tx.execute(sql`
      INSERT INTO inventory.lot_genealogy (id, tenant_id, parent_lot_id, child_lot_id, production_order_id,
        movement_id, quantity, created_at)
      VALUES (${uuid7()}, ${env.tenantId}, ${p.parent}, ${p.child}, ${mv.production_order_id}, ${mv.id},
        ${p.quantity}, ${env.now})
      ON CONFLICT DO NOTHING`);
  }
}

/** Issues and returns against an order or a maintenance job feed its consumption record. */
async function linkConsumption(env: Env, mv: MovementRow, lines: MovementLineRow[]): Promise<void> {
  const consuming = ['production_issue', 'material_issue', 'material_return'].includes(
    mv.movement_type,
  );
  if (!consuming) return;
  const ref = consumptionReference(mv);
  if (!ref) return;
  const record = await ensureConsumptionRecord(env, mv.site_id, ref);
  const returned = (mv.movement_type === 'material_return') !== mv.is_reversal;
  env.sink(
    InventoryRecord.of('ConsumptionRecord', 'consumption', record).event(
      returned ? 'material_returned' : 'material_consumed',
      env.now,
      {
        record_id: record.id,
        record_number: record.record_number,
        movement_id: mv.id,
        movement_number: mv.movement_number,
        is_reversal: mv.is_reversal,
        production_order_id: mv.production_order_id,
        reference_type: ref.reference_type,
        reference_id: ref.reference_id,
        reference_number: ref.reference_number,
        lines: lines.map((l) => ({
          item_id: l.item_id,
          quantity: fmt(l.base_quantity),
          uom: l.base_uom,
          lot_id: l.lot_id,
        })),
      },
      mv.site_id,
    ),
  );
}

export interface ConsumptionReference {
  reference_type: 'production_order' | 'maintenance_work_order' | 'other';
  reference_id: string | null;
  reference_number: string | null;
  production_order_id: string | null;
}

export function consumptionReference(mv: {
  production_order_id: string | null;
  reference_type: string | null;
  reference_id: string | null;
  reference_number: string | null;
}): ConsumptionReference | null {
  if (mv.production_order_id) {
    return {
      reference_type: 'production_order',
      reference_id: mv.production_order_id,
      reference_number: mv.reference_type === 'production_order' ? mv.reference_number : null,
      production_order_id: mv.production_order_id,
    };
  }
  if (mv.reference_type === 'maintenance_work_order' && (mv.reference_id || mv.reference_number)) {
    return {
      reference_type: 'maintenance_work_order',
      reference_id: mv.reference_id,
      reference_number: mv.reference_number,
      production_order_id: null,
    };
  }
  return null;
}

export interface ConsumptionRecordRow {
  id: string;
  tenant_id: string;
  site_id: string;
  record_number: string;
  reference_type: 'production_order' | 'maintenance_work_order' | 'other';
  reference_id: string | null;
  reference_number: string | null;
  production_order_id: string | null;
  status: 'open' | 'closed';
  closed_at: unknown;
  closed_by: string | null;
  notes: string | null;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

/** The consumption record of a reference, created on first use. */
export async function ensureConsumptionRecord(
  env: Env,
  siteId: string,
  ref: ConsumptionReference,
  notes: string | null = null,
): Promise<ConsumptionRecordRow & { created: boolean }> {
  const find = () =>
    one<ConsumptionRecordRow>(
      env.tx,
      sql`SELECT * FROM inventory.consumption_record WHERE reference_type = ${ref.reference_type}
          AND reference_key = ${ref.reference_id ?? ref.reference_number}`,
    );
  const existing = await find();
  if (existing) {
    if (existing.site_id !== siteId) {
      throw conflict('WRONG_PLANT', 'The reference belongs to another plant');
    }
    return { ...existing, created: false };
  }
  let number = ref.reference_number;
  if (ref.reference_type === 'production_order' && !number && ref.production_order_id) {
    const order = await one<{ order_number: string }>(
      env.tx,
      sql`SELECT order_number FROM inventory.production_order_ref WHERE id = ${ref.production_order_id}`,
    );
    number = order?.order_number ?? null;
  }
  const recordNumber = await nextNumber(env.tx, env.tenantId, 'consumption', 'CR-');
  await env.tx.execute(sql`
    INSERT INTO inventory.consumption_record (id, tenant_id, site_id, record_number, reference_type, reference_id,
      reference_number, production_order_id, status, notes, version, created_at, updated_at, created_by, updated_by)
    VALUES (${uuid7()}, ${env.tenantId}, ${siteId}, ${recordNumber}, ${ref.reference_type}, ${ref.reference_id},
      ${number}, ${ref.production_order_id}, 'open', ${notes}, 1, ${env.now}, ${env.now}, ${env.userId}, ${env.userId})
    ON CONFLICT ON CONSTRAINT uq_consumption_record_reference DO NOTHING`);
  const row = (await find())!;
  return { ...row, created: row.record_number === recordNumber };
}

// -- availability and replenishment ---------------------------------------------------------------
export interface Totals {
  on_hand: Decimal;
  reserved: Decimal;
  available: Decimal;
  restricted: Decimal;
}

export async function siteTotals(env: Pick<Env, 'tx'>, siteId: string, itemIds: readonly string[]) {
  const map = new Map<string, Totals>();
  if (itemIds.length === 0) return map;
  const r = await rows<{
    item_id: string;
    on_hand: string;
    reserved: string;
    available: string;
    restricted: string;
  }>(
    env.tx,
    sql`SELECT item_id, SUM(on_hand)::text AS on_hand, SUM(reserved)::text AS reserved,
               SUM(CASE WHEN stock_status = 'available' THEN on_hand - reserved ELSE 0 END)::text AS available,
               SUM(CASE WHEN stock_status <> 'available' THEN on_hand ELSE 0 END)::text AS restricted
        FROM inventory.inventory_balance WHERE site_id = ${siteId} AND item_id = ANY(${uuidArray([...itemIds])})
        GROUP BY item_id`,
  );
  for (const id of itemIds)
    map.set(id, { on_hand: D(0), reserved: D(0), available: D(0), restricted: D(0) });
  for (const t of r) {
    map.set(t.item_id, {
      on_hand: D(t.on_hand),
      reserved: D(t.reserved),
      available: D(t.available),
      restricted: D(t.restricted),
    });
  }
  return map;
}

/**
 * After any change of on-hand or reserved stock: publish availability and evaluate reorder
 * points (plan §5.8; the below-reorder event fires once until stock recovers).
 */
export async function afterStockChange(
  env: Env,
  siteId: string,
  itemIds: readonly string[],
): Promise<void> {
  if (itemIds.length === 0) return;
  const totals = await siteTotals(env, siteId, itemIds);
  const items = await findItems(env.tx, itemIds);
  const policies = await rows<{
    id: string;
    tenant_id: string;
    item_id: string;
    reorder_point: string | null;
    reorder_quantity: string | null;
    max_quantity: string | null;
    below_reorder_since: unknown;
    version: number;
  }>(
    env.tx,
    sql`SELECT id, tenant_id, item_id, reorder_point::text, reorder_quantity::text, max_quantity::text,
               below_reorder_since, version
        FROM inventory.item_stock_policy WHERE site_id = ${siteId} AND item_id = ANY(${uuidArray([...itemIds])})`,
  );
  const policyByItem = new Map(policies.map((p) => [p.item_id, p]));
  for (const itemId of [...itemIds].sort()) {
    const t = totals.get(itemId)!;
    const item = items.get(itemId);
    const holder = InventoryRecord.of('InventoryItem', 'stock', {
      id: itemId,
      tenant_id: env.tenantId,
    });
    holder.event(
      'availability_changed',
      env.now,
      {
        site_id: siteId,
        item_id: itemId,
        item_code: item?.code ?? null,
        base_uom: item?.base_uom ?? null,
        on_hand: fmt(t.on_hand),
        reserved: fmt(t.reserved),
        available: fmt(t.available),
        restricted: fmt(t.restricted),
      },
      siteId,
    );
    const p = policyByItem.get(itemId);
    if (p && p.reorder_point !== null) {
      const below = t.available.lessThanOrEqualTo(D(p.reorder_point));
      if (below && !p.below_reorder_since) {
        await env.tx.execute(sql`
          UPDATE inventory.item_stock_policy SET below_reorder_since = ${env.now} WHERE id = ${p.id}`);
        const suggested = p.reorder_quantity
          ? D(p.reorder_quantity)
          : p.max_quantity
            ? D(p.max_quantity).minus(t.available)
            : D(p.reorder_point).minus(t.available);
        holder.event(
          'below_reorder_level',
          env.now,
          {
            site_id: siteId,
            item_id: itemId,
            item_code: item?.code ?? null,
            available: fmt(t.available),
            reorder_point: fmt(p.reorder_point),
            suggested_quantity: fmt(suggested.greaterThan(0) ? suggested : D(0)),
            uom: item?.base_uom ?? null,
          },
          siteId,
        );
      } else if (!below && p.below_reorder_since) {
        await env.tx.execute(sql`
          UPDATE inventory.item_stock_policy SET below_reorder_since = NULL WHERE id = ${p.id}`);
      }
    }
    env.sink(holder);
  }
}
