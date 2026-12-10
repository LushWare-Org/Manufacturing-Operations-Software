/**
 * Finance / ERP integration contract (docs/DEV_SECTIONS/K-cost-performance-management.md §8.4).
 *
 * The platform has no finance module. These are the events a finance system or an ERP adapter
 * publishes so that cost-performance-service takes exchange rates, standard costs, period
 * closings, posted cost adjustments and overhead from finance instead of from manual entry.
 * cost-performance-service consumes them (consumer group `cost_performance.finance`); nothing in
 * the platform publishes them yet.
 *
 * Every payload carries the finance system's own key (`*_id` / `posting_id`): redelivery and
 * re-posting with the same key update or skip, never duplicate. Amounts are decimal strings.
 */
import { z } from 'zod';
import { Decimal, IsoDate, Uuid } from './common';

export const FINANCE_EVENTS = {
  EXCHANGE_RATE_UPDATED: 'mom.finance.exchange_rate.updated.v1',
  STANDARD_COST_UPDATED: 'mom.finance.standard_cost.updated.v1',
  PERIOD_CLOSED: 'mom.finance.period.closed.v1',
  COST_ADJUSTMENT_POSTED: 'mom.finance.cost_adjustment.posted.v1',
  OVERHEAD_POSTED: 'mom.finance.overhead.posted.v1',
} as const;

export const FINANCE_TOPICS = {
  EXCHANGE_RATE_EVENTS: 'mom.finance.exchange_rate.events.v1',
  STANDARD_COST_EVENTS: 'mom.finance.standard_cost.events.v1',
  PERIOD_EVENTS: 'mom.finance.period.events.v1',
  COST_ADJUSTMENT_EVENTS: 'mom.finance.cost_adjustment.events.v1',
  OVERHEAD_EVENTS: 'mom.finance.overhead.events.v1',
} as const;

const Currency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. USD');
const SourceKey = z.string().trim().min(1).max(120);
const NonNegative = Decimal.refine((v) => !v.startsWith('-'), 'Must not be negative');
const Period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');

/** `data` of mom.finance.exchange_rate.updated.v1: 1 `from_currency` = `rate` `to_currency`. */
export const FinanceExchangeRateData = z
  .object({
    rate_id: SourceKey,
    from_currency: Currency,
    to_currency: Currency,
    rate: Decimal.refine((v) => Number(v) > 0, 'Must be positive'),
    effective_date: IsoDate,
  })
  .refine((d) => d.from_currency !== d.to_currency, 'Currencies must differ');
export type FinanceExchangeRateData = z.infer<typeof FinanceExchangeRateData>;

/**
 * `data` of mom.finance.standard_cost.updated.v1: the item's standard cost per unit at a plant,
 * active from `effective_from` (finance has approved it: no local approval).
 */
export const FinanceStandardCostData = z.object({
  standard_cost_id: SourceKey,
  site_id: Uuid,
  item_id: Uuid,
  currency: Currency,
  material_per_unit: NonNegative,
  labor_per_unit: NonNegative,
  machine_per_unit: NonNegative,
  overhead_per_unit: NonNegative.default('0'),
  effective_from: IsoDate,
  effective_to: IsoDate.nullable().default(null),
});
export type FinanceStandardCostData = z.infer<typeof FinanceStandardCostData>;

/** `data` of mom.finance.period.closed.v1: finance closed the plant's month. */
export const FinancePeriodClosedData = z.object({
  site_id: Uuid,
  period: Period,
  reason: z.string().max(1000).nullable().default(null),
});
export type FinancePeriodClosedData = z.infer<typeof FinancePeriodClosedData>;

/** `data` of mom.finance.cost_adjustment.posted.v1: an adjustment finance posted to an order. */
export const FinanceCostAdjustmentData = z.object({
  posting_id: SourceKey,
  order_id: Uuid,
  component: z.enum(['material', 'labor', 'machine', 'overhead', 'adjustment']),
  classification: z.enum(['direct', 'indirect']).default('direct'),
  amount: Decimal.refine((v) => Number(v) !== 0, 'Must not be zero'),
  currency: Currency,
  reason: z.string().trim().min(1).max(1000),
});
export type FinanceCostAdjustmentData = z.infer<typeof FinanceCostAdjustmentData>;

/** `data` of mom.finance.overhead.posted.v1: an overhead amount to allocate (a cost pool). */
export const FinanceOverheadData = z.object({
  posting_id: SourceKey,
  site_id: Uuid,
  pool_type: z.enum([
    'overhead',
    'indirect_labor',
    'facility',
    'shared_machine',
    'maintenance',
    'other',
  ]),
  description: z.string().trim().min(1).max(500),
  period_start: IsoDate,
  period_end: IsoDate,
  amount: NonNegative,
  currency: Currency,
});
export type FinanceOverheadData = z.infer<typeof FinanceOverheadData>;
