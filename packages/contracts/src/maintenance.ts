/**
 * Maintenance Management contract (docs/DEV_SECTIONS/F-maintenance-management.md): work orders and
 * their lifecycle, tasks, findings, components; preventive plans, procedures, schedules and
 * occurrences; breakdowns, defects, root cause analysis; technician assignments (projected from
 * workforce) and labour; spare parts (requirements here, stock in inventory); downtime; costs;
 * equipment history, reports and the dashboard. Served by maintenance-service under
 * /api/v1/maintenance.
 *
 * Money, quantities and meter values are exact decimals: accepted as JSON numbers or strings,
 * always returned as strings.
 */
import { z } from 'zod';
import { ApprovalEngine, Decimal, DecimalString, IsoDate, IsoDateTime, Uuid } from './common';

const Code = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Letters, digits, dot, dash and underscore');
const Name = z.string().trim().min(1).max(200);
const Title = z.string().trim().min(1).max(300);
const Text = z.string().max(8000);
const Reason = z.string().trim().max(1000);
const RequiredReason = z.string().trim().min(1, 'A reason is required').max(1000);
const Positive = Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero');
const NonNegative = Decimal.refine((v) => Number(v) >= 0, 'Must not be negative');
const Limit = (max = 200, def = 50) => z.coerce.number().int().min(1).max(max).default(def);
const Bool = z
  .union([z.boolean(), z.enum(['true', 'false'])])
  .transform((v) => v === true || v === 'true');
const Priority = z.number().int().min(1).max(5);
const Attributes = z.record(z.string(), z.unknown());

// -- enums ---------------------------------------------------------------------------------------
export const MaintenanceWorkOrderStatus = z.enum([
  'draft',
  'submitted',
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
  'awaiting_inspection',
  'completed',
  'closed',
  'cancelled',
]);
export type MaintenanceWorkOrderStatus = z.infer<typeof MaintenanceWorkOrderStatus>;
/** Statuses in which work is still outstanding (backlog). */
export const OPEN_WORK_ORDER_STATUSES: readonly MaintenanceWorkOrderStatus[] = [
  'submitted',
  'approved',
  'planned',
  'scheduled',
  'assigned',
  'in_progress',
  'on_hold',
  'awaiting_parts',
  'awaiting_inspection',
];

export const MaintenanceWorkOrderAction = z.enum([
  'submit',
  'approve',
  'reject',
  'plan',
  'schedule',
  'start',
  'hold',
  'resume',
  'await_parts',
  'complete',
  'inspect',
  'close',
  'reopen',
  'cancel',
]);
export type MaintenanceWorkOrderAction = z.infer<typeof MaintenanceWorkOrderAction>;

export const WorkOrderCategory = z.enum([
  'preventive',
  'corrective',
  'breakdown',
  'inspection',
  'calibration',
  'improvement',
  'other',
]);
export type WorkOrderCategory = z.infer<typeof WorkOrderCategory>;
/** Categories counted as planned maintenance in KPIs. */
export const PLANNED_CATEGORIES: readonly WorkOrderCategory[] = [
  'preventive',
  'inspection',
  'calibration',
  'improvement',
];

export const WorkOrderSource = z.enum([
  'manual',
  'breakdown',
  'defect',
  'preventive',
  'inspection',
  'system',
]);
export type WorkOrderSource = z.infer<typeof WorkOrderSource>;

export const MaterialStatus = z.enum(['none', 'pending', 'shortage', 'reserved', 'issued']);
export type MaterialStatus = z.infer<typeof MaterialStatus>;

export const MaintenanceCatalogStatus = z.enum(['active', 'inactive']);
export type MaintenanceCatalogStatus = z.infer<typeof MaintenanceCatalogStatus>;

export const FailureCodeType = z.enum(['category', 'problem', 'cause', 'remedy']);
export type FailureCodeType = z.infer<typeof FailureCodeType>;

export const TaskType = z.enum(['action', 'check', 'measurement']);
export type TaskType = z.infer<typeof TaskType>;
export const TaskStatus = z.enum(['pending', 'done', 'skipped', 'not_applicable']);
export type TaskStatus = z.infer<typeof TaskStatus>;
export const TaskResult = z.enum(['pass', 'fail']);
export type TaskResult = z.infer<typeof TaskResult>;

export const FindingType = z.enum([
  'observation',
  'defect',
  'measurement',
  'recommendation',
  'cause',
]);
export type FindingType = z.infer<typeof FindingType>;
export const FindingSeverity = z.enum(['low', 'medium', 'high', 'critical']);
export type FindingSeverity = z.infer<typeof FindingSeverity>;
export const ComponentCondition = z.enum(['worn', 'damaged', 'failed', 'obsolete', 'preventive']);
export type ComponentCondition = z.infer<typeof ComponentCondition>;
export const ComponentDisposition = z.enum(['scrap', 'repair', 'return_to_supplier', 'keep']);
export type ComponentDisposition = z.infer<typeof ComponentDisposition>;

export const ProcedureStatus = z.enum(['draft', 'active', 'retired']);
export type ProcedureStatus = z.infer<typeof ProcedureStatus>;
export const PlanStatus = z.enum(['draft', 'active', 'suspended', 'retired']);
export type PlanStatus = z.infer<typeof PlanStatus>;
export const TriggerType = z.enum(['calendar', 'meter', 'calendar_or_meter']);
export type TriggerType = z.infer<typeof TriggerType>;
export const Frequency = z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'days']);
export type Frequency = z.infer<typeof Frequency>;
export const ScheduleBasis = z.enum(['fixed', 'floating']);
export type ScheduleBasis = z.infer<typeof ScheduleBasis>;
export const ScheduleStatus = z.enum(['active', 'suspended']);
export type ScheduleStatus = z.infer<typeof ScheduleStatus>;
export const OccurrenceStatus = z.enum(['open', 'completed', 'missed', 'skipped', 'cancelled']);
export type OccurrenceStatus = z.infer<typeof OccurrenceStatus>;
export const Compliance = z.enum(['on_time', 'early', 'late']);
export type Compliance = z.infer<typeof Compliance>;
export const TriggerReason = z.enum(['calendar', 'meter', 'manual']);
export type TriggerReason = z.infer<typeof TriggerReason>;

export const BreakdownSeverity = z.enum(['minor', 'major', 'critical']);
export type BreakdownSeverity = z.infer<typeof BreakdownSeverity>;
export const OperationalImpact = z.enum([
  'none',
  'reduced_capacity',
  'quality_risk',
  'machine_stopped',
  'line_stopped',
  'safety_risk',
]);
export type OperationalImpact = z.infer<typeof OperationalImpact>;
export const BreakdownStatus = z.enum([
  'reported',
  'in_progress',
  'restored',
  'resolved',
  'closed',
  'cancelled',
]);
export type BreakdownStatus = z.infer<typeof BreakdownStatus>;
export const ReportSource = z.enum([
  'operator',
  'technician',
  'supervisor',
  'system',
  'integration',
]);
export type ReportSource = z.infer<typeof ReportSource>;
/** Breakdown milestones that can be recorded after the report. */
export const BreakdownMilestone = z.enum([
  'detected',
  'production_interrupted',
  'response',
  'repair_started',
  'restored',
  'returned_to_operation',
]);
export type BreakdownMilestone = z.infer<typeof BreakdownMilestone>;
export const BreakdownEventType = z.enum([
  'reported',
  'milestone',
  'note',
  'status',
  'correction',
  'work_order_linked',
]);
export type BreakdownEventType = z.infer<typeof BreakdownEventType>;

export const DefectStatus = z.enum([
  'open',
  'work_order_created',
  'deferred',
  'rejected',
  'resolved',
]);
export type DefectStatus = z.infer<typeof DefectStatus>;

export const RcaMethod = z.enum(['five_whys', 'fishbone', 'fault_tree', 'other']);
export type RcaMethod = z.infer<typeof RcaMethod>;
export const RcaStatus = z.enum(['draft', 'completed']);
export type RcaStatus = z.infer<typeof RcaStatus>;
export const ActionType = z.enum(['corrective', 'preventive']);
export type ActionType = z.infer<typeof ActionType>;
export const ActionStatus = z.enum(['open', 'done', 'cancelled']);
export type ActionStatus = z.infer<typeof ActionStatus>;

export const DowntimeCategory = z.enum([
  'breakdown',
  'preventive',
  'corrective',
  'inspection',
  'other',
]);
export type DowntimeCategory = z.infer<typeof DowntimeCategory>;
export const DowntimePhase = z.enum([
  'waiting_technician',
  'diagnosis',
  'repair',
  'waiting_parts',
  'inspection_testing',
  'planned_maintenance',
  'other',
]);
export type DowntimePhase = z.infer<typeof DowntimePhase>;
export const DowntimeSource = z.enum(['manual', 'breakdown', 'work_order', 'system']);
export type DowntimeSource = z.infer<typeof DowntimeSource>;

export const MaintenanceAssignmentRoleEnum = z.enum([
  'operator',
  'setup_technician',
  'supervisor',
  'inspector',
  'technician',
  'assistant',
  'trainee',
  'other',
]);
export type MaintenanceAssignmentRole = z.infer<typeof MaintenanceAssignmentRoleEnum>;
export const AssignmentStatus = z.enum([
  'planned',
  'in_progress',
  'paused',
  'completed',
  'cancelled',
]);
export type MaintenanceAssignmentStatus = z.infer<typeof AssignmentStatus>;

export const LaborSource = z.enum(['workforce_task', 'manual']);
export type LaborSource = z.infer<typeof LaborSource>;
export const LaborType = z.enum(['regular', 'overtime']);
export type LaborType = z.infer<typeof LaborType>;
export const EntryStatus = z.enum(['active', 'voided']);
export type EntryStatus = z.infer<typeof EntryStatus>;

export const CostCategory = z.enum([
  'labor',
  'spare_parts',
  'consumables',
  'contractor',
  'service',
  'rental',
  'other',
]);
export type CostCategory = z.infer<typeof CostCategory>;
/** Categories recorded as cost entries (labour and parts come from their own sources). */
export const CostEntryCategory = z.enum([
  'consumables',
  'contractor',
  'service',
  'rental',
  'other',
]);
export type CostEntryCategory = z.infer<typeof CostEntryCategory>;
export const CostEntryStatus = z.enum([
  'recorded',
  'pending_approval',
  'approved',
  'rejected',
  'voided',
]);
export type CostEntryStatus = z.infer<typeof CostEntryStatus>;

// -- shared summaries ----------------------------------------------------------------------------
export const MachineSummary = z.object({
  id: Uuid,
  machine_code: z.string(),
  name: z.string(),
  site_id: Uuid,
  category_id: Uuid.nullable(),
  production_line_id: Uuid.nullable(),
});
export type MachineSummary = z.infer<typeof MachineSummary>;
export const EmployeeSummaryRef = z.object({
  id: Uuid,
  employee_number: z.string(),
  display_name: z.string(),
});
export type EmployeeSummaryRef = z.infer<typeof EmployeeSummaryRef>;
export const MaintenanceItemSummary = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  item_type: z.string(),
  base_uom: z.string(),
});
export type MaintenanceItemSummary = z.infer<typeof MaintenanceItemSummary>;
export const CodeRef = z.object({ id: Uuid, code: z.string(), name: z.string() });
export type CodeRef = z.infer<typeof CodeRef>;
export const RequiredSkill = z.strictObject({
  skill_id: Uuid,
  code: z.string().trim().max(60).nullish(),
  name: z.string().trim().max(200).nullish(),
  min_level_rank: z.number().int().min(1).max(20).nullish(),
});
export type RequiredSkill = z.infer<typeof RequiredSkill>;

// -- configuration -------------------------------------------------------------------------------
export const ResponseTargets = z.record(z.string(), z.number().int().min(1).max(100000));
export const MaintenancePolicy = z.object({
  currency_code: z.string(),
  auto_downtime_on_breakdown: z.boolean(),
  auto_work_order_on_breakdown: z.boolean(),
  auto_await_parts: z.boolean(),
  repeat_failure_window_days: z.number().int(),
  response_target_minutes: ResponseTargets,
  pm_horizon_days: z.number().int(),
  default_breakdown_type_id: Uuid.nullable(),
  /** Where work order and cost adjustment approvals are decided (J §13.1). */
  approval_engine: ApprovalEngine,
  version: z.number().int(),
  updated_at: z.string().nullable(),
});
export type MaintenancePolicy = z.infer<typeof MaintenancePolicy>;
export const UpdateMaintenancePolicyBody = z.strictObject({
  currency_code: z
    .string()
    .trim()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  auto_downtime_on_breakdown: z.boolean().optional(),
  auto_work_order_on_breakdown: z.boolean().optional(),
  auto_await_parts: z.boolean().optional(),
  repeat_failure_window_days: z.number().int().min(1).max(365).optional(),
  response_target_minutes: ResponseTargets.optional(),
  pm_horizon_days: z.number().int().min(1).max(365).optional(),
  default_breakdown_type_id: Uuid.nullable().optional(),
  approval_engine: ApprovalEngine.optional(),
});
export type UpdateMaintenancePolicyBody = z.input<typeof UpdateMaintenancePolicyBody>;

export const WorkOrderType = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  category: WorkOrderCategory,
  requires_approval: z.boolean(),
  requires_inspection: z.boolean(),
  default_priority: z.number().int(),
  status: MaintenanceCatalogStatus,
  version: z.number().int(),
});
export type WorkOrderType = z.infer<typeof WorkOrderType>;
export const CreateWorkOrderTypeBody = z.strictObject({
  code: Code,
  name: Name,
  category: WorkOrderCategory,
  requires_approval: z.boolean().default(false),
  requires_inspection: z.boolean().default(false),
  default_priority: Priority.default(3),
});
export type CreateWorkOrderTypeBody = z.input<typeof CreateWorkOrderTypeBody>;
export const UpdateWorkOrderTypeBody = z.strictObject({
  name: Name.optional(),
  requires_approval: z.boolean().optional(),
  requires_inspection: z.boolean().optional(),
  default_priority: Priority.optional(),
});
export type UpdateWorkOrderTypeBody = z.input<typeof UpdateWorkOrderTypeBody>;

export const FailureCode = z.object({
  id: Uuid,
  code_type: FailureCodeType,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  parent_id: Uuid.nullable(),
  parent_code: z.string().nullable(),
  status: MaintenanceCatalogStatus,
  version: z.number().int(),
});
export type FailureCode = z.infer<typeof FailureCode>;
export const CreateFailureCodeBody = z.strictObject({
  code_type: FailureCodeType,
  code: Code,
  name: Name,
  description: Text.nullish(),
  parent_id: Uuid.nullish(),
});
export type CreateFailureCodeBody = z.input<typeof CreateFailureCodeBody>;
export const UpdateFailureCodeBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
  parent_id: Uuid.nullable().optional(),
});
export type UpdateFailureCodeBody = z.input<typeof UpdateFailureCodeBody>;
export const FailureCodeQuery = z.object({
  code_type: FailureCodeType.optional(),
  status: MaintenanceCatalogStatus.optional(),
});
export type FailureCodeQuery = z.input<typeof FailureCodeQuery>;

export const LaborRate = z.object({
  id: Uuid,
  site_id: Uuid.nullable(),
  employee: EmployeeSummaryRef.nullable(),
  name: z.string(),
  hourly_rate: DecimalString,
  currency_code: z.string(),
  valid_from: z.string(),
  valid_to: z.string().nullable(),
  status: MaintenanceCatalogStatus,
  version: z.number().int(),
});
export type LaborRate = z.infer<typeof LaborRate>;
export const CreateLaborRateBody = z.strictObject({
  site_id: Uuid.nullish(),
  employee_id: Uuid.nullish(),
  name: Name,
  hourly_rate: NonNegative,
  valid_from: IsoDate,
  valid_to: IsoDate.nullish(),
});
export type CreateLaborRateBody = z.input<typeof CreateLaborRateBody>;
export const UpdateLaborRateBody = z.strictObject({
  name: Name.optional(),
  hourly_rate: NonNegative.optional(),
  valid_to: IsoDate.nullable().optional(),
  status: MaintenanceCatalogStatus.optional(),
});
export type UpdateLaborRateBody = z.input<typeof UpdateLaborRateBody>;

export const MaintenanceTeam = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  supervisor: EmployeeSummaryRef.nullable(),
  members: z.array(EmployeeSummaryRef),
  status: MaintenanceCatalogStatus,
  version: z.number().int(),
});
export type MaintenanceTeam = z.infer<typeof MaintenanceTeam>;
export const CreateTeamBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  supervisor_employee_id: Uuid.nullish(),
});
export type CreateTeamBody = z.input<typeof CreateTeamBody>;
export const UpdateTeamBody = z.strictObject({
  name: Name.optional(),
  supervisor_employee_id: Uuid.nullable().optional(),
  status: MaintenanceCatalogStatus.optional(),
});
export type UpdateTeamBody = z.input<typeof UpdateTeamBody>;
export const TeamMemberBody = z.strictObject({ employee_id: Uuid });
export type TeamMemberBody = z.input<typeof TeamMemberBody>;

// -- procedures ----------------------------------------------------------------------------------
export const ProcedureStepInput = z.strictObject({
  instruction: z.string().trim().min(1).max(2000),
  step_type: TaskType.default('action'),
  expected_value: z.string().trim().max(200).nullish(),
  unit: z.string().trim().max(20).nullish(),
  min_value: Decimal.nullish(),
  max_value: Decimal.nullish(),
  is_mandatory: z.boolean().default(true),
  estimated_minutes: z.number().int().min(0).max(100000).nullish(),
});
export type ProcedureStepInput = z.input<typeof ProcedureStepInput>;
export const ProcedureStep = z.object({
  id: Uuid,
  step_no: z.number().int(),
  instruction: z.string(),
  step_type: TaskType,
  expected_value: z.string().nullable(),
  unit: z.string().nullable(),
  min_value: DecimalString.nullable(),
  max_value: DecimalString.nullable(),
  is_mandatory: z.boolean(),
  estimated_minutes: z.number().int().nullable(),
});
export type ProcedureStep = z.infer<typeof ProcedureStep>;
export const MaintenanceProcedure = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  revision: z.number().int(),
  status: ProcedureStatus,
  step_count: z.number().int(),
  version: z.number().int(),
  updated_at: z.string(),
});
export type MaintenanceProcedure = z.infer<typeof MaintenanceProcedure>;
export const MaintenanceProcedureDetail = MaintenanceProcedure.extend({
  steps: z.array(ProcedureStep),
});
export type MaintenanceProcedureDetail = z.infer<typeof MaintenanceProcedureDetail>;
export const CreateProcedureBody = z.strictObject({
  code: Code,
  name: Name,
  description: Text.nullish(),
  steps: z.array(ProcedureStepInput).max(200).default([]),
});
export type CreateProcedureBody = z.input<typeof CreateProcedureBody>;
export const UpdateProcedureBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
});
export type UpdateProcedureBody = z.input<typeof UpdateProcedureBody>;
export const SetProcedureStepsBody = z.strictObject({
  steps: z.array(ProcedureStepInput).max(200),
});
export type SetProcedureStepsBody = z.input<typeof SetProcedureStepsBody>;

// -- preventive plans ----------------------------------------------------------------------------
export const PlanPartInput = z.strictObject({
  item_id: Uuid,
  quantity: Positive,
  uom: z.string().trim().max(10).nullish(),
  notes: z.string().max(500).nullish(),
});
export type PlanPartInput = z.input<typeof PlanPartInput>;
export const PlanPart = z.object({
  id: Uuid,
  item: MaintenanceItemSummary,
  quantity: DecimalString,
  uom: z.string(),
  notes: z.string().nullable(),
});
export type PlanPart = z.infer<typeof PlanPart>;

const ScheduleFields = {
  trigger_type: TriggerType,
  frequency: Frequency.nullish(),
  interval_count: z.number().int().min(1).max(3650).nullish(),
  start_on: IsoDate.nullish(),
  basis: ScheduleBasis.default('fixed'),
  meter_id: Uuid.nullish(),
  meter_interval: Positive.nullish(),
  meter_tolerance: NonNegative.nullish(),
  meter_lead: NonNegative.nullish(),
  tolerance_before_days: z.number().int().min(0).max(365).default(0),
  tolerance_after_days: z.number().int().min(0).max(365).default(0),
  lead_days: z.number().int().min(0).max(365).default(0),
  /** Lifetime meter value of the last maintenance (baseline of the first meter occurrence). */
  last_completed_meter: NonNegative.nullish(),
  last_completed_on: IsoDate.nullish(),
};
export const CreateScheduleBody = z.strictObject({ machine_id: Uuid, ...ScheduleFields });
export type CreateScheduleBody = z.input<typeof CreateScheduleBody>;
export const UpdateScheduleBody = z.strictObject({
  frequency: Frequency.nullish(),
  interval_count: z.number().int().min(1).max(3650).nullish(),
  basis: ScheduleBasis.optional(),
  meter_interval: Positive.nullish(),
  meter_tolerance: NonNegative.nullish(),
  meter_lead: NonNegative.nullish(),
  tolerance_before_days: z.number().int().min(0).max(365).optional(),
  tolerance_after_days: z.number().int().min(0).max(365).optional(),
  lead_days: z.number().int().min(0).max(365).optional(),
});
export type UpdateScheduleBody = z.input<typeof UpdateScheduleBody>;

export const PmOccurrence = z.object({
  id: Uuid,
  schedule_id: Uuid,
  plan: z.object({ id: Uuid, code: z.string(), name: z.string() }),
  machine: MachineSummary,
  sequence_no: z.number().int(),
  due_on: z.string().nullable(),
  due_meter: DecimalString.nullable(),
  window_start: z.string(),
  window_end: z.string(),
  trigger_reason: TriggerReason,
  status: OccurrenceStatus,
  is_overdue: z.boolean(),
  work_order: z
    .object({ id: Uuid, wo_number: z.string(), status: MaintenanceWorkOrderStatus })
    .nullable(),
  generated_at: z.string(),
  completed_at: z.string().nullable(),
  completed_meter: DecimalString.nullable(),
  compliance: Compliance.nullable(),
});
export type PmOccurrence = z.infer<typeof PmOccurrence>;

export const PmSchedule = z.object({
  id: Uuid,
  plan_id: Uuid,
  plan_code: z.string(),
  plan_name: z.string(),
  machine: MachineSummary,
  trigger_type: TriggerType,
  frequency: Frequency.nullable(),
  interval_count: z.number().int().nullable(),
  start_on: z.string().nullable(),
  basis: ScheduleBasis,
  meter: z
    .object({
      id: Uuid,
      code: z.string().nullable(),
      unit: z.string().nullable(),
      lifetime_value: DecimalString.nullable(),
      last_reading_at: z.string().nullable(),
    })
    .nullable(),
  meter_interval: DecimalString.nullable(),
  meter_tolerance: DecimalString.nullable(),
  meter_lead: DecimalString.nullable(),
  tolerance_before_days: z.number().int(),
  tolerance_after_days: z.number().int(),
  lead_days: z.number().int(),
  last_completed_at: z.string().nullable(),
  last_completed_meter: DecimalString.nullable(),
  next_due_on: z.string().nullable(),
  next_due_meter: DecimalString.nullable(),
  open_occurrence: PmOccurrence.nullable(),
  status: ScheduleStatus,
  version: z.number().int(),
});
export type PmSchedule = z.infer<typeof PmSchedule>;

export const PmPlan = z.object({
  id: Uuid,
  site_id: Uuid,
  plan_number: z.string(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  work_order_type: CodeRef,
  priority: z.number().int(),
  procedure: CodeRef.nullable(),
  estimated_minutes: z.number().int().nullable(),
  required_skills: z.array(RequiredSkill),
  requires_shutdown: z.boolean(),
  planned_downtime_minutes: z.number().int().nullable(),
  status: PlanStatus,
  schedule_count: z.number().int(),
  version: z.number().int(),
  updated_at: z.string(),
});
export type PmPlan = z.infer<typeof PmPlan>;
export const PmPlanDetail = PmPlan.extend({
  parts: z.array(PlanPart),
  schedules: z.array(PmSchedule),
  recent_occurrences: z.array(PmOccurrence),
  attributes: Attributes,
});
export type PmPlanDetail = z.infer<typeof PmPlanDetail>;
export const CreatePmPlanBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  description: Text.nullish(),
  work_order_type_id: Uuid,
  priority: Priority.nullish(),
  procedure_id: Uuid.nullish(),
  estimated_minutes: z.number().int().min(0).max(100000).nullish(),
  required_skills: z.array(RequiredSkill).max(20).default([]),
  requires_shutdown: z.boolean().default(false),
  planned_downtime_minutes: z.number().int().min(0).max(100000).nullish(),
  parts: z.array(PlanPartInput).max(100).default([]),
  attributes: Attributes.default({}),
});
export type CreatePmPlanBody = z.input<typeof CreatePmPlanBody>;
export const UpdatePmPlanBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
  work_order_type_id: Uuid.optional(),
  priority: Priority.optional(),
  procedure_id: Uuid.nullable().optional(),
  estimated_minutes: z.number().int().min(0).max(100000).nullable().optional(),
  required_skills: z.array(RequiredSkill).max(20).optional(),
  requires_shutdown: z.boolean().optional(),
  planned_downtime_minutes: z.number().int().min(0).max(100000).nullable().optional(),
  attributes: Attributes.optional(),
});
export type UpdatePmPlanBody = z.input<typeof UpdatePmPlanBody>;
export const SetPlanPartsBody = z.strictObject({ parts: z.array(PlanPartInput).max(100) });
export type SetPlanPartsBody = z.input<typeof SetPlanPartsBody>;
export const PlanListQuery = z.object({
  site_id: Uuid.optional(),
  status: PlanStatus.optional(),
  machine_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type PlanListQuery = z.input<typeof PlanListQuery>;
export const ScheduleListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  plan_id: Uuid.optional(),
  status: ScheduleStatus.optional(),
  days: z.coerce.number().int().min(1).max(366).default(30),
});
export type ScheduleListQuery = z.input<typeof ScheduleListQuery>;
export const OccurrenceListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  plan_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  overdue: Bool.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  cursor: z.string().optional(),
  limit: Limit(500, 100),
});
export type OccurrenceListQuery = z.input<typeof OccurrenceListQuery>;
/** Upcoming due dates: open occurrences plus projected next occurrences of active schedules. */
export const UpcomingMaintenance = z.object({
  schedule_id: Uuid,
  plan: z.object({ id: Uuid, code: z.string(), name: z.string() }),
  machine: MachineSummary,
  due_on: z.string().nullable(),
  due_meter: DecimalString.nullable(),
  current_meter: DecimalString.nullable(),
  occurrence: PmOccurrence.nullable(),
  projected: z.boolean(),
});
export type UpcomingMaintenance = z.infer<typeof UpcomingMaintenance>;

// -- work orders ---------------------------------------------------------------------------------
export const WorkOrderTask = z.object({
  id: Uuid,
  seq: z.number().int(),
  description: z.string(),
  task_type: TaskType,
  expected_value: z.string().nullable(),
  unit: z.string().nullable(),
  min_value: DecimalString.nullable(),
  max_value: DecimalString.nullable(),
  is_mandatory: z.boolean(),
  estimated_minutes: z.number().int().nullable(),
  from_procedure: z.boolean(),
  status: TaskStatus,
  result: TaskResult.nullable(),
  measured_value: DecimalString.nullable(),
  result_notes: z.string().nullable(),
  completed_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  version: z.number().int(),
});
export type WorkOrderTask = z.infer<typeof WorkOrderTask>;
export const AddTasksBody = z.strictObject({ tasks: z.array(ProcedureStepInput).min(1).max(100) });
export type AddTasksBody = z.input<typeof AddTasksBody>;
export const UpdateTaskBody = z.strictObject({
  description: z.string().trim().min(1).max(2000).optional(),
  is_mandatory: z.boolean().optional(),
  estimated_minutes: z.number().int().min(0).max(100000).nullable().optional(),
});
export type UpdateTaskBody = z.input<typeof UpdateTaskBody>;
export const RecordTaskBody = z.strictObject({
  status: TaskStatus.exclude(['pending']),
  result: TaskResult.nullish(),
  measured_value: Decimal.nullish(),
  result_notes: z.string().trim().max(2000).nullish(),
});
export type RecordTaskBody = z.input<typeof RecordTaskBody>;

export const WorkOrderFinding = z.object({
  id: Uuid,
  finding_type: FindingType,
  description: z.string(),
  severity: FindingSeverity.nullable(),
  failure_code: CodeRef.nullable(),
  component: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
});
export type WorkOrderFinding = z.infer<typeof WorkOrderFinding>;
export const AddFindingBody = z.strictObject({
  finding_type: FindingType,
  description: z.string().trim().min(1).max(4000),
  severity: FindingSeverity.nullish(),
  failure_code_id: Uuid.nullish(),
  component: z.string().trim().max(200).nullish(),
});
export type AddFindingBody = z.input<typeof AddFindingBody>;

export const WorkOrderComment = z.object({
  id: Uuid,
  body: z.string(),
  created_by: Uuid.nullable(),
  created_at: z.string(),
});
export type WorkOrderComment = z.infer<typeof WorkOrderComment>;
export const AddCommentBody = z.strictObject({ body: z.string().trim().min(1).max(4000) });
export type AddCommentBody = z.input<typeof AddCommentBody>;

export const ComponentReplacement = z.object({
  id: Uuid,
  component: z.string(),
  removed_item: MaintenanceItemSummary.nullable(),
  removed_serial: z.string().nullable(),
  installed_item: MaintenanceItemSummary.nullable(),
  installed_serial: z.string().nullable(),
  quantity: DecimalString,
  removed_condition: ComponentCondition,
  disposition: ComponentDisposition,
  notes: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
});
export type ComponentReplacement = z.infer<typeof ComponentReplacement>;
export const AddComponentReplacementBody = z.strictObject({
  component: z.string().trim().min(1).max(200),
  removed_item_id: Uuid.nullish(),
  removed_serial: z.string().trim().max(100).nullish(),
  installed_item_id: Uuid.nullish(),
  installed_serial: z.string().trim().max(100).nullish(),
  quantity: Positive.default('1'),
  removed_condition: ComponentCondition,
  disposition: ComponentDisposition.default('scrap'),
  notes: z.string().trim().max(2000).nullish(),
});
export type AddComponentReplacementBody = z.input<typeof AddComponentReplacementBody>;

export const WorkOrderAssignment = z.object({
  id: Uuid,
  work_order_id: Uuid,
  wo_number: z.string(),
  employee: EmployeeSummaryRef,
  assignment_role: z.string(),
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  status: AssignmentStatus,
  qualification_status: z.string().nullable(),
  replaces_assignment_id: Uuid.nullable(),
  accepted_at: z.string().nullable(),
  arrived_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  worked_minutes: z.number().int(),
  actions: z.array(z.enum(['accept', 'arrive'])),
});
export type WorkOrderAssignment = z.infer<typeof WorkOrderAssignment>;
export const AssignmentActionBody = z.strictObject({
  at: IsoDateTime.nullish(),
  notes: z.string().trim().max(1000).nullish(),
});
export type AssignmentActionBody = z.input<typeof AssignmentActionBody>;
export const AssignmentListQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  /** Only the signed-in user's own assignments (their linked employee). */
  mine: Bool.optional(),
  status: z.string().max(200).optional(),
  limit: Limit(500, 200),
});
export type AssignmentListQuery = z.input<typeof AssignmentListQuery>;

export const MaintenanceWorkOrder = z.object({
  id: Uuid,
  site_id: Uuid,
  wo_number: z.string(),
  title: z.string(),
  work_order_type: CodeRef,
  category: WorkOrderCategory,
  machine: MachineSummary,
  priority: z.number().int(),
  status: MaintenanceWorkOrderStatus,
  source_type: WorkOrderSource,
  breakdown: z.object({ id: Uuid, breakdown_number: z.string() }).nullable(),
  defect: z.object({ id: Uuid, defect_number: z.string() }).nullable(),
  pm_occurrence_id: Uuid.nullable(),
  team: CodeRef.nullable(),
  material_status: MaterialStatus,
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  estimated_minutes: z.number().int().nullable(),
  is_overdue: z.boolean(),
  technicians: z.array(EmployeeSummaryRef),
  requested_at: z.string(),
  completed_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type MaintenanceWorkOrder = z.infer<typeof MaintenanceWorkOrder>;
export const MaintenanceWorkOrderDetail = MaintenanceWorkOrder.extend({
  description: z.string().nullable(),
  instructions: z.string().nullable(),
  required_skills: z.array(RequiredSkill),
  requires_shutdown: z.boolean(),
  status_before_hold: MaintenanceWorkOrderStatus.nullable(),
  requested_by: Uuid.nullable(),
  submitted_by: Uuid.nullable(),
  submitted_at: z.string().nullable(),
  approved_by: Uuid.nullable(),
  approved_at: z.string().nullable(),
  completed_by: Uuid.nullable(),
  completion_notes: z.string().nullable(),
  unresolved_issues: z.string().nullable(),
  problem_code: CodeRef.nullable(),
  cause_code: CodeRef.nullable(),
  remedy_code: CodeRef.nullable(),
  inspected_by: Uuid.nullable(),
  inspected_at: z.string().nullable(),
  inspection_notes: z.string().nullable(),
  closed_by: Uuid.nullable(),
  hold_reason: z.string().nullable(),
  cancel_reason: z.string().nullable(),
  reopen_count: z.number().int(),
  requires_approval: z.boolean(),
  requires_inspection: z.boolean(),
  attributes: Attributes,
  tasks: z.array(WorkOrderTask),
  findings: z.array(WorkOrderFinding),
  comments: z.array(WorkOrderComment),
  components: z.array(ComponentReplacement),
  assignments: z.array(WorkOrderAssignment),
  open_downtime: z.boolean(),
  /** Where its approval is decided; null until submitted for approval (J §13.1). */
  approval_engine: ApprovalEngine.nullable(),
  actions: z.array(MaintenanceWorkOrderAction),
});
export type MaintenanceWorkOrderDetail = z.infer<typeof MaintenanceWorkOrderDetail>;

export const CreateMaintenanceWorkOrderBody = z.strictObject({
  site_id: Uuid,
  machine_id: Uuid,
  work_order_type_id: Uuid,
  title: Title,
  description: Text.nullish(),
  instructions: Text.nullish(),
  priority: Priority.nullish(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  estimated_minutes: z.number().int().min(0).max(100000).nullish(),
  required_skills: z.array(RequiredSkill).max(20).default([]),
  requires_shutdown: z.boolean().default(false),
  team_id: Uuid.nullish(),
  procedure_id: Uuid.nullish(),
  tasks: z.array(ProcedureStepInput).max(100).default([]),
  spare_parts: z.array(PlanPartInput).max(100).default([]),
  attributes: Attributes.default({}),
  /** Submit right away (draft otherwise). */
  submit: z.boolean().default(false),
});
export type CreateMaintenanceWorkOrderBody = z.input<typeof CreateMaintenanceWorkOrderBody>;
export const UpdateMaintenanceWorkOrderBody = z.strictObject({
  title: Title.optional(),
  description: Text.nullable().optional(),
  instructions: Text.nullable().optional(),
  work_order_type_id: Uuid.optional(),
  priority: Priority.optional(),
  planned_start_at: IsoDateTime.nullable().optional(),
  planned_end_at: IsoDateTime.nullable().optional(),
  estimated_minutes: z.number().int().min(0).max(100000).nullable().optional(),
  required_skills: z.array(RequiredSkill).max(20).optional(),
  requires_shutdown: z.boolean().optional(),
  team_id: Uuid.nullable().optional(),
  attributes: Attributes.optional(),
});
export type UpdateMaintenanceWorkOrderBody = z.input<typeof UpdateMaintenanceWorkOrderBody>;
/** Body of every lifecycle action; fields apply to the actions that use them. */
export const WorkOrderActionBody = z.strictObject({
  reason: Reason.nullish(),
  /** plan / schedule */
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  team_id: Uuid.nullish(),
  /** start / complete: when it happened (default now). */
  at: IsoDateTime.nullish(),
  /** complete */
  completion_notes: z.string().trim().max(8000).nullish(),
  unresolved_issues: z.string().trim().max(8000).nullish(),
  problem_code_id: Uuid.nullish(),
  cause_code_id: Uuid.nullish(),
  remedy_code_id: Uuid.nullish(),
  /** inspect */
  passed: z.boolean().nullish(),
  inspection_notes: z.string().trim().max(4000).nullish(),
});
export type WorkOrderActionBody = z.input<typeof WorkOrderActionBody>;
export const MaintenanceWorkOrderListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(300).optional().describe('One status or a comma-separated list'),
  priority: z.coerce.number().int().min(1).max(5).optional(),
  category: WorkOrderCategory.optional(),
  work_order_type_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  breakdown_id: Uuid.optional(),
  source_type: WorkOrderSource.optional(),
  open: Bool.optional(),
  overdue: Bool.optional(),
  unassigned: Bool.optional(),
  assigned_to: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type MaintenanceWorkOrderListQuery = z.input<typeof MaintenanceWorkOrderListQuery>;

export const TransitionEntry = z.object({
  id: Uuid,
  action: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  reason: z.string().nullable(),
  actor: z.record(z.string(), z.unknown()),
  occurred_at: z.string(),
});
export type TransitionEntry = z.infer<typeof TransitionEntry>;

// -- labour --------------------------------------------------------------------------------------
export const LaborEntry = z.object({
  id: Uuid,
  work_order_id: Uuid,
  employee: EmployeeSummaryRef,
  assignment_id: Uuid.nullable(),
  source: LaborSource,
  work_date: z.string(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  minutes: z.number().int(),
  labor_type: LaborType,
  hourly_rate: DecimalString.nullable(),
  cost: DecimalString.nullable(),
  currency_code: z.string(),
  notes: z.string().nullable(),
  status: EntryStatus,
  void_reason: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
  version: z.number().int(),
});
export type LaborEntry = z.infer<typeof LaborEntry>;
export const RecordLaborBody = z.strictObject({
  employee_id: Uuid,
  work_date: IsoDate.nullish(),
  started_at: IsoDateTime.nullish(),
  ended_at: IsoDateTime.nullish(),
  minutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .nullish(),
  labor_type: LaborType.default('regular'),
  notes: z.string().trim().max(1000).nullish(),
});
export type RecordLaborBody = z.input<typeof RecordLaborBody>;
export const VoidBody = z.strictObject({ reason: RequiredReason });
export type VoidBody = z.input<typeof VoidBody>;
export const LaborSummary = z.object({
  entries: z.array(LaborEntry),
  planned_minutes: z.number().int(),
  actual_minutes: z.number().int(),
  by_employee: z.array(
    z.object({
      employee: EmployeeSummaryRef,
      planned_minutes: z.number().int(),
      actual_minutes: z.number().int(),
      cost: DecimalString.nullable(),
    }),
  ),
});
export type LaborSummary = z.infer<typeof LaborSummary>;

// -- spare parts ---------------------------------------------------------------------------------
export const MaterialRequirement = z.object({
  id: Uuid,
  line_no: z.number().int(),
  item: MaintenanceItemSummary,
  quantity: DecimalString,
  uom: z.string(),
  source: z.enum(['plan', 'manual']),
  is_emergency: z.boolean(),
  notes: z.string().nullable(),
  version: z.number().int(),
});
export type MaterialRequirement = z.infer<typeof MaterialRequirement>;
export const AddSparePartBody = z.strictObject({
  item_id: Uuid,
  quantity: Positive,
  uom: z.string().trim().max(10).nullish(),
  is_emergency: z.boolean().default(false),
  notes: z.string().trim().max(500).nullish(),
});
export type AddSparePartBody = z.input<typeof AddSparePartBody>;
export const UpdateSparePartBody = z.strictObject({
  quantity: Positive.optional(),
  is_emergency: z.boolean().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
});
export type UpdateSparePartBody = z.input<typeof UpdateSparePartBody>;
export const ReservationLink = z.object({
  reservation_id: Uuid,
  reservation_number: z.string().nullable(),
  status: z.string(),
  has_shortage: z.boolean(),
  lines: z.array(
    z.object({
      item_id: Uuid,
      required: DecimalString.nullable(),
      reserved: DecimalString.nullable(),
      issued: DecimalString.nullable(),
      shortage: DecimalString.nullable(),
    }),
  ),
  updated_at: z.string(),
});
export type ReservationLink = z.infer<typeof ReservationLink>;
export const MaterialTransaction = z.object({
  id: Uuid,
  work_order_id: Uuid,
  wo_number: z.string().nullable(),
  machine_id: Uuid.nullable(),
  movement_id: Uuid,
  movement_number: z.string(),
  movement_type: z.string(),
  is_reversal: z.boolean(),
  item: MaintenanceItemSummary,
  quantity: DecimalString,
  uom: z.string(),
  value: DecimalString.nullable(),
  lot_id: Uuid.nullable(),
  serial_numbers: z.array(z.string()),
  occurred_at: z.string(),
  posted_at: z.string(),
});
export type MaterialTransaction = z.infer<typeof MaterialTransaction>;
export const SparePartsView = z.object({
  work_order_id: Uuid,
  material_status: MaterialStatus,
  requirements: z.array(MaterialRequirement),
  reservations: z.array(ReservationLink),
  transactions: z.array(MaterialTransaction),
  /** Per item: required, reserved (open), issued, returned, net consumed, value. */
  summary: z.array(
    z.object({
      item: MaintenanceItemSummary,
      required: DecimalString,
      reserved: DecimalString,
      issued: DecimalString,
      returned: DecimalString,
      consumed: DecimalString,
      value: DecimalString.nullable(),
      shortage: DecimalString,
    }),
  ),
});
export type SparePartsView = z.infer<typeof SparePartsView>;
export const MaterialListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  item_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  limit: Limit(500, 200),
});
export type MaterialListQuery = z.input<typeof MaterialListQuery>;

// -- breakdowns and defects ----------------------------------------------------------------------
export const AffectedOrder = z.strictObject({
  production_order_id: Uuid.nullish(),
  order_number: z.string().trim().max(60),
});
export type AffectedOrder = z.infer<typeof AffectedOrder>;
export const ReportBreakdownBody = z.strictObject({
  site_id: Uuid,
  machine_id: Uuid,
  title: Title,
  symptoms: z.string().trim().max(4000).nullish(),
  description: Text.nullish(),
  severity: BreakdownSeverity,
  operational_impact: OperationalImpact.default('machine_stopped'),
  category_code_id: Uuid.nullish(),
  problem_code_id: Uuid.nullish(),
  occurred_at: IsoDateTime,
  detected_at: IsoDateTime.nullish(),
  production_interrupted_at: IsoDateTime.nullish(),
  immediate_actions: z.string().trim().max(4000).nullish(),
  affected_orders: z.array(AffectedOrder).max(50).default([]),
  source: ReportSource.default('operator'),
  /** Overrides the policy (default: follow the policy). */
  start_downtime: z.boolean().nullish(),
  create_work_order: z.boolean().nullish(),
  attributes: Attributes.default({}),
});
export type ReportBreakdownBody = z.input<typeof ReportBreakdownBody>;
export const BreakdownMilestoneBody = z.strictObject({
  milestone: BreakdownMilestone,
  at: IsoDateTime,
  notes: z.string().trim().max(2000).nullish(),
});
export type BreakdownMilestoneBody = z.input<typeof BreakdownMilestoneBody>;
export const BreakdownNoteBody = z.strictObject({ notes: z.string().trim().min(1).max(4000) });
export type BreakdownNoteBody = z.input<typeof BreakdownNoteBody>;
export const VerifyBreakdownBody = z.strictObject({
  verification_notes: z.string().trim().min(1).max(4000),
  verified_at: IsoDateTime.nullish(),
  returned_to_operation_at: IsoDateTime.nullish(),
});
export type VerifyBreakdownBody = z.input<typeof VerifyBreakdownBody>;
export const ResolveBreakdownBody = z.strictObject({
  resolution: z.string().trim().min(1).max(8000),
  cause_code_id: Uuid.nullish(),
  problem_code_id: Uuid.nullish(),
});
export type ResolveBreakdownBody = z.input<typeof ResolveBreakdownBody>;
export const CreateCorrectiveWorkOrderBody = z.strictObject({
  work_order_type_id: Uuid.nullish(),
  title: Title.nullish(),
  description: Text.nullish(),
  priority: Priority.nullish(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
});
export type CreateCorrectiveWorkOrderBody = z.input<typeof CreateCorrectiveWorkOrderBody>;

export const BreakdownEvent = z.object({
  id: Uuid,
  event_type: BreakdownEventType,
  milestone: z.string().nullable(),
  occurred_at: z.string(),
  notes: z.string().nullable(),
  details: z.record(z.string(), z.unknown()),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
});
export type BreakdownEvent = z.infer<typeof BreakdownEvent>;

export const Breakdown = z.object({
  id: Uuid,
  site_id: Uuid,
  breakdown_number: z.string(),
  machine: MachineSummary,
  title: z.string(),
  severity: BreakdownSeverity,
  operational_impact: OperationalImpact,
  category_code: CodeRef.nullable(),
  status: BreakdownStatus,
  occurred_at: z.string(),
  reported_at: z.string(),
  response_at: z.string().nullable(),
  restored_at: z.string().nullable(),
  returned_to_operation_at: z.string().nullable(),
  is_repeat: z.boolean(),
  work_order_count: z.number().int(),
  downtime_minutes: z.number().int(),
  version: z.number().int(),
});
export type Breakdown = z.infer<typeof Breakdown>;

export const CorrectiveAction = z.object({
  id: Uuid,
  rca_id: Uuid,
  description: z.string(),
  action_type: ActionType,
  owner: EmployeeSummaryRef.nullable(),
  due_on: z.string().nullable(),
  status: ActionStatus,
  completed_at: z.string().nullable(),
  verification_notes: z.string().nullable(),
  version: z.number().int(),
});
export type CorrectiveAction = z.infer<typeof CorrectiveAction>;
export const RootCauseAnalysis = z.object({
  id: Uuid,
  breakdown_id: Uuid.nullable(),
  work_order_id: Uuid.nullable(),
  method: RcaMethod,
  problem_statement: z.string(),
  root_cause: z.string().nullable(),
  cause_code: CodeRef.nullable(),
  contributing_factors: z.string().nullable(),
  analysis: z.record(z.string(), z.unknown()),
  status: RcaStatus,
  completed_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  actions: z.array(CorrectiveAction),
  version: z.number().int(),
});
export type RootCauseAnalysis = z.infer<typeof RootCauseAnalysis>;
export const CreateRcaBody = z
  .strictObject({
    breakdown_id: Uuid.nullish(),
    work_order_id: Uuid.nullish(),
    method: RcaMethod.default('five_whys'),
    problem_statement: z.string().trim().min(1).max(4000),
    root_cause: z.string().trim().max(4000).nullish(),
    cause_code_id: Uuid.nullish(),
    contributing_factors: z.string().trim().max(4000).nullish(),
    analysis: z.record(z.string(), z.unknown()).default({}),
  })
  .refine((b) => b.breakdown_id || b.work_order_id, {
    message: 'A breakdown or a work order is required',
    path: ['breakdown_id'],
  });
export type CreateRcaBody = z.input<typeof CreateRcaBody>;
export const UpdateRcaBody = z.strictObject({
  method: RcaMethod.optional(),
  problem_statement: z.string().trim().min(1).max(4000).optional(),
  root_cause: z.string().trim().max(4000).nullable().optional(),
  cause_code_id: Uuid.nullable().optional(),
  contributing_factors: z.string().trim().max(4000).nullable().optional(),
  analysis: z.record(z.string(), z.unknown()).optional(),
});
export type UpdateRcaBody = z.input<typeof UpdateRcaBody>;
export const AddCorrectiveActionBody = z.strictObject({
  description: z.string().trim().min(1).max(2000),
  action_type: ActionType.default('corrective'),
  owner_employee_id: Uuid.nullish(),
  due_on: IsoDate.nullish(),
});
export type AddCorrectiveActionBody = z.input<typeof AddCorrectiveActionBody>;
export const UpdateCorrectiveActionBody = z.strictObject({
  description: z.string().trim().min(1).max(2000).optional(),
  owner_employee_id: Uuid.nullable().optional(),
  due_on: IsoDate.nullable().optional(),
});
export type UpdateCorrectiveActionBody = z.input<typeof UpdateCorrectiveActionBody>;
export const CorrectiveActionDecisionBody = z.strictObject({
  verification_notes: z.string().trim().max(2000).nullish(),
  reason: Reason.nullish(),
});
export type CorrectiveActionDecisionBody = z.input<typeof CorrectiveActionDecisionBody>;

export const DowntimeInterval = z.object({
  id: Uuid,
  phase: DowntimePhase,
  started_at: z.string(),
  ended_at: z.string().nullable(),
  minutes: z.number().int(),
  notes: z.string().nullable(),
});
export type DowntimeInterval = z.infer<typeof DowntimeInterval>;
export const DowntimeEvent = z.object({
  id: Uuid,
  site_id: Uuid,
  downtime_number: z.string(),
  machine: MachineSummary,
  is_planned: z.boolean(),
  event_category: DowntimeCategory,
  breakdown: z.object({ id: Uuid, breakdown_number: z.string() }).nullable(),
  work_order: z.object({ id: Uuid, wo_number: z.string() }).nullable(),
  reason: z.string().nullable(),
  source: DowntimeSource,
  status: z.enum(['open', 'closed']),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  minutes: z.number().int(),
  current_phase: DowntimePhase.nullable(),
  intervals: z.array(DowntimeInterval),
  version: z.number().int(),
});
export type DowntimeEvent = z.infer<typeof DowntimeEvent>;

export const WorkOrderRef = z.object({
  id: Uuid,
  wo_number: z.string(),
  title: z.string(),
  status: MaintenanceWorkOrderStatus,
  category: WorkOrderCategory,
});
export type WorkOrderRef = z.infer<typeof WorkOrderRef>;

export const BreakdownDetail = Breakdown.extend({
  symptoms: z.string().nullable(),
  description: z.string().nullable(),
  problem_code: CodeRef.nullable(),
  cause_code: CodeRef.nullable(),
  detected_at: z.string().nullable(),
  production_interrupted_at: z.string().nullable(),
  repair_started_at: z.string().nullable(),
  verified_at: z.string().nullable(),
  verified_by: Uuid.nullable(),
  verification_notes: z.string().nullable(),
  immediate_actions: z.string().nullable(),
  resolution: z.string().nullable(),
  affected_orders: z.array(AffectedOrder),
  source: ReportSource,
  reported_by: Uuid.nullable(),
  previous_breakdown: z.object({ id: Uuid, breakdown_number: z.string() }).nullable(),
  cancel_reason: z.string().nullable(),
  attributes: Attributes,
  events: z.array(BreakdownEvent),
  work_orders: z.array(WorkOrderRef),
  downtime: z.array(DowntimeEvent),
  analyses: z.array(RootCauseAnalysis),
  /** Response, repair and total duration in minutes (null until both ends are known). */
  durations: z.object({
    response_minutes: z.number().int().nullable(),
    repair_minutes: z.number().int().nullable(),
    total_minutes: z.number().int().nullable(),
  }),
  actions: z.array(
    z.enum(['milestone', 'create_work_order', 'verify', 'resolve', 'close', 'cancel']),
  ),
});
export type BreakdownDetail = z.infer<typeof BreakdownDetail>;
export const BreakdownListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  severity: BreakdownSeverity.optional(),
  open: Bool.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type BreakdownListQuery = z.input<typeof BreakdownListQuery>;

export const Defect = z.object({
  id: Uuid,
  site_id: Uuid,
  defect_number: z.string(),
  machine: MachineSummary,
  title: z.string(),
  description: z.string().nullable(),
  observations: z.string().nullable(),
  suspected_cause: z.string().nullable(),
  severity: FindingSeverity,
  operational_impact: OperationalImpact,
  category_code: CodeRef.nullable(),
  problem_code: CodeRef.nullable(),
  detected_at: z.string(),
  source: ReportSource,
  reported_by: Uuid.nullable(),
  status: DefectStatus,
  work_order: WorkOrderRef.nullable(),
  decision_note: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
});
export type Defect = z.infer<typeof Defect>;
export const ReportDefectBody = z.strictObject({
  site_id: Uuid,
  machine_id: Uuid,
  title: Title,
  description: Text.nullish(),
  observations: z.string().trim().max(4000).nullish(),
  suspected_cause: z.string().trim().max(2000).nullish(),
  severity: FindingSeverity.default('medium'),
  operational_impact: OperationalImpact.default('none'),
  category_code_id: Uuid.nullish(),
  problem_code_id: Uuid.nullish(),
  detected_at: IsoDateTime.nullish(),
  source: ReportSource.default('operator'),
});
export type ReportDefectBody = z.input<typeof ReportDefectBody>;
export const DefectDecisionBody = z.strictObject({ reason: RequiredReason });
export type DefectDecisionBody = z.input<typeof DefectDecisionBody>;
export const DefectListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type DefectListQuery = z.input<typeof DefectListQuery>;

// -- downtime ------------------------------------------------------------------------------------
export const CreateDowntimeBody = z.strictObject({
  site_id: Uuid,
  machine_id: Uuid,
  is_planned: z.boolean().default(false),
  event_category: DowntimeCategory,
  phase: DowntimePhase,
  started_at: IsoDateTime,
  ended_at: IsoDateTime.nullish(),
  breakdown_id: Uuid.nullish(),
  work_order_id: Uuid.nullish(),
  reason: z.string().trim().max(1000).nullish(),
  notes: z.string().trim().max(1000).nullish(),
});
export type CreateDowntimeBody = z.input<typeof CreateDowntimeBody>;
export const DowntimePhaseBody = z.strictObject({
  phase: DowntimePhase,
  at: IsoDateTime.nullish(),
  notes: z.string().trim().max(1000).nullish(),
});
export type DowntimePhaseBody = z.input<typeof DowntimePhaseBody>;
export const EndDowntimeBody = z.strictObject({
  at: IsoDateTime.nullish(),
  notes: z.string().trim().max(1000).nullish(),
});
export type EndDowntimeBody = z.input<typeof EndDowntimeBody>;
export const DowntimeListQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  status: z.enum(['open', 'closed']).optional(),
  is_planned: Bool.optional(),
  event_category: DowntimeCategory.optional(),
  breakdown_id: Uuid.optional(),
  work_order_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type DowntimeListQuery = z.input<typeof DowntimeListQuery>;
export const WindowQuery = z.object({
  from: IsoDate.optional(),
  to: IsoDate.optional(),
});
export type WindowQuery = z.input<typeof WindowQuery>;
export const Availability = z.object({
  machine_id: Uuid,
  from: z.string(),
  to: z.string(),
  period_minutes: z.number().int(),
  planned_downtime_minutes: z.number().int(),
  unplanned_downtime_minutes: z.number().int(),
  availability_percent: DecimalString.nullable(),
  by_phase: z.record(z.string(), z.number().int()),
});
export type Availability = z.infer<typeof Availability>;

// -- costs ---------------------------------------------------------------------------------------
export const CostEntry = z.object({
  id: Uuid,
  work_order_id: Uuid,
  category: CostEntryCategory,
  description: z.string(),
  supplier: z.string().nullable(),
  external_reference: z.string().nullable(),
  incurred_on: z.string(),
  amount: DecimalString,
  currency_code: z.string(),
  adjusts_entry_id: Uuid.nullable(),
  status: CostEntryStatus,
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
  /** Adjustments: where the approval is decided (J §13.1). */
  approval_engine: ApprovalEngine.nullable(),
  version: z.number().int(),
});
export type CostEntry = z.infer<typeof CostEntry>;
export const RecordCostBody = z.strictObject({
  category: CostEntryCategory,
  description: z.string().trim().min(1).max(500),
  amount: Decimal.refine((v) => Number(v) !== 0, 'Must not be zero'),
  supplier: z.string().trim().max(200).nullish(),
  external_reference: z.string().trim().max(100).nullish(),
  incurred_on: IsoDate.nullish(),
  /** An adjustment of an earlier entry: needs approval by someone else. */
  adjusts_entry_id: Uuid.nullish(),
});
export type RecordCostBody = z.input<typeof RecordCostBody>;
export const CostDecisionBody = z.strictObject({ reason: Reason.nullish() });
export type CostDecisionBody = z.input<typeof CostDecisionBody>;
export const CostEstimateInput = z.strictObject({
  category: CostCategory,
  amount: NonNegative,
  notes: z.string().trim().max(500).nullish(),
});
export const SetCostEstimatesBody = z.strictObject({
  estimates: z.array(CostEstimateInput).max(10),
});
export type SetCostEstimatesBody = z.input<typeof SetCostEstimatesBody>;
export const CostLine = z.object({
  category: CostCategory,
  estimated: DecimalString,
  actual: DecimalString,
  variance: DecimalString,
});
export type CostLine = z.infer<typeof CostLine>;
export const WorkOrderCosts = z.object({
  work_order_id: Uuid,
  currency_code: z.string(),
  lines: z.array(CostLine),
  estimated_total: DecimalString,
  actual_total: DecimalString,
  variance: DecimalString,
  pending_adjustments: DecimalString,
  labor_minutes_without_rate: z.number().int(),
  entries: z.array(CostEntry),
  estimates: z.array(
    z.object({ category: CostCategory, amount: DecimalString, notes: z.string().nullable() }),
  ),
});
export type WorkOrderCosts = z.infer<typeof WorkOrderCosts>;

// -- equipment history and reports ---------------------------------------------------------------
export const TimelineEntry = z.object({
  at: z.string(),
  kind: z.enum([
    'work_order',
    'breakdown',
    'defect',
    'downtime',
    'material',
    'labor',
    'component',
    'finding',
    'preventive',
  ]),
  title: z.string(),
  detail: z.string().nullable(),
  reference_id: Uuid,
  reference_number: z.string().nullable(),
  status: z.string().nullable(),
});
export type TimelineEntry = z.infer<typeof TimelineEntry>;
export const HistoryQuery = z.object({
  kind: z.string().max(200).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  limit: Limit(1000, 300),
});
export type HistoryQuery = z.input<typeof HistoryQuery>;

export const ReliabilityRow = z.object({
  machine: MachineSummary,
  period_minutes: z.number().int(),
  failures: z.number().int(),
  repeat_failures: z.number().int(),
  unplanned_downtime_minutes: z.number().int(),
  planned_downtime_minutes: z.number().int(),
  operating_minutes: z.number().int(),
  mtbf_hours: DecimalString.nullable(),
  mttr_repair_minutes: DecimalString.nullable(),
  mttr_total_minutes: DecimalString.nullable(),
  mean_response_minutes: DecimalString.nullable(),
  availability_percent: DecimalString.nullable(),
  incomplete_records: z.number().int(),
});
export type ReliabilityRow = z.infer<typeof ReliabilityRow>;

export const EquipmentSummary = z.object({
  machine: MachineSummary,
  reliability: ReliabilityRow,
  open_work_orders: z.number().int(),
  open_breakdowns: z.number().int(),
  next_preventive: UpcomingMaintenance.nullable(),
  cost_total: DecimalString.nullable(),
  currency_code: z.string(),
  last_breakdown_at: z.string().nullable(),
});
export type EquipmentSummary = z.infer<typeof EquipmentSummary>;

export const ReportQuery = z.object({
  site_id: Uuid.optional(),
  machine_id: Uuid.optional(),
  production_line_id: Uuid.optional(),
  category: WorkOrderCategory.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  group: z.enum(['machine', 'line', 'category', 'month', 'technician']).optional(),
});
export type ReportQuery = z.input<typeof ReportQuery>;
export const MaintenanceReportResult = <T extends z.ZodType>(row: T) =>
  z.object({
    from: z.string(),
    to: z.string(),
    rows: z.array(row),
    totals: z.record(z.string(), z.unknown()),
    definition: z.string(),
  });

export const DowntimeReportRow = z.object({
  key: z.string(),
  label: z.string(),
  events: z.number().int(),
  planned_minutes: z.number().int(),
  unplanned_minutes: z.number().int(),
  by_phase: z.record(z.string(), z.number().int()),
});
export type DowntimeReportRow = z.infer<typeof DowntimeReportRow>;
export const ComplianceRow = z.object({
  key: z.string(),
  label: z.string(),
  due: z.number().int(),
  on_time: z.number().int(),
  late: z.number().int(),
  early: z.number().int(),
  missed: z.number().int(),
  open_overdue: z.number().int(),
  compliance_percent: DecimalString.nullable(),
  completion_percent: DecimalString.nullable(),
});
export type ComplianceRow = z.infer<typeof ComplianceRow>;
export const CostReportRow = z.object({
  key: z.string(),
  label: z.string(),
  work_orders: z.number().int(),
  labor: DecimalString,
  spare_parts: DecimalString,
  consumables: DecimalString,
  external: DecimalString,
  total: DecimalString,
  estimated: DecimalString,
  variance: DecimalString,
});
export type CostReportRow = z.infer<typeof CostReportRow>;
export const BacklogRow = z.object({
  key: z.string(),
  label: z.string(),
  open: z.number().int(),
  overdue: z.number().int(),
  estimated_hours: DecimalString,
  oldest_days: z.number().int().nullable(),
});
export type BacklogRow = z.infer<typeof BacklogRow>;
export const TechnicianRow = z.object({
  employee: EmployeeSummaryRef,
  work_orders: z.number().int(),
  assignments_completed: z.number().int(),
  planned_minutes: z.number().int(),
  booked_minutes: z.number().int(),
  utilization_percent: DecimalString.nullable(),
});
export type TechnicianRow = z.infer<typeof TechnicianRow>;
export const RepeatFailureRow = z.object({
  machine: MachineSummary,
  category_code: CodeRef.nullable(),
  failures: z.number().int(),
  repeats: z.number().int(),
  repeat_rate_percent: DecimalString.nullable(),
  last_occurred_at: z.string(),
});
export type RepeatFailureRow = z.infer<typeof RepeatFailureRow>;
export const WorkOrderReportRow = z.object({
  key: z.string(),
  label: z.string(),
  created: z.number().int(),
  completed: z.number().int(),
  corrective: z.number().int(),
  planned: z.number().int(),
  completion_rate_percent: DecimalString.nullable(),
  corrective_ratio_percent: DecimalString.nullable(),
  planned_ratio_percent: DecimalString.nullable(),
});
export type WorkOrderReportRow = z.infer<typeof WorkOrderReportRow>;

export const MaintenanceDashboard = z.object({
  site_id: Uuid.nullable(),
  from: z.string(),
  to: z.string(),
  active_work_orders: z.number().int(),
  awaiting_assignment: z.number().int(),
  in_progress: z.number().int(),
  awaiting_parts: z.number().int(),
  overdue_work_orders: z.number().int(),
  upcoming_preventive: z.number().int(),
  overdue_preventive: z.number().int(),
  open_breakdowns: z.number().int(),
  machines_under_maintenance: z.number().int(),
  downtime_minutes: z.number().int(),
  unplanned_downtime_minutes: z.number().int(),
  expenditure: DecimalString.nullable(),
  currency_code: z.string(),
  pm_compliance_percent: DecimalString.nullable(),
  mttr_minutes: DecimalString.nullable(),
  by_status: z.record(z.string(), z.number().int()),
  by_priority: z.record(z.string(), z.number().int()),
  recent_breakdowns: z.array(Breakdown),
  overdue: z.array(MaintenanceWorkOrder),
});
export type MaintenanceDashboard = z.infer<typeof MaintenanceDashboard>;
export const MaintenanceDashboardQuery = z.object({
  site_id: Uuid.optional(),
  days: z.coerce.number().int().min(1).max(366).default(30),
});
export type MaintenanceDashboardQuery = z.input<typeof MaintenanceDashboardQuery>;

// -- async contract ------------------------------------------------------------------------------
/** `data` of mom.maintenance.downtime.{started,phase_changed,ended}.v1. */
export const DowntimeEventData = z.object({
  downtime_event_id: Uuid,
  downtime_number: z.string(),
  site_id: Uuid,
  machine_id: Uuid,
  is_planned: z.boolean(),
  event_category: DowntimeCategory,
  phase: DowntimePhase.nullable(),
  breakdown_id: Uuid.nullable(),
  work_order_id: Uuid.nullable(),
  at: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  duration_minutes: z.number().int().nullable(),
  reason: z.string().nullable(),
  /** Other maintenance downtime of the machine still open after this change. */
  machine_has_open_downtime: z.boolean(),
});
export type DowntimeEventData = z.infer<typeof DowntimeEventData>;

/** `data` of mom.maintenance.breakdown.*.v1 and mom.maintenance.work_order.*.v1 (common part). */
export const MaintenanceTimelineData = z.object({
  site_id: Uuid,
  machine_id: Uuid,
  number: z.string(),
  title: z.string(),
  summary: z.string(),
  status: z.string(),
});
export type MaintenanceTimelineData = z.infer<typeof MaintenanceTimelineData>;

export const MAINTENANCE_EVENTS = {
  WORK_ORDER_CREATED: 'mom.maintenance.work_order.created.v1',
  WORK_ORDER_APPROVED: 'mom.maintenance.work_order.approved.v1',
  WORK_ORDER_ASSIGNED: 'mom.maintenance.work_order.assigned.v1',
  WORK_ORDER_STARTED: 'mom.maintenance.work_order.started.v1',
  WORK_ORDER_COMPLETED: 'mom.maintenance.work_order.completed.v1',
  WORK_ORDER_CLOSED: 'mom.maintenance.work_order.closed.v1',
  WORK_ORDER_CANCELLED: 'mom.maintenance.work_order.cancelled.v1',
  PREVENTIVE_DUE: 'mom.maintenance.preventive_schedule.due.v1',
  PREVENTIVE_OVERDUE: 'mom.maintenance.preventive_schedule.overdue.v1',
  PREVENTIVE_MISSED: 'mom.maintenance.preventive_schedule.missed.v1',
  PREVENTIVE_COMPLETED: 'mom.maintenance.preventive_schedule.completed.v1',
  BREAKDOWN_REPORTED: 'mom.maintenance.breakdown.reported.v1',
  BREAKDOWN_RESTORED: 'mom.maintenance.breakdown.restored.v1',
  BREAKDOWN_RESOLVED: 'mom.maintenance.breakdown.resolved.v1',
  DEFECT_REPORTED: 'mom.maintenance.defect.reported.v1',
  DOWNTIME_STARTED: 'mom.maintenance.downtime.started.v1',
  DOWNTIME_PHASE_CHANGED: 'mom.maintenance.downtime.phase_changed.v1',
  DOWNTIME_ENDED: 'mom.maintenance.downtime.ended.v1',
  MATERIALS_REQUESTED: 'mom.maintenance.materials.requested.v1',
  MATERIALS_CONSUMED: 'mom.maintenance.materials.consumed.v1',
  LABOR_RECORDED: 'mom.maintenance.labor.recorded.v1',
  COST_RECORDED: 'mom.maintenance.cost.recorded.v1',
} as const;

export const MAINTENANCE_TOPICS = {
  WORK_ORDER_EVENTS: 'mom.maintenance.work_order.events.v1',
  PREVENTIVE_EVENTS: 'mom.maintenance.preventive_schedule.events.v1',
  BREAKDOWN_EVENTS: 'mom.maintenance.breakdown.events.v1',
  DEFECT_EVENTS: 'mom.maintenance.defect.events.v1',
  DOWNTIME_EVENTS: 'mom.maintenance.downtime.events.v1',
  MATERIALS_EVENTS: 'mom.maintenance.materials.events.v1',
  LABOR_EVENTS: 'mom.maintenance.labor.events.v1',
  COST_EVENTS: 'mom.maintenance.cost.events.v1',
} as const;

// Re-exported so web code can label the reservation reference used for work orders.
export const MAINTENANCE_RESERVATION_REFERENCE = 'maintenance_work_order' as const;
