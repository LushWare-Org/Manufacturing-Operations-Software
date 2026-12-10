/**
 * Workforce Management contract (docs/DEV_SECTIONS/D-workforce-management.md): employees,
 * catalogs, skills and certifications, requirements and qualification, shifts and rosters,
 * working time, availability, workstation and task assignments, attendance. Served by
 * workforce-service under /api/v1/workforce.
 */
import { z } from 'zod';
import { IsoDate, IsoDateTime, Uuid } from './common';
import { CatalogStatus } from './machines';

const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().min(1).max(200);
const PersonName = z.string().trim().min(1).max(100);
const Description = z.string().max(4000);
const Reason = z.string().trim().max(1000);
const RequiredReason = z.string().trim().min(1, 'A reason is required').max(1000);
const Email = z.email().max(320);
const Phone = z.string().trim().max(40);
/** Local time of day "HH:MM" (24 h). */
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Time as HH:MM (24 h)');

const Summary = z.object({ id: Uuid, code: z.string(), name: z.string() });
export const EmployeeSummary = z.object({
  id: Uuid,
  employee_number: z.string(),
  display_name: z.string(),
  employment_status: z.string(),
});
export type EmployeeSummary = z.infer<typeof EmployeeSummary>;

// -- catalogs ----------------------------------------------------------------------------------
export const WORKFORCE_CATALOG_KINDS = [
  'job_title',
  'employee_category',
  'skill_category',
  'proficiency_scale',
  'skill',
  'certification_type',
] as const;
export type WorkforceCatalogKind = (typeof WORKFORCE_CATALOG_KINDS)[number];
/** URL segment per catalog kind. */
export const WORKFORCE_CATALOG_PATHS: Record<WorkforceCatalogKind, string> = {
  job_title: 'job-titles',
  employee_category: 'employee-categories',
  skill_category: 'skill-categories',
  proficiency_scale: 'proficiency-scales',
  skill: 'skills',
  certification_type: 'certification-types',
};

export const CategoryKind = z.enum([
  'operator',
  'technician',
  'supervisor',
  'manager',
  'inspector',
  'logistics',
  'administrative',
  'other',
]);
export type CategoryKind = z.infer<typeof CategoryKind>;

export const ProficiencyLevelInput = z.strictObject({
  rank: z.number().int().min(1).max(20),
  code: Code,
  name: Name,
  description: Description.nullish(),
});
export type ProficiencyLevelInput = z.input<typeof ProficiencyLevelInput>;

const CatalogBase = { code: Code, name: Name, description: Description.nullish() };
export const CreateJobTitleBody = z.strictObject(CatalogBase);
export const CreateEmployeeCategoryBody = z.strictObject({
  ...CatalogBase,
  category_kind: CategoryKind.default('other'),
});
export const CreateSkillCategoryBody = z.strictObject(CatalogBase);
export const CreateProficiencyScaleBody = z.strictObject({
  ...CatalogBase,
  levels: z.array(ProficiencyLevelInput).min(1).max(20),
});
export const CreateSkillBody = z.strictObject({
  ...CatalogBase,
  skill_category_id: Uuid.nullish(),
  proficiency_scale_id: Uuid,
  reassessment_months: z.number().int().min(1).max(120).nullish(),
});
export const CreateCertificationTypeBody = z.strictObject({
  ...CatalogBase,
  issuing_authority: z.string().trim().max(200).nullish(),
  validity_months: z.number().int().min(1).max(240).nullish(),
  renewal_warning_days: z.number().int().min(0).max(365).default(30),
});
const UpdateBase = { name: Name.optional(), description: Description.nullable().optional() };
export const UpdateJobTitleBody = z.strictObject(UpdateBase);
export const UpdateEmployeeCategoryBody = z.strictObject({
  ...UpdateBase,
  category_kind: CategoryKind.optional(),
});
export const UpdateSkillCategoryBody = z.strictObject(UpdateBase);
export const UpdateProficiencyScaleBody = z.strictObject({
  ...UpdateBase,
  /** Replaces the levels; ranks already used by employee skills must remain. */
  levels: z.array(ProficiencyLevelInput).min(1).max(20).optional(),
});
export const UpdateSkillBody = z.strictObject({
  ...UpdateBase,
  skill_category_id: Uuid.nullable().optional(),
  reassessment_months: z.number().int().min(1).max(120).nullable().optional(),
});
export const UpdateCertificationTypeBody = z.strictObject({
  ...UpdateBase,
  issuing_authority: z.string().trim().max(200).nullable().optional(),
  validity_months: z.number().int().min(1).max(240).nullable().optional(),
  renewal_warning_days: z.number().int().min(0).max(365).optional(),
});

export const ProficiencyLevel = z.object({
  rank: z.number().int(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
});
export type ProficiencyLevel = z.infer<typeof ProficiencyLevel>;

export const WorkforceCatalogEntry = z.object({
  id: Uuid,
  kind: z.enum(WORKFORCE_CATALOG_KINDS),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: CatalogStatus,
  category_kind: CategoryKind.nullable().optional(),
  skill_category_id: Uuid.nullable().optional(),
  skill_category_name: z.string().nullable().optional(),
  proficiency_scale_id: Uuid.nullable().optional(),
  reassessment_months: z.number().int().nullable().optional(),
  issuing_authority: z.string().nullable().optional(),
  validity_months: z.number().int().nullable().optional(),
  renewal_warning_days: z.number().int().nullable().optional(),
  levels: z.array(ProficiencyLevel).optional(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type WorkforceCatalogEntry = z.infer<typeof WorkforceCatalogEntry>;

export const WorkforceCatalogQuery = z.object({
  status: CatalogStatus.optional(),
  q: z.string().max(100).optional(),
});

// -- employees ---------------------------------------------------------------------------------
export const EmploymentType = z.enum([
  'full_time',
  'part_time',
  'temporary',
  'contractor',
  'apprentice',
  'seasonal',
  'other',
]);
export type EmploymentType = z.infer<typeof EmploymentType>;
export const EmploymentStatus = z.enum([
  'onboarding',
  'active',
  'inactive',
  'terminated',
  'archived',
]);
export type EmploymentStatus = z.infer<typeof EmploymentStatus>;
export const EMPLOYEE_ACTIONS = [
  'activate',
  'deactivate',
  'terminate',
  'rehire',
  'archive',
] as const;
export type EmployeeAction = (typeof EMPLOYEE_ACTIONS)[number];

export const CreateEmployeeBody = z.strictObject({
  /** Generated (EMP-000001) when omitted. */
  employee_number: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9._/-]+$/, 'Letters, digits and . _ / - only')
    .nullish(),
  first_name: PersonName,
  last_name: PersonName,
  preferred_name: PersonName.nullish(),
  work_email: Email.nullish(),
  work_phone: Phone.nullish(),
  employment_type: EmploymentType.default('full_time'),
  initial_status: z.enum(['onboarding', 'active']).default('active'),
  job_title_id: Uuid.nullish(),
  employee_category_id: Uuid.nullish(),
  department_id: Uuid.nullish(),
  primary_site_id: Uuid,
  additional_site_ids: z.array(Uuid).max(50).default([]),
  reporting_manager_id: Uuid.nullish(),
  employment_start_date: IsoDate,
  user_id: Uuid.nullish(),
  notes: Description.nullish(),
});
export type CreateEmployeeBody = z.input<typeof CreateEmployeeBody>;

export const UpdateEmployeeBody = z.strictObject({
  first_name: PersonName.optional(),
  last_name: PersonName.optional(),
  preferred_name: PersonName.nullable().optional(),
  work_email: Email.nullable().optional(),
  work_phone: Phone.nullable().optional(),
  employment_type: EmploymentType.optional(),
  job_title_id: Uuid.nullable().optional(),
  employee_category_id: Uuid.nullable().optional(),
  department_id: Uuid.nullable().optional(),
  reporting_manager_id: Uuid.nullable().optional(),
  employment_start_date: IsoDate.optional(),
  profile_photo_path: z.string().max(500).nullable().optional(),
  notes: Description.nullable().optional(),
  /** Effective date of employment changes (history); defaults to today. */
  effective_date: IsoDate.optional(),
  reason: Reason.nullish(),
});
export type UpdateEmployeeBody = z.input<typeof UpdateEmployeeBody>;

export const EmployeeActionBody = z.strictObject({
  reason: Reason.nullish(),
  /** terminate: last working day; rehire: new start date. Default: today. */
  effective_date: IsoDate.nullish(),
});
export type EmployeeActionBody = z.input<typeof EmployeeActionBody>;

export const EmployeeSite = z.object({
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  status: z.enum(['active', 'ended']),
  start_date: z.string(),
  end_date: z.string().nullable(),
  is_primary: z.boolean(),
});
export type EmployeeSite = z.infer<typeof EmployeeSite>;

export const Employee = z.object({
  id: Uuid,
  employee_number: z.string(),
  first_name: z.string(),
  last_name: z.string(),
  preferred_name: z.string().nullable(),
  display_name: z.string(),
  work_email: z.string().nullable(),
  work_phone: z.string().nullable(),
  employment_type: EmploymentType,
  employment_status: EmploymentStatus,
  job_title: Summary.nullable(),
  category: Summary.extend({ kind: CategoryKind }).nullable(),
  department: Summary.nullable(),
  primary_site_id: Uuid,
  sites: z.array(EmployeeSite),
  reporting_manager: EmployeeSummary.nullable(),
  employment_start_date: z.string(),
  employment_end_date: z.string().nullable(),
  user_id: Uuid.nullable(),
  profile_photo_path: z.string().nullable(),
  notes: z.string().nullable(),
  allowed_actions: z.array(z.enum(EMPLOYEE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Employee = z.infer<typeof Employee>;

export const EmployeeListQuery = z.object({
  site_id: Uuid.optional(),
  department_id: Uuid.optional(),
  job_title_id: Uuid.optional(),
  employee_category_id: Uuid.optional(),
  category_kind: CategoryKind.optional(),
  status: z.string().max(200).optional().describe('One status or a comma-separated list'),
  skill_id: Uuid.optional(),
  manager_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
export type EmployeeListQuery = z.input<typeof EmployeeListQuery>;

export const EmployeePrivateBody = z.strictObject({
  personal_email: Email.nullable().optional(),
  personal_phone: Phone.nullable().optional(),
  address: z.string().max(1000).nullable().optional(),
  date_of_birth: IsoDate.nullable().optional(),
  national_id_reference: z.string().trim().max(60).nullable().optional(),
  emergency_contact_name: z.string().trim().max(200).nullable().optional(),
  emergency_contact_phone: Phone.nullable().optional(),
  emergency_contact_relationship: z.string().trim().max(60).nullable().optional(),
});
export type EmployeePrivateBody = z.input<typeof EmployeePrivateBody>;

export const EmployeePrivate = z.object({
  employee_id: Uuid,
  personal_email: z.string().nullable(),
  personal_phone: z.string().nullable(),
  address: z.string().nullable(),
  date_of_birth: z.string().nullable(),
  national_id_reference: z.string().nullable(),
  emergency_contact_name: z.string().nullable(),
  emergency_contact_phone: z.string().nullable(),
  emergency_contact_relationship: z.string().nullable(),
  version: z.number().int(),
  updated_at: z.string().nullable(),
});
export type EmployeePrivate = z.infer<typeof EmployeePrivate>;

export const AddEmployeeSiteBody = z.strictObject({
  site_id: Uuid,
  start_date: IsoDate.nullish(),
  reason: Reason.nullish(),
});
export const EndEmployeeSiteBody = z.strictObject({
  end_date: IsoDate.nullish(),
  reason: Reason.nullish(),
});
export const SetPrimarySiteBody = z.strictObject({ site_id: Uuid, reason: Reason.nullish() });
export const LinkUserBody = z.strictObject({ user_id: Uuid });

export const IdentifierType = z.enum([
  'badge',
  'rfid',
  'nfc',
  'biometric_enrollment',
  'device_user',
  'external_hr',
  'other',
]);
export type IdentifierType = z.infer<typeof IdentifierType>;
export const CreateIdentifierBody = z.strictObject({
  identifier_type: IdentifierType,
  value: z.string().trim().min(1).max(100),
  /** Limit the identifier to one attendance integration (device-local user ids). */
  integration_id: Uuid.nullish(),
});
export type CreateIdentifierBody = z.input<typeof CreateIdentifierBody>;
export const EmployeeIdentifier = z.object({
  id: Uuid,
  employee_id: Uuid,
  identifier_type: IdentifierType,
  value: z.string(),
  integration_id: Uuid.nullable(),
  status: z.enum(['active', 'revoked']),
  valid_from: z.string(),
  revoked_at: z.string().nullable(),
});
export type EmployeeIdentifier = z.infer<typeof EmployeeIdentifier>;

export const EmploymentEventType = z.enum([
  'hired',
  'activated',
  'deactivated',
  'terminated',
  'rehired',
  'archived',
  'job_title_changed',
  'department_changed',
  'category_changed',
  'employment_type_changed',
  'manager_changed',
  'site_added',
  'site_ended',
  'primary_site_changed',
  'user_linked',
  'user_unlinked',
]);
export type EmploymentEventType = z.infer<typeof EmploymentEventType>;
export const EmploymentEvent = z.object({
  id: Uuid,
  employee_id: Uuid,
  event_type: EmploymentEventType,
  effective_date: z.string(),
  details: z.record(z.string(), z.unknown()),
  reason: z.string().nullable(),
  recorded_by: Uuid.nullable(),
  recorded_at: z.string(),
});
export type EmploymentEvent = z.infer<typeof EmploymentEvent>;

// -- skills ------------------------------------------------------------------------------------
export const AssessmentResult = z.enum(['passed', 'failed', 'provisional']);
export type AssessmentResult = z.infer<typeof AssessmentResult>;
export const AssessmentMethod = z.enum([
  'observation',
  'practical_test',
  'written_test',
  'training_completion',
  'declaration',
  'imported',
]);
export type AssessmentMethod = z.infer<typeof AssessmentMethod>;

export const RecordSkillAssessmentBody = z.strictObject({
  skill_id: Uuid,
  level_rank: z.number().int().min(1).max(20),
  result: AssessmentResult.default('passed'),
  method: AssessmentMethod.default('observation'),
  assessed_at: IsoDateTime.nullish(),
  assessor_name: z.string().trim().max(200).nullish(),
  /** Default: assessed date + the skill's reassessment months (if any). */
  valid_until: IsoDate.nullish(),
  training_reference: z.string().trim().max(200).nullish(),
  notes: Description.nullish(),
  /** Plant the assessment happened in; default: the employee's primary plant. */
  site_id: Uuid.nullish(),
});
export type RecordSkillAssessmentBody = z.input<typeof RecordSkillAssessmentBody>;

export const EmployeeSkill = z.object({
  id: Uuid,
  employee_id: Uuid,
  skill: z.object({
    id: Uuid,
    code: z.string(),
    name: z.string(),
    category_name: z.string().nullable(),
    proficiency_scale_id: Uuid,
  }),
  level_rank: z.number().int(),
  level_name: z.string(),
  max_rank: z.number().int(),
  status: z.enum(['active', 'lapsed', 'revoked']),
  last_assessed_at: z.string().nullable(),
  last_result: AssessmentResult.nullable(),
  valid_until: z.string().nullable(),
  is_valid: z.boolean(),
  version: z.number().int(),
});
export type EmployeeSkill = z.infer<typeof EmployeeSkill>;

export const SkillAssessment = z.object({
  id: Uuid,
  employee_id: Uuid,
  skill_id: Uuid,
  skill_code: z.string(),
  skill_name: z.string(),
  level_rank: z.number().int(),
  level_name: z.string(),
  result: AssessmentResult,
  method: AssessmentMethod,
  assessed_at: z.string(),
  assessor_user_id: Uuid.nullable(),
  assessor_name: z.string().nullable(),
  valid_until: z.string().nullable(),
  training_reference: z.string().nullable(),
  notes: z.string().nullable(),
  created_at: z.string(),
});
export type SkillAssessment = z.infer<typeof SkillAssessment>;

export const SkillMatrixQuery = z.object({
  site_id: Uuid.optional(),
  department_id: Uuid.optional(),
  skill_category_id: Uuid.optional(),
  category_kind: CategoryKind.optional(),
});
export const SkillMatrix = z.object({
  skills: z.array(
    z.object({
      id: Uuid,
      code: z.string(),
      name: z.string(),
      max_rank: z.number().int(),
      levels: z.array(ProficiencyLevel),
    }),
  ),
  rows: z.array(
    z.object({
      employee: EmployeeSummary,
      skills: z.record(
        z.string(),
        z.object({ level_rank: z.number().int(), level_name: z.string(), is_valid: z.boolean() }),
      ),
    }),
  ),
});
export type SkillMatrix = z.infer<typeof SkillMatrix>;

// -- certifications ----------------------------------------------------------------------------
export const VerificationStatus = z.enum(['pending', 'verified', 'rejected']);
export type VerificationStatus = z.infer<typeof VerificationStatus>;
export const CertificationStatus = z.enum(['active', 'superseded', 'revoked']);
export type CertificationStatus = z.infer<typeof CertificationStatus>;
export const CertificationValidity = z.enum([
  'valid',
  'expiring',
  'expired',
  'not_yet_valid',
  'pending_verification',
  'rejected',
  'revoked',
  'superseded',
]);
export type CertificationValidity = z.infer<typeof CertificationValidity>;
export const CERTIFICATION_ACTIONS = ['verify', 'reject', 'renew', 'revoke'] as const;
export type CertificationAction = (typeof CERTIFICATION_ACTIONS)[number];

export const RecordCertificationBody = z.strictObject({
  certification_type_id: Uuid,
  certificate_number: z.string().trim().max(100).nullish(),
  issued_by: z.string().trim().max(200).nullish(),
  issued_on: IsoDate,
  /** Default: issued_on + the type's validity months (none = no expiry). */
  expires_on: IsoDate.nullish(),
  document_id: Uuid.nullish(),
  notes: Description.nullish(),
  site_id: Uuid.nullish(),
});
export type RecordCertificationBody = z.input<typeof RecordCertificationBody>;
export const RenewCertificationBody = RecordCertificationBody.omit({
  certification_type_id: true,
  site_id: true,
});
export type RenewCertificationBody = z.input<typeof RenewCertificationBody>;
export const VerifyCertificationBody = z.strictObject({
  document_id: Uuid.nullish(),
  note: Reason.nullish(),
});

export const EmployeeCertification = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  certification_type: Summary,
  certificate_number: z.string().nullable(),
  issued_by: z.string().nullable(),
  issued_on: z.string(),
  expires_on: z.string().nullable(),
  verification_status: VerificationStatus,
  verified_by: Uuid.nullable(),
  verified_at: z.string().nullable(),
  document_id: Uuid.nullable(),
  status: CertificationStatus,
  renews_certification_id: Uuid.nullable(),
  revoked_reason: z.string().nullable(),
  validity: CertificationValidity,
  days_to_expiry: z.number().int().nullable(),
  notes: z.string().nullable(),
  allowed_actions: z.array(z.enum(CERTIFICATION_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
});
export type EmployeeCertification = z.infer<typeof EmployeeCertification>;

export const CertificationListQuery = z.object({
  site_id: Uuid.optional(),
  certification_type_id: Uuid.optional(),
  validity: z.string().max(200).optional(),
  within_days: z.coerce.number().int().min(0).max(730).optional(),
  include_history: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

// -- requirements and qualification ------------------------------------------------------------
export const RequirementTargetType = z.enum([
  'work_center',
  'workstation',
  'machine',
  'machine_category',
  'production_operation',
  'work_order',
]);
export type RequirementTargetType = z.infer<typeof RequirementTargetType>;
export const RequirementType = z.enum(['skill', 'certification', 'headcount']);
export type RequirementType = z.infer<typeof RequirementType>;
export const AssignmentRole = z.enum([
  'operator',
  'setup_technician',
  'supervisor',
  'inspector',
  'technician',
  'assistant',
  'trainee',
  'other',
]);
export type AssignmentRole = z.infer<typeof AssignmentRole>;

export const CreateRequirementBody = z.strictObject({
  site_id: Uuid.nullish(),
  target_type: RequirementTargetType,
  target_id: Uuid,
  requirement_type: RequirementType,
  skill_id: Uuid.nullish(),
  min_level_rank: z.number().int().min(1).max(20).nullish(),
  certification_type_id: Uuid.nullish(),
  assignment_role: AssignmentRole.nullish(),
  quantity: z.number().int().min(1).max(100).nullish(),
  is_mandatory: z.boolean().default(true),
  notes: Description.nullish(),
});
export type CreateRequirementBody = z.input<typeof CreateRequirementBody>;
export const UpdateRequirementBody = z.strictObject({
  min_level_rank: z.number().int().min(1).max(20).optional(),
  assignment_role: AssignmentRole.nullable().optional(),
  quantity: z.number().int().min(1).max(100).optional(),
  is_mandatory: z.boolean().optional(),
  notes: Description.nullable().optional(),
});
export type UpdateRequirementBody = z.input<typeof UpdateRequirementBody>;

export const WorkforceRequirement = z.object({
  id: Uuid,
  site_id: Uuid.nullable(),
  target_type: RequirementTargetType,
  target_id: Uuid,
  target_label: z.string(),
  requirement_type: RequirementType,
  skill: Summary.nullable(),
  min_level_rank: z.number().int().nullable(),
  min_level_name: z.string().nullable(),
  certification_type: Summary.nullable(),
  assignment_role: AssignmentRole.nullable(),
  quantity: z.number().int().nullable(),
  is_mandatory: z.boolean(),
  notes: z.string().nullable(),
  status: CatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
});
export type WorkforceRequirement = z.infer<typeof WorkforceRequirement>;

export const RequirementListQuery = z.object({
  site_id: Uuid.optional(),
  target_type: RequirementTargetType.optional(),
  target_id: Uuid.optional(),
  status: CatalogStatus.optional(),
});

export const QualificationProblem = z.enum([
  'missing',
  'insufficient_level',
  'expired',
  'not_verified',
  'revoked',
]);
export type QualificationProblem = z.infer<typeof QualificationProblem>;
export const QualificationStatus = z.enum(['qualified', 'not_qualified', 'not_required']);
export type QualificationStatus = z.infer<typeof QualificationStatus>;
/** Stored on assignments: unqualified assignments exist only as overrides (with a reason). */
export const AssignmentQualificationStatus = z.enum(['qualified', 'overridden', 'not_required']);
export type AssignmentQualificationStatus = z.infer<typeof AssignmentQualificationStatus>;

export const QualificationCheckBody = z.strictObject({
  site_id: Uuid,
  target_type: RequirementTargetType,
  target_id: Uuid,
  assignment_role: AssignmentRole.nullish(),
  /** Candidates; default: active employees of the plant. */
  employee_ids: z.array(Uuid).max(500).nullish(),
  from: IsoDateTime.nullish(),
  to: IsoDateTime.nullish(),
  only_qualified: z.boolean().default(false),
  only_available: z.boolean().default(false),
});
export type QualificationCheckBody = z.input<typeof QualificationCheckBody>;

export const QualificationResult = z.object({
  employee: EmployeeSummary,
  status: QualificationStatus,
  unmet: z.array(
    z.object({
      requirement_id: Uuid,
      requirement_type: RequirementType,
      code: z.string(),
      name: z.string(),
      problem: QualificationProblem,
      detail: z.string(),
    }),
  ),
  availability: z.string().nullable(),
});
export type QualificationResult = z.infer<typeof QualificationResult>;
export const QualificationReport = z.object({
  target_type: RequirementTargetType,
  target_id: Uuid,
  requirements: z.array(WorkforceRequirement),
  results: z.array(QualificationResult),
});
export type QualificationReport = z.infer<typeof QualificationReport>;

export const EmployeeQualificationStatus = z.object({
  employee_id: Uuid,
  skills: z.array(EmployeeSkill),
  certifications: z.array(EmployeeCertification),
  valid_skill_count: z.number().int(),
  valid_certification_count: z.number().int(),
  expiring_certification_count: z.number().int(),
  expired_certification_count: z.number().int(),
});
export type EmployeeQualificationStatus = z.infer<typeof EmployeeQualificationStatus>;

// -- shifts ------------------------------------------------------------------------------------
export const ShiftBreakInput = z.strictObject({
  name: z.string().trim().min(1).max(100),
  start_offset_minutes: z.number().int().min(0).max(1439),
  duration_minutes: z.number().int().min(1).max(240),
  is_paid: z.boolean().default(false),
});
export type ShiftBreakInput = z.input<typeof ShiftBreakInput>;

export const CreateShiftBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  start_time: LocalTime,
  end_time: LocalTime,
  department_id: Uuid.nullish(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullish(),
  breaks: z.array(ShiftBreakInput).max(10).default([]),
});
export type CreateShiftBody = z.input<typeof CreateShiftBody>;
export const UpdateShiftBody = z.strictObject({
  name: Name.optional(),
  start_time: LocalTime.optional(),
  end_time: LocalTime.optional(),
  department_id: Uuid.nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .nullable()
    .optional(),
  breaks: z.array(ShiftBreakInput).max(10).optional(),
});
export type UpdateShiftBody = z.input<typeof UpdateShiftBody>;

export const ShiftBreak = z.object({
  name: z.string(),
  start_offset_minutes: z.number().int(),
  duration_minutes: z.number().int(),
  is_paid: z.boolean(),
  sequence: z.number().int(),
});
export const Shift = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  start_time: z.string(),
  end_time: z.string(),
  crosses_midnight: z.boolean(),
  duration_minutes: z.number().int(),
  paid_break_minutes: z.number().int(),
  unpaid_break_minutes: z.number().int(),
  planned_minutes: z.number().int(),
  department_id: Uuid.nullable(),
  color: z.string().nullable(),
  breaks: z.array(ShiftBreak),
  status: CatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Shift = z.infer<typeof Shift>;

export const ShiftPatternDayInput = z.strictObject({
  day_number: z.number().int().min(1).max(56),
  shift_id: Uuid.nullable(),
});
export const CreateShiftPatternBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  description: Description.nullish(),
  cycle_length_days: z.number().int().min(1).max(56),
  days: z.array(ShiftPatternDayInput).min(1).max(56),
});
export type CreateShiftPatternBody = z.input<typeof CreateShiftPatternBody>;
export const UpdateShiftPatternBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  cycle_length_days: z.number().int().min(1).max(56).optional(),
  days: z.array(ShiftPatternDayInput).min(1).max(56).optional(),
});
export type UpdateShiftPatternBody = z.input<typeof UpdateShiftPatternBody>;
export const ShiftPattern = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  cycle_length_days: z.number().int(),
  days: z.array(
    z.object({
      day_number: z.number().int(),
      shift_id: Uuid.nullable(),
      shift_code: z.string().nullable(),
    }),
  ),
  status: CatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ShiftPattern = z.infer<typeof ShiftPattern>;

export const ShiftListQuery = z.object({
  site_id: Uuid.optional(),
  status: CatalogStatus.optional(),
});

export const GenerateShiftInstancesBody = z.strictObject({
  site_id: Uuid,
  from: IsoDate,
  to: IsoDate,
});
export type GenerateShiftInstancesBody = z.input<typeof GenerateShiftInstancesBody>;
export const GenerationResult = z.object({
  site_id: Uuid,
  from: z.string(),
  to: z.string(),
  instances_created: z.number().int(),
  roster_entries_created: z.number().int(),
  roster_entries_cancelled: z.number().int(),
});
export type GenerationResult = z.infer<typeof GenerationResult>;

export const ShiftInstanceStatus = z.enum(['scheduled', 'cancelled']);
export const ShiftInstance = z.object({
  id: Uuid,
  site_id: Uuid,
  shift: Summary,
  work_date: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  time_zone: z.string(),
  planned_minutes: z.number().int(),
  paid_break_minutes: z.number().int(),
  unpaid_break_minutes: z.number().int(),
  breaks: z.array(
    z.object({
      name: z.string(),
      starts_at: z.string(),
      ends_at: z.string(),
      is_paid: z.boolean(),
    }),
  ),
  status: ShiftInstanceStatus,
  rostered_count: z.number().int(),
});
export type ShiftInstance = z.infer<typeof ShiftInstance>;
export const ShiftInstanceQuery = z.object({
  site_id: Uuid.optional(),
  from: IsoDate,
  to: IsoDate,
  shift_id: Uuid.optional(),
});

export const ShiftAssignmentType = z.enum(['regular', 'temporary']);
export type ShiftAssignmentType = z.infer<typeof ShiftAssignmentType>;
export const CreateShiftAssignmentBody = z.strictObject({
  site_id: Uuid,
  assignment_type: ShiftAssignmentType.default('regular'),
  shift_id: Uuid.nullish(),
  shift_pattern_id: Uuid.nullish(),
  /** Date on which day 1 of the pattern falls; default: effective_from. */
  pattern_anchor_date: IsoDate.nullish(),
  effective_from: IsoDate,
  effective_to: IsoDate.nullish(),
  reason: Reason.nullish(),
});
export type CreateShiftAssignmentBody = z.input<typeof CreateShiftAssignmentBody>;
export const EndShiftAssignmentBody = z.strictObject({
  effective_to: IsoDate,
  reason: Reason.nullish(),
});
export const ShiftAssignment = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  assignment_type: ShiftAssignmentType,
  shift: Summary.nullable(),
  shift_pattern: Summary.nullable(),
  pattern_anchor_date: z.string().nullable(),
  effective_from: z.string(),
  effective_to: z.string().nullable(),
  status: z.enum(['active', 'cancelled']),
  reason: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
  created_by: Uuid.nullable(),
});
export type ShiftAssignment = z.infer<typeof ShiftAssignment>;

export const RosterQuery = z.object({
  site_id: Uuid.optional(),
  from: IsoDate,
  to: IsoDate,
  shift_id: Uuid.optional(),
  department_id: Uuid.optional(),
  employee_id: Uuid.optional(),
});
export const RosterEntry = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  shift: Summary,
  shift_instance_id: Uuid,
  work_date: z.string(),
  starts_at: z.string(),
  ends_at: z.string(),
  status: z.enum(['scheduled', 'cancelled']),
  assignment_type: ShiftAssignmentType.nullable(),
});
export type RosterEntry = z.infer<typeof RosterEntry>;

// -- working time ------------------------------------------------------------------------------
export const OvertimeBasis = z.enum(['none', 'shift', 'daily']);
export type OvertimeBasis = z.infer<typeof OvertimeBasis>;
const Minutes = (max: number) => z.number().int().min(0).max(max);
export const WorkingTimePolicyBody = z.strictObject({
  site_id: Uuid.nullish(),
  code: Code,
  name: Name,
  overtime_basis: OvertimeBasis.default('shift'),
  daily_regular_minutes: Minutes(1440).default(480),
  weekly_regular_minutes: Minutes(10080).nullish(),
  night_start: LocalTime.default('22:00'),
  night_end: LocalTime.default('06:00'),
  late_grace_minutes: Minutes(120).default(5),
  early_leave_grace_minutes: Minutes(120).default(5),
  clock_in_window_minutes: Minutes(720).default(120),
  clock_out_window_minutes: Minutes(720).default(240),
  missing_clock_out_after_minutes: Minutes(1440).default(120),
  rounding_minutes: Minutes(30).default(0),
  self_clock_allowed: z.boolean().default(false),
});
export type WorkingTimePolicyBody = z.input<typeof WorkingTimePolicyBody>;
export const UpdateWorkingTimePolicyBody = WorkingTimePolicyBody.omit({ site_id: true, code: true })
  .partial()
  .strict();
export type UpdateWorkingTimePolicyBody = z.input<typeof UpdateWorkingTimePolicyBody>;
export const WorkingTimePolicy = z.object({
  id: Uuid,
  site_id: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
  overtime_basis: OvertimeBasis,
  daily_regular_minutes: z.number().int(),
  weekly_regular_minutes: z.number().int().nullable(),
  night_start: z.string(),
  night_end: z.string(),
  late_grace_minutes: z.number().int(),
  early_leave_grace_minutes: z.number().int(),
  clock_in_window_minutes: z.number().int(),
  clock_out_window_minutes: z.number().int(),
  missing_clock_out_after_minutes: z.number().int(),
  rounding_minutes: z.number().int(),
  self_clock_allowed: z.boolean(),
  status: CatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type WorkingTimePolicy = z.infer<typeof WorkingTimePolicy>;

export const WorkingTimeRecord = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  attendance_record_id: Uuid,
  work_date: z.string(),
  shift_code: z.string().nullable(),
  attendance_status: z.string(),
  scheduled_minutes: z.number().int(),
  attended_minutes: z.number().int(),
  paid_break_minutes: z.number().int(),
  unpaid_break_minutes: z.number().int(),
  worked_minutes: z.number().int(),
  regular_minutes: z.number().int(),
  overtime_minutes: z.number().int(),
  night_minutes: z.number().int(),
  adjustment_minutes: z.number().int(),
  total_minutes: z.number().int(),
  status: z.enum(['open', 'approved']),
  approved_by: Uuid.nullable(),
  approved_at: z.string().nullable(),
  calculated_at: z.string(),
  calculation_version: z.number().int(),
});
export type WorkingTimeRecord = z.infer<typeof WorkingTimeRecord>;
export const WorkingTimeQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  from: IsoDate,
  to: IsoDate,
  status: z.enum(['open', 'approved']).optional(),
});
export const WorkingTimeSummaryQuery = WorkingTimeQuery.extend({
  group: z.enum(['day', 'week', 'month']).default('week'),
});
export const WorkingTimeSummaryRow = z.object({
  employee: EmployeeSummary,
  period_start: z.string(),
  records: z.number().int(),
  scheduled_minutes: z.number().int(),
  worked_minutes: z.number().int(),
  regular_minutes: z.number().int(),
  overtime_minutes: z.number().int(),
  night_minutes: z.number().int(),
  adjustment_minutes: z.number().int(),
  total_minutes: z.number().int(),
  /** Week groups: worked above the policy's weekly threshold (if configured). */
  weekly_excess_minutes: z.number().int().nullable(),
  task_minutes: z.number().int(),
});
export type WorkingTimeSummaryRow = z.infer<typeof WorkingTimeSummaryRow>;
export const WorkingTimeSummary = z.object({
  group: z.enum(['day', 'week', 'month']),
  rows: z.array(WorkingTimeSummaryRow),
});
export type WorkingTimeSummary = z.infer<typeof WorkingTimeSummary>;

export const AdjustmentCategory = z.enum(['regular', 'overtime', 'night', 'unpaid_break']);
export type AdjustmentCategory = z.infer<typeof AdjustmentCategory>;
export const RequestAdjustmentBody = z.strictObject({
  working_time_record_id: Uuid,
  category: AdjustmentCategory,
  minutes: z
    .number()
    .int()
    .min(-1440)
    .max(1440)
    .refine((v) => v !== 0, 'Must not be zero'),
  reason: RequiredReason,
});
export type RequestAdjustmentBody = z.input<typeof RequestAdjustmentBody>;
export const DecisionBody = z.strictObject({ note: Reason.nullish() });
export const WorkingTimeAdjustment = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  working_time_record_id: Uuid,
  work_date: z.string(),
  category: AdjustmentCategory,
  minutes: z.number().int(),
  reason: z.string(),
  status: z.enum(['requested', 'approved', 'rejected']),
  requested_by: Uuid,
  requested_at: z.string(),
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
});
export type WorkingTimeAdjustment = z.infer<typeof WorkingTimeAdjustment>;
export const AdjustmentListQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  status: z.enum(['requested', 'approved', 'rejected']).optional(),
});

// -- availability ------------------------------------------------------------------------------
export const WorkforceAvailabilityType = z.enum([
  'leave',
  'absence',
  'training',
  'temporarily_unavailable',
  'restricted',
  'other',
]);
export type WorkforceAvailabilityType = z.infer<typeof WorkforceAvailabilityType>;
export const ApprovalStatus = z.enum(['requested', 'approved', 'rejected', 'cancelled']);
export type ApprovalStatus = z.infer<typeof ApprovalStatus>;
export const AvailabilityPeriodSource = z.enum([
  'manual',
  'hr_integration',
  'attendance',
  'system',
]);
export const CreateEmployeeAvailabilityPeriodBody = z.strictObject({
  availability_type: WorkforceAvailabilityType,
  start_at: IsoDateTime,
  end_at: IsoDateTime,
  is_planned: z.boolean().default(true),
  reason: Reason.nullish(),
  source_type: AvailabilityPeriodSource.default('manual'),
  source_reference: z.string().trim().max(200).nullish(),
  /** Approve immediately (needs workforce.availability.approve). */
  approve: z.boolean().default(false),
});
export type CreateEmployeeAvailabilityPeriodBody = z.input<
  typeof CreateEmployeeAvailabilityPeriodBody
>;
export const UpdateEmployeeAvailabilityPeriodBody = z.strictObject({
  start_at: IsoDateTime.optional(),
  end_at: IsoDateTime.optional(),
  reason: Reason.nullable().optional(),
  is_planned: z.boolean().optional(),
});
export const WORKFORCE_PERIOD_ACTIONS = ['approve', 'reject', 'cancel'] as const;
export type WorkforcePeriodAction = (typeof WORKFORCE_PERIOD_ACTIONS)[number];
export const WorkforceAvailabilityPeriod = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  availability_type: WorkforceAvailabilityType,
  start_at: z.string(),
  end_at: z.string(),
  is_planned: z.boolean(),
  reason: z.string().nullable(),
  source_type: AvailabilityPeriodSource,
  source_reference: z.string().nullable(),
  approval_status: ApprovalStatus,
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  allowed_actions: z.array(z.enum(WORKFORCE_PERIOD_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  created_by: Uuid.nullable(),
});
export type WorkforceAvailabilityPeriod = z.infer<typeof WorkforceAvailabilityPeriod>;
export const AvailabilityPeriodListQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  approval_status: ApprovalStatus.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});

export const EmployeeAvailabilityStatus = z.enum([
  'available',
  'assigned',
  'on_leave',
  'absent',
  'training',
  'unavailable',
  'restricted',
  'off_shift',
  'unknown',
]);
export type EmployeeAvailabilityStatus = z.infer<typeof EmployeeAvailabilityStatus>;
export const AvailabilitySegment = z.object({
  status: EmployeeAvailabilityStatus,
  start_at: z.string(),
  end_at: z.string(),
  reference: z.string().nullable(),
});
export type AvailabilitySegment = z.infer<typeof AvailabilitySegment>;
export const EmployeeAvailability = z.object({
  employee: EmployeeSummary,
  site_id: Uuid,
  department_id: Uuid.nullable(),
  category_kind: CategoryKind.nullable(),
  status: EmployeeAvailabilityStatus,
  current_shift: z
    .object({ shift_code: z.string(), starts_at: z.string(), ends_at: z.string() })
    .nullable(),
  available_minutes: z.number().int(),
  segments: z.array(AvailabilitySegment),
});
export type EmployeeAvailability = z.infer<typeof EmployeeAvailability>;
/** One employee's availability over a window (default: the next 7 days). */
export const EmployeeAvailabilityTimeline = EmployeeAvailability.omit({
  employee: true,
  site_id: true,
  department_id: true,
  category_kind: true,
}).extend({ employee_id: Uuid, from: z.string(), to: z.string() });
export type EmployeeAvailabilityTimeline = z.infer<typeof EmployeeAvailabilityTimeline>;

export const WorkforceAvailabilityQuery = z.object({
  site_id: Uuid.optional(),
  department_id: Uuid.optional(),
  shift_id: Uuid.optional(),
  category_kind: CategoryKind.optional(),
  status: EmployeeAvailabilityStatus.optional(),
  /** Window (default: now … now + 1 minute → "status now"). */
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});

// -- workstation assignments -------------------------------------------------------------------
export const WorkstationAssignmentType = z.enum(['default', 'scheduled', 'training']);
export type WorkstationAssignmentType = z.infer<typeof WorkstationAssignmentType>;
export const CreateWorkstationAssignmentBody = z.strictObject({
  workstation_id: Uuid,
  assignment_type: WorkstationAssignmentType.default('scheduled'),
  start_at: IsoDateTime.nullish(),
  end_at: IsoDateTime.nullish(),
  reason: Reason.nullish(),
  override_reason: Reason.nullish(),
});
export type CreateWorkstationAssignmentBody = z.input<typeof CreateWorkstationAssignmentBody>;
export const EndAssignmentBody = z.strictObject({
  end_at: IsoDateTime.nullish(),
  reason: Reason.nullish(),
});
export const QualificationSnapshot = z.object({
  status: QualificationStatus,
  checked_at: z.string(),
  unmet: z.array(
    z.object({ code: z.string(), problem: z.string(), detail: z.string() }).passthrough(),
  ),
  requirement_ids: z.array(Uuid),
});
export const EmployeeWorkstationAssignment = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  workstation: Summary,
  work_center: Summary.nullable(),
  assignment_type: WorkstationAssignmentType,
  start_at: z.string(),
  end_at: z.string().nullable(),
  status: z.enum(['active', 'ended', 'cancelled']),
  qualification_status: AssignmentQualificationStatus,
  override_reason: z.string().nullable(),
  reason: z.string().nullable(),
  is_current: z.boolean(),
  assigned_by: Uuid.nullable(),
  ended_at: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
});
export type EmployeeWorkstationAssignment = z.infer<typeof EmployeeWorkstationAssignment>;

// -- task assignments --------------------------------------------------------------------------
export const TaskSource = z.enum(['production', 'maintenance', 'other']);
export type TaskSource = z.infer<typeof TaskSource>;
export const TaskAssignmentStatus = z.enum([
  'planned',
  'in_progress',
  'paused',
  'completed',
  'cancelled',
]);
export type TaskAssignmentStatus = z.infer<typeof TaskAssignmentStatus>;
export const TASK_ASSIGNMENT_ACTIONS = [
  'start',
  'pause',
  'complete',
  'cancel',
  'reassign',
] as const;
export type TaskAssignmentAction = (typeof TASK_ASSIGNMENT_ACTIONS)[number];

export const AssignWorkOrderBody = z.strictObject({
  employee_id: Uuid,
  assignment_role: AssignmentRole.default('operator'),
  responsibility: z.string().trim().max(500).nullish(),
  /** Default: the work order's planned window. */
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  override_reason: Reason.nullish(),
});
export type AssignWorkOrderBody = z.input<typeof AssignWorkOrderBody>;
export const CreateTaskAssignmentBody = z.strictObject({
  site_id: Uuid,
  employee_id: Uuid,
  task_source: z.enum(['maintenance', 'other']),
  external_reference: z.string().trim().min(1).max(200),
  workstation_id: Uuid.nullish(),
  /** Maintenance: the machine worked on; its (and its category's) requirements apply. */
  machine_id: Uuid.nullish(),
  /** Skills the task itself requires (e.g. a maintenance work order's skill requirements). */
  required_skills: z
    .array(
      z.strictObject({
        skill_id: Uuid,
        min_level_rank: z.number().int().min(1).max(20).nullish(),
      }),
    )
    .max(20)
    .nullish(),
  assignment_role: AssignmentRole.default('technician'),
  responsibility: z.string().trim().max(500).nullish(),
  planned_start_at: IsoDateTime,
  planned_end_at: IsoDateTime,
  override_reason: Reason.nullish(),
});
export type CreateTaskAssignmentBody = z.input<typeof CreateTaskAssignmentBody>;
export const UpdateTaskAssignmentBody = z.strictObject({
  assignment_role: AssignmentRole.optional(),
  responsibility: z.string().trim().max(500).nullable().optional(),
  planned_start_at: IsoDateTime.optional(),
  planned_end_at: IsoDateTime.optional(),
});
export type UpdateTaskAssignmentBody = z.input<typeof UpdateTaskAssignmentBody>;
export const TaskActionBody = z.strictObject({
  reason: Reason.nullish(),
  /** When it happened (default now; at most 24 h back). */
  at: IsoDateTime.nullish(),
});
export type TaskActionBody = z.input<typeof TaskActionBody>;
export const ReassignTaskBody = z.strictObject({
  employee_id: Uuid,
  reason: RequiredReason,
  override_reason: Reason.nullish(),
});
export type ReassignTaskBody = z.input<typeof ReassignTaskBody>;

export const TaskAssignment = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  task_source: TaskSource,
  work_order: z
    .object({
      id: Uuid,
      work_order_number: z.string(),
      order_id: Uuid,
      order_number: z.string().nullable(),
      status: z.string(),
    })
    .nullable(),
  operation_id: Uuid.nullable(),
  workstation: Summary.nullable(),
  external_reference: z.string().nullable(),
  assignment_role: AssignmentRole,
  responsibility: z.string().nullable(),
  is_exclusive: z.boolean(),
  planned_start_at: z.string(),
  planned_end_at: z.string(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  worked_minutes: z.number().int(),
  status: TaskAssignmentStatus,
  qualification_status: AssignmentQualificationStatus,
  qualification: QualificationSnapshot.nullable(),
  override_reason: z.string().nullable(),
  replaces_assignment_id: Uuid.nullable(),
  cancel_reason: z.string().nullable(),
  assigned_by: Uuid.nullable(),
  allowed_actions: z.array(z.enum(TASK_ASSIGNMENT_ACTIONS)),
  warnings: z.array(z.string()).optional(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type TaskAssignment = z.infer<typeof TaskAssignment>;
export const TaskAssignmentListQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  work_order_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export const TaskTimeLog = z.object({
  id: Uuid,
  task_assignment_id: Uuid,
  employee_id: Uuid,
  started_at: z.string(),
  ended_at: z.string().nullable(),
  minutes: z.number().int(),
  source: z.enum(['user', 'supervisor', 'production_event', 'system']),
});
export type TaskTimeLog = z.infer<typeof TaskTimeLog>;
export const WorkOrderWorkforce = z.object({
  work_order: z.object({
    id: Uuid,
    site_id: Uuid,
    work_order_number: z.string(),
    order_number: z.string().nullable(),
    status: z.string(),
    workstation_id: Uuid.nullable(),
    work_center_id: Uuid,
    planned_start_at: z.string().nullable(),
    planned_end_at: z.string().nullable(),
  }),
  requirements: z.array(WorkforceRequirement),
  coverage: z.array(
    z.object({
      assignment_role: AssignmentRole,
      required: z.number().int(),
      assigned: z.number().int(),
    }),
  ),
  assignments: z.array(TaskAssignment),
});
export type WorkOrderWorkforce = z.infer<typeof WorkOrderWorkforce>;

// -- planning bookings -------------------------------------------------------------------------
/** GET /workforce/employees/{id}/planning-load: window (default: now to 14 days ahead). */
export const EmployeePlanningLoadQuery = z.object({
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});
export type EmployeePlanningLoadQuery = z.input<typeof EmployeePlanningLoadQuery>;

/** What a planning booking overlaps: an approved absence or an exclusive task for other work. */
export const PlanningBookingClash = z.object({
  kind: z.enum(['absence', 'task']),
  id: Uuid,
  /** Absence type or assignment role. */
  label: z.string(),
  start_at: z.string(),
  end_at: z.string(),
});
export type PlanningBookingClash = z.infer<typeof PlanningBookingClash>;

/** The employee in the crew of an operation of a published planning schedule. */
export const EmployeePlanningBooking = z.object({
  id: Uuid,
  schedule_id: Uuid,
  schedule_number: z.string(),
  version_no: z.number().int(),
  scheduled_operation_id: Uuid,
  production_order_id: Uuid,
  order_number: z.string(),
  operation_code: z.string().nullable(),
  skill_code: z.string().nullable(),
  resource_type: z.string().nullable(),
  resource_id: Uuid.nullable(),
  start_at: z.string(),
  end_at: z.string(),
  clashes: z.array(PlanningBookingClash),
});
export type EmployeePlanningBooking = z.infer<typeof EmployeePlanningBooking>;

/** Planning's bookings of an employee (read model of the published schedules). */
export const EmployeePlanningLoad = z.object({
  employee_id: Uuid,
  from: z.string(),
  to: z.string(),
  booked_minutes: z.number().int(),
  has_clashes: z.boolean(),
  bookings: z.array(EmployeePlanningBooking),
});
export type EmployeePlanningLoad = z.infer<typeof EmployeePlanningLoad>;

// -- attendance --------------------------------------------------------------------------------
export const AttendanceEventType = z.enum(['clock_in', 'clock_out', 'break_start', 'break_end']);
export type AttendanceEventType = z.infer<typeof AttendanceEventType>;
export const AttendanceSourceType = z.enum([
  'device',
  'integration',
  'manual',
  'self_service',
  'correction',
  'import',
]);
export type AttendanceSourceType = z.infer<typeof AttendanceSourceType>;
export const AttendanceStatus = z.enum([
  'present',
  'late',
  'incomplete',
  'absent',
  'on_leave',
  'unscheduled',
  'pending',
]);
export type AttendanceStatus = z.infer<typeof AttendanceStatus>;
export const AttendanceException = z.enum([
  'late_arrival',
  'early_departure',
  'missing_clock_in',
  'missing_clock_out',
  'absent',
  'unscheduled',
]);
export type AttendanceException = z.infer<typeof AttendanceException>;

export const ManualAttendanceEventBody = z.strictObject({
  employee_id: Uuid,
  event_type: AttendanceEventType,
  occurred_at: IsoDateTime,
  device_id: Uuid.nullish(),
  reason: Reason.nullish(),
});
export type ManualAttendanceEventBody = z.input<typeof ManualAttendanceEventBody>;
export const SelfClockBody = z.strictObject({ event_type: AttendanceEventType });
export type SelfClockBody = z.input<typeof SelfClockBody>;
export const AttendanceCorrectionBody = z.strictObject({
  correction_type: z.enum(['add_event', 'void_event', 'match_event']),
  /** void_event / match_event: the raw event. */
  event_id: Uuid.nullish(),
  /** add_event / match_event: the employee. */
  employee_id: Uuid.nullish(),
  event_type: AttendanceEventType.nullish(),
  occurred_at: IsoDateTime.nullish(),
  reason: RequiredReason,
});
export type AttendanceCorrectionBody = z.input<typeof AttendanceCorrectionBody>;
export const ReconcileAttendanceBody = z.strictObject({
  site_id: Uuid,
  from: IsoDate,
  to: IsoDate,
  employee_id: Uuid.nullish(),
});
export type ReconcileAttendanceBody = z.input<typeof ReconcileAttendanceBody>;
export const ReconcileResult = z.object({
  employees: z.number().int(),
  records: z.number().int(),
  working_time_records: z.number().int(),
});

export const AttendanceEvent = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary.nullable(),
  integration_id: Uuid.nullable(),
  device_id: Uuid.nullable(),
  device_code: z.string().nullable(),
  event_type: AttendanceEventType,
  occurred_at: z.string(),
  received_at: z.string(),
  identifier_type: z.string().nullable(),
  identifier_value: z.string().nullable(),
  external_event_id: z.string().nullable(),
  source_type: AttendanceSourceType,
  match_status: z.enum(['matched', 'unmatched']),
  validation_status: z.enum(['valid', 'duplicate', 'invalid_time']),
  validation_note: z.string().nullable(),
  is_voided: z.boolean(),
  recorded_by: Uuid.nullable(),
});
export type AttendanceEvent = z.infer<typeof AttendanceEvent>;
export const AttendanceEventQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  match_status: z.enum(['matched', 'unmatched']).optional(),
  validation_status: z.enum(['valid', 'duplicate', 'invalid_time']).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const AttendanceRecord = z.object({
  id: Uuid,
  site_id: Uuid,
  employee: EmployeeSummary,
  work_date: z.string(),
  shift: Summary.nullable(),
  roster_entry_id: Uuid.nullable(),
  scheduled_start_at: z.string().nullable(),
  scheduled_end_at: z.string().nullable(),
  clock_in_at: z.string().nullable(),
  clock_out_at: z.string().nullable(),
  status: AttendanceStatus,
  late_minutes: z.number().int(),
  early_departure_minutes: z.number().int(),
  attended_minutes: z.number().int(),
  break_minutes: z.number().int(),
  exceptions: z.array(AttendanceException),
  event_count: z.number().int(),
  is_corrected: z.boolean(),
  reconciled_at: z.string(),
});
export type AttendanceRecord = z.infer<typeof AttendanceRecord>;
export const AttendanceQuery = z.object({
  site_id: Uuid.optional(),
  employee_id: Uuid.optional(),
  from: IsoDate,
  to: IsoDate,
  status: z.string().max(200).optional(),
  exceptions_only: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

export const AttendanceDeviceType = z.enum([
  'biometric_fingerprint',
  'facial_recognition',
  'rfid_reader',
  'nfc_reader',
  'access_control',
  'terminal',
  'mobile',
  'other',
]);
export type AttendanceDeviceType = z.infer<typeof AttendanceDeviceType>;
export const CreateAttendanceDeviceBody = z.strictObject({
  site_id: Uuid,
  integration_id: Uuid.nullish(),
  device_code: Code,
  name: Name,
  device_type: AttendanceDeviceType,
  manufacturer: z.string().trim().max(100).nullish(),
  model: z.string().trim().max(100).nullish(),
  serial_number: z.string().trim().max(100).nullish(),
  location_description: z.string().trim().max(200).nullish(),
});
export type CreateAttendanceDeviceBody = z.input<typeof CreateAttendanceDeviceBody>;
export const UpdateAttendanceDeviceBody = CreateAttendanceDeviceBody.omit({
  site_id: true,
  device_code: true,
})
  .partial()
  .strict();
export const DEVICE_ACTIONS = ['activate', 'deactivate', 'retire'] as const;
export type DeviceAction = (typeof DEVICE_ACTIONS)[number];
export const AttendanceDevice = z.object({
  id: Uuid,
  site_id: Uuid,
  integration_id: Uuid.nullable(),
  device_code: z.string(),
  name: z.string(),
  device_type: AttendanceDeviceType,
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  serial_number: z.string().nullable(),
  location_description: z.string().nullable(),
  status: z.enum(['active', 'inactive', 'retired']),
  last_seen_at: z.string().nullable(),
  allowed_actions: z.array(z.enum(DEVICE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
});
export type AttendanceDevice = z.infer<typeof AttendanceDevice>;

export const AttendanceIntegrationType = z.enum([
  'rest_api',
  'webhook',
  'file_import',
  'device_gateway',
  'hr_system',
]);
export const CreateAttendanceIntegrationBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  provider: z.string().trim().max(100).nullish(),
  integration_type: AttendanceIntegrationType.default('rest_api'),
  /** Non-secret settings only (endpoint names, field mappings). Never credentials. */
  configuration: z.record(z.string(), z.unknown()).default({}),
});
export type CreateAttendanceIntegrationBody = z.input<typeof CreateAttendanceIntegrationBody>;
export const AttendanceIntegration = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  provider: z.string().nullable(),
  integration_type: AttendanceIntegrationType,
  configuration: z.record(z.string(), z.unknown()),
  key_hint: z.string(),
  status: z.enum(['active', 'revoked']),
  last_used_at: z.string().nullable(),
  last_sync_at: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
});
export type AttendanceIntegration = z.infer<typeof AttendanceIntegration>;
export const AttendanceIntegrationWithKey = AttendanceIntegration.extend({
  /** Shown once: `<integration id>.<secret>` for the X-Api-Key header. */
  api_key: z.string(),
});
export type AttendanceIntegrationWithKey = z.infer<typeof AttendanceIntegrationWithKey>;

export const MAX_ATTENDANCE_BATCH = 500;
export const AttendanceEventInput = z.strictObject({
  external_event_id: z.string().trim().min(1).max(200).nullish(),
  device_code: z.string().trim().max(40).nullish(),
  identifier_type: IdentifierType.nullish(),
  identifier_value: z.string().trim().max(100).nullish(),
  employee_number: z.string().trim().max(40).nullish(),
  event_type: AttendanceEventType,
  occurred_at: IsoDateTime,
});
export type AttendanceEventInput = z.input<typeof AttendanceEventInput>;
export const AttendanceBatch = z.strictObject({
  events: z.array(AttendanceEventInput).min(1),
});
export type AttendanceBatch = z.input<typeof AttendanceBatch>;
export const AttendanceIngestResult = z.object({
  received: z.number().int(),
  accepted: z.number().int(),
  duplicates: z.number().int(),
  invalid: z.number().int(),
  unmatched: z.number().int(),
  results: z.array(
    z.object({
      index: z.number().int(),
      status: z.enum(['accepted', 'duplicate', 'invalid', 'unmatched', 'rejected']),
      event_id: Uuid.nullable(),
      reason: z.string().nullable(),
    }),
  ),
});
export type AttendanceIngestResult = z.infer<typeof AttendanceIngestResult>;
export const AttendanceSyncLog = z.object({
  id: Uuid,
  site_id: Uuid,
  integration_id: Uuid,
  started_at: z.string(),
  finished_at: z.string(),
  received: z.number().int(),
  accepted: z.number().int(),
  duplicates: z.number().int(),
  invalid: z.number().int(),
  unmatched: z.number().int(),
  status: z.enum(['completed', 'partial', 'failed']),
  error: z.string().nullable(),
});
export type AttendanceSyncLog = z.infer<typeof AttendanceSyncLog>;

// -- dashboard and self-service ----------------------------------------------------------------
export const WorkforceDashboardQuery = z.object({
  site_id: Uuid.optional(),
  department_id: Uuid.optional(),
  employee_category_id: Uuid.optional(),
  job_title_id: Uuid.optional(),
});
const Bucket = z.object({ key: z.string(), label: z.string(), count: z.number().int() });
export const WorkforceDashboard = z.object({
  total_employees: z.number().int(),
  active_employees: z.number().int(),
  operators: z.number().int(),
  technicians: z.number().int(),
  on_shift_now: z.number().int(),
  available_now: z.number().int(),
  on_tasks_now: z.number().int(),
  absent_today: z.number().int(),
  on_leave_now: z.number().int(),
  expired_certifications: z.number().int(),
  expiring_certifications: z.number().int(),
  attendance_exceptions_today: z.number().int(),
  pending_adjustments: z.number().int(),
  pending_availability_requests: z.number().int(),
  by_department: z.array(Bucket),
  by_plant: z.array(Bucket),
  by_shift_today: z.array(Bucket),
  by_status: z.array(Bucket),
  allocation: z.array(
    z.object({
      employee: EmployeeSummary,
      status: EmployeeAvailabilityStatus,
      shift_code: z.string().nullable(),
      task: z.string().nullable(),
      workstation: z.string().nullable(),
    }),
  ),
});
export type WorkforceDashboard = z.infer<typeof WorkforceDashboard>;

export const MyWork = z.object({
  employee: Employee.nullable(),
  roster: z.array(RosterEntry),
  tasks: z.array(TaskAssignment),
  running_log: TaskTimeLog.nullable(),
  attendance: z.array(AttendanceRecord),
  week_worked_minutes: z.number().int(),
  self_clock_allowed: z.boolean(),
  last_event: z.object({ event_type: AttendanceEventType, occurred_at: z.string() }).nullable(),
});
export type MyWork = z.infer<typeof MyWork>;

// -- async contract ----------------------------------------------------------------------------
export const EmployeeStateData = z.object({
  employee_id: Uuid,
  employee_number: z.string(),
  display_name: z.string(),
  employment_status: EmploymentStatus,
  primary_site_id: Uuid,
  site_ids: z.array(Uuid),
  category_kind: CategoryKind.nullable(),
  job_title_id: Uuid.nullable(),
  department_id: Uuid.nullable(),
  user_id: Uuid.nullable(),
});
export type EmployeeStateData = z.infer<typeof EmployeeStateData>;

export const WORKFORCE_EVENTS = {
  EMPLOYEE_REGISTERED: 'mom.workforce.employee.registered.v1',
  EMPLOYEE_STATE: 'mom.workforce.employee.state.v1',
  CERTIFICATION_EXPIRING: 'mom.workforce.employee.certification_expiring.v1',
  CERTIFICATION_EXPIRED: 'mom.workforce.employee.certification_expired.v1',
  TASK_ASSIGNED: 'mom.workforce.task_assignment.assigned.v1',
  TASK_COMPLETED: 'mom.workforce.task_assignment.completed.v1',
  ATTENDANCE_RECONCILED: 'mom.workforce.attendance.record_reconciled.v1',
  WORKING_TIME_RECORDED: 'mom.workforce.working_time.recorded.v1',
} as const;

export const WORKFORCE_TOPICS = {
  EMPLOYEE_EVENTS: 'mom.workforce.employee.events.v1',
  EMPLOYEE_STATE: 'mom.workforce.employee.state.v1',
  TASK_ASSIGNMENT_EVENTS: 'mom.workforce.task_assignment.events.v1',
  WORKSTATION_ASSIGNMENT_EVENTS: 'mom.workforce.workstation_assignment.events.v1',
  ATTENDANCE_EVENTS: 'mom.workforce.attendance.events.v1',
  WORKING_TIME_EVENTS: 'mom.workforce.working_time.events.v1',
} as const;
