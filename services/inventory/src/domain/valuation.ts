/**
 * Moving average valuation per plant and item (plan §5.6), plus consumption variance (§5.9)
 * and the adjustment approval rule (§5.10). Pure functions over decimals.
 */
import type { AdjustmentApprovalMode } from '@mom/contracts';
import { D, Decimal, fmt, money, type DecimalLike } from './quantities';

export interface ValuationState {
  quantity: Decimal;
  value: Decimal;
  average: Decimal;
}

export const emptyValuation = (): ValuationState => ({
  quantity: new Decimal(0),
  value: new Decimal(0),
  average: new Decimal(0),
});

/**
 * Inbound `quantity`. With a unit cost the average moves; without one the stock comes in at the
 * current average (or `fallbackCost`, e.g. the standard cost, when there is no stock yet).
 * Returns the new state and the unit cost the ledger records.
 */
export function valuateInbound(
  state: ValuationState,
  quantity: Decimal,
  unitCost: DecimalLike | null,
  fallbackCost: DecimalLike | null,
): { state: ValuationState; unitCost: Decimal } {
  const cost =
    unitCost !== null && unitCost !== undefined
      ? D(unitCost)
      : state.quantity.greaterThan(0)
        ? state.average
        : D(fallbackCost ?? 0);
  const newQuantity = state.quantity.plus(quantity);
  const newValue = money(state.value.plus(quantity.times(cost)));
  const average = newQuantity.greaterThan(0)
    ? newValue.dividedBy(newQuantity).toDecimalPlaces(6)
    : cost;
  return { state: { quantity: newQuantity, value: newValue, average }, unitCost: cost };
}

/** Outbound at the current average; the last unit takes the remaining value (no residue). */
export function valuateOutbound(
  state: ValuationState,
  quantity: Decimal,
): { state: ValuationState; unitCost: Decimal; value: Decimal } {
  const newQuantity = state.quantity.minus(quantity);
  if (newQuantity.lessThanOrEqualTo(0)) {
    return {
      state: { quantity: new Decimal(0), value: new Decimal(0), average: state.average },
      unitCost: state.average,
      value: state.value,
    };
  }
  const value = money(quantity.times(state.average));
  return {
    state: {
      quantity: newQuantity,
      value: money(state.value.minus(value)),
      average: state.average,
    },
    unitCost: state.average,
    value,
  };
}

// -- consumption variance ------------------------------------------------------------------------
export interface ConsumptionFigures {
  planned: string;
  issued: string;
  returned: string;
  net: string;
  wasted: string;
  variance: string;
  variance_pct: string | null;
}

export function consumptionFigures(
  planned: DecimalLike,
  issued: DecimalLike,
  returned: DecimalLike,
  wasted: DecimalLike,
): ConsumptionFigures {
  const p = D(planned);
  const net = D(issued).minus(D(returned));
  const variance = net.minus(p);
  return {
    planned: fmt(p),
    issued: fmt(issued),
    returned: fmt(returned),
    net: fmt(net),
    wasted: fmt(wasted),
    variance: fmt(variance),
    variance_pct: p.isZero() ? null : fmt(variance.dividedBy(p).times(100).toDecimalPlaces(2)),
  };
}

// -- adjustment approval -------------------------------------------------------------------------
export interface ApprovalPolicy {
  adjustment_approval_mode: AdjustmentApprovalMode;
  adjustment_value_threshold: string | null;
  adjustment_quantity_threshold: string | null;
  adjustment_approval_item_types: readonly string[];
}

export interface ApprovalLine {
  delta: DecimalLike;
  value: DecimalLike | null;
  item_type: string;
}

/** Whether an adjustment needs approval and the rule that decided it (stored for audit). */
export function adjustmentApproval(
  policy: ApprovalPolicy,
  lines: readonly ApprovalLine[],
): { required: boolean; rule: string } {
  if (policy.adjustment_approval_mode === 'always') return { required: true, rule: 'always' };
  if (policy.adjustment_approval_mode === 'never') return { required: false, rule: 'never' };
  const reasons: string[] = [];
  const totalValue = lines.reduce((acc, l) => acc.plus(D(l.value ?? 0)), new Decimal(0)).abs();
  if (
    policy.adjustment_value_threshold !== null &&
    totalValue.greaterThan(D(policy.adjustment_value_threshold))
  ) {
    reasons.push(`value ${fmt(totalValue)} > ${fmt(policy.adjustment_value_threshold)}`);
  }
  if (
    policy.adjustment_quantity_threshold !== null &&
    lines.some((l) => D(l.delta).abs().greaterThan(D(policy.adjustment_quantity_threshold)))
  ) {
    reasons.push(`quantity > ${fmt(policy.adjustment_quantity_threshold)}`);
  }
  const types = lines
    .map((l) => l.item_type)
    .filter((t) => policy.adjustment_approval_item_types.includes(t));
  if (types.length > 0) reasons.push(`item type ${[...new Set(types)].join(', ')}`);
  return reasons.length > 0
    ? { required: true, rule: `threshold: ${reasons.join('; ')}` }
    : { required: false, rule: 'threshold: within limits' };
}
