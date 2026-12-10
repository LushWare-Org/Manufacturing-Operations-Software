/**
 * Quality Management contract (docs/DEV_SECTIONS/G-quality-management.md): inspection plans with
 * versions, typed checkpoints and assignments; inspections with samples, measurements, retests and
 * review; defects with a configurable taxonomy; non-conformance reports; CAPA with root cause
 * analysis and effectiveness checks; batch (lot) quality status and decisions with the inventory
 * instruction contract; approvals and delegations; dashboard and reports. Served by quality-service
 * under /api/v1/quality.
 *
 * Measurements, limits, quantities and money are exact decimals: accepted as JSON numbers or
 * strings, always returned as strings.
 */
import { z } from 'zod';
import { ApprovalEngine, Decimal, DecimalString, IsoDate, IsoDateTime, Uuid } from './common';
import { StockStatus } from './inventory';
import { RequiredSkill } from './maintenance';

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

/** Measurement value or limit: up to 16 integer digits and 8 decimals (numeric(24,8)). */
export const Measure = z
  .union([z.number().finite(), z.string().trim()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v))
  .pipe(
    z
      .string()
      .regex(/^-?\d{1,16}(\.\d{1,8})?$/, 'A decimal number with at most 16 digits and 8 decimals'),
  );

// -- enums ---------------------------------------------------------------------------------------
export const InspectionType = z.enum([
  'incoming',
  'in_process',
  'first_article',
  'final',
  'pre_dispatch',
  'equipment_process',
  'supplier',
]);
export type InspectionType = z.infer<typeof InspectionType>;
export const InspectionStatus = z.enum([
  'planned',
  'in_progress',
  'submitted',
  'completed',
  'cancelled',
]);
export type InspectionStatus = z.infer<typeof InspectionStatus>;
export const InspectionResult = z.enum(['pending', 'passed', 'failed', 'conditional']);
export type InspectionResult = z.infer<typeof InspectionResult>;
export const InspectionSource = z.enum([
  'manual',
  'inventory_receipt',
  'production_operation',
  'production_order',
  'reinspection',
]);
export type InspectionSource = z.infer<typeof InspectionSource>;
export const SamplingMethod = z.enum(['full', 'fixed', 'percent', 'sqrt']);
export type SamplingMethod = z.infer<typeof SamplingMethod>;
export const InspectionFrequency = z.enum([
  'every_lot',
  'every_nth_lot',
  'every_operation',
  'per_order',
  'periodic',
]);
export type InspectionFrequency = z.infer<typeof InspectionFrequency>;
export const InspectionPlanStatus = z.enum(['active', 'inactive', 'archived']);
export type InspectionPlanStatus = z.infer<typeof InspectionPlanStatus>;
export const PlanVersionStatus = z.enum([
  'draft',
  'pending_approval',
  'active',
  'superseded',
  'retired',
]);
export type PlanVersionStatus = z.infer<typeof PlanVersionStatus>;
export const EvaluationKind = z.enum([
  'numeric',
  'boolean',
  'categorical',
  'text',
  'visual',
  'document',
]);
export type EvaluationKind = z.infer<typeof EvaluationKind>;
/** Kinds that the inspector judges (pass / conditional / fail) instead of the system. */
export const JUDGEMENT_KINDS: readonly EvaluationKind[] = ['text', 'visual', 'document'];
export const MeasurementKind = z.enum([
  'dimensional',
  'weight',
  'temperature',
  'pressure',
  'percentage',
  'count',
  'other',
]);
export type MeasurementKind = z.infer<typeof MeasurementKind>;
export const RoundingMode = z.enum(['half_up', 'half_even', 'truncate']);
export type RoundingMode = z.infer<typeof RoundingMode>;
export const Aggregate = z.enum(['each', 'average']);
export type Aggregate = z.infer<typeof Aggregate>;
export const CheckpointCriticality = z.enum(['critical', 'major', 'minor']);
export type CheckpointCriticality = z.infer<typeof CheckpointCriticality>;
export const SampleScope = z.enum(['per_sample', 'once']);
export type SampleScope = z.infer<typeof SampleScope>;
export const Outcome = z.enum(['pass', 'conditional', 'fail']);
export type Outcome = z.infer<typeof Outcome>;
export const ResultStatus = z.enum(['pending', 'recorded', 'not_applicable']);
export type ResultStatus = z.infer<typeof ResultStatus>;
export const SampleResult = z.enum(['pending', 'pass', 'conditional', 'fail']);
export type SampleResult = z.infer<typeof SampleResult>;
export const AssignmentTarget = z.enum(['item', 'item_type', 'operation', 'machine', 'supplier']);
export type AssignmentTarget = z.infer<typeof AssignmentTarget>;

export const QualitySeverity = z.enum(['critical', 'major', 'minor', 'cosmetic']);
export type QualitySeverity = z.infer<typeof QualitySeverity>;
export const DefectSource = z.enum([
  'inspection',
  'production',
  'incoming',
  'customer',
  'internal_audit',
  'supplier',
  'other',
]);
export type DefectSource = z.infer<typeof DefectSource>;
export const QualityDefectStatus = z.enum(['open', 'dispositioned', 'closed', 'cancelled']);
export type QualityDefectStatus = z.infer<typeof QualityDefectStatus>;
export const Disposition = z.enum([
  'use_as_is',
  'rework',
  'repair',
  'scrap',
  'return_to_supplier',
  'regrade',
  'conditional_acceptance',
]);
export type Disposition = z.infer<typeof Disposition>;
/** Dispositions that accept a non-conforming product: deviations. */
export const DEVIATION_DISPOSITIONS: readonly Disposition[] = [
  'use_as_is',
  'conditional_acceptance',
];
export const QualityCodeType = z.enum([
  'defect_category',
  'defect',
  'defect_location',
  'root_cause',
]);
export type QualityCodeType = z.infer<typeof QualityCodeType>;

export const NcrStatus = z.enum([
  'draft',
  'reported',
  'under_review',
  'containment_required',
  'under_investigation',
  'awaiting_disposition',
  'corrective_action_required',
  'pending_verification',
  'resolved',
  'closed',
  'rejected',
]);
export type NcrStatus = z.infer<typeof NcrStatus>;
export const OPEN_NCR_STATUSES: readonly NcrStatus[] = [
  'draft',
  'reported',
  'under_review',
  'containment_required',
  'under_investigation',
  'awaiting_disposition',
  'corrective_action_required',
  'pending_verification',
];
export const NcrAction = z.enum([
  'submit',
  'review',
  'reject',
  'require_containment',
  'investigate',
  'ready_for_verification',
  'verify',
  'close',
  'reopen',
]);
export type NcrAction = z.infer<typeof NcrAction>;
export const NcrSource = z.enum([
  'inspection',
  'defect',
  'customer_complaint',
  'supplier',
  'audit',
  'production',
  'other',
]);
export type NcrSource = z.infer<typeof NcrSource>;
export const DispositionStatus = z.enum(['not_decided', 'pending_approval', 'decided']);
export type DispositionStatus = z.infer<typeof DispositionStatus>;
export const NcrActionType = z.enum(['containment', 'correction']);
export type NcrActionType = z.infer<typeof NcrActionType>;
export const SimpleActionStatus = z.enum(['open', 'done', 'cancelled']);
export type SimpleActionStatus = z.infer<typeof SimpleActionStatus>;

export const CapaType = z.enum(['corrective', 'preventive']);
export type CapaType = z.infer<typeof CapaType>;
export const CapaSource = z.enum(['ncr', 'trend', 'audit', 'customer', 'risk', 'other']);
export type CapaSource = z.infer<typeof CapaSource>;
export const CapaStatus = z.enum([
  'draft',
  'open',
  'investigating',
  'actions_in_progress',
  'pending_verification',
  'closed',
  'cancelled',
]);
export type CapaStatus = z.infer<typeof CapaStatus>;
export const CapaAction = z.enum([
  'submit',
  'start_investigation',
  'plan_actions',
  'cancel',
  'reopen',
]);
export type CapaAction = z.infer<typeof CapaAction>;
export const CapaActionType = z.enum(['containment', 'correction', 'corrective', 'preventive']);
export type CapaActionType = z.infer<typeof CapaActionType>;
export const CapaActionStatus = z.enum(['open', 'in_progress', 'done', 'cancelled']);
export type CapaActionStatus = z.infer<typeof CapaActionStatus>;
export const EffectivenessResult = z.enum(['effective', 'partially_effective', 'not_effective']);
export type EffectivenessResult = z.infer<typeof EffectivenessResult>;
export const QualityRcaStatus = z.enum(['draft', 'completed']);

export const BatchQualityStatus = z.enum([
  'awaiting_inspection',
  'on_hold',
  'quarantined',
  'accepted',
  'conditional_acceptance',
  'rework_required',
  'rejected',
  'released',
]);
export type BatchQualityStatus = z.infer<typeof BatchQualityStatus>;
export const BatchDecisionType = z.enum([
  'awaiting_inspection',
  'hold',
  'quarantine',
  'accept',
  'release',
  'conditional_accept',
  'rework',
  'reject',
]);
export type BatchDecisionType = z.infer<typeof BatchDecisionType>;
export const InstructionStatus = z.enum([
  'not_required',
  'pending',
  'applied',
  'rejected',
  'failed',
  'superseded',
]);
export type InstructionStatus = z.infer<typeof InstructionStatus>;
export const SyncStatus = z.enum(['in_sync', 'pending', 'failed', 'diverged']);
export type SyncStatus = z.infer<typeof SyncStatus>;

export const ApprovalSubject = z.enum([
  'batch_release',
  'batch_reject',
  'batch_rework',
  'deviation',
  'ncr_disposition',
]);
export type ApprovalSubject = z.infer<typeof ApprovalSubject>;
export const QualityApprovalStatus = z.enum([
  'pending',
  'approved',
  'rejected',
  'changes_requested',
  'cancelled',
]);
export type QualityApprovalStatus = z.infer<typeof QualityApprovalStatus>;
export const ApprovalDecisionKind = z.enum(['approved', 'rejected', 'changes_requested']);
export type ApprovalDecisionKind = z.infer<typeof ApprovalDecisionKind>;

// -- shared views --------------------------------------------------------------------------------
export const QualityRef = z.object({ id: Uuid, code: z.string(), name: z.string() });
export type QualityRef = z.infer<typeof QualityRef>;
export const PersonRef = z.object({
  id: Uuid,
  employee_number: z.string(),
  display_name: z.string(),
});
export type PersonRef = z.infer<typeof PersonRef>;
export const QualityTransition = z.object({
  id: Uuid,
  entity_type: z.string(),
  entity_id: Uuid,
  action: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  reason: z.string().nullable(),
  actor_id: z.string(),
  occurred_at: z.string(),
});
export type QualityTransition = z.infer<typeof QualityTransition>;

// -- configuration -------------------------------------------------------------------------------
export const ApprovalLevels = z.strictObject({
  batch_release: z.number().int().min(0).max(3),
  batch_reject: z.number().int().min(0).max(3),
  batch_rework: z.number().int().min(0).max(3),
  deviation: z.number().int().min(0).max(3),
  /** Disposition approval levels per NCR severity. */
  ncr_disposition: z.strictObject({
    critical: z.number().int().min(0).max(3),
    major: z.number().int().min(0).max(3),
    minor: z.number().int().min(0).max(3),
    cosmetic: z.number().int().min(0).max(3),
  }),
});
export type ApprovalLevels = z.infer<typeof ApprovalLevels>;

export const QualityPolicy = z.object({
  inspection_on_receipt: z.boolean(),
  inspection_on_operation: z.boolean(),
  inspection_on_order_completion: z.boolean(),
  release_request_on_pass: z.boolean(),
  hold_on_failure: z.boolean(),
  ncr_on_failure: z.boolean(),
  ncr_on_critical_defect: z.boolean(),
  capa_on_repeat_defects: z.boolean(),
  repeat_defect_threshold: z.number().int(),
  repeat_defect_window_days: z.number().int(),
  review_required_types: z.array(InspectionType),
  containment_required_severities: z.array(QualitySeverity),
  approval_levels: ApprovalLevels,
  sod_inspector_cannot_approve: z.boolean(),
  sod_capa_owner_cannot_verify: z.boolean(),
  rca_methods: z.array(z.string()),
  instruction_retry_minutes: z.number().int(),
  instruction_max_attempts: z.number().int(),
  ncr_due_days: z.record(z.string(), z.number().int()),
  currency_code: z.string(),
  approval_engine: ApprovalEngine,
  version: z.number().int(),
  updated_at: z.string().nullable(),
});
export type QualityPolicy = z.infer<typeof QualityPolicy>;
export const UpdateQualityPolicyBody = z.strictObject({
  inspection_on_receipt: z.boolean().optional(),
  inspection_on_operation: z.boolean().optional(),
  inspection_on_order_completion: z.boolean().optional(),
  release_request_on_pass: z.boolean().optional(),
  hold_on_failure: z.boolean().optional(),
  ncr_on_failure: z.boolean().optional(),
  ncr_on_critical_defect: z.boolean().optional(),
  capa_on_repeat_defects: z.boolean().optional(),
  repeat_defect_threshold: z.number().int().min(2).max(100).optional(),
  repeat_defect_window_days: z.number().int().min(1).max(365).optional(),
  review_required_types: z.array(InspectionType).optional(),
  containment_required_severities: z.array(QualitySeverity).optional(),
  approval_levels: ApprovalLevels.optional(),
  sod_inspector_cannot_approve: z.boolean().optional(),
  sod_capa_owner_cannot_verify: z.boolean().optional(),
  rca_methods: z.array(Code).min(1).max(20).optional(),
  instruction_retry_minutes: z.number().int().min(1).max(1440).optional(),
  instruction_max_attempts: z.number().int().min(1).max(50).optional(),
  ncr_due_days: z.record(QualitySeverity, z.number().int().min(1).max(365)).optional(),
  currency_code: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  approval_engine: ApprovalEngine.optional(),
});
export type UpdateQualityPolicyBody = z.input<typeof UpdateQualityPolicyBody>;

export const QualityCatalogStatus = z.enum(['active', 'inactive']);
export const CheckpointType = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  evaluation: EvaluationKind,
  measurement_kind: MeasurementKind.nullable(),
  default_unit: z.string().nullable(),
  status: QualityCatalogStatus,
  version: z.number().int(),
});
export type CheckpointType = z.infer<typeof CheckpointType>;
export const CreateCheckpointTypeBody = z.strictObject({
  code: Code,
  name: Name,
  evaluation: EvaluationKind,
  measurement_kind: MeasurementKind.nullish(),
  default_unit: z.string().trim().max(20).nullish(),
});
export type CreateCheckpointTypeBody = z.input<typeof CreateCheckpointTypeBody>;
export const UpdateCheckpointTypeBody = z.strictObject({
  name: Name.optional(),
  measurement_kind: MeasurementKind.nullable().optional(),
  default_unit: z.string().trim().max(20).nullable().optional(),
});

export const QualityCode = z.object({
  id: Uuid,
  code_type: QualityCodeType,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  parent_id: Uuid.nullable(),
  parent_code: z.string().nullable(),
  default_severity: QualitySeverity.nullable(),
  status: QualityCatalogStatus,
  version: z.number().int(),
});
export type QualityCode = z.infer<typeof QualityCode>;
export const CreateQualityCodeBody = z.strictObject({
  code_type: QualityCodeType,
  code: Code,
  name: Name,
  description: Text.nullish(),
  parent_id: Uuid.nullish(),
  default_severity: QualitySeverity.nullish(),
});
export type CreateQualityCodeBody = z.input<typeof CreateQualityCodeBody>;
export const UpdateQualityCodeBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
  default_severity: QualitySeverity.nullable().optional(),
});
export const QualityCodeQuery = z.object({
  code_type: QualityCodeType.optional(),
  status: QualityCatalogStatus.optional(),
});

// -- checkpoint specification (library and plan checkpoints) -------------------------------------
const AllowedValue = z.strictObject({ value: z.string().trim().min(1).max(100), outcome: Outcome });
export const CheckpointSpecBody = z.strictObject({
  code: Code,
  name: Name,
  checkpoint_type_id: Uuid,
  stage: z.string().trim().max(60).nullish(),
  description: Text.nullish(),
  instructions: Text.nullish(),
  measurement_method: z.string().trim().max(500).nullish(),
  unit: z.string().trim().max(20).nullish(),
  target_value: Measure.nullish(),
  lower_limit: Measure.nullish(),
  upper_limit: Measure.nullish(),
  lower_conditional_limit: Measure.nullish(),
  upper_conditional_limit: Measure.nullish(),
  decimals: z.number().int().min(0).max(8).default(3),
  rounding_mode: RoundingMode.default('half_up'),
  aggregate: Aggregate.default('each'),
  min_readings: z.number().int().min(1).max(50).default(1),
  expected_boolean: z.boolean().nullish(),
  allowed_values: z.array(AllowedValue).max(50).default([]),
  criticality: CheckpointCriticality.default('major'),
  is_mandatory: z.boolean().default(true),
  requires_evidence: z.boolean().default(false),
  sample_scope: SampleScope.default('per_sample'),
  instrument_type: z.string().trim().max(200).nullish(),
  defect_code_id: Uuid.nullish(),
});
export type CheckpointSpecBody = z.input<typeof CheckpointSpecBody>;

const SpecView = {
  code: z.string(),
  name: z.string(),
  checkpoint_type_id: Uuid,
  checkpoint_type_code: z.string(),
  evaluation: EvaluationKind,
  stage: z.string().nullable(),
  description: z.string().nullable(),
  instructions: z.string().nullable(),
  measurement_method: z.string().nullable(),
  unit: z.string().nullable(),
  target_value: DecimalString.nullable(),
  lower_limit: DecimalString.nullable(),
  upper_limit: DecimalString.nullable(),
  lower_conditional_limit: DecimalString.nullable(),
  upper_conditional_limit: DecimalString.nullable(),
  decimals: z.number().int(),
  rounding_mode: RoundingMode,
  aggregate: Aggregate,
  min_readings: z.number().int(),
  expected_boolean: z.boolean().nullable(),
  allowed_values: z.array(z.object({ value: z.string(), outcome: Outcome })),
  criticality: CheckpointCriticality,
  is_mandatory: z.boolean(),
  requires_evidence: z.boolean(),
  sample_scope: SampleScope,
  instrument_type: z.string().nullable(),
  defect_code_id: Uuid.nullable(),
};
export const CheckpointTemplate = z.object({
  id: Uuid,
  ...SpecView,
  status: QualityCatalogStatus,
  version: z.number().int(),
});
export type CheckpointTemplate = z.infer<typeof CheckpointTemplate>;
export const UpdateCheckpointTemplateBody = CheckpointSpecBody.partial().omit({ code: true });

export const PlanCheckpoint = z.object({
  id: Uuid,
  plan_version_id: Uuid,
  seq: z.number().int(),
  template_id: Uuid.nullable(),
  ...SpecView,
});
export type PlanCheckpoint = z.infer<typeof PlanCheckpoint>;
export const PlanCheckpointInput = CheckpointSpecBody.extend({ template_id: Uuid.nullish() });
export type PlanCheckpointInput = z.input<typeof PlanCheckpointInput>;
export const PutPlanCheckpointsBody = z.strictObject({
  checkpoints: z.array(PlanCheckpointInput).max(200),
});
export type PutPlanCheckpointsBody = z.input<typeof PutPlanCheckpointsBody>;

// -- plans ---------------------------------------------------------------------------------------
export const PlanVersionSettingsBody = z.strictObject({
  sampling_method: SamplingMethod.optional(),
  sample_size: z.number().int().min(1).max(500).nullable().optional(),
  sample_percent: z.number().min(0.01).max(100).nullable().optional(),
  min_sample: z.number().int().min(1).max(500).nullable().optional(),
  max_sample: z.number().int().min(1).max(500).nullable().optional(),
  acceptance_number: z.number().int().min(0).max(500).optional(),
  frequency: InspectionFrequency.optional(),
  frequency_value: z.number().int().min(1).max(10000).nullable().optional(),
  instructions: Text.nullable().optional(),
  required_skills: z.array(RequiredSkill).max(20).optional(),
  change_note: z.string().trim().max(1000).nullable().optional(),
});
export type PlanVersionSettingsBody = z.input<typeof PlanVersionSettingsBody>;

export const CreateInspectionPlanBody = z.strictObject({
  plan_code: Code,
  name: Name,
  description: Text.nullish(),
  inspection_type: InspectionType,
  attributes: Attributes.default({}),
  settings: PlanVersionSettingsBody.default({}),
  checkpoints: z.array(PlanCheckpointInput).max(200).default([]),
});
export type CreateInspectionPlanBody = z.input<typeof CreateInspectionPlanBody>;
export const UpdateInspectionPlanBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullable().optional(),
  attributes: Attributes.optional(),
});
export const NewPlanVersionBody = z.strictObject({
  copy_from_current: z.boolean().default(true),
  change_note: z.string().trim().max(1000).nullish(),
});
export const PlanVersionDecisionBody = z.strictObject({
  reason: Reason.nullish(),
  effective_from: IsoDateTime.nullish(),
});

export const PlanVersion = z.object({
  id: Uuid,
  plan_id: Uuid,
  version_no: z.number().int(),
  status: PlanVersionStatus,
  sampling_method: SamplingMethod,
  sample_size: z.number().int().nullable(),
  sample_percent: DecimalString.nullable(),
  min_sample: z.number().int().nullable(),
  max_sample: z.number().int().nullable(),
  acceptance_number: z.number().int(),
  frequency: InspectionFrequency,
  frequency_value: z.number().int().nullable(),
  instructions: z.string().nullable(),
  required_skills: z.array(RequiredSkill),
  effective_from: z.string().nullable(),
  effective_to: z.string().nullable(),
  change_note: z.string().nullable(),
  submitted_by: Uuid.nullable(),
  submitted_at: z.string().nullable(),
  approved_by: Uuid.nullable(),
  approved_at: z.string().nullable(),
  rejection_reason: z.string().nullable(),
  checkpoint_count: z.number().int(),
  version: z.number().int(),
});
export type PlanVersion = z.infer<typeof PlanVersion>;
export const PlanVersionDetail = PlanVersion.extend({ checkpoints: z.array(PlanCheckpoint) });
export type PlanVersionDetail = z.infer<typeof PlanVersionDetail>;

export const PlanAssignmentBody = z.strictObject({
  target_type: AssignmentTarget,
  target_id: Uuid.nullish(),
  target_code: z.string().trim().min(1).max(60).nullish(),
  site_id: Uuid.nullish(),
  priority: z.number().int().min(1).max(999).default(100),
});
export type PlanAssignmentBody = z.input<typeof PlanAssignmentBody>;
export const PlanAssignment = z.object({
  id: Uuid,
  plan_id: Uuid,
  target_type: AssignmentTarget,
  target_id: Uuid.nullable(),
  target_code: z.string().nullable(),
  target_label: z.string(),
  site_id: Uuid.nullable(),
  priority: z.number().int(),
  status: QualityCatalogStatus,
});
export type PlanAssignment = z.infer<typeof PlanAssignment>;

export const InspectionPlan = z.object({
  id: Uuid,
  plan_code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  inspection_type: InspectionType,
  status: InspectionPlanStatus,
  active_version_id: Uuid.nullable(),
  active_version_no: z.number().int().nullable(),
  draft_version_id: Uuid.nullable(),
  draft_status: PlanVersionStatus.nullable(),
  assignment_count: z.number().int(),
  attributes: Attributes,
  version: z.number().int(),
  updated_at: z.string(),
});
export type InspectionPlan = z.infer<typeof InspectionPlan>;
export const InspectionPlanDetail = InspectionPlan.extend({
  versions: z.array(PlanVersion),
  assignments: z.array(PlanAssignment),
});
export type InspectionPlanDetail = z.infer<typeof InspectionPlanDetail>;
export const InspectionPlanListQuery = z.object({
  inspection_type: InspectionType.optional(),
  status: InspectionPlanStatus.optional(),
  q: z.string().max(100).optional(),
});
export const PlanResolutionQuery = z.object({
  inspection_type: InspectionType,
  site_id: Uuid.optional(),
  item_id: Uuid.optional(),
  operation_code: z.string().max(60).optional(),
  machine_id: Uuid.optional(),
  supplier_code: z.string().max(60).optional(),
  at: IsoDateTime.optional(),
});
export type PlanResolutionQuery = z.input<typeof PlanResolutionQuery>;
export const PlanResolution = z.object({
  plan_id: Uuid,
  plan_code: z.string(),
  plan_version_id: Uuid,
  version_no: z.number().int(),
  matched_by: AssignmentTarget,
});
export type PlanResolution = z.infer<typeof PlanResolution>;

// -- inspections ---------------------------------------------------------------------------------
export const CreateInspectionBody = z.strictObject({
  site_id: Uuid,
  inspection_type: InspectionType,
  /** A plan; when omitted the plan is resolved from the context (§4.1). */
  plan_id: Uuid.nullish(),
  item_id: Uuid,
  lot_id: Uuid.nullish(),
  production_order_id: Uuid.nullish(),
  operation_code: z.string().trim().max(60).nullish(),
  machine_id: Uuid.nullish(),
  supplier_code: z.string().trim().max(60).nullish(),
  supplier_name: z.string().trim().max(200).nullish(),
  purchase_order_reference: z.string().trim().max(60).nullish(),
  lot_quantity: Positive.nullish(),
  uom: z.string().trim().max(10).nullish(),
  inspector_employee_id: Uuid.nullish(),
  scheduled_for: IsoDateTime.nullish(),
  attributes: Attributes.default({}),
});
export type CreateInspectionBody = z.input<typeof CreateInspectionBody>;
export const InspectionListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  inspection_type: InspectionType.optional(),
  result: InspectionResult.optional(),
  item_id: Uuid.optional(),
  lot_id: Uuid.optional(),
  production_order_id: Uuid.optional(),
  supplier_code: z.string().optional(),
  open: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type InspectionListQuery = z.input<typeof InspectionListQuery>;

export const Inspection = z.object({
  id: Uuid,
  site_id: Uuid,
  inspection_number: z.string(),
  inspection_type: InspectionType,
  status: InspectionStatus,
  result: InspectionResult,
  first_pass_result: InspectionResult,
  source_type: InspectionSource,
  plan_id: Uuid,
  plan_code: z.string(),
  plan_name: z.string(),
  plan_version_id: Uuid,
  version_no: z.number().int(),
  item_id: Uuid,
  item_code: z.string(),
  item_name: z.string(),
  lot_id: Uuid.nullable(),
  lot_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  order_number: z.string().nullable(),
  operation_code: z.string().nullable(),
  machine_id: Uuid.nullable(),
  machine_code: z.string().nullable(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  purchase_order_reference: z.string().nullable(),
  lot_quantity: DecimalString.nullable(),
  uom: z.string().nullable(),
  sample_size: z.number().int(),
  acceptance_number: z.number().int(),
  defective_samples: z.number().int(),
  retest_count: z.number().int(),
  inspector: PersonRef.nullable(),
  scheduled_for: z.string().nullable(),
  started_at: z.string().nullable(),
  submitted_at: z.string().nullable(),
  submitted_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  reviewed_by: Uuid.nullable(),
  review_notes: z.string().nullable(),
  reinspection_of_id: Uuid.nullable(),
  cancel_reason: z.string().nullable(),
  created_at: z.string(),
  version: z.number().int(),
});
export type Inspection = z.infer<typeof Inspection>;

export const MeasurementReading = z.object({
  id: Uuid,
  reading_no: z.number().int(),
  raw_value: z.string(),
  numeric_value: DecimalString.nullable(),
  unit: z.string().nullable(),
  measured_at: z.string(),
  measured_by: Uuid.nullable(),
});
export const CheckpointResultView = z.object({
  id: Uuid,
  checkpoint_id: Uuid,
  sample_id: Uuid.nullable(),
  sample_no: z.number().int().nullable(),
  attempt_no: z.number().int(),
  is_current: z.boolean(),
  status: ResultStatus,
  outcome: Outcome.nullable(),
  value: DecimalString.nullable(),
  evaluated_value: DecimalString.nullable(),
  deviation: DecimalString.nullable(),
  boolean_value: z.boolean().nullable(),
  selected_value: z.string().nullable(),
  text_value: z.string().nullable(),
  criteria: z.record(z.string(), z.unknown()),
  instrument_machine_id: Uuid.nullable(),
  instrument_code: z.string().nullable(),
  calibration_reference: z.string().nullable(),
  evidence_document_ids: z.array(Uuid),
  comment: z.string().nullable(),
  retest_reason: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string().nullable(),
  readings: z.array(MeasurementReading),
});
export type CheckpointResultView = z.infer<typeof CheckpointResultView>;
export const InspectionSampleView = z.object({
  id: Uuid,
  sample_no: z.number().int(),
  sample_reference: z.string().nullable(),
  result: SampleResult,
});
export const InspectionDetail = Inspection.extend({
  instructions: z.string().nullable(),
  checkpoints: z.array(PlanCheckpoint),
  samples: z.array(InspectionSampleView),
  results: z.array(CheckpointResultView),
  defect_count: z.number().int(),
  ncr_count: z.number().int(),
  /** Mandatory results still missing (checkpoint, sample) — submission is refused while > 0. */
  missing: z.array(z.object({ checkpoint_id: Uuid, sample_no: z.number().int().nullable() })),
  attributes: Attributes,
});
export type InspectionDetail = z.infer<typeof InspectionDetail>;

export const ResultEntry = z.strictObject({
  checkpoint_id: Uuid,
  /** Sample number for per-sample checkpoints; omitted for once-per-inspection checkpoints. */
  sample_no: z.number().int().min(1).nullish(),
  readings: z.array(Measure).max(50).nullish(),
  boolean_value: z.boolean().nullish(),
  selected_value: z.string().trim().max(100).nullish(),
  text_value: Text.nullish(),
  /** Inspector judgement (text, visual, document checkpoints). */
  outcome: Outcome.nullish(),
  not_applicable: z.boolean().default(false),
  instrument_machine_id: Uuid.nullish(),
  instrument_code: z.string().trim().max(60).nullish(),
  calibration_reference: z.string().trim().max(100).nullish(),
  evidence_document_ids: z.array(Uuid).max(20).nullish(),
  comment: z.string().trim().max(2000).nullish(),
});
export type ResultEntry = z.input<typeof ResultEntry>;
export const RecordResultsBody = z.strictObject({
  entries: z.array(ResultEntry).min(1).max(500),
  measured_at: IsoDateTime.nullish(),
});
export type RecordResultsBody = z.input<typeof RecordResultsBody>;
export const RetestBody = z.strictObject({
  result_ids: z.array(Uuid).min(1).max(200),
  reason: RequiredReason,
});
export const SubmitInspectionBody = z.strictObject({ notes: Reason.nullish() });
export const ReviewInspectionBody = z.strictObject({
  decision: z.enum(['approve', 'request_changes']),
  notes: Reason.nullish(),
});
export const QualityReasonBody = z.strictObject({ reason: RequiredReason });
export const OptionalReasonBody = z.strictObject({ reason: Reason.nullish() });

// -- defects -------------------------------------------------------------------------------------
export const CreateDefectBody = z.strictObject({
  site_id: Uuid,
  source: DefectSource.default('inspection'),
  inspection_id: Uuid.nullish(),
  checkpoint_result_id: Uuid.nullish(),
  item_id: Uuid.nullish(),
  lot_id: Uuid.nullish(),
  production_order_id: Uuid.nullish(),
  operation_code: z.string().trim().max(60).nullish(),
  machine_id: Uuid.nullish(),
  supplier_code: z.string().trim().max(60).nullish(),
  supplier_name: z.string().trim().max(200).nullish(),
  category_code_id: Uuid.nullish(),
  defect_code_id: Uuid.nullish(),
  location_code_id: Uuid.nullish(),
  location_detail: z.string().trim().max(300).nullish(),
  severity: QualitySeverity,
  title: Title,
  description: Text.nullish(),
  quantity: Positive.default('1'),
  uom: z.string().trim().max(10).nullish(),
  detected_at: IsoDateTime.nullish(),
  detected_by_employee_id: Uuid.nullish(),
  attributes: Attributes.default({}),
});
export type CreateDefectBody = z.input<typeof CreateDefectBody>;
export const UpdateDefectBody = z.strictObject({
  category_code_id: Uuid.nullable().optional(),
  defect_code_id: Uuid.nullable().optional(),
  location_code_id: Uuid.nullable().optional(),
  location_detail: z.string().trim().max(300).nullable().optional(),
  severity: QualitySeverity.optional(),
  title: Title.optional(),
  description: Text.nullable().optional(),
  quantity: Positive.optional(),
  machine_id: Uuid.nullable().optional(),
});
export const DefectDispositionBody = z.strictObject({
  disposition: Disposition,
  quantity: Positive.nullish(),
  notes: RequiredReason,
});
export const LinkMaintenanceBody = z.strictObject({
  maintenance_reference: z.string().trim().min(1).max(60),
  maintenance_id: Uuid.nullish(),
});
export const QualityDefectListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  severity: QualitySeverity.optional(),
  inspection_id: Uuid.optional(),
  lot_id: Uuid.optional(),
  item_id: Uuid.optional(),
  ncr_id: Uuid.optional(),
  defect_code_id: Uuid.optional(),
  supplier_code: z.string().optional(),
  open: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type QualityDefectListQuery = z.input<typeof QualityDefectListQuery>;
export const QualityDefect = z.object({
  id: Uuid,
  site_id: Uuid,
  defect_number: z.string(),
  source: DefectSource,
  inspection_id: Uuid.nullable(),
  inspection_number: z.string().nullable(),
  checkpoint_result_id: Uuid.nullable(),
  item_id: Uuid.nullable(),
  item_code: z.string().nullable(),
  lot_id: Uuid.nullable(),
  lot_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  order_number: z.string().nullable(),
  operation_code: z.string().nullable(),
  machine_id: Uuid.nullable(),
  machine_code: z.string().nullable(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  category: QualityRef.nullable(),
  defect_code: QualityRef.nullable(),
  location_code: QualityRef.nullable(),
  location_detail: z.string().nullable(),
  severity: QualitySeverity,
  title: z.string(),
  description: z.string().nullable(),
  quantity: DecimalString,
  uom: z.string().nullable(),
  detected_at: z.string(),
  detected_by: Uuid.nullable(),
  detected_by_employee: PersonRef.nullable(),
  status: QualityDefectStatus,
  disposition: Disposition.nullable(),
  disposition_quantity: DecimalString.nullable(),
  disposition_notes: z.string().nullable(),
  dispositioned_by: Uuid.nullable(),
  dispositioned_at: z.string().nullable(),
  ncr_id: Uuid.nullable(),
  ncr_number: z.string().nullable(),
  maintenance_reference: z.string().nullable(),
  cancel_reason: z.string().nullable(),
  version: z.number().int(),
});
export type QualityDefect = z.infer<typeof QualityDefect>;

// -- root cause analysis -------------------------------------------------------------------------
export const CreateQualityRcaBody = z.strictObject({
  ncr_id: Uuid.nullish(),
  capa_id: Uuid.nullish(),
  method: Code,
  problem_statement: Text.nullish(),
  analysis: Attributes.default({}),
  root_cause: Text.nullish(),
  root_cause_code_id: Uuid.nullish(),
  contributing_factors: Text.nullish(),
});
export type CreateQualityRcaBody = z.input<typeof CreateQualityRcaBody>;
export const UpdateQualityRcaBody = z.strictObject({
  problem_statement: Text.nullable().optional(),
  analysis: Attributes.optional(),
  root_cause: Text.nullable().optional(),
  root_cause_code_id: Uuid.nullable().optional(),
  contributing_factors: Text.nullable().optional(),
});
export const QualityRca = z.object({
  id: Uuid,
  site_id: Uuid,
  ncr_id: Uuid.nullable(),
  capa_id: Uuid.nullable(),
  method: z.string(),
  problem_statement: z.string().nullable(),
  analysis: Attributes,
  root_cause: z.string().nullable(),
  root_cause_code: QualityRef.nullable(),
  contributing_factors: z.string().nullable(),
  status: QualityRcaStatus,
  completed_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  version: z.number().int(),
});
export type QualityRca = z.infer<typeof QualityRca>;

// -- non-conformance -----------------------------------------------------------------------------
export const NcrLotInput = z.strictObject({ lot_id: Uuid, quantity: Positive.nullish() });
export const CreateNcrBody = z.strictObject({
  site_id: Uuid,
  title: Title,
  description: Text.nullish(),
  source_type: NcrSource.default('other'),
  inspection_id: Uuid.nullish(),
  defect_ids: z.array(Uuid).max(100).default([]),
  item_id: Uuid.nullish(),
  lot_id: Uuid.nullish(),
  production_order_id: Uuid.nullish(),
  operation_code: z.string().trim().max(60).nullish(),
  machine_id: Uuid.nullish(),
  supplier_code: z.string().trim().max(60).nullish(),
  supplier_name: z.string().trim().max(200).nullish(),
  purchase_order_reference: z.string().trim().max(60).nullish(),
  severity: QualitySeverity,
  priority: Priority.nullish(),
  affected_quantity: NonNegative.nullish(),
  uom: z.string().trim().max(10).nullish(),
  department_name: z.string().trim().max(200).nullish(),
  owner_employee_id: Uuid.nullish(),
  due_on: IsoDate.nullish(),
  lots: z.array(NcrLotInput).max(100).default([]),
  submit: z.boolean().default(true),
  attributes: Attributes.default({}),
});
export type CreateNcrBody = z.input<typeof CreateNcrBody>;
export const UpdateNcrBody = z.strictObject({
  title: Title.optional(),
  description: Text.nullable().optional(),
  severity: QualitySeverity.optional(),
  priority: Priority.optional(),
  affected_quantity: NonNegative.nullable().optional(),
  department_name: z.string().trim().max(200).nullable().optional(),
  owner_employee_id: Uuid.nullable().optional(),
  due_on: IsoDate.nullable().optional(),
  containment_summary: Text.nullable().optional(),
  requires_capa: z.boolean().optional(),
  cost_amount: NonNegative.nullable().optional(),
  machine_id: Uuid.nullable().optional(),
});
export const NcrTransitionBody = z.strictObject({ reason: Reason.nullish() });
export const NcrRootCauseBody = z.strictObject({
  root_cause: z.string().trim().min(1, 'A root cause is required').max(8000),
  root_cause_code_id: Uuid.nullish(),
});
export const NcrDispositionBody = z.strictObject({
  disposition: Disposition,
  quantity: NonNegative.nullish(),
  notes: RequiredReason,
  requires_capa: z.boolean().default(false),
});
export const NcrVerifyBody = z.strictObject({
  effective: z.boolean(),
  notes: RequiredReason,
});
export const NcrCloseBody = z.strictObject({ resolution: z.string().trim().min(1).max(8000) });
export const NcrActionBody = z.strictObject({
  action_type: NcrActionType.default('containment'),
  description: z.string().trim().min(1).max(2000),
  owner_employee_id: Uuid.nullish(),
  due_on: IsoDate.nullish(),
});
export const UpdateNcrActionBody = z.strictObject({
  description: z.string().trim().min(1).max(2000).optional(),
  owner_employee_id: Uuid.nullable().optional(),
  due_on: IsoDate.nullable().optional(),
});
export const ActionCompleteBody = z.strictObject({ notes: Reason.nullish() });
export const NcrLotsBody = z.strictObject({ lots: z.array(NcrLotInput).min(1).max(100) });
export const NcrDefectsBody = z.strictObject({ defect_ids: z.array(Uuid).min(1).max(100) });
export const NcrListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  severity: QualitySeverity.optional(),
  lot_id: Uuid.optional(),
  item_id: Uuid.optional(),
  inspection_id: Uuid.optional(),
  supplier_code: z.string().optional(),
  open: Bool.optional(),
  overdue: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type NcrListQuery = z.input<typeof NcrListQuery>;
export const NonConformance = z.object({
  id: Uuid,
  site_id: Uuid,
  ncr_number: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  source_type: NcrSource,
  inspection_id: Uuid.nullable(),
  inspection_number: z.string().nullable(),
  item_id: Uuid.nullable(),
  item_code: z.string().nullable(),
  lot_id: Uuid.nullable(),
  lot_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  order_number: z.string().nullable(),
  operation_code: z.string().nullable(),
  machine_id: Uuid.nullable(),
  machine_code: z.string().nullable(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  purchase_order_reference: z.string().nullable(),
  severity: QualitySeverity,
  priority: z.number().int(),
  affected_quantity: DecimalString.nullable(),
  uom: z.string().nullable(),
  department_name: z.string().nullable(),
  owner: PersonRef.nullable(),
  due_on: z.string().nullable(),
  is_overdue: z.boolean(),
  status: NcrStatus,
  containment_summary: z.string().nullable(),
  root_cause: z.string().nullable(),
  root_cause_code: QualityRef.nullable(),
  disposition: Disposition.nullable(),
  disposition_quantity: DecimalString.nullable(),
  disposition_notes: z.string().nullable(),
  disposition_status: DispositionStatus,
  disposition_by: Uuid.nullable(),
  disposition_at: z.string().nullable(),
  requires_capa: z.boolean(),
  cost_amount: DecimalString.nullable(),
  resolution: z.string().nullable(),
  verification_notes: z.string().nullable(),
  verified_by: Uuid.nullable(),
  verified_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  rejection_reason: z.string().nullable(),
  reopen_count: z.number().int(),
  maintenance_reference: z.string().nullable(),
  created_by: Uuid.nullable(),
  created_at: z.string(),
  version: z.number().int(),
});
export type NonConformance = z.infer<typeof NonConformance>;
export const NcrLotView = z.object({
  id: Uuid,
  lot_id: Uuid,
  item_id: Uuid,
  item_code: z.string(),
  lot_number: z.string(),
  quantity: DecimalString.nullable(),
  uom: z.string().nullable(),
  quality_status: BatchQualityStatus.nullable(),
});
export const NcrActionView = z.object({
  id: Uuid,
  action_type: NcrActionType,
  description: z.string(),
  owner: PersonRef.nullable(),
  due_on: z.string().nullable(),
  status: SimpleActionStatus,
  result_notes: z.string().nullable(),
  completed_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  version: z.number().int(),
});
export type NcrActionView = z.infer<typeof NcrActionView>;
export const NcrDetail = NonConformance.extend({
  lots: z.array(NcrLotView),
  actions: z.array(NcrActionView),
  defects: z.array(QualityDefect),
  analyses: z.array(QualityRca),
  capas: z.array(
    z.object({ id: Uuid, capa_number: z.string(), status: CapaStatus, title: z.string() }),
  ),
  approvals: z.array(
    z.object({ id: Uuid, request_number: z.string(), status: QualityApprovalStatus }),
  ),
  allowed_actions: z.array(z.string()),
});
export type NcrDetail = z.infer<typeof NcrDetail>;

// -- CAPA ----------------------------------------------------------------------------------------
export const CreateCapaBody = z.strictObject({
  site_id: Uuid,
  capa_type: CapaType,
  source: CapaSource.default('ncr'),
  title: Title,
  problem_statement: Text.nullish(),
  priority: Priority.default(3),
  owner_employee_id: Uuid.nullish(),
  item_id: Uuid.nullish(),
  supplier_code: z.string().trim().max(60).nullish(),
  machine_id: Uuid.nullish(),
  defect_code_id: Uuid.nullish(),
  ncr_ids: z.array(Uuid).max(50).default([]),
  investigation_due_on: IsoDate.nullish(),
  implementation_due_on: IsoDate.nullish(),
  verification_due_on: IsoDate.nullish(),
  effectiveness_criteria: Text.nullish(),
  submit: z.boolean().default(true),
  attributes: Attributes.default({}),
});
export type CreateCapaBody = z.input<typeof CreateCapaBody>;
export const UpdateCapaBody = z.strictObject({
  title: Title.optional(),
  problem_statement: Text.nullable().optional(),
  priority: Priority.optional(),
  owner_employee_id: Uuid.nullable().optional(),
  investigation_due_on: IsoDate.nullable().optional(),
  implementation_due_on: IsoDate.nullable().optional(),
  verification_due_on: IsoDate.nullable().optional(),
  effectiveness_criteria: Text.nullable().optional(),
});
export const CapaActionBody = z.strictObject({
  action_type: CapaActionType,
  description: z.string().trim().min(1).max(2000),
  owner_employee_id: Uuid.nullish(),
  due_on: IsoDate.nullish(),
});
export const UpdateCapaActionBody = z.strictObject({
  description: z.string().trim().min(1).max(2000).optional(),
  owner_employee_id: Uuid.nullable().optional(),
  due_on: IsoDate.nullable().optional(),
  progress_percent: z.number().int().min(0).max(100).optional(),
  status: z.enum(['open', 'in_progress']).optional(),
});
export const CapaActionCompleteBody = z.strictObject({
  notes: z.string().trim().min(1, 'Completion notes are required').max(4000),
  evidence_document_ids: z.array(Uuid).max(20).default([]),
});
export const CapaVerifyBody = z.strictObject({
  result: EffectivenessResult,
  method: z.string().trim().max(200).nullish(),
  criteria: Text.nullish(),
  evidence: z.string().trim().min(1, 'Describe the evidence').max(8000),
  data: Attributes.default({}),
});
export const CapaLinksBody = z.strictObject({ ncr_ids: z.array(Uuid).min(1).max(50) });
export const CapaListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().optional(),
  capa_type: CapaType.optional(),
  open: Bool.optional(),
  overdue: Bool.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type CapaListQuery = z.input<typeof CapaListQuery>;
export const Capa = z.object({
  id: Uuid,
  site_id: Uuid,
  capa_number: z.string(),
  capa_type: CapaType,
  source: CapaSource,
  title: z.string(),
  problem_statement: z.string().nullable(),
  priority: z.number().int(),
  owner: PersonRef.nullable(),
  item_id: Uuid.nullable(),
  item_code: z.string().nullable(),
  supplier_code: z.string().nullable(),
  machine_id: Uuid.nullable(),
  defect_code: QualityRef.nullable(),
  status: CapaStatus,
  investigation_due_on: z.string().nullable(),
  implementation_due_on: z.string().nullable(),
  verification_due_on: z.string().nullable(),
  effectiveness_criteria: z.string().nullable(),
  open_actions: z.number().int(),
  overdue_actions: z.number().int(),
  closed_at: z.string().nullable(),
  reopen_count: z.number().int(),
  cancel_reason: z.string().nullable(),
  created_at: z.string(),
  version: z.number().int(),
});
export type Capa = z.infer<typeof Capa>;
export const CapaActionView = z.object({
  id: Uuid,
  action_type: CapaActionType,
  description: z.string(),
  owner: PersonRef.nullable(),
  due_on: z.string().nullable(),
  is_overdue: z.boolean(),
  status: CapaActionStatus,
  progress_percent: z.number().int(),
  completion_notes: z.string().nullable(),
  evidence_document_ids: z.array(Uuid),
  completed_by: Uuid.nullable(),
  completed_at: z.string().nullable(),
  version: z.number().int(),
});
export type CapaActionView = z.infer<typeof CapaActionView>;
export const EffectivenessCheck = z.object({
  id: Uuid,
  check_no: z.number().int(),
  method: z.string().nullable(),
  criteria: z.string().nullable(),
  result: EffectivenessResult,
  evidence: z.string(),
  data: Attributes,
  verified_by: Uuid,
  verified_at: z.string(),
});
export type EffectivenessCheck = z.infer<typeof EffectivenessCheck>;
export const CapaDetail = Capa.extend({
  actions: z.array(CapaActionView),
  analyses: z.array(QualityRca),
  checks: z.array(EffectivenessCheck),
  ncrs: z.array(
    z.object({ id: Uuid, ncr_number: z.string(), status: NcrStatus, title: z.string() }),
  ),
  allowed_actions: z.array(z.string()),
});
export type CapaDetail = z.infer<typeof CapaDetail>;

// -- batch quality -------------------------------------------------------------------------------
export const BatchQuality = z.object({
  id: Uuid,
  site_id: Uuid,
  lot_id: Uuid,
  lot_number: z.string(),
  item_id: Uuid,
  item_code: z.string(),
  item_name: z.string(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  quality_status: BatchQualityStatus,
  status_reason: z.string().nullable(),
  plan_missing: z.boolean(),
  last_inspection_id: Uuid.nullable(),
  last_inspection_number: z.string().nullable(),
  last_inspection_result: InspectionResult.nullable(),
  inventory_status: StockStatus.nullable(),
  sync_status: SyncStatus,
  open_ncrs: z.number().int(),
  pending_approval_id: Uuid.nullable(),
  updated_at: z.string(),
  version: z.number().int(),
});
export type BatchQuality = z.infer<typeof BatchQuality>;
export const BatchDecision = z.object({
  id: Uuid,
  batch_id: Uuid,
  lot_id: Uuid,
  decision: BatchDecisionType,
  from_status: BatchQualityStatus.nullable(),
  to_status: BatchQualityStatus,
  reason: z.string(),
  inspection_id: Uuid.nullable(),
  ncr_id: Uuid.nullable(),
  approval_request_id: Uuid.nullable(),
  decided_by: Uuid,
  decided_at: z.string(),
  inventory_target: StockStatus.nullable(),
  instruction_status: InstructionStatus,
  instruction_attempts: z.number().int(),
  instruction_sent_at: z.string().nullable(),
  instruction_completed_at: z.string().nullable(),
  instruction_error_code: z.string().nullable(),
  instruction_error: z.string().nullable(),
  inventory_movement_ids: z.array(Uuid),
});
export type BatchDecision = z.infer<typeof BatchDecision>;
export const BatchListQuery = z.object({
  site_id: Uuid.optional(),
  quality_status: z.string().optional(),
  sync_status: SyncStatus.optional(),
  item_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type BatchListQuery = z.input<typeof BatchListQuery>;
export const BatchActionBody = z.strictObject({
  site_id: Uuid,
  reason: RequiredReason,
  inspection_id: Uuid.nullish(),
  ncr_id: Uuid.nullish(),
});
export type BatchActionBody = z.input<typeof BatchActionBody>;
export const BatchActionResult = z.object({
  batch: BatchQuality,
  decision: BatchDecision.nullable(),
  approval_request: z
    .object({ id: Uuid, request_number: z.string(), status: QualityApprovalStatus })
    .nullable(),
  pending_approval: z.boolean(),
});
export type BatchActionResult = z.infer<typeof BatchActionResult>;
export const LotQualitySummary = z.object({
  lot_id: Uuid,
  lot_number: z.string().nullable(),
  item_code: z.string().nullable(),
  statuses: z.array(z.object({ site_id: Uuid, quality_status: BatchQualityStatus })),
  inspections: z.number().int(),
  failed_inspections: z.number().int(),
  open_defects: z.number().int(),
  open_ncrs: z.number().int(),
});
export type LotQualitySummary = z.infer<typeof LotQualitySummary>;
export const QualitySummaryBody = z.strictObject({ lot_ids: z.array(Uuid).min(1).max(500) });
export const BatchHistory = z.object({
  lot: z.object({
    id: Uuid,
    lot_number: z.string(),
    item_id: Uuid,
    item_code: z.string(),
    item_name: z.string(),
    origin: z.string().nullable(),
    supplier_code: z.string().nullable(),
    supplier_name: z.string().nullable(),
    supplier_lot_number: z.string().nullable(),
    purchase_order_reference: z.string().nullable(),
    production_order_id: Uuid.nullable(),
    inventory_status: StockStatus.nullable(),
  }),
  batches: z.array(BatchQuality),
  decisions: z.array(BatchDecision),
  inspections: z.array(Inspection),
  defects: z.array(QualityDefect),
  ncrs: z.array(NonConformance),
  capas: z.array(
    z.object({ id: Uuid, capa_number: z.string(), status: CapaStatus, title: z.string() }),
  ),
});
export type BatchHistory = z.infer<typeof BatchHistory>;

// -- approvals -----------------------------------------------------------------------------------
export const ApprovalRequest = z.object({
  id: Uuid,
  site_id: Uuid,
  request_number: z.string(),
  subject_type: ApprovalSubject,
  subject_id: Uuid,
  lot_id: Uuid.nullable(),
  summary: z.string(),
  payload: Attributes,
  required_levels: z.number().int(),
  current_level: z.number().int(),
  status: QualityApprovalStatus,
  assigned_to_user_id: Uuid.nullable(),
  requested_by: Uuid,
  requested_at: z.string(),
  completed_at: z.string().nullable(),
  inspection_id: Uuid.nullable(),
  /** `workflow`: decided in Workflow & Approval. */
  engine: ApprovalEngine,
  version: z.number().int(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
export const ApprovalDecisionView = z.object({
  id: Uuid,
  level: z.number().int(),
  decision: ApprovalDecisionKind,
  decided_by: Uuid,
  on_behalf_of: Uuid.nullable(),
  comments: z.string().nullable(),
  decided_at: z.string(),
});
export const ApprovalDetail = ApprovalRequest.extend({
  decisions: z.array(ApprovalDecisionView),
  can_decide: z.boolean(),
  blocked_reason: z.string().nullable(),
});
export type ApprovalDetail = z.infer<typeof ApprovalDetail>;
export const ApprovalListQuery = z.object({
  site_id: Uuid.optional(),
  status: QualityApprovalStatus.optional(),
  subject_type: ApprovalSubject.optional(),
  lot_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const ApprovalDecisionBody = z.strictObject({ comments: Reason.nullish() });
export const ApprovalAssignBody = z.strictObject({ assigned_to_user_id: Uuid.nullable() });
export const DelegationBody = z.strictObject({
  delegator_user_id: Uuid.nullish(),
  delegate_user_id: Uuid,
  site_id: Uuid.nullish(),
  subject_types: z.array(ApprovalSubject).default([]),
  valid_from: IsoDateTime,
  valid_to: IsoDateTime,
  reason: Reason.nullish(),
});
export type DelegationBody = z.input<typeof DelegationBody>;
export const ApprovalDelegation = z.object({
  id: Uuid,
  delegator_user_id: Uuid,
  delegate_user_id: Uuid,
  site_id: Uuid.nullable(),
  subject_types: z.array(ApprovalSubject),
  valid_from: z.string(),
  valid_to: z.string(),
  reason: z.string().nullable(),
  status: z.enum(['active', 'revoked']),
  version: z.number().int(),
});
export type ApprovalDelegation = z.infer<typeof ApprovalDelegation>;

// -- dashboard and reports -----------------------------------------------------------------------
export const QualityReportQuery = z.object({
  site_id: Uuid.optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  inspection_type: InspectionType.optional(),
  item_id: Uuid.optional(),
  supplier_code: z.string().optional(),
});
export type QualityReportQuery = z.input<typeof QualityReportQuery>;
const Cell = z.union([z.string(), z.number(), z.null()]);
/** Tabular report: rows of named cells plus period totals. Rates are percentages as strings. */
export const QualityReport = z.object({
  report: z.string(),
  from: z.string(),
  to: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), Cell)),
  summary: z.record(z.string(), Cell),
});
export type QualityReport = z.infer<typeof QualityReport>;
export const QualityDashboard = z.object({
  from: z.string(),
  to: z.string(),
  inspections_planned: z.number().int(),
  inspections_in_progress: z.number().int(),
  inspections_awaiting_review: z.number().int(),
  inspections_completed: z.number().int(),
  pass_rate: z.string().nullable(),
  failure_rate: z.string().nullable(),
  first_pass_yield: z.string().nullable(),
  open_defects: z.number().int(),
  critical_defects: z.number().int(),
  open_ncrs: z.number().int(),
  overdue_ncrs: z.number().int(),
  open_capas: z.number().int(),
  overdue_capa_actions: z.number().int(),
  batches_on_hold: z.number().int(),
  batches_awaiting_release: z.number().int(),
  batches_awaiting_inspection: z.number().int(),
  instruction_exceptions: z.number().int(),
  pending_approvals: z.number().int(),
  trend: z.array(
    z.object({
      week: z.string(),
      completed: z.number().int(),
      passed: z.number().int(),
      failed: z.number().int(),
      defects: z.number().int(),
    }),
  ),
  top_defects: z.array(z.object({ code: z.string(), name: z.string(), count: z.number().int() })),
});
export type QualityDashboard = z.infer<typeof QualityDashboard>;

// -- events --------------------------------------------------------------------------------------
/** `data` of mom.quality.batch.disposition_instructed.v1 — the instruction inventory applies. */
export const BatchInstructionData = z.looseObject({
  instruction_id: Uuid,
  batch_id: Uuid,
  lot_id: Uuid,
  lot_number: z.string(),
  item_id: Uuid,
  site_id: Uuid,
  decision: BatchDecisionType,
  target_status: StockStatus,
  reason: z.string(),
  attempt: z.number().int(),
  inspection_number: z.string().nullish(),
  ncr_number: z.string().nullish(),
});
export type BatchInstructionData = z.infer<typeof BatchInstructionData>;
/** `data` of mom.inventory.lot.quality_instruction_processed.v1 — inventory's answer. */
export const QualityInstructionProcessedData = z.looseObject({
  instruction_id: Uuid,
  lot_id: Uuid,
  outcome: z.enum(['applied', 'already_applied', 'rejected']),
  quality_status: StockStatus.nullable(),
  movement_ids: z.array(Uuid).default([]),
  error_code: z.string().nullish(),
  error_message: z.string().nullish(),
});
export type QualityInstructionProcessedData = z.infer<typeof QualityInstructionProcessedData>;

export const QUALITY_EVENTS = {
  INSPECTION_CREATED: 'mom.quality.inspection.created.v1',
  INSPECTION_STARTED: 'mom.quality.inspection.started.v1',
  INSPECTION_SUBMITTED: 'mom.quality.inspection.submitted.v1',
  INSPECTION_COMPLETED: 'mom.quality.inspection.completed.v1',
  INSPECTION_PASSED: 'mom.quality.inspection.passed.v1',
  INSPECTION_FAILED: 'mom.quality.inspection.failed.v1',
  INSPECTION_CANCELLED: 'mom.quality.inspection.cancelled.v1',
  MEASUREMENT_RECORDED: 'mom.quality.measurement.recorded.v1',
  DEFECT_DETECTED: 'mom.quality.defect.detected.v1',
  DEFECT_DISPOSITIONED: 'mom.quality.defect.dispositioned.v1',
  NCR_CREATED: 'mom.quality.non_conformance.created.v1',
  NCR_STATUS_CHANGED: 'mom.quality.non_conformance.status_changed.v1',
  NCR_CONTAINMENT_REQUIRED: 'mom.quality.non_conformance.containment_required.v1',
  NCR_RESOLVED: 'mom.quality.non_conformance.resolved.v1',
  NCR_CLOSED: 'mom.quality.non_conformance.closed.v1',
  CAPA_CREATED: 'mom.quality.capa.created.v1',
  CAPA_STATUS_CHANGED: 'mom.quality.capa.status_changed.v1',
  CAPA_ACTION_COMPLETED: 'mom.quality.capa.action_completed.v1',
  CAPA_EFFECTIVENESS_VERIFIED: 'mom.quality.capa.effectiveness_verified.v1',
  BATCH_ON_HOLD: 'mom.quality.batch.on_hold.v1',
  BATCH_RELEASED: 'mom.quality.batch.released.v1',
  BATCH_REJECTED: 'mom.quality.batch.rejected.v1',
  BATCH_STATUS_CHANGED: 'mom.quality.batch.status_changed.v1',
  BATCH_DISPOSITION_INSTRUCTED: 'mom.quality.batch.disposition_instructed.v1',
  APPROVAL_REQUESTED: 'mom.quality.approval.requested.v1',
  APPROVAL_COMPLETED: 'mom.quality.approval.completed.v1',
  PLAN_VERSION_ACTIVATED: 'mom.quality.plan.version_activated.v1',
} as const;

export const QUALITY_TOPICS = {
  INSPECTION_EVENTS: 'mom.quality.inspection.events.v1',
  MEASUREMENT_EVENTS: 'mom.quality.measurement.events.v1',
  DEFECT_EVENTS: 'mom.quality.defect.events.v1',
  NCR_EVENTS: 'mom.quality.non_conformance.events.v1',
  CAPA_EVENTS: 'mom.quality.capa.events.v1',
  BATCH_EVENTS: 'mom.quality.batch.events.v1',
  APPROVAL_EVENTS: 'mom.quality.approval.events.v1',
  PLAN_EVENTS: 'mom.quality.plan.events.v1',
} as const;
