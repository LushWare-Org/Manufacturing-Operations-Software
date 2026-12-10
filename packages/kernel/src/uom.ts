/**
 * Unit of measure conversion, the one rule every service applies (inventory owns the catalog,
 * docs/DEV_SECTIONS/E §5.1; product definition and procurement keep a projection of it).
 *
 * A conversion row says `1 from_uom = factor × to_uom`, globally or for one item. The factor
 * from one unit to another is looked up item-specific direct, item-specific inverse, global
 * direct, global inverse; never chained, so a result always comes from one documented row.
 */
import Decimal from 'decimal.js';
import { ValidationFailed } from './errors';

export interface UomConversionRow {
  item_id: string | null;
  from_uom: string;
  to_uom: string;
  factor: string;
}

/** Decimal places quantities are stored with (numeric(18,6)). */
export const QUANTITY_SCALE = 6;

/** Factor that turns one `from` into `to`, or null when no conversion applies. */
export function resolveFactor(
  conversions: readonly UomConversionRow[],
  itemId: string,
  from: string,
  to: string,
): Decimal | null {
  if (from === to) return new Decimal(1);
  const pick = (scope: (c: UomConversionRow) => boolean): Decimal | null => {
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
 * A factor like 1 EA = 1/12 BOX gives a repeating decimal: accepted only when it rounds back
 * exactly at six decimals within 1e-9 (12 × 0.083333333333 ≈ 1).
 */
export function toBase(
  quantity: Decimal.Value,
  factor: Decimal.Value,
  baseDecimals: number = QUANTITY_SCALE,
  field = 'quantity',
): Decimal {
  let base = new Decimal(quantity).times(new Decimal(factor));
  if (base.decimalPlaces() > QUANTITY_SCALE) {
    const rounded = base.toDecimalPlaces(QUANTITY_SCALE);
    if (rounded.minus(base).abs().greaterThan('1e-9')) {
      throw precisionError(
        `The converted quantity ${base.toFixed()} needs more than ${QUANTITY_SCALE} decimals`,
        field,
        { base_quantity: base.toFixed() },
      );
    }
    base = rounded;
  }
  if (base.decimalPlaces() > baseDecimals) {
    throw precisionError(
      baseDecimals === 0
        ? `The quantity must be a whole number of base units (got ${base.toFixed()})`
        : `The quantity allows at most ${baseDecimals} decimals in the base unit (got ${base.toFixed()})`,
      field,
      { base_quantity: base.toFixed(), decimals: baseDecimals },
    );
  }
  return base;
}
