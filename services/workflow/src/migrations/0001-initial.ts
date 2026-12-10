/**
 * workflow-service schema (docs/DEV_SECTIONS/J-workflow-approval-management.md §5).
 *
 * - Projections: plants, members with their role assignments (organization access feed),
 *   production orders.
 * - Definitions: definitions, versions, nodes and transitions (immutable once published: trigger).
 * - Rules: authority limits, separation-of-duties rules, delegations.
 * - Runtime: approval requests, workflow instances, node activations (stages), approval tasks,
 *   decisions and comments (append-only), durable jobs, the activity timeline (append-only).
 * - Exceptions: types, exceptions, notes (append-only), corrective actions, links.
 * - Escalation: policies, levels, escalations.
 * - Production change requests; notification delivery records; number sequences.
 *
 * Amounts numeric(18,4).
 */
import type { Migration } from '@mom/service-kit';

const S = 'workflow';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;
const AMT = 'numeric(18,4)';
const PROJ = `version integer NOT NULL, synced_at timestamptz NOT NULL`;
const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

const CATEGORIES = [
  'production',
  'procurement',
  'maintenance',
  'quality',
  'production_change',
  'exception',
  'general',
];
const MODULES = [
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
];
const NODE_TYPES = [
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
];
const REQUEST_STATUS = [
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
];
const EXCEPTION_STATUS = [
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
];
const CHANGE_CATEGORIES = [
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
];
const CHANGE_STATUS = [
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
];
const PRIORITY = `('low', 'normal', 'high', 'urgent')`;
const SEVERITY = `('critical', 'high', 'medium', 'low')`;

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.extendAuditRecord();
    await m.exec(`CREATE SCHEMA IF NOT EXISTS ${S}`);

    // -- projections -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.site_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL, status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_site_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.member_directory (
        id uuid NOT NULL, tenant_id uuid NOT NULL, user_id uuid NOT NULL, display_name varchar(200) NOT NULL,
        email varchar(254), status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_member_directory PRIMARY KEY (id),
        CONSTRAINT uq_member_directory_user UNIQUE (tenant_id, user_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.member_role (
        id uuid NOT NULL, tenant_id uuid NOT NULL, member_id uuid NOT NULL, user_id uuid NOT NULL,
        role_code varchar(50) NOT NULL, role_name varchar(100) NOT NULL, site_id uuid,
        CONSTRAINT pk_member_role PRIMARY KEY (id),
        CONSTRAINT fk_member_role_member FOREIGN KEY (member_id) REFERENCES ${S}.member_directory (id) ON DELETE CASCADE
      )`);
    await m.exec(`CREATE INDEX ix_member_role_role ON ${S}.member_role (tenant_id, role_code)`);
    await m.exec(`CREATE INDEX ix_member_role_user ON ${S}.member_role (tenant_id, user_id)`);
    await m.exec(`
      CREATE TABLE ${S}.production_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, order_number varchar(40) NOT NULL,
        item_id uuid NOT NULL, uom varchar(10) NOT NULL, status varchar(20) NOT NULL,
        planned_quantity numeric(18,6) NOT NULL, planned_start_at timestamptz, planned_end_at timestamptz, ${PROJ},
        CONSTRAINT pk_production_order_ref PRIMARY KEY (id)
      )`);

    // -- utility -----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, sequence_key varchar(40) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);

    // -- definitions -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.workflow_definition (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(50) NOT NULL, name varchar(200) NOT NULL,
        description text, category varchar(30) NOT NULL, trigger_type varchar(20) NOT NULL,
        subject_type varchar(60), site_id uuid, status varchar(20) NOT NULL, current_version_id uuid,
        template_code varchar(50), ${AUDIT},
        CONSTRAINT pk_workflow_definition PRIMARY KEY (id),
        CONSTRAINT uq_workflow_definition_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_workflow_definition_code CHECK (code ~ '^[A-Z][A-Z0-9_]{1,49}$'),
        CONSTRAINT ck_workflow_definition_category CHECK (category IN (${inList(CATEGORIES)})),
        CONSTRAINT ck_workflow_definition_trigger CHECK (trigger_type IN ('manual', 'api', 'event')),
        CONSTRAINT ck_workflow_definition_status CHECK (status IN ('active', 'inactive'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.workflow_definition_version (
        id uuid NOT NULL, tenant_id uuid NOT NULL, definition_id uuid NOT NULL, version_no integer NOT NULL,
        status varchar(20) NOT NULL, settings jsonb NOT NULL, trigger_conditions jsonb,
        validation jsonb NOT NULL DEFAULT '[]', change_note text, published_at timestamptz, published_by uuid,
        ${AUDIT},
        CONSTRAINT pk_workflow_definition_version PRIMARY KEY (id),
        CONSTRAINT uq_workflow_definition_version_no UNIQUE (definition_id, version_no),
        CONSTRAINT fk_workflow_definition_version_definition FOREIGN KEY (definition_id)
          REFERENCES ${S}.workflow_definition (id),
        CONSTRAINT ck_workflow_definition_version_status CHECK (status IN ('draft', 'published', 'retired')),
        CONSTRAINT ck_workflow_definition_version_published CHECK (status = 'draft' OR published_at IS NOT NULL)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_workflow_definition_version_draft ON ${S}.workflow_definition_version (definition_id) WHERE status = 'draft'`,
    );
    await m.exec(
      `CREATE UNIQUE INDEX uq_workflow_definition_version_published ON ${S}.workflow_definition_version (definition_id) WHERE status = 'published'`,
    );
    await m.exec(`
      ALTER TABLE ${S}.workflow_definition ADD CONSTRAINT fk_workflow_definition_current
        FOREIGN KEY (current_version_id) REFERENCES ${S}.workflow_definition_version (id)`);
    await m.exec(`
      CREATE TABLE ${S}.workflow_node (
        id uuid NOT NULL, tenant_id uuid NOT NULL, version_id uuid NOT NULL, node_key varchar(40) NOT NULL,
        node_type varchar(20) NOT NULL, name varchar(200), config jsonb NOT NULL, position jsonb,
        CONSTRAINT pk_workflow_node PRIMARY KEY (id),
        CONSTRAINT uq_workflow_node_key UNIQUE (version_id, node_key),
        CONSTRAINT fk_workflow_node_version FOREIGN KEY (version_id) REFERENCES ${S}.workflow_definition_version (id),
        CONSTRAINT ck_workflow_node_type CHECK (node_type IN (${inList(NODE_TYPES)}))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.workflow_transition (
        id uuid NOT NULL, tenant_id uuid NOT NULL, version_id uuid NOT NULL, from_key varchar(40) NOT NULL,
        to_key varchar(40) NOT NULL, on_outcome varchar(20), condition jsonb, priority integer NOT NULL,
        CONSTRAINT pk_workflow_transition PRIMARY KEY (id),
        CONSTRAINT fk_workflow_transition_from FOREIGN KEY (version_id, from_key)
          REFERENCES ${S}.workflow_node (version_id, node_key),
        CONSTRAINT fk_workflow_transition_to FOREIGN KEY (version_id, to_key)
          REFERENCES ${S}.workflow_node (version_id, node_key),
        CONSTRAINT ck_workflow_transition_on CHECK (on_outcome IS NULL OR on_outcome IN ('approved', 'rejected', 'returned', 'default'))
      )`);
    await m.exec(
      `CREATE INDEX ix_workflow_transition_version ON ${S}.workflow_transition (version_id, from_key)`,
    );
    // Published structure is immutable: only drafts may change their nodes and transitions.
    await m.exec(`
      CREATE FUNCTION ${S}.forbid_published_change() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE v_status text;
      BEGIN
        SELECT status INTO v_status FROM ${S}.workflow_definition_version WHERE id = COALESCE(OLD.version_id, NEW.version_id);
        IF v_status IS DISTINCT FROM 'draft' THEN
          RAISE EXCEPTION 'workflow version % is % and cannot change', COALESCE(OLD.version_id, NEW.version_id), v_status
            USING ERRCODE = 'check_violation', CONSTRAINT = 'ck_workflow_version_immutable';
        END IF;
        RETURN COALESCE(NEW, OLD);
      END $$`);
    for (const t of ['workflow_node', 'workflow_transition']) {
      await m.exec(`
        CREATE TRIGGER tg_${t}_immutable BEFORE UPDATE OR DELETE ON ${S}.${t}
          FOR EACH ROW EXECUTE FUNCTION ${S}.forbid_published_change()`);
    }

    // -- rules, authority, delegation --------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.approval_authority_limit (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, role_code varchar(50), user_id uuid,
        category varchar(40) NOT NULL, max_amount ${AMT} NOT NULL, currency varchar(3) NOT NULL,
        valid_from timestamptz, valid_to timestamptz, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_approval_authority_limit PRIMARY KEY (id),
        CONSTRAINT ck_approval_authority_limit_holder CHECK ((role_code IS NULL) <> (user_id IS NULL)),
        CONSTRAINT ck_approval_authority_limit_amount CHECK (max_amount >= 0),
        CONSTRAINT ck_approval_authority_limit_status CHECK (status IN ('active', 'inactive')),
        CONSTRAINT ck_approval_authority_limit_validity CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to > valid_from)
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_authority_limit_lookup ON ${S}.approval_authority_limit (tenant_id, category, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.sod_rule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, rule_type varchar(40) NOT NULL, category varchar(40),
        overridable boolean NOT NULL, active boolean NOT NULL, ${AUDIT},
        CONSTRAINT pk_sod_rule PRIMARY KEY (id),
        CONSTRAINT uq_sod_rule UNIQUE NULLS NOT DISTINCT (tenant_id, rule_type, category),
        CONSTRAINT ck_sod_rule_type CHECK (rule_type IN ('requester_cannot_approve', 'approver_once_per_request',
          'creator_cannot_approve', 'delegate_cannot_approve_own'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.delegation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, delegator_id uuid NOT NULL, delegate_id uuid NOT NULL,
        category varchar(40), site_id uuid, starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
        max_amount ${AMT}, reason text, status varchar(20) NOT NULL, revoked_at timestamptz, revoked_by uuid,
        ${AUDIT},
        CONSTRAINT pk_delegation PRIMARY KEY (id),
        CONSTRAINT ck_delegation_people CHECK (delegator_id <> delegate_id),
        CONSTRAINT ck_delegation_period CHECK (ends_at > starts_at),
        CONSTRAINT ck_delegation_status CHECK (status IN ('active', 'revoked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_delegation_delegator ON ${S}.delegation (tenant_id, delegator_id, status, ends_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_delegation_delegate ON ${S}.delegation (tenant_id, delegate_id, status, ends_at)`,
    );

    // -- escalation policies -----------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.escalation_policy (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(50) NOT NULL, name varchar(200) NOT NULL,
        applies_to varchar(20) NOT NULL, response_minutes integer NOT NULL, reminder_minutes integer,
        escalation_minutes integer NOT NULL, max_levels integer NOT NULL, expire_on_final boolean NOT NULL,
        use_business_hours boolean NOT NULL, calendar jsonb NOT NULL, active boolean NOT NULL, ${AUDIT},
        CONSTRAINT pk_escalation_policy PRIMARY KEY (id),
        CONSTRAINT uq_escalation_policy_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_escalation_policy_applies CHECK (applies_to IN ('approval', 'exception')),
        CONSTRAINT ck_escalation_policy_minutes CHECK (response_minutes > 0 AND escalation_minutes > 0
          AND (reminder_minutes IS NULL OR reminder_minutes > 0) AND max_levels BETWEEN 1 AND 10)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.escalation_policy_level (
        id uuid NOT NULL, tenant_id uuid NOT NULL, policy_id uuid NOT NULL, level integer NOT NULL,
        recipient_type varchar(20) NOT NULL, role_code varchar(50), user_id uuid, action varchar(20) NOT NULL,
        CONSTRAINT pk_escalation_policy_level PRIMARY KEY (id),
        CONSTRAINT uq_escalation_policy_level UNIQUE (policy_id, level),
        CONSTRAINT fk_escalation_policy_level_policy FOREIGN KEY (policy_id) REFERENCES ${S}.escalation_policy (id) ON DELETE CASCADE,
        CONSTRAINT ck_escalation_policy_level_recipient CHECK ((recipient_type = 'role' AND role_code IS NOT NULL)
          OR (recipient_type = 'user' AND user_id IS NOT NULL)),
        CONSTRAINT ck_escalation_policy_level_action CHECK (action IN ('notify', 'add_approver', 'reassign'))
      )`);

    // -- approval runtime --------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.approval_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_number varchar(40) NOT NULL,
        title varchar(200) NOT NULL, description text, category varchar(30) NOT NULL, request_type varchar(80) NOT NULL,
        priority varchar(10) NOT NULL, source_module varchar(20) NOT NULL, source_type varchar(60), source_id uuid,
        source_reference varchar(120), source_request_key varchar(200), requester_id uuid NOT NULL,
        requester_kind varchar(20) NOT NULL, on_behalf_of uuid, department_id uuid, amount ${AMT}, currency varchar(3),
        context jsonb NOT NULL, attachments jsonb NOT NULL, emergency boolean NOT NULL,
        definition_id uuid, version_id uuid, instance_id uuid, status varchar(20) NOT NULL,
        outcome varchar(20), outcome_at timestamptz, outcome_reason text, submitted_at timestamptz,
        due_at timestamptz, escalation_level integer NOT NULL DEFAULT 0, execution_required boolean NOT NULL,
        execution_status varchar(20) NOT NULL, execution_reference varchar(200), execution_details text,
        executed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_approval_request PRIMARY KEY (id),
        CONSTRAINT uq_approval_request_number UNIQUE (tenant_id, request_number),
        CONSTRAINT fk_approval_request_definition FOREIGN KEY (definition_id) REFERENCES ${S}.workflow_definition (id),
        CONSTRAINT fk_approval_request_version FOREIGN KEY (version_id) REFERENCES ${S}.workflow_definition_version (id),
        CONSTRAINT ck_approval_request_status CHECK (status IN (${inList(REQUEST_STATUS)})),
        CONSTRAINT ck_approval_request_outcome CHECK (outcome IS NULL OR outcome IN ('approved', 'rejected', 'cancelled', 'withdrawn', 'expired')),
        CONSTRAINT ck_approval_request_outcome_final CHECK ((outcome IS NULL) = (status NOT IN ('approved', 'rejected', 'cancelled', 'withdrawn', 'expired'))),
        CONSTRAINT ck_approval_request_category CHECK (category IN (${inList(CATEGORIES)})),
        CONSTRAINT ck_approval_request_module CHECK (source_module IN (${inList(MODULES)})),
        CONSTRAINT ck_approval_request_priority CHECK (priority IN ${PRIORITY}),
        CONSTRAINT ck_approval_request_amount CHECK (amount IS NULL OR amount >= 0),
        CONSTRAINT ck_approval_request_execution CHECK (execution_status IN ('not_required', 'pending', 'executed', 'failed'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_request_source_key ON ${S}.approval_request (tenant_id, source_module, source_request_key) WHERE source_request_key IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_request_status ON ${S}.approval_request (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_request_requester ON ${S}.approval_request (tenant_id, requester_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_request_source ON ${S}.approval_request (tenant_id, source_module, source_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.workflow_instance (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_id uuid NOT NULL,
        definition_id uuid NOT NULL, version_id uuid NOT NULL, status varchar(20) NOT NULL, round integer NOT NULL,
        context jsonb NOT NULL, started_at timestamptz NOT NULL, completed_at timestamptz, error jsonb,
        retry_count integer NOT NULL DEFAULT 0, cancel_reason text, ${AUDIT},
        CONSTRAINT pk_workflow_instance PRIMARY KEY (id),
        CONSTRAINT uq_workflow_instance_request UNIQUE (request_id),
        CONSTRAINT fk_workflow_instance_request FOREIGN KEY (request_id) REFERENCES ${S}.approval_request (id),
        CONSTRAINT fk_workflow_instance_version FOREIGN KEY (version_id) REFERENCES ${S}.workflow_definition_version (id),
        CONSTRAINT ck_workflow_instance_status CHECK (status IN ('running', 'waiting', 'completed', 'cancelled', 'failed'))
      )`);
    await m.exec(
      `CREATE INDEX ix_workflow_instance_status ON ${S}.workflow_instance (tenant_id, status)`,
    );
    await m.exec(`
      ALTER TABLE ${S}.approval_request ADD CONSTRAINT fk_approval_request_instance
        FOREIGN KEY (instance_id) REFERENCES ${S}.workflow_instance (id)`);
    await m.exec(`
      CREATE TABLE ${S}.workflow_instance_node (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, instance_id uuid NOT NULL,
        round integer NOT NULL, node_key varchar(40) NOT NULL, node_type varchar(20) NOT NULL, name varchar(200),
        status varchar(20) NOT NULL, outcome varchar(20), mode varchar(20), min_approvals integer,
        approvals integer NOT NULL DEFAULT 0, rejections integer NOT NULL DEFAULT 0,
        branch_arrivals integer NOT NULL DEFAULT 0, entered_at timestamptz NOT NULL, completed_at timestamptz,
        due_at timestamptz, details jsonb NOT NULL DEFAULT '{}',
        CONSTRAINT pk_workflow_instance_node PRIMARY KEY (id),
        CONSTRAINT fk_workflow_instance_node_instance FOREIGN KEY (instance_id) REFERENCES ${S}.workflow_instance (id),
        CONSTRAINT ck_workflow_instance_node_status CHECK (status IN ('active', 'completed', 'cancelled', 'failed'))
      )`);
    // A node cannot be active twice in one instance: concurrent transitions collide here.
    await m.exec(
      `CREATE UNIQUE INDEX uq_workflow_instance_node_active ON ${S}.workflow_instance_node (instance_id, node_key) WHERE status = 'active'`,
    );
    await m.exec(
      `CREATE INDEX ix_workflow_instance_node_instance ON ${S}.workflow_instance_node (instance_id, entered_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.approval_task (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_id uuid NOT NULL,
        instance_id uuid NOT NULL, instance_node_id uuid NOT NULL, stage_key varchar(40) NOT NULL,
        stage_name varchar(200) NOT NULL, sequence integer NOT NULL, assignee_type varchar(10) NOT NULL,
        assignee_user_id uuid, assignee_role_code varchar(50), candidate_user_ids uuid[] NOT NULL DEFAULT '{}',
        delegated_from_user_id uuid, delegation_id uuid, replaces_task_id uuid, required_permission varchar(100),
        authority_category varchar(40), allow_abstain boolean NOT NULL, allow_bulk boolean NOT NULL,
        allow_delegate boolean NOT NULL, instructions text, status varchar(20) NOT NULL, decision varchar(20),
        decided_by uuid, decided_at timestamptz, due_at timestamptz, reminders_sent integer NOT NULL DEFAULT 0,
        escalation_level integer NOT NULL DEFAULT 0, ${AUDIT},
        CONSTRAINT pk_approval_task PRIMARY KEY (id),
        CONSTRAINT fk_approval_task_request FOREIGN KEY (request_id) REFERENCES ${S}.approval_request (id),
        CONSTRAINT fk_approval_task_node FOREIGN KEY (instance_node_id) REFERENCES ${S}.workflow_instance_node (id),
        CONSTRAINT fk_approval_task_replaces FOREIGN KEY (replaces_task_id) REFERENCES ${S}.approval_task (id),
        CONSTRAINT ck_approval_task_assignee CHECK ((assignee_type = 'user' AND assignee_user_id IS NOT NULL)
          OR (assignee_type = 'role' AND assignee_role_code IS NOT NULL)),
        CONSTRAINT ck_approval_task_status CHECK (status IN ('waiting', 'pending', 'completed', 'delegated', 'reassigned', 'cancelled', 'expired')),
        CONSTRAINT ck_approval_task_decision CHECK ((decision IS NULL) = (status <> 'completed')),
        CONSTRAINT ck_approval_task_decision_value CHECK (decision IS NULL OR decision IN ('approve', 'reject', 'return', 'abstain'))
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_task_user ON ${S}.approval_task (tenant_id, assignee_user_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_task_role ON ${S}.approval_task (tenant_id, assignee_role_code, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_task_candidates ON ${S}.approval_task USING gin (candidate_user_ids)`,
    );
    await m.exec(`CREATE INDEX ix_approval_task_request ON ${S}.approval_task (request_id)`);
    await m.exec(`
      CREATE TABLE ${S}.approval_decision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_id uuid NOT NULL,
        task_id uuid NOT NULL, instance_id uuid NOT NULL, version_id uuid NOT NULL, decision_type varchar(30) NOT NULL,
        decided_by uuid NOT NULL, actor_kind varchar(20) NOT NULL, on_behalf_of uuid, delegation_id uuid,
        target_user_id uuid, target_role_code varchar(50), comment text, reason text, attachments jsonb NOT NULL,
        authority jsonb, sod_override jsonb, decided_at timestamptz NOT NULL,
        CONSTRAINT pk_approval_decision PRIMARY KEY (id),
        CONSTRAINT fk_approval_decision_task FOREIGN KEY (task_id) REFERENCES ${S}.approval_task (id),
        CONSTRAINT ck_approval_decision_type CHECK (decision_type IN ('approve', 'reject', 'return', 'abstain',
          'request_information', 'delegate', 'reassign')),
        CONSTRAINT ck_approval_decision_actor CHECK (decision_type IN ('request_information') OR actor_kind <> 'agent')
      )`);
    // One final decision per task, whatever the races.
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_decision_final ON ${S}.approval_decision (task_id) WHERE decision_type IN ('approve', 'reject', 'return', 'abstain', 'delegate', 'reassign')`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_decision_request ON ${S}.approval_decision (request_id, decided_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.approval_comment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_id uuid NOT NULL, task_id uuid,
        kind varchar(30) NOT NULL, author_id uuid NOT NULL, author_kind varchar(20) NOT NULL, body text NOT NULL,
        details jsonb, created_at timestamptz NOT NULL,
        CONSTRAINT pk_approval_comment PRIMARY KEY (id),
        CONSTRAINT fk_approval_comment_request FOREIGN KEY (request_id) REFERENCES ${S}.approval_request (id),
        CONSTRAINT ck_approval_comment_kind CHECK (kind IN ('comment', 'information_request', 'information_response', 'recommendation'))
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_comment_request ON ${S}.approval_comment (request_id, created_at)`,
    );

    // -- exceptions --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.exception_type (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(50) NOT NULL, name varchar(200) NOT NULL,
        category varchar(20) NOT NULL, default_severity varchar(10) NOT NULL, default_priority varchar(10) NOT NULL,
        default_owner_role varchar(50), escalation_policy_code varchar(50), resolution_hours numeric(10,2),
        active boolean NOT NULL, ${AUDIT},
        CONSTRAINT pk_exception_type PRIMARY KEY (id),
        CONSTRAINT uq_exception_type_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_exception_type_category CHECK (category IN (${inList(MODULES)})),
        CONSTRAINT ck_exception_type_severity CHECK (default_severity IN ${SEVERITY}),
        CONSTRAINT ck_exception_type_priority CHECK (default_priority IN ${PRIORITY})
      )`);
    await m.exec(`
      CREATE TABLE ${S}.operational_exception (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, exception_number varchar(40) NOT NULL,
        type_code varchar(50) NOT NULL, category varchar(20) NOT NULL, title varchar(200) NOT NULL, description text,
        severity varchar(10) NOT NULL, priority varchar(10) NOT NULL, status varchar(30) NOT NULL,
        source_module varchar(20) NOT NULL, source_event_type varchar(200), source_event_id uuid,
        source_type varchar(60), source_id uuid, source_reference varchar(120), dedupe_key varchar(300),
        owner_user_id uuid, owner_role_code varchar(50), department_id uuid, attachments jsonb NOT NULL,
        detected_at timestamptz NOT NULL, acknowledged_at timestamptz, response_due_at timestamptz, due_at timestamptz,
        resolved_at timestamptz, resolved_by uuid, closed_at timestamptz, closed_by uuid, root_cause_category varchar(60),
        root_cause text, resolution text, escalation_level integer NOT NULL DEFAULT 0,
        reopen_count integer NOT NULL DEFAULT 0, ${AUDIT},
        CONSTRAINT pk_operational_exception PRIMARY KEY (id),
        CONSTRAINT uq_operational_exception_number UNIQUE (tenant_id, exception_number),
        CONSTRAINT fk_operational_exception_type FOREIGN KEY (tenant_id, type_code) REFERENCES ${S}.exception_type (tenant_id, code),
        CONSTRAINT ck_operational_exception_status CHECK (status IN (${inList(EXCEPTION_STATUS)})),
        CONSTRAINT ck_operational_exception_severity CHECK (severity IN ${SEVERITY}),
        CONSTRAINT ck_operational_exception_priority CHECK (priority IN ${PRIORITY}),
        CONSTRAINT ck_operational_exception_module CHECK (source_module IN (${inList(MODULES)}))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_operational_exception_dedupe ON ${S}.operational_exception (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_operational_exception_status ON ${S}.operational_exception (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.exception_note (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, exception_id uuid NOT NULL,
        kind varchar(20) NOT NULL, author_id uuid NOT NULL, author_kind varchar(20) NOT NULL, body text NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_exception_note PRIMARY KEY (id),
        CONSTRAINT fk_exception_note_exception FOREIGN KEY (exception_id) REFERENCES ${S}.operational_exception (id),
        CONSTRAINT ck_exception_note_kind CHECK (kind IN ('comment', 'investigation', 'root_cause', 'resolution', 'system'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.exception_action (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, exception_id uuid NOT NULL,
        title varchar(200) NOT NULL, description text, assignee_user_id uuid, due_at timestamptz,
        status varchar(20) NOT NULL, result text, completed_at timestamptz, completed_by uuid, ${AUDIT},
        CONSTRAINT pk_exception_action PRIMARY KEY (id),
        CONSTRAINT fk_exception_action_exception FOREIGN KEY (exception_id) REFERENCES ${S}.operational_exception (id),
        CONSTRAINT ck_exception_action_status CHECK (status IN ('open', 'in_progress', 'done', 'verified', 'cancelled'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.exception_link (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, exception_id uuid NOT NULL,
        link_type varchar(30) NOT NULL, target_id uuid NOT NULL, target_module varchar(20), target_type varchar(60),
        target_reference varchar(120), created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_exception_link PRIMARY KEY (id),
        CONSTRAINT uq_exception_link UNIQUE (exception_id, link_type, target_id),
        CONSTRAINT fk_exception_link_exception FOREIGN KEY (exception_id) REFERENCES ${S}.operational_exception (id),
        CONSTRAINT ck_exception_link_type CHECK (link_type IN ('approval_request', 'change_request', 'exception', 'record'))
      )`);

    // -- escalations -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.escalation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, escalation_number varchar(40) NOT NULL,
        policy_id uuid, target_kind varchar(20) NOT NULL, target_id uuid NOT NULL, request_id uuid, exception_id uuid,
        level integer NOT NULL, status varchar(20) NOT NULL, action varchar(20) NOT NULL, reason text NOT NULL,
        recipient_user_ids uuid[] NOT NULL DEFAULT '{}', recipient_role_code varchar(50),
        triggered_at timestamptz NOT NULL, acknowledged_by uuid, acknowledged_at timestamptz, resolved_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_escalation PRIMARY KEY (id),
        CONSTRAINT uq_escalation_number UNIQUE (tenant_id, escalation_number),
        CONSTRAINT uq_escalation_level UNIQUE (target_kind, target_id, level),
        CONSTRAINT fk_escalation_policy FOREIGN KEY (policy_id) REFERENCES ${S}.escalation_policy (id),
        CONSTRAINT ck_escalation_target CHECK (target_kind IN ('approval_task', 'exception')),
        CONSTRAINT ck_escalation_status CHECK (status IN ('active', 'acknowledged', 'resolved', 'cancelled')),
        CONSTRAINT ck_escalation_action CHECK (action IN ('notify', 'add_approver', 'reassign'))
      )`);
    await m.exec(
      `CREATE INDEX ix_escalation_status ON ${S}.escalation (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_escalation_recipients ON ${S}.escalation USING gin (recipient_user_ids)`,
    );

    // -- production change requests ----------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.production_change_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, change_number varchar(40) NOT NULL,
        production_order_id uuid NOT NULL, order_number varchar(40), change_category varchar(30) NOT NULL,
        title varchar(200) NOT NULL, description text, reason text NOT NULL, current_values jsonb NOT NULL,
        proposed_values jsonb NOT NULL, impact jsonb NOT NULL, business_impact text, assessment jsonb,
        risk varchar(10) NOT NULL, attachments jsonb NOT NULL, definition_code varchar(50), status varchar(20) NOT NULL,
        approval_request_id uuid, execution_mode varchar(10) NOT NULL, execution_status varchar(20) NOT NULL,
        execution_attempt integer NOT NULL DEFAULT 0, execution_requested_at timestamptz, executed_at timestamptz,
        execution_result jsonb, requested_by uuid NOT NULL, closed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_production_change_request PRIMARY KEY (id),
        CONSTRAINT uq_production_change_request_number UNIQUE (tenant_id, change_number),
        CONSTRAINT fk_production_change_request_approval FOREIGN KEY (approval_request_id) REFERENCES ${S}.approval_request (id),
        CONSTRAINT ck_production_change_request_category CHECK (change_category IN (${inList(CHANGE_CATEGORIES)})),
        CONSTRAINT ck_production_change_request_status CHECK (status IN (${inList(CHANGE_STATUS)})),
        CONSTRAINT ck_production_change_request_risk CHECK (risk IN ('low', 'medium', 'high', 'critical')),
        CONSTRAINT ck_production_change_request_mode CHECK (execution_mode IN ('automatic', 'manual')),
        CONSTRAINT ck_production_change_request_execution CHECK (execution_status IN ('not_started', 'requested', 'executed', 'failed'))
      )`);
    await m.exec(
      `CREATE INDEX ix_production_change_request_order ON ${S}.production_change_request (tenant_id, production_order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_production_change_request_status ON ${S}.production_change_request (tenant_id, site_id, status)`,
    );

    // -- jobs, activity, notifications -------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.workflow_job (
        id uuid NOT NULL, tenant_id uuid NOT NULL, job_type varchar(30) NOT NULL, target_id uuid NOT NULL,
        run_at timestamptz NOT NULL, status varchar(20) NOT NULL, attempts integer NOT NULL DEFAULT 0,
        locked_until timestamptz, last_error text, payload jsonb NOT NULL, dedupe_key varchar(200) NOT NULL,
        created_at timestamptz NOT NULL, completed_at timestamptz,
        CONSTRAINT pk_workflow_job PRIMARY KEY (id),
        CONSTRAINT uq_workflow_job_dedupe UNIQUE (tenant_id, dedupe_key),
        CONSTRAINT ck_workflow_job_type CHECK (job_type IN ('task_due', 'task_reminder', 'wait_timer', 'exception_sla',
          'instance_retry', 'change_reconcile')),
        CONSTRAINT ck_workflow_job_status CHECK (status IN ('pending', 'done', 'cancelled', 'failed'))
      )`);
    await m.exec(`CREATE INDEX ix_workflow_job_due ON ${S}.workflow_job (status, run_at)`);
    await m.exec(`CREATE INDEX ix_workflow_job_target ON ${S}.workflow_job (target_id, status)`);
    await m.exec(`
      CREATE TABLE ${S}.workflow_activity (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, subject_kind varchar(20) NOT NULL,
        subject_id uuid NOT NULL, request_id uuid, activity_type varchar(60) NOT NULL, actor_id uuid,
        actor_kind varchar(20) NOT NULL, on_behalf_of uuid, summary varchar(500) NOT NULL, details jsonb NOT NULL,
        occurred_at timestamptz NOT NULL,
        CONSTRAINT pk_workflow_activity PRIMARY KEY (id),
        CONSTRAINT ck_workflow_activity_subject CHECK (subject_kind IN ('request', 'instance', 'task', 'exception',
          'change_request', 'escalation', 'definition', 'delegation', 'rule'))
      )`);
    await m.exec(
      `CREATE INDEX ix_workflow_activity_request ON ${S}.workflow_activity (tenant_id, request_id, occurred_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_workflow_activity_subject ON ${S}.workflow_activity (subject_id, occurred_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_workflow_activity_time ON ${S}.workflow_activity (tenant_id, occurred_at DESC)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.workflow_notification (
        id uuid NOT NULL, tenant_id uuid NOT NULL, recipient_user_id uuid NOT NULL,
        notification_type varchar(50) NOT NULL, title varchar(200) NOT NULL, body text, subject_kind varchar(20) NOT NULL,
        subject_id uuid NOT NULL, created_at timestamptz NOT NULL,
        CONSTRAINT pk_workflow_notification PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_workflow_notification_recipient ON ${S}.workflow_notification (tenant_id, recipient_user_id, created_at DESC)`,
    );

    // -- RLS and grants -----------------------------------------------------------------------
    const projections = ['site_ref', 'member_directory', 'member_role', 'production_order_ref'];
    const orgTables = [
      'number_sequence',
      'workflow_definition',
      'workflow_definition_version',
      'workflow_node',
      'workflow_transition',
      'approval_authority_limit',
      'sod_rule',
      'delegation',
      'escalation_policy',
      'escalation_policy_level',
      'exception_type',
      'workflow_job',
      'workflow_notification',
    ];
    const plantTables = [
      'approval_request',
      'workflow_instance',
      'workflow_instance_node',
      'approval_task',
      'approval_decision',
      'approval_comment',
      'operational_exception',
      'exception_note',
      'exception_action',
      'exception_link',
      'escalation',
      'production_change_request',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables, 'workflow_activity']) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);
    // Activity without a plant (definitions, rules) is organization-wide.
    await m.exec(`
      CREATE POLICY site_scope ON ${S}.workflow_activity AS RESTRICTIVE TO ${m.appRole}
        USING (site_id IS NULL OR current_setting('app.site_ids', true) = '*'
               OR site_id = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[]))
        WITH CHECK (true)`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    const appendOnly = [
      'approval_decision',
      'approval_comment',
      'exception_note',
      'workflow_activity',
      'workflow_notification',
    ];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...orgTables.filter((t) => !appendOnly.includes(t)),
        ...plantTables.filter((t) => !appendOnly.includes(t)),
      ]),
      appendOnly: q(appendOnly),
    });
    // Drafts replace their structure; projections replace role rows; links can be removed.
    await m.exec(
      `GRANT DELETE ON ${q(['workflow_node', 'workflow_transition', 'workflow_definition_version', 'member_role', 'escalation_policy_level', 'exception_link']).join(', ')} TO ${m.appRole}`,
    );
  },
};
