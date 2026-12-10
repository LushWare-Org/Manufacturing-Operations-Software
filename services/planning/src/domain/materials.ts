/**
 * Time-phased material netting (plan §4.5 D): demands of orders not yet released are covered by
 * available stock first, then by incoming supply in expected-date order. Orders already released
 * hold inventory reservations (inventory reserves at release), so they are covered by `reserved`
 * unless inventory reported a shortage for them. Exact decimals throughout.
 */
import Decimal from 'decimal.js';
import type { MaterialLine, OrderReadiness } from '@mom/contracts';

export interface Demand {
  order_id: string;
  order_number: string;
  order_item: { id: string; code: string; name: string } | null;
  item_id: string;
  quantity: Decimal;
  need_date: string | null;
  /** Released orders: materials reserved by inventory at release. */
  reserved: boolean;
  /** Shortage inventory reported for this released order and item. */
  reported_shortage: Decimal | null;
}

export interface Position {
  on_hand: Decimal;
  reserved: Decimal;
  available: Decimal;
  as_of: string | null;
}

export interface Supply {
  purchase_order_id: string;
  po_number: string;
  item_id: string;
  quantity: Decimal;
  expected_date: string | null;
}

export interface ItemInfo {
  id: string;
  code: string;
  name: string;
  uom: string;
}

const Z = new Decimal(0);
const fmt = (d: Decimal) =>
  d
    .toDecimalPlaces(6)
    .toFixed()
    .replace(/\.?0+$/, (m) => (m.includes('.') ? '' : m)) || '0';
const later = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : a > b ? a : b;

export function net(
  today: string,
  demands: readonly Demand[],
  positions: ReadonlyMap<string, Position>,
  supply: readonly Supply[],
  items: ReadonlyMap<string, ItemInfo>,
  ordersWithoutBom: readonly {
    order_id: string;
    order_number: string;
    order_item: Demand['order_item'];
  }[] = [],
): { materials: MaterialLine[]; readiness: OrderReadiness[] } {
  const byItem = new Map<string, Demand[]>();
  for (const d of demands) byItem.set(d.item_id, [...(byItem.get(d.item_id) ?? []), d]);
  const materials: MaterialLine[] = [];
  const orderLines = new Map<
    string,
    {
      lines: number;
      ready: number;
      ready_date: string | null;
      short: boolean;
      risk: boolean;
      d: Demand;
    }
  >();

  for (const [itemId, list] of byItem) {
    const info = items.get(itemId) ?? { id: itemId, code: '?', name: '(unknown item)', uom: '' };
    const pos = positions.get(itemId) ?? { on_hand: Z, reserved: Z, available: Z, as_of: null };
    let stock = Decimal.max(pos.available, Z);
    const queue = supply
      .filter((s) => s.item_id === itemId && s.quantity.gt(0))
      .sort((a, b) => (a.expected_date ?? '9999').localeCompare(b.expected_date ?? '9999'))
      .map((s) => ({ ...s, left: s.quantity }));
    const incoming = queue.reduce((s, x) => s.plus(x.quantity), Z);
    const sorted = [...list].sort(
      (a, b) =>
        (a.need_date ?? '9999').localeCompare(b.need_date ?? '9999') ||
        a.order_number.localeCompare(b.order_number),
    );
    let required = Z;
    let shortage = Z;
    let readyDate: string | null = null;
    let anyIncoming = false;
    const orders: MaterialLine['orders'] = [];
    for (const d of sorted) {
      required = required.plus(d.quantity);
      let need = d.reserved ? (d.reported_shortage ?? Z) : d.quantity;
      const from: ('stock' | 'incoming' | 'reserved')[] = d.reserved ? ['reserved'] : [];
      let ready: string | null = d.reserved && need.lte(0) ? today : null;
      if (need.gt(0) && stock.gt(0)) {
        const take = Decimal.min(stock, need);
        stock = stock.minus(take);
        need = need.minus(take);
        from.push('stock');
        ready = later(ready, today);
      }
      for (const s of queue) {
        if (need.lte(0)) break;
        if (s.left.lte(0)) continue;
        const take = Decimal.min(s.left, need);
        s.left = s.left.minus(take);
        need = need.minus(take);
        if (!from.includes('incoming')) from.push('incoming');
        anyIncoming = true;
        ready = later(ready ?? today, s.expected_date ?? null);
        if (s.expected_date === null) ready = null;
      }
      if (need.gt(0)) {
        shortage = shortage.plus(need);
        ready = null;
      } else if (ready === null && from.length > 0 && !from.includes('incoming')) {
        ready = today;
      }
      if (ready !== null) readyDate = later(readyDate, ready);
      orders.push({
        production_order_id: d.order_id,
        order_number: d.order_number,
        required_quantity: fmt(d.quantity),
        need_date: d.need_date,
        ready_date: ready,
        covered_from: from,
      });
      const o = orderLines.get(d.order_id) ?? {
        lines: 0,
        ready: 0,
        ready_date: null,
        short: false,
        risk: false,
        d,
      };
      o.lines += 1;
      if (ready !== null && (d.need_date === null || ready <= d.need_date)) o.ready += 1;
      else if (ready !== null) o.risk = true;
      if (ready === null) o.short = true;
      o.ready_date = ready === null ? o.ready_date : later(o.ready_date, ready);
      orderLines.set(d.order_id, o);
    }
    const status: MaterialLine['status'] = shortage.gt(0)
      ? required.gt(shortage)
        ? 'partial'
        : 'short'
      : anyIncoming
        ? 'covered_by_incoming'
        : 'ready';
    const needDate =
      sorted
        .map((d) => d.need_date)
        .filter((x): x is string => x !== null)
        .sort()[0] ?? null;
    materials.push({
      item: { id: info.id, code: info.code, name: info.name },
      uom: info.uom,
      required_quantity: fmt(required),
      on_hand_quantity: fmt(pos.on_hand),
      reserved_quantity: fmt(pos.reserved),
      available_quantity: fmt(pos.available),
      incoming_quantity: fmt(incoming),
      shortage_quantity: fmt(shortage),
      need_date: needDate,
      ready_date: shortage.gt(0) ? null : readyDate,
      status,
      orders,
      incoming: queue.map((s) => ({
        purchase_order_id: s.purchase_order_id,
        po_number: s.po_number,
        quantity: fmt(s.quantity),
        expected_date: s.expected_date,
      })),
      stock_as_of: pos.as_of,
    });
  }
  materials.sort(
    (a, b) => order(a.status) - order(b.status) || a.item.code.localeCompare(b.item.code),
  );

  const readiness: OrderReadiness[] = [...orderLines.entries()].map(([orderId, o]) => ({
    production_order_id: orderId,
    order_number: o.d.order_number,
    item: o.d.order_item,
    lines: o.lines,
    ready_lines: o.ready,
    readiness_pct: ((o.ready * 100) / Math.max(o.lines, 1)).toFixed(1),
    ready_date: o.short ? null : o.ready_date,
    status: o.short ? 'short' : o.risk ? 'at_risk' : 'ready',
  }));
  for (const x of ordersWithoutBom) {
    readiness.push({
      production_order_id: x.order_id,
      order_number: x.order_number,
      item: x.order_item,
      lines: 0,
      ready_lines: 0,
      readiness_pct: '100.0',
      ready_date: today,
      status: 'no_bom',
    });
  }
  readiness.sort((a, b) => a.order_number.localeCompare(b.order_number));
  return { materials, readiness };
}

const order = (s: MaterialLine['status']) =>
  ({ short: 0, partial: 1, covered_by_incoming: 2, ready: 3 })[s];

/** Quantity of a BOM line for `quantity` units of the parent (base quantity, scrap %). */
export function lineRequirement(
  perBase: string,
  baseQuantity: string,
  scrapPct: string,
  quantity: Decimal,
): Decimal {
  const base = new Decimal(baseQuantity || '1');
  const per = new Decimal(perBase || '0').div(base.gt(0) ? base : new Decimal(1));
  return per
    .mul(quantity)
    .mul(new Decimal(1).plus(new Decimal(scrapPct || '0').div(100)))
    .toDecimalPlaces(6);
}

// -- quantities to make --------------------------------------------------------------------------
type Qty = string | number | Decimal;
/** Target of an order in a plan: its quantity, or more when the plan over-plans it (with a reason). */
export function orderTarget(orderQuantity: Qty, planQuantity?: Qty | null): Decimal {
  const order = new Decimal(orderQuantity);
  return planQuantity === null || planQuantity === undefined
    ? order
    : Decimal.max(order, new Decimal(planQuantity));
}

/**
 * Quantity still to make: the target less the finished goods, capped by the plan's quantity. A
 * plan's quantity already leaves out what was finished when the order was planned, so finished
 * goods are never subtracted from it twice.
 */
export function quantityToMake(
  orderQuantity: Qty,
  finished: Qty,
  planQuantity?: Qty | null,
): Decimal {
  const remaining = Decimal.max(
    orderTarget(orderQuantity, planQuantity).minus(new Decimal(finished)),
    0,
  );
  return planQuantity === null || planQuantity === undefined
    ? remaining
    : Decimal.min(new Decimal(planQuantity), remaining);
}

/**
 * Quantity still to pass through one operation: like quantityToMake, but what is already through
 * the operation is its own good output or the finished goods, whichever is more.
 */
export function operationQuantityToMake(
  orderQuantity: Qty,
  finished: Qty,
  operationGood: Qty,
  planQuantity?: Qty | null,
): Decimal {
  const through = Decimal.max(new Decimal(operationGood), new Decimal(finished));
  return Decimal.min(
    quantityToMake(orderQuantity, finished, planQuantity),
    Decimal.max(orderTarget(orderQuantity, planQuantity).minus(through), 0),
  );
}
