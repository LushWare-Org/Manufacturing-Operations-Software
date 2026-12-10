/**
 * planning-service schema (docs/DEV_SECTIONS/I-planning-scheduling.md §5).
 *
 * - Projections (read-only copies of authoritative data, each with its source time): plants,
 *   items, work centers, workstations, machines and their live status, routings, BOMs,
 *   production orders, operation progress, employees and their planning profiles, maintenance
 *   windows, stock positions, incoming supply and released-order shortages.
 * - Configuration: policy, calendars (weekly shifts + exceptions), capacity profiles, machine
 *   compatibility rules, labor requirements, changeover rules.
 * - Plans with orders, version snapshots and evaluations; capacity plans; procurement requests.
 * - Scheduling runs, schedules, versions, scheduled operations, labor assignments, conflicts and
 *   resource reservations (EXCLUDE constraint: no double booking).
 * - Revisions and their changes; order priorities and history; planning exceptions.
 *
 * Quantities numeric(18,6); minutes numeric(14,4); percentages numeric(9,4).
 */
import type { Migration } from '@mom/service-kit';

const S = 'planning';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';
const MIN = 'numeric(14,4)';
const PCT = 'numeric(9,4)';
const ACTIVE = (t: string) => `CONSTRAINT ck_${t}_status CHECK (status IN ('active', 'inactive'))`;
const LEVELS = `('critical', 'high', 'normal', 'low')`;
const SITE_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, site_id, ${col}) REFERENCES ${S}.${target} (tenant_id, site_id, id)`;
const SITE_KEY = (t: string) => `CONSTRAINT uq_${t}_site_id UNIQUE (tenant_id, site_id, id)`;
const PROJ = `version integer NOT NULL, synced_at timestamptz NOT NULL`;

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.extendAuditRecord();
    await m.exec(`CREATE SCHEMA IF NOT EXISTS ${S}`);
    await m.exec('CREATE EXTENSION IF NOT EXISTS btree_gist');

    // -- projections -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.site_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL, status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_site_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.item_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        item_type varchar(20) NOT NULL, base_uom varchar(10) NOT NULL, procurement varchar(20),
        status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_item_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_center_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_work_center_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.workstation_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_center_id uuid NOT NULL,
        production_line_id uuid, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        workstation_type varchar(20) NOT NULL, status varchar(20) NOT NULL, availability varchar(20) NOT NULL,
        ${PROJ},
        CONSTRAINT pk_workstation_ref PRIMARY KEY (id)
      )`);
    await m.exec(`CREATE INDEX ix_workstation_ref_wc ON ${S}.workstation_ref (work_center_id)`);
    await m.exec(`
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, work_center_id uuid, production_line_id uuid,
        lifecycle_status varchar(30) NOT NULL, workstation_ids uuid[] NOT NULL DEFAULT '{}', ${PROJ},
        CONSTRAINT pk_machine_ref PRIMARY KEY (id)
      )`);
    await m.exec(`CREATE INDEX ix_machine_ref_wc ON ${S}.machine_ref (work_center_id)`);
    await m.exec(`
      CREATE TABLE ${S}.machine_status_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, status varchar(30), down_since timestamptz,
        as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_status_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.routing_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, item_id uuid NOT NULL, site_id uuid,
        routing_number varchar(40) NOT NULL, revision integer NOT NULL, name varchar(200) NOT NULL,
        status varchar(20) NOT NULL, operations jsonb NOT NULL, dependencies jsonb NOT NULL, ${PROJ},
        CONSTRAINT pk_routing_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.bom_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, item_id uuid NOT NULL, site_id uuid,
        bom_number varchar(40) NOT NULL, revision integer NOT NULL, base_quantity ${QTY} NOT NULL,
        status varchar(20) NOT NULL, lines jsonb NOT NULL, ${PROJ},
        CONSTRAINT pk_bom_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.production_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, order_number varchar(40) NOT NULL,
        item_id uuid NOT NULL, uom varchar(10) NOT NULL, status varchar(20) NOT NULL,
        planned_quantity ${QTY} NOT NULL, released_quantity ${QTY}, finished_good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL, bom_id uuid, routing_id uuid,
        planned_start_at timestamptz, planned_end_at timestamptz, actual_start_at timestamptz,
        actual_end_at timestamptz, ${PROJ},
        CONSTRAINT pk_production_order_ref PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_production_order_ref_site ON ${S}.production_order_ref (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.operation_progress (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, order_id uuid NOT NULL,
        operation_code varchar(40) NOT NULL, status varchar(30) NOT NULL,
        input_quantity ${QTY}, processed_quantity ${QTY}, good_quantity ${QTY},
        actual_start_at timestamptz, actual_end_at timestamptz, as_of timestamptz NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_operation_progress PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_operation_progress_order ON ${S}.operation_progress (order_id, operation_code)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.employee_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, employee_number varchar(40) NOT NULL,
        display_name varchar(200) NOT NULL, employment_status varchar(20) NOT NULL,
        primary_site_id uuid NOT NULL, site_ids uuid[] NOT NULL DEFAULT '{}', department_id uuid,
        user_id uuid, ${PROJ},
        CONSTRAINT pk_employee_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.employee_planning_profile (
        id uuid NOT NULL, tenant_id uuid NOT NULL, primary_site_id uuid NOT NULL,
        site_ids uuid[] NOT NULL DEFAULT '{}', employment_status varchar(20) NOT NULL,
        window_from timestamptz NOT NULL, window_to timestamptz NOT NULL, skills jsonb NOT NULL,
        certifications jsonb NOT NULL, roster jsonb NOT NULL, unavailability jsonb NOT NULL,
        published_at timestamptz NOT NULL, ${PROJ},
        CONSTRAINT pk_employee_planning_profile PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.maintenance_window (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid NOT NULL,
        wo_number varchar(40) NOT NULL, title varchar(300), status varchar(30) NOT NULL,
        category varchar(30), planned_start_at timestamptz, planned_end_at timestamptz,
        as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_maintenance_window PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_maintenance_window_machine ON ${S}.maintenance_window (machine_id, planned_start_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.stock_position (
        tenant_id uuid NOT NULL, site_id uuid NOT NULL, item_id uuid NOT NULL,
        on_hand ${QTY} NOT NULL, reserved ${QTY} NOT NULL, available ${QTY} NOT NULL,
        restricted ${QTY} NOT NULL, as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_stock_position PRIMARY KEY (tenant_id, site_id, item_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.incoming_supply (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, purchase_order_id uuid NOT NULL,
        po_number varchar(40) NOT NULL, supplier_name varchar(300), item_id uuid NOT NULL,
        uom varchar(10) NOT NULL, outstanding_quantity ${QTY} NOT NULL, expected_date date,
        po_status varchar(30) NOT NULL, as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_incoming_supply PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_incoming_supply_item ON ${S}.incoming_supply (tenant_id, site_id, item_id)`,
    );
    await m.exec(`CREATE INDEX ix_incoming_supply_po ON ${S}.incoming_supply (purchase_order_id)`);
    await m.exec(`
      CREATE TABLE ${S}.order_material_shortage (
        tenant_id uuid NOT NULL, reservation_id uuid NOT NULL, item_id uuid NOT NULL, site_id uuid NOT NULL,
        production_order_id uuid, shortage_quantity ${QTY} NOT NULL, required_date date,
        detected_at timestamptz NOT NULL,
        CONSTRAINT pk_order_material_shortage PRIMARY KEY (tenant_id, reservation_id, item_id)
      )`);
    await m.exec(
      `CREATE INDEX ix_order_material_shortage_order ON ${S}.order_material_shortage (production_order_id)`,
    );

    // -- configuration -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, sequence_key varchar(40) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.planning_policy (
        tenant_id uuid NOT NULL, settings jsonb NOT NULL DEFAULT '{}', version integer NOT NULL,
        updated_at timestamptz NOT NULL, updated_by uuid,
        CONSTRAINT pk_planning_policy PRIMARY KEY (tenant_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.planning_calendar (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, time_zone varchar(64) NOT NULL, is_default boolean NOT NULL,
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_planning_calendar PRIMARY KEY (id),
        ${SITE_KEY('planning_calendar')},
        CONSTRAINT uq_planning_calendar_code UNIQUE (tenant_id, site_id, code),
        ${ACTIVE('planning_calendar')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_planning_calendar_default ON ${S}.planning_calendar (tenant_id, site_id)
       WHERE is_default AND status = 'active'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.planning_calendar_shift (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, calendar_id uuid NOT NULL,
        day_of_week smallint NOT NULL, shift_code varchar(40) NOT NULL, start_time time NOT NULL,
        end_time time NOT NULL, break_minutes integer NOT NULL,
        CONSTRAINT pk_planning_calendar_shift PRIMARY KEY (id),
        ${SITE_FK('planning_calendar_shift', 'calendar_id', 'planning_calendar')},
        CONSTRAINT uq_planning_calendar_shift UNIQUE (calendar_id, day_of_week, shift_code),
        CONSTRAINT ck_planning_calendar_shift_day CHECK (day_of_week BETWEEN 1 AND 7),
        CONSTRAINT ck_planning_calendar_shift_break CHECK (break_minutes >= 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.planning_calendar_exception (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, calendar_id uuid NOT NULL,
        exception_date date NOT NULL, exception_type varchar(20) NOT NULL, start_time time,
        end_time time, break_minutes integer NOT NULL, reason text, created_at timestamptz NOT NULL,
        created_by uuid,
        CONSTRAINT pk_planning_calendar_exception PRIMARY KEY (id),
        ${SITE_FK('planning_calendar_exception', 'calendar_id', 'planning_calendar')},
        CONSTRAINT ck_planning_calendar_exception_type CHECK (exception_type IN ('closed', 'custom_hours', 'extra_shift')),
        CONSTRAINT ck_planning_calendar_exception_times CHECK (
          exception_type = 'closed' OR (start_time IS NOT NULL AND end_time IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_planning_calendar_exception_day ON ${S}.planning_calendar_exception (calendar_id, exception_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.resource_capacity_profile (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, resource_type varchar(20) NOT NULL,
        resource_id uuid NOT NULL, calendar_id uuid, capacity_units integer NOT NULL,
        efficiency_pct ${PCT} NOT NULL, is_schedulable boolean NOT NULL, utilization_target_pct ${PCT} NOT NULL,
        notes text, ${AUDIT},
        CONSTRAINT pk_resource_capacity_profile PRIMARY KEY (id),
        CONSTRAINT uq_resource_capacity_profile UNIQUE (tenant_id, resource_type, resource_id),
        ${SITE_FK('resource_capacity_profile', 'calendar_id', 'planning_calendar')},
        CONSTRAINT ck_resource_capacity_profile_type CHECK (resource_type IN ('machine', 'workstation', 'work_center')),
        CONSTRAINT ck_resource_capacity_profile_units CHECK (capacity_units >= 1),
        CONSTRAINT ck_resource_capacity_profile_efficiency CHECK (efficiency_pct > 0 AND efficiency_pct <= 300)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.machine_compatibility_rule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_center_id uuid,
        operation_code varchar(40), item_id uuid, machine_id uuid NOT NULL, rule_type varchar(20) NOT NULL,
        rate_factor numeric(9,4) NOT NULL, setup_minutes ${MIN}, reason text, status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_machine_compatibility_rule PRIMARY KEY (id),
        CONSTRAINT ck_machine_compatibility_rule_type CHECK (rule_type IN ('allowed', 'preferred', 'excluded')),
        CONSTRAINT ck_machine_compatibility_rule_rate CHECK (rate_factor > 0),
        ${ACTIVE('machine_compatibility_rule')}
      )`);
    await m.exec(
      `CREATE INDEX ix_machine_compatibility_rule_site ON ${S}.machine_compatibility_rule (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.operation_labor_requirement (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_center_id uuid NOT NULL,
        operation_code varchar(40), item_id uuid, skill_code varchar(40), min_level integer NOT NULL,
        certification_code varchar(40), headcount integer NOT NULL, is_mandatory boolean NOT NULL,
        notes text, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_operation_labor_requirement PRIMARY KEY (id),
        CONSTRAINT ck_operation_labor_requirement_what CHECK (skill_code IS NOT NULL OR certification_code IS NOT NULL),
        CONSTRAINT ck_operation_labor_requirement_headcount CHECK (headcount >= 1),
        ${ACTIVE('operation_labor_requirement')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.changeover_rule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, work_center_id uuid,
        from_item_id uuid, to_item_id uuid, setup_minutes ${MIN} NOT NULL, notes text,
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_changeover_rule PRIMARY KEY (id),
        CONSTRAINT ck_changeover_rule_minutes CHECK (setup_minutes >= 0),
        ${ACTIVE('changeover_rule')}
      )`);

    // -- production plans --------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.production_plan (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, plan_number varchar(30) NOT NULL,
        name varchar(200) NOT NULL, description text, horizon_type varchar(20) NOT NULL,
        period_start date NOT NULL, period_end date NOT NULL, production_line_id uuid, department_id uuid,
        status varchar(20) NOT NULL, priority_level varchar(20) NOT NULL, assumptions jsonb NOT NULL DEFAULT '[]',
        revision_no integer NOT NULL, is_scenario boolean NOT NULL, base_plan_id uuid,
        scenario_name varchar(200), submitted_by uuid, submitted_at timestamptz, approved_by uuid,
        approved_at timestamptz, released_at timestamptz, status_reason text, ${AUDIT},
        CONSTRAINT pk_production_plan PRIMARY KEY (id),
        ${SITE_KEY('production_plan')},
        CONSTRAINT uq_production_plan_number UNIQUE (tenant_id, plan_number),
        ${SITE_FK('production_plan', 'base_plan_id', 'production_plan')},
        CONSTRAINT ck_production_plan_period CHECK (period_end >= period_start),
        CONSTRAINT ck_production_plan_horizon CHECK (horizon_type IN ('daily', 'weekly', 'monthly', 'custom')),
        CONSTRAINT ck_production_plan_status CHECK (status IN ('draft', 'submitted', 'approved', 'released',
          'active', 'completed', 'suspended', 'cancelled')),
        CONSTRAINT ck_production_plan_priority CHECK (priority_level IN ${LEVELS}),
        CONSTRAINT ck_production_plan_scenario CHECK (is_scenario = (base_plan_id IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_production_plan_status ON ${S}.production_plan (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.production_plan_order (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, plan_id uuid NOT NULL,
        production_order_id uuid NOT NULL, planned_quantity ${QTY} NOT NULL, due_date date,
        planned_start_at timestamptz, planned_end_at timestamptz, sequence integer NOT NULL,
        priority_level varchar(20), over_plan_reason text, notes text, created_at timestamptz NOT NULL,
        CONSTRAINT pk_production_plan_order PRIMARY KEY (id),
        ${SITE_FK('production_plan_order', 'plan_id', 'production_plan')},
        CONSTRAINT uq_production_plan_order UNIQUE (plan_id, production_order_id),
        CONSTRAINT ck_production_plan_order_quantity CHECK (planned_quantity > 0),
        CONSTRAINT ck_production_plan_order_dates CHECK (planned_end_at IS NULL OR planned_start_at IS NULL
          OR planned_end_at >= planned_start_at),
        CONSTRAINT ck_production_plan_order_priority CHECK (priority_level IS NULL OR priority_level IN ${LEVELS})
      )`);
    await m.exec(
      `CREATE INDEX ix_production_plan_order_order ON ${S}.production_plan_order (production_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.production_plan_version (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, plan_id uuid NOT NULL,
        revision_no integer NOT NULL, reason text, snapshot jsonb NOT NULL, created_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_production_plan_version PRIMARY KEY (id),
        ${SITE_FK('production_plan_version', 'plan_id', 'production_plan')},
        CONSTRAINT uq_production_plan_version UNIQUE (plan_id, revision_no)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.plan_evaluation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, plan_id uuid NOT NULL,
        plan_revision_no integer NOT NULL, evaluated_at timestamptz NOT NULL, evaluated_by uuid,
        sources jsonb NOT NULL, summary jsonb NOT NULL, capacity jsonb NOT NULL, buckets jsonb NOT NULL,
        materials jsonb NOT NULL, readiness jsonb NOT NULL, labor jsonb NOT NULL, issues jsonb NOT NULL,
        CONSTRAINT pk_plan_evaluation PRIMARY KEY (id),
        ${SITE_FK('plan_evaluation', 'plan_id', 'production_plan')}
      )`);
    await m.exec(
      `CREATE INDEX ix_plan_evaluation_plan ON ${S}.plan_evaluation (plan_id, evaluated_at DESC)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.capacity_plan (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
        capacity_plan_number varchar(30) NOT NULL, name varchar(200) NOT NULL,
        source_type varchar(20) NOT NULL, plan_id uuid, schedule_version_id uuid,
        window_start date NOT NULL, window_end date NOT NULL, bucket varchar(10) NOT NULL,
        overrides jsonb NOT NULL DEFAULT '[]', notes text, status varchar(20) NOT NULL,
        last_calculated_at timestamptz, result jsonb, ${AUDIT},
        CONSTRAINT pk_capacity_plan PRIMARY KEY (id),
        CONSTRAINT uq_capacity_plan_number UNIQUE (tenant_id, capacity_plan_number),
        ${SITE_FK('capacity_plan', 'plan_id', 'production_plan')},
        CONSTRAINT ck_capacity_plan_source CHECK (source_type IN ('plan', 'schedule_version', 'open_orders')),
        CONSTRAINT ck_capacity_plan_bucket CHECK (bucket IN ('day', 'week', 'month')),
        CONSTRAINT ck_capacity_plan_window CHECK (window_end >= window_start),
        CONSTRAINT ck_capacity_plan_status CHECK (status IN ('draft', 'calculated'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.material_procurement_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, request_number varchar(30) NOT NULL,
        item_id uuid NOT NULL, quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL, need_date date,
        plan_id uuid, production_order_ids uuid[] NOT NULL DEFAULT '{}', notes text,
        status varchar(20) NOT NULL, requested_by uuid NOT NULL, requested_at timestamptz NOT NULL,
        CONSTRAINT pk_material_procurement_request PRIMARY KEY (id),
        CONSTRAINT uq_material_procurement_request_number UNIQUE (tenant_id, request_number),
        CONSTRAINT ck_material_procurement_request_quantity CHECK (quantity > 0)
      )`);

    // -- scheduling --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.production_schedule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, schedule_number varchar(30) NOT NULL,
        name varchar(200) NOT NULL, plan_id uuid, horizon_start timestamptz NOT NULL,
        horizon_end timestamptz NOT NULL, status varchar(20) NOT NULL, published_version_id uuid,
        latest_version_id uuid, original_version_id uuid, is_locked boolean NOT NULL, locked_by uuid,
        locked_at timestamptz, lock_reason text, ${AUDIT},
        CONSTRAINT pk_production_schedule PRIMARY KEY (id),
        ${SITE_KEY('production_schedule')},
        CONSTRAINT uq_production_schedule_number UNIQUE (tenant_id, schedule_number),
        ${SITE_FK('production_schedule', 'plan_id', 'production_plan')},
        CONSTRAINT ck_production_schedule_horizon CHECK (horizon_end > horizon_start),
        CONSTRAINT ck_production_schedule_status CHECK (status IN ('draft', 'published', 'archived', 'cancelled'))
      )`);
    await m.exec(
      `CREATE INDEX ix_production_schedule_status ON ${S}.production_schedule (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.scheduling_run (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_number varchar(30) NOT NULL,
        schedule_id uuid, base_version_id uuid, result_version_id uuid, plan_id uuid, revision_id uuid,
        strategy jsonb NOT NULL, horizon_start timestamptz NOT NULL, horizon_end timestamptz NOT NULL,
        scope jsonb NOT NULL DEFAULT '{}', status varchar(20) NOT NULL, input_snapshot jsonb,
        input_digest varchar(64), summary jsonb, diagnostics jsonb, is_feasible boolean,
        scheduled_count integer NOT NULL, unscheduled_count integer NOT NULL, error_code varchar(60),
        error_message text, requested_by uuid NOT NULL, requested_at timestamptz NOT NULL,
        started_at timestamptz, finished_at timestamptz, duration_ms integer, attempts integer NOT NULL,
        version integer NOT NULL,
        CONSTRAINT pk_scheduling_run PRIMARY KEY (id),
        ${SITE_KEY('scheduling_run')},
        CONSTRAINT uq_scheduling_run_number UNIQUE (tenant_id, run_number),
        ${SITE_FK('scheduling_run', 'schedule_id', 'production_schedule')},
        CONSTRAINT ck_scheduling_run_status CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
      )`);
    await m.exec(
      `CREATE INDEX ix_scheduling_run_status ON ${S}.scheduling_run (tenant_id, site_id, status, requested_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.schedule_version (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, schedule_id uuid NOT NULL,
        version_no integer NOT NULL, kind varchar(20) NOT NULL, parent_version_id uuid, run_id uuid,
        revision_id uuid, status varchar(20) NOT NULL, is_feasible boolean NOT NULL,
        analysis_only boolean NOT NULL, hard_conflicts integer NOT NULL, soft_conflicts integer NOT NULL,
        metrics jsonb, strategy jsonb, validated_at timestamptz, submitted_by uuid, submitted_at timestamptz,
        approved_by uuid, approved_at timestamptz, published_by uuid, published_at timestamptz,
        superseded_at timestamptz, status_reason text, ${AUDIT},
        CONSTRAINT pk_schedule_version PRIMARY KEY (id),
        ${SITE_KEY('schedule_version')},
        ${SITE_FK('schedule_version', 'schedule_id', 'production_schedule')},
        ${SITE_FK('schedule_version', 'parent_version_id', 'schedule_version')},
        CONSTRAINT uq_schedule_version_no UNIQUE (schedule_id, version_no),
        CONSTRAINT ck_schedule_version_kind CHECK (kind IN ('initial', 'revision', 'manual')),
        CONSTRAINT ck_schedule_version_status CHECK (status IN ('draft', 'pending_approval', 'approved',
          'published', 'superseded', 'rejected', 'discarded'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_schedule_version_published ON ${S}.schedule_version (schedule_id) WHERE status = 'published'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.scheduled_operation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, version_id uuid NOT NULL,
        schedule_id uuid NOT NULL, production_order_id uuid NOT NULL, order_number varchar(40) NOT NULL,
        item_id uuid, op_key varchar(60) NOT NULL, operation_code varchar(40), sequence integer NOT NULL,
        name varchar(200) NOT NULL, work_center_id uuid, resource_type varchar(20), resource_id uuid,
        slot_no integer NOT NULL, quantity ${QTY} NOT NULL, setup_minutes ${MIN} NOT NULL,
        run_minutes ${MIN} NOT NULL, changeover_minutes ${MIN} NOT NULL, start_at timestamptz,
        end_at timestamptz, status varchar(20) NOT NULL, is_pinned boolean NOT NULL,
        predecessor_keys text[] NOT NULL DEFAULT '{}', due_at timestamptz, priority_level varchar(20),
        priority_score numeric(9,4), material_ready_at timestamptz, late_minutes integer NOT NULL,
        explanation jsonb, constraint_flags text[] NOT NULL DEFAULT '{}', version integer NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        CONSTRAINT pk_scheduled_operation PRIMARY KEY (id),
        ${SITE_KEY('scheduled_operation')},
        ${SITE_FK('scheduled_operation', 'version_id', 'schedule_version')},
        CONSTRAINT uq_scheduled_operation UNIQUE (version_id, production_order_id, op_key),
        CONSTRAINT ck_scheduled_operation_status CHECK (status IN ('scheduled', 'unscheduled', 'in_progress', 'completed')),
        CONSTRAINT ck_scheduled_operation_times CHECK ((start_at IS NULL) = (end_at IS NULL)
          AND (end_at IS NULL OR end_at > start_at)),
        CONSTRAINT ck_scheduled_operation_placed CHECK ((status = 'unscheduled') = (start_at IS NULL)),
        CONSTRAINT ck_scheduled_operation_resource CHECK (resource_type IS NULL
          OR resource_type IN ('machine', 'workstation', 'work_center'))
      )`);
    await m.exec(
      `CREATE INDEX ix_scheduled_operation_version ON ${S}.scheduled_operation (version_id, start_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_scheduled_operation_resource ON ${S}.scheduled_operation (resource_id, start_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_scheduled_operation_order ON ${S}.scheduled_operation (production_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.scheduled_labor_assignment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, version_id uuid NOT NULL,
        scheduled_operation_id uuid NOT NULL, employee_id uuid NOT NULL, skill_code varchar(40),
        start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
        CONSTRAINT pk_scheduled_labor_assignment PRIMARY KEY (id),
        ${SITE_FK('scheduled_labor_assignment', 'scheduled_operation_id', 'scheduled_operation')},
        CONSTRAINT ck_scheduled_labor_assignment_times CHECK (end_at > start_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_scheduled_labor_assignment_version ON ${S}.scheduled_labor_assignment (version_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.schedule_conflict (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, version_id uuid NOT NULL,
        scheduled_operation_id uuid, conflict_type varchar(40) NOT NULL, severity varchar(10) NOT NULL,
        resource_type varchar(20), resource_id uuid, message text NOT NULL, details jsonb NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_schedule_conflict PRIMARY KEY (id),
        ${SITE_FK('schedule_conflict', 'version_id', 'schedule_version')},
        CONSTRAINT ck_schedule_conflict_severity CHECK (severity IN ('hard', 'soft'))
      )`);
    await m.exec(
      `CREATE INDEX ix_schedule_conflict_version ON ${S}.schedule_conflict (version_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.resource_reservation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, resource_type varchar(20) NOT NULL,
        resource_id uuid NOT NULL, slot_no integer NOT NULL, schedule_id uuid NOT NULL, version_id uuid NOT NULL,
        scheduled_operation_id uuid NOT NULL, start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
        status varchar(20) NOT NULL, released_at timestamptz, released_reason text,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_resource_reservation PRIMARY KEY (id),
        ${SITE_FK('resource_reservation', 'version_id', 'schedule_version')},
        CONSTRAINT ck_resource_reservation_type CHECK (resource_type IN ('machine', 'workstation', 'work_center', 'employee')),
        CONSTRAINT ck_resource_reservation_status CHECK (status IN ('active', 'released')),
        CONSTRAINT ck_resource_reservation_times CHECK (end_at > start_at),
        CONSTRAINT ex_resource_reservation_overlap EXCLUDE USING gist (
          tenant_id WITH =, resource_type WITH =, resource_id WITH =, slot_no WITH =,
          tstzrange(start_at, end_at) WITH &&) WHERE (status = 'active')
      )`);
    await m.exec(
      `CREATE INDEX ix_resource_reservation_resource ON ${S}.resource_reservation (resource_id, start_at) WHERE status = 'active'`,
    );
    await m.exec(
      `CREATE INDEX ix_resource_reservation_version ON ${S}.resource_reservation (version_id)`,
    );

    // -- revisions ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.schedule_revision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, schedule_id uuid NOT NULL,
        revision_number varchar(30) NOT NULL, base_version_id uuid NOT NULL, proposed_version_id uuid NOT NULL,
        revision_type varchar(30) NOT NULL, scope varchar(10) NOT NULL, reason text NOT NULL,
        trigger jsonb NOT NULL DEFAULT '{}', exception_ids uuid[] NOT NULL DEFAULT '{}',
        status varchar(20) NOT NULL, requires_approval boolean NOT NULL, impact jsonb,
        initiated_kind varchar(10) NOT NULL, submitted_by uuid, submitted_at timestamptz, approved_by uuid,
        approved_at timestamptz, rejected_reason text, published_at timestamptz, ${AUDIT},
        CONSTRAINT pk_schedule_revision PRIMARY KEY (id),
        ${SITE_KEY('schedule_revision')},
        CONSTRAINT uq_schedule_revision_number UNIQUE (tenant_id, revision_number),
        ${SITE_FK('schedule_revision', 'schedule_id', 'production_schedule')},
        ${SITE_FK('schedule_revision', 'base_version_id', 'schedule_version')},
        ${SITE_FK('schedule_revision', 'proposed_version_id', 'schedule_version')},
        CONSTRAINT ck_schedule_revision_type CHECK (revision_type IN ('manual', 'machine_breakdown', 'maintenance',
          'material_shortage', 'workforce_shortage', 'urgent_order', 'priority_change', 'quantity_change',
          'production_delay', 'quality', 'other')),
        CONSTRAINT ck_schedule_revision_scope CHECK (scope IN ('partial', 'full')),
        CONSTRAINT ck_schedule_revision_status CHECK (status IN ('draft', 'pending_approval', 'approved',
          'published', 'rejected', 'cancelled')),
        CONSTRAINT ck_schedule_revision_initiated CHECK (initiated_kind IN ('user', 'system', 'agent'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_schedule_revision_open ON ${S}.schedule_revision (schedule_id)
       WHERE status IN ('draft', 'pending_approval', 'approved')`,
    );
    await m.exec(`
      CREATE TABLE ${S}.schedule_revision_change (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, revision_id uuid NOT NULL,
        production_order_id uuid NOT NULL, order_number varchar(40) NOT NULL, op_key varchar(60) NOT NULL,
        operation_code varchar(40), change_type varchar(20) NOT NULL, old_values jsonb, new_values jsonb,
        start_shift_minutes integer, end_shift_minutes integer, created_at timestamptz NOT NULL,
        CONSTRAINT pk_schedule_revision_change PRIMARY KEY (id),
        ${SITE_FK('schedule_revision_change', 'revision_id', 'schedule_revision')},
        CONSTRAINT ck_schedule_revision_change_type CHECK (change_type IN ('added', 'removed', 'retimed',
          'reassigned', 'requantified'))
      )`);
    await m.exec(
      `CREATE INDEX ix_schedule_revision_change_revision ON ${S}.schedule_revision_change (revision_id)`,
    );

    // -- priorities --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.order_priority (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, production_order_id uuid NOT NULL,
        priority_level varchar(20) NOT NULL, customer_importance smallint NOT NULL, due_date date,
        manual_override boolean NOT NULL, override_reason text, override_by uuid, override_at timestamptz,
        calculated_score numeric(9,4) NOT NULL, effective_score numeric(9,4) NOT NULL,
        escalation_level smallint NOT NULL, escalated_at timestamptz, ${AUDIT},
        CONSTRAINT pk_order_priority PRIMARY KEY (id),
        CONSTRAINT uq_order_priority_order UNIQUE (tenant_id, production_order_id),
        CONSTRAINT ck_order_priority_level CHECK (priority_level IN ${LEVELS}),
        CONSTRAINT ck_order_priority_importance CHECK (customer_importance BETWEEN 1 AND 5),
        CONSTRAINT ck_order_priority_override CHECK (NOT manual_override OR override_reason IS NOT NULL)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.priority_history (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, production_order_id uuid NOT NULL,
        from_level varchar(20), to_level varchar(20) NOT NULL, from_score numeric(9,4), to_score numeric(9,4),
        source varchar(20) NOT NULL, reason text, changed_by uuid, changed_at timestamptz NOT NULL,
        CONSTRAINT pk_priority_history PRIMARY KEY (id),
        CONSTRAINT ck_priority_history_source CHECK (source IN ('manual', 'override', 'escalation', 'rule'))
      )`);
    await m.exec(
      `CREATE INDEX ix_priority_history_order ON ${S}.priority_history (production_order_id, changed_at)`,
    );

    // -- exceptions --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.planning_exception (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, exception_type varchar(30) NOT NULL,
        severity varchar(10) NOT NULL, status varchar(20) NOT NULL, dedupe_key varchar(300) NOT NULL,
        source_type varchar(40) NOT NULL, source_event_id uuid, source_reference varchar(200),
        resource_type varchar(20), resource_id uuid, item_id uuid, schedule_id uuid,
        affected_operation_ids uuid[] NOT NULL DEFAULT '{}', affected_order_ids uuid[] NOT NULL DEFAULT '{}',
        window_start timestamptz, window_end timestamptz, message text NOT NULL, details jsonb NOT NULL,
        revision_id uuid, resolved_by uuid, resolved_at timestamptz, resolution text, version integer NOT NULL,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        CONSTRAINT pk_planning_exception PRIMARY KEY (id),
        CONSTRAINT uq_planning_exception_dedupe UNIQUE (tenant_id, dedupe_key),
        CONSTRAINT ck_planning_exception_type CHECK (exception_type IN ('machine_breakdown', 'machine_downtime',
          'maintenance_conflict', 'material_shortage', 'workforce_shortage', 'order_changed', 'order_cancelled',
          'quality_hold', 'schedule_delay')),
        CONSTRAINT ck_planning_exception_severity CHECK (severity IN ('critical', 'high', 'medium', 'low')),
        CONSTRAINT ck_planning_exception_status CHECK (status IN ('open', 'acknowledged', 'revision_created',
          'resolved', 'dismissed'))
      )`);
    await m.exec(
      `CREATE INDEX ix_planning_exception_status ON ${S}.planning_exception (tenant_id, site_id, status)`,
    );

    // -- RLS and grants -----------------------------------------------------------------------
    const projections = [
      'site_ref',
      'item_ref',
      'work_center_ref',
      'workstation_ref',
      'machine_ref',
      'machine_status_ref',
      'routing_ref',
      'bom_ref',
      'production_order_ref',
      'operation_progress',
      'employee_ref',
      'employee_planning_profile',
      'maintenance_window',
      'stock_position',
      'incoming_supply',
      'order_material_shortage',
    ];
    const orgTables = ['number_sequence'];
    const plantTables = [
      'planning_calendar',
      'planning_calendar_shift',
      'planning_calendar_exception',
      'resource_capacity_profile',
      'machine_compatibility_rule',
      'operation_labor_requirement',
      'changeover_rule',
      'production_plan',
      'production_plan_order',
      'production_plan_version',
      'plan_evaluation',
      'capacity_plan',
      'material_procurement_request',
      'production_schedule',
      'scheduling_run',
      'schedule_version',
      'scheduled_operation',
      'scheduled_labor_assignment',
      'schedule_conflict',
      'resource_reservation',
      'schedule_revision',
      'schedule_revision_change',
      'order_priority',
      'priority_history',
      'planning_exception',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.enableTenantRls(`${S}.planning_policy`);
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    // production_plan_version stays mutable: the row of the current (draft) revision is refreshed
    // while the plan is edited; earlier revisions are never written again.
    const appendOnly = ['plan_evaluation', 'priority_history', 'material_procurement_request'];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...orgTables,
        ...plantTables.filter((t) => !appendOnly.includes(t)),
        'planning_policy',
      ]),
      appendOnly: q(appendOnly),
    });
    // Replaced by audited commands: lines of drafts, regenerated validation / simulation output,
    // calendar exceptions, projections that are replaced as a whole.
    await m.exec(
      `GRANT DELETE ON ${q([
        'planning_calendar_shift',
        'planning_calendar_exception',
        'production_plan_order',
        'scheduled_operation',
        'scheduled_labor_assignment',
        'schedule_conflict',
        'schedule_revision_change',
        'incoming_supply',
        'order_material_shortage',
      ]).join(', ')} TO ${m.appRole}`,
    );
  },
};
