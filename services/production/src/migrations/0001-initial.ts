/**
 * production-service schema (docs/DEV_SECTIONS/B-production-management.md §3.4–3.6).
 *
 * - Projections of foreign master data (plants, items, work centers, workstations,
 *   BOM and routing revisions with their full content).
 * - Production orders with an immutable relational snapshot (materials, operations,
 *   dependencies) taken at confirm; operations also carry execution counters.
 * - Work orders and the append-only production record ledger.
 *
 * Composite keys carry (tenant_id, site_id): nothing can point into another
 * organization or plant. Plant-owned tables get the restrictive site_scope policy.
 * Counter identities (processed = good + scrap + rework, processed ≤ input) and the
 * sign rules of records are CHECK constraints, so even a faulty command cannot
 * persist inconsistent quantities.
 */
import type { Migration } from '@mom/service-kit';

const S = 'production';

const AUDIT_COLUMNS = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';

const ORDER_STATUSES = `'draft', 'confirmed', 'planned', 'released', 'in_progress', 'on_hold',
  'completed', 'closed', 'cancelled', 'rejected'`;
const WORK_ORDER_STATUSES = `'pending', 'ready', 'in_progress', 'partially_completed', 'on_hold',
  'completed', 'cancelled', 'rejected'`;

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
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_site_ref PRIMARY KEY (id),
        CONSTRAINT uq_site_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.item_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        item_type varchar(20) NOT NULL,
        base_uom varchar(10) NOT NULL,
        procurement varchar(20) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_ref PRIMARY KEY (id),
        CONSTRAINT uq_item_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.work_center_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_work_center_ref PRIMARY KEY (id),
        CONSTRAINT uq_work_center_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.workstation_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        work_center_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        availability varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_workstation_ref PRIMARY KEY (id),
        CONSTRAINT uq_workstation_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    // Revision content as published on the state topics (immutable once approved).
    await m.exec(`
      CREATE TABLE ${S}.bom_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        site_id uuid,
        bom_number varchar(40) NOT NULL,
        revision integer NOT NULL,
        name varchar(200) NOT NULL,
        bom_type varchar(20) NOT NULL,
        base_quantity ${QTY} NOT NULL,
        status varchar(20) NOT NULL,
        effective_from date,
        effective_to date,
        lines jsonb NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_bom_ref PRIMARY KEY (id),
        CONSTRAINT uq_bom_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_bom_ref_item ON ${S}.bom_ref (tenant_id, item_id, status)`);
    await m.exec(`
      CREATE TABLE ${S}.routing_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        site_id uuid,
        routing_number varchar(40) NOT NULL,
        revision integer NOT NULL,
        name varchar(200) NOT NULL,
        sequencing varchar(20) NOT NULL,
        status varchar(20) NOT NULL,
        effective_from date,
        effective_to date,
        operations jsonb NOT NULL,
        dependencies jsonb NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_routing_ref PRIMARY KEY (id),
        CONSTRAINT uq_routing_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(
      `CREATE INDEX ix_routing_ref_item ON ${S}.routing_ref (tenant_id, item_id, status)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL,
        sequence_key varchar(60) NOT NULL,
        next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key),
        CONSTRAINT ck_number_sequence_positive CHECK (next_value >= 1)
      )`);

    // -- production order --------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.production_order (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_number varchar(40) NOT NULL,
        item_id uuid NOT NULL,
        item_code varchar(40) NOT NULL,
        item_name varchar(200) NOT NULL,
        uom varchar(10) NOT NULL,
        bom_id uuid,
        bom_number varchar(40),
        bom_revision integer,
        routing_id uuid,
        routing_number varchar(40),
        routing_revision integer,
        planned_quantity ${QTY} NOT NULL,
        released_quantity ${QTY},
        finished_good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL,
        rework_pending_quantity ${QTY} NOT NULL,
        priority integer NOT NULL,
        status varchar(20) NOT NULL,
        held_from_status varchar(20),
        planned_start_at timestamptz,
        planned_end_at timestamptz,
        actual_start_at timestamptz,
        actual_end_at timestamptz,
        snapshot_at timestamptz,
        notes text,
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_production_order PRIMARY KEY (id),
        CONSTRAINT uq_production_order_number UNIQUE (tenant_id, order_number),
        CONSTRAINT uq_production_order_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_production_order_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_production_order_item FOREIGN KEY (tenant_id, item_id)
          REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_production_order_status CHECK (status IN (${ORDER_STATUSES})),
        CONSTRAINT ck_production_order_held CHECK ((status = 'on_hold') = (held_from_status IS NOT NULL)),
        CONSTRAINT ck_production_order_planned CHECK (planned_quantity > 0),
        CONSTRAINT ck_production_order_counters CHECK (released_quantity >= 0
          AND finished_good_quantity >= 0 AND scrap_quantity >= 0 AND rework_pending_quantity >= 0),
        CONSTRAINT ck_production_order_dates CHECK (planned_end_at IS NULL OR planned_start_at IS NULL
          OR planned_end_at >= planned_start_at),
        CONSTRAINT ck_production_order_priority CHECK (priority BETWEEN 1 AND 5),
        CONSTRAINT ck_production_order_snapshot CHECK (status IN ('draft', 'rejected')
          OR (snapshot_at IS NOT NULL AND bom_id IS NOT NULL AND routing_id IS NOT NULL)
          OR (status = 'cancelled'))
      )`);
    await m.exec(
      `CREATE INDEX ix_production_order_status ON ${S}.production_order (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_production_order_item ON ${S}.production_order (tenant_id, item_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.production_order_operation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        source_operation_id uuid NOT NULL,
        operation_code varchar(20) NOT NULL,
        sequence integer NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        instructions text,
        document_id uuid,
        work_center_id uuid NOT NULL,
        workstation_id uuid,
        setup_minutes numeric(12,4) NOT NULL,
        run_minutes_per_unit numeric(12,4) NOT NULL,
        planned_duration_minutes numeric(18,4) NOT NULL,
        is_mandatory boolean NOT NULL,
        status varchar(20) NOT NULL,
        input_quantity ${QTY} NOT NULL,
        processed_quantity ${QTY} NOT NULL,
        good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL,
        rework_quantity ${QTY} NOT NULL,
        actual_start_at timestamptz,
        actual_end_at timestamptz,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_production_order_operation PRIMARY KEY (id),
        CONSTRAINT uq_production_order_operation_code UNIQUE (order_id, operation_code),
        CONSTRAINT uq_production_order_operation_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_production_order_operation_order_id UNIQUE (order_id, id),
        CONSTRAINT fk_production_order_operation_order FOREIGN KEY (tenant_id, site_id, order_id)
          REFERENCES ${S}.production_order (tenant_id, site_id, id),
        CONSTRAINT fk_production_order_operation_work_center FOREIGN KEY (tenant_id, work_center_id)
          REFERENCES ${S}.work_center_ref (tenant_id, id),
        CONSTRAINT fk_production_order_operation_workstation FOREIGN KEY (tenant_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, id),
        CONSTRAINT ck_production_order_operation_status CHECK (status IN ('pending', 'ready',
          'in_progress', 'partially_completed', 'completed', 'skipped', 'cancelled')),
        CONSTRAINT ck_production_order_operation_counters CHECK (input_quantity >= 0
          AND good_quantity >= 0 AND scrap_quantity >= 0 AND rework_quantity >= 0),
        CONSTRAINT ck_production_order_operation_processed
          CHECK (processed_quantity = good_quantity + scrap_quantity + rework_quantity),
        CONSTRAINT ck_production_order_operation_available CHECK (processed_quantity <= input_quantity)
      )`);

    await m.exec(`
      CREATE TABLE ${S}.production_order_operation_dependency (
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        predecessor_id uuid NOT NULL,
        successor_id uuid NOT NULL,
        CONSTRAINT pk_production_order_operation_dependency PRIMARY KEY (predecessor_id, successor_id),
        CONSTRAINT fk_production_order_operation_dependency_order FOREIGN KEY (tenant_id, site_id, order_id)
          REFERENCES ${S}.production_order (tenant_id, site_id, id),
        CONSTRAINT fk_production_order_operation_dependency_predecessor FOREIGN KEY (order_id, predecessor_id)
          REFERENCES ${S}.production_order_operation (order_id, id),
        CONSTRAINT fk_production_order_operation_dependency_successor FOREIGN KEY (order_id, successor_id)
          REFERENCES ${S}.production_order_operation (order_id, id),
        CONSTRAINT ck_production_order_operation_dependency_not_self CHECK (predecessor_id <> successor_id)
      )`);
    await m.exec(
      `CREATE INDEX ix_production_order_operation_dependency_order ON ${S}.production_order_operation_dependency (order_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.production_order_material (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        line_no integer NOT NULL,
        item_id uuid NOT NULL,
        item_code varchar(40) NOT NULL,
        item_name varchar(200) NOT NULL,
        uom varchar(10) NOT NULL,
        quantity_per ${QTY} NOT NULL,
        scrap_percentage numeric(7,4) NOT NULL,
        required_quantity ${QTY} NOT NULL,
        is_optional boolean NOT NULL,
        consume_at_operation_id uuid,
        consume_at_operation_code varchar(20),
        issue_method varchar(20) NOT NULL,
        procurement varchar(10) NOT NULL,
        phantom_path jsonb NOT NULL,
        alternatives jsonb NOT NULL,
        source_bom_id uuid NOT NULL,
        source_bom_item_id uuid NOT NULL,
        CONSTRAINT pk_production_order_material PRIMARY KEY (id),
        CONSTRAINT uq_production_order_material_line UNIQUE (order_id, line_no),
        CONSTRAINT fk_production_order_material_order FOREIGN KEY (tenant_id, site_id, order_id)
          REFERENCES ${S}.production_order (tenant_id, site_id, id),
        CONSTRAINT fk_production_order_material_item FOREIGN KEY (tenant_id, item_id)
          REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_production_order_material_operation FOREIGN KEY (order_id, consume_at_operation_id)
          REFERENCES ${S}.production_order_operation (order_id, id),
        CONSTRAINT ck_production_order_material_quantity CHECK (quantity_per > 0 AND required_quantity > 0),
        CONSTRAINT ck_production_order_material_procurement CHECK (procurement IN ('make', 'buy'))
      )`);

    // -- work order --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.work_order (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        operation_id uuid NOT NULL,
        work_order_number varchar(40) NOT NULL,
        work_center_id uuid NOT NULL,
        workstation_id uuid,
        planned_quantity ${QTY} NOT NULL,
        processed_quantity ${QTY} NOT NULL,
        good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL,
        rework_quantity ${QTY} NOT NULL,
        status varchar(20) NOT NULL,
        held_from_status varchar(20),
        planned_start_at timestamptz,
        planned_end_at timestamptz,
        actual_start_at timestamptz,
        actual_end_at timestamptz,
        assigned_by uuid,
        assigned_at timestamptz,
        notes text,
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_work_order PRIMARY KEY (id),
        CONSTRAINT uq_work_order_number UNIQUE (tenant_id, work_order_number),
        CONSTRAINT uq_work_order_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_work_order_operation FOREIGN KEY (tenant_id, site_id, operation_id)
          REFERENCES ${S}.production_order_operation (tenant_id, site_id, id),
        CONSTRAINT fk_work_order_order_operation FOREIGN KEY (order_id, operation_id)
          REFERENCES ${S}.production_order_operation (order_id, id),
        CONSTRAINT fk_work_order_work_center FOREIGN KEY (tenant_id, work_center_id)
          REFERENCES ${S}.work_center_ref (tenant_id, id),
        CONSTRAINT fk_work_order_workstation FOREIGN KEY (tenant_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, id),
        CONSTRAINT ck_work_order_status CHECK (status IN (${WORK_ORDER_STATUSES})),
        CONSTRAINT ck_work_order_held CHECK ((status = 'on_hold') = (held_from_status IS NOT NULL)),
        CONSTRAINT ck_work_order_planned CHECK (planned_quantity > 0),
        -- rework may be negative per work order: it can resolve units another one sent to rework.
        CONSTRAINT ck_work_order_counters CHECK (processed_quantity >= 0 AND good_quantity >= 0
          AND scrap_quantity >= 0),
        CONSTRAINT ck_work_order_processed
          CHECK (processed_quantity = good_quantity + scrap_quantity + rework_quantity),
        CONSTRAINT ck_work_order_dates CHECK (planned_end_at IS NULL OR planned_start_at IS NULL
          OR planned_end_at >= planned_start_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_work_order_status ON ${S}.work_order (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_work_order_workstation ON ${S}.work_order (workstation_id, status)`,
    );
    await m.exec(`CREATE INDEX ix_work_order_order ON ${S}.work_order (order_id, operation_id)`);

    // -- production record (append-only ledger) ----------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.production_record (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        record_type varchar(20) NOT NULL,
        order_id uuid NOT NULL,
        operation_id uuid NOT NULL,
        work_order_id uuid NOT NULL,
        workstation_id uuid,
        good_quantity ${QTY} NOT NULL,
        scrap_quantity ${QTY} NOT NULL,
        rework_quantity ${QTY} NOT NULL,
        scrap_reason varchar(100),
        occurred_at timestamptz NOT NULL,
        recorded_at timestamptz NOT NULL,
        recorded_by uuid NOT NULL,
        notes text,
        reverses_record_id uuid,
        CONSTRAINT pk_production_record PRIMARY KEY (id),
        CONSTRAINT uq_production_record_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_production_record_reverses UNIQUE (reverses_record_id),
        CONSTRAINT fk_production_record_work_order FOREIGN KEY (tenant_id, site_id, work_order_id)
          REFERENCES ${S}.work_order (tenant_id, site_id, id),
        CONSTRAINT fk_production_record_operation FOREIGN KEY (order_id, operation_id)
          REFERENCES ${S}.production_order_operation (order_id, id),
        CONSTRAINT fk_production_record_reverses FOREIGN KEY (tenant_id, reverses_record_id)
          REFERENCES ${S}.production_record (tenant_id, id),
        CONSTRAINT fk_production_record_workstation FOREIGN KEY (tenant_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, id),
        CONSTRAINT ck_production_record_type CHECK (record_type IN ('output', 'rework_resolution', 'reversal')),
        CONSTRAINT ck_production_record_signs CHECK (
          (record_type = 'output' AND reverses_record_id IS NULL AND good_quantity >= 0
            AND scrap_quantity >= 0 AND rework_quantity >= 0
            AND good_quantity + scrap_quantity + rework_quantity > 0)
          OR (record_type = 'rework_resolution' AND reverses_record_id IS NULL AND good_quantity >= 0
            AND scrap_quantity >= 0 AND good_quantity + scrap_quantity > 0
            AND rework_quantity = -(good_quantity + scrap_quantity))
          OR (record_type = 'reversal' AND reverses_record_id IS NOT NULL)),
        CONSTRAINT ck_production_record_scrap_reason CHECK (scrap_quantity <= 0 OR scrap_reason IS NOT NULL
          OR record_type = 'reversal')
      )`);
    await m.exec(
      `CREATE INDEX ix_production_record_order ON ${S}.production_record (order_id, id)`,
    );
    await m.exec(
      `CREATE INDEX ix_production_record_work_order ON ${S}.production_record (work_order_id)`,
    );

    // -- snapshot immutability ---------------------------------------------------------------
    // Snapshot rows are written and removed only while their order is draft (confirm inserts
    // them before the header leaves draft; reopen removes them after it returns to draft).
    await m.exec(`
      CREATE FUNCTION ${S}.snapshot_draft_only() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        order_status varchar(20);
      BEGIN
        SELECT status INTO order_status FROM ${S}.production_order
         WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
        IF order_status IS DISTINCT FROM 'draft' THEN
          RAISE EXCEPTION 'SNAPSHOT_IMMUTABLE: the snapshot of a % order cannot change', order_status
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
      END $$`);
    for (const table of [
      'production_order_material',
      'production_order_operation',
      'production_order_operation_dependency',
    ]) {
      await m.exec(
        `CREATE TRIGGER trg_${table}_draft_only BEFORE INSERT OR DELETE ON ${S}.${table}
           FOR EACH ROW EXECUTE FUNCTION ${S}.snapshot_draft_only()`,
      );
    }
    // Operations change only in their execution columns.
    await m.exec(`
      CREATE FUNCTION ${S}.operation_definition_frozen() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF (NEW.order_id, NEW.site_id, NEW.source_operation_id, NEW.operation_code, NEW.sequence,
            NEW.name, NEW.description, NEW.instructions, NEW.document_id, NEW.work_center_id,
            NEW.workstation_id, NEW.setup_minutes, NEW.run_minutes_per_unit,
            NEW.planned_duration_minutes, NEW.is_mandatory)
           IS DISTINCT FROM
           (OLD.order_id, OLD.site_id, OLD.source_operation_id, OLD.operation_code, OLD.sequence,
            OLD.name, OLD.description, OLD.instructions, OLD.document_id, OLD.work_center_id,
            OLD.workstation_id, OLD.setup_minutes, OLD.run_minutes_per_unit,
            OLD.planned_duration_minutes, OLD.is_mandatory) THEN
          RAISE EXCEPTION 'SNAPSHOT_IMMUTABLE: operation definitions are a snapshot'
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await m.exec(
      `CREATE TRIGGER trg_production_order_operation_frozen BEFORE UPDATE ON ${S}.production_order_operation
         FOR EACH ROW EXECUTE FUNCTION ${S}.operation_definition_frozen()`,
    );
    // What the order makes is fixed once it leaves draft.
    await m.exec(`
      CREATE FUNCTION ${S}.order_definition_frozen() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'draft' AND (NEW.site_id, NEW.item_id, NEW.bom_id, NEW.routing_id,
             NEW.planned_quantity, NEW.order_number)
           IS DISTINCT FROM (OLD.site_id, OLD.item_id, OLD.bom_id, OLD.routing_id,
             OLD.planned_quantity, OLD.order_number) THEN
          RAISE EXCEPTION 'ORDER_NOT_EDITABLE: the definition of a % order cannot change', OLD.status
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await m.exec(
      `CREATE TRIGGER trg_production_order_frozen BEFORE UPDATE ON ${S}.production_order
         FOR EACH ROW EXECUTE FUNCTION ${S}.order_definition_frozen()`,
    );

    // -- security ----------------------------------------------------------------------------
    const projections = [
      'site_ref',
      'item_ref',
      'work_center_ref',
      'workstation_ref',
      'bom_ref',
      'routing_ref',
    ];
    const plantTables = [
      'production_order',
      'production_order_operation',
      'production_order_operation_dependency',
      'production_order_material',
      'work_order',
      'production_record',
    ];
    for (const table of [...projections, 'number_sequence', ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);
    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        'number_sequence',
        'production_order',
        'production_order_operation',
        'work_order',
      ]),
      // Snapshots and the ledger: never updated.
      appendOnly: q([
        'production_order_material',
        'production_order_operation_dependency',
        'production_record',
      ]),
    });
    // Snapshot rows are removed by reopen (guarded by snapshot_draft_only). Records: never.
    await m.exec(
      `GRANT DELETE ON ${q(['production_order_material', 'production_order_operation', 'production_order_operation_dependency']).join(', ')} TO ${m.appRole}`,
    );
  },
};
