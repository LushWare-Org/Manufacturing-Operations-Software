/**
 * quality-service schema (docs/DEV_SECTIONS/G-quality-management.md §5).
 *
 * - Projections of plants, items, machines, employees, production orders and inventory lots.
 * - Configuration: policy, checkpoint types, the defect / root-cause taxonomy, the checkpoint
 *   library and approval delegations.
 * - Planning: plans, immutable versions (one open draft and one active version per plan),
 *   checkpoints with their acceptance criteria, assignments.
 * - Execution: inspections (frozen plan version, idempotent automatic creation), samples,
 *   checkpoint results per attempt (retests keep earlier attempts) and individual readings.
 * - Defects, NCRs (affected lots, containment / correction actions), CAPA (links, actions,
 *   effectiveness checks), root cause analyses.
 * - Batch quality per plant and lot with the append-only decision history that carries the
 *   inventory instruction state; approval requests with their level decisions.
 *
 * Measurements and limits are numeric(24,8); quantities numeric(18,6); money numeric(20,6).
 */
import type { Migration } from '@mom/service-kit';

const S = 'quality';
const NIL = `'00000000-0000-0000-0000-000000000000'::uuid`;

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';
const MONEY = 'numeric(20,6)';
const MEAS = 'numeric(24,8)';
const ACTIVE = (t: string) => `CONSTRAINT ck_${t}_status CHECK (status IN ('active', 'inactive'))`;
const SEVERITY = `('critical', 'major', 'minor', 'cosmetic')`;
const INSPECTION_TYPES = `('incoming', 'in_process', 'first_article', 'final', 'pre_dispatch',
  'equipment_process', 'supplier')`;
const DISPOSITIONS = `('use_as_is', 'rework', 'repair', 'scrap', 'return_to_supplier', 'regrade',
  'conditional_acceptance')`;
const BATCH_STATUSES = `('awaiting_inspection', 'on_hold', 'quarantined', 'accepted',
  'conditional_acceptance', 'rework_required', 'rejected', 'released')`;
const STOCK_STATUSES = `('available', 'quarantine', 'inspection', 'blocked', 'rejected')`;
const SITE_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, site_id, ${col}) REFERENCES ${S}.${target} (tenant_id, site_id, id)`;
const ORG_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, ${col}) REFERENCES ${S}.${target} (tenant_id, id)`;

/** Columns of a checkpoint specification (library template and plan checkpoint). */
const SPEC = `
  code varchar(40) NOT NULL, name varchar(200) NOT NULL, checkpoint_type_id uuid NOT NULL,
  evaluation varchar(20) NOT NULL, stage varchar(60), description text, instructions text,
  measurement_method varchar(500), unit varchar(20),
  target_value ${MEAS}, lower_limit ${MEAS}, upper_limit ${MEAS},
  lower_conditional_limit ${MEAS}, upper_conditional_limit ${MEAS},
  decimals smallint NOT NULL, rounding_mode varchar(10) NOT NULL, aggregate varchar(10) NOT NULL,
  min_readings smallint NOT NULL, expected_boolean boolean, allowed_values jsonb NOT NULL DEFAULT '[]',
  criticality varchar(10) NOT NULL, is_mandatory boolean NOT NULL, requires_evidence boolean NOT NULL,
  sample_scope varchar(12) NOT NULL, instrument_type varchar(200), defect_code_id uuid`;
const SPEC_CHECKS = (t: string) => `
  CONSTRAINT ck_${t}_evaluation CHECK (evaluation IN ('numeric', 'boolean', 'categorical', 'text', 'visual', 'document')),
  CONSTRAINT ck_${t}_decimals CHECK (decimals BETWEEN 0 AND 8),
  CONSTRAINT ck_${t}_rounding CHECK (rounding_mode IN ('half_up', 'half_even', 'truncate')),
  CONSTRAINT ck_${t}_aggregate CHECK (aggregate IN ('each', 'average')),
  CONSTRAINT ck_${t}_readings CHECK (min_readings BETWEEN 1 AND 50),
  CONSTRAINT ck_${t}_criticality CHECK (criticality IN ('critical', 'major', 'minor')),
  CONSTRAINT ck_${t}_scope CHECK (sample_scope IN ('per_sample', 'once')),
  CONSTRAINT ck_${t}_limits CHECK (lower_limit IS NULL OR upper_limit IS NULL OR lower_limit <= upper_limit),
  CONSTRAINT ck_${t}_conditional CHECK (
    (lower_conditional_limit IS NULL OR (lower_limit IS NOT NULL AND lower_conditional_limit <= lower_limit))
    AND (upper_conditional_limit IS NULL OR (upper_limit IS NOT NULL AND upper_conditional_limit >= upper_limit)))`;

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
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL, version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_site_ref PRIMARY KEY (id),
        CONSTRAINT uq_site_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.item_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, item_type varchar(20) NOT NULL,
        base_uom varchar(10) NOT NULL, tracking varchar(20), status varchar(20) NOT NULL,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_ref PRIMARY KEY (id),
        CONSTRAINT uq_item_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        machine_code varchar(40) NOT NULL, name varchar(200) NOT NULL, category_id uuid,
        work_center_id uuid, lifecycle_status varchar(30) NOT NULL,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_ref PRIMARY KEY (id),
        CONSTRAINT uq_machine_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.employee_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        employee_number varchar(40) NOT NULL, display_name varchar(200) NOT NULL,
        employment_status varchar(20) NOT NULL, primary_site_id uuid NOT NULL,
        site_ids uuid[] NOT NULL DEFAULT '{}', user_id uuid,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_ref PRIMARY KEY (id),
        CONSTRAINT uq_employee_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_employee_ref_user ON ${S}.employee_ref (user_id)`);
    await m.exec(`
      CREATE TABLE ${S}.production_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        order_number varchar(40) NOT NULL, item_id uuid NOT NULL, uom varchar(10) NOT NULL,
        status varchar(20) NOT NULL, planned_quantity ${QTY} NOT NULL,
        finished_good_quantity ${QTY} NOT NULL, scrap_quantity ${QTY} NOT NULL,
        actual_end_at timestamptz, version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_production_order_ref PRIMARY KEY (id),
        CONSTRAINT uq_production_order_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.lot_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, item_id uuid NOT NULL,
        lot_number varchar(60) NOT NULL, origin varchar(20),
        supplier_code varchar(60), supplier_name varchar(200), supplier_lot_number varchar(100),
        purchase_order_reference varchar(60), production_order_id uuid,
        inventory_status varchar(20), status_changed_at timestamptz, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_lot_ref PRIMARY KEY (id),
        CONSTRAINT uq_lot_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_lot_ref_item ON ${S}.lot_ref (item_id)`);

    // -- configuration -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, sequence_key varchar(40) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.quality_policy (
        tenant_id uuid NOT NULL,
        settings jsonb NOT NULL,
        version integer NOT NULL, updated_at timestamptz NOT NULL, updated_by uuid,
        CONSTRAINT pk_quality_policy PRIMARY KEY (tenant_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.checkpoint_type (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, evaluation varchar(20) NOT NULL,
        measurement_kind varchar(20), default_unit varchar(20), status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_checkpoint_type PRIMARY KEY (id),
        CONSTRAINT uq_checkpoint_type_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_checkpoint_type_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_checkpoint_type_evaluation CHECK (evaluation IN ('numeric', 'boolean', 'categorical', 'text', 'visual', 'document')),
        ${ACTIVE('checkpoint_type')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.quality_code (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code_type varchar(20) NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, description text, parent_id uuid,
        default_severity varchar(10), status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_quality_code PRIMARY KEY (id),
        CONSTRAINT uq_quality_code_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_quality_code_code UNIQUE (tenant_id, code_type, code),
        ${ORG_FK('quality_code', 'parent_id', 'quality_code')},
        CONSTRAINT ck_quality_code_type CHECK (code_type IN ('defect_category', 'defect', 'defect_location', 'root_cause')),
        CONSTRAINT ck_quality_code_severity CHECK (default_severity IS NULL OR default_severity IN ${SEVERITY}),
        ${ACTIVE('quality_code')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.checkpoint_template (
        id uuid NOT NULL, tenant_id uuid NOT NULL, ${SPEC}, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_checkpoint_template PRIMARY KEY (id),
        CONSTRAINT uq_checkpoint_template_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_checkpoint_template_code UNIQUE (tenant_id, code),
        ${ORG_FK('checkpoint_template', 'checkpoint_type_id', 'checkpoint_type')},
        ${ORG_FK('checkpoint_template', 'defect_code_id', 'quality_code')},
        ${SPEC_CHECKS('checkpoint_template')},
        ${ACTIVE('checkpoint_template')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.approval_delegation (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        delegator_user_id uuid NOT NULL, delegate_user_id uuid NOT NULL, site_id uuid,
        subject_types text[] NOT NULL DEFAULT '{}', valid_from timestamptz NOT NULL,
        valid_to timestamptz NOT NULL, reason text, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_approval_delegation PRIMARY KEY (id),
        CONSTRAINT ck_approval_delegation_people CHECK (delegator_user_id <> delegate_user_id),
        CONSTRAINT ck_approval_delegation_window CHECK (valid_to > valid_from),
        CONSTRAINT ck_approval_delegation_status CHECK (status IN ('active', 'revoked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_delegation_delegate ON ${S}.approval_delegation (delegate_user_id, status)`,
    );

    // -- planning ----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.inspection_plan (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        plan_code varchar(40) NOT NULL, name varchar(200) NOT NULL, description text,
        inspection_type varchar(20) NOT NULL, status varchar(20) NOT NULL,
        attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_inspection_plan PRIMARY KEY (id),
        CONSTRAINT uq_inspection_plan_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_inspection_plan_code UNIQUE (tenant_id, plan_code),
        CONSTRAINT ck_inspection_plan_type CHECK (inspection_type IN ${INSPECTION_TYPES}),
        CONSTRAINT ck_inspection_plan_status CHECK (status IN ('active', 'inactive', 'archived'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.inspection_plan_version (
        id uuid NOT NULL, tenant_id uuid NOT NULL, plan_id uuid NOT NULL,
        version_no integer NOT NULL, status varchar(20) NOT NULL,
        sampling_method varchar(10) NOT NULL, sample_size integer, sample_percent numeric(9,4),
        min_sample integer, max_sample integer, acceptance_number integer NOT NULL,
        frequency varchar(20) NOT NULL, frequency_value integer, instructions text,
        required_skills jsonb NOT NULL DEFAULT '[]',
        effective_from timestamptz, effective_to timestamptz, change_note text,
        submitted_by uuid, submitted_at timestamptz, approved_by uuid, approved_at timestamptz,
        rejection_reason text, ${AUDIT},
        CONSTRAINT pk_inspection_plan_version PRIMARY KEY (id),
        CONSTRAINT uq_inspection_plan_version_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_inspection_plan_version_no UNIQUE (plan_id, version_no),
        ${ORG_FK('inspection_plan_version', 'plan_id', 'inspection_plan')},
        CONSTRAINT ck_inspection_plan_version_status CHECK (status IN ('draft', 'pending_approval', 'active', 'superseded', 'retired')),
        CONSTRAINT ck_inspection_plan_version_sampling CHECK (sampling_method IN ('full', 'fixed', 'percent', 'sqrt')),
        CONSTRAINT ck_inspection_plan_version_frequency CHECK (frequency IN ('every_lot', 'every_nth_lot', 'every_operation', 'per_order', 'periodic')),
        CONSTRAINT ck_inspection_plan_version_sizes CHECK (
          (sample_size IS NULL OR sample_size BETWEEN 1 AND 500)
          AND (sample_percent IS NULL OR (sample_percent > 0 AND sample_percent <= 100))
          AND (min_sample IS NULL OR max_sample IS NULL OR min_sample <= max_sample)
          AND acceptance_number >= 0),
        CONSTRAINT ck_inspection_plan_version_effective CHECK (effective_to IS NULL OR effective_to > effective_from)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_inspection_plan_version_open ON ${S}.inspection_plan_version (plan_id)
       WHERE status IN ('draft', 'pending_approval')`,
    );
    await m.exec(
      `CREATE UNIQUE INDEX uq_inspection_plan_version_active ON ${S}.inspection_plan_version (plan_id)
       WHERE status = 'active'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.plan_checkpoint (
        id uuid NOT NULL, tenant_id uuid NOT NULL, plan_version_id uuid NOT NULL, seq integer NOT NULL,
        ${SPEC}, template_id uuid,
        CONSTRAINT pk_plan_checkpoint PRIMARY KEY (id),
        CONSTRAINT uq_plan_checkpoint_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_plan_checkpoint_seq UNIQUE (plan_version_id, seq),
        CONSTRAINT uq_plan_checkpoint_code UNIQUE (plan_version_id, code),
        ${ORG_FK('plan_checkpoint', 'plan_version_id', 'inspection_plan_version')},
        ${ORG_FK('plan_checkpoint', 'checkpoint_type_id', 'checkpoint_type')},
        ${ORG_FK('plan_checkpoint', 'defect_code_id', 'quality_code')},
        ${ORG_FK('plan_checkpoint', 'template_id', 'checkpoint_template')},
        ${SPEC_CHECKS('plan_checkpoint')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.plan_assignment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, plan_id uuid NOT NULL, site_id uuid,
        target_type varchar(20) NOT NULL, target_id uuid, target_code varchar(60),
        priority integer NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_plan_assignment PRIMARY KEY (id),
        ${ORG_FK('plan_assignment', 'plan_id', 'inspection_plan')},
        CONSTRAINT ck_plan_assignment_target CHECK (target_type IN ('item', 'item_type', 'operation', 'machine', 'supplier')
          AND (target_id IS NOT NULL OR target_code IS NOT NULL)),
        ${ACTIVE('plan_assignment')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_plan_assignment_target ON ${S}.plan_assignment
       (plan_id, COALESCE(site_id, ${NIL}), target_type, COALESCE(target_id, ${NIL}), COALESCE(target_code, ''))`,
    );
    await m.exec(
      `CREATE INDEX ix_plan_assignment_lookup ON ${S}.plan_assignment (tenant_id, target_type, target_id)`,
    );

    // -- execution ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.inspection (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        inspection_number varchar(30) NOT NULL, inspection_type varchar(20) NOT NULL,
        plan_id uuid NOT NULL, plan_version_id uuid NOT NULL,
        status varchar(20) NOT NULL, result varchar(20) NOT NULL, first_pass_result varchar(20) NOT NULL,
        source_type varchar(30) NOT NULL, source_key varchar(200),
        item_id uuid NOT NULL, lot_id uuid, lot_number varchar(60), production_order_id uuid,
        operation_id uuid, operation_code varchar(60), machine_id uuid,
        supplier_code varchar(60), supplier_name varchar(200), purchase_order_reference varchar(60),
        lot_quantity ${QTY}, uom varchar(10), sample_size integer NOT NULL, acceptance_number integer NOT NULL,
        inspected_quantity ${QTY}, defective_samples integer NOT NULL DEFAULT 0,
        retest_count integer NOT NULL DEFAULT 0, inspector_employee_id uuid, scheduled_for timestamptz,
        started_by uuid, started_at timestamptz, submitted_by uuid, submitted_at timestamptz,
        completed_at timestamptz, reviewed_by uuid, reviewed_at timestamptz, review_notes text,
        reinspection_of_id uuid, cancel_reason text, attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_inspection PRIMARY KEY (id),
        CONSTRAINT uq_inspection_number UNIQUE (tenant_id, inspection_number),
        CONSTRAINT uq_inspection_site_id UNIQUE (tenant_id, site_id, id),
        ${ORG_FK('inspection', 'plan_id', 'inspection_plan')},
        ${ORG_FK('inspection', 'plan_version_id', 'inspection_plan_version')},
        ${SITE_FK('inspection', 'reinspection_of_id', 'inspection')},
        CONSTRAINT ck_inspection_type CHECK (inspection_type IN ${INSPECTION_TYPES}),
        CONSTRAINT ck_inspection_status CHECK (status IN ('planned', 'in_progress', 'submitted', 'completed', 'cancelled')),
        CONSTRAINT ck_inspection_result CHECK (result IN ('pending', 'passed', 'failed', 'conditional')
          AND first_pass_result IN ('pending', 'passed', 'failed', 'conditional')),
        CONSTRAINT ck_inspection_source CHECK (source_type IN ('manual', 'inventory_receipt', 'production_operation', 'production_order', 'reinspection')),
        CONSTRAINT ck_inspection_sample CHECK (sample_size BETWEEN 1 AND 500 AND acceptance_number >= 0),
        CONSTRAINT ck_inspection_quantity CHECK (lot_quantity IS NULL OR lot_quantity > 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_inspection_source ON ${S}.inspection (tenant_id, source_key, plan_id)
       WHERE source_key IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_inspection_site_status ON ${S}.inspection (tenant_id, site_id, status)`,
    );
    await m.exec(`CREATE INDEX ix_inspection_lot ON ${S}.inspection (lot_id)`);
    await m.exec(`CREATE INDEX ix_inspection_item ON ${S}.inspection (item_id, completed_at)`);
    await m.exec(`CREATE INDEX ix_inspection_order ON ${S}.inspection (production_order_id)`);
    await m.exec(
      `CREATE INDEX ix_inspection_completed ON ${S}.inspection (tenant_id, completed_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.inspection_sample (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, inspection_id uuid NOT NULL,
        sample_no integer NOT NULL, sample_reference varchar(100), result varchar(12) NOT NULL,
        CONSTRAINT pk_inspection_sample PRIMARY KEY (id),
        CONSTRAINT uq_inspection_sample_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_inspection_sample_no UNIQUE (inspection_id, sample_no),
        ${SITE_FK('inspection_sample', 'inspection_id', 'inspection')},
        CONSTRAINT ck_inspection_sample_result CHECK (result IN ('pending', 'pass', 'conditional', 'fail'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.checkpoint_result (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, inspection_id uuid NOT NULL,
        checkpoint_id uuid NOT NULL, sample_id uuid, attempt_no integer NOT NULL, is_current boolean NOT NULL,
        status varchar(20) NOT NULL, outcome varchar(12),
        value ${MEAS}, evaluated_value ${MEAS}, deviation ${MEAS},
        boolean_value boolean, selected_value varchar(100), text_value text,
        criteria jsonb NOT NULL DEFAULT '{}',
        instrument_machine_id uuid, instrument_code varchar(60), calibration_reference varchar(100),
        evidence_document_ids uuid[] NOT NULL DEFAULT '{}', comment text, retest_reason text,
        supersedes_id uuid, recorded_by uuid, recorded_at timestamptz, version integer NOT NULL,
        CONSTRAINT pk_checkpoint_result PRIMARY KEY (id),
        CONSTRAINT uq_checkpoint_result_site_id UNIQUE (tenant_id, site_id, id),
        ${SITE_FK('checkpoint_result', 'inspection_id', 'inspection')},
        ${SITE_FK('checkpoint_result', 'sample_id', 'inspection_sample')},
        ${ORG_FK('checkpoint_result', 'checkpoint_id', 'plan_checkpoint')},
        CONSTRAINT ck_checkpoint_result_status CHECK (status IN ('pending', 'recorded', 'not_applicable')),
        CONSTRAINT ck_checkpoint_result_outcome CHECK (outcome IS NULL OR outcome IN ('pass', 'conditional', 'fail')),
        CONSTRAINT ck_checkpoint_result_recorded CHECK (status <> 'recorded' OR outcome IS NOT NULL),
        CONSTRAINT ck_checkpoint_result_attempt CHECK (attempt_no >= 1)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_checkpoint_result_attempt ON ${S}.checkpoint_result
       (inspection_id, checkpoint_id, COALESCE(sample_id, ${NIL}), attempt_no)`,
    );
    await m.exec(
      `CREATE UNIQUE INDEX uq_checkpoint_result_current ON ${S}.checkpoint_result
       (inspection_id, checkpoint_id, COALESCE(sample_id, ${NIL})) WHERE is_current`,
    );
    await m.exec(`
      CREATE TABLE ${S}.measurement (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, checkpoint_result_id uuid NOT NULL,
        reading_no integer NOT NULL, raw_value varchar(60) NOT NULL, numeric_value ${MEAS}, unit varchar(20),
        measured_at timestamptz NOT NULL, measured_by uuid,
        CONSTRAINT pk_measurement PRIMARY KEY (id),
        CONSTRAINT uq_measurement_reading UNIQUE (checkpoint_result_id, reading_no),
        ${SITE_FK('measurement', 'checkpoint_result_id', 'checkpoint_result')}
      )`);

    // -- defects -----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.non_conformance (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, ncr_number varchar(30) NOT NULL,
        title varchar(300) NOT NULL, description text, source_type varchar(30) NOT NULL,
        inspection_id uuid, item_id uuid, lot_id uuid, production_order_id uuid, operation_code varchar(60),
        machine_id uuid, supplier_code varchar(60), supplier_name varchar(200), purchase_order_reference varchar(60),
        severity varchar(10) NOT NULL, priority smallint NOT NULL, affected_quantity ${QTY}, uom varchar(10),
        department_name varchar(200), owner_employee_id uuid, due_on date, status varchar(30) NOT NULL,
        containment_summary text, root_cause text, root_cause_code_id uuid,
        disposition varchar(30), disposition_quantity ${QTY}, disposition_notes text,
        disposition_status varchar(20) NOT NULL, disposition_by uuid, disposition_at timestamptz,
        requires_capa boolean NOT NULL DEFAULT false, cost_amount ${MONEY}, resolution text,
        verification_notes text, verified_by uuid, verified_at timestamptz, resolved_at timestamptz,
        closed_by uuid, closed_at timestamptz, rejection_reason text, reopen_count integer NOT NULL DEFAULT 0,
        maintenance_reference varchar(60), attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_non_conformance PRIMARY KEY (id),
        CONSTRAINT uq_non_conformance_number UNIQUE (tenant_id, ncr_number),
        CONSTRAINT uq_non_conformance_site_id UNIQUE (tenant_id, site_id, id),
        ${SITE_FK('non_conformance', 'inspection_id', 'inspection')},
        ${ORG_FK('non_conformance', 'root_cause_code_id', 'quality_code')},
        CONSTRAINT ck_non_conformance_severity CHECK (severity IN ${SEVERITY}),
        CONSTRAINT ck_non_conformance_priority CHECK (priority BETWEEN 1 AND 5),
        CONSTRAINT ck_non_conformance_status CHECK (status IN ('draft', 'reported', 'under_review', 'containment_required',
          'under_investigation', 'awaiting_disposition', 'corrective_action_required', 'pending_verification',
          'resolved', 'closed', 'rejected')),
        CONSTRAINT ck_non_conformance_source CHECK (source_type IN ('inspection', 'defect', 'customer_complaint', 'supplier', 'audit', 'production', 'other')),
        CONSTRAINT ck_non_conformance_disposition CHECK (disposition IS NULL OR disposition IN ${DISPOSITIONS}),
        CONSTRAINT ck_non_conformance_disposition_status CHECK (disposition_status IN ('not_decided', 'pending_approval', 'decided')),
        CONSTRAINT ck_non_conformance_cost CHECK (cost_amount IS NULL OR cost_amount >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_non_conformance_site_status ON ${S}.non_conformance (tenant_id, site_id, status)`,
    );
    await m.exec(`CREATE INDEX ix_non_conformance_lot ON ${S}.non_conformance (lot_id)`);
    await m.exec(
      `CREATE INDEX ix_non_conformance_supplier ON ${S}.non_conformance (supplier_code)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.defect (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, defect_number varchar(30) NOT NULL,
        source varchar(20) NOT NULL, inspection_id uuid, checkpoint_result_id uuid, item_id uuid, lot_id uuid,
        production_order_id uuid, operation_code varchar(60), machine_id uuid,
        supplier_code varchar(60), supplier_name varchar(200),
        category_code_id uuid, defect_code_id uuid, location_code_id uuid, location_detail varchar(300),
        severity varchar(10) NOT NULL, title varchar(300) NOT NULL, description text,
        quantity ${QTY} NOT NULL, uom varchar(10), detected_at timestamptz NOT NULL, detected_by uuid,
        detected_by_employee_id uuid, status varchar(20) NOT NULL, disposition varchar(30),
        disposition_quantity ${QTY}, disposition_notes text, dispositioned_by uuid, dispositioned_at timestamptz,
        ncr_id uuid, maintenance_reference varchar(60), cancel_reason text,
        attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_defect PRIMARY KEY (id),
        CONSTRAINT uq_defect_number UNIQUE (tenant_id, defect_number),
        CONSTRAINT uq_defect_site_id UNIQUE (tenant_id, site_id, id),
        ${SITE_FK('defect', 'inspection_id', 'inspection')},
        ${SITE_FK('defect', 'checkpoint_result_id', 'checkpoint_result')},
        ${SITE_FK('defect', 'ncr_id', 'non_conformance')},
        ${ORG_FK('defect', 'category_code_id', 'quality_code')},
        ${ORG_FK('defect', 'defect_code_id', 'quality_code')},
        ${ORG_FK('defect', 'location_code_id', 'quality_code')},
        CONSTRAINT ck_defect_severity CHECK (severity IN ${SEVERITY}),
        CONSTRAINT ck_defect_source CHECK (source IN ('inspection', 'production', 'incoming', 'customer', 'internal_audit', 'supplier', 'other')),
        CONSTRAINT ck_defect_status CHECK (status IN ('open', 'dispositioned', 'closed', 'cancelled')),
        CONSTRAINT ck_defect_disposition CHECK (disposition IS NULL OR disposition IN ${DISPOSITIONS}),
        CONSTRAINT ck_defect_quantity CHECK (quantity > 0 AND (disposition_quantity IS NULL OR disposition_quantity > 0))
      )`);
    await m.exec(`CREATE INDEX ix_defect_site_status ON ${S}.defect (tenant_id, site_id, status)`);
    await m.exec(`CREATE INDEX ix_defect_code ON ${S}.defect (defect_code_id, detected_at)`);
    await m.exec(`CREATE INDEX ix_defect_lot ON ${S}.defect (lot_id)`);
    await m.exec(`CREATE INDEX ix_defect_ncr ON ${S}.defect (ncr_id)`);
    await m.exec(`CREATE INDEX ix_defect_inspection ON ${S}.defect (inspection_id)`);
    await m.exec(`
      CREATE TABLE ${S}.ncr_lot (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, ncr_id uuid NOT NULL,
        lot_id uuid NOT NULL, item_id uuid NOT NULL, lot_number varchar(60) NOT NULL,
        quantity ${QTY}, uom varchar(10), created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_ncr_lot PRIMARY KEY (id),
        CONSTRAINT uq_ncr_lot_lot UNIQUE (ncr_id, lot_id),
        ${SITE_FK('ncr_lot', 'ncr_id', 'non_conformance')},
        CONSTRAINT ck_ncr_lot_quantity CHECK (quantity IS NULL OR quantity > 0)
      )`);
    await m.exec(`CREATE INDEX ix_ncr_lot_lot ON ${S}.ncr_lot (lot_id)`);
    await m.exec(`
      CREATE TABLE ${S}.ncr_action (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, ncr_id uuid NOT NULL,
        action_type varchar(20) NOT NULL, description text NOT NULL, owner_employee_id uuid, due_on date,
        status varchar(20) NOT NULL, result_notes text, completed_by uuid, completed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_ncr_action PRIMARY KEY (id),
        ${SITE_FK('ncr_action', 'ncr_id', 'non_conformance')},
        CONSTRAINT ck_ncr_action_type CHECK (action_type IN ('containment', 'correction')),
        CONSTRAINT ck_ncr_action_status CHECK (status IN ('open', 'done', 'cancelled'))
      )`);
    await m.exec(`CREATE INDEX ix_ncr_action_ncr ON ${S}.ncr_action (ncr_id)`);

    // -- CAPA --------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.capa (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, capa_number varchar(30) NOT NULL,
        capa_type varchar(20) NOT NULL, source varchar(20) NOT NULL, title varchar(300) NOT NULL,
        problem_statement text, priority smallint NOT NULL, owner_employee_id uuid, item_id uuid,
        supplier_code varchar(60), machine_id uuid, defect_code_id uuid, trigger_key varchar(200),
        status varchar(30) NOT NULL, investigation_due_on date, implementation_due_on date,
        verification_due_on date, effectiveness_criteria text, closed_by uuid, closed_at timestamptz,
        reopen_count integer NOT NULL DEFAULT 0, cancel_reason text, attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_capa PRIMARY KEY (id),
        CONSTRAINT uq_capa_number UNIQUE (tenant_id, capa_number),
        CONSTRAINT uq_capa_site_id UNIQUE (tenant_id, site_id, id),
        ${ORG_FK('capa', 'defect_code_id', 'quality_code')},
        CONSTRAINT ck_capa_type CHECK (capa_type IN ('corrective', 'preventive')),
        CONSTRAINT ck_capa_source CHECK (source IN ('ncr', 'trend', 'audit', 'customer', 'risk', 'other')),
        CONSTRAINT ck_capa_priority CHECK (priority BETWEEN 1 AND 5),
        CONSTRAINT ck_capa_status CHECK (status IN ('draft', 'open', 'investigating', 'actions_in_progress',
          'pending_verification', 'closed', 'cancelled'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_capa_trigger ON ${S}.capa (tenant_id, trigger_key)
       WHERE trigger_key IS NOT NULL AND status NOT IN ('closed', 'cancelled')`,
    );
    await m.exec(`CREATE INDEX ix_capa_site_status ON ${S}.capa (tenant_id, site_id, status)`);
    await m.exec(`
      CREATE TABLE ${S}.capa_link (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, capa_id uuid NOT NULL,
        ncr_id uuid NOT NULL, created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_capa_link PRIMARY KEY (id),
        CONSTRAINT uq_capa_link UNIQUE (capa_id, ncr_id),
        ${SITE_FK('capa_link', 'capa_id', 'capa')},
        ${SITE_FK('capa_link', 'ncr_id', 'non_conformance')}
      )`);
    await m.exec(`CREATE INDEX ix_capa_link_ncr ON ${S}.capa_link (ncr_id)`);
    await m.exec(`
      CREATE TABLE ${S}.capa_action (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, capa_id uuid NOT NULL,
        action_type varchar(20) NOT NULL, description text NOT NULL, owner_employee_id uuid, due_on date,
        status varchar(20) NOT NULL, progress_percent smallint NOT NULL DEFAULT 0, completion_notes text,
        evidence_document_ids uuid[] NOT NULL DEFAULT '{}', completed_by uuid, completed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_capa_action PRIMARY KEY (id),
        ${SITE_FK('capa_action', 'capa_id', 'capa')},
        CONSTRAINT ck_capa_action_type CHECK (action_type IN ('containment', 'correction', 'corrective', 'preventive')),
        CONSTRAINT ck_capa_action_status CHECK (status IN ('open', 'in_progress', 'done', 'cancelled')),
        CONSTRAINT ck_capa_action_progress CHECK (progress_percent BETWEEN 0 AND 100)
      )`);
    await m.exec(`CREATE INDEX ix_capa_action_capa ON ${S}.capa_action (capa_id)`);
    await m.exec(`
      CREATE TABLE ${S}.root_cause_analysis (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, ncr_id uuid, capa_id uuid,
        method varchar(40) NOT NULL, problem_statement text, analysis jsonb NOT NULL DEFAULT '{}',
        root_cause text, root_cause_code_id uuid, contributing_factors text, status varchar(20) NOT NULL,
        completed_by uuid, completed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_root_cause_analysis PRIMARY KEY (id),
        ${SITE_FK('root_cause_analysis', 'ncr_id', 'non_conformance')},
        ${SITE_FK('root_cause_analysis', 'capa_id', 'capa')},
        ${ORG_FK('root_cause_analysis', 'root_cause_code_id', 'quality_code')},
        CONSTRAINT ck_root_cause_analysis_subject CHECK (ncr_id IS NOT NULL OR capa_id IS NOT NULL),
        CONSTRAINT ck_root_cause_analysis_status CHECK (status IN ('draft', 'completed'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.effectiveness_check (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, capa_id uuid NOT NULL,
        check_no integer NOT NULL, method varchar(200), criteria text, result varchar(30) NOT NULL,
        evidence text NOT NULL, data jsonb NOT NULL DEFAULT '{}', verified_by uuid NOT NULL,
        verified_at timestamptz NOT NULL,
        CONSTRAINT pk_effectiveness_check PRIMARY KEY (id),
        CONSTRAINT uq_effectiveness_check_no UNIQUE (capa_id, check_no),
        ${SITE_FK('effectiveness_check', 'capa_id', 'capa')},
        CONSTRAINT ck_effectiveness_check_result CHECK (result IN ('effective', 'partially_effective', 'not_effective'))
      )`);

    // -- batch quality and approvals ---------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.batch_quality (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, lot_id uuid NOT NULL,
        item_id uuid NOT NULL, lot_number varchar(60) NOT NULL, quality_status varchar(30) NOT NULL,
        status_reason text, plan_missing boolean NOT NULL DEFAULT false, last_inspection_id uuid,
        last_decision_id uuid, inventory_status varchar(20), sync_status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_batch_quality PRIMARY KEY (id),
        CONSTRAINT uq_batch_quality_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_batch_quality_lot UNIQUE (tenant_id, site_id, lot_id),
        CONSTRAINT ck_batch_quality_status CHECK (quality_status IN ${BATCH_STATUSES}),
        CONSTRAINT ck_batch_quality_inventory CHECK (inventory_status IS NULL OR inventory_status IN ${STOCK_STATUSES}),
        CONSTRAINT ck_batch_quality_sync CHECK (sync_status IN ('in_sync', 'pending', 'failed', 'diverged'))
      )`);
    await m.exec(
      `CREATE INDEX ix_batch_quality_status ON ${S}.batch_quality (tenant_id, site_id, quality_status)`,
    );
    await m.exec(`CREATE INDEX ix_batch_quality_lot ON ${S}.batch_quality (lot_id)`);
    await m.exec(`
      CREATE TABLE ${S}.approval_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_number varchar(30) NOT NULL,
        subject_type varchar(30) NOT NULL, subject_id uuid NOT NULL, lot_id uuid, summary varchar(500) NOT NULL,
        payload jsonb NOT NULL DEFAULT '{}', required_levels smallint NOT NULL, current_level smallint NOT NULL,
        status varchar(20) NOT NULL, assigned_to_user_id uuid, requested_by uuid NOT NULL,
        requested_at timestamptz NOT NULL, completed_at timestamptz, inspection_id uuid, version integer NOT NULL,
        CONSTRAINT pk_approval_request PRIMARY KEY (id),
        CONSTRAINT uq_approval_request_number UNIQUE (tenant_id, request_number),
        CONSTRAINT uq_approval_request_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT ck_approval_request_subject CHECK (subject_type IN ('batch_release', 'batch_reject', 'batch_rework', 'deviation', 'ncr_disposition')),
        CONSTRAINT ck_approval_request_levels CHECK (required_levels BETWEEN 1 AND 3 AND current_level BETWEEN 0 AND required_levels),
        CONSTRAINT ck_approval_request_status CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'cancelled'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_request_open ON ${S}.approval_request (tenant_id, subject_type, subject_id)
       WHERE status = 'pending'`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_request_status ON ${S}.approval_request (tenant_id, site_id, status)`,
    );
    await m.exec(`CREATE INDEX ix_approval_request_lot ON ${S}.approval_request (lot_id)`);
    await m.exec(`
      CREATE TABLE ${S}.approval_decision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_id uuid NOT NULL,
        level smallint NOT NULL, decision varchar(20) NOT NULL, decided_by uuid NOT NULL, on_behalf_of uuid,
        comments text, decided_at timestamptz NOT NULL,
        CONSTRAINT pk_approval_decision PRIMARY KEY (id),
        ${SITE_FK('approval_decision', 'request_id', 'approval_request')},
        CONSTRAINT ck_approval_decision_kind CHECK (decision IN ('approved', 'rejected', 'changes_requested'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_decision_level ON ${S}.approval_decision (request_id, level)
       WHERE decision = 'approved'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.batch_decision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, batch_id uuid NOT NULL,
        lot_id uuid NOT NULL, decision varchar(30) NOT NULL, from_status varchar(30), to_status varchar(30) NOT NULL,
        reason text NOT NULL, inspection_id uuid, ncr_id uuid, approval_request_id uuid,
        decided_by uuid NOT NULL, decided_at timestamptz NOT NULL, inventory_target varchar(20),
        instruction_status varchar(20) NOT NULL, instruction_attempts integer NOT NULL DEFAULT 0,
        instruction_sent_at timestamptz, instruction_completed_at timestamptz,
        instruction_error_code varchar(60), instruction_error text,
        inventory_movement_ids uuid[] NOT NULL DEFAULT '{}', version integer NOT NULL,
        CONSTRAINT pk_batch_decision PRIMARY KEY (id),
        ${SITE_FK('batch_decision', 'batch_id', 'batch_quality')},
        ${SITE_FK('batch_decision', 'approval_request_id', 'approval_request')},
        CONSTRAINT ck_batch_decision_kind CHECK (decision IN ('awaiting_inspection', 'hold', 'quarantine', 'accept',
          'release', 'conditional_accept', 'rework', 'reject')),
        CONSTRAINT ck_batch_decision_to CHECK (to_status IN ${BATCH_STATUSES}),
        CONSTRAINT ck_batch_decision_target CHECK (inventory_target IS NULL OR inventory_target IN ${STOCK_STATUSES}),
        CONSTRAINT ck_batch_decision_instruction CHECK (instruction_status IN ('not_required', 'pending', 'applied',
          'rejected', 'failed', 'superseded'))
      )`);
    await m.exec(
      `CREATE INDEX ix_batch_decision_batch ON ${S}.batch_decision (batch_id, decided_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_batch_decision_pending ON ${S}.batch_decision (instruction_sent_at)
       WHERE instruction_status = 'pending'`,
    );

    // -- RLS and grants -----------------------------------------------------------------------
    const projections = [
      'site_ref',
      'item_ref',
      'machine_ref',
      'employee_ref',
      'production_order_ref',
      'lot_ref',
    ];
    const orgTables = [
      'number_sequence',
      'checkpoint_type',
      'quality_code',
      'checkpoint_template',
      'approval_delegation',
      'inspection_plan',
      'inspection_plan_version',
      'plan_checkpoint',
      'plan_assignment',
    ];
    const plantTables = [
      'inspection',
      'inspection_sample',
      'checkpoint_result',
      'measurement',
      'non_conformance',
      'defect',
      'ncr_lot',
      'ncr_action',
      'capa',
      'capa_link',
      'capa_action',
      'root_cause_analysis',
      'effectiveness_check',
      'batch_quality',
      'approval_request',
      'approval_decision',
      'batch_decision',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.enableTenantRls(`${S}.quality_policy`);
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    const appendOnly = ['measurement', 'effectiveness_check', 'approval_decision'];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...orgTables,
        'quality_policy',
        ...plantTables.filter((t) => !appendOnly.includes(t)),
      ]),
      appendOnly: q(appendOnly),
    });
    // Draft plan content and configuration links are removed by audited commands.
    await m.exec(
      `GRANT DELETE ON ${q(['plan_checkpoint', 'plan_assignment']).join(', ')} TO ${m.appRole}`,
    );
  },
};
