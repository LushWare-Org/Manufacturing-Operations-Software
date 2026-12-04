/**
 * Bills of materials and routings (docs/DEV_SECTIONS/B-production-management.md §3.2–3.3).
 *
 * One row per revision (`bom_number` + `revision`); a partial unique index allows one
 * active revision per number. Composite foreign keys keep every line inside its own
 * organization (and a BOM line's parent equal to its BOM's item). Triggers make
 * submitted/approved/active revisions immutable: lines can change only while the
 * header is `draft`, and the defining header columns only before it leaves draft.
 */
import type { Migration } from '@mom/service-kit';

const S = 'product_definition';

const AUDIT_COLUMNS = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const LIFECYCLE_COLUMNS = `
  status varchar(20) NOT NULL,
  effective_from date,
  effective_to date,
  approved_at timestamptz,
  approved_by uuid,
  activated_at timestamptz,
  activated_by uuid`;

const STATUS_CHECK = (table: string) => `
  CONSTRAINT ck_${table}_status CHECK (status IN
    ('draft', 'under_review', 'approved', 'active', 'superseded', 'archived')),
  CONSTRAINT ck_${table}_revision CHECK (revision >= 1),
  CONSTRAINT ck_${table}_effective CHECK (effective_to IS NULL OR effective_from IS NULL
    OR effective_to >= effective_from)`;

export const manufacturingDefinitions: Migration = {
  id: '0003_manufacturing_definitions',
  async up(m) {
    // Parents of composite keys.
    await m.exec(
      `ALTER TABLE ${S}.item ADD CONSTRAINT uq_item_tenant_id_id UNIQUE (tenant_id, id)`,
    );
    await m.exec(
      `ALTER TABLE ${S}.site_ref ADD CONSTRAINT uq_site_ref_tenant_id_id UNIQUE (tenant_id, id)`,
    );

    // Projections of resources-service (work_center.state / workstation.state).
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

    // -- BOM ---------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.bom (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        site_id uuid,
        bom_number varchar(40) NOT NULL,
        revision integer NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        bom_type varchar(20) NOT NULL,
        base_quantity numeric(18,6) NOT NULL,
        ${LIFECYCLE_COLUMNS},
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_bom PRIMARY KEY (id),
        CONSTRAINT uq_bom_tenant_number_revision UNIQUE (tenant_id, bom_number, revision),
        CONSTRAINT uq_bom_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_bom_id_item UNIQUE (id, item_id),
        CONSTRAINT fk_bom_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item (tenant_id, id),
        CONSTRAINT fk_bom_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT ck_bom_type CHECK (bom_type IN ('production', 'phantom')),
        CONSTRAINT ck_bom_base_quantity CHECK (base_quantity > 0),
        ${STATUS_CHECK('bom')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_bom_one_active ON ${S}.bom (tenant_id, bom_number) WHERE status = 'active'`,
    );
    await m.exec(`CREATE INDEX ix_bom_item_status ON ${S}.bom (tenant_id, item_id, status)`);

    await m.exec(`
      CREATE TABLE ${S}.bom_item (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        bom_id uuid NOT NULL,
        parent_item_id uuid NOT NULL,
        line_no integer NOT NULL,
        component_item_id uuid NOT NULL,
        quantity numeric(18,6) NOT NULL,
        uom varchar(10) NOT NULL,
        scrap_percentage numeric(7,4) NOT NULL,
        is_optional boolean NOT NULL,
        consume_at_operation varchar(20),
        issue_method varchar(20) NOT NULL,
        notes text,
        CONSTRAINT pk_bom_item PRIMARY KEY (id),
        CONSTRAINT uq_bom_item_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_bom_item_bom_id_id UNIQUE (bom_id, id),
        CONSTRAINT uq_bom_item_line_no UNIQUE (bom_id, line_no),
        CONSTRAINT uq_bom_item_component UNIQUE (bom_id, component_item_id),
        CONSTRAINT fk_bom_item_bom FOREIGN KEY (tenant_id, bom_id) REFERENCES ${S}.bom (tenant_id, id),
        CONSTRAINT fk_bom_item_parent FOREIGN KEY (bom_id, parent_item_id)
          REFERENCES ${S}.bom (id, item_id),
        CONSTRAINT fk_bom_item_component FOREIGN KEY (tenant_id, component_item_id)
          REFERENCES ${S}.item (tenant_id, id),
        CONSTRAINT ck_bom_item_not_self CHECK (component_item_id <> parent_item_id),
        CONSTRAINT ck_bom_item_quantity CHECK (quantity > 0),
        CONSTRAINT ck_bom_item_scrap CHECK (scrap_percentage >= 0 AND scrap_percentage < 100),
        CONSTRAINT ck_bom_item_line_no CHECK (line_no >= 1),
        CONSTRAINT ck_bom_item_issue_method CHECK (issue_method IN ('manual', 'backflush'))
      )`);
    await m.exec(
      `CREATE INDEX ix_bom_item_component ON ${S}.bom_item (tenant_id, component_item_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.bom_item_alternative (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        bom_id uuid NOT NULL,
        bom_item_id uuid NOT NULL,
        alternative_item_id uuid NOT NULL,
        quantity numeric(18,6) NOT NULL,
        uom varchar(10) NOT NULL,
        priority integer NOT NULL,
        notes text,
        CONSTRAINT pk_bom_item_alternative PRIMARY KEY (id),
        CONSTRAINT uq_bom_item_alternative UNIQUE (bom_item_id, alternative_item_id),
        CONSTRAINT fk_bom_item_alternative_line FOREIGN KEY (bom_id, bom_item_id)
          REFERENCES ${S}.bom_item (bom_id, id),
        CONSTRAINT fk_bom_item_alternative_tenant FOREIGN KEY (tenant_id, bom_item_id)
          REFERENCES ${S}.bom_item (tenant_id, id),
        CONSTRAINT fk_bom_item_alternative_item FOREIGN KEY (tenant_id, alternative_item_id)
          REFERENCES ${S}.item (tenant_id, id),
        CONSTRAINT ck_bom_item_alternative_quantity CHECK (quantity > 0),
        CONSTRAINT ck_bom_item_alternative_priority CHECK (priority >= 1)
      )`);
    await m.exec(
      `CREATE INDEX ix_bom_item_alternative_item ON ${S}.bom_item_alternative (tenant_id, alternative_item_id)`,
    );

    // -- routing -----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.routing (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        site_id uuid,
        routing_number varchar(40) NOT NULL,
        revision integer NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        sequencing varchar(20) NOT NULL,
        ${LIFECYCLE_COLUMNS},
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_routing PRIMARY KEY (id),
        CONSTRAINT uq_routing_tenant_number_revision UNIQUE (tenant_id, routing_number, revision),
        CONSTRAINT uq_routing_tenant_id_id UNIQUE (tenant_id, id),
        CONSTRAINT fk_routing_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item (tenant_id, id),
        CONSTRAINT fk_routing_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT ck_routing_sequencing CHECK (sequencing IN ('sequential', 'network')),
        ${STATUS_CHECK('routing')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_routing_one_active ON ${S}.routing (tenant_id, routing_number) WHERE status = 'active'`,
    );
    await m.exec(
      `CREATE INDEX ix_routing_item_status ON ${S}.routing (tenant_id, item_id, status)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.routing_operation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        routing_id uuid NOT NULL,
        operation_code varchar(20) NOT NULL,
        sequence integer NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        instructions text,
        work_center_id uuid NOT NULL,
        workstation_id uuid,
        setup_minutes numeric(12,4) NOT NULL,
        run_minutes_per_unit numeric(12,4) NOT NULL,
        is_mandatory boolean NOT NULL,
        document_id uuid,
        CONSTRAINT pk_routing_operation PRIMARY KEY (id),
        CONSTRAINT uq_routing_operation_code UNIQUE (routing_id, operation_code),
        CONSTRAINT uq_routing_operation_sequence UNIQUE (routing_id, sequence),
        CONSTRAINT uq_routing_operation_routing_id_id UNIQUE (routing_id, id),
        CONSTRAINT fk_routing_operation_routing FOREIGN KEY (tenant_id, routing_id)
          REFERENCES ${S}.routing (tenant_id, id),
        CONSTRAINT fk_routing_operation_work_center FOREIGN KEY (tenant_id, work_center_id)
          REFERENCES ${S}.work_center_ref (tenant_id, id),
        CONSTRAINT fk_routing_operation_workstation FOREIGN KEY (tenant_id, workstation_id)
          REFERENCES ${S}.workstation_ref (tenant_id, id),
        CONSTRAINT ck_routing_operation_sequence CHECK (sequence >= 1),
        CONSTRAINT ck_routing_operation_minutes CHECK (setup_minutes >= 0 AND run_minutes_per_unit >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_routing_operation_work_center ON ${S}.routing_operation (tenant_id, work_center_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.routing_operation_dependency (
        tenant_id uuid NOT NULL,
        routing_id uuid NOT NULL,
        predecessor_id uuid NOT NULL,
        successor_id uuid NOT NULL,
        CONSTRAINT pk_routing_operation_dependency PRIMARY KEY (predecessor_id, successor_id),
        CONSTRAINT fk_routing_operation_dependency_routing FOREIGN KEY (tenant_id, routing_id)
          REFERENCES ${S}.routing (tenant_id, id),
        CONSTRAINT fk_routing_operation_dependency_predecessor FOREIGN KEY (routing_id, predecessor_id)
          REFERENCES ${S}.routing_operation (routing_id, id),
        CONSTRAINT fk_routing_operation_dependency_successor FOREIGN KEY (routing_id, successor_id)
          REFERENCES ${S}.routing_operation (routing_id, id),
        CONSTRAINT ck_routing_operation_dependency_not_self CHECK (predecessor_id <> successor_id)
      )`);
    await m.exec(
      `CREATE INDEX ix_routing_operation_dependency_routing ON ${S}.routing_operation_dependency (routing_id)`,
    );

    // -- immutability guards -----------------------------------------------------------------
    // Lines of a revision change only while its header is draft.
    for (const [header, column] of [
      ['bom', 'bom_id'],
      ['routing', 'routing_id'],
    ] as const) {
      await m.exec(`
        CREATE FUNCTION ${S}.${header}_lines_draft_only() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE
          header_status varchar(20);
        BEGIN
          SELECT status INTO header_status FROM ${S}.${header}
           WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.${column} ELSE NEW.${column} END;
          IF header_status IS DISTINCT FROM 'draft' THEN
            RAISE EXCEPTION '${header.toUpperCase()}_NOT_EDITABLE: % is %, only draft revisions can change',
              '${header}', header_status USING ERRCODE = 'check_violation';
          END IF;
          IF TG_OP = 'UPDATE' AND NEW.${column} <> OLD.${column} THEN
            RAISE EXCEPTION '${header.toUpperCase()}_NOT_EDITABLE: lines cannot move between revisions'
              USING ERRCODE = 'check_violation';
          END IF;
          RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
        END $$`);
    }
    for (const [table, fn] of [
      ['bom_item', 'bom_lines_draft_only'],
      ['bom_item_alternative', 'bom_lines_draft_only'],
      ['routing_operation', 'routing_lines_draft_only'],
      ['routing_operation_dependency', 'routing_lines_draft_only'],
    ] as const) {
      await m.exec(
        `CREATE TRIGGER trg_${table}_draft_only BEFORE INSERT OR UPDATE OR DELETE ON ${S}.${table}
           FOR EACH ROW EXECUTE FUNCTION ${S}.${fn}()`,
      );
    }

    // Defining header columns are frozen once the revision leaves draft.
    await m.exec(`
      CREATE FUNCTION ${S}.definition_header_frozen() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'draft' AND (
             NEW.item_id IS DISTINCT FROM OLD.item_id
          OR NEW.revision IS DISTINCT FROM OLD.revision
          OR NEW.site_id IS DISTINCT FROM OLD.site_id
          OR to_jsonb(NEW) -> TG_ARGV[0] IS DISTINCT FROM to_jsonb(OLD) -> TG_ARGV[0]
          OR to_jsonb(NEW) -> TG_ARGV[1] IS DISTINCT FROM to_jsonb(OLD) -> TG_ARGV[1]
          OR to_jsonb(NEW) -> TG_ARGV[2] IS DISTINCT FROM to_jsonb(OLD) -> TG_ARGV[2]
          OR NEW.effective_from IS DISTINCT FROM OLD.effective_from
          OR NEW.effective_to IS DISTINCT FROM OLD.effective_to) THEN
          RAISE EXCEPTION '%_NOT_EDITABLE: the definition of a % revision cannot change',
            upper(TG_TABLE_NAME), OLD.status USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`);
    await m.exec(
      `CREATE TRIGGER trg_bom_header_frozen BEFORE UPDATE ON ${S}.bom FOR EACH ROW
         EXECUTE FUNCTION ${S}.definition_header_frozen('bom_number', 'base_quantity', 'bom_type')`,
    );
    await m.exec(
      `CREATE TRIGGER trg_routing_header_frozen BEFORE UPDATE ON ${S}.routing FOR EACH ROW
         EXECUTE FUNCTION ${S}.definition_header_frozen('routing_number', 'sequencing', 'routing_number')`,
    );

    const tables = [
      'work_center_ref',
      'workstation_ref',
      'bom',
      'bom_item',
      'bom_item_alternative',
      'routing',
      'routing_operation',
      'routing_operation_dependency',
    ];
    for (const table of tables) await m.enableTenantRls(`${S}.${table}`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: ['item', 'site_ref', ...tables].map((t) => `${S}.${t}`),
    });
    // Draft lines are replaced on save; the draft-only triggers guard every delete.
    await m.exec(
      `GRANT DELETE ON ${[
        'bom_item',
        'bom_item_alternative',
        'routing_operation',
        'routing_operation_dependency',
      ]
        .map((t) => `${S}.${t}`)
        .join(', ')} TO ${m.appRole}`,
    );
  },
};
