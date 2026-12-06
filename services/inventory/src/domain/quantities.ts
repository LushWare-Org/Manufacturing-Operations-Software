/**
 * Exact quantity arithmetic and unit conversion (plan §5.1). No floats anywhere: every
 * quantity is a decimal.js value, stored as numeric(18,6) in the base unit of the item.
 */
import Decimal from 'decimal.js';
import { ValidationFailed } from '@mom/kernel';

export { Decimal };
export type DecimalLike = Decimal | string | number;

export const D = (value: DecimalLike | null | undefined): Decimal =>
  value === null || value === undefined ? new Decimal(0) : new Decimal(value);

/** Minimal decimal string: "10.000000" → "10", "0.500000" → "0.5". */
export const fmt = (value: DecimalLike): string => {
  const d = D(value);
  return d.isZero() ? '0' : d.toFixed();
};
export const fmtOrNull = (value: DecimalLike | null | undefined): string | null =>
  value === null || value === undefined ? null : fmt(value);

/** Decimal places the storage format keeps. */
export const SCALE = 6;

export interface Conversion {
  item_id: string | null;
  from_uom: string;
  to_uom: string;
  factor: string;
}

/**
 * Factor that turns one `from` into `to`: item-specific direct, item-specific inverse, global
 * direct, global inverse. No chaining, so the result is always one documented row.
 */
export function resolveFactor(
  conversions: readonly Conversion[],
  itemId: string,
  from: string,
  to: string,
): Decimal | null {
  if (from === to) return new Decimal(1);
  const pick = (scope: (c: Conversion) => boolean): Decimal | null => {
    const direct = conversions.find((c) => scope(c) && c.from_uom === from && c.to_uom === to);
    if (direct) return new Decimal(direct.factor);
    const inverse = conversions.find((c) => scope(c) && c.from_uom === to && c.to_uom === from);
    if (inverse) return new Decimal(1).dividedBy(new Decimal(inverse.factor));
    return null;
  };
  return pick((c) => c.item_id === itemId) ?? pick((c) => c.item_id === null);
}

const precisionError = (message: string, field: string, details: Record<string, unknown>) =>
  new ValidationFailed(message, {
    code: 'QUANTITY_PRECISION',
    violations: [{ field, message, code: 'QUANTITY_PRECISION' }],
    details,
  });

/**
 * Base quantity of `quantity × factor`. Refused when it needs more than six decimals (never
 * rounded: stock would drift) or more decimals than the base unit allows (EA → whole units).
 */
export function toBase(
  quantity: DecimalLike,
  factor: DecimalLike,
  baseDecimals: number,
  field = 'quantity',
): Decimal {
  const base = D(quantity).times(D(factor));
  if (base.decimalPlaces() > SCALE) {
    // A conversion like 1 EA = 1/12 BOX can produce a repeating decimal: allow it only if it
    // rounds back exactly at the storage scale within 1e-9 (e.g. 12 × 0.083333333333 ≈ 1).
    const rounded = base.toDecimalPlaces(SCALE);
    if (rounded.minus(base).abs().greaterThan('1e-9')) {
      throw precisionError(
        `The converted quantity ${base.toFixed()} needs more than ${SCALE} decimals`,
        field,
        { base_quantity: base.toFixed() },
      );
    }
    return checkDecimals(rounded, baseDecimals, field);
  }
  return checkDecimals(base, baseDecimals, field);
}

function checkDecimals(base: Decimal, decimals: number, field: string): Decimal {
  if (base.decimalPlaces() > decimals) {
    throw precisionError(
      decimals === 0
        ? `The quantity must be a whole number of base units (got ${base.toFixed()})`
        : `The quantity allows at most ${decimals} decimals in the base unit (got ${base.toFixed()})`,
      field,
      { base_quantity: base.toFixed(), decimals },
    );
  }
  return base;
}

export const sum = (values: readonly DecimalLike[]): Decimal =>
  values.reduce<Decimal>((acc, v) => acc.plus(D(v)), new Decimal(0));

export const min = (a: Decimal, b: Decimal): Decimal => (a.lessThan(b) ? a : b);
export const max = (a: Decimal, b: Decimal): Decimal => (a.greaterThan(b) ? a : b);

/** Money / cost rounding for stored values (numeric(20,6)). */
export const money = (value: Decimal): Decimal => value.toDecimalPlaces(SCALE);
