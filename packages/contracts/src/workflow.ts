/**
 * workflow-service public contract (docs/DEV_SECTIONS/J-workflow-approval-management.md):
 * workflow definitions and versions (a validated graph), approval requests, workflow instances,
 * approval tasks and decisions, authority limits, separation-of-duties rules, delegations,
 * operational exceptions, escalation policies and escalations, production change requests,
 * reports; the workflow events and the integration contract modules use to submit approval
 * requests and receive outcomes.
 *
 * Everything is prefixed `Wf` (other modules already export ApprovalRequest, ExceptionType, …).
 * Request bodies and queries are Zod schemas; response views are TypeScript interfaces.
 */
import { z } from 'zod';
import { IsoDateTime, Uuid } from './common';

const Name = z.string().trim().min(1).max(200);
const Text = z.string().max(4000);
const Reason = z.string().trim().min(1, 'A reason is required').max(1000);
const Comment = z.string().trim().max(4000);
const Limit = (max = 200, d = 50) => z.coerce.number().int().min(1).max(max).default(d);
const BoolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();
/** Decimal amount (numeric(18,4)); accepted as number or string, returned as string. */
const Amount = z
  .union([z.number().finite(), z.string().trim()])
  .transform((v) => (typeof v === 'number' ? v.toString() : v))
  .pipe(z.string().regex(/^\d{1,14}(\.\d{1,4})?$/, 'A positive amount with at most 4 decimals'));
const Currency = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/, 'ISO currency code');

export const WF_DEFINITION_CODE = /^[A-Z][A-Z0-9_]{1,49}$/;
export const WF_NODE_KEY = /^[a-z][a-z0-9_]{0,39}$/;
export const WF_ROLE_CODE = /^[a-z][a-z0-9_]{1,49}$/;
export const WF_PERMISSION = /^[a-z][a-z_]*\.[a-z][a-z_]*\.[a-z][a-z_]*$/;
const DefinitionCode = z
  .string()
  .trim()
  .regex(WF_DEFINITION_CODE, 'Upper-case code, e.g. PO_APPROVAL');
const NodeKey = z.string().regex(WF_NODE_KEY, 'Lower-case key, e.g. finance_review');
const RoleCode = z.string().regex(WF_ROLE_CODE, 'A role code, e.g. production_manager');
const PolicyCode = z.string().trim().regex(WF_DEFINITION_CODE, 'Upper-case policy code');
const TypeCode = z.string().trim().regex(WF_DEFINITION_CODE, 'Upper-case type code');
const CategoryCode = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{1,39}$/, 'Lower-case category');

/** A document reference (organization documents); files are never stored by workflow. */
export const WfAttachment = z.strictObject({
  document_id: Uuid,
  label: z.string().trim().min(1).max(200),
});
export type WfAttachment = z.infer<typeof WfAttachment>;
const Attachments = z.array(WfAttachment).max(20);

// -- enums ---------------------------------------------------------------------------------------
export const WfCategory = z.enum([
  'production',
  'procurement',
  'maintenance',
  'quality',
  'planning',
  'production_change',
  'exception',
  'general',
]);
export type WfCategory = z.infer<typeof WfCategory>;

/** Modules that may own an approval request or raise an exception (typed source references). */
export const WfSourceModule = z.enum([
  'production',
  'procurement',
  'maintenance',
  'quality',
  'inventory',
  'planning',
  'workforce',
  'resources',
  'workflow',
  'manual',
]);
export type WfSourceModule = z.infer<typeof WfSourceModule>;

export const WfTriggerType = z.enum(['manual', 'api', 'event']);
export type WfTriggerType = z.infer<typeof WfTriggerType>;
export const WfDefinitionStatus = z.enum(['active', 'inactive']);
export type WfDefinitionStatus = z.infer<typeof WfDefinitionStatus>;
export const WfVersionStatus = z.enum(['draft', 'published', 'retired']);
export type WfVersionStatus = z.infer<typeof WfVersionStatus>;

export const WF_NODE_TYPES = [
  'start',
  'end',
  'approval',
  'review',
  'condition',
  'parallel_split',
  'parallel_join',
  'action',
  'notification',
  'wait',
  'escalation',
  'exception',
] as const;
export const WfNodeType = z.enum(WF_NODE_TYPES);
export type WfNodeType = z.infer<typeof WfNodeType>;

export const WfPriority = z.enum(['low', 'normal', 'high', 'urgent']);
export type WfPriority = z.infer<typeof WfPriority>;
export const WfSeverity = z.enum(['critical', 'high', 'medium', 'low']);
export type WfSeverity = z.infer<typeof WfSeverity>;

export const WfRequestStatus = z.enum([
  'draft',
  'submitted',
  'pending',
  'in_progress',
  'approved',
  'rejected',
  'returned',
  'escalated',
  'cancelled',
  'withdrawn',
  'expired',
]);
export type WfRequestStatus = z.infer<typeof WfRequestStatus>;
export const WF_OPEN_REQUEST: readonly WfRequestStatus[] = [
  'submitted',
  'pending',
  'in_progress',
  'escalated',
];
export const WfOutcome = z.enum(['approved', 'rejected', 'cancelled', 'withdrawn', 'expired']);
export type WfOutcome = z.infer<typeof WfOutcome>;
export const WfExecutionStatus = z.enum(['not_required', 'pending', 'executed', 'failed']);
export type WfExecutionStatus = z.infer<typeof WfExecutionStatus>;
export const WF_REQUEST_ACTIONS = ['submit', 'withdraw', 'cancel'] as const;
export type WfRequestAction = (typeof WF_REQUEST_ACTIONS)[number];

export const WfInstanceStatus = z.enum(['running', 'waiting', 'completed', 'cancelled', 'failed']);
export type WfInstanceStatus = z.infer<typeof WfInstanceStatus>;
export const WfStageMode = z.enum(['sequential', 'all', 'any', 'threshold']);
export type WfStageMode = z.infer<typeof WfStageMode>;
export const WfNodeOutcome = z.enum(['approved', 'rejected', 'returned', 'completed', 'cancelled']);
export type WfNodeOutcome = z.infer<typeof WfNodeOutcome>;

export const WfTaskStatus = z.enum([
  'waiting',
  'pending',
  'completed',
  'delegated',
  'reassigned',
  'cancelled',
  'expired',
]);
export type WfTaskStatus = z.infer<typeof WfTaskStatus>;
export const WfFinalDecision = z.enum(['approve', 'reject', 'return', 'abstain']);
export type WfFinalDecision = z.infer<typeof WfFinalDecision>;
export const WfDecisionType = z.enum([
  'approve',
  'reject',
  'return',
  'abstain',
  'request_information',
  'delegate',
  'reassign',
]);
export type WfDecisionType = z.infer<typeof WfDecisionType>;
export const WF_TASK_ACTIONS = [
  'approve',
  'reject',
  'return',
  'abstain',
  'request-information',
  'delegate',
  'reassign',
  'recommend',
] as const;
export type WfTaskAction = (typeof WF_TASK_ACTIONS)[number];

export const WfExceptionStatus = z.enum([
  'detected',
  'open',
  'acknowledged',
  'under_investigation',
  'action_required',
  'pending_approval',
  'escalated',
  'resolved',
  'closed',
  'reopened',
  'cancelled',
]);
export type WfExceptionStatus = z.infer<typeof WfExceptionStatus>;
export const WF_EXCEPTION_ACTIONS = [
  'acknowledge',
  'investigate',
  'require-action',
  'resolve',
  'close',
  'reopen',
  'cancel',
] as const;
export type WfExceptionAction = (typeof WF_EXCEPTION_ACTIONS)[number];
export const WF_OPEN_EXCEPTION: readonly WfExceptionStatus[] = [
  'detected',
  'open',
  'acknowledged',
  'under_investigation',
  'action_required',
  'pending_approval',
  'escalated',
  'reopened',
];

export const WfChangeCategory = z.enum([
  'quantity',
  'schedule',
  'priority',
  'dates',
  'routing',
  'machine',
  'workforce',
  'material_substitution',
  'bom',
  'method',
  'operation_sequence',
  'cancellation',
  'other',
]);
export type WfChangeCategory = z.infer<typeof WfChangeCategory>;
/** Change categories Production executes automatically after approval; others are recorded by hand. */
export const WF_AUTOMATIC_CHANGES: readonly WfChangeCategory[] = [
  'quantity',
  'schedule',
  'priority',
  'dates',
  'cancellation',
  'bom',
  'routing',
  'machine',
];
/** Why the other categories are carried out by hand (shown when such a change is drafted). */
export const WF_MANUAL_CHANGE_REASON: Partial<Record<WfChangeCategory, string>> = {
  workforce: 'Crew assignments live in Workforce; record the execution once the crew is changed.',
  material_substitution:
    'A substitution changes the inventory reservations of the confirmed order; carry it out in Production and Inventory.',
  method: 'Method changes alter the confirmed routing snapshot; carry them out by hand.',
  operation_sequence: 'Resequencing alters the confirmed routing snapshot; carry it out by hand.',
  other: 'Free-form changes are carried out by hand.',
};
export const WfChangeStatus = z.enum([
  'draft',
  'under_review',
  'returned',
  'approved',
  'rejected',
  'executing',
  'executed',
  'execution_failed',
  'closed',
  'cancelled',
]);
export type WfChangeStatus = z.infer<typeof WfChangeStatus>;
export const WF_CHANGE_ACTIONS = ['submit', 'cancel', 'execute', 'close'] as const;
export type WfChangeAction = (typeof WF_CHANGE_ACTIONS)[number];
export const WfRisk = z.enum(['low', 'medium', 'high', 'critical']);
export type WfRisk = z.infer<typeof WfRisk>;

export const WfEscalationStatus = z.enum(['active', 'acknowledged', 'resolved', 'cancelled']);
export type WfEscalationStatus = z.infer<typeof WfEscalationStatus>;
export const WfEscalationAction = z.enum(['notify', 'add_approver', 'reassign']);
export type WfEscalationAction = z.infer<typeof WfEscalationAction>;

export const WfSodRuleType = z.enum([
  'requester_cannot_approve',
  'approver_once_per_request',
  'creator_cannot_approve',
  'delegate_cannot_approve_own',
]);
export type WfSodRuleType = z.infer<typeof WfSodRuleType>;

// -- conditions (structured, validated; no scripting) --------------------------------------------
export const WfConditionOp = z.enum([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'exists',
  'contains',
]);
export type WfConditionOp = z.infer<typeof WfConditionOp>;
/** Fields a condition may read: request facts or `context.<path>` (submitted facts). */
export const WF_CONDITION_FIELD =
  /^(amount|currency|priority|category|request_type|emergency|site_id|source_module|source_type|department_id|requester_kind|context(\.[a-z0-9_]{1,40}){1,4})$/;
const ConditionField = z.string().regex(WF_CONDITION_FIELD, 'Unknown condition field');
const Scalar = z.union([z.string().max(200), z.number().finite(), z.boolean(), z.null()]);

export type WfCondition =
  | { all: WfCondition[] }
  | { any: WfCondition[] }
  | { not: WfCondition }
  | {
      field: string;
      op: WfConditionOp;
      value?: string | number | boolean | null | (string | number)[];
    };
export const WfCondition: z.ZodType<WfCondition> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(WfCondition).min(1).max(20) }),
    z.strictObject({ any: z.array(WfCondition).min(1).max(20) }),
    z.strictObject({ not: WfCondition }),
    z.strictObject({
      field: ConditionField,
      op: WfConditionOp,
      value: z
        .union([Scalar, z.array(z.union([z.string().max(200), z.number()])).max(50)])
        .optional(),
    }),
  ]),
);

// -- graph ---------------------------------------------------------------------------------------
export const WfAssignee = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('user'), user_id: Uuid }),
  z.strictObject({
    type: z.literal('role'),
    role_code: RoleCode,
    scope: z.enum(['site', 'organization']).default('site'),
  }),
  z.strictObject({
    type: z.literal('context_user'),
    field: z.string().regex(/^context(\.[a-z0-9_]{1,40}){1,4}$/, 'A context.<field> path'),
  }),
  z.strictObject({ type: z.literal('requester') }),
]);
export type WfAssignee = z.infer<typeof WfAssignee>;

export const WfApprovalConfig = z.strictObject({
  mode: WfStageMode.default('any'),
  min_approvals: z.number().int().min(1).max(20).optional(),
  assignees: z.array(WfAssignee).min(1).max(20),
  required_permission: z.string().regex(WF_PERMISSION).optional(),
  authority_category: CategoryCode.optional(),
  due_hours: z
    .number()
    .positive()
    .max(24 * 90)
    .optional(),
  escalation_policy: PolicyCode.optional(),
  allow_abstain: z.boolean().default(false),
  allow_bulk: z.boolean().default(false),
  allow_delegate: z.boolean().default(true),
  instructions: z.string().max(2000).optional(),
});
export type WfApprovalConfig = z.infer<typeof WfApprovalConfig>;
export const WfEndConfig = z.strictObject({
  outcome: z.enum(['approved', 'rejected', 'cancelled', 'completed']).default('approved'),
});
export const WfActionConfig = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('set_priority'), priority: WfPriority }),
  z.strictObject({ action: z.literal('require_execution') }),
  z.strictObject({
    action: z.literal('emit_signal'),
    signal: z.string().regex(/^[a-z][a-z0-9_]{1,59}$/),
  }),
]);
export const WfNotificationConfig = z.strictObject({
  recipients: z.array(WfAssignee).min(1).max(20),
  message: z.string().trim().min(1).max(500),
});
export const WfWaitConfig = z.strictObject({
  minutes: z
    .number()
    .int()
    .min(1)
    .max(60 * 24 * 30),
});
export const WfEscalationNodeConfig = z.strictObject({
  role_code: RoleCode,
  message: z.string().trim().min(1).max(500),
});
export const WfExceptionNodeConfig = z.strictObject({
  type_code: TypeCode,
  severity: WfSeverity.default('medium'),
  title: z.string().trim().min(1).max(200),
});
export const WfEmptyConfig = z.strictObject({});

/** Config schema per node type (the service and the designer validate with the same map). */
export const WF_NODE_CONFIG: Record<WfNodeType, z.ZodType> = {
  start: WfEmptyConfig,
  end: WfEndConfig,
  approval: WfApprovalConfig,
  review: WfApprovalConfig,
  condition: WfEmptyConfig,
  parallel_split: WfEmptyConfig,
  parallel_join: WfEmptyConfig,
  action: WfActionConfig,
  notification: WfNotificationConfig,
  wait: WfWaitConfig,
  escalation: WfEscalationNodeConfig,
  exception: WfExceptionNodeConfig,
};

export const WfNodeInput = z.strictObject({
  key: NodeKey,
  type: WfNodeType,
  name: z.string().trim().max(200).optional(),
  config: z.record(z.string(), z.unknown()).default({}),
  position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
});
export type WfNodeInput = z.infer<typeof WfNodeInput>;
export const WfTransitionOn = z.enum(['approved', 'rejected', 'returned', 'default']);
export type WfTransitionOn = z.infer<typeof WfTransitionOn>;
export const WfTransitionInput = z.strictObject({
  from: NodeKey,
  to: NodeKey,
  on: WfTransitionOn.optional(),
  condition: WfCondition.optional(),
  priority: z.number().int().min(0).max(1000).default(100),
});
export type WfTransitionInput = z.infer<typeof WfTransitionInput>;

export const WfVersionSettings = z.strictObject({
  default_due_hours: z
    .number()
    .positive()
    .max(24 * 90)
    .default(48),
  escalation_policy: PolicyCode.optional(),
  require_execution: z.boolean().default(false),
  allow_withdraw: z.boolean().default(true),
});
export type WfVersionSettings = z.infer<typeof WfVersionSettings>;

export const WfGraphBody = z.strictObject({
  nodes: z.array(WfNodeInput).min(1).max(100),
  transitions: z.array(WfTransitionInput).max(300),
  settings: WfVersionSettings.optional(),
  trigger_conditions: WfCondition.nullish(),
});
export type WfGraphBody = z.infer<typeof WfGraphBody>;

// -- definitions ---------------------------------------------------------------------------------
export const WfCreateDefinitionBody = z.strictObject({
  code: DefinitionCode,
  name: Name,
  description: Text.nullish(),
  category: WfCategory,
  trigger_type: WfTriggerType.default('manual'),
  subject_type: z.string().trim().max(60).nullish(),
  site_id: Uuid.nullish(),
  graph: WfGraphBody.optional(),
});
export type WfCreateDefinitionBody = z.infer<typeof WfCreateDefinitionBody>;
export const WfUpdateDefinitionBody = z.strictObject({
  name: Name.optional(),
  description: Text.nullish(),
  trigger_type: WfTriggerType.optional(),
  subject_type: z.string().trim().max(60).nullish(),
  site_id: Uuid.nullish(),
});
export const WfFromTemplateBody = z.strictObject({
  template_code: DefinitionCode,
  code: DefinitionCode,
  name: Name.optional(),
  site_id: Uuid.nullish(),
});
export const WfPublishBody = z.strictObject({ change_note: z.string().trim().max(1000).nullish() });
export const WfSimulateBody = z.strictObject({
  facts: z
    .strictObject({
      amount: Amount.nullish(),
      currency: Currency.nullish(),
      priority: WfPriority.optional(),
      emergency: z.boolean().optional(),
      request_type: z.string().max(80).optional(),
      site_id: Uuid.optional(),
      context: z.record(z.string(), z.unknown()).optional(),
      /** Outcome to assume for each approval node (default approved). */
      decisions: z.record(z.string(), z.enum(['approved', 'rejected', 'returned'])).optional(),
    })
    .default({}),
});
export type WfSimulateBody = z.infer<typeof WfSimulateBody>;
export const WfDefinitionListQuery = z.object({
  category: z.string().optional(),
  status: z.string().optional(),
  q: z.string().max(100).optional(),
  limit: Limit(),
});

export interface WfValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  node_key: string | null;
}
export interface WfNode {
  key: string;
  type: WfNodeType;
  name: string | null;
  config: Record<string, unknown>;
  position: { x: number; y: number } | null;
}
export interface WfTransition {
  from: string;
  to: string;
  on: WfTransitionOn | null;
  condition: WfCondition | null;
  priority: number;
}
export interface WfVersion {
  id: string;
  definition_id: string;
  version_no: number;
  status: WfVersionStatus;
  settings: WfVersionSettings;
  trigger_conditions: WfCondition | null;
  nodes: WfNode[];
  transitions: WfTransition[];
  validation: WfValidationIssue[];
  change_note: string | null;
  published_at: string | null;
  published_by: string | null;
  instance_count: number;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface WfDefinition {
  id: string;
  code: string;
  name: string;
  description: string | null;
  category: WfCategory;
  trigger_type: WfTriggerType;
  subject_type: string | null;
  site_id: string | null;
  status: WfDefinitionStatus;
  template_code: string | null;
  current_version_id: string | null;
  current_version_no: number | null;
  draft_version_id: string | null;
  active_instances: number;
  version: number;
  created_at: string;
  updated_at: string;
}
export interface WfDefinitionDetail extends WfDefinition {
  versions: {
    id: string;
    version_no: number;
    status: WfVersionStatus;
    published_at: string | null;
    change_note: string | null;
    instance_count: number;
  }[];
}
export interface WfTemplate {
  code: string;
  name: string;
  description: string;
  category: WfCategory;
  graph: WfGraphBody;
}
export interface WfSimulationStep {
  node_key: string;
  node_type: WfNodeType;
  name: string | null;
  outcome: string | null;
  detail: string;
}
export interface WfSimulation {
  outcome: string;
  steps: WfSimulationStep[];
  approvers: {
    node_key: string;
    name: string | null;
    candidates: { user_id: string; name: string }[];
    assignees: string[];
  }[];
  issues: WfValidationIssue[];
}

// -- approval requests ---------------------------------------------------------------------------
export const WfCreateRequestBody = z.strictObject({
  site_id: Uuid,
  title: Name,
  description: Text.nullish(),
  category: WfCategory.default('general'),
  request_type: z.string().trim().min(1).max(80).default('general'),
  priority: WfPriority.default('normal'),
  definition_code: DefinitionCode.nullish(),
  source_module: WfSourceModule.default('manual'),
  source_type: z.string().trim().max(60).nullish(),
  source_id: Uuid.nullish(),
  source_reference: z.string().trim().max(120).nullish(),
  source_request_key: z.string().trim().max(200).nullish(),
  department_id: Uuid.nullish(),
  amount: Amount.nullish(),
  currency: Currency.nullish(),
  emergency: z.boolean().default(false),
  context: z.record(z.string(), z.unknown()).default({}),
  attachments: Attachments.default([]),
  due_at: IsoDateTime.nullish(),
  submit: z.boolean().default(false),
});
export type WfCreateRequestBody = z.infer<typeof WfCreateRequestBody>;
export const WfUpdateRequestBody = z.strictObject({
  title: Name.optional(),
  description: Text.nullish(),
  priority: WfPriority.optional(),
  amount: Amount.nullish(),
  currency: Currency.nullish(),
  context: z.record(z.string(), z.unknown()).optional(),
  attachments: Attachments.optional(),
  due_at: IsoDateTime.nullish(),
});
export const WfRequestActionBody = z.strictObject({
  reason: z.string().trim().max(1000).nullish(),
});
export const WfCommentBody = z.strictObject({ body: z.string().trim().min(1).max(4000) });
export const WfExecutionBody = z.strictObject({
  status: z.enum(['executed', 'failed']),
  reference: z.string().trim().max(200).nullish(),
  details: z.string().trim().max(2000).nullish(),
});
export const WfRequestListQuery = z.object({
  status: z.string().optional(),
  site_id: Uuid.optional(),
  category: z.string().optional(),
  source_module: z.string().optional(),
  mine: BoolQuery,
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

export interface WfUserRef {
  id: string;
  name: string;
}
export interface WfSourceRef {
  module: WfSourceModule;
  type: string | null;
  id: string | null;
  reference: string | null;
}
export interface WfRequest {
  id: string;
  request_number: string;
  site_id: string;
  title: string;
  description: string | null;
  category: WfCategory;
  request_type: string;
  priority: WfPriority;
  source: WfSourceRef;
  source_request_key: string | null;
  requester: WfUserRef;
  requester_kind: string;
  department_id: string | null;
  amount: string | null;
  currency: string | null;
  emergency: boolean;
  context: Record<string, unknown>;
  attachments: WfAttachment[];
  definition: { id: string; code: string; name: string; version_no: number } | null;
  instance_id: string | null;
  status: WfRequestStatus;
  outcome: WfOutcome | null;
  outcome_at: string | null;
  outcome_reason: string | null;
  submitted_at: string | null;
  due_at: string | null;
  escalation_level: number;
  current_stage: string | null;
  execution_status: WfExecutionStatus;
  execution_reference: string | null;
  execution_details: string | null;
  executed_at: string | null;
  allowed_actions: WfRequestAction[];
  version: number;
  created_at: string;
  updated_at: string;
}
export interface WfDecision {
  id: string;
  task_id: string;
  decision_type: WfDecisionType;
  decided_by: WfUserRef;
  actor_kind: string;
  on_behalf_of: WfUserRef | null;
  target_user: WfUserRef | null;
  comment: string | null;
  reason: string | null;
  attachments: WfAttachment[];
  authority: Record<string, unknown> | null;
  sod_override: Record<string, unknown> | null;
  decided_at: string;
}
export interface WfTask {
  id: string;
  request_id: string;
  request_number: string;
  request_title: string;
  request_priority: WfPriority;
  request_category: WfCategory;
  source: WfSourceRef;
  requester: WfUserRef;
  site_id: string;
  amount: string | null;
  currency: string | null;
  stage_key: string;
  stage_name: string;
  stage_mode: WfStageMode | null;
  sequence: number;
  assignee_type: 'user' | 'role';
  assignee: WfUserRef | null;
  assignee_role_code: string | null;
  candidates: WfUserRef[];
  delegated_from: WfUserRef | null;
  status: WfTaskStatus;
  decision: WfFinalDecision | null;
  decided_by: WfUserRef | null;
  decided_at: string | null;
  due_at: string | null;
  overdue: boolean;
  escalation_level: number;
  allow_abstain: boolean;
  allow_bulk: boolean;
  allow_delegate: boolean;
  instructions: string | null;
  /** Actions the caller may take now (server-side checks, explained in `blocked_reasons`). */
  allowed_actions: WfTaskAction[];
  blocked_reasons: string[];
  version: number;
  created_at: string;
}
export interface WfStage {
  id: string;
  round: number;
  node_key: string;
  node_type: WfNodeType;
  name: string | null;
  status: string;
  outcome: string | null;
  mode: WfStageMode | null;
  min_approvals: number | null;
  approvals: number;
  rejections: number;
  entered_at: string;
  completed_at: string | null;
  due_at: string | null;
}
export interface WfComment {
  id: string;
  task_id: string | null;
  kind: 'comment' | 'information_request' | 'information_response' | 'recommendation';
  author: WfUserRef;
  author_kind: string;
  body: string;
  created_at: string;
}
export interface WfActivity {
  id: string;
  subject_kind: string;
  subject_id: string;
  request_id: string | null;
  activity_type: string;
  actor: WfUserRef | null;
  actor_kind: string;
  on_behalf_of: WfUserRef | null;
  summary: string;
  details: Record<string, unknown>;
  occurred_at: string;
}
export interface WfInstance {
  id: string;
  request_id: string;
  request_number: string;
  site_id: string;
  definition: { id: string; code: string; name: string };
  version_id: string;
  version_no: number;
  status: WfInstanceStatus;
  round: number;
  started_at: string;
  completed_at: string | null;
  error: Record<string, unknown> | null;
  retry_count: number;
  active_nodes: string[];
  version: number;
}
export interface WfRequestDetail extends WfRequest {
  instance: WfInstance | null;
  stages: WfStage[];
  tasks: WfTask[];
  decisions: WfDecision[];
  comments: WfComment[];
  escalations: WfEscalation[];
  graph: { nodes: WfNode[]; transitions: WfTransition[] } | null;
}

// -- tasks ---------------------------------------------------------------------------------------
export const WfDecisionBody = z.strictObject({
  comment: Comment.nullish(),
  reason: z.string().trim().max(1000).nullish(),
  attachments: Attachments.default([]),
  /** Overrides an overridable separation-of-duties rule (needs workflow.sod.override). */
  sod_override_reason: z.string().trim().max(1000).nullish(),
});
export type WfDecisionBody = z.infer<typeof WfDecisionBody>;
export const WfDelegateTaskBody = z.strictObject({
  to_user_id: Uuid,
  comment: Comment.nullish(),
});
export const WfReassignBody = z
  .strictObject({
    to_user_id: Uuid.nullish(),
    to_role_code: RoleCode.nullish(),
    reason: Reason,
  })
  .refine((b) => Boolean(b.to_user_id) !== Boolean(b.to_role_code), {
    message: 'Give exactly one of to_user_id or to_role_code',
  });
export const WfInformationBody = z.strictObject({ question: z.string().trim().min(1).max(4000) });
export const WfRecommendBody = z.strictObject({
  recommendation: z.enum(['approve', 'reject', 'return']),
  rationale: z.string().trim().min(1).max(4000),
});
export const WfBulkApproveBody = z.strictObject({
  task_ids: z.array(Uuid).min(1).max(50),
  comment: Comment.nullish(),
});
export const WfTaskListQuery = z.object({
  status: z.string().optional(),
  scope: z.enum(['mine', 'all']).default('mine'),
  site_id: Uuid.optional(),
  request_id: Uuid.optional(),
  overdue: BoolQuery,
  cursor: z.string().optional(),
  limit: Limit(),
});

// -- rules, authority, delegation ----------------------------------------------------------------
export const WfAuthorityLimitBody = z
  .strictObject({
    role_code: RoleCode.nullish(),
    user_id: Uuid.nullish(),
    site_id: Uuid.nullish(),
    category: CategoryCode,
    max_amount: Amount,
    currency: Currency,
    valid_from: IsoDateTime.nullish(),
    valid_to: IsoDateTime.nullish(),
  })
  .refine((b) => Boolean(b.role_code) !== Boolean(b.user_id), {
    message: 'Give exactly one of role_code or user_id',
  });
export type WfAuthorityLimitBody = z.infer<typeof WfAuthorityLimitBody>;
export const WfUpdateAuthorityLimitBody = z.strictObject({
  max_amount: Amount.optional(),
  valid_to: IsoDateTime.nullish(),
  status: z.enum(['active', 'inactive']).optional(),
});
export interface WfAuthorityLimit {
  id: string;
  role_code: string | null;
  user: WfUserRef | null;
  site_id: string | null;
  category: string;
  max_amount: string;
  currency: string;
  valid_from: string | null;
  valid_to: string | null;
  status: 'active' | 'inactive';
  version: number;
}
export const WfSodRulesBody = z.strictObject({
  rules: z
    .array(
      z.strictObject({
        rule_type: WfSodRuleType,
        category: CategoryCode.nullish(),
        active: z.boolean(),
        overridable: z.boolean().default(false),
      }),
    )
    .max(50),
});
export interface WfSodRule {
  id: string;
  rule_type: WfSodRuleType;
  category: string | null;
  active: boolean;
  overridable: boolean;
}
export const WfDelegationBody = z
  .strictObject({
    delegator_id: Uuid.nullish(),
    delegate_id: Uuid,
    category: CategoryCode.nullish(),
    site_id: Uuid.nullish(),
    starts_at: IsoDateTime,
    ends_at: IsoDateTime,
    max_amount: Amount.nullish(),
    reason: z.string().trim().max(1000).nullish(),
  })
  .refine((b) => new Date(b.ends_at) > new Date(b.starts_at), {
    message: 'The delegation must end after it starts',
    path: ['ends_at'],
  });
export type WfDelegationBody = z.infer<typeof WfDelegationBody>;
export interface WfDelegation {
  id: string;
  delegator: WfUserRef;
  delegate: WfUserRef;
  category: string | null;
  site_id: string | null;
  starts_at: string;
  ends_at: string;
  max_amount: string | null;
  reason: string | null;
  status: 'active' | 'revoked';
  effective: 'scheduled' | 'active' | 'expired' | 'revoked';
  version: number;
  created_at: string;
}
export const WfAuthorizationCheckBody = z.strictObject({
  task_id: Uuid,
  decision: WfFinalDecision.default('approve'),
});
export interface WfAuthorizationCheck {
  allowed: boolean;
  reasons: string[];
  acting_as: WfUserRef | null;
  authority: Record<string, unknown> | null;
}
export interface WfDirectoryEntry {
  user_id: string;
  name: string;
  email: string | null;
  status: string;
  roles: { role_code: string; role_name: string; site_id: string | null }[];
}

/**
 * Role mapping (§13.3): a role code used in workflow definitions (e.g. a template's
 * `factory_manager`) resolved to the organization's own roles.
 */
export const WfRoleMappingBody = z.strictObject({
  role_code: z.string().regex(WF_ROLE_CODE),
  maps_to: z.array(z.string().regex(WF_ROLE_CODE)).min(1).max(20),
  description: z.string().trim().max(500).nullish(),
});
export type WfRoleMappingBody = z.infer<typeof WfRoleMappingBody>;
export interface WfRoleMapping {
  id: string;
  role_code: string;
  maps_to: string[];
  description: string | null;
  /** People holding one of the mapped roles (anywhere). */
  holder_count: number;
  version: number;
  updated_at: string;
}
/** A role code used by a definition that nobody holds and that is not mapped. */
export interface WfUnresolvedRole {
  role_code: string;
  definitions: { id: string; code: string; name: string }[];
}
export interface WfRoleMappingOverview {
  items: WfRoleMapping[];
  unresolved: WfUnresolvedRole[];
  /** Role codes held by members (targets for a mapping). */
  held_roles: { role_code: string; role_name: string | null; holders: number }[];
}

// -- exceptions ----------------------------------------------------------------------------------
export const WfCreateExceptionBody = z.strictObject({
  site_id: Uuid,
  type_code: TypeCode,
  title: Name,
  description: Text.nullish(),
  severity: WfSeverity.optional(),
  priority: WfPriority.optional(),
  source_module: WfSourceModule.default('manual'),
  source_type: z.string().trim().max(60).nullish(),
  source_id: Uuid.nullish(),
  source_reference: z.string().trim().max(120).nullish(),
  department_id: Uuid.nullish(),
  owner_user_id: Uuid.nullish(),
  owner_role_code: RoleCode.nullish(),
  due_at: IsoDateTime.nullish(),
  attachments: Attachments.default([]),
});
export type WfCreateExceptionBody = z.infer<typeof WfCreateExceptionBody>;
export const WfExceptionAssignBody = z
  .strictObject({
    owner_user_id: Uuid.nullish(),
    owner_role_code: RoleCode.nullish(),
    due_at: IsoDateTime.nullish(),
    priority: WfPriority.optional(),
    severity: WfSeverity.optional(),
  })
  .refine((b) => Boolean(b.owner_user_id) || Boolean(b.owner_role_code), {
    message: 'Give an owner user or role',
  });
export const WfExceptionActionBody = z.strictObject({
  reason: z.string().trim().max(2000).nullish(),
  root_cause_category: z.string().trim().max(60).nullish(),
  root_cause: z.string().trim().max(4000).nullish(),
  resolution: z.string().trim().max(4000).nullish(),
});
export const WfExceptionNoteBody = z.strictObject({
  kind: z.enum(['comment', 'investigation', 'root_cause']).default('comment'),
  body: z.string().trim().min(1).max(4000),
});
export const WfCorrectiveActionBody = z.strictObject({
  title: Name,
  description: Text.nullish(),
  assignee_user_id: Uuid.nullish(),
  due_at: IsoDateTime.nullish(),
});
export const WfUpdateCorrectiveActionBody = z.strictObject({
  status: z.enum(['open', 'in_progress', 'done', 'verified', 'cancelled']).optional(),
  result: z.string().trim().max(2000).nullish(),
  assignee_user_id: Uuid.nullish(),
  due_at: IsoDateTime.nullish(),
});
export const WfExceptionLinkBody = z.strictObject({
  link_type: z.enum(['approval_request', 'change_request', 'exception', 'record']),
  target_id: Uuid,
  target_module: WfSourceModule.nullish(),
  target_type: z.string().trim().max(60).nullish(),
  target_reference: z.string().trim().max(120).nullish(),
});
export const WfExceptionApprovalBody = z.strictObject({
  definition_code: DefinitionCode.nullish(),
  title: Name.optional(),
  amount: Amount.nullish(),
  currency: Currency.nullish(),
});
export const WfExceptionListQuery = z.object({
  status: z.string().optional(),
  site_id: Uuid.optional(),
  severity: z.string().optional(),
  category: z.string().optional(),
  type_code: z.string().optional(),
  mine: BoolQuery,
  overdue: BoolQuery,
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export const WfExceptionTypeBody = z.strictObject({
  code: TypeCode,
  name: Name,
  category: WfSourceModule,
  default_severity: WfSeverity.default('medium'),
  default_priority: WfPriority.default('normal'),
  default_owner_role: RoleCode.nullish(),
  escalation_policy_code: PolicyCode.nullish(),
  resolution_hours: z
    .number()
    .positive()
    .max(24 * 90)
    .nullish(),
  active: z.boolean().default(true),
});
export type WfExceptionTypeBody = z.infer<typeof WfExceptionTypeBody>;
export interface WfExceptionType {
  code: string;
  name: string;
  category: WfSourceModule;
  default_severity: WfSeverity;
  default_priority: WfPriority;
  default_owner_role: string | null;
  escalation_policy_code: string | null;
  resolution_hours: number | null;
  active: boolean;
  version: number;
}
export interface WfException {
  id: string;
  exception_number: string;
  site_id: string;
  type_code: string;
  type_name: string;
  category: string;
  title: string;
  description: string | null;
  severity: WfSeverity;
  priority: WfPriority;
  status: WfExceptionStatus;
  source: WfSourceRef;
  source_event_type: string | null;
  owner: WfUserRef | null;
  owner_role_code: string | null;
  department_id: string | null;
  detected_at: string;
  acknowledged_at: string | null;
  due_at: string | null;
  overdue: boolean;
  resolved_at: string | null;
  closed_at: string | null;
  root_cause_category: string | null;
  root_cause: string | null;
  resolution: string | null;
  escalation_level: number;
  reopen_count: number;
  attachments: WfAttachment[];
  allowed_actions: WfExceptionAction[];
  version: number;
  created_at: string;
}
export interface WfExceptionNote {
  id: string;
  kind: string;
  author: WfUserRef;
  author_kind: string;
  body: string;
  created_at: string;
}
export interface WfCorrectiveAction {
  id: string;
  exception_id: string;
  title: string;
  description: string | null;
  assignee: WfUserRef | null;
  due_at: string | null;
  status: string;
  result: string | null;
  completed_at: string | null;
  version: number;
}
export interface WfExceptionLink {
  id: string;
  link_type: string;
  target_id: string;
  target_module: string | null;
  target_type: string | null;
  target_reference: string | null;
  created_at: string;
}
export interface WfExceptionDetail extends WfException {
  notes: WfExceptionNote[];
  actions: WfCorrectiveAction[];
  links: WfExceptionLink[];
  escalations: WfEscalation[];
}

// -- escalation ----------------------------------------------------------------------------------
export const WfCalendar = z.strictObject({
  days: z.array(z.number().int().min(1).max(7)).min(1).max(7).default([1, 2, 3, 4, 5]),
  start: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default('08:00'),
  end: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default('17:00'),
  holidays: z.array(z.iso.date()).max(100).default([]),
});
export type WfCalendar = z.infer<typeof WfCalendar>;
export const WfEscalationLevelInput = z.strictObject({
  level: z.number().int().min(1).max(10),
  recipient_type: z.enum(['role', 'user']),
  role_code: RoleCode.nullish(),
  user_id: Uuid.nullish(),
  action: WfEscalationAction.default('notify'),
});
export const WfEscalationPolicyBody = z.strictObject({
  code: PolicyCode,
  name: Name,
  applies_to: z.enum(['approval', 'exception']),
  response_minutes: z
    .number()
    .int()
    .min(1)
    .max(60 * 24 * 90),
  reminder_minutes: z
    .number()
    .int()
    .min(1)
    .max(60 * 24 * 30)
    .nullish(),
  escalation_minutes: z
    .number()
    .int()
    .min(1)
    .max(60 * 24 * 30),
  max_levels: z.number().int().min(1).max(10).default(3),
  expire_on_final: z.boolean().default(false),
  use_business_hours: z.boolean().default(false),
  calendar: WfCalendar.default({
    days: [1, 2, 3, 4, 5],
    start: '08:00',
    end: '17:00',
    holidays: [],
  }),
  levels: z.array(WfEscalationLevelInput).min(1).max(10),
  active: z.boolean().default(true),
});
export type WfEscalationPolicyBody = z.infer<typeof WfEscalationPolicyBody>;
export interface WfEscalationPolicy {
  id: string;
  code: string;
  name: string;
  applies_to: 'approval' | 'exception';
  response_minutes: number;
  reminder_minutes: number | null;
  escalation_minutes: number;
  max_levels: number;
  expire_on_final: boolean;
  use_business_hours: boolean;
  calendar: WfCalendar;
  levels: {
    level: number;
    recipient_type: 'role' | 'user';
    role_code: string | null;
    user_id: string | null;
    action: WfEscalationAction;
  }[];
  active: boolean;
  version: number;
}
export interface WfEscalation {
  id: string;
  escalation_number: string;
  site_id: string;
  policy_code: string | null;
  target_kind: 'approval_task' | 'exception';
  target_id: string;
  request_id: string | null;
  request_number: string | null;
  exception_id: string | null;
  exception_number: string | null;
  level: number;
  status: WfEscalationStatus;
  action: WfEscalationAction;
  reason: string;
  recipients: WfUserRef[];
  recipient_role_code: string | null;
  triggered_at: string;
  acknowledged_by: WfUserRef | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  version: number;
}
export const WfEscalationListQuery = z.object({
  status: z.string().optional(),
  site_id: Uuid.optional(),
  target_kind: z.string().optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

// -- production change requests ------------------------------------------------------------------
/** Proposed values by category; automatic categories are validated strictly. */
/** A work order moved to another workstation (`machine` changes). */
export const WfWorkstationAssignment = z.strictObject({
  work_order_id: Uuid,
  workstation_id: Uuid,
});
export type WfWorkstationAssignment = z.infer<typeof WfWorkstationAssignment>;
export const WfChangeValues = z.strictObject({
  planned_quantity: Amount.optional(),
  /** `bom` / `routing` changes: the revision to use (draft orders). */
  bom_id: Uuid.optional(),
  routing_id: Uuid.optional(),
  /** `machine` changes. */
  assignments: z.array(WfWorkstationAssignment).min(1).max(50).optional(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  priority: z.number().int().min(1).max(999).optional(),
  description: z.string().max(2000).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type WfChangeValues = z.infer<typeof WfChangeValues>;
export const WfChangeImpact = z.strictObject({
  production: z.string().max(2000).nullish(),
  material: z.string().max(2000).nullish(),
  capacity: z.string().max(2000).nullish(),
  cost: z.string().max(2000).nullish(),
  cost_amount: Amount.nullish(),
  quality: z.string().max(2000).nullish(),
});
export type WfChangeImpact = z.infer<typeof WfChangeImpact>;
export const WfCreateChangeBody = z.strictObject({
  production_order_id: Uuid,
  change_category: WfChangeCategory,
  title: Name,
  description: Text.nullish(),
  reason: Reason,
  proposed_values: WfChangeValues,
  business_impact: z.string().max(2000).nullish(),
  impact: WfChangeImpact.default({}),
  risk: WfRisk.default('medium'),
  attachments: Attachments.default([]),
  definition_code: DefinitionCode.nullish(),
  submit: z.boolean().default(false),
});
export type WfCreateChangeBody = z.infer<typeof WfCreateChangeBody>;
export const WfUpdateChangeBody = z.strictObject({
  title: Name.optional(),
  description: Text.nullish(),
  reason: Reason.optional(),
  proposed_values: WfChangeValues.optional(),
  business_impact: z.string().max(2000).nullish(),
  impact: WfChangeImpact.optional(),
  risk: WfRisk.optional(),
  attachments: Attachments.optional(),
});
export const WfChangeActionBody = z.strictObject({
  reason: z.string().trim().max(1000).nullish(),
  /** Manual execution (non-automatic categories): the outcome and a reference. */
  result: z.enum(['executed', 'failed']).nullish(),
  reference: z.string().trim().max(200).nullish(),
});
export const WfChangeListQuery = z.object({
  status: z.string().optional(),
  site_id: Uuid.optional(),
  production_order_id: Uuid.optional(),
  category: z.string().optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export interface WfImpactAssessment {
  order_status: string | null;
  checks: { code: string; severity: 'info' | 'warning' | 'blocking'; message: string }[];
  execution_mode: 'automatic' | 'manual';
  assessed_at: string;
}
export interface WfChangeRequest {
  id: string;
  change_number: string;
  site_id: string;
  production_order: { id: string; order_number: string; status: string | null };
  change_category: WfChangeCategory;
  title: string;
  description: string | null;
  reason: string;
  current_values: Record<string, unknown>;
  proposed_values: Record<string, unknown>;
  business_impact: string | null;
  impact: WfChangeImpact;
  assessment: WfImpactAssessment | null;
  risk: WfRisk;
  attachments: WfAttachment[];
  status: WfChangeStatus;
  approval_request_id: string | null;
  approval_request_number: string | null;
  execution_mode: 'automatic' | 'manual';
  execution_status: 'not_started' | 'requested' | 'executed' | 'failed';
  execution_requested_at: string | null;
  executed_at: string | null;
  execution_result: Record<string, unknown> | null;
  requested_by: WfUserRef;
  allowed_actions: WfChangeAction[];
  version: number;
  created_at: string;
  updated_at: string;
}

// -- overview ------------------------------------------------------------------------------------
export const WfDashboardQuery = z.object({
  site_id: Uuid.optional(),
  category: z.string().optional(),
  module: z.string().optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});
export interface WfDashboard {
  as_of: string;
  requests: {
    pending: number;
    overdue: number;
    escalated: number;
    approved: number;
    rejected: number;
    returned: number;
  };
  my_tasks: { pending: number; overdue: number };
  instances: { running: number; waiting: number; failed: number };
  exceptions: { open: number; critical: number; overdue: number; escalated: number };
  escalations: { active: number };
  average_turnaround_hours: string | null;
  by_category: { category: string; pending: number; decided: number }[];
  recent: WfRequest[];
  critical_exceptions: WfException[];
}
export interface WfKpi {
  key: string;
  label: string;
  value: string | null;
  unit: string;
  formula: string;
}
export interface WfKpiReport {
  from: string;
  to: string;
  kpis: WfKpi[];
  stage_times: { stage: string; average_hours: string; count: number }[];
  workload: { user: WfUserRef; open_tasks: number; overdue: number }[];
  exceptions_by_category: { category: string; count: number }[];
  root_causes: { root_cause_category: string; count: number }[];
}
export const WfActivityQuery = z.object({
  subject_id: Uuid.optional(),
  request_id: Uuid.optional(),
  type: z.string().optional(),
  cursor: z.string().optional(),
  limit: Limit(500, 100),
});
export interface WfNotification {
  id: string;
  notification_type: string;
  title: string;
  body: string | null;
  subject_kind: string;
  subject_id: string;
  created_at: string;
}

// -- events and the integration contract ---------------------------------------------------------
export const WORKFLOW_EVENTS = {
  DEFINITION_PUBLISHED: 'mom.workflow.definition.published.v1',
  DEFINITION_ACTIVATED: 'mom.workflow.definition.activated.v1',
  DEFINITION_DEACTIVATED: 'mom.workflow.definition.deactivated.v1',
  INSTANCE_CREATED: 'mom.workflow.instance.created.v1',
  INSTANCE_COMPLETED: 'mom.workflow.instance.completed.v1',
  INSTANCE_FAILED: 'mom.workflow.instance.failed.v1',
  INSTANCE_CANCELLED: 'mom.workflow.instance.cancelled.v1',
  INSTANCE_SIGNAL: 'mom.workflow.instance.signal.v1',
  REQUEST_CREATED: 'mom.workflow.approval_request.created.v1',
  REQUEST_SUBMITTED: 'mom.workflow.approval_request.submitted.v1',
  REQUEST_APPROVED: 'mom.workflow.approval_request.approved.v1',
  REQUEST_REJECTED: 'mom.workflow.approval_request.rejected.v1',
  REQUEST_RETURNED: 'mom.workflow.approval_request.returned.v1',
  REQUEST_WITHDRAWN: 'mom.workflow.approval_request.withdrawn.v1',
  REQUEST_CANCELLED: 'mom.workflow.approval_request.cancelled.v1',
  REQUEST_EXPIRED: 'mom.workflow.approval_request.expired.v1',
  REQUEST_ESCALATED: 'mom.workflow.approval_request.escalated.v1',
  REQUEST_EXECUTION_RECORDED: 'mom.workflow.approval_request.execution_recorded.v1',
  TASK_ASSIGNED: 'mom.workflow.approval_task.assigned.v1',
  TASK_DECIDED: 'mom.workflow.approval_task.decided.v1',
  TASK_OVERDUE: 'mom.workflow.approval_task.overdue.v1',
  TASK_DELEGATED: 'mom.workflow.approval_task.delegated.v1',
  TASK_REASSIGNED: 'mom.workflow.approval_task.reassigned.v1',
  EXCEPTION_CREATED: 'mom.workflow.exception.created.v1',
  EXCEPTION_ASSIGNED: 'mom.workflow.exception.assigned.v1',
  EXCEPTION_ESCALATED: 'mom.workflow.exception.escalated.v1',
  EXCEPTION_RESOLVED: 'mom.workflow.exception.resolved.v1',
  EXCEPTION_CLOSED: 'mom.workflow.exception.closed.v1',
  EXCEPTION_REOPENED: 'mom.workflow.exception.reopened.v1',
  CHANGE_SUBMITTED: 'mom.workflow.production_change.submitted.v1',
  CHANGE_APPROVED: 'mom.workflow.production_change.approved.v1',
  CHANGE_REJECTED: 'mom.workflow.production_change.rejected.v1',
  CHANGE_EXECUTION_REQUESTED: 'mom.workflow.production_change.execution_requested.v1',
  CHANGE_EXECUTED: 'mom.workflow.production_change.executed.v1',
  CHANGE_EXECUTION_FAILED: 'mom.workflow.production_change.execution_failed.v1',
  CHANGE_CLOSED: 'mom.workflow.production_change.closed.v1',
  ESCALATION_TRIGGERED: 'mom.workflow.escalation.triggered.v1',
  ESCALATION_RESOLVED: 'mom.workflow.escalation.resolved.v1',
  NOTIFICATION_REQUESTED: 'mom.workflow.notification.requested.v1',
  AUTHORIZATION_GRANTED: 'mom.workflow.authorization.granted.v1',
  AUTHORIZATION_DENIED: 'mom.workflow.authorization.denied.v1',
} as const;

export const WORKFLOW_TOPICS = {
  DEFINITION_EVENTS: 'mom.workflow.definition.events.v1',
  INSTANCE_EVENTS: 'mom.workflow.instance.events.v1',
  REQUEST_EVENTS: 'mom.workflow.approval_request.events.v1',
  TASK_EVENTS: 'mom.workflow.approval_task.events.v1',
  EXCEPTION_EVENTS: 'mom.workflow.exception.events.v1',
  CHANGE_EVENTS: 'mom.workflow.production_change.events.v1',
  ESCALATION_EVENTS: 'mom.workflow.escalation.events.v1',
  NOTIFICATION_EVENTS: 'mom.workflow.notification.events.v1',
  AUTHORIZATION_EVENTS: 'mom.workflow.authorization.events.v1',
} as const;

/**
 * Integration contract (plan §8.3): a module asks for an approval by publishing
 * `mom.<module>.workflow_request.submitted.v1` on `mom.<module>.workflow_request.events.v1`
 * with this payload, and withdraws it with `…withdrawn.v1` ({source_request_key, reason}).
 */
export const WorkflowSubmissionData = z.object({
  source_module: WfSourceModule,
  source_type: z.string().max(60),
  source_id: Uuid,
  source_reference: z.string().max(120).nullish(),
  source_request_key: z.string().min(1).max(200),
  site_id: Uuid,
  category: WfCategory,
  request_type: z.string().min(1).max(80),
  title: z.string().min(1).max(200),
  description: z.string().max(4000).nullish(),
  requester_id: Uuid,
  definition_code: z.string().regex(WF_DEFINITION_CODE).nullish(),
  amount: z.string().nullish(),
  currency: z.string().nullish(),
  priority: WfPriority.optional(),
  emergency: z.boolean().optional(),
  department_id: Uuid.nullish(),
  context: z.record(z.string(), z.unknown()).optional(),
  attachments: z.array(WfAttachment).optional(),
});
export type WorkflowSubmissionData = z.infer<typeof WorkflowSubmissionData>;
export const WorkflowWithdrawalData = z.object({
  source_module: WfSourceModule,
  source_request_key: z.string().min(1).max(200),
  reason: z.string().max(1000).nullish(),
});
export const WorkflowExecutionReportData = z.object({
  source_module: WfSourceModule,
  source_request_key: z.string().min(1).max(200),
  status: z.enum(['executed', 'failed']),
  reference: z.string().max(200).nullish(),
  details: z.string().max(2000).nullish(),
});
/** Modules the integration consumer listens to (their `workflow_request` topics). */
export const WORKFLOW_SUBMISSION_MODULES = [
  'production',
  'procurement',
  'maintenance',
  'quality',
  'inventory',
  'planning',
] as const;
export const workflowSubmissionTopic = (module: string) =>
  `mom.${module}.workflow_request.events.v1`;
export const workflowSubmissionEvent = (
  module: string,
  name: 'submitted' | 'withdrawn' | 'executed',
) => `mom.${module}.workflow_request.${name}.v1`;

/** `data` of mom.workflow.approval_request.{approved|rejected|…}.v1 (the outcome contract). */
export interface WfRequestOutcomeData {
  request_id: string;
  request_number: string;
  site_id: string;
  source_module: WfSourceModule;
  source_type: string | null;
  source_id: string | null;
  source_reference: string | null;
  source_request_key: string | null;
  category: WfCategory;
  request_type: string;
  outcome: WfOutcome | 'returned';
  reason: string | null;
  /** Who made the final decision (null for system outcomes: expiry, withdrawal by a module). */
  decided_by: string | null;
  decided_at: string;
  execution_required: boolean;
}
/** Lenient parser of the outcome contract for module consumers (§13.1). */
export const WorkflowOutcomeData = z.object({
  request_id: Uuid,
  request_number: z.string(),
  source_module: z.string(),
  source_type: z.string().nullable(),
  source_id: z.string().nullable(),
  source_request_key: z.string().nullable(),
  outcome: z.enum(['approved', 'rejected', 'cancelled', 'withdrawn', 'expired', 'returned']),
  reason: z.string().nullable(),
  decided_by: z.string().nullable().optional(),
  decided_at: z.string(),
});
export type WorkflowOutcomeData = z.infer<typeof WorkflowOutcomeData>;
/** The request events a module listens to for its outcomes. */
export const WORKFLOW_OUTCOME_EVENTS = [
  'mom.workflow.approval_request.approved.v1',
  'mom.workflow.approval_request.rejected.v1',
  'mom.workflow.approval_request.returned.v1',
  'mom.workflow.approval_request.cancelled.v1',
  'mom.workflow.approval_request.withdrawn.v1',
  'mom.workflow.approval_request.expired.v1',
] as const;

/** `data` of mom.workflow.production_change.execution_requested.v1 (Production executes). */
export const ChangeExecutionRequestedData = z.object({
  change_request_id: Uuid,
  change_number: z.string(),
  approval_request_id: Uuid.nullable(),
  site_id: Uuid,
  production_order_id: Uuid,
  order_number: z.string().nullable(),
  change_category: WfChangeCategory,
  proposed_values: WfChangeValues.passthrough(),
  reason: z.string(),
  requested_by: Uuid,
  attempt: z.number().int(),
});
export type ChangeExecutionRequestedData = z.infer<typeof ChangeExecutionRequestedData>;

/** `data` of mom.workflow.notification.requested.v1 (organization delivers it to the inbox). */
export const WorkflowNotificationData = z.object({
  notification_id: Uuid,
  recipient_user_id: Uuid,
  notification_type: z.string().max(50),
  title: z.string().max(200),
  body: z.string().max(4000).nullable(),
  resource_type: z.string().max(100),
  resource_id: Uuid,
});
export type WorkflowNotificationData = z.infer<typeof WorkflowNotificationData>;
