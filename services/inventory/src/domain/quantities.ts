/**
 * Exact quantity arithmetic and unit conversion (plan §5.1). No floats anywhere: every
 * quantity is a decimal.js value, stored as numeric(18,6) in the base unit of the item.
 */
import Decimal from 'decimal.js';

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

/** The conversion rule is shared by every service that accepts a unit (@mom/kernel). */
export { resolveFactor, toBase, type UomConversionRow as Conversion } from '@mom/kernel';

export const sum = (values: readonly DecimalLike[]): Decimal =>
  values.reduce<Decimal>((acc, v) => acc.plus(D(v)), new Decimal(0));

export const min = (a: Decimal, b: Decimal): Decimal => (a.lessThan(b) ? a : b);
export const max = (a: Decimal, b: Decimal): Decimal => (a.greaterThan(b) ? a : b);

/** Money / cost rounding for stored values (numeric(20,6)). */
export const money = (value: Decimal): Decimal => value.toDecimalPlaces(SCALE);
