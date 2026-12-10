/**
 * planning-service public contract (docs/DEV_SECTIONS/I-planning-scheduling.md): production plans,
 * capacity plans, availability, material readiness, scheduling runs, schedules and versions,
 * revisions, priorities, planning exceptions, reports; the planning events and the feeds planning
 * consumes from workforce (planning profiles) and procurement (incoming supply).
 *
 * Request bodies and queries are Zod schemas; response views are TypeScript interfaces (the
 * integration tests check their runtime shape).
 */
import { z } from 'zod';
import { ApprovalEngine, Decimal, IsoDate, IsoDateTime, Uuid } from './common';

const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().min(1).max(200);
const Text = z.string().max(4000);
const Reason = z.string().trim().min(1, 'A reason is required').max(1000);
const Bool = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();
const Limit = (max = 200, d = 50) => z.coerce.number().int().min(1).max(max).default(d);

// -- enums ---------------------------------------------------------------------------------------
export const PriorityLevel = z.enum(['critical', 'high', 'normal', 'low']);
export type PriorityLevel = z.infer<typeof PriorityLevel>;
export const PRIORITY_RANK: Record<PriorityLevel, number> = {
  critical: 1,
  high: 2,
  normal: 3,
  low: 4,
};

export const HorizonType = z.enum(['daily', 'weekly', 'monthly', 'custom']);
export type HorizonType = z.infer<typeof HorizonType>;

export const ProductionPlanStatus = z.enum([
  'draft',
  'submitted',
  'approved',
  'released',
  'active',
  'completed',
  'suspended',
  'cancelled',
]);
export type ProductionPlanStatus = z.infer<typeof ProductionPlanStatus>;
export const PLAN_ACTIONS = [
  'submit',
  'return',
  'approve',
  'release',
  'suspend',
  'resume',
  'complete',
  'cancel',
] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number];

export const ProductionScheduleStatus = z.enum(['draft', 'published', 'archived', 'cancelled']);
export type ProductionScheduleStatus = z.infer<typeof ProductionScheduleStatus>;
export const SCHEDULE_ACTIONS = ['lock', 'unlock', 'archive', 'cancel'] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];

export const VersionStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'published',
  'superseded',
  'rejected',
  'discarded',
]);
export type VersionStatus = z.infer<typeof VersionStatus>;
export const VERSION_ACTIONS = [
  'simulate',
  'submit',
  'return',
  'approve',
  'reject',
  'publish',
  'discard',
] as const;
export type VersionAction = (typeof VERSION_ACTIONS)[number];

export const RunStatus = z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']);
export type RunStatus = z.infer<typeof RunStatus>;

export const RevisionType = z.enum([
  'manual',
  'machine_breakdown',
  'maintenance',
  'material_shortage',
  'workforce_shortage',
  'urgent_order',
  'priority_change',
  'quantity_change',
  'production_delay',
  'quality',
  'other',
]);
export type RevisionType = z.infer<typeof RevisionType>;
export const ScheduleRevisionStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'published',
  'rejected',
  'cancelled',
]);
export type ScheduleRevisionStatus = z.infer<typeof ScheduleRevisionStatus>;
export const REVISION_ACTIONS = [
  'reschedule',
  'simulate',
  'submit',
  'approve',
  'reject',
  'publish',
  'cancel',
] as const;
export type RevisionAction = (typeof REVISION_ACTIONS)[number];

export const ExceptionType = z.enum([
  'machine_breakdown',
  'machine_downtime',
  'maintenance_conflict',
  'material_shortage',
  'workforce_shortage',
  'workstation_unavailable',
  'order_changed',
  'order_cancelled',
  'quality_hold',
  'schedule_delay',
]);
export type ExceptionType = z.infer<typeof ExceptionType>;
export const ExceptionStatus = z.enum([
  'open',
  'acknowledged',
  'revision_created',
  'resolved',
  'dismissed',
]);
export type ExceptionStatus = z.infer<typeof ExceptionStatus>;
export const EXCEPTION_ACTIONS = ['acknowledge', 'resolve', 'dismiss'] as const;
export type ExceptionAction = (typeof EXCEPTION_ACTIONS)[number];
export const PlanningSeverity = z.enum(['critical', 'high', 'medium', 'low']);
export type PlanningSeverity = z.infer<typeof PlanningSeverity>;

export const ResourceType = z.enum(['machine', 'workstation', 'work_center']);
export type ResourceType = z.infer<typeof ResourceType>;

// -- strategy ------------------------------------------------------------------------------------
export const DispatchRule = z.enum([
  'priority',
  'edd',
  'fcfs',
  'spt',
  'lpt',
  'critical_ratio',
  'bottleneck',
]);
export type DispatchRule = z.infer<typeof DispatchRule>;
export const ConstraintMode = z.enum(['hard', 'warn', 'ignore']);
export type ConstraintMode = z.infer<typeof ConstraintMode>;

export const SchedulingStrategy = z.strictObject({
  /** Scheduler implementation (registered by name). */
  algorithm: z.enum(['list']).default('list'),
  direction: z.enum(['forward', 'backward']).default('forward'),
  /** infinite = preliminary load analysis; such versions are never publishable. */
  capacity_mode: z.enum(['finite', 'infinite']).default('finite'),
  dispatch_rule: DispatchRule.default('priority'),
  material_mode: ConstraintMode.default('warn'),
  labor_mode: ConstraintMode.default('warn'),
  /** Successor may start when this share of the predecessor's run is done (0 = after its end). */
  overlap_pct: z.number().min(0).max(90).default(0),
  /** Prefer keeping an item's operations on one resource in a row (fewer changeovers). */
  minimize_changeovers: z.boolean().default(true),
});
export type SchedulingStrategy = z.output<typeof SchedulingStrategy>;
export type SchedulingStrategyInput = z.input<typeof SchedulingStrategy>;

// -- policy --------------------------------------------------------------------------------------
export const PriorityWeights = z.strictObject({
  level: z.number().min(0).max(100),
  due_date: z.number().min(0).max(100),
  critical_ratio: z.number().min(0).max(100),
  progress: z.number().min(0).max(100),
  age: z.number().min(0).max(100),
  material: z.number().min(0).max(100),
  customer: z.number().min(0).max(100),
});
export type PriorityWeights = z.infer<typeof PriorityWeights>;

export const PlanningPolicyBody = z.strictObject({
  default_strategy: SchedulingStrategy.optional(),
  default_horizon_days: z.number().int().min(1).max(366).optional(),
  frozen_window_hours: z.number().int().min(0).max(720).optional(),
  require_plan_approval: z.boolean().optional(),
  require_version_approval: z.boolean().optional(),
  /** Revision types that need approval before publishing. */
  revision_types_requiring_approval: z.array(RevisionType).optional(),
  sod_submitter_cannot_approve: z.boolean().optional(),
  /** Assumed repair time of an open breakdown when no restore time is known. */
  assumed_repair_hours: z.number().int().min(1).max(720).optional(),
  priority_weights: PriorityWeights.optional(),
  /** Days before the due date from which unfinished orders escalate one level. */
  escalation_days: z.number().int().min(0).max(60).optional(),
  escalation_progress_below_pct: z.number().min(0).max(100).optional(),
  bottleneck_threshold_pct: z.number().min(1).max(200).optional(),
  underutilized_threshold_pct: z.number().min(0).max(100).optional(),
  adherence_tolerance_minutes: z.number().int().min(0).max(1440).optional(),
  stale_snapshot_hours: z.number().int().min(1).max(720).optional(),
  sync_run_max_operations: z.number().int().min(1).max(5000).optional(),
  /** Where plan and revision approvals are decided (J §13.1). */
  approval_engine: ApprovalEngine.optional(),
});
export type PlanningPolicyBody = z.input<typeof PlanningPolicyBody>;

export interface PlanningPolicy {
  default_strategy: SchedulingStrategy;
  default_horizon_days: number;
  frozen_window_hours: number;
  require_plan_approval: boolean;
  require_version_approval: boolean;
  revision_types_requiring_approval: RevisionType[];
  sod_submitter_cannot_approve: boolean;
  assumed_repair_hours: number;
  priority_weights: PriorityWeights;
  escalation_days: number;
  escalation_progress_below_pct: number;
  bottleneck_threshold_pct: number;
  underutilized_threshold_pct: number;
  adherence_tolerance_minutes: number;
  stale_snapshot_hours: number;
  sync_run_max_operations: number;
  approval_engine: ApprovalEngine;
  version: number;
  updated_at: string | null;
}

// -- shared views --------------------------------------------------------------------------------
export interface Ref {
  id: string;
  code: string;
  name: string;
}
export interface OrderRef {
  id: string;
  order_number: string;
  item: Ref | null;
  status: string;
}
export interface Paged<T> {
  items: T[];
  next_cursor: string | null;
}

// -- calendars -----------------------------------------------------------------------------------
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');
export const CalendarShiftInput = z.strictObject({
  day_of_week: z.number().int().min(1).max(7).describe('ISO day: 1 = Monday … 7 = Sunday'),
  shift_code: Code.default('S1'),
  start_time: Time,
  /** At or before start_time = the shift ends the next day. */
  end_time: Time,
  break_minutes: z.number().int().min(0).max(600).default(0),
});
export type CalendarShiftInput = z.input<typeof CalendarShiftInput>;

export const CreateCalendarBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  time_zone: z.string().max(64).nullish(),
  is_default: z.boolean().default(false),
  shifts: z.array(CalendarShiftInput).max(70).default([]),
});
export type CreateCalendarBody = z.input<typeof CreateCalendarBody>;

export const UpdateCalendarBody = z.strictObject({
  name: Name.optional(),
  time_zone: z.string().max(64).optional(),
  is_default: z.boolean().optional(),
  status: z.enum(['active', 'inactive']).optional(),
});
export const ReplaceShiftsBody = z.strictObject({
  shifts: z.array(CalendarShiftInput).max(70),
});
export const CalendarExceptionBody = z.strictObject({
  exception_date: IsoDate,
  exception_type: z.enum(['closed', 'custom_hours', 'extra_shift']),
  start_time: Time.nullish(),
  end_time: Time.nullish(),
  break_minutes: z.number().int().min(0).max(600).default(0),
  reason: z.string().max(1000).nullish(),
});
export type CalendarExceptionBody = z.input<typeof CalendarExceptionBody>;

export interface CalendarShift {
  id: string;
  day_of_week: number;
  shift_code: string;
  start_time: string;
  end_time: string;
  break_minutes: number;
}
export interface CalendarException {
  id: string;
  exception_date: string;
  exception_type: 'closed' | 'custom_hours' | 'extra_shift';
  start_time: string | null;
  end_time: string | null;
  break_minutes: number;
  reason: string | null;
}
export interface PlanningCalendar {
  id: string;
  site_id: string;
  code: string;
  name: string;
  time_zone: string;
  is_default: boolean;
  status: 'active' | 'inactive';
  weekly_minutes: number;
  shifts: CalendarShift[];
  exceptions: CalendarException[];
  version: number;
}

// -- capacity profiles, compatibility, labor, changeovers ---------------------------------------
export const CapacityProfileBody = z.strictObject({
  site_id: Uuid,
  resource_type: ResourceType,
  resource_id: Uuid,
  calendar_id: Uuid.nullish(),
  capacity_units: z.number().int().min(1).max(1000).default(1),
  efficiency_pct: Decimal.default('100'),
  is_schedulable: z.boolean().default(true),
  utilization_target_pct: Decimal.default('85'),
  notes: Text.nullish(),
});
export type CapacityProfileBody = z.input<typeof CapacityProfileBody>;
export const UpdateCapacityProfileBody = CapacityProfileBody.omit({
  site_id: true,
  resource_type: true,
  resource_id: true,
}).partial();

export interface CapacityProfile {
  id: string;
  site_id: string;
  resource_type: ResourceType;
  resource: Ref;
  calendar: Ref | null;
  capacity_units: number;
  efficiency_pct: string;
  is_schedulable: boolean;
  utilization_target_pct: string;
  notes: string | null;
  version: number;
}

export const CompatibilityRuleBody = z.strictObject({
  site_id: Uuid,
  work_center_id: Uuid.nullish(),
  operation_code: Code.nullish(),
  item_id: Uuid.nullish(),
  machine_id: Uuid,
  rule_type: z.enum(['allowed', 'preferred', 'excluded']),
  /** Speed relative to the routing's run time (1.25 = 25 % faster). */
  rate_factor: Decimal.default('1'),
  setup_minutes: Decimal.nullish(),
  reason: z.string().max(1000).nullish(),
});
export type CompatibilityRuleBody = z.input<typeof CompatibilityRuleBody>;
export const UpdateCompatibilityRuleBody = CompatibilityRuleBody.omit({ site_id: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });

export interface CompatibilityRule {
  id: string;
  site_id: string;
  work_center: Ref | null;
  operation_code: string | null;
  item: Ref | null;
  machine: Ref;
  rule_type: 'allowed' | 'preferred' | 'excluded';
  rate_factor: string;
  setup_minutes: string | null;
  reason: string | null;
  status: 'active' | 'inactive';
  version: number;
}

export const LaborRequirementBody = z.strictObject({
  site_id: Uuid,
  work_center_id: Uuid,
  operation_code: Code.nullish(),
  item_id: Uuid.nullish(),
  skill_code: Code.nullish(),
  min_level: z.number().int().min(1).max(20).default(1),
  certification_code: Code.nullish(),
  headcount: z.number().int().min(1).max(50).default(1),
  is_mandatory: z.boolean().default(true),
  notes: Text.nullish(),
});
export type LaborRequirementBody = z.input<typeof LaborRequirementBody>;
export const UpdateLaborRequirementBody = LaborRequirementBody.omit({ site_id: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });

export interface LaborRequirement {
  id: string;
  site_id: string;
  work_center: Ref;
  operation_code: string | null;
  item: Ref | null;
  skill_code: string | null;
  min_level: number;
  certification_code: string | null;
  headcount: number;
  is_mandatory: boolean;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
}

export const ChangeoverRuleBody = z.strictObject({
  site_id: Uuid,
  work_center_id: Uuid.nullish(),
  from_item_id: Uuid.nullish(),
  to_item_id: Uuid.nullish(),
  setup_minutes: Decimal,
  notes: Text.nullish(),
});
export type ChangeoverRuleBody = z.input<typeof ChangeoverRuleBody>;
export const UpdateChangeoverRuleBody = ChangeoverRuleBody.omit({ site_id: true })
  .partial()
  .extend({ status: z.enum(['active', 'inactive']).optional() });

export interface ChangeoverRule {
  id: string;
  site_id: string;
  work_center: Ref | null;
  from_item: Ref | null;
  to_item: Ref | null;
  setup_minutes: string;
  notes: string | null;
  status: 'active' | 'inactive';
  version: number;
}

export const ConfigListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(20).optional(),
});

// -- plannable orders and resources --------------------------------------------------------------
export const PlannableOrdersQuery = z.object({
  site_id: Uuid,
  q: z.string().max(100).optional(),
  /** Also orders already in a committed plan. */
  include_planned: Bool,
  limit: Limit(500, 200),
});
export interface PlannableOrder {
  id: string;
  site_id: string;
  order_number: string;
  item: Ref | null;
  uom: string;
  status: string;
  planned_quantity: string;
  finished_good_quantity: string;
  remaining_quantity: string;
  planned_start_at: string | null;
  planned_end_at: string | null;
  routing: { id: string; number: string; revision: number; operations: number } | null;
  has_bom: boolean;
  priority_level: PriorityLevel;
  committed_plan: { id: string; plan_number: string; status: ProductionPlanStatus } | null;
}

export const ResourcesQuery = z.object({ site_id: Uuid });
export interface PlanningResource {
  resource_type: ResourceType;
  id: string;
  code: string;
  name: string;
  work_center: Ref | null;
  production_line_id: string | null;
  status: string;
  live_status: string | null;
  capacity_units: number;
  efficiency_pct: string;
  is_schedulable: boolean;
  calendar: Ref | null;
  profile_id: string | null;
}

// -- production plans ----------------------------------------------------------------------------
export const PlanOrderInput = z.strictObject({
  production_order_id: Uuid,
  planned_quantity: Decimal.nullish(),
  due_date: IsoDate.nullish(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  sequence: z.number().int().min(0).max(100000).nullish(),
  priority_level: PriorityLevel.nullish(),
  over_plan_reason: z.string().max(1000).nullish(),
  notes: Text.nullish(),
});
export type PlanOrderInput = z.input<typeof PlanOrderInput>;

export const CreatePlanBody = z.strictObject({
  site_id: Uuid,
  name: Name,
  description: Text.nullish(),
  horizon_type: HorizonType.default('weekly'),
  period_start: IsoDate,
  period_end: IsoDate,
  production_line_id: Uuid.nullish(),
  department_id: Uuid.nullish(),
  priority_level: PriorityLevel.default('normal'),
  assumptions: z.array(z.string().trim().min(1).max(1000)).max(50).default([]),
  orders: z.array(PlanOrderInput).max(1000).default([]),
});
export type CreatePlanBody = z.input<typeof CreatePlanBody>;

export const UpdatePlanBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
  horizon_type: HorizonType.optional(),
  period_start: IsoDate.optional(),
  period_end: IsoDate.optional(),
  production_line_id: Uuid.nullable().optional(),
  department_id: Uuid.nullable().optional(),
  priority_level: PriorityLevel.optional(),
  assumptions: z.array(z.string().trim().min(1).max(1000)).max(50).optional(),
  change_reason: z.string().max(1000).nullish(),
});
export type UpdatePlanBody = z.input<typeof UpdatePlanBody>;

export const ReplacePlanOrdersBody = z.strictObject({
  orders: z.array(PlanOrderInput).max(1000),
  change_reason: z.string().max(1000).nullish(),
});
export type ReplacePlanOrdersBody = z.input<typeof ReplacePlanOrdersBody>;

export const PlanActionBody = z.strictObject({ reason: z.string().max(1000).nullish() });
export const CreateScenarioBody = z.strictObject({
  scenario_name: Name,
  /** Copy the base plan's orders (default) or start empty. */
  copy_orders: z.boolean().default(true),
});
export type CreateScenarioBody = z.input<typeof CreateScenarioBody>;

export const ProductionPlanListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  q: z.string().max(100).optional(),
  scenarios: Bool,
  base_plan_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type ProductionPlanListQuery = z.input<typeof ProductionPlanListQuery>;

export interface PlanOrderView {
  id: string;
  production_order: OrderRef;
  uom: string;
  planned_quantity: string;
  order_quantity: string;
  finished_good_quantity: string;
  remaining_quantity: string;
  due_date: string | null;
  planned_start_at: string | null;
  planned_end_at: string | null;
  sequence: number;
  priority_level: PriorityLevel | null;
  over_plan_reason: string | null;
  notes: string | null;
  scheduled_end_at: string | null;
  actual_end_at: string | null;
}

export interface ProductionPlan {
  id: string;
  site_id: string;
  plan_number: string;
  name: string;
  description: string | null;
  horizon_type: HorizonType;
  period_start: string;
  period_end: string;
  production_line_id: string | null;
  department_id: string | null;
  status: ProductionPlanStatus;
  priority_level: PriorityLevel;
  assumptions: string[];
  revision_no: number;
  is_scenario: boolean;
  base_plan_id: string | null;
  scenario_name: string | null;
  order_count: number;
  total_planned_quantity: string;
  submitted_by: string | null;
  submitted_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  released_at: string | null;
  status_reason: string | null;
  /** Where its approval is decided; null until it is submitted for approval (J §13.1). */
  approval_engine: ApprovalEngine | null;
  allowed_actions: PlanAction[];
  version: number;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

export interface ProductionPlanDetail extends ProductionPlan {
  orders: PlanOrderView[];
  scenarios: {
    id: string;
    plan_number: string;
    scenario_name: string | null;
    status: ProductionPlanStatus;
  }[];
  schedules: { id: string; schedule_number: string; status: ProductionScheduleStatus }[];
  latest_evaluation: PlanEvaluation | null;
}

export interface ProductionPlanVersion {
  id: string;
  revision_no: number;
  reason: string | null;
  snapshot: Record<string, unknown>;
  created_by: string | null;
  created_at: string;
}

// -- evaluation (capacity, materials, labor) -----------------------------------------------------
export interface CapacityBucket {
  resource_type: ResourceType;
  resource_id: string;
  resource_code: string;
  resource_name: string;
  work_center_id: string | null;
  bucket_start: string;
  bucket_end: string;
  bucket_label: string;
  /** Bucket length × capacity units (24/7). */
  theoretical_minutes: string;
  /** Working-calendar time × capacity units. */
  scheduled_minutes: string;
  /** Scheduled − maintenance − downtime, × efficiency. */
  available_minutes: string;
  /** Active reservations of published schedules. */
  committed_minutes: string;
  /** Load of the plan / version being evaluated. */
  required_minutes: string;
  /** Actual production time of the bucket (operation progress). */
  utilized_minutes: string;
  /** Available − committed − required (negative = overload). */
  remaining_minutes: string;
  utilization_pct: string | null;
  overloaded: boolean;
  underutilized: boolean;
}

export interface ResourceLoad {
  resource_type: ResourceType;
  resource_id: string;
  resource_code: string;
  resource_name: string;
  available_minutes: string;
  committed_minutes: string;
  required_minutes: string;
  utilization_pct: string | null;
  overloaded_buckets: number;
  is_bottleneck: boolean;
}

export interface MaterialLine {
  item: Ref;
  uom: string;
  required_quantity: string;
  on_hand_quantity: string;
  reserved_quantity: string;
  available_quantity: string;
  incoming_quantity: string;
  shortage_quantity: string;
  need_date: string | null;
  ready_date: string | null;
  status: 'ready' | 'partial' | 'covered_by_incoming' | 'short';
  orders: {
    production_order_id: string;
    order_number: string;
    required_quantity: string;
    need_date: string | null;
    ready_date: string | null;
    covered_from: ('stock' | 'incoming' | 'reserved')[];
  }[];
  incoming: {
    purchase_order_id: string;
    po_number: string;
    quantity: string;
    expected_date: string | null;
  }[];
  stock_as_of: string | null;
}

export interface OrderReadiness {
  production_order_id: string;
  order_number: string;
  item: Ref | null;
  lines: number;
  ready_lines: number;
  readiness_pct: string;
  ready_date: string | null;
  status: 'ready' | 'at_risk' | 'short' | 'no_bom';
}

export interface LaborLine {
  work_center: Ref | null;
  skill_code: string | null;
  min_level: number;
  certification_code: string | null;
  required_minutes: string;
  qualified_employees: number;
  available_minutes: string;
  shortage_minutes: string;
}

export interface PlanIssue {
  severity: PlanningSeverity;
  code: string;
  message: string;
  production_order_id?: string | null;
  resource_id?: string | null;
  item_id?: string | null;
}

export interface PlanEvaluation {
  id: string;
  plan_id: string;
  plan_revision_no: number;
  evaluated_at: string;
  evaluated_by: string | null;
  sources: Record<string, string | null>;
  summary: {
    orders: number;
    operations: number;
    required_minutes: string;
    available_minutes: string;
    capacity_utilization_pct: string | null;
    overloaded_resources: number;
    bottlenecks: string[];
    material_readiness_pct: string | null;
    short_items: number;
    labor_shortage_minutes: string;
    feasible: boolean;
  };
  capacity: ResourceLoad[];
  buckets: CapacityBucket[];
  materials: MaterialLine[];
  readiness: OrderReadiness[];
  labor: LaborLine[];
  issues: PlanIssue[];
}

export interface PlanComparison {
  base: { plan: ProductionPlan; evaluation: PlanEvaluation | null };
  other: { plan: ProductionPlan; evaluation: PlanEvaluation | null };
  orders_only_in_base: string[];
  orders_only_in_other: string[];
  quantity_differences: { order_number: string; base: string; other: string }[];
}

export interface PlanProgress {
  plan_id: string;
  orders: {
    production_order_id: string;
    order_number: string;
    planned_quantity: string;
    finished_good_quantity: string;
    progress_pct: string;
    due_date: string | null;
    scheduled_end_at: string | null;
    actual_end_at: string | null;
    status: string;
    on_time: boolean | null;
  }[];
  planned_quantity: string;
  finished_good_quantity: string;
  progress_pct: string;
}

// -- capacity plans ------------------------------------------------------------------------------
export const CapacityBucketSize = z.enum(['day', 'week', 'month']);
export const CapacityOverride = z.strictObject({
  resource_type: ResourceType,
  resource_id: Uuid,
  capacity_units: z.number().int().min(0).max(1000).nullish(),
  efficiency_pct: Decimal.nullish(),
  extra_minutes_per_day: z.number().int().min(0).max(1440).nullish(),
});
export const CreateCapacityPlanBody = z.strictObject({
  site_id: Uuid,
  name: Name,
  source_type: z.enum(['plan', 'schedule_version', 'open_orders']),
  plan_id: Uuid.nullish(),
  schedule_version_id: Uuid.nullish(),
  window_start: IsoDate,
  window_end: IsoDate,
  bucket: CapacityBucketSize.default('day'),
  overrides: z.array(CapacityOverride).max(500).default([]),
  notes: Text.nullish(),
});
export type CreateCapacityPlanBody = z.input<typeof CreateCapacityPlanBody>;
export const UpdateCapacityPlanBody = CreateCapacityPlanBody.omit({ site_id: true }).partial();

export interface CapacityPlan {
  id: string;
  site_id: string;
  capacity_plan_number: string;
  name: string;
  source_type: 'plan' | 'schedule_version' | 'open_orders';
  plan_id: string | null;
  schedule_version_id: string | null;
  window_start: string;
  window_end: string;
  bucket: 'day' | 'week' | 'month';
  overrides: z.infer<typeof CapacityOverride>[];
  notes: string | null;
  status: 'draft' | 'calculated';
  last_calculated_at: string | null;
  summary: {
    available_minutes: string;
    committed_minutes: string;
    required_minutes: string;
    utilization_pct: string | null;
    overloaded_resources: number;
    underutilized_resources: number;
    bottlenecks: string[];
  } | null;
  version: number;
  created_at: string;
}
export interface CapacityPlanDetail extends CapacityPlan {
  resources: ResourceLoad[];
  buckets: CapacityBucket[];
}

// -- availability --------------------------------------------------------------------------------
export const ResourceAvailabilityQuery = z.object({
  site_id: Uuid,
  from: IsoDateTime,
  to: IsoDateTime,
  work_center_id: Uuid.optional(),
});
export type ResourceAvailabilityQuery = z.input<typeof ResourceAvailabilityQuery>;

export interface Interval {
  start: string;
  end: string;
}
export interface ResourceAvailability {
  resource_type: ResourceType;
  id: string;
  code: string;
  name: string;
  work_center: Ref | null;
  lifecycle_status: string | null;
  live_status: string | null;
  down_since: string | null;
  working: Interval[];
  maintenance: (Interval & {
    work_order_id: string;
    number: string;
    title: string;
    status: string;
  })[];
  downtime: Interval[];
  reservations: (Interval & {
    reservation_id: string;
    schedule_id: string;
    version_id: string;
    order_number: string | null;
    operation_code: string | null;
  })[];
  free: Interval[];
  working_minutes: number;
  reserved_minutes: number;
  free_minutes: number;
  alternatives: Ref[];
}
export interface WorkforceAvailability {
  employee_id: string;
  employee_number: string;
  display_name: string;
  shifts: (Interval & { shift_code: string | null })[];
  unavailable: (Interval & { type: string })[];
  assignments: (Interval & { order_number: string | null; operation_code: string | null })[];
  skills: { skill_code: string; level: number; valid_until: string | null }[];
  certifications: { code: string; expires_on: string | null }[];
  rostered_minutes: number;
  assigned_minutes: number;
  profile_published_at: string | null;
}
export interface SkillCoverage {
  requirement_id: string;
  work_center: Ref;
  operation_code: string | null;
  skill_code: string | null;
  min_level: number;
  certification_code: string | null;
  headcount: number;
  qualified_employees: number;
  qualified_rostered_minutes: number;
  status: 'covered' | 'thin' | 'gap';
}

export const ResourceAvailabilityCheckBody = z.strictObject({
  site_id: Uuid,
  resource_type: z.enum(['machine', 'workstation', 'work_center', 'employee']),
  resource_id: Uuid,
  start_at: IsoDateTime,
  end_at: IsoDateTime,
});
export type ResourceAvailabilityCheckBody = z.input<typeof ResourceAvailabilityCheckBody>;
export interface ResourceAvailabilityCheck {
  available: boolean;
  reasons: { code: string; message: string; start: string | null; end: string | null }[];
}

export const ReservationQuery = z.object({
  site_id: Uuid.optional(),
  resource_id: Uuid.optional(),
  schedule_id: Uuid.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  status: z.enum(['active', 'released']).optional(),
  limit: Limit(1000, 500),
});
export interface Reservation {
  id: string;
  site_id: string;
  resource_type: string;
  resource: Ref;
  slot_no: number;
  schedule_id: string;
  schedule_number: string;
  version_id: string;
  version_no: number;
  scheduled_operation_id: string;
  order_number: string | null;
  operation_code: string | null;
  start_at: string;
  end_at: string;
  status: 'active' | 'released';
  released_at: string | null;
  released_reason: string | null;
}

// -- materials -----------------------------------------------------------------------------------
export const MaterialCheckBody = z.strictObject({
  site_id: Uuid,
  plan_id: Uuid.nullish(),
  production_order_ids: z.array(Uuid).max(1000).nullish(),
});
export type MaterialCheckBody = z.input<typeof MaterialCheckBody>;
export interface MaterialCheck {
  as_of: string;
  materials: MaterialLine[];
  readiness: OrderReadiness[];
  readiness_pct: string | null;
}
export const MaterialQuery = z.object({
  site_id: Uuid,
  plan_id: Uuid.optional(),
});
export const ProcurementRequestBody = z.strictObject({
  site_id: Uuid,
  item_id: Uuid,
  quantity: Decimal,
  need_date: IsoDate.nullish(),
  plan_id: Uuid.nullish(),
  production_order_ids: z.array(Uuid).max(200).default([]),
  notes: Text.nullish(),
});
export type ProcurementRequestBody = z.input<typeof ProcurementRequestBody>;
export interface ProcurementRequest {
  id: string;
  site_id: string;
  request_number: string;
  item: Ref;
  quantity: string;
  uom: string;
  need_date: string | null;
  plan_id: string | null;
  production_order_ids: string[];
  notes: string | null;
  status: 'requested';
  requested_by: string;
  requested_at: string;
}

// -- scheduling runs -----------------------------------------------------------------------------
export const CreateRunBody = z.strictObject({
  site_id: Uuid.nullish(),
  plan_id: Uuid.nullish(),
  /** Schedule to add the new draft version to (default: a new schedule for the plan). */
  schedule_id: Uuid.nullish(),
  production_order_ids: z.array(Uuid).max(2000).nullish(),
  name: Name.nullish(),
  horizon_start: IsoDateTime.nullish(),
  horizon_end: IsoDateTime.nullish(),
  strategy: SchedulingStrategy.partial().nullish(),
  /** Queue for the background worker instead of running in the request. */
  async: z.boolean().default(false),
});
export type CreateRunBody = z.input<typeof CreateRunBody>;

export const RunListQuery = z.object({
  site_id: Uuid.optional(),
  schedule_id: Uuid.optional(),
  plan_id: Uuid.optional(),
  status: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

export interface Explanation {
  /** Why the start time: the binding constraint. */
  start_reason:
    | 'horizon'
    | 'release'
    | 'predecessor'
    | 'material'
    | 'resource_busy'
    | 'calendar'
    | 'labor'
    | 'pinned'
    | 'due_date';
  start_detail: string;
  chosen: string | null;
  chosen_reason: string;
  candidates: {
    resource_id: string;
    resource_code: string;
    outcome:
      'chosen' | 'later_finish' | 'excluded' | 'not_schedulable' | 'no_working_time' | 'no_labor';
    earliest_finish: string | null;
    note: string | null;
  }[];
  constraints: string[];
}

export interface UnscheduledOperation {
  production_order_id: string;
  order_number: string;
  op_key: string;
  operation_code: string | null;
  reason_code: string;
  reason: string;
}

export interface SchedulingSummary {
  operations: number;
  scheduled: number;
  unscheduled: number;
  makespan_minutes: number;
  late_orders: number;
  total_tardiness_minutes: number;
  changeovers: number;
  setup_minutes: number;
  utilization_pct: Record<string, string>;
  bottleneck_resource_id: string | null;
  hard_conflicts: number;
  soft_conflicts: number;
}

export interface SchedulingRun {
  id: string;
  site_id: string;
  run_number: string;
  schedule_id: string | null;
  base_version_id: string | null;
  result_version_id: string | null;
  plan_id: string | null;
  revision_id: string | null;
  strategy: SchedulingStrategy;
  horizon_start: string;
  horizon_end: string;
  status: RunStatus;
  is_feasible: boolean | null;
  scheduled_count: number;
  unscheduled_count: number;
  summary: SchedulingSummary | null;
  error_code: string | null;
  error_message: string | null;
  input_digest: string | null;
  requested_by: string;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  version: number;
}
export interface SchedulingRunDetail extends SchedulingRun {
  diagnostics: {
    unscheduled: UnscheduledOperation[];
    bottlenecks: { resource_id: string; resource_code: string; utilization_pct: string }[];
    warnings: string[];
    sources: Record<string, string | null>;
  } | null;
}

// -- schedules and versions ----------------------------------------------------------------------
export const CreateProductionScheduleBody = z.strictObject({
  site_id: Uuid,
  name: Name,
  plan_id: Uuid.nullish(),
  horizon_start: IsoDateTime,
  horizon_end: IsoDateTime,
});
export type CreateProductionScheduleBody = z.input<typeof CreateProductionScheduleBody>;

export const ProductionScheduleListQuery = z.object({
  site_id: Uuid.optional(),
  plan_id: Uuid.optional(),
  status: z.string().max(100).optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

export const VersionActionBody = z.strictObject({ reason: z.string().max(1000).nullish() });

export const MoveOperationBody = z.strictObject({
  start_at: IsoDateTime.optional(),
  resource_type: ResourceType.optional(),
  resource_id: Uuid.optional(),
  slot_no: z.number().int().min(1).max(1000).optional(),
  is_pinned: z.boolean().optional(),
  /** Move the operation's successors later when they would start before it ends. */
  cascade: z.boolean().default(true),
});
export type MoveOperationBody = z.input<typeof MoveOperationBody>;

export const GanttQuery = z.object({
  version_id: Uuid.optional(),
  view: z.enum(['machine', 'order', 'work_center', 'employee']).default('machine'),
});
export const CompareQuery = z.object({ base: Uuid, target: Uuid });

export interface ScheduleConflict {
  id: string;
  scheduled_operation_id: string | null;
  conflict_type: string;
  severity: 'hard' | 'soft';
  resource_type: string | null;
  resource_id: string | null;
  message: string;
  details: Record<string, unknown>;
}

export interface ScheduledOperation {
  id: string;
  version_id: string;
  production_order_id: string;
  order_number: string;
  item: Ref | null;
  op_key: string;
  operation_code: string | null;
  sequence: number;
  name: string;
  work_center: Ref | null;
  resource_type: ResourceType | null;
  resource: Ref | null;
  slot_no: number;
  quantity: string;
  setup_minutes: string;
  run_minutes: string;
  changeover_minutes: string;
  start_at: string | null;
  end_at: string | null;
  status: 'scheduled' | 'unscheduled' | 'in_progress' | 'completed';
  is_pinned: boolean;
  predecessor_keys: string[];
  due_at: string | null;
  priority_level: PriorityLevel | null;
  priority_score: string | null;
  material_ready_at: string | null;
  late_minutes: number;
  explanation: Explanation | null;
  constraint_flags: string[];
  labor: { employee_id: string; display_name: string; skill_code: string | null }[];
  actual: {
    status: string;
    actual_start_at: string | null;
    actual_end_at: string | null;
    good_quantity: string;
  } | null;
  version: number;
}

export interface ScheduleVersion {
  id: string;
  schedule_id: string;
  version_no: number;
  kind: 'initial' | 'revision' | 'manual';
  parent_version_id: string | null;
  run_id: string | null;
  revision_id: string | null;
  status: VersionStatus;
  is_feasible: boolean;
  analysis_only: boolean;
  hard_conflicts: number;
  soft_conflicts: number;
  metrics: SchedulingSummary | null;
  strategy: SchedulingStrategy | null;
  validated_at: string | null;
  submitted_by: string | null;
  submitted_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  published_by: string | null;
  published_at: string | null;
  superseded_at: string | null;
  status_reason: string | null;
  operation_count: number;
  allowed_actions: VersionAction[];
  version: number;
  created_at: string;
  created_by: string | null;
}
export interface ScheduleVersionDetail extends ScheduleVersion {
  operations: ScheduledOperation[];
  conflicts: ScheduleConflict[];
}

export interface ProductionSchedule {
  id: string;
  site_id: string;
  schedule_number: string;
  name: string;
  plan: { id: string; plan_number: string; name: string } | null;
  horizon_start: string;
  horizon_end: string;
  status: ProductionScheduleStatus;
  published_version_id: string | null;
  published_version_no: number | null;
  latest_version_id: string | null;
  original_version_id: string | null;
  is_locked: boolean;
  locked_by: string | null;
  locked_at: string | null;
  lock_reason: string | null;
  open_exceptions: number;
  allowed_actions: ScheduleAction[];
  version: number;
  created_at: string;
  updated_at: string;
}
export interface ProductionScheduleDetail extends ProductionSchedule {
  versions: ScheduleVersion[];
  revisions: ScheduleRevision[];
}

export interface GanttRow {
  key: string;
  label: string;
  sublabel: string | null;
  kind: 'machine' | 'workstation' | 'work_center' | 'order' | 'employee';
  blocks: (Interval & { kind: 'maintenance' | 'downtime' | 'reserved_elsewhere'; label: string })[];
}
export interface GanttBar {
  id: string;
  row_key: string;
  start: string;
  end: string;
  label: string;
  order_number: string;
  operation_code: string | null;
  status: string;
  is_pinned: boolean;
  late_minutes: number;
  conflict: 'hard' | 'soft' | null;
  predecessor_ids: string[];
}
export interface Gantt {
  schedule_id: string;
  version_id: string;
  version_no: number;
  version_status: VersionStatus;
  view: 'machine' | 'order' | 'work_center' | 'employee';
  window: Interval;
  rows: GanttRow[];
  bars: GanttBar[];
  working: Record<string, Interval[]>;
}

export interface OperationChange {
  production_order_id: string;
  order_number: string;
  op_key: string;
  operation_code: string | null;
  change_type: 'added' | 'removed' | 'retimed' | 'reassigned' | 'requantified';
  old_values: Record<string, unknown> | null;
  new_values: Record<string, unknown> | null;
  start_shift_minutes: number | null;
  end_shift_minutes: number | null;
}
export interface VersionComparison {
  base: ScheduleVersion;
  target: ScheduleVersion;
  changes: OperationChange[];
  orders: {
    production_order_id: string;
    order_number: string;
    base_end_at: string | null;
    target_end_at: string | null;
    delta_minutes: number | null;
    due_at: string | null;
    late_in_base: boolean;
    late_in_target: boolean;
  }[];
  summary: {
    added: number;
    removed: number;
    retimed: number;
    reassigned: number;
    requantified: number;
  };
}

export interface ScheduleActuals {
  schedule_id: string;
  version_id: string | null;
  operations: {
    scheduled_operation_id: string;
    order_number: string;
    operation_code: string | null;
    planned_start_at: string | null;
    planned_end_at: string | null;
    actual_start_at: string | null;
    actual_end_at: string | null;
    start_deviation_minutes: number | null;
    status: string;
    adherent: boolean | null;
  }[];
  adherence_pct: string | null;
}

// -- revisions -----------------------------------------------------------------------------------
export const CreateRevisionBody = z.strictObject({
  revision_type: RevisionType,
  scope: z.enum(['partial', 'full']).default('partial'),
  reason: Reason,
  exception_ids: z.array(Uuid).max(50).default([]),
  /** Partial scope: operations to reschedule (plus their successors). */
  operation_ids: z.array(Uuid).max(2000).default([]),
  /** Orders to add (urgent orders) — must be plannable. */
  add_order_ids: z.array(Uuid).max(200).default([]),
  /** Orders to remove (cancelled). */
  remove_order_ids: z.array(Uuid).max(200).default([]),
  /** Machines / workstations to treat as unavailable in the window (breakdowns). */
  blocked_resources: z
    .array(
      z.strictObject({
        resource_id: Uuid,
        start_at: IsoDateTime,
        end_at: IsoDateTime,
      }),
    )
    .max(50)
    .default([]),
});
export type CreateRevisionBody = z.input<typeof CreateRevisionBody>;

export const RevisionActionBody = z.strictObject({
  reason: z.string().max(1000).nullish(),
  strategy: SchedulingStrategy.partial().nullish(),
});
export const RevisionListQuery = z.object({
  site_id: Uuid.optional(),
  schedule_id: Uuid.optional(),
  status: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

export interface RevisionImpact {
  computed_at: string;
  changed_operations: number;
  orders_affected: number;
  orders_later: number;
  orders_earlier: number;
  newly_late_orders: string[];
  resolved_late_orders: string[];
  max_delay_minutes: number;
  resources_changed: number;
  orders: VersionComparison['orders'];
}

export interface ScheduleRevision {
  id: string;
  site_id: string;
  schedule_id: string;
  schedule_number: string;
  revision_number: string;
  base_version_id: string;
  proposed_version_id: string;
  revision_type: RevisionType;
  scope: 'partial' | 'full';
  reason: string;
  trigger: Record<string, unknown>;
  exception_ids: string[];
  status: ScheduleRevisionStatus;
  requires_approval: boolean;
  impact: RevisionImpact | null;
  initiated_kind: 'user' | 'system' | 'agent';
  submitted_by: string | null;
  submitted_at: string | null;
  approved_by: string | null;
  approved_at: string | null;
  rejected_reason: string | null;
  published_at: string | null;
  /** Where its approval is decided; null until it is submitted for approval (J §13.1). */
  approval_engine: ApprovalEngine | null;
  allowed_actions: RevisionAction[];
  version: number;
  created_at: string;
  created_by: string | null;
}
export interface ScheduleRevisionDetail extends ScheduleRevision {
  changes: OperationChange[];
  proposed_version: ScheduleVersion;
  base_version: ScheduleVersion;
}

// -- priorities ----------------------------------------------------------------------------------
export const PriorityListQuery = z.object({
  site_id: Uuid,
  level: PriorityLevel.optional(),
  overridden: Bool,
  limit: Limit(500, 200),
});
export const SetPriorityBody = z.strictObject({
  production_order_id: Uuid,
  priority_level: PriorityLevel.optional(),
  customer_importance: z.number().int().min(1).max(5).optional(),
  due_date: IsoDate.nullable().optional(),
  reason: z.string().max(1000).nullish(),
});
export type SetPriorityBody = z.input<typeof SetPriorityBody>;
export const OverridePriorityBody = z.strictObject({
  priority_level: PriorityLevel,
  reason: Reason,
  /** Remove the override and return to the calculated level. */
  clear: z.boolean().default(false),
});
export type OverridePriorityBody = z.input<typeof OverridePriorityBody>;
export const PriorityImpactBody = z.strictObject({
  schedule_id: Uuid,
  changes: z
    .array(z.strictObject({ production_order_id: Uuid, priority_level: PriorityLevel }))
    .min(1)
    .max(50),
});
export type PriorityImpactBody = z.input<typeof PriorityImpactBody>;

export interface OrderPriority {
  id: string | null;
  site_id: string;
  production_order: OrderRef;
  priority_level: PriorityLevel;
  calculated_level: PriorityLevel;
  customer_importance: number;
  due_date: string | null;
  manual_override: boolean;
  override_reason: string | null;
  override_by: string | null;
  override_at: string | null;
  calculated_score: string;
  effective_score: string;
  factors: Record<string, string>;
  escalation_level: number;
  escalated_at: string | null;
  version: number;
}
export interface PriorityHistoryEntry {
  id: string;
  from_level: PriorityLevel | null;
  to_level: PriorityLevel;
  from_score: string | null;
  to_score: string | null;
  source: 'manual' | 'override' | 'escalation' | 'rule';
  reason: string | null;
  changed_by: string | null;
  changed_at: string;
}
export interface PriorityImpact {
  schedule_id: string;
  base_version_id: string;
  comparison: VersionComparison;
  displaced_orders: string[];
}

// -- exceptions ----------------------------------------------------------------------------------
export const ExceptionListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(100).optional(),
  type: z.string().max(200).optional(),
  schedule_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const ExceptionActionBody = z.strictObject({ reason: z.string().max(1000).nullish() });

export interface PlanningException {
  id: string;
  site_id: string;
  exception_type: ExceptionType;
  severity: PlanningSeverity;
  status: ExceptionStatus;
  source_type: string;
  source_reference: string | null;
  resource_type: string | null;
  resource: Ref | null;
  item: Ref | null;
  schedule_id: string | null;
  affected_operation_ids: string[];
  affected_orders: { id: string; order_number: string }[];
  window_start: string | null;
  window_end: string | null;
  message: string;
  details: Record<string, unknown>;
  revision_id: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  resolution: string | null;
  allowed_actions: ExceptionAction[];
  version: number;
  created_at: string;
}

// -- dashboard and reports -----------------------------------------------------------------------
export const PlanningDashboardQuery = z.object({ site_id: Uuid.optional() });
export const PlanningReportQuery = z.object({
  site_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type PlanningReportQuery = z.input<typeof PlanningReportQuery>;

export interface PlanningDashboard {
  plans_by_status: Record<string, number>;
  active_plans: number;
  approved_plans: number;
  orders_awaiting_scheduling: number;
  scheduled_orders: number;
  published_schedules: number;
  machine_utilization_pct: string | null;
  workforce_utilization_pct: string | null;
  material_readiness_pct: string | null;
  material_shortages: number;
  open_conflicts: number;
  open_exceptions: number;
  exceptions_by_type: Record<string, number>;
  overdue_orders: number;
  orders_at_risk: number;
  revisions_pending: number;
  bottlenecks: { resource_id: string; resource_code: string; utilization_pct: string }[];
  upcoming: {
    scheduled_operation_id: string;
    order_number: string;
    operation_code: string | null;
    resource: Ref | null;
    start_at: string;
    end_at: string;
  }[];
  runs_last_7_days: number;
}

export interface KpiValue {
  key: string;
  label: string;
  value: string | null;
  unit: '%' | 'min' | 'h' | 'count' | 'ms';
  numerator: number | null;
  denominator: number | null;
  formula: string;
}
export interface KpiReport {
  from: string;
  to: string;
  kpis: KpiValue[];
  weekly: { week: string; values: Record<string, string | null> }[];
  revision_reasons: { revision_type: string; count: number }[];
}

// -- async contract: events published ------------------------------------------------------------
export const PLANNING_EVENTS = {
  PLAN_CREATED: 'mom.planning.production_plan.created.v1',
  PLAN_UPDATED: 'mom.planning.production_plan.updated.v1',
  PLAN_SUBMITTED: 'mom.planning.production_plan.submitted.v1',
  PLAN_APPROVED: 'mom.planning.production_plan.approved.v1',
  PLAN_RELEASED: 'mom.planning.production_plan.released.v1',
  PLAN_STATUS_CHANGED: 'mom.planning.production_plan.status_changed.v1',
  RUN_STARTED: 'mom.planning.scheduling_run.started.v1',
  RUN_COMPLETED: 'mom.planning.scheduling_run.completed.v1',
  RUN_FAILED: 'mom.planning.scheduling_run.failed.v1',
  SCHEDULE_GENERATED: 'mom.planning.schedule.generated.v1',
  SCHEDULE_PUBLISHED: 'mom.planning.schedule.published.v1',
  /** Archived or cancelled: the schedule no longer holds resources. */
  SCHEDULE_RELEASED: 'mom.planning.schedule.released.v1',
  SCHEDULE_REVISED: 'mom.planning.schedule.revised.v1',
  SCHEDULE_CHANGED: 'mom.planning.schedule.changed.v1',
  SCHEDULE_CONFLICT_DETECTED: 'mom.planning.schedule.conflict_detected.v1',
  SCHEDULE_AT_RISK: 'mom.planning.schedule.at_risk.v1',
  SCHEDULE_DELAYED: 'mom.planning.schedule.delayed.v1',
  PRIORITY_CHANGED: 'mom.planning.priority.changed.v1',
  CAPACITY_SHORTAGE: 'mom.planning.capacity.shortage_identified.v1',
  MATERIAL_SHORTAGE: 'mom.planning.material.shortage_identified.v1',
  MATERIAL_PROCUREMENT_REQUESTED: 'mom.planning.material.procurement_requested.v1',
  RESOURCE_CONFLICT: 'mom.planning.resource.conflict_detected.v1',
  EXCEPTION_RAISED: 'mom.planning.exception.raised.v1',
} as const;

export const PLANNING_TOPICS = {
  PLAN_EVENTS: 'mom.planning.production_plan.events.v1',
  RUN_EVENTS: 'mom.planning.scheduling_run.events.v1',
  SCHEDULE_EVENTS: 'mom.planning.schedule.events.v1',
  PRIORITY_EVENTS: 'mom.planning.priority.events.v1',
  CAPACITY_EVENTS: 'mom.planning.capacity.events.v1',
  MATERIAL_EVENTS: 'mom.planning.material.events.v1',
  RESOURCE_EVENTS: 'mom.planning.resource.events.v1',
  EXCEPTION_EVENTS: 'mom.planning.exception.events.v1',
} as const;

/** `data` of mom.planning.schedule.published.v1. */
export const SchedulePublishedData = z.object({
  schedule_id: Uuid,
  schedule_number: z.string(),
  version_id: Uuid,
  version_no: z.number().int(),
  previous_version_id: Uuid.nullable(),
  revision_id: Uuid.nullable(),
  site_id: Uuid,
  plan_id: Uuid.nullable(),
  operations: z.array(
    z.object({
      scheduled_operation_id: Uuid,
      production_order_id: Uuid,
      order_number: z.string(),
      operation_code: z.string().nullable(),
      sequence: z.number().int(),
      work_center_id: Uuid.nullable(),
      resource_type: z.string().nullable(),
      resource_id: Uuid.nullable(),
      start_at: z.string(),
      end_at: z.string(),
      quantity: z.string(),
      /** Employees planning booked for the operation (empty when labour is not planned). */
      crew: z
        .array(
          z.object({
            employee_id: Uuid,
            skill_code: z.string().nullable(),
            start_at: z.string(),
            end_at: z.string(),
          }),
        )
        .default([]),
    }),
  ),
});
export type SchedulePublishedData = z.infer<typeof SchedulePublishedData>;

/**
 * `data` of mom.planning.schedule.released.v1: the schedule was archived or cancelled, its
 * reservations are released, and nothing it published holds anymore.
 */
export const ScheduleReleasedData = z.object({
  schedule_id: Uuid,
  schedule_number: z.string(),
  site_id: Uuid,
  status: z.enum(['archived', 'cancelled']),
  reason: z.string().nullable(),
  /** The version that was published until now (null if none ever was). */
  published_version_id: Uuid.nullable(),
});
export type ScheduleReleasedData = z.infer<typeof ScheduleReleasedData>;

/** `data` of mom.planning.material.procurement_requested.v1 (procurement → demand signal). */
export const ProcurementRequestedData = z.object({
  request_id: Uuid,
  request_number: z.string(),
  site_id: Uuid,
  item_id: Uuid,
  item_code: z.string().nullable(),
  quantity: z.string(),
  uom: z.string().nullable(),
  need_date: z.string().nullable(),
  plan_id: Uuid.nullable(),
  production_order_ids: z.array(Uuid),
});
export type ProcurementRequestedData = z.infer<typeof ProcurementRequestedData>;

// -- async contract: feeds planning consumes -----------------------------------------------------
/** `data` of mom.workforce.employee.planning_profile.v1 (published by the workforce job). */
export const EmployeePlanningProfileData = z.object({
  employee_id: Uuid,
  employment_status: z.string(),
  primary_site_id: Uuid,
  site_ids: z.array(Uuid),
  window_from: z.string(),
  window_to: z.string(),
  skills: z.array(
    z.object({
      skill_id: Uuid,
      skill_code: z.string(),
      level: z.number().int(),
      valid_until: z.string().nullable(),
    }),
  ),
  certifications: z.array(
    z.object({
      certification_type_id: Uuid,
      code: z.string(),
      expires_on: z.string().nullable(),
    }),
  ),
  roster: z.array(
    z.object({
      site_id: Uuid,
      shift_code: z.string().nullable(),
      starts_at: z.string(),
      ends_at: z.string(),
    }),
  ),
  unavailability: z.array(z.object({ type: z.string(), start_at: z.string(), end_at: z.string() })),
  generated_at: z.string(),
});
export type EmployeePlanningProfileData = z.infer<typeof EmployeePlanningProfileData>;

/** `data` of mom.procurement.purchase_order.supply_changed.v1 (published by the procurement job). */
export const PurchaseSupplyData = z.object({
  purchase_order_id: Uuid,
  po_number: z.string(),
  site_id: Uuid,
  status: z.string(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  /** Open lines only; empty when the order is closed, cancelled or fully received. */
  lines: z.array(
    z.object({
      po_line_id: Uuid,
      item_id: Uuid.nullable(),
      /** The item's base unit, whatever unit the line was ordered in. */
      uom: z.string(),
      /** In `uom`. */
      outstanding_quantity: z.string(),
      expected_date: z.string().nullable(),
    }),
  ),
  generated_at: z.string(),
});
export type PurchaseSupplyData = z.infer<typeof PurchaseSupplyData>;

export const WORKFORCE_PLANNING_PROFILE_EVENT = 'mom.workforce.employee.planning_profile.v1';
export const PROCUREMENT_SUPPLY_CHANGED_EVENT = 'mom.procurement.purchase_order.supply_changed.v1';
