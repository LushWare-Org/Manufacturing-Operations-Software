/** Row shapes of the runtime tables as node-pg returns them (numeric and timestamptz as strings). */
import type {
  WfAttachment,
  WfCategory,
  WfChangeCategory,
  WfChangeStatus,
  WfExceptionStatus,
  WfExecutionStatus,
  WfFinalDecision,
  WfInstanceStatus,
  WfOutcome,
  WfPriority,
  WfRequestStatus,
  WfRisk,
  WfSeverity,
  WfSourceModule,
  WfStageMode,
  WfTaskStatus,
} from '@mom/contracts';

export interface RequestRow {
  id: string;
  tenant_id: string;
  site_id: string;
  request_number: string;
  title: string;
  description: string | null;
  category: WfCategory;
  request_type: string;
  priority: WfPriority;
  source_module: WfSourceModule;
  source_type: string | null;
  source_id: string | null;
  source_reference: string | null;
  source_request_key: string | null;
  requester_id: string;
  requester_kind: string;
  on_behalf_of: string | null;
  department_id: string | null;
  amount: string | null;
  currency: string | null;
  context: Record<string, unknown>;
  attachments: WfAttachment[];
  emergency: boolean;
  definition_id: string | null;
  version_id: string | null;
  instance_id: string | null;
  status: WfRequestStatus;
  outcome: WfOutcome | null;
  outcome_at: unknown;
  outcome_reason: string | null;
  submitted_at: unknown;
  due_at: unknown;
  escalation_level: number;
  execution_required: boolean;
  execution_status: WfExecutionStatus;
  execution_reference: string | null;
  execution_details: string | null;
  executed_at: unknown;
  version: number;
  created_at: unknown;
  updated_at: unknown;
  created_by: string | null;
  updated_by: string | null;
}

export interface InstanceRow {
  id: string;
  tenant_id: string;
  site_id: string;
  request_id: string;
  definition_id: string;
  version_id: string;
  status: WfInstanceStatus;
  round: number;
  context: Record<string, unknown>;
  started_at: unknown;
  completed_at: unknown;
  error: Record<string, unknown> | null;
  retry_count: number;
  cancel_reason: string | null;
  version: number;
}

export interface StageRow {
  id: string;
  tenant_id: string;
  site_id: string;
  instance_id: string;
  round: number;
  node_key: string;
  node_type: string;
  name: string | null;
  status: 'active' | 'completed' | 'cancelled' | 'failed';
  outcome: string | null;
  mode: WfStageMode | null;
  min_approvals: number | null;
  approvals: number;
  rejections: number;
  branch_arrivals: number;
  entered_at: unknown;
  completed_at: unknown;
  due_at: unknown;
  details: Record<string, unknown>;
}

export interface TaskRow {
  id: string;
  tenant_id: string;
  site_id: string;
  request_id: string;
  instance_id: string;
  instance_node_id: string;
  stage_key: string;
  stage_name: string;
  sequence: number;
  assignee_type: 'user' | 'role';
  assignee_user_id: string | null;
  assignee_role_code: string | null;
  candidate_user_ids: string[];
  delegated_from_user_id: string | null;
  delegation_id: string | null;
  replaces_task_id: string | null;
  required_permission: string | null;
  authority_category: string | null;
  allow_abstain: boolean;
  allow_bulk: boolean;
  allow_delegate: boolean;
  instructions: string | null;
  status: WfTaskStatus;
  decision: WfFinalDecision | null;
  decided_by: string | null;
  decided_at: unknown;
  due_at: unknown;
  reminders_sent: number;
  escalation_level: number;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export interface ExceptionRow {
  id: string;
  tenant_id: string;
  site_id: string;
  exception_number: string;
  type_code: string;
  category: string;
  title: string;
  description: string | null;
  severity: WfSeverity;
  priority: WfPriority;
  status: WfExceptionStatus;
  source_module: WfSourceModule;
  source_event_type: string | null;
  source_event_id: string | null;
  source_type: string | null;
  source_id: string | null;
  source_reference: string | null;
  dedupe_key: string | null;
  owner_user_id: string | null;
  owner_role_code: string | null;
  department_id: string | null;
  attachments: WfAttachment[];
  detected_at: unknown;
  acknowledged_at: unknown;
  response_due_at: unknown;
  due_at: unknown;
  resolved_at: unknown;
  resolved_by: string | null;
  closed_at: unknown;
  closed_by: string | null;
  root_cause_category: string | null;
  root_cause: string | null;
  resolution: string | null;
  escalation_level: number;
  reopen_count: number;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}

export interface ChangeRow {
  id: string;
  tenant_id: string;
  site_id: string;
  change_number: string;
  production_order_id: string;
  order_number: string | null;
  change_category: WfChangeCategory;
  title: string;
  description: string | null;
  reason: string;
  current_values: Record<string, unknown>;
  proposed_values: Record<string, unknown>;
  impact: Record<string, unknown>;
  business_impact: string | null;
  assessment: Record<string, unknown> | null;
  risk: WfRisk;
  attachments: WfAttachment[];
  definition_code: string | null;
  status: WfChangeStatus;
  approval_request_id: string | null;
  execution_mode: 'automatic' | 'manual';
  execution_status: 'not_started' | 'requested' | 'executed' | 'failed';
  execution_attempt: number;
  execution_requested_at: unknown;
  executed_at: unknown;
  execution_result: Record<string, unknown> | null;
  requested_by: string;
  closed_at: unknown;
  version: number;
  created_at: unknown;
  updated_at: unknown;
}
