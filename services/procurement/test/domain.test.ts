/** Pure procurement rules (plan §4, §12.1): money, quantities, comparison, approval rules, state machines. */
import { describe, expect, it } from 'vitest';
import { InvalidStateTransition } from '@mom/kernel';
import {
  resolveRule,
  ruleMatches,
  type ApprovalContext,
  type RuleRow,
} from '../src/domain/approval-rules';
import { compareQuotations, weightedScore, type CompareQuotation } from '../src/domain/comparison';
import {
  documentTotals,
  lineAmounts,
  lineStatus,
  netUnitPrice,
  onTime,
  outstanding,
  percentChange,
  priceToBase,
  receivableLimit,
  toBase,
} from '../src/domain/money';
import {
  guard,
  poActions,
  PO_FROM,
  RECEIPT_FROM,
  receiptActions,
  REQUISITION_FROM,
  requisitionActions,
  SUPPLIER_FROM,
  supplierActions,
} from '../src/domain/rules';

describe('money', () => {
  it('rounds line amounts to cents: gross, discount, net, tax', () => {
    const a = lineAmounts({
      quantity: '3',
      unit_price: '10.333',
      discount_percent: '10',
      tax_rate_percent: '8.25',
    });
    expect(a.gross.toFixed(2)).toBe('31.00');
    expect(a.discount.toFixed(2)).toBe('3.10');
    expect(a.net.toFixed(2)).toBe('27.90');
    expect(a.tax.toFixed(2)).toBe('2.30');
  });

  it('totals lines and charges', () => {
    const t = documentTotals(
      [
        { quantity: '10', unit_price: '5', tax_rate_percent: '10' },
        { quantity: '1', unit_price: '100', discount_percent: '5' },
      ],
      [{ amount: '12.5' }],
    );
    expect(t.subtotal.toFixed(2)).toBe('150.00');
    expect(t.discount_total.toFixed(2)).toBe('5.00');
    expect(t.tax_total.toFixed(2)).toBe('5.00');
    expect(t.charges_total.toFixed(2)).toBe('12.50');
    expect(t.total.toFixed(2)).toBe('162.50');
  });

  it('converts with the frozen rate and nets discounts into unit prices', () => {
    expect(toBase('100', '1.0850').toFixed(2)).toBe('108.50');
    expect(priceToBase('2.5', '1.1').toFixed()).toBe('2.75');
    expect(netUnitPrice('20', '12.5').toFixed()).toBe('17.5');
    expect(percentChange('10', '12')?.toFixed()).toBe('20');
    expect(percentChange('0', '12')).toBeNull();
  });
});

describe('PO line quantities', () => {
  const line = { quantity: '100', cancelled_quantity: '10', accepted_quantity: '30' };

  it('computes outstanding and never goes negative', () => {
    expect(outstanding(line).toFixed()).toBe('60');
    expect(outstanding({ ...line, accepted_quantity: '95' }).toFixed()).toBe('0');
  });

  it('allows the over-delivery tolerance minus what is accepted and pending', () => {
    // open 90, +5% = 94.5; minus 30 accepted, minus 4.5 pending = 60
    expect(receivableLimit(line, '5', '4.5').toFixed()).toBe('60');
    expect(receivableLimit(line, '0', '100').toFixed()).toBe('0');
  });

  it('derives the line status', () => {
    expect(lineStatus({ quantity: '10', cancelled_quantity: '0', accepted_quantity: '0' })).toBe(
      'open',
    );
    expect(lineStatus({ quantity: '10', cancelled_quantity: '0', accepted_quantity: '4' })).toBe(
      'partially_received',
    );
    expect(
      lineStatus({
        quantity: '10',
        cancelled_quantity: '0',
        accepted_quantity: '0',
        received_quantity: '2',
      }),
    ).toBe('partially_received');
    expect(lineStatus({ quantity: '10', cancelled_quantity: '2', accepted_quantity: '8' })).toBe(
      'received',
    );
    expect(lineStatus({ quantity: '10', cancelled_quantity: '10', accepted_quantity: '0' })).toBe(
      'cancelled',
    );
    expect(
      lineStatus({ quantity: '10', cancelled_quantity: '0', accepted_quantity: '3' }, true),
    ).toBe('closed');
  });

  it('measures on time against the baseline with a tolerance', () => {
    expect(onTime('2026-12-10', '2026-12-10', 0)).toBe(true);
    expect(onTime('2026-12-11', '2026-12-10', 0)).toBe(false);
    expect(onTime('2026-12-12', '2026-12-10', 2)).toBe(true);
  });
});

describe('quotation comparison', () => {
  const rfq = [
    { rfq_line_id: 'L1', quantity: '100' },
    { rfq_line_id: 'L2', quantity: '10' },
  ];
  const q = (
    id: string,
    over: Partial<CompareQuotation>,
    prices: [string, string | null],
  ): CompareQuotation => ({
    id,
    exchange_rate: '1',
    valid_until: '2027-01-31',
    lead_time_days: 10,
    payment_days: 30,
    warranty_months: 12,
    charges: [],
    on_time_rate: null,
    quality_rate: null,
    evaluated_score: null,
    orderable: true,
    lines: prices.flatMap((p, i) =>
      p === null
        ? []
        : [
            {
              id: `${id}-${i}`,
              rfq_line_id: rfq[i]!.rfq_line_id,
              quantity: rfq[i]!.quantity,
              unit_price: p,
              discount_percent: '0',
              tax_rate_percent: '0',
              lead_time_days: null,
              compliance: 'compliant' as const,
              is_alternative: false,
            },
          ],
    ),
    ...over,
  });

  it('converts currencies, adds charges and marks lowest cost and best score separately', () => {
    const result = compareQuotations(
      rfq,
      [
        q('A', { charges: [{ amount: '50' }] }, ['2', '20']), // 200 + 200 + 50 = 450
        q('B', { exchange_rate: '2', lead_time_days: 3 }, ['1', '10']), // (100 + 100) × 2 = 400
        q('C', { lead_time_days: 30 }, ['1.5', null]), // incomplete: 150
      ],
      { weights: { price: 40, lead_time: 60 }, includeTax: false, today: '2026-12-08' },
    );
    const byId = Object.fromEntries(result.quotations.map((x) => [x.id, x]));
    expect(byId.A!.landed_cost_base.toFixed(2)).toBe('450.00');
    expect(byId.B!.landed_cost_base.toFixed(2)).toBe('400.00');
    expect(byId.C!.complete).toBe(false);
    // Only complete quotations compete for lowest cost.
    expect(result.lowest_cost_id).toBe('B');
    expect(result.best_score_id).toBe('B');
  });

  it('renormalises weights over criteria that have data', () => {
    expect(
      weightedScore({ price: 80, lead_time: null }, { price: 40, lead_time: 60 }).toNumber(),
    ).toBe(80);
    expect(
      weightedScore({ price: 100, lead_time: 50 }, { price: 50, lead_time: 50 }).toNumber(),
    ).toBe(75);
    expect(weightedScore({}, { price: 50 }).toNumber()).toBe(0);
  });

  it('flags expired quotations', () => {
    const result = compareQuotations(rfq, [q('X', { valid_until: '2026-12-01' }, ['1', '1'])], {
      weights: { price: 100 },
      includeTax: false,
      today: '2026-12-08',
    });
    expect(result.quotations[0]!.is_expired).toBe(true);
  });
});

describe('approval rule resolution', () => {
  const base: RuleRow = {
    id: 'r',
    code: 'R',
    subject_type: 'purchase_order',
    site_id: null,
    department_id: null,
    category_id: null,
    procurement_type: null,
    is_emergency: null,
    supplier_risk: null,
    min_amount: '0',
    max_amount: null,
    required_levels: 1,
    priority: 100,
    status: 'active',
  };
  const ctx: ApprovalContext = {
    subject_type: 'purchase_order',
    amount_base: '25000',
    site_id: 'S1',
    department_id: 'D1',
    category_ids: ['C1'],
    procurement_type: 'standard',
    is_emergency: false,
    supplier_risk: 'medium',
  };

  it('matches amount bands as [min, max)', () => {
    expect(ruleMatches({ ...base, min_amount: '10000', max_amount: '25000' }, ctx)).toBe(false);
    expect(ruleMatches({ ...base, min_amount: '25000', max_amount: '50000' }, ctx)).toBe(true);
    expect(ruleMatches({ ...base, subject_type: 'requisition' }, ctx)).toBe(false);
    expect(ruleMatches({ ...base, status: 'inactive' }, ctx)).toBe(false);
    expect(ruleMatches({ ...base, category_id: 'C2' }, ctx)).toBe(false);
    expect(ruleMatches({ ...base, is_emergency: true }, ctx)).toBe(false);
  });

  it('picks priority, then the most specific rule, then the code', () => {
    const general = { ...base, id: 'g', code: 'B-GENERAL', required_levels: 1 };
    const plant = { ...base, id: 'p', code: 'C-PLANT', site_id: 'S1', required_levels: 2 };
    const urgent = { ...base, id: 'u', code: 'A-FIRST', priority: 10, required_levels: 3 };
    expect(resolveRule([general, plant], ctx)?.id).toBe('p');
    expect(resolveRule([general, plant, urgent], ctx)?.id).toBe('u');
    expect(resolveRule([{ ...general, site_id: 'S2' }], ctx)).toBeNull();
  });
});

describe('state machines', () => {
  it('refuses transitions from the wrong state', () => {
    expect(() => guard('purchase_order', 'issue', 'draft', PO_FROM.issue)).toThrow(
      InvalidStateTransition,
    );
    expect(() => guard('purchase_order', 'issue', 'approved', PO_FROM.issue)).not.toThrow();
  });

  it('lists the actions of each state', () => {
    expect(supplierActions('prospect')).toContain('start-evaluation');
    expect(supplierActions('active')).toContain('suspend');
    expect(SUPPLIER_FROM.activate).not.toContain('prospect');
    expect(requisitionActions('draft')).toEqual(
      expect.arrayContaining(['edit', 'submit', 'cancel']),
    );
    expect(REQUISITION_FROM.submit).not.toContain('approved');
    expect(poActions('draft', false)).toContain('submit');
    expect(poActions('draft', false)).not.toContain('issue');
    expect(receiptActions('validated')).toEqual(expect.arrayContaining(['post', 'reopen']));
    expect(receiptActions('posted')).toContain('reverse');
    expect(receiptActions('posted')).not.toContain('cancel');
    expect(RECEIPT_FROM.resend).toContain('posting_failed');
  });
});
