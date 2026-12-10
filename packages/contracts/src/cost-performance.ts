/**
 * cost-performance-service public contract (docs/DEV_SECTIONS/K-cost-performance-management.md):
 * production order costs, rates and standard costs, machine time / utilization / OEE, downtime,
 * maintenance and quality loss costs, allocation, adjustments, periods, calculation runs and the
 * KPI catalog. Amounts and quantities are decimal strings; ratios are fractions (0..1) as strings.
 */
import { z } from 'zod';
import { Decimal, IsoDate, IsoDateTime, Uuid } from './common';
import type { Ref } from './planning';

// -- enums ---------------------------------------------------------------------------------------
export const CostComponent = z.enum([
  'material',
  'labor',
  'machine',
  'overhead',
  'adjustment',
  'scrap_loss',
  'rework',
]);
export type CostComponent = z.infer<typeof CostComponent>;
/** Components that make up the actual total (the rest are analysis lines). */
export const TOTAL_COMPONENTS: readonly CostComponent[] = [
  'material',
  'labor',
  'machine',
  'overhead',
  'adjustment',
];
export const CostClassification = z.enum(['direct', 'indirect', 'quality_loss', 'maintenance']);
export type CostClassification = z.infer<typeof CostClassification>;
export const CostType = z.enum(['actual', 'standard', 'planned', 'estimated']);
export type CostType = z.infer<typeof CostType>;
export const Completeness = z.enum(['complete', 'partial', 'incomplete']);
export type Completeness = z.infer<typeof Completeness>;

export const CalculationRunType = z.enum([
  'production_order_cost',
  'machine_performance',
  'allocation',
]);
export type CalculationRunType = z.infer<typeof CalculationRunType>;
export const CalculationRunStatus = z.enum([
  'pending',
  'running',
  'completed',
  'partially_completed',
  'failed',
  'superseded',
]);
export type CalculationRunStatus = z.infer<typeof CalculationRunStatus>;

export const TimeClass = z.enum([
  'operating',
  'setup',
  'planned_stop',
  'maintenance',
  'unplanned_stop',
  'idle',
  'not_scheduled',
  'unknown',
]);
export type TimeClass = z.infer<typeof TimeClass>;
export const OeeTreatment = z.enum(['operating', 'availability_loss', 'excluded']);
export type OeeTreatment = z.infer<typeof OeeTreatment>;

export const CpDowntimeCategory = z.enum([
  'equipment_breakdown',
  'preventive_maintenance',
  'corrective_maintenance',
  'setup_changeover',
  'material_shortage',
  'workforce_shortage',
  'quality_failure',
  'production_blockage',
  'power_interruption',
  'planned_shutdown',
  'other',
]);
export type CpDowntimeCategory = z.infer<typeof CpDowntimeCategory>;
export const CpDowntimeStatus = z.enum(['open', 'closed', 'verified']);
export type CpDowntimeStatus = z.infer<typeof CpDowntimeStatus>;
export const CpDowntimeSource = z.enum(['resources', 'maintenance', 'manual']);
export type CpDowntimeSource = z.infer<typeof CpDowntimeSource>;
export const DOWNTIME_ACTIONS = ['classify', 'resolve', 'close', 'verify'] as const;
export type CpDowntimeAction = (typeof DOWNTIME_ACTIONS)[number];

export const RateStatus = z.enum(['draft', 'pending_approval', 'active', 'rejected', 'retired']);
export type RateStatus = z.infer<typeof RateStatus>;
export const RATE_ACTIONS = ['submit', 'approve', 'reject', 'retire'] as const;
export type RateAction = (typeof RATE_ACTIONS)[number];
export const RATE_KINDS = ['labor-rates', 'machine-rates', 'standard-costs'] as const;
export type RateKind = (typeof RATE_KINDS)[number];
export const LaborRateScope = z.enum(['employee', 'job_title', 'department', 'site']);
export type LaborRateScope = z.infer<typeof LaborRateScope>;
export const MachineRateScope = z.enum(['machine', 'work_center', 'site']);
export type MachineRateScope = z.infer<typeof MachineRateScope>;
export const MachineCostMethod = z.enum(['hourly', 'metered', 'hybrid']);
export type MachineCostMethod = z.infer<typeof MachineCostMethod>;

export const AllocationDriver = z.enum([
  'machine_hours',
  'labor_hours',
  'good_quantity',
  'direct_cost',
]);
export type AllocationDriver = z.infer<typeof AllocationDriver>;
export const CostPoolType = z.enum([
  'overhead',
  'indirect_labor',
  'facility',
  'shared_machine',
  'maintenance',
  'other',
]);
export type CostPoolType = z.infer<typeof CostPoolType>;
export const CostPoolStatus = z.enum(['open', 'allocated', 'cancelled']);
export type CostPoolStatus = z.infer<typeof CostPoolStatus>;

export const CostAdjustmentStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'cancelled',
]);
export type CostAdjustmentStatus = z.infer<typeof CostAdjustmentStatus>;
export const COST_ADJUSTMENT_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'cancel',
  'reverse',
] as const;
export type CostAdjustmentAction = (typeof COST_ADJUSTMENT_ACTIONS)[number];

export const CostPeriodStatus = z.enum(['open', 'closed']);
export type CostPeriodStatus = z.infer<typeof CostPeriodStatus>;
export const IssueSeverity = z.enum(['error', 'warning', 'info']);
export type IssueSeverity = z.infer<typeof IssueSeverity>;
/** calendar: shift windows; status: day minus not-scheduled statuses; schedule: published operations. */
export const PlannedTimeBasis = z.enum(['calendar', 'status', 'schedule']);
export type PlannedTimeBasis = z.infer<typeof PlannedTimeBasis>;
export const UtilizationBasis = z.enum(['scheduled', 'calendar']);
/** Where a record came from: entered here, or posted by finance (§8.4; finance owns those). */
export const RecordSource = z.enum(['manual', 'finance']);
export type RecordSource = z.infer<typeof RecordSource>;
export type UtilizationBasis = z.infer<typeof UtilizationBasis>;

const Currency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. USD');
const NonNegative = Decimal.refine((v) => !v.startsWith('-'), 'Must not be negative');
const Pct = Decimal.refine((v) => Number(v) >= 0 && Number(v) <= 1000, 'Between 0 and 1000');
const Code = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9_.-]+$/, 'Letters, digits, _ . -');
const Name = z.string().trim().min(1).max(200);
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'HH:MM');

/** Plant / period filters shared by most reads. */
export const CpRangeQuery = z.object({
  site_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type CpRangeQuery = z.input<typeof CpRangeQuery>;
const Paging = {
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
};

// -- policy and configuration ----------------------------------------------------------------------
export const CostPolicyBody = z.strictObject({
  base_currency: Currency,
  /** Currency of inventory valuation (inventory's policy); converted when it differs. */
  inventory_currency: Currency,
  money_scale: z.number().int().min(0).max(4),
  variance_threshold_pct: Pct,
  oee_target_pct: Pct,
  utilization_target_pct: Pct,
  planned_time_basis: PlannedTimeBasis,
  utilization_basis: UtilizationBasis,
  /** Machine time classes charged to orders (operating always; setup optional). */
  charge_setup_time: z.boolean(),
  /** Separation of duties on rates, standard costs, adjustments and downtime verification. */
  sod_enabled: z.boolean(),
  /** Overtime premium from attendance (share of overtime in the employee's worked day). */
  overtime_premium_enabled: z.boolean(),
});
export type CostPolicyBody = z.input<typeof CostPolicyBody>;
export const UpdateCostPolicyBody = CostPolicyBody.partial().strict();
export type UpdateCostPolicyBody = z.input<typeof UpdateCostPolicyBody>;
export interface CostPolicy {
  base_currency: string;
  inventory_currency: string;
  money_scale: number;
  variance_threshold_pct: string;
  oee_target_pct: string;
  utilization_target_pct: string;
  planned_time_basis: PlannedTimeBasis;
  utilization_basis: UtilizationBasis;
  charge_setup_time: boolean;
  sod_enabled: boolean;
  overtime_premium_enabled: boolean;
  version: number;
  updated_at: string | null;
}

export const StatusClassificationRow = z.strictObject({
  operational_status: z.string().min(1).max(40),
  time_class: TimeClass,
  oee_treatment: OeeTreatment,
  downtime_category: CpDowntimeCategory.nullable(),
  is_planned: z.boolean(),
});
export type StatusClassificationRow = z.infer<typeof StatusClassificationRow>;
export const PutStatusClassificationsBody = z.strictObject({
  rows: z.array(StatusClassificationRow).min(1).max(40),
});
export type PutStatusClassificationsBody = z.input<typeof PutStatusClassificationsBody>;
export interface StatusClassification extends StatusClassificationRow {
  is_default: boolean;
}

export const CreateDowntimeReasonCodeBody = z.strictObject({
  code: Code,
  name: Name,
  parent_id: Uuid.nullish(),
  category: CpDowntimeCategory,
  is_planned: z.boolean().default(false),
});
export type CreateDowntimeReasonCodeBody = z.input<typeof CreateDowntimeReasonCodeBody>;
export const UpdateDowntimeReasonCodeBody = z.strictObject({
  name: Name.optional(),
  category: CpDowntimeCategory.optional(),
  is_planned: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional(),
});
export type UpdateDowntimeReasonCodeBody = z.input<typeof UpdateDowntimeReasonCodeBody>;
export interface DowntimeReasonCode {
  id: string;
  code: string;
  name: string;
  parent_id: string | null;
  path: string;
  category: CpDowntimeCategory;
  is_planned: boolean;
  status: 'active' | 'inactive';
  version: number;
}

export const PerformanceShift = z.strictObject({
  /** ISO weekday 1 = Monday … 7 = Sunday. */
  weekday: z.number().int().min(1).max(7),
  name: z.string().trim().min(1).max(40),
  start: LocalTime,
  end: LocalTime,
});
export type PerformanceShift = z.infer<typeof PerformanceShift>;
export const PutCalendarBody = z.strictObject({
  name: Name,
  shifts: z.array(PerformanceShift).max(50),
  closed_dates: z.array(IsoDate).max(400).default([]),
});
export type PutCalendarBody = z.input<typeof PutCalendarBody>;
export interface PerformanceCalendar {
  site_id: string;
  name: string;
  shifts: PerformanceShift[];
  closed_dates: string[];
  version: number;
  updated_at: string;
}

export const CreateIdealCycleTimeBody = z
  .strictObject({
    site_id: Uuid,
    machine_id: Uuid.nullish(),
    work_center_id: Uuid.nullish(),
    item_id: Uuid.nullish(),
    seconds_per_unit: Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero'),
    effective_from: IsoDate,
    effective_to: IsoDate.nullish(),
    notes: z.string().max(1000).nullish(),
  })
  .refine((b) => Boolean(b.machine_id) !== Boolean(b.work_center_id), {
    message: 'Give a machine or a work center',
    path: ['machine_id'],
  });
export type CreateIdealCycleTimeBody = z.input<typeof CreateIdealCycleTimeBody>;
export const UpdateIdealCycleTimeBody = z.strictObject({
  seconds_per_unit: Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero').optional(),
  effective_to: IsoDate.nullish(),
  status: z.enum(['active', 'inactive']).optional(),
  notes: z.string().max(1000).nullish(),
});
export type UpdateIdealCycleTimeBody = z.input<typeof UpdateIdealCycleTimeBody>;
export interface IdealCycleTime {
  id: string;
  site_id: string;
  machine: Ref | null;
  work_center: Ref | null;
  item: Ref | null;
  seconds_per_unit: string;
  effective_from: string;
  effective_to: string | null;
  status: 'active' | 'inactive';
  notes: string | null;
  version: number;
}

// -- rates and standard costs ----------------------------------------------------------------------
const Effective = {
  effective_from: IsoDate,
  effective_to: IsoDate.nullish(),
};
export const CreateLaborCostRateBody = z.strictObject({
  site_id: Uuid,
  scope: LaborRateScope,
  /** Employee, job title or department id; null for the plant default. */
  scope_id: Uuid.nullish(),
  currency: Currency.optional(),
  regular_hourly: NonNegative,
  overtime_multiplier: Decimal.refine((v) => Number(v) >= 1, 'At least 1').default('1.5'),
  shift_allowance_hourly: NonNegative.default('0'),
  employer_burden_pct: Pct.default('0'),
  notes: z.string().max(1000).nullish(),
  ...Effective,
});
export type CreateLaborCostRateBody = z.input<typeof CreateLaborCostRateBody>;
export interface LaborCostRate {
  id: string;
  site_id: string;
  scope: LaborRateScope;
  scope_id: string | null;
  scope_label: string;
  currency: string;
  /** Null when the caller may not see employee compensation. */
  regular_hourly: string | null;
  overtime_multiplier: string | null;
  shift_allowance_hourly: string | null;
  employer_burden_pct: string | null;
  effective_from: string;
  effective_to: string | null;
  status: RateStatus;
  notes: string | null;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
  allowed_actions: RateAction[];
  version: number;
}

export const CreateMachineRateBody = z
  .strictObject({
    site_id: Uuid,
    scope: MachineRateScope,
    scope_id: Uuid.nullish(),
    currency: Currency.optional(),
    method: MachineCostMethod.default('hourly'),
    operating_hourly: NonNegative.default('0'),
    consumables_hourly: NonNegative.default('0'),
    energy_rate_per_kwh: NonNegative.nullish(),
    energy_included: z.boolean().default(true),
    tooling_per_unit: NonNegative.default('0'),
    downtime_hourly: NonNegative.default('0'),
    notes: z.string().max(1000).nullish(),
    ...Effective,
  })
  .refine((b) => b.method === 'hourly' || !b.energy_included, {
    message:
      'Metered and hybrid rates add metered energy: energy cannot also be in the hourly rate',
    path: ['energy_included'],
  })
  .refine((b) => b.method === 'hourly' || b.energy_rate_per_kwh, {
    message: 'Metered and hybrid rates need an energy rate',
    path: ['energy_rate_per_kwh'],
  });
export type CreateMachineRateBody = z.input<typeof CreateMachineRateBody>;
export interface MachineRate {
  id: string;
  site_id: string;
  scope: MachineRateScope;
  scope_id: string | null;
  scope_label: string;
  currency: string;
  method: MachineCostMethod;
  operating_hourly: string;
  consumables_hourly: string;
  energy_rate_per_kwh: string | null;
  energy_included: boolean;
  tooling_per_unit: string;
  downtime_hourly: string;
  effective_from: string;
  effective_to: string | null;
  status: RateStatus;
  notes: string | null;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
  allowed_actions: RateAction[];
  version: number;
}

export const CreateStandardCostBody = z.strictObject({
  site_id: Uuid,
  item_id: Uuid,
  currency: Currency.optional(),
  material_per_unit: NonNegative.default('0'),
  labor_per_unit: NonNegative.default('0'),
  machine_per_unit: NonNegative.default('0'),
  overhead_per_unit: NonNegative.default('0'),
  notes: z.string().max(1000).nullish(),
  ...Effective,
});
export type CreateStandardCostBody = z.input<typeof CreateStandardCostBody>;
export interface StandardCost {
  id: string;
  site_id: string;
  item: Ref;
  currency: string;
  material_per_unit: string;
  labor_per_unit: string;
  machine_per_unit: string;
  overhead_per_unit: string;
  total_per_unit: string;
  effective_from: string;
  effective_to: string | null;
  status: RateStatus;
  source: RecordSource;
  notes: string | null;
  submitted_by: string | null;
  decided_by: string | null;
  decided_at: string | null;
  allowed_actions: RateAction[];
  version: number;
}

export const RateActionBody = z.strictObject({ reason: z.string().trim().max(1000).nullish() });
export type RateActionBody = z.input<typeof RateActionBody>;
export const RateListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  scope: z.string().max(40).optional(),
});
export type RateListQuery = z.input<typeof RateListQuery>;

export const CreateCpExchangeRateBody = z
  .strictObject({
    from_currency: Currency,
    to_currency: Currency,
    rate: Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero'),
    effective_date: IsoDate,
    source: z.string().trim().max(100).default('manual'),
  })
  .refine((b) => b.from_currency !== b.to_currency, {
    message: 'Currencies must differ',
    path: ['to_currency'],
  });
export type CreateCpExchangeRateBody = z.input<typeof CreateCpExchangeRateBody>;
export interface CpExchangeRate {
  id: string;
  from_currency: string;
  to_currency: string;
  rate: string;
  effective_date: string;
  source: string;
  created_at: string;
}

// -- periods ---------------------------------------------------------------------------------------
export const CreateCostPeriodBody = z.strictObject({
  site_id: Uuid,
  /** YYYY-MM */
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM'),
});
export type CreateCostPeriodBody = z.input<typeof CreateCostPeriodBody>;
export interface CostPeriod {
  id: string;
  site_id: string;
  period: string;
  start_date: string;
  end_date: string;
  status: CostPeriodStatus;
  closed_by: string | null;
  closed_at: string | null;
  open_issues: number;
  allowed_actions: ('close' | 'reopen')[];
  version: number;
}

// -- calculation runs and data quality -------------------------------------------------------------
export const CalculateOrderCostsBody = z
  .strictObject({
    order_ids: z.array(Uuid).max(50).optional(),
    site_id: Uuid.optional(),
    /** All orders of the plant with activity in [from, to] (queued). */
    from: IsoDate.optional(),
    to: IsoDate.optional(),
    reason: z.string().trim().max(1000).nullish(),
  })
  .refine((b) => (b.order_ids?.length ?? 0) > 0 || (b.site_id && b.from && b.to), {
    message: 'Give order ids, or a plant with from and to',
    path: ['order_ids'],
  });
export type CalculateOrderCostsBody = z.input<typeof CalculateOrderCostsBody>;
export const CalculatePerformanceBody = z
  .strictObject({
    site_id: Uuid,
    machine_ids: z.array(Uuid).max(200).optional(),
    from: IsoDate,
    to: IsoDate,
    reason: z.string().trim().max(1000).nullish(),
  })
  .refine((b) => b.from <= b.to, { message: 'from must not be after to', path: ['to'] });
export type CalculatePerformanceBody = z.input<typeof CalculatePerformanceBody>;
export interface CalculationResultSummary {
  runs: { id: string; subject_id: string; status: CalculationRunStatus }[];
  queued: number;
}

export interface CalculationRun {
  id: string;
  site_id: string | null;
  run_type: CalculationRunType;
  subject_type: string;
  subject_id: string | null;
  subject_label: string | null;
  period_start: string | null;
  period_end: string | null;
  status: CalculationRunStatus;
  method_version: string;
  config_version: number;
  input_digest: string | null;
  inputs: Record<string, unknown>;
  reason: string | null;
  supersedes_run_id: string | null;
  superseded_by_run_id: string | null;
  issue_count: number;
  error: string | null;
  triggered_by: string | null;
  started_at: string;
  completed_at: string | null;
}
export const CalculationRunListQuery = z.object({
  site_id: Uuid.optional(),
  run_type: CalculationRunType.optional(),
  status: z.string().max(200).optional(),
  subject_id: Uuid.optional(),
  ...Paging,
});
export type CalculationRunListQuery = z.input<typeof CalculationRunListQuery>;

export interface DataQualityIssue {
  id: string;
  site_id: string | null;
  run_id: string | null;
  subject_type: string;
  subject_id: string | null;
  subject_label: string | null;
  code: string;
  severity: IssueSeverity;
  message: string;
  details: Record<string, unknown>;
  status: 'open' | 'resolved';
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
}
export const DataQualityListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.enum(['open', 'resolved']).optional(),
  severity: IssueSeverity.optional(),
  code: z.string().max(60).optional(),
  subject_id: Uuid.optional(),
  /** Issues last raised by this calculation run. */
  run_id: Uuid.optional(),
  ...Paging,
});
export type DataQualityListQuery = z.input<typeof DataQualityListQuery>;

// -- production costs --------------------------------------------------------------------------------
export interface ComponentAmounts {
  material: string | null;
  labor: string | null;
  machine: string | null;
  overhead: string | null;
  adjustment: string | null;
  total: string | null;
}
export interface ProductionCostSummary {
  order_id: string;
  order_number: string;
  site_id: string;
  item: Ref;
  order_status: string;
  currency: string;
  planned_quantity: string;
  finished_good_quantity: string;
  scrap_quantity: string;
  rework_quantity: string;
  actual: ComponentAmounts;
  standard: ComponentAmounts | null;
  planned: ComponentAmounts | null;
  cost_per_unit: string | null;
  standard_cost_per_unit: string | null;
  variance_vs_standard: string | null;
  variance_vs_standard_pct: string | null;
  variance_vs_planned: string | null;
  cost_efficiency_pct: string | null;
  scrap_loss: string | null;
  rework_estimated: string | null;
  copq: string | null;
  completeness: Completeness;
  incomplete_components: string[];
  issue_count: number;
  run_id: string;
  calculated_at: string;
  activity_from: string | null;
  activity_to: string | null;
}
export const ProductionCostListQuery = z.object({
  site_id: Uuid.optional(),
  item_id: Uuid.optional(),
  order_status: z.string().max(200).optional(),
  completeness: Completeness.optional(),
  q: z.string().max(100).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  sort: z.enum(['recent', 'total', 'variance', 'unit_cost']).default('recent'),
  ...Paging,
});
export type ProductionCostListQuery = z.input<typeof ProductionCostListQuery>;

export interface CpCostLine {
  id: string;
  cost_type: CostType;
  component: CostComponent;
  classification: CostClassification;
  is_analysis: boolean;
  operation_code: string | null;
  machine: Ref | null;
  employee: Ref | null;
  item: Ref | null;
  lot_id: string | null;
  source_type: string;
  source_id: string | null;
  source_ref: string | null;
  quantity: string | null;
  uom: string | null;
  rate: string | null;
  amount: string | null;
  currency: string;
  method: string;
  rate_id: string | null;
  occurred_at: string | null;
  notes: string | null;
}
export interface MaterialVariance {
  item: Ref;
  substitute: boolean;
  actual_quantity: string;
  standard_quantity: string | null;
  actual_cost: string | null;
  actual_unit_cost: string | null;
  standard_price: string | null;
  price_variance: string | null;
  usage_variance: string | null;
}
export interface LaborVariance {
  operation_code: string;
  standard_hours: string | null;
  actual_hours: string;
  efficiency_pct: string | null;
  actual_cost: string | null;
}
export interface ProductionCostDetail extends ProductionCostSummary {
  lines: CpCostLine[];
  material_variances: MaterialVariance[];
  labor_variances: LaborVariance[];
  /** Labor shown per operation when the caller may not see employee compensation. */
  labor_masked: boolean;
  issues: DataQualityIssue[];
  run: CalculationRun;
  adjustments: CostAdjustment[];
}
export interface ProductionCostHistoryEntry {
  run_id: string;
  status: CalculationRunStatus;
  reason: string | null;
  calculated_at: string;
  is_current: boolean;
  actual_total: string | null;
  cost_per_unit: string | null;
  completeness: Completeness;
  input_digest: string | null;
}

export interface CostGroupRow {
  key: string;
  label: string;
  orders: number;
  quantity: string;
  material: string;
  labor: string;
  machine: string;
  overhead: string;
  adjustment: string;
  total: string;
  cost_per_unit: string | null;
  standard_total: string | null;
  variance: string | null;
}
export interface CostTrendPoint {
  period: string;
  orders: number;
  total: string;
  material: string;
  labor: string;
  machine: string;
  overhead: string;
  good_quantity: string;
  cost_per_unit: string | null;
}

// -- material and labor ----------------------------------------------------------------------------
export interface MaterialCostRow {
  item: Ref;
  orders: number;
  quantity: string;
  uom: string | null;
  cost: string | null;
  average_unit_cost: string | null;
  standard_price: string | null;
  price_variance: string | null;
  usage_variance: string | null;
  share_pct: string | null;
}
export interface PricePoint {
  occurred_at: string;
  source: 'receipt' | 'issue';
  unit_cost: string;
  quantity: string;
  movement_number: string | null;
}
export interface LaborCostRow {
  key: string;
  label: string;
  hours: string;
  standard_hours: string | null;
  cost: string | null;
  overtime_premium: string | null;
  good_quantity: string;
  productivity: string | null;
  efficiency_pct: string | null;
}

// -- machine performance and OEE -------------------------------------------------------------------
export interface LossEntry {
  kind: 'availability' | 'performance' | 'quality';
  category: string;
  seconds: string;
}
export interface TimeBreakdown {
  calendar_s: string;
  scheduled_s: string;
  planned_production_s: string;
  operating_s: string;
  setup_s: string;
  planned_stop_s: string;
  maintenance_s: string;
  unplanned_stop_s: string;
  idle_s: string;
  not_scheduled_s: string;
  unknown_s: string;
  availability_loss_s: string;
  excluded_s: string;
}
export interface OeeFigures {
  availability: string | null;
  performance: string | null;
  quality: string | null;
  oee: string | null;
  utilization: string | null;
  calendar_utilization: string | null;
  total_count: string;
  good_count: string;
  scrap_count: string;
  rework_count: string;
  ideal_s: string | null;
  suspect: boolean;
}
export interface MachinePeriodResult extends TimeBreakdown, OeeFigures {
  id: string;
  run_id: string;
  machine: Ref;
  site_id: string;
  bucket: 'day' | 'shift';
  bucket_label: string;
  bucket_start: string;
  bucket_end: string;
  operating_cost: string | null;
  energy_kwh: string | null;
  energy_cost: string | null;
  currency: string;
  downtime_events: number;
  losses: LossEntry[];
  completeness: Completeness;
  issues: { code: string; severity: IssueSeverity; message: string }[];
  ideal_source: string | null;
  calculated_at: string;
}
export interface MachinePerformanceRow extends TimeBreakdown, OeeFigures {
  machine: Ref;
  site_id: string;
  work_center_id: string | null;
  production_line_id: string | null;
  days: number;
  operating_cost: string | null;
  cost_per_operating_hour: string | null;
  energy_kwh: string | null;
  maintenance_cost: string | null;
  maintenance_cost_per_operating_hour: string | null;
  failures: number;
  mtbf_hours: string | null;
  mttr_hours: string | null;
  completeness: Completeness;
}
export const PerformanceQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  production_line_id: Uuid.optional(),
  work_center_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  bucket: z.enum(['day', 'shift']).default('day'),
  group: z.enum(['day', 'week', 'month']).default('day'),
});
export type PerformanceQuery = z.input<typeof PerformanceQuery>;
export interface OeeAggregate extends TimeBreakdown, OeeFigures {
  machines: number;
  buckets: number;
  complete_buckets: number;
  completeness: Completeness;
  methodology: OeeMethodology;
}
export interface OeeMethodology {
  planned_time_basis: PlannedTimeBasis;
  utilization_basis: UtilizationBasis;
  formulas: Record<string, string>;
  classification: StatusClassification[];
  policy_version: number;
}
export interface OeeTrendPoint extends OeeFigures {
  period: string;
  operating_s: string;
  planned_production_s: string;
  buckets: number;
}
export interface OeeLossRow {
  kind: 'availability' | 'performance' | 'quality';
  category: string;
  seconds: string;
  share_pct: string | null;
}
export interface CpReliabilityRow {
  machine: Ref;
  failures: number;
  operating_hours: string;
  repair_hours: string;
  mtbf_hours: string | null;
  mttr_hours: string | null;
}

// -- downtime ----------------------------------------------------------------------------------------
export const RecordDowntimeBody = z
  .strictObject({
    site_id: Uuid,
    machine_id: Uuid.nullish(),
    production_line_id: Uuid.nullish(),
    started_at: IsoDateTime,
    ended_at: IsoDateTime.nullish(),
    reason_id: Uuid.nullish(),
    category: CpDowntimeCategory.optional(),
    is_planned: z.boolean().optional(),
    production_order_ids: z.array(Uuid).max(20).default([]),
    maintenance_work_order_id: Uuid.nullish(),
    evidence_document_ids: z.array(Uuid).max(20).default([]),
    notes: z.string().max(4000).nullish(),
  })
  .refine((b) => Boolean(b.machine_id) || Boolean(b.production_line_id), {
    message: 'Give a machine or a production line',
    path: ['machine_id'],
  })
  .refine((b) => !b.ended_at || b.ended_at > b.started_at, {
    message: 'End must be after start',
    path: ['ended_at'],
  });
export type RecordDowntimeBody = z.input<typeof RecordDowntimeBody>;
export const ClassifyDowntimeBody = z.strictObject({
  reason_id: Uuid.nullish(),
  category: CpDowntimeCategory.optional(),
  is_planned: z.boolean().optional(),
  production_order_ids: z.array(Uuid).max(20).optional(),
  evidence_document_ids: z.array(Uuid).max(20).optional(),
  notes: z.string().max(4000).nullish(),
});
export type ClassifyDowntimeBody = z.input<typeof ClassifyDowntimeBody>;
export const ResolveDowntimeBody = z.strictObject({
  resolution: z.string().trim().min(1).max(4000),
  ended_at: IsoDateTime.nullish(),
});
export type ResolveDowntimeBody = z.input<typeof ResolveDowntimeBody>;
export interface CpDowntimeEvent {
  id: string;
  number: string;
  site_id: string;
  machine: Ref | null;
  production_line_id: string | null;
  started_at: string;
  ended_at: string | null;
  duration_s: string | null;
  category: CpDowntimeCategory;
  reason: Ref | null;
  is_planned: boolean;
  status: CpDowntimeStatus;
  source: CpDowntimeSource;
  source_refs: { type: string; id: string; ref?: string | null }[];
  operational_status: string | null;
  maintenance_work_order_id: string | null;
  production_order_ids: string[];
  evidence_document_ids: string[];
  reported_by: string | null;
  verified_by: string | null;
  verified_at: string | null;
  resolution: string | null;
  notes: string | null;
  direct_cost: string | null;
  estimated_lost_units: string | null;
  estimated_lost_value: string | null;
  allowed_actions: CpDowntimeAction[];
  version: number;
}
export const CpDowntimeListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  status: z.string().max(100).optional(),
  category: z.string().max(200).optional(),
  planned: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  source: CpDowntimeSource.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  ...Paging,
});
export type CpDowntimeListQuery = z.input<typeof CpDowntimeListQuery>;
export interface DowntimeAnalysis {
  total_s: string;
  planned_s: string;
  unplanned_s: string;
  events: number;
  average_s: string | null;
  direct_cost: string | null;
  by_category: { key: string; label: string; events: number; seconds: string }[];
  by_reason: { key: string; label: string; events: number; seconds: string }[];
  by_machine: { key: string; label: string; events: number; seconds: string }[];
  by_day: { key: string; label: string; events: number; seconds: string }[];
  recurring: { key: string; label: string; events: number; seconds: string }[];
}

// -- maintenance and quality cost ------------------------------------------------------------------
export interface MaintenanceCostAnalysis {
  currency: string;
  total: string;
  by_component: { key: string; amount: string }[];
  by_category: { key: string; amount: string; work_orders: number }[];
  by_machine: {
    machine: Ref;
    amount: string;
    preventive: string;
    corrective: string;
    work_orders: number;
    operating_hours: string | null;
    per_operating_hour: string | null;
  }[];
  by_month: { period: string; amount: string; preventive: string; corrective: string }[];
  preventive_share_pct: string | null;
  share_of_production_cost_pct: string | null;
  unconverted_currencies: string[];
}
export interface QualityCostAnalysis {
  currency: string;
  scrap_quantity: string;
  rework_quantity: string;
  good_quantity: string;
  scrap_rate: string | null;
  rework_rate: string | null;
  scrap_loss: string;
  rework_estimated: string;
  copq: string;
  by_product: { key: string; label: string; scrap_qty: string; rework_qty: string; copq: string }[];
  by_machine: { key: string; label: string; scrap_qty: string; rework_qty: string }[];
  by_defect: { key: string; label: string; defects: number; quantity: string }[];
}

// -- allocation ------------------------------------------------------------------------------------
export const CreateCostPoolBody = z.strictObject({
  site_id: Uuid,
  pool_type: CostPoolType,
  description: z.string().trim().min(1).max(500),
  period_start: IsoDate,
  period_end: IsoDate,
  amount: NonNegative,
  currency: Currency.optional(),
  source_reference: z.string().trim().max(200).nullish(),
});
export type CreateCostPoolBody = z.input<typeof CreateCostPoolBody>;
export interface CostPool {
  id: string;
  site_id: string;
  pool_type: CostPoolType;
  description: string;
  period_start: string;
  period_end: string;
  amount: string;
  currency: string;
  status: CostPoolStatus;
  source: RecordSource;
  source_reference: string | null;
  current_run_id: string | null;
  allocated_amount: string | null;
  version: number;
}
export const CreateAllocationRuleBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  pool_type: CostPoolType,
  driver: AllocationDriver,
  classification: z.enum(['indirect', 'maintenance']).default('indirect'),
});
export type CreateAllocationRuleBody = z.input<typeof CreateAllocationRuleBody>;
export const UpdateAllocationRuleBody = z.strictObject({
  name: Name.optional(),
  driver: AllocationDriver.optional(),
  status: z.enum(['active', 'inactive']).optional(),
});
export type UpdateAllocationRuleBody = z.input<typeof UpdateAllocationRuleBody>;
export interface AllocationRule {
  id: string;
  site_id: string;
  code: string;
  name: string;
  pool_type: CostPoolType;
  driver: AllocationDriver;
  classification: 'indirect' | 'maintenance';
  status: 'active' | 'inactive';
  version: number;
}
export const RunAllocationBody = z.strictObject({
  pool_id: Uuid,
  rule_id: Uuid,
  reason: z.string().trim().max(1000).nullish(),
});
export type RunAllocationBody = z.input<typeof RunAllocationBody>;
export interface AllocationResultRow {
  order_id: string;
  order_number: string;
  driver_quantity: string;
  driver_total: string;
  rate: string;
  amount: string;
}
export interface AllocationRunDetail {
  run: CalculationRun;
  pool: CostPool;
  rule: AllocationRule;
  results: AllocationResultRow[];
}

// -- adjustments -----------------------------------------------------------------------------------
export const CreateCostAdjustmentBody = z.strictObject({
  order_id: Uuid,
  component: z.enum(['material', 'labor', 'machine', 'overhead', 'adjustment']),
  classification: z.enum(['direct', 'indirect']).default('direct'),
  amount: Decimal.refine((v) => Number(v) !== 0, 'Must not be zero'),
  currency: Currency.optional(),
  reason: z.string().trim().min(1).max(1000),
});
export type CreateCostAdjustmentBody = z.input<typeof CreateCostAdjustmentBody>;
export const AdjustmentActionBody = z.strictObject({
  reason: z.string().trim().max(1000).nullish(),
});
export type AdjustmentActionBody = z.input<typeof AdjustmentActionBody>;
export interface CostAdjustment {
  id: string;
  number: string;
  site_id: string;
  order_id: string;
  order_number: string | null;
  component: string;
  classification: string;
  amount: string;
  currency: string;
  reason: string;
  status: CostAdjustmentStatus;
  source: RecordSource;
  source_reference: string | null;
  reverses_id: string | null;
  reversed_by_id: string | null;
  requested_by: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  allowed_actions: CostAdjustmentAction[];
  version: number;
  created_at: string;
}
export const CostAdjustmentListQuery = z.object({
  site_id: Uuid.optional(),
  order_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  ...Paging,
});
export type CostAdjustmentListQuery = z.input<typeof CostAdjustmentListQuery>;

// -- dashboard and KPIs ----------------------------------------------------------------------------
export interface CostPerformanceDashboard {
  currency: string;
  from: string;
  to: string;
  orders: number;
  complete_orders: number;
  total_cost: string;
  good_quantity: string;
  cost_per_unit: string | null;
  standard_total: string | null;
  variance_vs_standard: string | null;
  planned_total: string | null;
  component_share: { component: string; amount: string; share_pct: string | null }[];
  maintenance_cost: string;
  scrap_loss: string;
  rework_estimated: string;
  copq: string;
  oee: OeeFigures & { completeness: Completeness };
  downtime_s: string;
  unplanned_downtime_s: string;
  open_downtime: number;
  open_issues: number;
  highest_cost_orders: ProductionCostSummary[];
  largest_variances: ProductionCostSummary[];
  highest_cost_machines: { machine: Ref; operating_cost: string; maintenance_cost: string }[];
  lowest_oee_machines: { machine: Ref; oee: string | null; availability: string | null }[];
}
export interface KpiDefinition {
  code: string;
  name: string;
  group: string;
  formula: string;
  unit: string;
  sources: string[];
  frequency: string;
  dimensions: string[];
  basis: string;
  completeness: string;
  interpretation: string;
}
export interface CpKpiValue {
  code: string;
  value: string | null;
  unit: string;
  completeness: Completeness;
}

// -- insights (anomalies and agent observations) ----------------------------------------------------
/**
 * Detector kinds are statistical tests over calculated results (robust z-score against the
 * subject's own history); `agent_observation` is submitted by an agent or a person. Insights
 * never change costs: they point at something to look at and say why.
 */
export const InsightKind = z.enum([
  'unit_cost_outlier',
  'cost_variance',
  'oee_drop',
  'downtime_spike',
  'material_price_jump',
  'agent_observation',
]);
export type InsightKind = z.infer<typeof InsightKind>;
export const InsightStatus = z.enum(['open', 'acknowledged', 'dismissed', 'resolved']);
export type InsightStatus = z.infer<typeof InsightStatus>;
export const InsightSource = z.enum(['detector', 'agent', 'user']);
export type InsightSource = z.infer<typeof InsightSource>;
export const InsightSubject = z.enum(['production_order', 'machine', 'item', 'site']);
export type InsightSubject = z.infer<typeof InsightSubject>;
export const INSIGHT_ACTIONS = ['acknowledge', 'dismiss', 'resolve'] as const;
export type InsightAction = (typeof INSIGHT_ACTIONS)[number];

export const InsightEvidence = z.strictObject({
  label: z.string().trim().min(1).max(120),
  value: z.string().trim().max(500),
  /** What the value refers to (e.g. production_order, machine_day, event), when it is a record. */
  ref_type: z.string().max(40).nullish(),
  ref_id: z.string().max(120).nullish(),
});
export type InsightEvidence = z.infer<typeof InsightEvidence>;
export const SuggestedAction = z.strictObject({
  label: z.string().trim().min(1).max(200),
  /** Screen of the web app to open (path), when there is one. */
  href: z
    .string()
    .max(300)
    .regex(/^\/[A-Za-z0-9/_?=&.-]*$/, 'An app path')
    .nullish(),
});
export type SuggestedAction = z.infer<typeof SuggestedAction>;

export const CreateInsightBody = z.strictObject({
  site_id: Uuid,
  subject_type: InsightSubject,
  subject_id: Uuid.nullish(),
  severity: IssueSeverity.default('info'),
  title: z.string().trim().min(1).max(200),
  rationale: z.string().trim().min(1).max(4000),
  evidence: z.array(InsightEvidence).max(20).default([]),
  /** 0..1, the submitter's own confidence. */
  confidence: Decimal.refine((v) => Number(v) >= 0 && Number(v) <= 1, 'Between 0 and 1').nullish(),
  suggested_action: SuggestedAction.nullish(),
});
export type CreateInsightBody = z.input<typeof CreateInsightBody>;
export const InsightActionBody = z.strictObject({
  reason: z.string().trim().max(1000).nullish(),
});
export type InsightActionBody = z.input<typeof InsightActionBody>;
export const DetectInsightsBody = z.strictObject({
  site_id: Uuid.optional(),
  /** The day to evaluate (plant-local); default yesterday. */
  on: IsoDate.optional(),
});
export type DetectInsightsBody = z.input<typeof DetectInsightsBody>;
export const InsightListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  kind: z.string().max(200).optional(),
  ...Paging,
});
export type InsightListQuery = z.input<typeof InsightListQuery>;
export interface CostInsight {
  id: string;
  number: string;
  site_id: string;
  kind: InsightKind;
  source: InsightSource;
  severity: IssueSeverity;
  subject_type: InsightSubject;
  subject_id: string | null;
  subject_label: string | null;
  title: string;
  rationale: string;
  /** The day the insight is about (plant-local). */
  detected_on: string;
  metric: string | null;
  observed: string | null;
  expected: string | null;
  deviation_pct: string | null;
  /** Robust z-score of the observation against the baseline (detectors only). */
  score: string | null;
  confidence: string | null;
  evidence: InsightEvidence[];
  suggested_action: SuggestedAction | null;
  status: InsightStatus;
  allowed_actions: InsightAction[];
  detector_version: string | null;
  created_by: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface DetectInsightsResult {
  evaluated_on: string;
  sites: number;
  detected: number;
  updated: number;
  by_kind: Partial<Record<InsightKind, number>>;
}

// -- async contract --------------------------------------------------------------------------------
export const COST_PERFORMANCE_EVENTS = {
  PRODUCTION_COST_CALCULATED: 'mom.cost_performance.production_cost.calculated.v1',
  PRODUCTION_COST_VARIANCE_DETECTED: 'mom.cost_performance.production_cost.variance_detected.v1',
  MACHINE_PERFORMANCE_CALCULATED: 'mom.cost_performance.machine_performance.calculated.v1',
  OEE_BELOW_TARGET: 'mom.cost_performance.machine_performance.oee_below_target.v1',
  UTILIZATION_BELOW_TARGET: 'mom.cost_performance.machine_performance.utilization_below_target.v1',
  DOWNTIME_RECORDED: 'mom.cost_performance.downtime_event.recorded.v1',
  DOWNTIME_CLASSIFIED: 'mom.cost_performance.downtime_event.classified.v1',
  DOWNTIME_CLOSED: 'mom.cost_performance.downtime_event.closed.v1',
  DOWNTIME_VERIFIED: 'mom.cost_performance.downtime_event.verified.v1',
  ALLOCATION_COMPLETED: 'mom.cost_performance.cost_allocation.completed.v1',
  RATE_ACTIVATED: 'mom.cost_performance.cost_rate.activated.v1',
  ADJUSTMENT_APPROVED: 'mom.cost_performance.cost_adjustment.approved.v1',
  PERIOD_CLOSED: 'mom.cost_performance.cost_period.closed.v1',
  PERIOD_REOPENED: 'mom.cost_performance.cost_period.reopened.v1',
  DATA_QUALITY_ISSUE_DETECTED: 'mom.cost_performance.data_quality.issue_detected.v1',
  INSIGHT_DETECTED: 'mom.cost_performance.insight.detected.v1',
  INSIGHT_SUBMITTED: 'mom.cost_performance.insight.submitted.v1',
} as const;

export const COST_PERFORMANCE_TOPICS = {
  PRODUCTION_COST_EVENTS: 'mom.cost_performance.production_cost.events.v1',
  MACHINE_PERFORMANCE_EVENTS: 'mom.cost_performance.machine_performance.events.v1',
  DOWNTIME_EVENTS: 'mom.cost_performance.downtime_event.events.v1',
  ALLOCATION_EVENTS: 'mom.cost_performance.cost_allocation.events.v1',
  RATE_EVENTS: 'mom.cost_performance.cost_rate.events.v1',
  ADJUSTMENT_EVENTS: 'mom.cost_performance.cost_adjustment.events.v1',
  PERIOD_EVENTS: 'mom.cost_performance.cost_period.events.v1',
  DATA_QUALITY_EVENTS: 'mom.cost_performance.data_quality.events.v1',
  INSIGHT_EVENTS: 'mom.cost_performance.insight.events.v1',
} as const;

/** `data` of mom.resources.machine.status_interval_corrected.v1 (docs/DEV_SECTIONS/K §1.3). */
export const StatusIntervalCorrectedData = z.object({
  machine_id: Uuid,
  interval_id: Uuid,
  started_at: z.string(),
  ended_at: z.string().nullable(),
  status: z.string(),
  original_status: z.string().nullable(),
  reason_code_id: Uuid.nullable(),
  reason: z.string().nullable(),
});
export type StatusIntervalCorrectedData = z.infer<typeof StatusIntervalCorrectedData>;
