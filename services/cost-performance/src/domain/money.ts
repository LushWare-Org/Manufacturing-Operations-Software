/**
 * Exact arithmetic for amounts, quantities, rates and ratios (plan §4.7). Every value is a
 * `Decimal`; `null` means "not calculable" and propagates (no silent zeros, rule 3).
 */
import Decimal from 'decimal.js';

export { Decimal };
export type Dec = Decimal;
export type DecimalLike = Decimal.Value;

export const D = (v: DecimalLike | null | undefined): Decimal => new Decimal(v ?? 0);
export const Dn = (v: DecimalLike | null | undefined): Decimal | null =>
  v === null || v === undefined || v === '' ? null : new Decimal(v);
export const ZERO = new Decimal(0);

/** Plain decimal text without exponent, trailing zeros trimmed. */
export const fmt = (v: Decimal): string => {
  const s = v.toFixed();
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};
export const fmtN = (v: Decimal | null | undefined): string | null =>
  v === null || v === undefined ? null : fmt(v);

/** Internal precision of stored amounts (numeric(20,4)). */
export const AMOUNT_SCALE = 4;
export const amount = (v: Decimal) => v.toDecimalPlaces(AMOUNT_SCALE, Decimal.ROUND_HALF_UP);
/** Presentation / allocation rounding to the policy's money scale. */
export const roundMoney = (v: Decimal, scale: number) =>
  v.toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
/** Ratios are stored as fractions with 6 decimals (numeric(9,6)). */
export const ratio = (v: Decimal) => v.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);

/** a / b, or null when either is unknown or b is zero. */
export function div(a: Decimal | null, b: Decimal | null): Decimal | null {
  if (a === null || b === null || b.isZero()) return null;
  return a.dividedBy(b);
}

/** Σ of the known values; null only when every value is null (or the list is empty and strict). */
export function sumKnown(values: readonly (Decimal | null)[]): Decimal {
  return values.reduce<Decimal>((s, v) => (v === null ? s : s.plus(v)), ZERO);
}

/** Σ that is null as soon as one value is unknown. */
export function sumStrict(values: readonly (Decimal | null)[]): Decimal | null {
  let s = ZERO;
  for (const v of values) {
    if (v === null) return null;
    s = s.plus(v);
  }
  return s;
}

export const mul = (...values: (Decimal | null)[]): Decimal | null =>
  values.some((v) => v === null)
    ? null
    : values.reduce<Decimal>((p, v) => p.times(v!), new Decimal(1));

/** Exchange rate lookup result: the multiplier from a source currency to the base currency. */
export interface FxRate {
  from: string;
  to: string;
  rate: Decimal;
  effectiveDate: string;
}

/**
 * Convert `value` from `currency` to `base` with the latest rate effective on `onDay`
 * (`rates` sorted by effective date descending, any order accepted). Same currency → unchanged.
 * The inverse rate is used when only base → currency exists. Unknown → null.
 */
export function convert(
  value: Decimal | null,
  currency: string,
  base: string,
  onDay: string,
  rates: readonly FxRate[],
): Decimal | null {
  if (value === null) return null;
  if (currency === base) return value;
  const pick = (from: string, to: string) =>
    rates
      .filter((r) => r.from === from && r.to === to && r.effectiveDate <= onDay)
      .sort((a, b) => (a.effectiveDate < b.effectiveDate ? 1 : -1))[0];
  const direct = pick(currency, base);
  if (direct) return value.times(direct.rate);
  const inverse = pick(base, currency);
  if (inverse && !inverse.rate.isZero()) return value.dividedBy(inverse.rate);
  return null;
}
