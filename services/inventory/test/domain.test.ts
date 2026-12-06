/** Inventory domain rules (pure): units, allocation, valuation, variance, approvals, lifecycles. */
import { describe, expect, it } from 'vitest';
import { InvalidStateTransition, ValidationFailed } from '@mom/kernel';
import {
  allocate,
  compareCandidates,
  usableOn,
  type AllocationCandidate,
} from '../src/domain/allocation';
import { D, fmt, resolveFactor, toBase, type Conversion } from '../src/domain/quantities';
import {
  ADJUSTMENT_LIFECYCLE,
  adjustmentActions,
  checkReference,
  defaultReceiptStatus,
  direction,
  LOCATION_LIFECYCLE,
  movementActions,
  RESERVATION_LIFECYCLE,
  reservationActions,
} from '../src/domain/rules';
import {
  adjustmentApproval,
  consumptionFigures,
  emptyValuation,
  valuateInbound,
  valuateOutbound,
} from '../src/domain/valuation';

const ITEM = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';

describe('unit conversion', () => {
  const conversions: Conversion[] = [
    { item_id: null, from_uom: 'KG', to_uom: 'G', factor: '1000' },
    { item_id: null, from_uom: 'BOX', to_uom: 'EA', factor: '10' },
    { item_id: ITEM, from_uom: 'BOX', to_uom: 'EA', factor: '12' },
  ];

  it('prefers item-specific conversions, then global, in either direction', () => {
    expect(resolveFactor(conversions, ITEM, 'BOX', 'EA')!.toString()).toBe('12');
    expect(resolveFactor(conversions, OTHER, 'BOX', 'EA')!.toString()).toBe('10');
    expect(resolveFactor(conversions, OTHER, 'G', 'KG')!.toString()).toBe('0.001');
    expect(resolveFactor(conversions, ITEM, 'EA', 'EA')!.toString()).toBe('1');
    expect(resolveFactor(conversions, ITEM, 'L', 'EA')).toBeNull();
  });

  it('converts exactly and refuses quantities the base unit cannot hold', () => {
    expect(fmt(toBase('2.5', '1000', 3))).toBe('2500');
    expect(fmt(toBase('3', '12', 0))).toBe('36');
    expect(() => toBase('0.5', '1', 0)).toThrow(ValidationFailed);
    expect(() => toBase('1.0000001', '1', 6)).toThrow(/more than 6 decimals/);
    // 1/12 BOX per EA rounds back exactly at the storage scale
    expect(fmt(toBase('12', D(1).dividedBy(12), 6))).toBe('1');
  });
});

describe('allocation', () => {
  const c = (over: Partial<AllocationCandidate>): AllocationCandidate => ({
    balance_id: over.balance_id ?? 'b',
    location_id: 'loc',
    location_code: over.location_code ?? 'A-01',
    lot_id: over.lot_id ?? null,
    expires_on: over.expires_on ?? null,
    received_on: over.received_on ?? null,
    last_receipt_at: over.last_receipt_at ?? null,
    free: over.free ?? '10',
  });
  const early = c({ balance_id: 'early', received_on: '2026-01-01', expires_on: '2026-12-31' });
  const soon = c({ balance_id: 'soon', received_on: '2026-03-01', expires_on: '2026-06-30' });
  const expired = c({ balance_id: 'expired', received_on: '2025-12-01', expires_on: '2026-02-01' });

  it('orders FEFO by expiry and FIFO by receipt', () => {
    expect([early, soon].sort(compareCandidates('fefo')).map((x) => x.balance_id)).toEqual([
      'soon',
      'early',
    ]);
    expect([soon, early].sort(compareCandidates('fifo')).map((x) => x.balance_id)).toEqual([
      'early',
      'soon',
    ]);
  });

  it('splits across buckets and reports the shortage', () => {
    const { picks, shortage } = allocate([early, soon], '15', 'fefo');
    expect(picks.map((p) => [p.balance_id, fmt(p.quantity)])).toEqual([
      ['soon', '10'],
      ['early', '5'],
    ]);
    expect(fmt(shortage)).toBe('0');
    const partial = allocate([early], '25', 'fifo');
    expect(fmt(partial.shortage)).toBe('15');
  });

  it('excludes lots that expire before the required date and empty buckets', () => {
    expect(usableOn(expired, '2026-03-01')).toBe(false);
    expect(usableOn(expired, null)).toBe(true);
    const { picks } = allocate(
      [expired, soon, c({ balance_id: 'empty', free: '0' })],
      '5',
      'fefo',
      { notExpiringBefore: '2026-03-01' },
    );
    expect(picks.map((p) => p.balance_id)).toEqual(['soon']);
  });
});

describe('moving average valuation', () => {
  it('moves the average on costed receipts and issues at the average', () => {
    let s = emptyValuation();
    s = valuateInbound(s, D(10), '2', null).state;
    s = valuateInbound(s, D(10), '4', null).state;
    expect(fmt(s.average)).toBe('3');
    expect(fmt(s.value)).toBe('60');
    const out = valuateOutbound(s, D(5));
    expect(fmt(out.value)).toBe('15');
    expect(fmt(out.state.value)).toBe('45');
    // uncosted receipt comes in at the current average
    const back = valuateInbound(out.state, D(5), null, '99');
    expect(fmt(back.unitCost)).toBe('3');
  });

  it('uses the fallback cost when nothing is on hand and leaves no residue on the last unit', () => {
    const first = valuateInbound(emptyValuation(), D(3), null, '7');
    expect(fmt(first.unitCost)).toBe('7');
    let s = valuateInbound(emptyValuation(), D(3), '10', null).state;
    s = valuateInbound(s, D(0.5), '1', null).state; // value 30.5, avg 8.714286
    const all = valuateOutbound(s, D(3.5));
    expect(fmt(all.value)).toBe('30.5');
    expect(fmt(all.state.value)).toBe('0');
  });
});

describe('consumption variance', () => {
  it('computes net, variance and percentage', () => {
    expect(consumptionFigures('100', '110', '4', '2')).toEqual({
      planned: '100',
      issued: '110',
      returned: '4',
      net: '106',
      wasted: '2',
      variance: '6',
      variance_pct: '6',
    });
    expect(consumptionFigures('0', '5', '0', '0').variance_pct).toBeNull();
  });
});

describe('adjustment approval', () => {
  const policy = {
    adjustment_approval_mode: 'threshold' as const,
    adjustment_value_threshold: '1000',
    adjustment_quantity_threshold: '50',
    adjustment_approval_item_types: ['finished'],
  };
  it('applies always/never and each threshold', () => {
    expect(adjustmentApproval({ ...policy, adjustment_approval_mode: 'always' }, []).required).toBe(
      true,
    );
    expect(adjustmentApproval({ ...policy, adjustment_approval_mode: 'never' }, []).required).toBe(
      false,
    );
    const small = [{ delta: '-5', value: '-50', item_type: 'raw' }];
    expect(adjustmentApproval(policy, small)).toEqual({
      required: false,
      rule: 'threshold: within limits',
    });
    expect(
      adjustmentApproval(policy, [{ delta: '-5', value: '-2000', item_type: 'raw' }]).rule,
    ).toMatch(/value 2000/);
    expect(
      adjustmentApproval(policy, [{ delta: '60', value: null, item_type: 'raw' }]).rule,
    ).toMatch(/quantity/);
    expect(
      adjustmentApproval(policy, [{ delta: '1', value: '1', item_type: 'finished' }]).rule,
    ).toMatch(/finished/);
  });
});

describe('movement rules', () => {
  it('knows directions, references and default receipt status', () => {
    expect(direction('purchase_receipt')).toBe('in');
    expect(direction('production_issue')).toBe('out');
    expect(direction('bin_transfer')).toBe('transfer');
    expect(() => checkReference('production_issue', null, null)).toThrow(/production order/);
    expect(() => checkReference('production_issue', 'production_order', ITEM)).not.toThrow();
    expect(() => checkReference('material_issue', 'maintenance_work_order', ITEM)).toThrow(
      ValidationFailed,
    );
    const base = {
      type: 'purchase_receipt' as const,
      inspectionOnReceipt: false,
      warehouseType: 'raw_material',
      lotStatus: null,
    };
    expect(defaultReceiptStatus(base)).toBe('available');
    expect(defaultReceiptStatus({ ...base, inspectionOnReceipt: true })).toBe('inspection');
    expect(defaultReceiptStatus({ ...base, warehouseType: 'quarantine' })).toBe('quarantine');
    expect(defaultReceiptStatus({ ...base, lotStatus: 'blocked' })).toBe('blocked');
    expect(
      defaultReceiptStatus({ ...base, type: 'production_receipt', inspectionOnReceipt: true }),
    ).toBe('available');
  });

  it('offers post/cancel on drafts and reverse only once on originals', () => {
    expect(movementActions('draft', false, false)).toEqual(['cancel', 'post']);
    expect(movementActions('posted', false, false)).toEqual(['reverse']);
    expect(movementActions('posted', false, true)).toEqual([]);
    expect(movementActions('posted', true, false)).toEqual([]);
    expect(movementActions('cancelled', false, false)).toEqual([]);
  });
});

describe('lifecycles', () => {
  it('reservations', () => {
    expect(RESERVATION_LIFECYCLE.target('draft', 'submit')).toBe('reserved');
    expect(RESERVATION_LIFECYCLE.target('draft', 'request_approval')).toBe('pending_approval');
    expect(RESERVATION_LIFECYCLE.target('partially_issued', 'complete')).toBe('fully_issued');
    expect(() => RESERVATION_LIFECYCLE.target('partially_issued', 'cancel')).toThrow(
      InvalidStateTransition,
    );
    expect(() => RESERVATION_LIFECYCLE.target('fully_issued', 'release')).toThrow(
      InvalidStateTransition,
    );
    expect(
      reservationActions('reserved', { issued: false, unallocated: true, open: true }),
    ).toEqual(['allocate', 'cancel', 'issue', 'release']);
    expect(
      reservationActions('partially_issued', { issued: true, unallocated: false, open: false }),
    ).toEqual(['release']);
  });

  it('adjustments and locations', () => {
    expect(ADJUSTMENT_LIFECYCLE.target('draft', 'submit')).toBe('approved');
    expect(ADJUSTMENT_LIFECYCLE.target('pending_approval', 'reject')).toBe('rejected');
    expect(() => ADJUSTMENT_LIFECYCLE.target('pending_approval', 'post')).toThrow(
      InvalidStateTransition,
    );
    expect(() => ADJUSTMENT_LIFECYCLE.target('posted', 'cancel')).toThrow(InvalidStateTransition);
    expect(adjustmentActions('posted')).toEqual([]);
    expect(LOCATION_LIFECYCLE.target('active', 'block')).toBe('blocked');
  });
});
