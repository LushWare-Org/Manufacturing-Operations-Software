/**
 * inventory-service schema (docs/DEV_SECTIONS/E-inventory-materials-management.md §4).
 *
 * - Projections of plants, items, machines and production orders (version-guarded copies).
 * - Configuration: policy, units, conversions; inventory data per item (settings, identifiers,
 *   suppliers, spare-part compatibility) and per plant (stock policies).
 * - Warehouses and a self-referencing location tree.
 * - Lots, serial numbers, serial history, lot genealogy.
 * - The ledger: movements, movement lines, append-only ledger entries; balances and moving
 *   average valuation as transactional projections of the ledger.
 * - Reservations with allocations, consumption records, stock adjustments.
 *
 * Integrity is enforced by the database where it can be: balances can never go negative or be
 * over-reserved (CHECK), a movement is reversed at most once, integration postings are unique
 * per (source, external id), composite keys keep every plant row inside its organization and
 * plant, and the ledger is append-only for the application role.
 */
import type { Migration } from '@mom/service-kit';

const S = 'inventory';
const NIL = `'00000000-0000-0000-0000-000000000000'::uuid`;

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';
const COST = 'numeric(18,6)';
const VALUE = 'numeric(20,6)';
const STOCK_STATUS = `('available', 'quarantine', 'inspection', 'blocked', 'rejected')`;
const ACTIVE_STATUS = (table: string) =>
  `CONSTRAINT ck_${table}_status CHECK (status IN ('active', 'inactive'))`;
const MOVEMENT_TYPES = `('purchase_receipt', 'production_receipt', 'customer_return', 'material_return',
  'production_issue', 'material_issue', 'sales_dispatch', 'supplier_return', 'scrap', 'write_off',
  'bin_transfer', 'warehouse_transfer', 'status_change', 'adjustment')`;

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
        tracking varchar(10) NOT NULL,
        procurement varchar(10) NOT NULL,
        status varchar(20) NOT NULL,
        shelf_life_days integer,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_ref PRIMARY KEY (id),
        CONSTRAINT uq_item_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`CREATE INDEX ix_item_ref_tenant_code ON ${S}.item_ref (tenant_id, code)`);
    await m.exec(`
      CREATE TABLE ${S}.machine_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        machine_code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        category_id uuid NOT NULL,
        lifecycle_status varchar(30) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_machine_ref PRIMARY KEY (id),
        CONSTRAINT uq_machine_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.production_order_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_number varchar(40) NOT NULL,
        item_id uuid NOT NULL,
        uom varchar(10) NOT NULL,
        status varchar(20) NOT NULL,
        planned_quantity ${QTY} NOT NULL,
        finished_good_quantity ${QTY} NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_production_order_ref PRIMARY KEY (id),
        CONSTRAINT uq_production_order_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);

    // -- configuration -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL,
        sequence_key varchar(40) NOT NULL,
        next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.inventory_policy (
        tenant_id uuid NOT NULL,
        default_allocation_strategy varchar(10) NOT NULL DEFAULT 'fefo',
        expiry_warning_days integer NOT NULL DEFAULT 30,
        auto_block_expired boolean NOT NULL DEFAULT true,
        reservation_approval_types text[] NOT NULL DEFAULT '{}',
        adjustment_approval_mode varchar(10) NOT NULL DEFAULT 'always',
        adjustment_value_threshold ${VALUE},
        adjustment_quantity_threshold ${QTY},
        adjustment_approval_item_types text[] NOT NULL DEFAULT '{}',
        currency_code varchar(3) NOT NULL DEFAULT 'USD',
        version integer NOT NULL,
        updated_at timestamptz NOT NULL,
        updated_by uuid,
        CONSTRAINT pk_inventory_policy PRIMARY KEY (tenant_id),
        CONSTRAINT ck_inventory_policy_strategy CHECK (default_allocation_strategy IN ('fifo', 'fefo')),
        CONSTRAINT ck_inventory_policy_mode CHECK (adjustment_approval_mode IN ('always', 'threshold', 'never')),
        CONSTRAINT ck_inventory_policy_days CHECK (expiry_warning_days BETWEEN 0 AND 365)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.uom (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(10) NOT NULL,
        name varchar(200) NOT NULL,
        dimension varchar(10) NOT NULL,
        decimals smallint NOT NULL,
        status varchar(10) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_uom PRIMARY KEY (id),
        CONSTRAINT uq_uom_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_uom_code CHECK (code ~ '^[A-Z0-9_]+$'),
        CONSTRAINT ck_uom_dimension CHECK (dimension IN ('count', 'mass', 'volume', 'length', 'area', 'time', 'other')),
        CONSTRAINT ck_uom_decimals CHECK (decimals BETWEEN 0 AND 6),
        ${ACTIVE_STATUS('uom')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.uom_conversion (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid,
        from_uom varchar(10) NOT NULL,
        to_uom varchar(10) NOT NULL,
        factor numeric(24,12) NOT NULL,
        status varchar(10) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_uom_conversion PRIMARY KEY (id),
        CONSTRAINT fk_uom_conversion_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_uom_conversion_factor CHECK (factor > 0),
        CONSTRAINT ck_uom_conversion_units CHECK (from_uom <> to_uom),
        ${ACTIVE_STATUS('uom_conversion')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_uom_conversion_pair ON ${S}.uom_conversion (tenant_id, COALESCE(item_id, ${NIL}), from_uom, to_uom)`,
    );

    // -- item data ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.item_setting (
        item_id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        material_group varchar(100),
        product_family varchar(100),
        storage_requirements text,
        handling_requirements text,
        hazard_class varchar(50),
        allocation_strategy varchar(10),
        inspection_on_receipt boolean NOT NULL DEFAULT false,
        shelf_life_days integer,
        purchase_uom varchar(10),
        storage_uom varchar(10),
        consumption_uom varchar(10),
        manufacturer varchar(200),
        brand varchar(200),
        standard_cost ${COST},
        image_document_id uuid,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_item_setting PRIMARY KEY (item_id),
        CONSTRAINT fk_item_setting_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_item_setting_strategy CHECK (allocation_strategy IS NULL OR allocation_strategy IN ('fifo', 'fefo')),
        CONSTRAINT ck_item_setting_shelf_life CHECK (shelf_life_days IS NULL OR shelf_life_days > 0),
        CONSTRAINT ck_item_setting_cost CHECK (standard_cost IS NULL OR standard_cost >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_item_setting_group ON ${S}.item_setting (tenant_id, material_group)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.item_identifier (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        identifier_type varchar(30) NOT NULL,
        value varchar(200) NOT NULL,
        created_at timestamptz NOT NULL,
        created_by uuid,
        CONSTRAINT pk_item_identifier PRIMARY KEY (id),
        CONSTRAINT uq_item_identifier_value UNIQUE (tenant_id, identifier_type, value),
        CONSTRAINT fk_item_identifier_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_item_identifier_type CHECK (identifier_type IN ('barcode', 'qr_code', 'gtin',
          'manufacturer_part_number', 'supplier_part_number', 'internal_reference', 'other'))
      )`);
    await m.exec(`CREATE INDEX ix_item_identifier_item ON ${S}.item_identifier (item_id)`);
    await m.exec(
      `CREATE INDEX ix_item_identifier_value ON ${S}.item_identifier (tenant_id, value)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.item_supplier (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        supplier_code varchar(40) NOT NULL,
        supplier_name varchar(200) NOT NULL,
        supplier_item_code varchar(100),
        lead_time_days integer,
        minimum_order_quantity ${QTY},
        purchase_uom varchar(10),
        last_unit_price ${COST},
        currency_code varchar(3),
        is_preferred boolean NOT NULL DEFAULT false,
        status varchar(10) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_item_supplier PRIMARY KEY (id),
        CONSTRAINT uq_item_supplier_code UNIQUE (tenant_id, item_id, supplier_code),
        CONSTRAINT fk_item_supplier_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_item_supplier_lead_time CHECK (lead_time_days IS NULL OR lead_time_days >= 0),
        ${ACTIVE_STATUS('item_supplier')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_item_supplier_preferred ON ${S}.item_supplier (item_id) WHERE is_preferred AND status = 'active'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.item_compatibility (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        target_type varchar(20) NOT NULL,
        target_id uuid NOT NULL,
        notes text,
        created_at timestamptz NOT NULL,
        created_by uuid,
        CONSTRAINT pk_item_compatibility PRIMARY KEY (id),
        CONSTRAINT uq_item_compatibility_target UNIQUE (tenant_id, item_id, target_type, target_id),
        CONSTRAINT fk_item_compatibility_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_item_compatibility_type CHECK (target_type IN ('machine', 'machine_category'))
      )`);
    await m.exec(
      `CREATE INDEX ix_item_compatibility_target ON ${S}.item_compatibility (tenant_id, target_type, target_id)`,
    );

    // -- warehouses and locations -------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.warehouse (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        warehouse_type varchar(20) NOT NULL,
        address text,
        description text,
        status varchar(10) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_warehouse PRIMARY KEY (id),
        CONSTRAINT uq_warehouse_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_warehouse_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_warehouse_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT ck_warehouse_type CHECK (warehouse_type IN ('raw_material', 'component', 'finished_goods',
          'spare_parts', 'production_floor', 'quarantine', 'scrap', 'general')),
        ${ACTIVE_STATUS('warehouse')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.storage_location (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        warehouse_id uuid NOT NULL,
        parent_id uuid,
        location_type varchar(10) NOT NULL,
        code varchar(30) NOT NULL,
        full_code varchar(200) NOT NULL,
        name varchar(200) NOT NULL,
        is_storable boolean NOT NULL,
        capacity_quantity ${QTY},
        capacity_uom varchar(10),
        max_weight_kg ${QTY},
        storage_conditions text,
        allowed_item_types text[] NOT NULL DEFAULT '{}',
        status varchar(10) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_storage_location PRIMARY KEY (id),
        CONSTRAINT uq_storage_location_full_code UNIQUE (warehouse_id, full_code),
        CONSTRAINT uq_storage_location_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT uq_storage_location_tenant_warehouse_id UNIQUE (tenant_id, warehouse_id, id),
        CONSTRAINT fk_storage_location_warehouse FOREIGN KEY (tenant_id, site_id, warehouse_id)
          REFERENCES ${S}.warehouse (tenant_id, site_id, id),
        CONSTRAINT fk_storage_location_parent FOREIGN KEY (tenant_id, warehouse_id, parent_id)
          REFERENCES ${S}.storage_location (tenant_id, warehouse_id, id),
        CONSTRAINT ck_storage_location_type CHECK (location_type IN ('zone', 'aisle', 'rack', 'shelf', 'bin')),
        CONSTRAINT ck_storage_location_status CHECK (status IN ('active', 'inactive', 'blocked')),
        CONSTRAINT ck_storage_location_parent CHECK (parent_id IS NULL OR parent_id <> id)
      )`);
    await m.exec(
      `CREATE INDEX ix_storage_location_parent ON ${S}.storage_location (warehouse_id, parent_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.item_stock_policy (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        item_id uuid NOT NULL,
        min_quantity ${QTY},
        max_quantity ${QTY},
        reorder_point ${QTY},
        reorder_quantity ${QTY},
        safety_stock ${QTY},
        lead_time_days integer,
        default_warehouse_id uuid,
        below_reorder_since timestamptz,
        ${AUDIT},
        CONSTRAINT pk_item_stock_policy PRIMARY KEY (id),
        CONSTRAINT uq_item_stock_policy_site_item UNIQUE (tenant_id, site_id, item_id),
        CONSTRAINT fk_item_stock_policy_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_item_stock_policy_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_item_stock_policy_warehouse FOREIGN KEY (tenant_id, site_id, default_warehouse_id)
          REFERENCES ${S}.warehouse (tenant_id, site_id, id),
        CONSTRAINT ck_item_stock_policy_values CHECK (
          COALESCE(min_quantity, 0) >= 0 AND COALESCE(max_quantity, 0) >= 0 AND COALESCE(reorder_point, 0) >= 0
          AND COALESCE(reorder_quantity, 0) >= 0 AND COALESCE(safety_stock, 0) >= 0
          AND COALESCE(lead_time_days, 0) >= 0),
        CONSTRAINT ck_item_stock_policy_max CHECK (max_quantity IS NULL OR (
          max_quantity >= COALESCE(min_quantity, 0) AND max_quantity >= COALESCE(reorder_point, 0)))
      )`);

    // -- lots and serials --------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.inventory_lot (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        lot_number varchar(60) NOT NULL,
        origin varchar(20) NOT NULL,
        supplier_code varchar(40),
        supplier_name varchar(200),
        supplier_lot_number varchar(100),
        manufacturer_lot_number varchar(100),
        manufactured_on date,
        expires_on date,
        received_on date,
        quality_status varchar(20) NOT NULL,
        status_reason text,
        purchase_order_reference varchar(100),
        production_order_id uuid,
        notes text,
        expiry_warned_at timestamptz,
        expired_at timestamptz,
        ${AUDIT},
        CONSTRAINT pk_inventory_lot PRIMARY KEY (id),
        CONSTRAINT uq_inventory_lot_number UNIQUE (tenant_id, item_id, lot_number),
        CONSTRAINT uq_inventory_lot_tenant_id UNIQUE (tenant_id, id),
        CONSTRAINT uq_inventory_lot_tenant_item_id UNIQUE (tenant_id, item_id, id),
        CONSTRAINT fk_inventory_lot_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_inventory_lot_origin CHECK (origin IN ('purchase', 'production', 'return', 'adjustment', 'manual')),
        CONSTRAINT ck_inventory_lot_status CHECK (quality_status IN ${STOCK_STATUS}),
        CONSTRAINT ck_inventory_lot_dates CHECK (expires_on IS NULL OR manufactured_on IS NULL OR expires_on >= manufactured_on)
      )`);
    await m.exec(
      `CREATE INDEX ix_inventory_lot_expiry ON ${S}.inventory_lot (tenant_id, expires_on)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_lot_production_order ON ${S}.inventory_lot (production_order_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.lot_genealogy (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        parent_lot_id uuid NOT NULL,
        child_lot_id uuid NOT NULL,
        production_order_id uuid,
        movement_id uuid NOT NULL,
        quantity ${QTY},
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_lot_genealogy PRIMARY KEY (id),
        CONSTRAINT fk_lot_genealogy_parent FOREIGN KEY (tenant_id, parent_lot_id) REFERENCES ${S}.inventory_lot (tenant_id, id),
        CONSTRAINT fk_lot_genealogy_child FOREIGN KEY (tenant_id, child_lot_id) REFERENCES ${S}.inventory_lot (tenant_id, id),
        CONSTRAINT ck_lot_genealogy_self CHECK (parent_lot_id <> child_lot_id)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_lot_genealogy_link ON ${S}.lot_genealogy (parent_lot_id, child_lot_id, COALESCE(production_order_id, ${NIL}))`,
    );
    await m.exec(`CREATE INDEX ix_lot_genealogy_child ON ${S}.lot_genealogy (child_lot_id)`);

    // -- ledger ------------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.stock_movement (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        movement_number varchar(30) NOT NULL,
        movement_type varchar(30) NOT NULL,
        status varchar(10) NOT NULL,
        reference_type varchar(30),
        reference_id uuid,
        reference_number varchar(100),
        production_order_id uuid,
        reservation_id uuid,
        adjustment_id uuid,
        machine_id uuid,
        supplier_code varchar(40),
        supplier_name varchar(200),
        reversal_of_id uuid,
        is_reversal boolean NOT NULL DEFAULT false,
        external_source varchar(50),
        external_id varchar(200),
        occurred_at timestamptz NOT NULL,
        posted_at timestamptz,
        posted_by uuid,
        reason text,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_stock_movement PRIMARY KEY (id),
        CONSTRAINT uq_stock_movement_number UNIQUE (tenant_id, movement_number),
        CONSTRAINT uq_stock_movement_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_stock_movement_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_stock_movement_reversal FOREIGN KEY (tenant_id, site_id, reversal_of_id)
          REFERENCES ${S}.stock_movement (tenant_id, site_id, id),
        CONSTRAINT ck_stock_movement_type CHECK (movement_type IN ${MOVEMENT_TYPES}),
        CONSTRAINT ck_stock_movement_status CHECK (status IN ('draft', 'posted', 'cancelled')),
        CONSTRAINT ck_stock_movement_posted CHECK ((status = 'posted') = (posted_at IS NOT NULL)),
        CONSTRAINT ck_stock_movement_reversal CHECK (is_reversal = (reversal_of_id IS NOT NULL)),
        CONSTRAINT ck_stock_movement_external CHECK ((external_source IS NULL) = (external_id IS NULL))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_stock_movement_reversal ON ${S}.stock_movement (reversal_of_id) WHERE reversal_of_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE UNIQUE INDEX uq_stock_movement_external ON ${S}.stock_movement (tenant_id, external_source, external_id) WHERE external_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_stock_movement_site_posted ON ${S}.stock_movement (tenant_id, site_id, posted_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_stock_movement_order ON ${S}.stock_movement (production_order_id) WHERE production_order_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_stock_movement_reference ON ${S}.stock_movement (tenant_id, reference_type, reference_number)`,
    );
    await m.exec(
      `CREATE INDEX ix_stock_movement_reservation ON ${S}.stock_movement (reservation_id) WHERE reservation_id IS NOT NULL`,
    );
    await m.exec(`
      CREATE TABLE ${S}.stock_movement_line (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        movement_id uuid NOT NULL,
        line_no integer NOT NULL,
        item_id uuid NOT NULL,
        quantity ${QTY} NOT NULL,
        uom varchar(10) NOT NULL,
        conversion_factor numeric(24,12) NOT NULL,
        base_quantity ${QTY} NOT NULL,
        base_uom varchar(10) NOT NULL,
        from_location_id uuid,
        to_location_id uuid,
        from_status varchar(20),
        to_status varchar(20),
        lot_id uuid,
        lot_number varchar(60),
        lot_details jsonb,
        serial_numbers text[] NOT NULL DEFAULT '{}',
        unit_cost ${COST},
        reservation_line_id uuid,
        reason_code varchar(50),
        notes text,
        CONSTRAINT pk_stock_movement_line PRIMARY KEY (id),
        CONSTRAINT uq_stock_movement_line_no UNIQUE (movement_id, line_no),
        CONSTRAINT fk_stock_movement_line_movement FOREIGN KEY (tenant_id, site_id, movement_id)
          REFERENCES ${S}.stock_movement (tenant_id, site_id, id),
        CONSTRAINT fk_stock_movement_line_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_stock_movement_line_from FOREIGN KEY (tenant_id, site_id, from_location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT fk_stock_movement_line_to FOREIGN KEY (tenant_id, site_id, to_location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT fk_stock_movement_line_lot FOREIGN KEY (tenant_id, item_id, lot_id)
          REFERENCES ${S}.inventory_lot (tenant_id, item_id, id),
        CONSTRAINT ck_stock_movement_line_quantity CHECK (quantity > 0 AND base_quantity > 0 AND conversion_factor > 0),
        CONSTRAINT ck_stock_movement_line_from_status CHECK (from_status IS NULL OR from_status IN ${STOCK_STATUS}),
        CONSTRAINT ck_stock_movement_line_to_status CHECK (to_status IS NULL OR to_status IN ${STOCK_STATUS}),
        CONSTRAINT ck_stock_movement_line_cost CHECK (unit_cost IS NULL OR unit_cost >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_stock_movement_line_item ON ${S}.stock_movement_line (tenant_id, item_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.inventory_balance (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        warehouse_id uuid NOT NULL,
        location_id uuid NOT NULL,
        item_id uuid NOT NULL,
        lot_id uuid,
        lot_key uuid GENERATED ALWAYS AS (COALESCE(lot_id, ${NIL})) STORED,
        stock_status varchar(20) NOT NULL,
        on_hand ${QTY} NOT NULL DEFAULT 0,
        reserved ${QTY} NOT NULL DEFAULT 0,
        last_receipt_at timestamptz,
        last_movement_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_inventory_balance PRIMARY KEY (id),
        CONSTRAINT uq_inventory_balance_bucket UNIQUE (tenant_id, item_id, location_id, lot_key, stock_status),
        CONSTRAINT uq_inventory_balance_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_inventory_balance_location FOREIGN KEY (tenant_id, site_id, location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT fk_inventory_balance_warehouse FOREIGN KEY (tenant_id, warehouse_id, location_id)
          REFERENCES ${S}.storage_location (tenant_id, warehouse_id, id),
        CONSTRAINT fk_inventory_balance_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_inventory_balance_lot FOREIGN KEY (tenant_id, item_id, lot_id)
          REFERENCES ${S}.inventory_lot (tenant_id, item_id, id),
        CONSTRAINT ck_inventory_balance_status CHECK (stock_status IN ${STOCK_STATUS}),
        CONSTRAINT ck_inventory_balance_on_hand CHECK (on_hand >= 0),
        CONSTRAINT ck_inventory_balance_reserved CHECK (reserved >= 0 AND reserved <= on_hand),
        CONSTRAINT ck_inventory_balance_reserved_status CHECK (reserved = 0 OR stock_status = 'available')
      )`);
    await m.exec(
      `CREATE INDEX ix_inventory_balance_site_item ON ${S}.inventory_balance (tenant_id, site_id, item_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_balance_positive ON ${S}.inventory_balance (tenant_id, site_id, item_id, stock_status) WHERE on_hand > 0`,
    );
    await m.exec(`CREATE INDEX ix_inventory_balance_lot ON ${S}.inventory_balance (lot_id)`);
    await m.exec(
      `CREATE INDEX ix_inventory_balance_location ON ${S}.inventory_balance (location_id)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.inventory_ledger_entry (
        id uuid NOT NULL,
        seq bigint GENERATED ALWAYS AS IDENTITY,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        movement_id uuid NOT NULL,
        movement_line_id uuid NOT NULL,
        movement_type varchar(30) NOT NULL,
        balance_id uuid NOT NULL,
        item_id uuid NOT NULL,
        warehouse_id uuid NOT NULL,
        location_id uuid NOT NULL,
        lot_id uuid,
        stock_status varchar(20) NOT NULL,
        quantity ${QTY} NOT NULL,
        unit_cost ${COST},
        value ${VALUE},
        balance_after ${QTY} NOT NULL,
        posted_at timestamptz NOT NULL,
        posted_by uuid NOT NULL,
        CONSTRAINT pk_inventory_ledger_entry PRIMARY KEY (id),
        CONSTRAINT uq_inventory_ledger_entry_seq UNIQUE (seq),
        CONSTRAINT fk_inventory_ledger_entry_movement FOREIGN KEY (tenant_id, site_id, movement_id)
          REFERENCES ${S}.stock_movement (tenant_id, site_id, id),
        CONSTRAINT fk_inventory_ledger_entry_balance FOREIGN KEY (tenant_id, site_id, balance_id)
          REFERENCES ${S}.inventory_balance (tenant_id, site_id, id),
        CONSTRAINT ck_inventory_ledger_entry_quantity CHECK (quantity <> 0),
        CONSTRAINT ck_inventory_ledger_entry_status CHECK (stock_status IN ${STOCK_STATUS})
      )`);
    await m.exec(
      `CREATE INDEX ix_inventory_ledger_entry_item ON ${S}.inventory_ledger_entry (tenant_id, item_id, posted_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_ledger_entry_movement ON ${S}.inventory_ledger_entry (movement_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_ledger_entry_lot ON ${S}.inventory_ledger_entry (lot_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_ledger_entry_balance ON ${S}.inventory_ledger_entry (balance_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_inventory_ledger_entry_site_posted ON ${S}.inventory_ledger_entry (tenant_id, site_id, posted_at)`,
    );

    await m.exec(`
      CREATE TABLE ${S}.item_valuation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        item_id uuid NOT NULL,
        quantity ${QTY} NOT NULL,
        value ${VALUE} NOT NULL,
        average_unit_cost ${COST} NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_item_valuation PRIMARY KEY (id),
        CONSTRAINT uq_item_valuation_site_item UNIQUE (tenant_id, site_id, item_id),
        CONSTRAINT fk_item_valuation_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_item_valuation_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_item_valuation_values CHECK (quantity >= 0 AND average_unit_cost >= 0)
      )`);

    await m.exec(`
      CREATE TABLE ${S}.serial_number (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid NOT NULL,
        serial_number varchar(100) NOT NULL,
        lot_id uuid,
        status varchar(30) NOT NULL,
        site_id uuid,
        location_id uuid,
        stock_status varchar(20),
        last_movement_id uuid,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_serial_number PRIMARY KEY (id),
        CONSTRAINT uq_serial_number_value UNIQUE (tenant_id, item_id, serial_number),
        CONSTRAINT fk_serial_number_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_serial_number_location FOREIGN KEY (tenant_id, site_id, location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT ck_serial_number_status CHECK (status IN ('in_stock', 'issued', 'dispatched', 'scrapped',
          'returned_to_supplier', 'written_off')),
        CONSTRAINT ck_serial_number_location CHECK ((status = 'in_stock') = (location_id IS NOT NULL)
          AND (status = 'in_stock') = (stock_status IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_serial_number_location ON ${S}.serial_number (location_id) WHERE location_id IS NOT NULL`,
    );
    await m.exec(`
      CREATE TABLE ${S}.serial_movement (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        serial_id uuid NOT NULL,
        movement_id uuid NOT NULL,
        movement_line_id uuid NOT NULL,
        from_location_id uuid,
        to_location_id uuid,
        from_status varchar(30),
        to_status varchar(30) NOT NULL,
        occurred_at timestamptz NOT NULL,
        CONSTRAINT pk_serial_movement PRIMARY KEY (id),
        CONSTRAINT fk_serial_movement_movement FOREIGN KEY (tenant_id, site_id, movement_id)
          REFERENCES ${S}.stock_movement (tenant_id, site_id, id)
      )`);
    await m.exec(
      `CREATE INDEX ix_serial_movement_serial ON ${S}.serial_movement (serial_id, occurred_at)`,
    );

    // -- reservations ------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.material_reservation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        reservation_number varchar(30) NOT NULL,
        reference_type varchar(30) NOT NULL,
        reference_id uuid,
        reference_number varchar(100),
        production_order_id uuid,
        machine_id uuid,
        warehouse_id uuid,
        priority smallint NOT NULL,
        required_date date,
        expires_at timestamptz,
        status varchar(20) NOT NULL,
        requested_by uuid,
        decided_by uuid,
        decided_at timestamptz,
        decision_note text,
        release_reason text,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_material_reservation PRIMARY KEY (id),
        CONSTRAINT uq_material_reservation_number UNIQUE (tenant_id, reservation_number),
        CONSTRAINT uq_material_reservation_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_material_reservation_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_material_reservation_warehouse FOREIGN KEY (tenant_id, site_id, warehouse_id)
          REFERENCES ${S}.warehouse (tenant_id, site_id, id),
        CONSTRAINT ck_material_reservation_reference CHECK (reference_type IN ('production_order',
          'maintenance_work_order', 'internal', 'project', 'other')),
        CONSTRAINT ck_material_reservation_status CHECK (status IN ('draft', 'pending_approval', 'reserved',
          'partially_issued', 'fully_issued', 'released', 'cancelled', 'expired')),
        CONSTRAINT ck_material_reservation_priority CHECK (priority BETWEEN 1 AND 5)
      )`);
    await m.exec(
      `CREATE INDEX ix_material_reservation_site_status ON ${S}.material_reservation (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_material_reservation_order ON ${S}.material_reservation (production_order_id) WHERE production_order_id IS NOT NULL`,
    );
    await m.exec(`
      CREATE TABLE ${S}.material_reservation_line (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        reservation_id uuid NOT NULL,
        line_no integer NOT NULL,
        item_id uuid NOT NULL,
        uom varchar(10) NOT NULL,
        required_quantity ${QTY} NOT NULL,
        reserved_quantity ${QTY} NOT NULL DEFAULT 0,
        issued_quantity ${QTY} NOT NULL DEFAULT 0,
        location_id uuid,
        lot_id uuid,
        expiry_not_before date,
        compatibility_override_reason text,
        version integer NOT NULL,
        CONSTRAINT pk_material_reservation_line PRIMARY KEY (id),
        CONSTRAINT uq_material_reservation_line_no UNIQUE (reservation_id, line_no),
        CONSTRAINT uq_material_reservation_line_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_material_reservation_line_reservation FOREIGN KEY (tenant_id, site_id, reservation_id)
          REFERENCES ${S}.material_reservation (tenant_id, site_id, id),
        CONSTRAINT fk_material_reservation_line_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_material_reservation_line_location FOREIGN KEY (tenant_id, site_id, location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT fk_material_reservation_line_lot FOREIGN KEY (tenant_id, item_id, lot_id)
          REFERENCES ${S}.inventory_lot (tenant_id, item_id, id),
        CONSTRAINT ck_material_reservation_line_quantities CHECK (required_quantity > 0
          AND reserved_quantity >= 0 AND issued_quantity >= 0
          AND issued_quantity <= required_quantity
          AND reserved_quantity + issued_quantity <= required_quantity)
      )`);
    await m.exec(
      `CREATE INDEX ix_material_reservation_line_item ON ${S}.material_reservation_line (tenant_id, item_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.material_reservation_allocation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        reservation_line_id uuid NOT NULL,
        balance_id uuid NOT NULL,
        item_id uuid NOT NULL,
        location_id uuid NOT NULL,
        lot_id uuid,
        allocated_quantity ${QTY} NOT NULL,
        open_quantity ${QTY} NOT NULL,
        issued_quantity ${QTY} NOT NULL DEFAULT 0,
        status varchar(10) NOT NULL,
        allocated_at timestamptz NOT NULL,
        closed_at timestamptz,
        CONSTRAINT pk_material_reservation_allocation PRIMARY KEY (id),
        CONSTRAINT fk_material_reservation_allocation_line FOREIGN KEY (tenant_id, site_id, reservation_line_id)
          REFERENCES ${S}.material_reservation_line (tenant_id, site_id, id),
        CONSTRAINT fk_material_reservation_allocation_balance FOREIGN KEY (tenant_id, site_id, balance_id)
          REFERENCES ${S}.inventory_balance (tenant_id, site_id, id),
        CONSTRAINT ck_material_reservation_allocation_quantities CHECK (allocated_quantity > 0
          AND open_quantity >= 0 AND open_quantity <= allocated_quantity
          AND issued_quantity >= 0 AND issued_quantity <= allocated_quantity),
        CONSTRAINT ck_material_reservation_allocation_status CHECK (status IN ('open', 'closed')
          AND (status = 'open' OR open_quantity = 0))
      )`);
    await m.exec(
      `CREATE INDEX ix_material_reservation_allocation_line ON ${S}.material_reservation_allocation (reservation_line_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_material_reservation_allocation_balance ON ${S}.material_reservation_allocation (balance_id) WHERE status = 'open'`,
    );

    // -- consumption -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.consumption_record (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        record_number varchar(30) NOT NULL,
        reference_type varchar(30) NOT NULL,
        reference_id uuid,
        reference_number varchar(100),
        reference_key varchar(100) GENERATED ALWAYS AS (COALESCE(reference_id::text, reference_number)) STORED,
        production_order_id uuid,
        status varchar(10) NOT NULL,
        closed_at timestamptz,
        closed_by uuid,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_consumption_record PRIMARY KEY (id),
        CONSTRAINT uq_consumption_record_number UNIQUE (tenant_id, record_number),
        CONSTRAINT uq_consumption_record_reference UNIQUE (tenant_id, reference_type, reference_key),
        CONSTRAINT uq_consumption_record_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_consumption_record_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT ck_consumption_record_reference CHECK (reference_type IN ('production_order', 'maintenance_work_order', 'other')
          AND (reference_id IS NOT NULL OR reference_number IS NOT NULL)),
        CONSTRAINT ck_consumption_record_status CHECK (status IN ('open', 'closed'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.consumption_plan_line (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        record_id uuid NOT NULL,
        item_id uuid NOT NULL,
        planned_quantity ${QTY} NOT NULL,
        uom varchar(10) NOT NULL,
        source varchar(20) NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_consumption_plan_line PRIMARY KEY (id),
        CONSTRAINT uq_consumption_plan_line_item UNIQUE (record_id, item_id),
        CONSTRAINT fk_consumption_plan_line_record FOREIGN KEY (tenant_id, site_id, record_id)
          REFERENCES ${S}.consumption_record (tenant_id, site_id, id),
        CONSTRAINT fk_consumption_plan_line_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_consumption_plan_line_quantity CHECK (planned_quantity >= 0),
        CONSTRAINT ck_consumption_plan_line_source CHECK (source IN ('reservation', 'production_order', 'manual'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.consumption_wastage (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        record_id uuid NOT NULL,
        item_id uuid NOT NULL,
        quantity ${QTY} NOT NULL,
        reason_code varchar(20) NOT NULL,
        notes text,
        recorded_by uuid NOT NULL,
        recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_consumption_wastage PRIMARY KEY (id),
        CONSTRAINT fk_consumption_wastage_record FOREIGN KEY (tenant_id, site_id, record_id)
          REFERENCES ${S}.consumption_record (tenant_id, site_id, id),
        CONSTRAINT fk_consumption_wastage_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT ck_consumption_wastage_quantity CHECK (quantity > 0),
        CONSTRAINT ck_consumption_wastage_reason CHECK (reason_code IN ('process_loss', 'spillage', 'setup',
          'quality_defect', 'damage', 'other'))
      )`);
    await m.exec(
      `CREATE INDEX ix_consumption_wastage_record ON ${S}.consumption_wastage (record_id)`,
    );

    // -- adjustments -------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.stock_adjustment (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        adjustment_number varchar(30) NOT NULL,
        adjustment_type varchar(10) NOT NULL,
        reason_code varchar(20) NOT NULL,
        warehouse_id uuid,
        status varchar(20) NOT NULL,
        requires_approval boolean NOT NULL DEFAULT false,
        approval_rule text,
        total_quantity_delta ${QTY},
        total_value ${VALUE},
        submitted_by uuid,
        submitted_at timestamptz,
        decided_by uuid,
        decided_at timestamptz,
        decision_note text,
        posted_by uuid,
        posted_at timestamptz,
        movement_id uuid,
        notes text,
        ${AUDIT},
        CONSTRAINT pk_stock_adjustment PRIMARY KEY (id),
        CONSTRAINT uq_stock_adjustment_number UNIQUE (tenant_id, adjustment_number),
        CONSTRAINT uq_stock_adjustment_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_stock_adjustment_site FOREIGN KEY (tenant_id, site_id) REFERENCES ${S}.site_ref (tenant_id, id),
        CONSTRAINT fk_stock_adjustment_warehouse FOREIGN KEY (tenant_id, site_id, warehouse_id)
          REFERENCES ${S}.warehouse (tenant_id, site_id, id),
        CONSTRAINT fk_stock_adjustment_movement FOREIGN KEY (tenant_id, site_id, movement_id)
          REFERENCES ${S}.stock_movement (tenant_id, site_id, id),
        CONSTRAINT ck_stock_adjustment_type CHECK (adjustment_type IN ('count', 'delta')),
        CONSTRAINT ck_stock_adjustment_reason CHECK (reason_code IN ('physical_count', 'damaged', 'lost',
          'expired', 'discrepancy', 'data_correction', 'scrap', 'found', 'other')),
        CONSTRAINT ck_stock_adjustment_status CHECK (status IN ('draft', 'pending_approval', 'approved',
          'rejected', 'posted', 'cancelled')),
        CONSTRAINT ck_stock_adjustment_posted CHECK ((status = 'posted') = (movement_id IS NOT NULL))
      )`);
    await m.exec(
      `CREATE INDEX ix_stock_adjustment_site_status ON ${S}.stock_adjustment (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.stock_adjustment_line (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        adjustment_id uuid NOT NULL,
        line_no integer NOT NULL,
        item_id uuid NOT NULL,
        location_id uuid NOT NULL,
        lot_id uuid,
        lot_number varchar(60),
        stock_status varchar(20) NOT NULL,
        expected_quantity ${QTY},
        counted_quantity ${QTY},
        quantity_delta ${QTY},
        posted_delta ${QTY},
        unit_cost ${COST},
        value ${VALUE},
        serial_numbers text[] NOT NULL DEFAULT '{}',
        notes text,
        CONSTRAINT pk_stock_adjustment_line PRIMARY KEY (id),
        CONSTRAINT uq_stock_adjustment_line_no UNIQUE (adjustment_id, line_no),
        CONSTRAINT fk_stock_adjustment_line_adjustment FOREIGN KEY (tenant_id, site_id, adjustment_id)
          REFERENCES ${S}.stock_adjustment (tenant_id, site_id, id),
        CONSTRAINT fk_stock_adjustment_line_item FOREIGN KEY (tenant_id, item_id) REFERENCES ${S}.item_ref (tenant_id, id),
        CONSTRAINT fk_stock_adjustment_line_location FOREIGN KEY (tenant_id, site_id, location_id)
          REFERENCES ${S}.storage_location (tenant_id, site_id, id),
        CONSTRAINT fk_stock_adjustment_line_lot FOREIGN KEY (tenant_id, item_id, lot_id)
          REFERENCES ${S}.inventory_lot (tenant_id, item_id, id),
        CONSTRAINT ck_stock_adjustment_line_status CHECK (stock_status IN ${STOCK_STATUS}),
        CONSTRAINT ck_stock_adjustment_line_counted CHECK (counted_quantity IS NULL OR counted_quantity >= 0)
      )`);

    // -- RLS and grants ----------------------------------------------------------------------
    const projections = ['site_ref', 'item_ref', 'machine_ref', 'production_order_ref'];
    const orgTables = [
      'number_sequence',
      'uom',
      'uom_conversion',
      'item_setting',
      'item_identifier',
      'item_supplier',
      'item_compatibility',
      'inventory_lot',
      'lot_genealogy',
      'serial_number',
    ];
    const plantTables = [
      'warehouse',
      'storage_location',
      'item_stock_policy',
      'stock_movement',
      'stock_movement_line',
      'inventory_balance',
      'inventory_ledger_entry',
      'item_valuation',
      'serial_movement',
      'material_reservation',
      'material_reservation_line',
      'material_reservation_allocation',
      'consumption_record',
      'consumption_plan_line',
      'consumption_wastage',
      'stock_adjustment',
      'stock_adjustment_line',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.enableTenantRls(`${S}.inventory_policy`);
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    const appendOnly = [
      'inventory_ledger_entry',
      'serial_movement',
      'lot_genealogy',
      'consumption_wastage',
      'item_identifier',
      'item_compatibility',
    ];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        'number_sequence',
        'inventory_policy',
        'uom',
        'uom_conversion',
        'item_setting',
        'item_supplier',
        'inventory_lot',
        'serial_number',
        ...plantTables.filter((t) => !appendOnly.includes(t)),
      ]),
      appendOnly: q(appendOnly),
    });
    // Mapping data removed by an audited command; the ledger never is.
    await m.exec(
      `GRANT DELETE ON ${q(['item_identifier', 'item_compatibility', 'consumption_plan_line', 'stock_adjustment_line']).join(', ')} TO ${m.appRole}`,
    );
  },
};
