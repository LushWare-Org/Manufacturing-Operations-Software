/**
 * Machine & Asset Management schema (docs/DEV_SECTIONS/C-machine-asset-management.md §3).
 *
 * Integrity is enforced by the database, not only by the application:
 * - composite foreign keys carry (tenant_id[, site_id]) so no row can reference another
 *   organization's or another plant's row;
 * - exclusion constraints keep status intervals contiguous-safe (never overlapping) and
 *   exclusive availability periods disjoint;
 * - partial unique indexes allow exactly one current location, specification revision,
 *   capability revision and open status interval;
 * - history tables are append-only for the app role, with column-level UPDATE grants only
 *   for the columns that close a row or record a correction;
 * - one invariant trigger prevents location cycles.
 *
 * Telemetry readings live in a monthly range-partitioned table (§3.9).
 */
import type { Migration } from '@mom/service-kit';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const CODE = (table: string, column = 'code') =>
  `CONSTRAINT ck_${table}_${column} CHECK (${column} ~ '^[A-Z0-9][A-Z0-9._/-]{0,39}$')`;
const STATUS = (table: string) =>
  `CONSTRAINT ck_${table}_status CHECK (status IN ('active', 'inactive'))`;
const IN = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

const OPERATIONAL = IN([
  'running',
  'idle',
  'setup',
  'changeover',
  'planned_downtime',
  'unplanned_downtime',
  'under_maintenance',
  'faulted',
  'waiting_for_material',
  'waiting_for_operator',
  'waiting_for_production',
  'offline',
  'unknown',
]);
const STATUS_SOURCES = IN([
  'manual',
  'sensor',
  'integration',
  'production',
  'maintenance',
  'system',
]);

/** Org-level catalog table with the shared columns plus `extra` column definitions. */
function catalog(table: string, extra = '', extraConstraints = ''): string {
  return `
    CREATE TABLE resources.${table} (
      id uuid NOT NULL,
      tenant_id uuid NOT NULL,
      code varchar(40) NOT NULL,
      name varchar(200) NOT NULL,
      description text,
      ${extra}
      status varchar(20) NOT NULL,
      ${AUDIT},
      CONSTRAINT pk_${table} PRIMARY KEY (id),
      CONSTRAINT uq_${table}_tenant_code UNIQUE (tenant_id, code),
      CONSTRAINT uq_${table}_tenant_id UNIQUE (tenant_id, id),
      ${STATUS(table)},
      ${extraConstraints}
      ${CODE(table)}
    )`;
}

export const CATALOG_TABLES = [
  'machine_category',
  'machine_manufacturer',
  'machine_downtime_reason',
  'capability_definition',
  'machine_specification_definition',
];

/** Plant-owned tables (restrictive site_scope policy). */
export const PLANT_TABLES = [
  'asset_location',
  'machine',
  'machine_location_history',
  'machine_workstation_assignment',
  'machine_specification',
  'machine_capability',
  'machine_capability_limit',
  'machine_state_interval',
  'machine_availability_period',
  'machine_meter',
  'machine_meter_reading',
  'sensor_integration',
  'sensor',
  'machine_sensor_reading',
  'machine_sensor_reading_hourly',
  'sensor_threshold',
  'sensor_threshold_violation',
  'sensor_connectivity_event',
  'machine_event',
];

export const machineAsset: Migration = {
  id: '0002_machine_asset',
  async up(m) {
    // gist operator classes for uuid equality in exclusion constraints (trusted extension).
    await m.exec('CREATE EXTENSION IF NOT EXISTS btree_gist');

    // Workstations become targets of plant-safe composite foreign keys.
    await m.exec(`ALTER TABLE resources.workstation
      ADD CONSTRAINT uq_workstation_tenant_site_id UNIQUE (tenant_id, site_id, id)`);

    // -- projection of organization departments -------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.department_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_department_ref PRIMARY KEY (id),
        CONSTRAINT uq_department_ref_tenant_id UNIQUE (tenant_id, id)
      )`);

    // -- catalogs ---------------------------------------------------------------------------------
    await m.exec(catalog('machine_category'));
    await m.exec(
      catalog(
        'machine_manufacturer',
        'website varchar(300), country_code varchar(2),',
        "CONSTRAINT ck_machine_manufacturer_country CHECK (country_code ~ '^[A-Z]{2}$'),",
      ),
    );
    await m.exec(
      catalog(
        'machine_downtime_reason',
        'reason_category varchar(20) NOT NULL,',
        `CONSTRAINT ck_machine_downtime_reason_category CHECK (reason_category IN (${IN(['planned', 'unplanned', 'maintenance', 'external', 'quality', 'other'])})),`,
      ),
    );
    await m.exec(
      catalog(
        'capability_definition',
        'capability_type varchar(20) NOT NULL,',
        `CONSTRAINT ck_capability_definition_type CHECK (capability_type IN (${IN(['process', 'material', 'dimension', 'weight', 'precision', 'speed', 'power', 'other'])})),`,
      ),
    );
    await m.exec(
      catalog(
        'machine_specification_definition',
        `category_id uuid,
         value_kind varchar(10) NOT NULL,
         unit varchar(20),
         is_critical boolean NOT NULL,
         sort_order integer NOT NULL,`,
        `CONSTRAINT fk_machine_specification_definition_category FOREIGN KEY (tenant_id, category_id)
           REFERENCES resources.machine_category (tenant_id, id),
         CONSTRAINT ck_machine_specification_definition_kind CHECK (value_kind IN ('numeric', 'text', 'boolean')),`,
      ),
    );

    // -- locations --------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.asset_location (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        parent_location_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        location_type varchar(20) NOT NULL,
        description text,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_asset_location PRIMARY KEY (id),
        CONSTRAINT uq_asset_location_site_code UNIQUE (tenant_id, site_id, code),
        CONSTRAINT uq_asset_location_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_asset_location_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT fk_asset_location_parent FOREIGN KEY (tenant_id, site_id, parent_location_id)
          REFERENCES resources.asset_location (tenant_id, site_id, id),
        CONSTRAINT ck_asset_location_not_own_parent CHECK (parent_location_id IS NULL OR parent_location_id <> id),
        CONSTRAINT ck_asset_location_type CHECK (location_type IN (${IN(['building', 'floor', 'area', 'zone', 'line_area', 'cell', 'room', 'yard', 'other'])})),
        ${STATUS('asset_location')},
        ${CODE('asset_location')}
      )`);
    await m.exec(
      'CREATE INDEX ix_asset_location_parent ON resources.asset_location (parent_location_id) WHERE parent_location_id IS NOT NULL',
    );
    // Invariant guard: a location can never become its own ancestor.
    await m.exec(`
      CREATE FUNCTION resources.asset_location_no_cycle() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        current_id uuid := NEW.parent_location_id;
        depth integer := 0;
      BEGIN
        WHILE current_id IS NOT NULL LOOP
          IF current_id = NEW.id OR depth > 64 THEN
            RAISE EXCEPTION 'location hierarchy cycle' USING
              ERRCODE = '23514', CONSTRAINT = 'ck_asset_location_no_cycle';
          END IF;
          SELECT parent_location_id INTO current_id FROM resources.asset_location WHERE id = current_id;
          depth := depth + 1;
        END LOOP;
        RETURN NEW;
      END $$`);
    await m.exec(`
      CREATE TRIGGER trg_asset_location_no_cycle
        BEFORE INSERT OR UPDATE OF parent_location_id ON resources.asset_location
        FOR EACH ROW EXECUTE FUNCTION resources.asset_location_no_cycle()`);

    // -- machine registry -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_code varchar(40) NOT NULL,
        asset_number varchar(60),
        name varchar(200) NOT NULL,
        description text,
        category_id uuid NOT NULL,
        manufacturer_id uuid,
        model varchar(120),
        serial_number varchar(120),
        year_built integer,
        ownership_type varchar(20) NOT NULL,
        owner_name varchar(200),
        purchase_date date,
        installation_date date,
        commissioning_date date,
        warranty_start_date date,
        warranty_end_date date,
        criticality varchar(1) NOT NULL,
        parent_machine_id uuid,
        location_id uuid,
        work_center_id uuid,
        production_line_id uuid,
        department_id uuid,
        lifecycle_status varchar(30) NOT NULL,
        operational_status varchar(30) NOT NULL,
        status_since timestamptz NOT NULL,
        status_source varchar(20) NOT NULL,
        status_reason_code_id uuid,
        status_reason text,
        status_mode varchar(20) NOT NULL,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_machine PRIMARY KEY (id),
        CONSTRAINT uq_machine_tenant_code UNIQUE (tenant_id, machine_code),
        CONSTRAINT uq_machine_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_machine_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT fk_machine_category FOREIGN KEY (tenant_id, category_id)
          REFERENCES resources.machine_category (tenant_id, id),
        CONSTRAINT fk_machine_manufacturer FOREIGN KEY (tenant_id, manufacturer_id)
          REFERENCES resources.machine_manufacturer (tenant_id, id),
        CONSTRAINT fk_machine_department FOREIGN KEY (tenant_id, department_id)
          REFERENCES resources.department_ref (tenant_id, id),
        CONSTRAINT fk_machine_status_reason FOREIGN KEY (tenant_id, status_reason_code_id)
          REFERENCES resources.machine_downtime_reason (tenant_id, id),
        CONSTRAINT fk_machine_location FOREIGN KEY (tenant_id, site_id, location_id)
          REFERENCES resources.asset_location (tenant_id, site_id, id),
        CONSTRAINT fk_machine_work_center FOREIGN KEY (tenant_id, site_id, work_center_id)
          REFERENCES resources.work_center (tenant_id, site_id, id),
        CONSTRAINT fk_machine_production_line FOREIGN KEY (tenant_id, site_id, production_line_id)
          REFERENCES resources.production_line (tenant_id, site_id, id),
        CONSTRAINT fk_machine_parent FOREIGN KEY (tenant_id, site_id, parent_machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT ck_machine_not_own_parent CHECK (parent_machine_id IS NULL OR parent_machine_id <> id),
        CONSTRAINT ck_machine_warranty CHECK (warranty_end_date IS NULL OR warranty_start_date IS NULL OR warranty_end_date >= warranty_start_date),
        CONSTRAINT ck_machine_ownership CHECK (ownership_type IN (${IN(['owned', 'leased', 'rented', 'customer_owned', 'other'])})),
        CONSTRAINT ck_machine_criticality CHECK (criticality IN ('A', 'B', 'C')),
        CONSTRAINT ck_machine_lifecycle CHECK (lifecycle_status IN (${IN(['registered', 'commissioning', 'active', 'temporarily_decommissioned', 'retired', 'disposed'])})),
        CONSTRAINT ck_machine_operational_status CHECK (operational_status IN (${OPERATIONAL})),
        CONSTRAINT ck_machine_status_source CHECK (status_source IN (${STATUS_SOURCES})),
        CONSTRAINT ck_machine_status_mode CHECK (status_mode IN ('manual', 'automatic', 'production')),
        CONSTRAINT ck_machine_year CHECK (year_built IS NULL OR year_built BETWEEN 1900 AND 2200),
        ${CODE('machine', 'machine_code')}
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_asset_number ON resources.machine (tenant_id, asset_number) WHERE asset_number IS NOT NULL',
    );
    // Serial numbers are unique per manufacturer (§4.1).
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_serial ON resources.machine (tenant_id, manufacturer_id, serial_number) WHERE serial_number IS NOT NULL AND manufacturer_id IS NOT NULL',
    );
    await m.exec(
      'CREATE INDEX ix_machine_site_status ON resources.machine (tenant_id, site_id, lifecycle_status, operational_status)',
    );
    await m.exec(
      'CREATE INDEX ix_machine_location ON resources.machine (location_id) WHERE location_id IS NOT NULL',
    );
    await m.exec('CREATE INDEX ix_machine_category ON resources.machine (tenant_id, category_id)');

    await m.exec(`
      CREATE TABLE resources.machine_location_history (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        from_location_id uuid,
        to_location_id uuid NOT NULL,
        effective_from timestamptz NOT NULL,
        effective_to timestamptz,
        reason text,
        moved_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_location_history PRIMARY KEY (id),
        CONSTRAINT fk_machine_location_history_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_location_history_from FOREIGN KEY (tenant_id, site_id, from_location_id)
          REFERENCES resources.asset_location (tenant_id, site_id, id),
        CONSTRAINT fk_machine_location_history_to FOREIGN KEY (tenant_id, site_id, to_location_id)
          REFERENCES resources.asset_location (tenant_id, site_id, id),
        CONSTRAINT ck_machine_location_history_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_location_history_current ON resources.machine_location_history (machine_id) WHERE effective_to IS NULL',
    );
    await m.exec(
      'CREATE INDEX ix_machine_location_history_machine ON resources.machine_location_history (machine_id, effective_from)',
    );

    await m.exec(`
      CREATE TABLE resources.machine_workstation_assignment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        workstation_id uuid NOT NULL,
        assignment_type varchar(20) NOT NULL,
        effective_from timestamptz NOT NULL,
        effective_to timestamptz,
        reason text,
        created_by uuid,
        ended_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_workstation_assignment PRIMARY KEY (id),
        CONSTRAINT fk_machine_workstation_assignment_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_workstation_assignment_workstation FOREIGN KEY (tenant_id, site_id, workstation_id)
          REFERENCES resources.workstation (tenant_id, site_id, id),
        CONSTRAINT ck_machine_workstation_assignment_type CHECK (assignment_type IN ('primary', 'secondary', 'alternative')),
        CONSTRAINT ck_machine_workstation_assignment_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_mwa_active_pair ON resources.machine_workstation_assignment (machine_id, workstation_id) WHERE effective_to IS NULL',
    );
    await m.exec(
      "CREATE UNIQUE INDEX uq_mwa_workstation_primary ON resources.machine_workstation_assignment (workstation_id) WHERE effective_to IS NULL AND assignment_type = 'primary'",
    );
    await m.exec(
      "CREATE UNIQUE INDEX uq_mwa_machine_primary ON resources.machine_workstation_assignment (machine_id) WHERE effective_to IS NULL AND assignment_type = 'primary'",
    );

    // -- specifications and capabilities ----------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine_specification (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        definition_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        value_kind varchar(10) NOT NULL,
        numeric_value numeric(18,6),
        text_value varchar(500),
        boolean_value boolean,
        unit varchar(20),
        minimum_value numeric(18,6),
        maximum_value numeric(18,6),
        source varchar(20) NOT NULL,
        is_critical boolean NOT NULL,
        effective_from timestamptz NOT NULL,
        effective_to timestamptz,
        supersedes_id uuid,
        change_reason text,
        created_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_specification PRIMARY KEY (id),
        CONSTRAINT fk_machine_specification_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_specification_definition FOREIGN KEY (tenant_id, definition_id)
          REFERENCES resources.machine_specification_definition (tenant_id, id),
        CONSTRAINT fk_machine_specification_supersedes FOREIGN KEY (supersedes_id)
          REFERENCES resources.machine_specification (id),
        CONSTRAINT ck_machine_specification_kind CHECK (
          (value_kind = 'numeric' AND numeric_value IS NOT NULL AND text_value IS NULL AND boolean_value IS NULL) OR
          (value_kind = 'text' AND text_value IS NOT NULL AND numeric_value IS NULL AND boolean_value IS NULL) OR
          (value_kind = 'boolean' AND boolean_value IS NOT NULL AND numeric_value IS NULL AND text_value IS NULL)),
        CONSTRAINT ck_machine_specification_range CHECK (minimum_value IS NULL OR maximum_value IS NULL OR minimum_value <= maximum_value),
        CONSTRAINT ck_machine_specification_source CHECK (source IN (${IN(['manufacturer_rated', 'nameplate', 'measured', 'engineering', 'other'])})),
        CONSTRAINT ck_machine_specification_period CHECK (effective_to IS NULL OR effective_to >= effective_from),
        ${CODE('machine_specification')}
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_specification_current ON resources.machine_specification (machine_id, code, source) WHERE effective_to IS NULL',
    );
    await m.exec(
      'CREATE INDEX ix_machine_specification_machine ON resources.machine_specification (machine_id, code, effective_from)',
    );

    await m.exec(`
      CREATE TABLE resources.machine_capability (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        capability_definition_id uuid NOT NULL,
        notes text,
        configuration jsonb,
        effective_from timestamptz NOT NULL,
        effective_to timestamptz,
        supersedes_id uuid,
        change_reason text,
        created_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_capability PRIMARY KEY (id),
        CONSTRAINT uq_machine_capability_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_machine_capability_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_capability_definition FOREIGN KEY (tenant_id, capability_definition_id)
          REFERENCES resources.capability_definition (tenant_id, id),
        CONSTRAINT fk_machine_capability_supersedes FOREIGN KEY (supersedes_id)
          REFERENCES resources.machine_capability (id),
        CONSTRAINT ck_machine_capability_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_capability_current ON resources.machine_capability (machine_id, capability_definition_id) WHERE effective_to IS NULL',
    );
    await m.exec(
      'CREATE INDEX ix_machine_capability_definition ON resources.machine_capability (capability_definition_id) WHERE effective_to IS NULL',
    );
    await m.exec(`
      CREATE TABLE resources.machine_capability_limit (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        capability_id uuid NOT NULL,
        parameter_code varchar(40) NOT NULL,
        parameter_name varchar(200) NOT NULL,
        limit_kind varchar(10) NOT NULL,
        minimum_value numeric(18,6),
        maximum_value numeric(18,6),
        unit varchar(20),
        allowed_values text[],
        CONSTRAINT pk_machine_capability_limit PRIMARY KEY (id),
        CONSTRAINT uq_machine_capability_limit_parameter UNIQUE (capability_id, parameter_code),
        CONSTRAINT fk_machine_capability_limit_capability FOREIGN KEY (tenant_id, site_id, capability_id)
          REFERENCES resources.machine_capability (tenant_id, site_id, id),
        CONSTRAINT ck_machine_capability_limit_kind CHECK (
          (limit_kind = 'range' AND (minimum_value IS NOT NULL OR maximum_value IS NOT NULL) AND allowed_values IS NULL) OR
          (limit_kind = 'set' AND cardinality(allowed_values) > 0 AND minimum_value IS NULL AND maximum_value IS NULL)),
        CONSTRAINT ck_machine_capability_limit_range CHECK (minimum_value IS NULL OR maximum_value IS NULL OR minimum_value <= maximum_value),
        ${CODE('machine_capability_limit', 'parameter_code')}
      )`);

    // -- operational status intervals ------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine_state_interval (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        status varchar(30) NOT NULL,
        started_at timestamptz NOT NULL,
        ended_at timestamptz,
        reason_code_id uuid,
        reason text,
        source_type varchar(20) NOT NULL,
        source_reference varchar(200),
        recorded_by uuid,
        original_status varchar(30),
        corrected_at timestamptz,
        corrected_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_state_interval PRIMARY KEY (id),
        CONSTRAINT fk_machine_state_interval_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_state_interval_reason FOREIGN KEY (tenant_id, reason_code_id)
          REFERENCES resources.machine_downtime_reason (tenant_id, id),
        CONSTRAINT ck_machine_state_interval_period CHECK (ended_at IS NULL OR ended_at > started_at),
        CONSTRAINT ck_machine_state_interval_status CHECK (status IN (${OPERATIONAL})),
        CONSTRAINT ck_machine_state_interval_original CHECK (original_status IS NULL OR original_status IN (${OPERATIONAL})),
        CONSTRAINT ck_machine_state_interval_source CHECK (source_type IN (${STATUS_SOURCES})),
        CONSTRAINT ex_machine_state_interval_overlap EXCLUDE USING gist
          (machine_id WITH =, tstzrange(started_at, ended_at) WITH &&)
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_machine_state_interval_open ON resources.machine_state_interval (machine_id) WHERE ended_at IS NULL',
    );
    await m.exec(
      'CREATE INDEX ix_machine_state_interval_machine ON resources.machine_state_interval (machine_id, started_at)',
    );
    await m.exec(
      'CREATE INDEX ix_machine_state_interval_site ON resources.machine_state_interval (tenant_id, site_id, started_at)',
    );

    // -- availability -----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine_availability_period (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        availability_type varchar(30) NOT NULL,
        start_at timestamptz NOT NULL,
        end_at timestamptz NOT NULL,
        reason text,
        source_type varchar(20) NOT NULL,
        source_reference varchar(200),
        status varchar(20) NOT NULL,
        cancelled_reason text,
        ${AUDIT},
        CONSTRAINT pk_machine_availability_period PRIMARY KEY (id),
        CONSTRAINT fk_machine_availability_period_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT ck_machine_availability_period_period CHECK (end_at > start_at),
        CONSTRAINT ck_machine_availability_period_type CHECK (availability_type IN (${IN(['reserved', 'planned_maintenance', 'unavailable', 'restricted'])})),
        CONSTRAINT ck_machine_availability_period_source CHECK (source_type IN (${IN(['manual', 'planning', 'production', 'maintenance', 'system'])})),
        CONSTRAINT ck_machine_availability_period_status CHECK (status IN ('active', 'cancelled')),
        CONSTRAINT ex_machine_availability_period_overlap EXCLUDE USING gist
          (machine_id WITH =, tstzrange(start_at, end_at) WITH &&)
          WHERE (status = 'active' AND availability_type <> 'restricted')
      )`);
    await m.exec(
      'CREATE INDEX ix_machine_availability_period_machine ON resources.machine_availability_period (machine_id, start_at)',
    );

    // -- meters -----------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine_meter (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        meter_type varchar(30) NOT NULL,
        unit varchar(20) NOT NULL,
        source varchar(10) NOT NULL,
        sensor_id uuid,
        max_rate_per_hour numeric(18,6),
        lifetime_offset numeric(18,6) NOT NULL,
        current_value numeric(18,6),
        current_lifetime_value numeric(18,6),
        current_reading_at timestamptz,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_machine_meter PRIMARY KEY (id),
        CONSTRAINT uq_machine_meter_code UNIQUE (machine_id, code),
        CONSTRAINT uq_machine_meter_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_machine_meter_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT ck_machine_meter_type CHECK (meter_type IN (${IN(['running_hours', 'engine_hours', 'spindle_hours', 'operating_cycles', 'production_cycles', 'start_stop_count', 'energy', 'distance', 'other'])})),
        CONSTRAINT ck_machine_meter_source CHECK (source IN ('manual', 'sensor')),
        CONSTRAINT ck_machine_meter_offset CHECK (lifetime_offset >= 0),
        CONSTRAINT ck_machine_meter_rate CHECK (max_rate_per_hour IS NULL OR max_rate_per_hour > 0),
        ${STATUS('machine_meter')},
        ${CODE('machine_meter')}
      )`);
    await m.exec(`
      CREATE TABLE resources.machine_meter_reading (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        meter_id uuid NOT NULL,
        reading_type varchar(20) NOT NULL,
        value numeric(18,6) NOT NULL,
        lifetime_value numeric(18,6) NOT NULL,
        delta numeric(18,6) NOT NULL,
        recorded_at timestamptz NOT NULL,
        source_type varchar(20) NOT NULL,
        source_reference varchar(200),
        is_abnormal boolean NOT NULL,
        abnormal_reason text,
        corrects_reading_id uuid,
        corrected_by_reading_id uuid,
        reason text,
        recorded_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_meter_reading PRIMARY KEY (id),
        CONSTRAINT uq_machine_meter_reading_corrects UNIQUE (corrects_reading_id),
        CONSTRAINT fk_machine_meter_reading_meter FOREIGN KEY (tenant_id, site_id, meter_id)
          REFERENCES resources.machine_meter (tenant_id, site_id, id),
        CONSTRAINT fk_machine_meter_reading_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_meter_reading_corrects FOREIGN KEY (corrects_reading_id)
          REFERENCES resources.machine_meter_reading (id),
        CONSTRAINT ck_machine_meter_reading_type CHECK (reading_type IN ('reading', 'reset', 'replacement', 'correction')),
        CONSTRAINT ck_machine_meter_reading_value CHECK (value >= 0 AND lifetime_value >= 0),
        CONSTRAINT ck_machine_meter_reading_source CHECK (source_type IN (${IN(['manual', 'sensor', 'integration', 'maintenance', 'system'])}))
      )`);
    await m.exec(
      'CREATE INDEX ix_machine_meter_reading_meter ON resources.machine_meter_reading (meter_id, recorded_at)',
    );

    // -- sensors and integrations -----------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.sensor_integration (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        integration_type varchar(20) NOT NULL,
        key_hash varchar(64) NOT NULL,
        key_hint varchar(20) NOT NULL,
        status varchar(20) NOT NULL,
        last_used_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_sensor_integration PRIMARY KEY (id),
        CONSTRAINT uq_sensor_integration_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_sensor_integration_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_integration_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT ck_sensor_integration_type CHECK (integration_type IN (${IN(['mqtt_bridge', 'opc_ua_gateway', 'scada', 'plc_gateway', 'rest', 'iot_platform', 'edge_device', 'other'])})),
        CONSTRAINT ck_sensor_integration_status CHECK (status IN ('active', 'revoked')),
        ${CODE('sensor_integration')}
      )`);
    await m.exec(`
      CREATE TABLE resources.sensor (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid,
        integration_id uuid,
        sensor_code varchar(40) NOT NULL,
        external_id varchar(200),
        name varchar(200) NOT NULL,
        sensor_type varchar(20) NOT NULL,
        measurement_type varchar(30) NOT NULL,
        unit varchar(20),
        manufacturer_id uuid,
        model varchar(120),
        serial_number varchar(120),
        installation_date date,
        installed_at timestamptz,
        sampling_interval_seconds integer,
        stale_after_seconds integer NOT NULL,
        status varchar(20) NOT NULL,
        connectivity varchar(10) NOT NULL,
        health_status varchar(10) NOT NULL,
        last_seen_at timestamptz,
        last_recorded_at timestamptz,
        last_numeric_value numeric(18,6),
        last_text_value varchar(200),
        last_quality varchar(10),
        ${AUDIT},
        CONSTRAINT pk_sensor PRIMARY KEY (id),
        CONSTRAINT uq_sensor_code UNIQUE (tenant_id, sensor_code),
        CONSTRAINT uq_sensor_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT fk_sensor_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_integration FOREIGN KEY (tenant_id, site_id, integration_id)
          REFERENCES resources.sensor_integration (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_manufacturer FOREIGN KEY (tenant_id, manufacturer_id)
          REFERENCES resources.machine_manufacturer (tenant_id, id),
        CONSTRAINT ck_sensor_type CHECK (sensor_type IN ('physical', 'virtual', 'plc_tag', 'gateway_channel')),
        CONSTRAINT ck_sensor_status CHECK (status IN ('active', 'inactive', 'retired')),
        CONSTRAINT ck_sensor_connectivity CHECK (connectivity IN ('unknown', 'online', 'stale')),
        CONSTRAINT ck_sensor_health CHECK (health_status IN ('unknown', 'ok', 'degraded', 'faulty')),
        CONSTRAINT ck_sensor_quality CHECK (last_quality IS NULL OR last_quality IN ('good', 'uncertain', 'bad')),
        CONSTRAINT ck_sensor_stale CHECK (stale_after_seconds >= 10),
        ${CODE('sensor', 'sensor_code')}
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_sensor_external ON resources.sensor (integration_id, external_id) WHERE integration_id IS NOT NULL AND external_id IS NOT NULL',
    );
    await m.exec(
      'CREATE INDEX ix_sensor_machine ON resources.sensor (machine_id) WHERE machine_id IS NOT NULL',
    );
    // Meters fed by a sensor (added after the sensor table exists).
    await m.exec(`ALTER TABLE resources.machine_meter ADD CONSTRAINT fk_machine_meter_sensor
      FOREIGN KEY (tenant_id, site_id, sensor_id) REFERENCES resources.sensor (tenant_id, site_id, id)`);

    // Telemetry: monthly range partitions on recorded_at; PK = deduplication key.
    await m.exec(`
      CREATE TABLE resources.machine_sensor_reading (
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        sensor_id uuid NOT NULL,
        machine_id uuid,
        measurement_type varchar(30) NOT NULL,
        numeric_value numeric(18,6),
        text_value varchar(200),
        unit varchar(20),
        quality varchar(10) NOT NULL,
        recorded_at timestamptz NOT NULL,
        received_at timestamptz NOT NULL,
        integration_id uuid,
        source_reference varchar(200),
        CONSTRAINT pk_machine_sensor_reading PRIMARY KEY (sensor_id, recorded_at),
        CONSTRAINT fk_machine_sensor_reading_sensor FOREIGN KEY (tenant_id, site_id, sensor_id)
          REFERENCES resources.sensor (tenant_id, site_id, id),
        CONSTRAINT ck_machine_sensor_reading_quality CHECK (quality IN ('good', 'uncertain', 'bad')),
        CONSTRAINT ck_machine_sensor_reading_value CHECK (numeric_value IS NOT NULL OR text_value IS NOT NULL)
      ) PARTITION BY RANGE (recorded_at)`);
    await m.exec(
      'CREATE TABLE resources.machine_sensor_reading_default PARTITION OF resources.machine_sensor_reading DEFAULT',
    );
    await m.exec(
      'CREATE INDEX ix_machine_sensor_reading_machine ON resources.machine_sensor_reading (machine_id, recorded_at)',
    );
    await m.exec(
      'CREATE INDEX ix_machine_sensor_reading_time ON resources.machine_sensor_reading USING brin (recorded_at)',
    );
    // Partition maintenance runs with the owner's rights; only the system role may call it.
    await m.exec(`
      CREATE FUNCTION resources.ensure_sensor_reading_partitions(p_from date, p_months integer)
      RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE
        month_start date := date_trunc('month', p_from)::date;
        last_month date := (date_trunc('month', p_from) + make_interval(months => p_months))::date;
        next_month date;
        lo timestamptz;
        hi timestamptz;
        part text;
        created integer := 0;
      BEGIN
        WHILE month_start <= last_month LOOP
          next_month := (month_start + interval '1 month')::date;
          lo := month_start::timestamp AT TIME ZONE 'UTC';
          hi := next_month::timestamp AT TIME ZONE 'UTC';
          part := format('machine_sensor_reading_y%sm%s', to_char(month_start, 'YYYY'), to_char(month_start, 'MM'));
          IF to_regclass('resources.' || part) IS NULL THEN
            EXECUTE format('CREATE TABLE resources.%I (LIKE resources.machine_sensor_reading INCLUDING DEFAULTS INCLUDING CONSTRAINTS)', part);
            -- Rows that landed in the default partition move to their month first.
            EXECUTE format('INSERT INTO resources.%I SELECT * FROM resources.machine_sensor_reading_default WHERE recorded_at >= %L AND recorded_at < %L', part, lo, hi);
            EXECUTE format('DELETE FROM resources.machine_sensor_reading_default WHERE recorded_at >= %L AND recorded_at < %L', lo, hi);
            EXECUTE format('ALTER TABLE resources.machine_sensor_reading ATTACH PARTITION resources.%I FOR VALUES FROM (%L) TO (%L)', part, lo, hi);
            created := created + 1;
          END IF;
          month_start := next_month;
        END LOOP;
        RETURN created;
      END $$`);
    await m.exec(`
      CREATE FUNCTION resources.drop_sensor_reading_partitions(p_before date)
      RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
      DECLARE
        r record;
        dropped integer := 0;
      BEGIN
        FOR r IN
          SELECT c.relname,
                 make_date(substring(c.relname from 'y(\\d{4})m')::int, substring(c.relname from 'm(\\d{2})$')::int, 1) AS month_start
            FROM pg_inherits i
            JOIN pg_class c ON c.oid = i.inhrelid
            JOIN pg_class p ON p.oid = i.inhparent
            JOIN pg_namespace n ON n.oid = p.relnamespace
           WHERE n.nspname = 'resources' AND p.relname = 'machine_sensor_reading'
             AND c.relname ~ '^machine_sensor_reading_y\\d{4}m\\d{2}$'
        LOOP
          IF (r.month_start + interval '1 month')::date <= p_before THEN
            EXECUTE format('DROP TABLE resources.%I', r.relname);
            dropped := dropped + 1;
          END IF;
        END LOOP;
        RETURN dropped;
      END $$`);
    await m.exec(
      `REVOKE ALL ON FUNCTION resources.ensure_sensor_reading_partitions(date, integer), resources.drop_sensor_reading_partitions(date) FROM PUBLIC`,
    );
    await m.exec(
      `GRANT EXECUTE ON FUNCTION resources.ensure_sensor_reading_partitions(date, integer), resources.drop_sensor_reading_partitions(date) TO ${m.systemRole}`,
    );
    // Previous month (late readings up to 7 days) through three months ahead.
    await m.exec(
      "SELECT resources.ensure_sensor_reading_partitions((now() - interval '1 month')::date, 4)",
    );

    await m.exec(`
      CREATE TABLE resources.machine_sensor_reading_hourly (
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        sensor_id uuid NOT NULL,
        machine_id uuid,
        bucket_start timestamptz NOT NULL,
        reading_count integer NOT NULL,
        min_value numeric(18,6),
        max_value numeric(18,6),
        avg_value numeric(18,6),
        sum_value numeric(24,6),
        last_value numeric(18,6),
        last_recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_sensor_reading_hourly PRIMARY KEY (sensor_id, bucket_start),
        CONSTRAINT fk_machine_sensor_reading_hourly_sensor FOREIGN KEY (tenant_id, site_id, sensor_id)
          REFERENCES resources.sensor (tenant_id, site_id, id)
      )`);

    await m.exec(`
      CREATE TABLE resources.sensor_threshold (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        sensor_id uuid NOT NULL,
        threshold_type varchar(10) NOT NULL,
        severity varchar(10) NOT NULL,
        value numeric(18,6) NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_sensor_threshold PRIMARY KEY (id),
        CONSTRAINT uq_sensor_threshold_kind UNIQUE (sensor_id, threshold_type, severity),
        CONSTRAINT uq_sensor_threshold_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_threshold_sensor FOREIGN KEY (tenant_id, site_id, sensor_id)
          REFERENCES resources.sensor (tenant_id, site_id, id),
        CONSTRAINT ck_sensor_threshold_type CHECK (threshold_type IN ('max', 'min')),
        CONSTRAINT ck_sensor_threshold_severity CHECK (severity IN ('warning', 'critical')),
        ${STATUS('sensor_threshold')}
      )`);
    await m.exec(`
      CREATE TABLE resources.sensor_threshold_violation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        sensor_id uuid NOT NULL,
        machine_id uuid,
        threshold_id uuid NOT NULL,
        threshold_type varchar(10) NOT NULL,
        severity varchar(10) NOT NULL,
        threshold_value numeric(18,6) NOT NULL,
        started_at timestamptz NOT NULL,
        ended_at timestamptz,
        first_value numeric(18,6) NOT NULL,
        peak_value numeric(18,6) NOT NULL,
        last_value numeric(18,6) NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_sensor_threshold_violation PRIMARY KEY (id),
        CONSTRAINT fk_sensor_threshold_violation_threshold FOREIGN KEY (tenant_id, site_id, threshold_id)
          REFERENCES resources.sensor_threshold (tenant_id, site_id, id),
        CONSTRAINT fk_sensor_threshold_violation_sensor FOREIGN KEY (tenant_id, site_id, sensor_id)
          REFERENCES resources.sensor (tenant_id, site_id, id),
        CONSTRAINT ck_sensor_threshold_violation_period CHECK (ended_at IS NULL OR ended_at >= started_at)
      )`);
    await m.exec(
      'CREATE UNIQUE INDEX uq_sensor_threshold_violation_open ON resources.sensor_threshold_violation (threshold_id) WHERE ended_at IS NULL',
    );
    await m.exec(
      'CREATE INDEX ix_sensor_threshold_violation_machine ON resources.sensor_threshold_violation (machine_id, started_at)',
    );
    await m.exec(`
      CREATE TABLE resources.sensor_connectivity_event (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        sensor_id uuid NOT NULL,
        machine_id uuid,
        connectivity varchar(10) NOT NULL,
        occurred_at timestamptz NOT NULL,
        detail text,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_sensor_connectivity_event PRIMARY KEY (id),
        CONSTRAINT fk_sensor_connectivity_event_sensor FOREIGN KEY (tenant_id, site_id, sensor_id)
          REFERENCES resources.sensor (tenant_id, site_id, id),
        CONSTRAINT ck_sensor_connectivity_event_value CHECK (connectivity IN ('unknown', 'online', 'stale'))
      )`);
    await m.exec(
      'CREATE INDEX ix_sensor_connectivity_event_sensor ON resources.sensor_connectivity_event (sensor_id, occurred_at)',
    );

    // -- equipment timeline -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE resources.machine_event (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_id uuid NOT NULL,
        event_type varchar(100) NOT NULL,
        occurred_at timestamptz NOT NULL,
        source_type varchar(20) NOT NULL,
        source_reference varchar(200),
        summary varchar(500) NOT NULL,
        details jsonb NOT NULL,
        is_correction boolean NOT NULL,
        corrects_event_id uuid,
        recorded_by uuid,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_event PRIMARY KEY (id),
        CONSTRAINT fk_machine_event_machine FOREIGN KEY (tenant_id, site_id, machine_id)
          REFERENCES resources.machine (tenant_id, site_id, id),
        CONSTRAINT fk_machine_event_corrects FOREIGN KEY (corrects_event_id)
          REFERENCES resources.machine_event (id),
        CONSTRAINT ck_machine_event_source CHECK (source_type IN (${IN(['user', 'system', 'integration', 'sensor', 'production', 'maintenance'])}))
      )`);
    await m.exec(
      'CREATE INDEX ix_machine_event_machine ON resources.machine_event (machine_id, occurred_at)',
    );
    await m.exec(
      'CREATE INDEX ix_machine_event_site ON resources.machine_event (tenant_id, site_id, occurred_at)',
    );

    // -- row-level security -----------------------------------------------------------------------
    for (const table of ['department_ref', ...CATALOG_TABLES, ...PLANT_TABLES]) {
      await m.enableTenantRls(`resources.${table}`);
    }
    for (const table of PLANT_TABLES) {
      await m.enableSiteRls(`resources.${table}`);
    }

    // -- grants -----------------------------------------------------------------------------------
    await m.grantServiceRoles({
      schemas: ['resources'],
      mutable: [
        'resources.department_ref',
        ...CATALOG_TABLES.map((t) => `resources.${t}`),
        'resources.asset_location',
        'resources.machine',
        'resources.machine_availability_period',
        'resources.machine_meter',
        'resources.sensor_integration',
        'resources.sensor',
        'resources.sensor_threshold',
      ],
      readOnly: ['resources.machine_sensor_reading_hourly'],
      appendOnly: [
        'resources.machine_location_history',
        'resources.machine_workstation_assignment',
        'resources.machine_specification',
        'resources.machine_capability',
        'resources.machine_capability_limit',
        'resources.machine_state_interval',
        'resources.machine_meter_reading',
        'resources.machine_sensor_reading',
        'resources.sensor_threshold_violation',
        'resources.sensor_connectivity_event',
        'resources.machine_event',
      ],
    });
    // Column-level UPDATE: closing a row or recording a correction, nothing else.
    const app = m.appRole;
    const columnGrants: [string, string][] = [
      ['machine_location_history', 'effective_to'],
      ['machine_workstation_assignment', 'effective_to, ended_by'],
      ['machine_specification', 'effective_to'],
      ['machine_capability', 'effective_to'],
      [
        'machine_state_interval',
        'ended_at, reason_code_id, reason, status, original_status, corrected_at, corrected_by',
      ],
      ['machine_meter_reading', 'corrected_by_reading_id'],
      ['sensor_threshold_violation', 'ended_at, peak_value, last_value'],
    ];
    for (const [table, columns] of columnGrants) {
      await m.exec(`GRANT UPDATE (${columns}) ON resources.${table} TO ${app}`);
    }
    // Maintenance job (system role): hourly roll-ups and their retention.
    await m.exec(
      `GRANT INSERT, UPDATE, DELETE ON resources.machine_sensor_reading_hourly TO ${m.systemRole}`,
    );
  },
};
