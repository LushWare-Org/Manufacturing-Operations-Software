/**
 * maintenance-service schema (docs/DEV_SECTIONS/F-maintenance-management.md §5).
 *
 * - Projections of plants, machines, meters, employees, items and production orders.
 * - Configuration: policy, work order types, failure codes, labour rates, teams, procedures.
 * - Preventive: plans, plan parts, one schedule per plan × machine, occurrences (one per due
 *   date / meter value, generated exactly once).
 * - Work orders with tasks/checklists, findings, comments and replaced components.
 * - Defects, breakdowns with milestone history, root cause analyses and corrective actions.
 * - Technician assignments (workforce projection + acceptance/arrival) and labour entries.
 * - Spare-part requirements and projections of inventory reservations and movements.
 * - Downtime events with non-overlapping intervals; cost estimates and cost entries.
 *
 * The database enforces what it can: composite keys keep plant rows inside their organization
 * and plant, occurrences and material transactions are unique by their natural keys, downtime
 * intervals of one event never overlap and only one is open, breakdown milestones are ordered,
 * and history tables are append-only for the application role.
 */
import type { Migration } from '@mom/service-kit';

const S = 'maintenance';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';
const MONEY = 'numeric(20,6)';
const METER = 'numeric(18,4)';
const ACTIVE = (t: string) => `CONSTRAINT ck_${t}_status CHECK (status IN ('active', 'inactive'))`;
const WO_STATUSES = `('draft', 'submitted', 'approved', 'planned', 'scheduled', 'assigned', 'in_progress',
  'on_hold', 'awaiting_parts', 'awaiting_inspection', 'completed', 'closed', 'cancelled')`;
const CATEGORIES = `('preventive', 'corrective', 'breakdown', 'inspection', 'calibration', 'improvement', 'other')`;
const PHASES = `('waiting_technician', 'diagnosis', 'repair', 'waiting_parts', 'inspection_testing',
  'planned_maintenance', 'other')`;
const SITE_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, site_id, ${col}) REFERENCES ${S}.${target} (tenant_id, site_id, id)`;

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.extendAuditRecord();
    await m.exec('CREATE EXTENSION IF NOT EXISTS btree_gist');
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
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        machine_code varchar(40) NOT NULL, name varchar(200) NOT NULL, category_id uuid NOT NULL,
        work_center_id uuid, production_line_id uuid, location_id uuid,
        lifecycle_status varchar(30) NOT NULL, version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_ref PRIMARY KEY (id),
        CONSTRAINT uq_machine_ref_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_machine_ref_site_id UNIQUE (tenant_id, site_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_machine_ref_site ON ${S}.machine_ref (tenant_id, site_id)`);
    await m.exec(`
      CREATE TABLE ${S}.employee_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        employee_number varchar(40) NOT NULL, display_name varchar(200) NOT NULL,
        employment_status varchar(20) NOT NULL, primary_site_id uuid NOT NULL,
        site_ids uuid[] NOT NULL DEFAULT '{}', category_kind varchar(30), user_id uuid,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_ref PRIMARY KEY (id),
        CONSTRAINT uq_employee_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_employee_ref_user ON ${S}.employee_ref (user_id)`);
    await m.exec(`
      CREATE TABLE ${S}.item_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, item_type varchar(20) NOT NULL,
        base_uom varchar(10) NOT NULL, status varchar(20) NOT NULL,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_ref PRIMARY KEY (id),
        CONSTRAINT uq_item_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.meter_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid NOT NULL,
        meter_code varchar(40), meter_type varchar(30), unit varchar(20),
        value ${METER}, lifetime_value ${METER} NOT NULL, last_reading_at timestamptz NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_meter_ref PRIMARY KEY (id),
        CONSTRAINT uq_meter_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_meter_ref_machine ON ${S}.meter_ref (machine_id)`);
    await m.exec(`
      CREATE TABLE ${S}.production_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        order_number varchar(40) NOT NULL, item_id uuid NOT NULL, uom varchar(10) NOT NULL,
        status varchar(20) NOT NULL, finished_good_quantity ${QTY} NOT NULL, actual_end_at timestamptz,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_production_order_ref PRIMARY KEY (id),
        CONSTRAINT uq_production_order_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);

    // -- configuration -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, sequence_key varchar(40) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.maintenance_policy (
        tenant_id uuid NOT NULL,
        currency_code varchar(3) NOT NULL DEFAULT 'USD',
        auto_downtime_on_breakdown boolean NOT NULL DEFAULT true,
        auto_work_order_on_breakdown boolean NOT NULL DEFAULT true,
        auto_await_parts boolean NOT NULL DEFAULT true,
        repeat_failure_window_days integer NOT NULL DEFAULT 30,
        response_target_minutes jsonb NOT NULL DEFAULT '{}',
        pm_horizon_days integer NOT NULL DEFAULT 30,
        default_breakdown_type_id uuid,
        version integer NOT NULL, updated_at timestamptz NOT NULL, updated_by uuid,
        CONSTRAINT pk_maintenance_policy PRIMARY KEY (tenant_id),
        CONSTRAINT ck_maintenance_policy_days CHECK (repeat_failure_window_days BETWEEN 1 AND 365
          AND pm_horizon_days BETWEEN 1 AND 365)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_order_type (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, category varchar(20) NOT NULL,
        requires_approval boolean NOT NULL, requires_inspection boolean NOT NULL,
        default_priority smallint NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_work_order_type PRIMARY KEY (id),
        CONSTRAINT uq_work_order_type_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_work_order_type_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_work_order_type_category CHECK (category IN ${CATEGORIES}),
        CONSTRAINT ck_work_order_type_priority CHECK (default_priority BETWEEN 1 AND 5),
        ${ACTIVE('work_order_type')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.failure_code (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code_type varchar(20) NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        description text, parent_id uuid, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_failure_code PRIMARY KEY (id),
        CONSTRAINT uq_failure_code_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_failure_code_code UNIQUE (tenant_id, code_type, code),
        CONSTRAINT fk_failure_code_parent FOREIGN KEY (tenant_id, parent_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT ck_failure_code_type CHECK (code_type IN ('category', 'problem', 'cause', 'remedy')),
        CONSTRAINT ck_failure_code_parent CHECK (parent_id IS NULL OR parent_id <> id),
        ${ACTIVE('failure_code')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.labor_rate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, employee_id uuid,
        name varchar(200) NOT NULL, hourly_rate ${MONEY} NOT NULL, currency_code varchar(3) NOT NULL,
        valid_from date NOT NULL, valid_to date, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_labor_rate PRIMARY KEY (id),
        CONSTRAINT ck_labor_rate_rate CHECK (hourly_rate >= 0),
        CONSTRAINT ck_labor_rate_dates CHECK (valid_to IS NULL OR valid_to >= valid_from),
        ${ACTIVE('labor_rate')}
      )`);
    await m.exec(
      `CREATE INDEX ix_labor_rate_scope ON ${S}.labor_rate (tenant_id, employee_id, site_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.maintenance_team (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, supervisor_employee_id uuid,
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_maintenance_team PRIMARY KEY (id),
        CONSTRAINT uq_maintenance_team_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_maintenance_team_code UNIQUE (tenant_id, site_id, code),
        ${ACTIVE('maintenance_team')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.maintenance_team_member (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        team_id uuid NOT NULL, employee_id uuid NOT NULL,
        created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_maintenance_team_member PRIMARY KEY (id),
        CONSTRAINT uq_maintenance_team_member UNIQUE (team_id, employee_id),
        ${SITE_FK('maintenance_team_member', 'team_id', 'maintenance_team')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.maintenance_procedure (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, description text,
        revision integer NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_maintenance_procedure PRIMARY KEY (id),
        CONSTRAINT uq_maintenance_procedure_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_maintenance_procedure_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_maintenance_procedure_status CHECK (status IN ('draft', 'active', 'retired'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.procedure_step (
        id uuid NOT NULL, tenant_id uuid NOT NULL, procedure_id uuid NOT NULL,
        step_no integer NOT NULL, instruction text NOT NULL, step_type varchar(20) NOT NULL,
        expected_value varchar(200), unit varchar(20), min_value ${QTY}, max_value ${QTY},
        is_mandatory boolean NOT NULL, estimated_minutes integer,
        CONSTRAINT pk_procedure_step PRIMARY KEY (id),
        CONSTRAINT uq_procedure_step_no UNIQUE (procedure_id, step_no),
        CONSTRAINT fk_procedure_step_procedure FOREIGN KEY (tenant_id, procedure_id)
          REFERENCES ${S}.maintenance_procedure (tenant_id, id),
        CONSTRAINT ck_procedure_step_type CHECK (step_type IN ('action', 'check', 'measurement')),
        CONSTRAINT ck_procedure_step_limits CHECK (min_value IS NULL OR max_value IS NULL OR max_value >= min_value)
      )`);

    // -- preventive ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.pm_plan (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        plan_number varchar(40) NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        description text, work_order_type_id uuid NOT NULL, priority smallint NOT NULL,
        procedure_id uuid, estimated_minutes integer, required_skills jsonb NOT NULL DEFAULT '[]',
        requires_shutdown boolean NOT NULL, planned_downtime_minutes integer,
        status varchar(20) NOT NULL, attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_pm_plan PRIMARY KEY (id),
        CONSTRAINT uq_pm_plan_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_pm_plan_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_pm_plan_number UNIQUE (tenant_id, plan_number),
        CONSTRAINT fk_pm_plan_type FOREIGN KEY (tenant_id, work_order_type_id) REFERENCES ${S}.work_order_type (tenant_id, id),
        CONSTRAINT fk_pm_plan_procedure FOREIGN KEY (tenant_id, procedure_id) REFERENCES ${S}.maintenance_procedure (tenant_id, id),
        CONSTRAINT ck_pm_plan_priority CHECK (priority BETWEEN 1 AND 5),
        CONSTRAINT ck_pm_plan_status CHECK (status IN ('draft', 'active', 'suspended', 'retired'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.pm_plan_part (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, plan_id uuid NOT NULL,
        item_id uuid NOT NULL, quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL, notes text,
        CONSTRAINT pk_pm_plan_part PRIMARY KEY (id),
        CONSTRAINT uq_pm_plan_part_item UNIQUE (plan_id, item_id),
        ${SITE_FK('pm_plan_part', 'plan_id', 'pm_plan')},
        CONSTRAINT fk_pm_plan_part_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_pm_plan_part_quantity CHECK (quantity > 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.pm_schedule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        plan_id uuid NOT NULL, machine_id uuid NOT NULL, trigger_type varchar(20) NOT NULL,
        frequency varchar(20), interval_count integer, start_on date, basis varchar(10) NOT NULL,
        meter_id uuid, meter_interval ${METER}, meter_tolerance ${METER}, meter_lead ${METER},
        tolerance_before_days integer NOT NULL, tolerance_after_days integer NOT NULL,
        lead_days integer NOT NULL, last_completed_at timestamptz, last_completed_meter ${METER},
        last_due_on date, last_sequence_no integer NOT NULL DEFAULT 0, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_pm_schedule PRIMARY KEY (id),
        CONSTRAINT uq_pm_schedule_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_pm_schedule_plan_machine UNIQUE (plan_id, machine_id),
        ${SITE_FK('pm_schedule', 'plan_id', 'pm_plan')},
        ${SITE_FK('pm_schedule', 'machine_id', 'machine_ref')},
        CONSTRAINT ck_pm_schedule_trigger CHECK (trigger_type IN ('calendar', 'meter', 'calendar_or_meter')),
        CONSTRAINT ck_pm_schedule_frequency CHECK (frequency IS NULL OR frequency IN
          ('daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'days')),
        CONSTRAINT ck_pm_schedule_basis CHECK (basis IN ('fixed', 'floating')),
        CONSTRAINT ck_pm_schedule_calendar CHECK (trigger_type = 'meter'
          OR (frequency IS NOT NULL AND interval_count >= 1 AND start_on IS NOT NULL)),
        CONSTRAINT ck_pm_schedule_meter CHECK (trigger_type = 'calendar'
          OR (meter_id IS NOT NULL AND meter_interval > 0)),
        CONSTRAINT ck_pm_schedule_days CHECK (tolerance_before_days >= 0 AND tolerance_after_days >= 0 AND lead_days >= 0),
        CONSTRAINT ck_pm_schedule_status CHECK (status IN ('active', 'suspended'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.pm_occurrence (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        schedule_id uuid NOT NULL, plan_id uuid NOT NULL, machine_id uuid NOT NULL,
        sequence_no integer NOT NULL, due_on date, due_meter ${METER},
        window_start date NOT NULL, window_end date NOT NULL, trigger_reason varchar(20) NOT NULL,
        status varchar(20) NOT NULL, is_overdue boolean NOT NULL DEFAULT false, overdue_at timestamptz,
        work_order_id uuid, generated_at timestamptz NOT NULL, completed_at timestamptz,
        completed_meter ${METER}, compliance varchar(10), version integer NOT NULL,
        CONSTRAINT pk_pm_occurrence PRIMARY KEY (id),
        CONSTRAINT uq_pm_occurrence_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_pm_occurrence_sequence UNIQUE (schedule_id, sequence_no),
        ${SITE_FK('pm_occurrence', 'schedule_id', 'pm_schedule')},
        CONSTRAINT ck_pm_occurrence_window CHECK (window_end >= window_start),
        CONSTRAINT ck_pm_occurrence_trigger CHECK (trigger_reason IN ('calendar', 'meter', 'manual')),
        CONSTRAINT ck_pm_occurrence_status CHECK (status IN ('open', 'completed', 'missed', 'skipped', 'cancelled')),
        CONSTRAINT ck_pm_occurrence_compliance CHECK (compliance IS NULL OR compliance IN ('on_time', 'early', 'late'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_pm_occurrence_open ON ${S}.pm_occurrence (schedule_id) WHERE status = 'open'`,
    );
    await m.exec(
      `CREATE INDEX ix_pm_occurrence_status ON ${S}.pm_occurrence (tenant_id, status, window_end)`,
    );
    await m.exec(
      `CREATE INDEX ix_pm_occurrence_machine ON ${S}.pm_occurrence (machine_id, window_end)`,
    );

    // -- defects and breakdowns ---------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.breakdown (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        breakdown_number varchar(40) NOT NULL, machine_id uuid NOT NULL, title varchar(300) NOT NULL,
        symptoms text, description text, severity varchar(10) NOT NULL, operational_impact varchar(20) NOT NULL,
        category_code_id uuid, problem_code_id uuid, cause_code_id uuid,
        occurred_at timestamptz NOT NULL, detected_at timestamptz NOT NULL, reported_at timestamptz NOT NULL,
        production_interrupted_at timestamptz, response_at timestamptz, repair_started_at timestamptz,
        restored_at timestamptz, verified_at timestamptz, verified_by uuid, verification_notes text,
        returned_to_operation_at timestamptz, immediate_actions text, resolution text,
        affected_orders jsonb NOT NULL DEFAULT '[]', source varchar(20) NOT NULL, reported_by uuid,
        is_repeat boolean NOT NULL DEFAULT false, previous_breakdown_id uuid,
        status varchar(20) NOT NULL, cancel_reason text, attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_breakdown PRIMARY KEY (id),
        CONSTRAINT uq_breakdown_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_breakdown_number UNIQUE (tenant_id, breakdown_number),
        ${SITE_FK('breakdown', 'machine_id', 'machine_ref')},
        CONSTRAINT fk_breakdown_category FOREIGN KEY (tenant_id, category_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_breakdown_problem FOREIGN KEY (tenant_id, problem_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_breakdown_cause FOREIGN KEY (tenant_id, cause_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_breakdown_previous FOREIGN KEY (tenant_id, site_id, previous_breakdown_id)
          REFERENCES ${S}.breakdown (tenant_id, site_id, id),
        CONSTRAINT ck_breakdown_detection CHECK (occurred_at <= detected_at AND detected_at <= reported_at),
        CONSTRAINT ck_breakdown_repair CHECK (repair_started_at IS NULL OR repair_started_at >= occurred_at),
        CONSTRAINT ck_breakdown_restored CHECK (restored_at IS NULL OR (restored_at >= occurred_at
          AND (repair_started_at IS NULL OR restored_at >= repair_started_at))),
        CONSTRAINT ck_breakdown_returned CHECK (returned_to_operation_at IS NULL
          OR (restored_at IS NOT NULL AND returned_to_operation_at >= restored_at)),
        CONSTRAINT ck_breakdown_response CHECK (response_at IS NULL OR response_at >= occurred_at),
        CONSTRAINT ck_breakdown_severity CHECK (severity IN ('minor', 'major', 'critical')),
        CONSTRAINT ck_breakdown_impact CHECK (operational_impact IN ('none', 'reduced_capacity', 'quality_risk',
          'machine_stopped', 'line_stopped', 'safety_risk')),
        CONSTRAINT ck_breakdown_source CHECK (source IN ('operator', 'technician', 'supervisor', 'system', 'integration')),
        CONSTRAINT ck_breakdown_status CHECK (status IN ('reported', 'in_progress', 'restored', 'resolved', 'closed', 'cancelled'))
      )`);
    await m.exec(`CREATE INDEX ix_breakdown_machine ON ${S}.breakdown (machine_id, occurred_at)`);
    await m.exec(`CREATE INDEX ix_breakdown_status ON ${S}.breakdown (tenant_id, site_id, status)`);
    await m.exec(`
      CREATE TABLE ${S}.breakdown_event (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, breakdown_id uuid NOT NULL,
        event_type varchar(30) NOT NULL, milestone varchar(40), occurred_at timestamptz NOT NULL,
        notes text, details jsonb NOT NULL DEFAULT '{}', recorded_by uuid, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_breakdown_event PRIMARY KEY (id),
        ${SITE_FK('breakdown_event', 'breakdown_id', 'breakdown')},
        CONSTRAINT ck_breakdown_event_type CHECK (event_type IN ('reported', 'milestone', 'note', 'status',
          'correction', 'work_order_linked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_breakdown_event_breakdown ON ${S}.breakdown_event (breakdown_id, occurred_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.defect (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        defect_number varchar(40) NOT NULL, machine_id uuid NOT NULL, title varchar(300) NOT NULL,
        description text, observations text, suspected_cause text, severity varchar(10) NOT NULL,
        operational_impact varchar(20) NOT NULL, category_code_id uuid, problem_code_id uuid,
        detected_at timestamptz NOT NULL, reported_by uuid, source varchar(20) NOT NULL,
        status varchar(20) NOT NULL, work_order_id uuid, decision_note text, ${AUDIT},
        CONSTRAINT pk_defect PRIMARY KEY (id),
        CONSTRAINT uq_defect_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_defect_number UNIQUE (tenant_id, defect_number),
        ${SITE_FK('defect', 'machine_id', 'machine_ref')},
        CONSTRAINT fk_defect_category FOREIGN KEY (tenant_id, category_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_defect_problem FOREIGN KEY (tenant_id, problem_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT ck_defect_severity CHECK (severity IN ('low', 'medium', 'high', 'critical')),
        CONSTRAINT ck_defect_status CHECK (status IN ('open', 'work_order_created', 'deferred', 'rejected', 'resolved'))
      )`);
    await m.exec(`CREATE INDEX ix_defect_machine ON ${S}.defect (machine_id, detected_at)`);

    // -- work orders --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.work_order (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        wo_number varchar(40) NOT NULL, work_order_type_id uuid NOT NULL, category varchar(20) NOT NULL,
        title varchar(300) NOT NULL, description text, instructions text, machine_id uuid NOT NULL,
        priority smallint NOT NULL, status varchar(30) NOT NULL, status_before_hold varchar(30),
        source_type varchar(20) NOT NULL, breakdown_id uuid, defect_id uuid, pm_occurrence_id uuid, team_id uuid,
        requested_by uuid, requested_at timestamptz NOT NULL, submitted_by uuid, submitted_at timestamptz,
        approved_by uuid, approved_at timestamptz, planned_start_at timestamptz, planned_end_at timestamptz,
        estimated_minutes integer, required_skills jsonb NOT NULL DEFAULT '[]', requires_shutdown boolean NOT NULL,
        requires_approval boolean NOT NULL, requires_inspection boolean NOT NULL,
        material_status varchar(20) NOT NULL DEFAULT 'none',
        actual_start_at timestamptz, actual_end_at timestamptz, completed_by uuid, completed_at timestamptz,
        completion_notes text, unresolved_issues text, problem_code_id uuid, cause_code_id uuid, remedy_code_id uuid,
        inspected_by uuid, inspected_at timestamptz, inspection_notes text, closed_by uuid, closed_at timestamptz,
        cancel_reason text, hold_reason text, reopen_count integer NOT NULL DEFAULT 0,
        attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_work_order PRIMARY KEY (id),
        CONSTRAINT uq_work_order_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_work_order_number UNIQUE (tenant_id, wo_number),
        ${SITE_FK('work_order', 'machine_id', 'machine_ref')},
        ${SITE_FK('work_order', 'breakdown_id', 'breakdown')},
        ${SITE_FK('work_order', 'defect_id', 'defect')},
        ${SITE_FK('work_order', 'pm_occurrence_id', 'pm_occurrence')},
        ${SITE_FK('work_order', 'team_id', 'maintenance_team')},
        CONSTRAINT fk_work_order_type FOREIGN KEY (tenant_id, work_order_type_id) REFERENCES ${S}.work_order_type (tenant_id, id),
        CONSTRAINT fk_work_order_problem FOREIGN KEY (tenant_id, problem_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_work_order_cause FOREIGN KEY (tenant_id, cause_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT fk_work_order_remedy FOREIGN KEY (tenant_id, remedy_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT ck_work_order_priority CHECK (priority BETWEEN 1 AND 5),
        CONSTRAINT ck_work_order_status CHECK (status IN ${WO_STATUSES}),
        CONSTRAINT ck_work_order_status_before CHECK (status_before_hold IS NULL OR status_before_hold IN ${WO_STATUSES}),
        CONSTRAINT ck_work_order_category CHECK (category IN ${CATEGORIES}),
        CONSTRAINT ck_work_order_source CHECK (source_type IN ('manual', 'breakdown', 'defect', 'preventive', 'inspection', 'system')),
        CONSTRAINT ck_work_order_material CHECK (material_status IN ('none', 'pending', 'shortage', 'reserved', 'issued')),
        CONSTRAINT ck_work_order_planned CHECK (planned_end_at IS NULL OR planned_start_at IS NULL OR planned_end_at >= planned_start_at),
        CONSTRAINT ck_work_order_actual CHECK (actual_end_at IS NULL OR actual_start_at IS NULL OR actual_end_at >= actual_start_at)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_work_order_occurrence ON ${S}.work_order (pm_occurrence_id) WHERE pm_occurrence_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_work_order_status ON ${S}.work_order (tenant_id, site_id, status)`,
    );
    await m.exec(`CREATE INDEX ix_work_order_machine ON ${S}.work_order (machine_id, created_at)`);
    await m.exec(`CREATE INDEX ix_work_order_breakdown ON ${S}.work_order (breakdown_id)`);
    await m.exec(
      `CREATE INDEX ix_work_order_overdue ON ${S}.work_order (site_id, planned_end_at)
         WHERE status NOT IN ('completed', 'closed', 'cancelled')`,
    );
    await m.exec(`
      ALTER TABLE ${S}.pm_occurrence ADD CONSTRAINT fk_pm_occurrence_work_order
        FOREIGN KEY (tenant_id, site_id, work_order_id) REFERENCES ${S}.work_order (tenant_id, site_id, id)`);
    await m.exec(`
      ALTER TABLE ${S}.defect ADD CONSTRAINT fk_defect_work_order
        FOREIGN KEY (tenant_id, site_id, work_order_id) REFERENCES ${S}.work_order (tenant_id, site_id, id)`);
    await m.exec(`
      CREATE TABLE ${S}.work_order_task (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        seq integer NOT NULL, description text NOT NULL, task_type varchar(20) NOT NULL,
        expected_value varchar(200), unit varchar(20), min_value ${QTY}, max_value ${QTY},
        is_mandatory boolean NOT NULL, estimated_minutes integer, procedure_step_id uuid,
        status varchar(20) NOT NULL, result varchar(10), measured_value ${QTY}, result_notes text,
        completed_by uuid, completed_at timestamptz, version integer NOT NULL,
        CONSTRAINT pk_work_order_task PRIMARY KEY (id),
        CONSTRAINT uq_work_order_task_seq UNIQUE (work_order_id, seq),
        ${SITE_FK('work_order_task', 'work_order_id', 'work_order')},
        CONSTRAINT ck_work_order_task_type CHECK (task_type IN ('action', 'check', 'measurement')),
        CONSTRAINT ck_work_order_task_status CHECK (status IN ('pending', 'done', 'skipped', 'not_applicable')),
        CONSTRAINT ck_work_order_task_result CHECK (result IS NULL OR result IN ('pass', 'fail'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_order_finding (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        finding_type varchar(20) NOT NULL, description text NOT NULL, severity varchar(10),
        failure_code_id uuid, component varchar(200), recorded_by uuid, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_work_order_finding PRIMARY KEY (id),
        ${SITE_FK('work_order_finding', 'work_order_id', 'work_order')},
        CONSTRAINT fk_work_order_finding_code FOREIGN KEY (tenant_id, failure_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT ck_work_order_finding_type CHECK (finding_type IN ('observation', 'defect', 'measurement', 'recommendation', 'cause')),
        CONSTRAINT ck_work_order_finding_severity CHECK (severity IS NULL OR severity IN ('low', 'medium', 'high', 'critical'))
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_finding_wo ON ${S}.work_order_finding (work_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.work_order_comment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        body text NOT NULL, created_by uuid, created_at timestamptz NOT NULL,
        CONSTRAINT pk_work_order_comment PRIMARY KEY (id),
        ${SITE_FK('work_order_comment', 'work_order_id', 'work_order')}
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_comment_wo ON ${S}.work_order_comment (work_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.work_order_component_replacement (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        component varchar(200) NOT NULL, removed_item_id uuid, removed_serial varchar(100),
        installed_item_id uuid, installed_serial varchar(100), quantity ${QTY} NOT NULL,
        removed_condition varchar(20) NOT NULL, disposition varchar(30) NOT NULL, notes text,
        recorded_by uuid, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_work_order_component_replacement PRIMARY KEY (id),
        ${SITE_FK('work_order_component_replacement', 'work_order_id', 'work_order')},
        CONSTRAINT fk_work_order_component_removed FOREIGN KEY (tenant_id, removed_item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_work_order_component_installed FOREIGN KEY (tenant_id, installed_item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_work_order_component_quantity CHECK (quantity > 0),
        CONSTRAINT ck_work_order_component_condition CHECK (removed_condition IN ('worn', 'damaged', 'failed', 'obsolete', 'preventive')),
        CONSTRAINT ck_work_order_component_disposition CHECK (disposition IN ('scrap', 'repair', 'return_to_supplier', 'keep'))
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_component_wo ON ${S}.work_order_component_replacement (work_order_id)`,
    );

    // -- root cause analysis ------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.root_cause_analysis (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        breakdown_id uuid, work_order_id uuid, method varchar(20) NOT NULL,
        problem_statement text NOT NULL, root_cause text, cause_code_id uuid, contributing_factors text,
        analysis jsonb NOT NULL DEFAULT '{}', status varchar(20) NOT NULL,
        completed_by uuid, completed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_root_cause_analysis PRIMARY KEY (id),
        CONSTRAINT uq_root_cause_analysis_site_id UNIQUE (tenant_id, site_id, id),
        ${SITE_FK('root_cause_analysis', 'breakdown_id', 'breakdown')},
        ${SITE_FK('root_cause_analysis', 'work_order_id', 'work_order')},
        CONSTRAINT fk_root_cause_analysis_cause FOREIGN KEY (tenant_id, cause_code_id) REFERENCES ${S}.failure_code (tenant_id, id),
        CONSTRAINT ck_root_cause_analysis_subject CHECK (breakdown_id IS NOT NULL OR work_order_id IS NOT NULL),
        CONSTRAINT ck_root_cause_analysis_method CHECK (method IN ('five_whys', 'fishbone', 'fault_tree', 'other')),
        CONSTRAINT ck_root_cause_analysis_status CHECK (status IN ('draft', 'completed'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.corrective_action (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, rca_id uuid NOT NULL,
        description text NOT NULL, action_type varchar(20) NOT NULL, owner_employee_id uuid, due_on date,
        status varchar(20) NOT NULL, completed_at timestamptz, completed_by uuid, verification_notes text, ${AUDIT},
        CONSTRAINT pk_corrective_action PRIMARY KEY (id),
        ${SITE_FK('corrective_action', 'rca_id', 'root_cause_analysis')},
        CONSTRAINT ck_corrective_action_type CHECK (action_type IN ('corrective', 'preventive')),
        CONSTRAINT ck_corrective_action_status CHECK (status IN ('open', 'done', 'cancelled'))
      )`);

    // -- technicians and labour ---------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.work_order_assignment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        employee_id uuid NOT NULL, assignment_role varchar(30) NOT NULL,
        planned_start_at timestamptz, planned_end_at timestamptz, status varchar(20) NOT NULL,
        qualification_status varchar(20), replaces_assignment_id uuid,
        accepted_at timestamptz, accepted_by uuid, arrived_at timestamptz,
        actual_start_at timestamptz, actual_end_at timestamptz, worked_minutes integer NOT NULL DEFAULT 0,
        last_event_at timestamptz NOT NULL, version integer NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        CONSTRAINT pk_work_order_assignment PRIMARY KEY (id),
        ${SITE_FK('work_order_assignment', 'work_order_id', 'work_order')},
        CONSTRAINT ck_work_order_assignment_status CHECK (status IN ('planned', 'in_progress', 'paused', 'completed', 'cancelled'))
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_assignment_wo ON ${S}.work_order_assignment (work_order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_work_order_assignment_employee ON ${S}.work_order_assignment (employee_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.labor_entry (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        employee_id uuid NOT NULL, assignment_id uuid, source varchar(20) NOT NULL, work_date date NOT NULL,
        started_at timestamptz, ended_at timestamptz, minutes integer NOT NULL, labor_type varchar(10) NOT NULL,
        hourly_rate ${MONEY}, cost ${MONEY}, currency_code varchar(3) NOT NULL, notes text,
        status varchar(10) NOT NULL, void_reason text, voided_by uuid, voided_at timestamptz,
        recorded_by uuid, recorded_at timestamptz NOT NULL, version integer NOT NULL,
        CONSTRAINT pk_labor_entry PRIMARY KEY (id),
        ${SITE_FK('labor_entry', 'work_order_id', 'work_order')},
        CONSTRAINT ck_labor_entry_minutes CHECK (minutes > 0),
        CONSTRAINT ck_labor_entry_cost CHECK (cost IS NULL OR cost >= 0),
        CONSTRAINT ck_labor_entry_times CHECK (ended_at IS NULL OR started_at IS NULL OR ended_at > started_at),
        CONSTRAINT ck_labor_entry_source CHECK (source IN ('workforce_task', 'manual')),
        CONSTRAINT ck_labor_entry_type CHECK (labor_type IN ('regular', 'overtime')),
        CONSTRAINT ck_labor_entry_status CHECK (status IN ('active', 'voided'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_labor_entry_assignment ON ${S}.labor_entry (assignment_id) WHERE assignment_id IS NOT NULL`,
    );
    await m.exec(`CREATE INDEX ix_labor_entry_wo ON ${S}.labor_entry (work_order_id)`);
    await m.exec(
      `CREATE INDEX ix_labor_entry_employee ON ${S}.labor_entry (employee_id, work_date)`,
    );

    // -- spare parts --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.material_requirement (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        line_no integer NOT NULL, item_id uuid NOT NULL, quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL,
        source varchar(10) NOT NULL, is_emergency boolean NOT NULL, notes text, ${AUDIT},
        CONSTRAINT pk_material_requirement PRIMARY KEY (id),
        CONSTRAINT uq_material_requirement_item UNIQUE (work_order_id, item_id),
        ${SITE_FK('material_requirement', 'work_order_id', 'work_order')},
        CONSTRAINT fk_material_requirement_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_material_requirement_quantity CHECK (quantity > 0),
        CONSTRAINT ck_material_requirement_source CHECK (source IN ('plan', 'manual'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.material_reservation_link (
        reservation_id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        reservation_number varchar(40), status varchar(30) NOT NULL, lines jsonb NOT NULL DEFAULT '[]',
        has_shortage boolean NOT NULL DEFAULT false, last_event_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        CONSTRAINT pk_material_reservation_link PRIMARY KEY (reservation_id),
        ${SITE_FK('material_reservation_link', 'work_order_id', 'work_order')}
      )`);
    await m.exec(
      `CREATE INDEX ix_material_reservation_link_wo ON ${S}.material_reservation_link (work_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.material_transaction (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        movement_id uuid NOT NULL, movement_line_key varchar(100) NOT NULL, movement_number varchar(40) NOT NULL,
        movement_type varchar(30) NOT NULL, is_reversal boolean NOT NULL, item_id uuid NOT NULL,
        item_type varchar(20), quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL, value ${MONEY},
        lot_id uuid, serial_numbers text[] NOT NULL DEFAULT '{}',
        occurred_at timestamptz NOT NULL, posted_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_material_transaction PRIMARY KEY (id),
        CONSTRAINT uq_material_transaction_line UNIQUE (movement_id, movement_line_key),
        ${SITE_FK('material_transaction', 'work_order_id', 'work_order')},
        CONSTRAINT ck_material_transaction_quantity CHECK (quantity <> 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_material_transaction_wo ON ${S}.material_transaction (work_order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_material_transaction_item ON ${S}.material_transaction (item_id, posted_at)`,
    );

    // -- downtime -----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.downtime_event (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        downtime_number varchar(40) NOT NULL, machine_id uuid NOT NULL, is_planned boolean NOT NULL,
        event_category varchar(20) NOT NULL, breakdown_id uuid, work_order_id uuid, reason text,
        source varchar(20) NOT NULL, status varchar(10) NOT NULL,
        started_at timestamptz NOT NULL, ended_at timestamptz, ${AUDIT},
        CONSTRAINT pk_downtime_event PRIMARY KEY (id),
        CONSTRAINT uq_downtime_event_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_downtime_event_number UNIQUE (tenant_id, downtime_number),
        ${SITE_FK('downtime_event', 'machine_id', 'machine_ref')},
        ${SITE_FK('downtime_event', 'breakdown_id', 'breakdown')},
        ${SITE_FK('downtime_event', 'work_order_id', 'work_order')},
        CONSTRAINT ck_downtime_event_category CHECK (event_category IN ('breakdown', 'preventive', 'corrective', 'inspection', 'other')),
        CONSTRAINT ck_downtime_event_source CHECK (source IN ('manual', 'breakdown', 'work_order', 'system')),
        CONSTRAINT ck_downtime_event_status CHECK (status IN ('open', 'closed')),
        CONSTRAINT ck_downtime_event_closed CHECK ((status = 'closed') = (ended_at IS NOT NULL)),
        CONSTRAINT ck_downtime_event_range CHECK (ended_at IS NULL OR ended_at > started_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_downtime_event_machine ON ${S}.downtime_event (machine_id, started_at)`,
    );
    await m.exec(`CREATE INDEX ix_downtime_event_breakdown ON ${S}.downtime_event (breakdown_id)`);
    await m.exec(`CREATE INDEX ix_downtime_event_wo ON ${S}.downtime_event (work_order_id)`);
    await m.exec(`
      CREATE TABLE ${S}.downtime_interval (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, downtime_event_id uuid NOT NULL,
        machine_id uuid NOT NULL, phase varchar(30) NOT NULL, started_at timestamptz NOT NULL,
        ended_at timestamptz, notes text, recorded_by uuid, created_at timestamptz NOT NULL,
        CONSTRAINT pk_downtime_interval PRIMARY KEY (id),
        ${SITE_FK('downtime_interval', 'downtime_event_id', 'downtime_event')},
        CONSTRAINT ck_downtime_interval_phase CHECK (phase IN ${PHASES}),
        CONSTRAINT ck_downtime_interval_range CHECK (ended_at IS NULL OR ended_at > started_at),
        CONSTRAINT ex_downtime_interval_overlap EXCLUDE USING gist
          (downtime_event_id WITH =, tstzrange(started_at, ended_at) WITH &&)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_downtime_interval_open ON ${S}.downtime_interval (downtime_event_id) WHERE ended_at IS NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_downtime_interval_machine ON ${S}.downtime_interval (machine_id, started_at)`,
    );

    // -- costs --------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.cost_estimate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        category varchar(20) NOT NULL, amount ${MONEY} NOT NULL, notes text,
        updated_by uuid, updated_at timestamptz NOT NULL,
        CONSTRAINT pk_cost_estimate PRIMARY KEY (id),
        CONSTRAINT uq_cost_estimate_category UNIQUE (work_order_id, category),
        ${SITE_FK('cost_estimate', 'work_order_id', 'work_order')},
        CONSTRAINT ck_cost_estimate_amount CHECK (amount >= 0),
        CONSTRAINT ck_cost_estimate_category CHECK (category IN ('labor', 'spare_parts', 'consumables',
          'contractor', 'service', 'rental', 'other'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.cost_entry (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_order_id uuid NOT NULL,
        category varchar(20) NOT NULL, description varchar(500) NOT NULL, supplier varchar(200),
        external_reference varchar(100), incurred_on date NOT NULL, amount ${MONEY} NOT NULL,
        currency_code varchar(3) NOT NULL, adjusts_entry_id uuid, status varchar(20) NOT NULL,
        decided_by uuid, decided_at timestamptz, decision_note text,
        recorded_by uuid, recorded_at timestamptz NOT NULL, version integer NOT NULL,
        CONSTRAINT pk_cost_entry PRIMARY KEY (id),
        CONSTRAINT uq_cost_entry_site_id UNIQUE (tenant_id, site_id, id),
        ${SITE_FK('cost_entry', 'work_order_id', 'work_order')},
        ${SITE_FK('cost_entry', 'adjusts_entry_id', 'cost_entry')},
        CONSTRAINT ck_cost_entry_amount CHECK (amount <> 0),
        CONSTRAINT ck_cost_entry_category CHECK (category IN ('consumables', 'contractor', 'service', 'rental', 'other')),
        CONSTRAINT ck_cost_entry_status CHECK (status IN ('recorded', 'pending_approval', 'approved', 'rejected', 'voided')),
        CONSTRAINT ck_cost_entry_adjustment CHECK (adjusts_entry_id IS NULL OR status <> 'recorded')
      )`);
    await m.exec(`CREATE INDEX ix_cost_entry_wo ON ${S}.cost_entry (work_order_id)`);

    // -- RLS and grants -----------------------------------------------------------------------
    const projections = [
      'site_ref',
      'machine_ref',
      'employee_ref',
      'item_ref',
      'meter_ref',
      'production_order_ref',
    ];
    const orgTables = [
      'number_sequence',
      'work_order_type',
      'failure_code',
      'labor_rate',
      'maintenance_procedure',
      'procedure_step',
    ];
    const plantTables = [
      'maintenance_team',
      'maintenance_team_member',
      'pm_plan',
      'pm_plan_part',
      'pm_schedule',
      'pm_occurrence',
      'breakdown',
      'breakdown_event',
      'defect',
      'work_order',
      'work_order_task',
      'work_order_finding',
      'work_order_comment',
      'work_order_component_replacement',
      'root_cause_analysis',
      'corrective_action',
      'work_order_assignment',
      'labor_entry',
      'material_requirement',
      'material_reservation_link',
      'material_transaction',
      'downtime_event',
      'downtime_interval',
      'cost_estimate',
      'cost_entry',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.enableTenantRls(`${S}.maintenance_policy`);
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    const appendOnly = [
      'work_order_finding',
      'work_order_comment',
      'work_order_component_replacement',
      'breakdown_event',
      'material_transaction',
    ];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...orgTables,
        'maintenance_policy',
        ...plantTables.filter((t) => !appendOnly.includes(t)),
      ]),
      appendOnly: q(appendOnly),
    });
    // Plan data removed by an audited command; operational records never are.
    await m.exec(
      `GRANT DELETE ON ${q(['maintenance_team_member', 'material_requirement', 'cost_estimate', 'pm_plan_part', 'procedure_step']).join(', ')} TO ${m.appRole}`,
    );
  },
};
