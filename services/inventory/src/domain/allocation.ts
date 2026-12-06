/**
 * FIFO / FEFO allocation (plan §5.5). Pure: the caller loads and locks candidate balances,
 * this decides the order and the quantities.
 */
import type { AllocationStrategy } from '@mom/contracts';
import { D, Decimal, min } from './quantities';

export interface AllocationCandidate {
  balance_id: string;
  location_id: string;
  location_code: string;
  lot_id: string | null;
  /** Lot expiry (YYYY-MM-DD) or null. */
  expires_on: string | null;
  /** Lot received date (YYYY-MM-DD) or null. */
  received_on: string | null;
  /** Untracked stock: when the bucket last received stock (ISO instant) or null. */
  last_receipt_at: string | null;
  free: Decimal | string;
}

export interface AllocationPick {
  balance_id: string;
  location_id: string;
  lot_id: string | null;
  quantity: Decimal;
}

export interface AllocationRestrictions {
  /** Lots expiring before this date are excluded (YYYY-MM-DD). */
  notExpiringBefore?: string | null;
}

/** Lots with an expiry before `date` (exclusive) cannot be used on `date`. */
export const usableOn = (c: AllocationCandidate, date: string | null | undefined): boolean =>
  !date || !c.expires_on || c.expires_on >= date;

const receivedKey = (c: AllocationCandidate) =>
  c.received_on ?? (c.last_receipt_at ? c.last_receipt_at.slice(0, 10) : '9999-12-31');
const expiryKey = (c: AllocationCandidate) => c.expires_on ?? '9999-12-31';

export function compareCandidates(strategy: AllocationStrategy) {
  return (a: AllocationCandidate, b: AllocationCandidate): number => {
    const keys =
      strategy === 'fefo'
        ? [expiryKey(a).localeCompare(expiryKey(b)), receivedKey(a).localeCompare(receivedKey(b))]
        : [receivedKey(a).localeCompare(receivedKey(b)), expiryKey(a).localeCompare(expiryKey(b))];
    for (const k of keys) if (k !== 0) return k;
    const byTime = (a.last_receipt_at ?? '').localeCompare(b.last_receipt_at ?? '');
    if (byTime !== 0) return byTime;
    const byLocation = a.location_code.localeCompare(b.location_code);
    if (byLocation !== 0) return byLocation;
    return a.balance_id.localeCompare(b.balance_id);
  };
}

/**
 * Take up to `quantity` from the candidates in strategy order. Returns the picks and the
 * quantity that could not be covered (partial allocation).
 */
export function allocate(
  candidates: readonly AllocationCandidate[],
  quantity: Decimal | string,
  strategy: AllocationStrategy,
  restrictions: AllocationRestrictions = {},
): { picks: AllocationPick[]; shortage: Decimal } {
  let remaining = D(quantity);
  const picks: AllocationPick[] = [];
  const ordered = candidates
    .filter((c) => D(c.free).greaterThan(0))
    .filter((c) => usableOn(c, restrictions.notExpiringBefore))
    .sort(compareCandidates(strategy));
  for (const c of ordered) {
    if (remaining.lessThanOrEqualTo(0)) break;
    const take = min(D(c.free), remaining);
    picks.push({
      balance_id: c.balance_id,
      location_id: c.location_id,
      lot_id: c.lot_id,
      quantity: take,
    });
    remaining = remaining.minus(take);
  }
  return { picks, shortage: remaining.greaterThan(0) ? remaining : new Decimal(0) };
}
