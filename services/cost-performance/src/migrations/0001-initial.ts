/**
 * cost-performance-service schema (docs/DEV_SECTIONS/K-cost-performance-management.md §5).
 *
 * - Projections: read-only copies of other modules' records, version- or time-guarded.
 * - Source facts: the operational transactions costs are calculated from (inventory ledger entries,
 *   production records, task time, attendance, machine status points, energy readings,
 *   maintenance cost entries). Idempotent on their source keys; never edited by users.
 * - Configuration, rates (effective-dated, approved, no overlap among active rows), periods.
 * - Calculation runs and their immutable results (order cost results and lines, machine period
 *   results, allocation results); the newest per subject is flagged current.
 * - Downtime registry, cost pools and allocation rules, adjustments, data-quality issues and the
 *   recalculation queue.
 *
 * Amounts numeric(20,4); rates numeric(20,6); quantities numeric(18,6); seconds numeric(14,2);
 * ratios numeric(9,6); percentages numeric(9,4).
 */
import type { Migration } from '@mom/service-kit';

const S = 'cost_performance';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;
const PROJ = `version integer NOT NULL, synced_at timestamptz NOT NULL`;
const QTY = 'numeric(18,6)';
const AMT = 'numeric(20,4)';
const RATE = 'numeric(20,6)';
const SEC = 'numeric(14,2)';
const RATIO = 'numeric(9,6)';
const PCT = 'numeric(9,4)';
const CCY = 'char(3)';
const RATE_STATUS = `('draft', 'pending_approval', 'active', 'rejected', 'retired')`;
const APPROVAL = `
  submitted_by uuid, submitted_at timestamptz, decided_by uuid, decided_at timestamptz,
  decision_reason text`;
const CATEGORIES = `('equipment_breakdown', 'preventive_maintenance', 'corrective_maintenance',
  'setup_changeover', 'material_shortage', 'workforce_shortage', 'quality_failure',
  'production_blockage', 'power_interruption', 'planned_shutdown', 'other')`;
const NO_OVERLAP = (t: string) =>
  `CONSTRAINT ex_${t}_active_range EXCLUDE USING gist (tenant_id WITH =, scope_key WITH =,
     daterange(effective_from, effective_to, '[]') WITH &&) WHERE (status = 'active')`;
const EFFECTIVE = (t: string) =>
  `CONSTRAINT ck_${t}_range CHECK (effective_to IS NULL OR effective_to >= effective_from)`;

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
        item_type varchar(20) NOT NULL, base_uom varchar(10) NOT NULL, status varchar(20) NOT NULL, ${PROJ},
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
        status varchar(20) NOT NULL, ${PROJ},
        CONSTRAINT pk_workstation_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, category_id uuid, work_center_id uuid, production_line_id uuid,
        lifecycle_status varchar(30) NOT NULL, workstations jsonb NOT NULL DEFAULT '[]', ${PROJ},
        CONSTRAINT pk_machine_ref PRIMARY KEY (id)
      )`);
    await m.exec(`CREATE INDEX ix_machine_ref_site ON ${S}.machine_ref (tenant_id, site_id)`);
    await m.exec(`
      CREATE TABLE ${S}.employee_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, employee_number varchar(40) NOT NULL,
        display_name varchar(200) NOT NULL, employment_status varchar(20) NOT NULL,
        primary_site_id uuid NOT NULL, job_title_id uuid, department_id uuid, ${PROJ},
        CONSTRAINT pk_employee_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.routing_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, item_id uuid NOT NULL, site_id uuid,
        routing_number varchar(40) NOT NULL, revision integer NOT NULL, status varchar(20) NOT NULL,
        operations jsonb NOT NULL, ${PROJ},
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
      CREATE TABLE ${S}.work_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, order_id uuid NOT NULL,
        operation_id uuid NOT NULL, work_order_number varchar(40) NOT NULL, work_center_id uuid NOT NULL,
        workstation_id uuid, status varchar(30) NOT NULL, planned_quantity ${QTY} NOT NULL,
        actual_start_at timestamptz, actual_end_at timestamptz, ${PROJ},
        CONSTRAINT pk_work_order_ref PRIMARY KEY (id)
      )`);
    await m.exec(`CREATE INDEX ix_work_order_ref_order ON ${S}.work_order_ref (order_id)`);
    await m.exec(
      `CREATE INDEX ix_work_order_ref_ws ON ${S}.work_order_ref (workstation_id, actual_start_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.item_cost_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, standard_cost ${RATE}, as_of timestamptz NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_cost_ref PRIMARY KEY (id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.maintenance_work_order_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid,
        wo_number varchar(40) NOT NULL, title varchar(300), category varchar(30), status varchar(30) NOT NULL,
        source_type varchar(30), breakdown_id uuid, as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_maintenance_work_order_ref PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_maintenance_work_order_ref_machine ON ${S}.maintenance_work_order_ref (machine_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.quality_defect_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, defect_number varchar(40),
        production_order_id uuid, operation_code varchar(40), machine_id uuid, item_id uuid, lot_id uuid,
        quantity ${QTY}, uom varchar(10), disposition varchar(30), defect_code_id uuid, category_code_id uuid,
        severity varchar(20), title varchar(300), status varchar(30) NOT NULL, detected_at timestamptz NOT NULL,
        as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_quality_defect_ref PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_quality_defect_ref_order ON ${S}.quality_defect_ref (production_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.maintenance_downtime_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid,
        downtime_number varchar(40), work_order_id uuid, breakdown_id uuid, is_planned boolean NOT NULL,
        event_category varchar(40), started_at timestamptz NOT NULL, ended_at timestamptz, reason text,
        linked_downtime_id uuid, as_of timestamptz NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_maintenance_downtime_ref PRIMARY KEY (id)
      )`);

    // -- source facts ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.material_cost_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, production_order_id uuid NOT NULL,
        movement_id uuid NOT NULL, movement_number varchar(40), movement_type varchar(30) NOT NULL,
        entry_key varchar(200) NOT NULL, is_reversal boolean NOT NULL, item_id uuid NOT NULL, lot_id uuid,
        quantity ${QTY} NOT NULL, unit_cost ${RATE}, value ${AMT}, occurred_at timestamptz NOT NULL,
        posted_at timestamptz NOT NULL, event_id uuid NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_material_cost_fact PRIMARY KEY (id),
        CONSTRAINT uq_material_cost_fact_entry UNIQUE (tenant_id, movement_id, entry_key)
      )`);
    await m.exec(
      `CREATE INDEX ix_material_cost_fact_order ON ${S}.material_cost_fact (production_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.material_price_point (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, item_id uuid NOT NULL,
        source varchar(10) NOT NULL, movement_id uuid NOT NULL, movement_number varchar(40),
        entry_key varchar(200) NOT NULL, unit_cost ${RATE} NOT NULL, quantity ${QTY} NOT NULL,
        occurred_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_material_price_point PRIMARY KEY (id),
        CONSTRAINT uq_material_price_point UNIQUE (tenant_id, movement_id, entry_key, source),
        CONSTRAINT ck_material_price_point_source CHECK (source IN ('receipt', 'issue'))
      )`);
    await m.exec(
      `CREATE INDEX ix_material_price_point_item ON ${S}.material_price_point (item_id, occurred_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.production_output_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, record_type varchar(30) NOT NULL,
        order_id uuid NOT NULL, operation_id uuid NOT NULL, operation_code varchar(40),
        work_order_id uuid NOT NULL, workstation_id uuid, item_id uuid,
        good_quantity ${QTY} NOT NULL, scrap_quantity ${QTY} NOT NULL, rework_quantity ${QTY} NOT NULL,
        scrap_reason varchar(100), reverses_record_id uuid, occurred_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_production_output_fact PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_production_output_fact_order ON ${S}.production_output_fact (order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_production_output_fact_ws ON ${S}.production_output_fact (workstation_id, occurred_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.labor_time_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, employee_id uuid NOT NULL,
        task_source varchar(30), work_order_id uuid, worked_minutes integer NOT NULL,
        completed_at timestamptz NOT NULL, event_time timestamptz NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_labor_time_fact PRIMARY KEY (id),
        CONSTRAINT ck_labor_time_fact_minutes CHECK (worked_minutes >= 0)
      )`);
    await m.exec(`CREATE INDEX ix_labor_time_fact_wo ON ${S}.labor_time_fact (work_order_id)`);
    await m.exec(
      `CREATE INDEX ix_labor_time_fact_employee ON ${S}.labor_time_fact (employee_id, completed_at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.attendance_time_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, employee_id uuid NOT NULL,
        work_date date NOT NULL, worked_minutes integer NOT NULL, regular_minutes integer NOT NULL,
        overtime_minutes integer NOT NULL, night_minutes integer NOT NULL, event_time timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_attendance_time_fact PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_attendance_time_fact_employee ON ${S}.attendance_time_fact (employee_id, work_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.machine_status_point (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid NOT NULL,
        at timestamptz NOT NULL, status varchar(40) NOT NULL, source_type varchar(30),
        reason_code_id uuid, reason text, event_id uuid NOT NULL, corrected boolean NOT NULL DEFAULT false,
        recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_status_point PRIMARY KEY (id),
        CONSTRAINT uq_machine_status_point UNIQUE (tenant_id, machine_id, at)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.energy_reading_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid NOT NULL,
        meter_id uuid NOT NULL, meter_code varchar(40), reading_type varchar(20) NOT NULL,
        at timestamptz NOT NULL, delta ${QTY} NOT NULL, unit varchar(20), recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_energy_reading_fact PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_energy_reading_fact_machine ON ${S}.energy_reading_fact (machine_id, meter_id, at)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.maintenance_cost_fact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, source_key varchar(200) NOT NULL,
        work_order_id uuid NOT NULL, machine_id uuid, component varchar(30) NOT NULL, amount ${AMT} NOT NULL,
        currency ${CCY} NOT NULL, incurred_at timestamptz NOT NULL, employee_id uuid, minutes integer,
        is_adjustment boolean NOT NULL DEFAULT false, description varchar(300), recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_maintenance_cost_fact PRIMARY KEY (id),
        CONSTRAINT uq_maintenance_cost_fact_source UNIQUE (tenant_id, source_key),
        CONSTRAINT ck_maintenance_cost_fact_component CHECK (component IN
          ('labor', 'spare_parts', 'consumables', 'external_service', 'repair', 'other'))
      )`);
    await m.exec(
      `CREATE INDEX ix_maintenance_cost_fact_machine ON ${S}.maintenance_cost_fact (machine_id, incurred_at)`,
    );

    // -- configuration -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.cost_policy (
        tenant_id uuid NOT NULL, base_currency ${CCY} NOT NULL, inventory_currency ${CCY} NOT NULL,
        money_scale smallint NOT NULL, variance_threshold_pct ${PCT} NOT NULL, oee_target_pct ${PCT} NOT NULL,
        utilization_target_pct ${PCT} NOT NULL, planned_time_basis varchar(20) NOT NULL,
        utilization_basis varchar(20) NOT NULL, charge_setup_time boolean NOT NULL, sod_enabled boolean NOT NULL,
        overtime_premium_enabled boolean NOT NULL, version integer NOT NULL, updated_at timestamptz NOT NULL,
        updated_by uuid,
        CONSTRAINT pk_cost_policy PRIMARY KEY (tenant_id),
        CONSTRAINT ck_cost_policy_basis CHECK (planned_time_basis IN ('calendar', 'status')
          AND utilization_basis IN ('scheduled', 'calendar')),
        CONSTRAINT ck_cost_policy_scale CHECK (money_scale BETWEEN 0 AND 4)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.status_classification (
        tenant_id uuid NOT NULL, operational_status varchar(40) NOT NULL, time_class varchar(20) NOT NULL,
        oee_treatment varchar(20) NOT NULL, downtime_category varchar(40), is_planned boolean NOT NULL,
        updated_at timestamptz NOT NULL, updated_by uuid,
        CONSTRAINT pk_status_classification PRIMARY KEY (tenant_id, operational_status),
        CONSTRAINT ck_status_classification_class CHECK (time_class IN ('operating', 'setup',
          'planned_stop', 'maintenance', 'unplanned_stop', 'idle', 'not_scheduled', 'unknown')),
        CONSTRAINT ck_status_classification_treatment CHECK (oee_treatment IN
          ('operating', 'availability_loss', 'excluded')),
        CONSTRAINT ck_status_classification_category CHECK (downtime_category IS NULL OR downtime_category IN ${CATEGORIES})
      )`);
    await m.exec(`
      CREATE TABLE ${S}.downtime_reason (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        parent_id uuid, category varchar(40) NOT NULL, is_planned boolean NOT NULL,
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_downtime_reason PRIMARY KEY (id),
        CONSTRAINT uq_downtime_reason_code UNIQUE (tenant_id, code),
        CONSTRAINT fk_downtime_reason_parent FOREIGN KEY (parent_id) REFERENCES ${S}.downtime_reason (id),
        CONSTRAINT ck_downtime_reason_category CHECK (category IN ${CATEGORIES}),
        CONSTRAINT ck_downtime_reason_status CHECK (status IN ('active', 'inactive'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.performance_calendar (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, name varchar(200) NOT NULL,
        shifts jsonb NOT NULL, closed_dates jsonb NOT NULL, ${AUDIT},
        CONSTRAINT pk_performance_calendar PRIMARY KEY (id),
        CONSTRAINT uq_performance_calendar_site UNIQUE (tenant_id, site_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.ideal_cycle_time (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, machine_id uuid,
        work_center_id uuid, item_id uuid, seconds_per_unit numeric(14,4) NOT NULL,
        effective_from date NOT NULL, effective_to date, status varchar(20) NOT NULL, notes text, ${AUDIT},
        CONSTRAINT pk_ideal_cycle_time PRIMARY KEY (id),
        CONSTRAINT ck_ideal_cycle_time_target CHECK ((machine_id IS NULL) <> (work_center_id IS NULL)),
        CONSTRAINT ck_ideal_cycle_time_seconds CHECK (seconds_per_unit > 0),
        CONSTRAINT ck_ideal_cycle_time_status CHECK (status IN ('active', 'inactive')),
        ${EFFECTIVE('ideal_cycle_time')}
      )`);
    await m.exec(
      `CREATE INDEX ix_ideal_cycle_time_target ON ${S}.ideal_cycle_time (machine_id, work_center_id, item_id)`,
    );

    // -- rates, standard costs, exchange rates, periods ----------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.labor_cost_rate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, scope varchar(20) NOT NULL,
        scope_id uuid, scope_key varchar(100) NOT NULL, currency ${CCY} NOT NULL,
        regular_hourly ${RATE} NOT NULL, overtime_multiplier numeric(9,4) NOT NULL,
        shift_allowance_hourly ${RATE} NOT NULL, employer_burden_pct ${PCT} NOT NULL,
        effective_from date NOT NULL, effective_to date, status varchar(20) NOT NULL, notes text, ${APPROVAL},
        ${AUDIT},
        CONSTRAINT pk_labor_cost_rate PRIMARY KEY (id),
        CONSTRAINT ck_labor_cost_rate_scope CHECK (scope IN ('employee', 'job_title', 'department', 'site')
          AND ((scope = 'site') = (scope_id IS NULL))),
        CONSTRAINT ck_labor_cost_rate_amounts CHECK (regular_hourly >= 0 AND shift_allowance_hourly >= 0
          AND employer_burden_pct >= 0 AND overtime_multiplier >= 1),
        CONSTRAINT ck_labor_cost_rate_status CHECK (status IN ${RATE_STATUS}),
        ${EFFECTIVE('labor_cost_rate')},
        ${NO_OVERLAP('labor_cost_rate')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.machine_cost_rate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, scope varchar(20) NOT NULL,
        scope_id uuid, scope_key varchar(100) NOT NULL, currency ${CCY} NOT NULL, method varchar(20) NOT NULL,
        operating_hourly ${RATE} NOT NULL, consumables_hourly ${RATE} NOT NULL, energy_rate_per_kwh ${RATE},
        energy_included boolean NOT NULL, tooling_per_unit ${RATE} NOT NULL, downtime_hourly ${RATE} NOT NULL,
        effective_from date NOT NULL, effective_to date, status varchar(20) NOT NULL, notes text, ${APPROVAL},
        ${AUDIT},
        CONSTRAINT pk_machine_cost_rate PRIMARY KEY (id),
        CONSTRAINT ck_machine_cost_rate_scope CHECK (scope IN ('machine', 'work_center', 'site')
          AND ((scope = 'site') = (scope_id IS NULL))),
        CONSTRAINT ck_machine_cost_rate_method CHECK (method IN ('hourly', 'metered', 'hybrid')
          AND (method = 'hourly' OR (NOT energy_included AND energy_rate_per_kwh IS NOT NULL))),
        CONSTRAINT ck_machine_cost_rate_amounts CHECK (operating_hourly >= 0 AND consumables_hourly >= 0
          AND tooling_per_unit >= 0 AND downtime_hourly >= 0 AND COALESCE(energy_rate_per_kwh, 0) >= 0),
        CONSTRAINT ck_machine_cost_rate_status CHECK (status IN ${RATE_STATUS}),
        ${EFFECTIVE('machine_cost_rate')},
        ${NO_OVERLAP('machine_cost_rate')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.standard_cost (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, item_id uuid NOT NULL,
        scope_key varchar(100) NOT NULL, currency ${CCY} NOT NULL, material_per_unit ${RATE} NOT NULL,
        labor_per_unit ${RATE} NOT NULL, machine_per_unit ${RATE} NOT NULL, overhead_per_unit ${RATE} NOT NULL,
        effective_from date NOT NULL, effective_to date, status varchar(20) NOT NULL, notes text, ${APPROVAL},
        ${AUDIT},
        CONSTRAINT pk_standard_cost PRIMARY KEY (id),
        CONSTRAINT ck_standard_cost_amounts CHECK (material_per_unit >= 0 AND labor_per_unit >= 0
          AND machine_per_unit >= 0 AND overhead_per_unit >= 0),
        CONSTRAINT ck_standard_cost_status CHECK (status IN ${RATE_STATUS}),
        ${EFFECTIVE('standard_cost')},
        ${NO_OVERLAP('standard_cost')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.exchange_rate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, from_currency ${CCY} NOT NULL, to_currency ${CCY} NOT NULL,
        rate numeric(20,10) NOT NULL, effective_date date NOT NULL, source varchar(100) NOT NULL,
        created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_exchange_rate PRIMARY KEY (id),
        CONSTRAINT uq_exchange_rate UNIQUE (tenant_id, from_currency, to_currency, effective_date),
        CONSTRAINT ck_exchange_rate CHECK (rate > 0 AND from_currency <> to_currency)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.cost_period (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, period char(7) NOT NULL,
        start_date date NOT NULL, end_date date NOT NULL, status varchar(20) NOT NULL,
        closed_by uuid, closed_at timestamptz, ${AUDIT},
        CONSTRAINT pk_cost_period PRIMARY KEY (id),
        CONSTRAINT uq_cost_period UNIQUE (tenant_id, site_id, period),
        CONSTRAINT ck_cost_period_status CHECK (status IN ('open', 'closed'))
      )`);

    // -- runs and results ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.calculation_run (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_type varchar(30) NOT NULL,
        subject_type varchar(30) NOT NULL, subject_id uuid, period_start date, period_end date,
        status varchar(30) NOT NULL, method_version varchar(40) NOT NULL, config_version integer NOT NULL,
        input_digest varchar(64), inputs jsonb NOT NULL DEFAULT '{}', reason text,
        supersedes_run_id uuid, superseded_by_run_id uuid, issue_count integer NOT NULL DEFAULT 0, error text,
        triggered_by uuid, started_at timestamptz NOT NULL, completed_at timestamptz,
        CONSTRAINT pk_calculation_run PRIMARY KEY (id),
        CONSTRAINT ck_calculation_run_type CHECK (run_type IN
          ('production_order_cost', 'machine_performance', 'allocation')),
        CONSTRAINT ck_calculation_run_status CHECK (status IN ('pending', 'running', 'completed',
          'partially_completed', 'failed', 'superseded'))
      )`);
    await m.exec(
      `CREATE INDEX ix_calculation_run_subject ON ${S}.calculation_run (tenant_id, subject_id, run_type, started_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_calculation_run_recent ON ${S}.calculation_run (tenant_id, started_at DESC)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.production_cost_result (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_id uuid NOT NULL,
        order_id uuid NOT NULL, item_id uuid NOT NULL, is_current boolean NOT NULL, order_status varchar(20) NOT NULL,
        currency ${CCY} NOT NULL, planned_quantity ${QTY} NOT NULL, finished_good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL, rework_quantity ${QTY} NOT NULL,
        actual_material ${AMT}, actual_labor ${AMT}, actual_machine ${AMT}, actual_overhead ${AMT},
        actual_adjustment ${AMT}, actual_total ${AMT},
        std_material ${AMT}, std_labor ${AMT}, std_machine ${AMT}, std_overhead ${AMT}, std_total ${AMT},
        planned_material ${AMT}, planned_labor ${AMT}, planned_machine ${AMT}, planned_total ${AMT},
        cost_per_unit ${RATE}, standard_cost_per_unit ${RATE}, variance_vs_standard ${AMT},
        variance_vs_planned ${AMT}, scrap_loss ${AMT}, rework_estimated ${AMT},
        completeness varchar(20) NOT NULL, incomplete_components text[] NOT NULL DEFAULT '{}',
        issue_count integer NOT NULL, material_variances jsonb NOT NULL, labor_variances jsonb NOT NULL,
        activity_from timestamptz, activity_to timestamptz, calculated_at timestamptz NOT NULL,
        CONSTRAINT pk_production_cost_result PRIMARY KEY (id),
        CONSTRAINT uq_production_cost_result_run UNIQUE (run_id, order_id),
        CONSTRAINT fk_production_cost_result_run FOREIGN KEY (run_id) REFERENCES ${S}.calculation_run (id),
        CONSTRAINT ck_production_cost_result_completeness CHECK (completeness IN ('complete', 'partial', 'incomplete'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_production_cost_result_current ON ${S}.production_cost_result (tenant_id, order_id) WHERE is_current`,
    );
    await m.exec(
      `CREATE INDEX ix_production_cost_result_site ON ${S}.production_cost_result (tenant_id, site_id, activity_to) WHERE is_current`,
    );
    await m.exec(`
      CREATE TABLE ${S}.cost_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_id uuid NOT NULL,
        result_id uuid NOT NULL, order_id uuid NOT NULL, cost_type varchar(20) NOT NULL,
        component varchar(20) NOT NULL, classification varchar(20) NOT NULL, is_analysis boolean NOT NULL,
        operation_code varchar(40), machine_id uuid, workstation_id uuid, employee_id uuid, item_id uuid,
        lot_id uuid, source_type varchar(30) NOT NULL, source_id uuid, source_ref varchar(100),
        quantity numeric(20,6), uom varchar(10), rate ${RATE}, amount ${AMT}, currency ${CCY} NOT NULL,
        method varchar(40) NOT NULL, rate_id uuid, occurred_at timestamptz, notes text,
        CONSTRAINT pk_cost_line PRIMARY KEY (id),
        CONSTRAINT fk_cost_line_result FOREIGN KEY (result_id) REFERENCES ${S}.production_cost_result (id),
        CONSTRAINT ck_cost_line_type CHECK (cost_type IN ('actual', 'standard', 'planned', 'estimated')),
        CONSTRAINT ck_cost_line_component CHECK (component IN ('material', 'labor', 'machine', 'overhead',
          'adjustment', 'scrap_loss', 'rework')),
        CONSTRAINT ck_cost_line_classification CHECK (classification IN ('direct', 'indirect',
          'quality_loss', 'maintenance'))
      )`);
    await m.exec(`CREATE INDEX ix_cost_line_result ON ${S}.cost_line (result_id)`);
    await m.exec(`CREATE INDEX ix_cost_line_machine ON ${S}.cost_line (machine_id, occurred_at)`);
    await m.exec(`CREATE INDEX ix_cost_line_item ON ${S}.cost_line (item_id)`);
    await m.exec(`
      CREATE TABLE ${S}.machine_period_result (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_id uuid NOT NULL,
        machine_id uuid NOT NULL, bucket varchar(10) NOT NULL, bucket_label varchar(60) NOT NULL,
        bucket_start timestamptz NOT NULL, bucket_end timestamptz NOT NULL, is_current boolean NOT NULL,
        calendar_s ${SEC} NOT NULL, scheduled_s ${SEC} NOT NULL, planned_production_s ${SEC} NOT NULL,
        operating_s ${SEC} NOT NULL, setup_s ${SEC} NOT NULL, planned_stop_s ${SEC} NOT NULL,
        maintenance_s ${SEC} NOT NULL, unplanned_stop_s ${SEC} NOT NULL, idle_s ${SEC} NOT NULL,
        not_scheduled_s ${SEC} NOT NULL, unknown_s ${SEC} NOT NULL, availability_loss_s ${SEC} NOT NULL,
        excluded_s ${SEC} NOT NULL,
        total_count ${QTY} NOT NULL, good_count ${QTY} NOT NULL, scrap_count ${QTY} NOT NULL,
        rework_count ${QTY} NOT NULL, ideal_s ${SEC},
        availability ${RATIO}, performance ${RATIO}, quality ${RATIO}, oee ${RATIO}, utilization ${RATIO},
        calendar_utilization ${RATIO}, suspect boolean NOT NULL,
        operating_cost ${AMT}, energy_kwh ${QTY}, energy_cost ${AMT}, currency ${CCY} NOT NULL,
        downtime_events integer NOT NULL, losses jsonb NOT NULL, completeness varchar(20) NOT NULL,
        issues jsonb NOT NULL, ideal_source varchar(40), calculated_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_period_result PRIMARY KEY (id),
        CONSTRAINT uq_machine_period_result_run UNIQUE (run_id, machine_id, bucket, bucket_start),
        CONSTRAINT fk_machine_period_result_run FOREIGN KEY (run_id) REFERENCES ${S}.calculation_run (id),
        CONSTRAINT ck_machine_period_result_bucket CHECK (bucket IN ('day', 'shift')),
        CONSTRAINT ck_machine_period_result_completeness CHECK (completeness IN ('complete', 'partial', 'incomplete'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_machine_period_result_current ON ${S}.machine_period_result (tenant_id, machine_id, bucket, bucket_start) WHERE is_current`,
    );
    await m.exec(
      `CREATE INDEX ix_machine_period_result_site ON ${S}.machine_period_result (tenant_id, site_id, bucket, bucket_start) WHERE is_current`,
    );

    // -- downtime registry -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.downtime_event (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, number varchar(40) NOT NULL,
        machine_id uuid, production_line_id uuid, started_at timestamptz NOT NULL, ended_at timestamptz,
        category varchar(40) NOT NULL, reason_id uuid, is_planned boolean NOT NULL, status varchar(20) NOT NULL,
        source varchar(20) NOT NULL, source_refs jsonb NOT NULL DEFAULT '[]', operational_status varchar(40),
        resources_reason_code_id uuid, maintenance_work_order_id uuid,
        production_order_ids uuid[] NOT NULL DEFAULT '{}', evidence_document_ids uuid[] NOT NULL DEFAULT '{}',
        reported_by uuid, verified_by uuid, verified_at timestamptz, resolution text, notes text, ${AUDIT},
        CONSTRAINT pk_downtime_event PRIMARY KEY (id),
        CONSTRAINT uq_downtime_event_number UNIQUE (tenant_id, number),
        CONSTRAINT fk_downtime_event_reason FOREIGN KEY (reason_id) REFERENCES ${S}.downtime_reason (id),
        CONSTRAINT ck_downtime_event_target CHECK (machine_id IS NOT NULL OR production_line_id IS NOT NULL),
        CONSTRAINT ck_downtime_event_range CHECK (ended_at IS NULL OR ended_at > started_at),
        CONSTRAINT ck_downtime_event_category CHECK (category IN ${CATEGORIES}),
        CONSTRAINT ck_downtime_event_status CHECK (status IN ('open', 'closed', 'verified')),
        CONSTRAINT ck_downtime_event_source CHECK (source IN ('resources', 'maintenance', 'manual'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_downtime_event_machine_start ON ${S}.downtime_event (tenant_id, machine_id, started_at) WHERE machine_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_downtime_event_site ON ${S}.downtime_event (tenant_id, site_id, started_at)`,
    );

    // -- allocation and adjustments --------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.cost_pool (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, pool_type varchar(30) NOT NULL,
        description varchar(500) NOT NULL, period_start date NOT NULL, period_end date NOT NULL,
        amount ${AMT} NOT NULL, currency ${CCY} NOT NULL, status varchar(20) NOT NULL,
        source_reference varchar(200), current_run_id uuid, ${AUDIT},
        CONSTRAINT pk_cost_pool PRIMARY KEY (id),
        CONSTRAINT ck_cost_pool_type CHECK (pool_type IN ('overhead', 'indirect_labor', 'facility',
          'shared_machine', 'maintenance', 'other')),
        CONSTRAINT ck_cost_pool_status CHECK (status IN ('open', 'allocated', 'cancelled')),
        CONSTRAINT ck_cost_pool_amount CHECK (amount >= 0 AND period_end >= period_start)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.allocation_rule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, pool_type varchar(30) NOT NULL, driver varchar(30) NOT NULL,
        classification varchar(20) NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_allocation_rule PRIMARY KEY (id),
        CONSTRAINT uq_allocation_rule_code UNIQUE (tenant_id, site_id, code),
        CONSTRAINT ck_allocation_rule_driver CHECK (driver IN ('machine_hours', 'labor_hours',
          'good_quantity', 'direct_cost')),
        CONSTRAINT ck_allocation_rule_status CHECK (status IN ('active', 'inactive'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.allocation_result (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_id uuid NOT NULL,
        pool_id uuid NOT NULL, rule_id uuid NOT NULL, order_id uuid NOT NULL, driver varchar(30) NOT NULL,
        driver_quantity numeric(20,6) NOT NULL, driver_total numeric(20,6) NOT NULL, rate numeric(28,12) NOT NULL,
        amount ${AMT} NOT NULL, currency ${CCY} NOT NULL, classification varchar(20) NOT NULL,
        is_current boolean NOT NULL, created_at timestamptz NOT NULL,
        CONSTRAINT pk_allocation_result PRIMARY KEY (id),
        CONSTRAINT uq_allocation_result_run UNIQUE (run_id, order_id),
        CONSTRAINT fk_allocation_result_run FOREIGN KEY (run_id) REFERENCES ${S}.calculation_run (id),
        CONSTRAINT fk_allocation_result_pool FOREIGN KEY (pool_id) REFERENCES ${S}.cost_pool (id),
        CONSTRAINT fk_allocation_result_rule FOREIGN KEY (rule_id) REFERENCES ${S}.allocation_rule (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_allocation_result_order ON ${S}.allocation_result (order_id) WHERE is_current`,
    );
    await m.exec(`
      CREATE TABLE ${S}.cost_adjustment (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, number varchar(40) NOT NULL,
        order_id uuid NOT NULL, component varchar(20) NOT NULL, classification varchar(20) NOT NULL,
        amount ${AMT} NOT NULL, currency ${CCY} NOT NULL, reason text NOT NULL, status varchar(20) NOT NULL,
        reverses_id uuid, ${APPROVAL}, ${AUDIT},
        CONSTRAINT pk_cost_adjustment PRIMARY KEY (id),
        CONSTRAINT uq_cost_adjustment_number UNIQUE (tenant_id, number),
        CONSTRAINT fk_cost_adjustment_reverses FOREIGN KEY (reverses_id) REFERENCES ${S}.cost_adjustment (id),
        CONSTRAINT ck_cost_adjustment_status CHECK (status IN ('draft', 'pending_approval', 'approved',
          'rejected', 'cancelled')),
        CONSTRAINT ck_cost_adjustment_amount CHECK (amount <> 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_cost_adjustment_reverses ON ${S}.cost_adjustment (reverses_id) WHERE reverses_id IS NOT NULL AND status <> 'cancelled' AND status <> 'rejected'`,
    );
    await m.exec(`CREATE INDEX ix_cost_adjustment_order ON ${S}.cost_adjustment (order_id)`);

    // -- data quality, queue, numbering ----------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.data_quality_issue (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, run_id uuid,
        subject_type varchar(30) NOT NULL, subject_id uuid NOT NULL,
        subject_day date NOT NULL DEFAULT '1970-01-01', code varchar(60) NOT NULL, severity varchar(10) NOT NULL, message text NOT NULL, details jsonb NOT NULL DEFAULT '{}',
        status varchar(20) NOT NULL, occurrences integer NOT NULL, first_seen_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL, resolved_at timestamptz, resolved_by uuid,
        CONSTRAINT pk_data_quality_issue PRIMARY KEY (id),
        CONSTRAINT ck_data_quality_issue_severity CHECK (severity IN ('error', 'warning', 'info')),
        CONSTRAINT ck_data_quality_issue_status CHECK (status IN ('open', 'resolved'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_data_quality_issue_open ON ${S}.data_quality_issue (tenant_id, subject_type, subject_id, subject_day, code) WHERE status = 'open'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.recalculation_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, subject_type varchar(30) NOT NULL,
        subject_id uuid NOT NULL, day date NOT NULL DEFAULT '1970-01-01', reason varchar(200) NOT NULL,
        requested_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0, not_before timestamptz NOT NULL,
        last_error text,
        CONSTRAINT pk_recalculation_request PRIMARY KEY (id),
        CONSTRAINT uq_recalculation_request UNIQUE (tenant_id, subject_type, subject_id, day),
        CONSTRAINT ck_recalculation_request_type CHECK (subject_type IN ('production_order', 'machine_day'))
      )`);
    await m.exec(
      `CREATE INDEX ix_recalculation_request_due ON ${S}.recalculation_request (not_before)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, kind varchar(20) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, kind)
      )`);

    // -- security ---------------------------------------------------------------------------------
    const projections = [
      'site_ref',
      'item_ref',
      'work_center_ref',
      'workstation_ref',
      'machine_ref',
      'employee_ref',
      'routing_ref',
      'bom_ref',
      'production_order_ref',
      'work_order_ref',
      'item_cost_ref',
      'maintenance_work_order_ref',
      'quality_defect_ref',
      'maintenance_downtime_ref',
    ];
    const orgTables = [
      'cost_policy',
      'status_classification',
      'downtime_reason',
      'exchange_rate',
      'recalculation_request',
      'number_sequence',
    ];
    const plantTables = [
      'material_cost_fact',
      'material_price_point',
      'production_output_fact',
      'labor_time_fact',
      'attendance_time_fact',
      'machine_status_point',
      'energy_reading_fact',
      'maintenance_cost_fact',
      'performance_calendar',
      'ideal_cycle_time',
      'labor_cost_rate',
      'machine_cost_rate',
      'standard_cost',
      'cost_period',
      'calculation_run',
      'production_cost_result',
      'cost_line',
      'machine_period_result',
      'downtime_event',
      'cost_pool',
      'allocation_rule',
      'allocation_result',
      'cost_adjustment',
      'data_quality_issue',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([...projections, ...orgTables, ...plantTables]),
    });
    // Replaced as a whole by audited commands or processed queues.
    await m.exec(
      `GRANT DELETE ON ${q(['recalculation_request', 'status_classification']).join(', ')} TO ${m.appRole}`,
    );
  },
};
