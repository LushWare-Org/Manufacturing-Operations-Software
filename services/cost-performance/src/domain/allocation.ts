/**
 * Shared-cost allocation (plan §4.6, rule 12): pool amount distributed in proportion to a driver,
 * rounded to the money scale, the rounding residue given to the largest driver (ties: smallest id)
 * so the shares sum to the pool exactly. Zero driver total → nothing is allocated.
 */
import { D, type Decimal, roundMoney, ZERO } from './money';

export interface DriverRow {
  id: string;
  quantity: Decimal;
}
export interface Share {
  id: string;
  quantity: Decimal;
  amount: Decimal;
}
export type AllocationOutcome =
  | { ok: true; rate: Decimal; total: Decimal; shares: Share[] }
  | { ok: false; reason: 'NO_ALLOCATION_BASIS' | 'NEGATIVE_DRIVER' };

export function allocate(
  amount: Decimal,
  drivers: readonly DriverRow[],
  scale: number,
): AllocationOutcome {
  if (drivers.some((d) => d.quantity.isNegative())) return { ok: false, reason: 'NEGATIVE_DRIVER' };
  const used = drivers.filter((d) => d.quantity.gt(0));
  const total = used.reduce((s, d) => s.plus(d.quantity), ZERO);
  if (total.isZero()) return { ok: false, reason: 'NO_ALLOCATION_BASIS' };
  const rate = amount.dividedBy(total);
  const shares = used.map((d) => ({
    id: d.id,
    quantity: d.quantity,
    amount: roundMoney(d.quantity.times(rate), scale),
  }));
  const residue = roundMoney(amount, scale).minus(shares.reduce((s, x) => s.plus(x.amount), D(0)));
  if (!residue.isZero()) {
    const largest = [...shares].sort((a, b) =>
      b.quantity.comparedTo(a.quantity) !== 0
        ? b.quantity.comparedTo(a.quantity)
        : a.id < b.id
          ? -1
          : 1,
    )[0]!;
    largest.amount = largest.amount.plus(residue);
  }
  return { ok: true, rate, total, shares };
}
