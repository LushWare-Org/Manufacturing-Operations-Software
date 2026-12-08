/**
 * Exact commercial arithmetic (plan §4.4, §4.6): line amounts with discount and tax, document
 * totals, currency conversion with a frozen rate, and quantity bookkeeping of PO lines. Never
 * floats: every value is a decimal.js Decimal and leaves as a string.
 *
 * Rounding: document amounts (line net, tax, totals, converted amounts) are rounded half-up to the
 * cent (2 decimals); unit prices keep up to 6 decimals; quantities 6 decimals.
 */
import Decimal from 'decimal.js';

export const D = (v: Decimal.Value | null | undefined): Decimal => new Decimal(v ?? 0);
export const ZERO = new Decimal(0);

export const money = (v: Decimal.Value): Decimal => D(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
export const price = (v: Decimal.Value): Decimal => D(v).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
export const qty = (v: Decimal.Value): Decimal => D(v).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);

/** Money as API string with two decimals ('1250.50'). */
export const fmtMoney = (v: Decimal.Value | null | undefined): string => money(v ?? 0).toFixed(2);
export const fmtMoneyOrNull = (v: Decimal.Value | null | undefined): string | null =>
  v === null || v === undefined ? null : fmtMoney(v);
/** Quantity / unit price without trailing zeros ('12.5', '4.125'). */
export const fmtNum = (v: Decimal.Value | null | undefined): string =>
  D(v ?? 0)
    .toDecimalPlaces(6, Decimal.ROUND_HALF_UP)
    .toFixed();
export const fmtNumOrNull = (v: Decimal.Value | null | undefined): string | null =>
  v === null || v === undefined ? null : fmtNum(v);
/** Unit price: at least two decimals, at most six ('4.20', '4.125'). */
export function fmtPrice(v: Decimal.Value | null | undefined): string {
  const d = price(v ?? 0);
  return d.decimalPlaces() < 2 ? d.toFixed(2) : d.toFixed();
}
export const fmtPriceOrNull = (v: Decimal.Value | null | undefined): string | null =>
  v === null || v === undefined ? null : fmtPrice(v);

export interface LineInput {
  quantity: Decimal.Value;
  unit_price: Decimal.Value;
  discount_percent?: Decimal.Value | null;
  tax_rate_percent?: Decimal.Value | null;
}
export interface LineAmounts {
  gross: Decimal;
  discount: Decimal;
  net: Decimal;
  tax: Decimal;
}

/** net = round2(quantity × price) − round2(gross × discount%); tax = round2(net × rate%). */
export function lineAmounts(l: LineInput): LineAmounts {
  const gross = money(D(l.quantity).times(D(l.unit_price)));
  const discount = money(gross.times(D(l.discount_percent)).dividedBy(100));
  const net = gross.minus(discount);
  const tax = money(net.times(D(l.tax_rate_percent)).dividedBy(100));
  return { gross, discount, net, tax };
}

export interface DocumentTotals {
  subtotal: Decimal;
  discount_total: Decimal;
  tax_total: Decimal;
  charges_total: Decimal;
  total: Decimal;
}

/** subtotal = Σ gross; total = Σ net + Σ tax + Σ charges. */
export function documentTotals(
  lines: readonly LineInput[],
  charges: readonly { amount: Decimal.Value }[],
): DocumentTotals {
  let subtotal = ZERO;
  let discount = ZERO;
  let tax = ZERO;
  for (const l of lines) {
    const a = lineAmounts(l);
    subtotal = subtotal.plus(a.gross);
    discount = discount.plus(a.discount);
    tax = tax.plus(a.tax);
  }
  const chargesTotal = charges.reduce((s, c) => s.plus(money(c.amount)), ZERO);
  return {
    subtotal,
    discount_total: discount,
    tax_total: tax,
    charges_total: chargesTotal,
    total: subtotal.minus(discount).plus(tax).plus(chargesTotal),
  };
}

/** Amount in the base currency with the document's frozen rate (rate = base units per 1 unit). */
export const toBase = (amount: Decimal.Value, rate: Decimal.Value): Decimal =>
  money(D(amount).times(D(rate)));
export const priceToBase = (unitPrice: Decimal.Value, rate: Decimal.Value): Decimal =>
  price(D(unitPrice).times(D(rate)));

/** Net unit price after discount (for inventory valuation and price history). */
export const netUnitPrice = (unitPrice: Decimal.Value, discountPercent: Decimal.Value): Decimal =>
  price(
    D(unitPrice)
      .times(D(100).minus(D(discountPercent)))
      .dividedBy(100),
  );

/** Percentage change of `after` against `before` (null when before = 0). */
export function percentChange(before: Decimal.Value, after: Decimal.Value): Decimal | null {
  const b = D(before);
  if (b.isZero()) return null;
  return D(after).minus(b).dividedBy(b).times(100);
}

// -- PO line quantities --------------------------------------------------------------------------
export interface LineQuantities {
  quantity: Decimal.Value;
  cancelled_quantity: Decimal.Value;
  accepted_quantity: Decimal.Value;
}

/** Outstanding = ordered − cancelled − accepted (never negative). */
export function outstanding(l: LineQuantities): Decimal {
  const o = D(l.quantity).minus(D(l.cancelled_quantity)).minus(D(l.accepted_quantity));
  return o.isNegative() ? ZERO : o;
}

/** The most that may still be accepted on a line, with the over-delivery tolerance. */
export function receivableLimit(
  l: LineQuantities,
  tolerancePercent: Decimal.Value,
  pending: Decimal.Value,
): Decimal {
  const open = D(l.quantity).minus(D(l.cancelled_quantity));
  const limit = open.times(D(100).plus(D(tolerancePercent))).dividedBy(100);
  const r = limit.minus(D(l.accepted_quantity)).minus(D(pending));
  return r.isNegative() ? ZERO : qty(r);
}

/** Line status from its quantities. */
export function lineStatus(
  l: LineQuantities & { received_quantity?: Decimal.Value },
  closed = false,
): 'open' | 'partially_received' | 'received' | 'cancelled' | 'closed' {
  const open = D(l.quantity).minus(D(l.cancelled_quantity));
  if (closed) return 'closed';
  if (open.lessThanOrEqualTo(0) && D(l.accepted_quantity).isZero()) return 'cancelled';
  if (D(l.accepted_quantity).greaterThanOrEqualTo(open)) return 'received';
  if (D(l.accepted_quantity).greaterThan(0) || D(l.received_quantity).greaterThan(0))
    return 'partially_received';
  return 'open';
}

/** Whole days between two dates (YYYY-MM-DD), b − a. */
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** On time = the receipt day is on or before the baseline plus the tolerance. */
export function onTime(receiptDay: string, baselineDay: string, toleranceDays: number): boolean {
  return daysBetween(baselineDay, receiptDay) <= toleranceDays;
}

export { Decimal };
