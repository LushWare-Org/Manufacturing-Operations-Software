/**
 * Quotation comparison (plan §4.4). Every quotation is converted to the base currency with its
 * frozen rate; the landed cost is lines + charges (+ tax when configured). Each criterion is
 * scored 0–100 and combined with the policy weights; criteria without data are left out and the
 * remaining weights are renormalised. The lowest landed cost and the best score are marked — the
 * lowest price is never chosen automatically.
 */
import type { ComparisonCriterion, QuoteCompliance } from '@mom/contracts';
import { D, Decimal, lineAmounts, money, priceToBase, toBase, ZERO } from './money';

export interface CompareLine {
  rfq_line_id: string;
  quantity: string;
}
export interface CompareQuotationLine {
  id: string;
  rfq_line_id: string;
  quantity: string;
  unit_price: string;
  discount_percent: string;
  tax_rate_percent: string;
  lead_time_days: number | null;
  compliance: QuoteCompliance;
  is_alternative: boolean;
}
export interface CompareQuotation {
  id: string;
  exchange_rate: string;
  valid_until: string | null;
  lead_time_days: number | null;
  payment_days: number | null;
  warranty_months: number | null;
  charges: { amount: string }[];
  lines: CompareQuotationLine[];
  on_time_rate: string | null;
  quality_rate: string | null;
  /** Latest evaluation's total score, if evaluated. */
  evaluated_score: string | null;
  orderable: boolean;
}
export interface CompareOptions {
  weights: Partial<Record<ComparisonCriterion, number>>;
  includeTax: boolean;
  today: string;
}

export interface ComparedCell {
  rfq_line_id: string;
  quotation_line_id: string | null;
  unit_price_base: string | null;
  amount_base: string | null;
  lead_time_days: number | null;
  compliance: QuoteCompliance | null;
  is_alternative: boolean;
  is_lowest: boolean;
}
export interface ComparedQuotation {
  id: string;
  subtotal_base: Decimal;
  tax_base: Decimal;
  charges_base: Decimal;
  landed_cost_base: Decimal;
  lead_time_days: number | null;
  compliance: QuoteCompliance;
  lines_quoted: number;
  complete: boolean;
  is_expired: boolean;
  scores: Record<ComparisonCriterion, number | null>;
  weighted_score: Decimal;
  is_lowest_cost: boolean;
  is_best_score: boolean;
  cells: ComparedCell[];
}
export interface ComparisonResult {
  quotations: ComparedQuotation[];
  lowest_cost_id: string | null;
  best_score_id: string | null;
}

const CRITERIA: readonly ComparisonCriterion[] = [
  'price',
  'lead_time',
  'delivery_performance',
  'quality',
  'payment_terms',
  'warranty',
  'compliance',
];

const COMPLIANCE_RANK: Record<QuoteCompliance, number> = {
  compliant: 0,
  partial: 1,
  non_compliant: 2,
};
const COMPLIANCE_SCORE: Record<QuoteCompliance, number> = {
  compliant: 100,
  partial: 50,
  non_compliant: 0,
};

const round1 = (d: Decimal) => d.toDecimalPlaces(1, Decimal.ROUND_HALF_UP);

/** Lower is better: best / value × 100. */
function lowerBetter(value: Decimal | null, best: Decimal | null): number | null {
  if (value === null || best === null) return null;
  if (value.isZero()) return 100;
  return round1(best.dividedBy(value).times(100)).toNumber();
}
/** Higher is better: value / best × 100. */
function higherBetter(value: number | null, best: number | null): number | null {
  if (value === null || best === null) return null;
  if (best === 0) return value === 0 ? 100 : null;
  return round1(D(value).dividedBy(best).times(100)).toNumber();
}

/** Worst compliance of the quoted lines. */
function worstCompliance(lines: readonly CompareQuotationLine[]): QuoteCompliance {
  return lines.reduce<QuoteCompliance>(
    (worst, l) => (COMPLIANCE_RANK[l.compliance] > COMPLIANCE_RANK[worst] ? l.compliance : worst),
    'compliant',
  );
}

/** Weighted score over criteria that have a score; weights renormalised. */
export function weightedScore(
  scores: Partial<Record<ComparisonCriterion, number | null>>,
  weights: Partial<Record<ComparisonCriterion, number>>,
): Decimal {
  let sum = ZERO;
  let weight = ZERO;
  for (const c of CRITERIA) {
    const s = scores[c];
    const w = weights[c] ?? 0;
    if (s === null || s === undefined || w <= 0) continue;
    sum = sum.plus(D(s).times(w));
    weight = weight.plus(w);
  }
  return weight.isZero() ? ZERO : round1(sum.dividedBy(weight));
}

export function compareQuotations(
  rfqLines: readonly CompareLine[],
  quotations: readonly CompareQuotation[],
  options: CompareOptions,
): ComparisonResult {
  // Per quotation: base amounts and cells.
  const prepared = quotations.map((q) => {
    let subtotal = ZERO;
    let tax = ZERO;
    const byLine = new Map(q.lines.map((l) => [l.rfq_line_id, l]));
    const cells: ComparedCell[] = rfqLines.map((rl) => {
      const l = byLine.get(rl.rfq_line_id);
      if (!l) {
        return {
          rfq_line_id: rl.rfq_line_id,
          quotation_line_id: null,
          unit_price_base: null,
          amount_base: null,
          lead_time_days: null,
          compliance: null,
          is_alternative: false,
          is_lowest: false,
        };
      }
      const a = lineAmounts(l);
      const net = toBase(a.net, q.exchange_rate);
      subtotal = subtotal.plus(net);
      tax = tax.plus(toBase(a.tax, q.exchange_rate));
      const unitNet = D(l.unit_price)
        .times(D(100).minus(D(l.discount_percent)))
        .dividedBy(100);
      return {
        rfq_line_id: rl.rfq_line_id,
        quotation_line_id: l.id,
        unit_price_base: priceToBase(unitNet, q.exchange_rate).toFixed(),
        amount_base: net.toFixed(2),
        lead_time_days: l.lead_time_days ?? q.lead_time_days,
        compliance: l.compliance,
        is_alternative: l.is_alternative,
        is_lowest: false,
      };
    });
    const charges = toBase(
      q.charges.reduce((s, c) => s.plus(money(c.amount)), ZERO),
      q.exchange_rate,
    );
    const landed = subtotal.plus(charges).plus(options.includeTax ? tax : ZERO);
    const lineLeads = q.lines.map((l) => l.lead_time_days).filter((x): x is number => x !== null);
    const lead = q.lead_time_days ?? (lineLeads.length ? Math.max(...lineLeads) : null);
    const quoted = cells.filter((c) => c.quotation_line_id).length;
    return {
      q,
      cells,
      subtotal,
      tax,
      charges,
      landed,
      lead,
      quoted,
      complete: quoted === rfqLines.length,
      expired: q.valid_until !== null && q.valid_until < options.today,
      compliance: worstCompliance(q.lines),
    };
  });

  // Lowest unit price per line among valid offers.
  for (const rl of rfqLines) {
    const candidates = prepared
      .filter((p) => !p.expired)
      .map((p) => p.cells.find((c) => c.rfq_line_id === rl.rfq_line_id)!)
      .filter((c) => c.unit_price_base !== null && c.compliance !== 'non_compliant');
    if (!candidates.length) continue;
    const min = Decimal.min(...candidates.map((c) => D(c.unit_price_base)));
    for (const c of candidates) if (D(c.unit_price_base).equals(min)) c.is_lowest = true;
  }

  // Valid comparable offers: not expired, all lines quoted, not non-compliant.
  const valid = prepared.filter(
    (p) => !p.expired && p.complete && p.compliance !== 'non_compliant',
  );
  const minLanded = valid.length ? Decimal.min(...valid.map((p) => p.landed)) : null;
  const leads = prepared.filter((p) => !p.expired && p.lead !== null).map((p) => p.lead!);
  const minLead = leads.length ? D(Math.min(...leads)) : null;
  const pays = prepared.map((p) => p.q.payment_days).filter((x): x is number => x !== null);
  const maxPay = pays.length ? Math.max(...pays) : null;
  const warr = prepared.map((p) => p.q.warranty_months).filter((x): x is number => x !== null);
  const maxWarranty = warr.length ? Math.max(...warr) : null;

  const compared: ComparedQuotation[] = prepared.map((p) => {
    const scores: Record<ComparisonCriterion, number | null> = {
      price: p.complete ? lowerBetter(p.landed, minLanded) : null,
      lead_time: lowerBetter(p.lead === null ? null : D(p.lead), minLead),
      delivery_performance: p.q.on_time_rate === null ? null : Number(p.q.on_time_rate),
      quality: p.q.quality_rate === null ? null : Number(p.q.quality_rate),
      payment_terms: higherBetter(p.q.payment_days, maxPay),
      warranty: maxWarranty ? higherBetter(p.q.warranty_months ?? 0, maxWarranty) : null,
      compliance: COMPLIANCE_SCORE[p.compliance],
    };
    return {
      id: p.q.id,
      subtotal_base: p.subtotal,
      tax_base: p.tax,
      charges_base: p.charges,
      landed_cost_base: p.landed,
      lead_time_days: p.lead,
      compliance: p.compliance,
      lines_quoted: p.quoted,
      complete: p.complete,
      is_expired: p.expired,
      scores,
      weighted_score: weightedScore(scores, options.weights),
      is_lowest_cost: false,
      is_best_score: false,
      cells: p.cells,
    };
  });

  const eligible = compared.filter(
    (c) => !c.is_expired && c.complete && c.compliance !== 'non_compliant',
  );
  let lowest: ComparedQuotation | null = null;
  let best: ComparedQuotation | null = null;
  for (const c of eligible) {
    if (!lowest || c.landed_cost_base.lessThan(lowest.landed_cost_base)) lowest = c;
    if (!best || c.weighted_score.greaterThan(best.weighted_score)) best = c;
  }
  if (lowest) lowest.is_lowest_cost = true;
  if (best) best.is_best_score = true;
  return {
    quotations: compared,
    lowest_cost_id: lowest?.id ?? null,
    best_score_id: best?.id ?? null,
  };
}
