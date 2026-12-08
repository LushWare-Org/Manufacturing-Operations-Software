/**
 * procurement-service schema (docs/DEV_SECTIONS/H-procurement-management.md §5).
 *
 * - Projections of plants, departments, items and employees.
 * - Configuration: policy, purchase categories, payment / delivery terms, tax codes, exchange
 *   rates, approval rules, approval authorities and delegations.
 * - Supplier master with contacts, addresses, categories, commercial catalog, certifications,
 *   qualification records, communication log and quality outcomes from quality-service.
 * - Demand signals, requisitions and their lines.
 * - Sourcing: RFQs, lines, invited suppliers, quotations (revisions keep the originals), lines,
 *   charges, evaluations, sourcing decisions and awarded lines.
 * - Approval requests and their level decisions (organization tables: supplier approvals have no
 *   plant; reads are filtered by permission).
 * - Purchase orders with lines, requisition links, charges, revisions (snapshots), confirmations
 *   and price history; supplier deliveries with lines and tracking events; discrepancies; goods
 *   receipts with lines and the inventory movement references.
 *
 * Quantities numeric(18,6); money numeric(20,6); exchange rates numeric(20,10); percentages
 * numeric(9,4).
 */
import type { Migration } from '@mom/service-kit';

const S = 'procurement';

const AUDIT = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const QTY = 'numeric(18,6)';
const MONEY = 'numeric(20,6)';
const RATE = 'numeric(20,10)';
const PCT = 'numeric(9,4)';
const ACTIVE = (t: string) => `CONSTRAINT ck_${t}_status CHECK (status IN ('active', 'inactive'))`;
const SUBJECTS = `('requisition', 'supplier', 'sourcing_decision', 'purchase_order', 'po_amendment', 'po_cancellation')`;
const PURCHASE_TYPES = `('standard', 'emergency', 'capital', 'service', 'spare_parts')`;
const CHARGE_TYPES = `('freight', 'insurance', 'packaging', 'customs', 'handling', 'other')`;
const SITE_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, site_id, ${col}) REFERENCES ${S}.${target} (tenant_id, site_id, id)`;
const ORG_FK = (t: string, col: string, target: string) =>
  `CONSTRAINT fk_${t}_${col.replace(/_id$/, '')} FOREIGN KEY (tenant_id, ${col}) REFERENCES ${S}.${target} (tenant_id, id)`;
const ORG_KEY = (t: string) => `CONSTRAINT uq_${t}_tenant_id_id UNIQUE (tenant_id, id)`;
const SITE_KEY = (t: string) => `CONSTRAINT uq_${t}_site_id UNIQUE (tenant_id, site_id, id)`;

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
        ${ORG_KEY('site_ref')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.department_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, site_id uuid, parent_id uuid,
        status varchar(20) NOT NULL, version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_department_ref PRIMARY KEY (id),
        ${ORG_KEY('department_ref')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.item_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL, name varchar(200) NOT NULL, item_type varchar(20) NOT NULL,
        base_uom varchar(10) NOT NULL, tracking varchar(20), procurement varchar(20),
        status varchar(20) NOT NULL, version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_item_ref PRIMARY KEY (id),
        ${ORG_KEY('item_ref')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.employee_ref (
        id uuid NOT NULL, tenant_id uuid NOT NULL,
        employee_number varchar(40) NOT NULL, display_name varchar(200) NOT NULL,
        employment_status varchar(20) NOT NULL, primary_site_id uuid NOT NULL,
        site_ids uuid[] NOT NULL DEFAULT '{}', department_id uuid, user_id uuid,
        version integer NOT NULL, synced_at timestamptz NOT NULL,
        CONSTRAINT pk_employee_ref PRIMARY KEY (id),
        ${ORG_KEY('employee_ref')}
      )`);
    await m.exec(`CREATE INDEX ix_employee_ref_user ON ${S}.employee_ref (user_id)`);

    // -- configuration -----------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.number_sequence (
        tenant_id uuid NOT NULL, sequence_key varchar(40) NOT NULL, next_value bigint NOT NULL,
        CONSTRAINT pk_number_sequence PRIMARY KEY (tenant_id, sequence_key)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.procurement_policy (
        tenant_id uuid NOT NULL, settings jsonb NOT NULL DEFAULT '{}', version integer NOT NULL,
        updated_at timestamptz NOT NULL, updated_by uuid,
        CONSTRAINT pk_procurement_policy PRIMARY KEY (tenant_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.purchase_category (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        description text, parent_id uuid, item_types text[] NOT NULL DEFAULT '{}', status varchar(20) NOT NULL,
        ${AUDIT},
        CONSTRAINT pk_purchase_category PRIMARY KEY (id),
        ${ORG_KEY('purchase_category')},
        CONSTRAINT uq_purchase_category_code UNIQUE (tenant_id, code),
        ${ORG_FK('purchase_category', 'parent_id', 'purchase_category')},
        ${ACTIVE('purchase_category')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.commercial_term (
        id uuid NOT NULL, tenant_id uuid NOT NULL, term_type varchar(20) NOT NULL, code varchar(40) NOT NULL,
        name varchar(200) NOT NULL, description text, net_days integer, incoterm varchar(10),
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_commercial_term PRIMARY KEY (id),
        ${ORG_KEY('commercial_term')},
        CONSTRAINT uq_commercial_term_code UNIQUE (tenant_id, term_type, code),
        CONSTRAINT ck_commercial_term_type CHECK (term_type IN ('payment', 'delivery')),
        CONSTRAINT ck_commercial_term_days CHECK (net_days IS NULL OR net_days >= 0),
        ${ACTIVE('commercial_term')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.tax_code (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        rate_percent ${PCT} NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_tax_code PRIMARY KEY (id),
        ${ORG_KEY('tax_code')},
        CONSTRAINT uq_tax_code_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_tax_code_rate CHECK (rate_percent >= 0 AND rate_percent <= 100),
        ${ACTIVE('tax_code')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.exchange_rate (
        id uuid NOT NULL, tenant_id uuid NOT NULL, currency_code varchar(3) NOT NULL,
        rate_to_base ${RATE} NOT NULL, valid_from date NOT NULL, source varchar(100),
        created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_exchange_rate PRIMARY KEY (id),
        CONSTRAINT uq_exchange_rate_day UNIQUE (tenant_id, currency_code, valid_from),
        CONSTRAINT ck_exchange_rate_rate CHECK (rate_to_base > 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.approval_rule (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, name varchar(200) NOT NULL,
        subject_type varchar(30) NOT NULL, site_id uuid, department_id uuid, category_id uuid,
        procurement_type varchar(20), is_emergency boolean, supplier_risk varchar(10),
        min_amount ${MONEY} NOT NULL, max_amount ${MONEY}, required_levels smallint NOT NULL,
        priority integer NOT NULL, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_approval_rule PRIMARY KEY (id),
        ${ORG_KEY('approval_rule')},
        CONSTRAINT uq_approval_rule_code UNIQUE (tenant_id, code),
        CONSTRAINT ck_approval_rule_subject CHECK (subject_type IN ${SUBJECTS}),
        CONSTRAINT ck_approval_rule_type CHECK (procurement_type IS NULL OR procurement_type IN ${PURCHASE_TYPES}),
        CONSTRAINT ck_approval_rule_risk CHECK (supplier_risk IS NULL OR supplier_risk IN ('low', 'medium', 'high')),
        CONSTRAINT ck_approval_rule_amounts CHECK (min_amount >= 0 AND (max_amount IS NULL OR max_amount > min_amount)),
        CONSTRAINT ck_approval_rule_levels CHECK (required_levels BETWEEN 0 AND 3),
        ${ORG_FK('approval_rule', 'category_id', 'purchase_category')},
        ${ACTIVE('approval_rule')}
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_rule_subject ON ${S}.approval_rule (tenant_id, subject_type, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.approval_authority (
        id uuid NOT NULL, tenant_id uuid NOT NULL, user_id uuid NOT NULL, subject_types text[] NOT NULL,
        site_id uuid, max_amount ${MONEY} NOT NULL, notes text, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_approval_authority PRIMARY KEY (id),
        CONSTRAINT ck_approval_authority_amount CHECK (max_amount >= 0),
        ${ACTIVE('approval_authority')}
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_authority_user ON ${S}.approval_authority (tenant_id, user_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.approval_delegation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, delegator_user_id uuid NOT NULL, delegate_user_id uuid NOT NULL,
        subject_types text[] NOT NULL DEFAULT '{}', site_id uuid, valid_from timestamptz NOT NULL,
        valid_to timestamptz NOT NULL, reason text, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_approval_delegation PRIMARY KEY (id),
        CONSTRAINT ck_approval_delegation_people CHECK (delegate_user_id <> delegator_user_id),
        CONSTRAINT ck_approval_delegation_window CHECK (valid_to > valid_from),
        CONSTRAINT ck_approval_delegation_status CHECK (status IN ('active', 'revoked'))
      )`);
    await m.exec(
      `CREATE INDEX ix_approval_delegation_delegate ON ${S}.approval_delegation (tenant_id, delegate_user_id)`,
    );

    // -- suppliers ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.supplier (
        id uuid NOT NULL, tenant_id uuid NOT NULL, code varchar(40) NOT NULL, legal_name varchar(200) NOT NULL,
        trading_name varchar(200), registration_number varchar(60), tax_id varchar(60), website varchar(300),
        email varchar(200), phone varchar(40), country_code varchar(2), status varchar(20) NOT NULL,
        risk_level varchar(10) NOT NULL, currency_code varchar(3), currencies text[] NOT NULL DEFAULT '{}',
        payment_term_id uuid, delivery_term_id uuid, standard_lead_time_days integer,
        min_order_value ${MONEY}, delivery_regions varchar(500), notes text, status_reason text,
        approved_at timestamptz, approved_by uuid, last_order_at timestamptz,
        attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_supplier PRIMARY KEY (id),
        ${ORG_KEY('supplier')},
        CONSTRAINT uq_supplier_code UNIQUE (tenant_id, code),
        ${ORG_FK('supplier', 'payment_term_id', 'commercial_term')},
        ${ORG_FK('supplier', 'delivery_term_id', 'commercial_term')},
        CONSTRAINT ck_supplier_status CHECK (status IN ('prospect', 'under_evaluation', 'pending_approval',
          'approved', 'active', 'on_hold', 'suspended', 'inactive')),
        CONSTRAINT ck_supplier_risk CHECK (risk_level IN ('low', 'medium', 'high')),
        CONSTRAINT ck_supplier_lead_time CHECK (standard_lead_time_days IS NULL OR standard_lead_time_days >= 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_supplier_tax_id ON ${S}.supplier (tenant_id, tax_id) WHERE tax_id IS NOT NULL`,
    );
    await m.exec(`CREATE INDEX ix_supplier_status ON ${S}.supplier (tenant_id, status)`);
    await m.exec(`CREATE INDEX ix_supplier_name ON ${S}.supplier (tenant_id, legal_name)`);
    await m.exec(`
      CREATE TABLE ${S}.supplier_contact (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, name varchar(200) NOT NULL,
        job_title varchar(200), email varchar(200), phone varchar(40), mobile varchar(40),
        is_primary boolean NOT NULL, roles text[] NOT NULL DEFAULT '{}', status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_supplier_contact PRIMARY KEY (id),
        ${ORG_FK('supplier_contact', 'supplier_id', 'supplier')},
        ${ACTIVE('supplier_contact')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_supplier_contact_primary ON ${S}.supplier_contact (supplier_id)
       WHERE is_primary AND status = 'active'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.supplier_address (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, address_type varchar(20) NOT NULL,
        line1 varchar(200) NOT NULL, line2 varchar(200), city varchar(100) NOT NULL, region varchar(100),
        postal_code varchar(20), country_code varchar(2) NOT NULL, is_primary boolean NOT NULL,
        status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_supplier_address PRIMARY KEY (id),
        ${ORG_FK('supplier_address', 'supplier_id', 'supplier')},
        CONSTRAINT ck_supplier_address_type CHECK (address_type IN ('registered', 'billing', 'shipping', 'remit_to', 'plant')),
        ${ACTIVE('supplier_address')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_supplier_address_primary ON ${S}.supplier_address (supplier_id, address_type)
       WHERE is_primary AND status = 'active'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.supplier_category (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, category_id uuid NOT NULL,
        is_preferred boolean NOT NULL, created_at timestamptz NOT NULL, created_by uuid,
        CONSTRAINT pk_supplier_category PRIMARY KEY (id),
        CONSTRAINT uq_supplier_category UNIQUE (supplier_id, category_id),
        ${ORG_FK('supplier_category', 'supplier_id', 'supplier')},
        ${ORG_FK('supplier_category', 'category_id', 'purchase_category')}
      )`);
    await m.exec(`
      CREATE TABLE ${S}.supplier_item (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, item_id uuid, category_id uuid,
        supplier_item_code varchar(60) NOT NULL, description varchar(500), uom varchar(10) NOT NULL,
        min_order_quantity ${QTY}, order_multiple ${QTY}, lead_time_days integer, unit_price ${MONEY},
        currency_code varchar(3), price_valid_from date, price_valid_to date, is_preferred boolean NOT NULL,
        status varchar(20) NOT NULL, notes text, ${AUDIT},
        CONSTRAINT pk_supplier_item PRIMARY KEY (id),
        CONSTRAINT uq_supplier_item_code UNIQUE (supplier_id, supplier_item_code),
        ${ORG_FK('supplier_item', 'supplier_id', 'supplier')},
        ${ORG_FK('supplier_item', 'item_id', 'item_ref')},
        ${ORG_FK('supplier_item', 'category_id', 'purchase_category')},
        CONSTRAINT ck_supplier_item_subject CHECK (item_id IS NOT NULL OR description IS NOT NULL),
        CONSTRAINT ck_supplier_item_quantities CHECK ((min_order_quantity IS NULL OR min_order_quantity >= 0)
          AND (order_multiple IS NULL OR order_multiple > 0) AND (unit_price IS NULL OR unit_price >= 0)),
        CONSTRAINT ck_supplier_item_validity CHECK (price_valid_to IS NULL OR price_valid_from IS NULL OR price_valid_to >= price_valid_from),
        ${ACTIVE('supplier_item')}
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_supplier_item_preferred ON ${S}.supplier_item (item_id)
       WHERE is_preferred AND status = 'active'`,
    );
    await m.exec(`CREATE INDEX ix_supplier_item_item ON ${S}.supplier_item (item_id)`);
    await m.exec(`
      CREATE TABLE ${S}.supplier_certification (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, cert_type varchar(30) NOT NULL,
        name varchar(200) NOT NULL, certificate_number varchar(100), issuer varchar(200), issued_on date,
        expires_on date, document_id uuid, status varchar(20) NOT NULL, ${AUDIT},
        CONSTRAINT pk_supplier_certification PRIMARY KEY (id),
        ${ORG_FK('supplier_certification', 'supplier_id', 'supplier')},
        CONSTRAINT ck_supplier_certification_dates CHECK (expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on),
        CONSTRAINT ck_supplier_certification_status CHECK (status IN ('valid', 'expired', 'revoked'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.supplier_qualification (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, qualification_type varchar(20) NOT NULL,
        score smallint, result varchar(20) NOT NULL, criteria jsonb NOT NULL DEFAULT '{}', valid_until date,
        notes text, evaluated_by uuid NOT NULL, evaluated_at timestamptz NOT NULL,
        CONSTRAINT pk_supplier_qualification PRIMARY KEY (id),
        ${ORG_FK('supplier_qualification', 'supplier_id', 'supplier')},
        CONSTRAINT ck_supplier_qualification_type CHECK (qualification_type IN ('initial', 'requalification', 'audit')),
        CONSTRAINT ck_supplier_qualification_result CHECK (result IN ('qualified', 'conditional', 'not_qualified')),
        CONSTRAINT ck_supplier_qualification_score CHECK (score IS NULL OR score BETWEEN 0 AND 100)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.supplier_communication (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid NOT NULL, site_id uuid,
        channel varchar(20) NOT NULL, direction varchar(10) NOT NULL, subject varchar(300) NOT NULL, body text,
        contact_id uuid, related_type varchar(30), related_id uuid, occurred_at timestamptz NOT NULL,
        recorded_by uuid NOT NULL, created_at timestamptz NOT NULL,
        CONSTRAINT pk_supplier_communication PRIMARY KEY (id),
        ${ORG_FK('supplier_communication', 'supplier_id', 'supplier')},
        CONSTRAINT ck_supplier_communication_channel CHECK (channel IN ('email', 'phone', 'meeting', 'portal', 'letter', 'other')),
        CONSTRAINT ck_supplier_communication_direction CHECK (direction IN ('inbound', 'outbound')),
        CONSTRAINT ck_supplier_communication_related CHECK (related_type IS NULL OR related_type IN
          ('rfq', 'quotation', 'purchase_order', 'delivery', 'goods_receipt', 'discrepancy'))
      )`);
    await m.exec(
      `CREATE INDEX ix_supplier_communication_supplier ON ${S}.supplier_communication (supplier_id, occurred_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_supplier_communication_related ON ${S}.supplier_communication (related_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.supplier_quality_record (
        id uuid NOT NULL, tenant_id uuid NOT NULL, supplier_id uuid, supplier_code varchar(60) NOT NULL,
        site_id uuid, source varchar(20) NOT NULL, source_id uuid NOT NULL, source_number varchar(60),
        result varchar(20) NOT NULL, severity varchar(20), item_id uuid, lot_id uuid, occurred_at timestamptz NOT NULL,
        CONSTRAINT pk_supplier_quality_record PRIMARY KEY (id),
        CONSTRAINT uq_supplier_quality_record_source UNIQUE (tenant_id, source, source_id),
        CONSTRAINT ck_supplier_quality_record_source CHECK (source IN ('inspection', 'ncr')),
        CONSTRAINT ck_supplier_quality_record_result CHECK (result IN ('passed', 'failed', 'conditional', 'ncr'))
      )`);
    await m.exec(
      `CREATE INDEX ix_supplier_quality_record_code ON ${S}.supplier_quality_record (tenant_id, supplier_code, occurred_at)`,
    );

    // -- demand and requisitions -------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.requisition (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, requisition_number varchar(30) NOT NULL,
        title varchar(300) NOT NULL, requisition_type varchar(20) NOT NULL, priority varchar(10) NOT NULL,
        status varchar(20) NOT NULL, source_type varchar(30) NOT NULL, source_reference varchar(100),
        department_id uuid, requester_employee_id uuid, requested_by uuid NOT NULL, needed_by date,
        justification text, emergency_justification text, currency_code varchar(3) NOT NULL,
        estimated_total ${MONEY} NOT NULL, estimated_total_base ${MONEY} NOT NULL, approval_request_id uuid,
        submitted_at timestamptz, approved_at timestamptz, approved_by uuid, rejection_reason text,
        return_reason text, cancel_reason text, closed_at timestamptz, close_reason text,
        attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_requisition PRIMARY KEY (id),
        ${SITE_KEY('requisition')},
        CONSTRAINT uq_requisition_number UNIQUE (tenant_id, requisition_number),
        CONSTRAINT ck_requisition_type CHECK (requisition_type IN ${PURCHASE_TYPES}),
        CONSTRAINT ck_requisition_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        CONSTRAINT ck_requisition_status CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected',
          'returned', 'partially_ordered', 'fully_ordered', 'cancelled', 'closed')),
        CONSTRAINT ck_requisition_source CHECK (source_type IN ('manual', 'inventory_reorder', 'production_shortage',
          'maintenance_shortage', 'operational_request')),
        CONSTRAINT ck_requisition_emergency CHECK (requisition_type <> 'emergency' OR status IN ('draft', 'returned', 'cancelled')
          OR emergency_justification IS NOT NULL),
        CONSTRAINT ck_requisition_totals CHECK (estimated_total >= 0 AND estimated_total_base >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_requisition_status ON ${S}.requisition (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.requisition_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, requisition_id uuid NOT NULL,
        line_no integer NOT NULL, item_id uuid, description varchar(500), category_id uuid,
        quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL, needed_by date, preferred_supplier_id uuid,
        specification text, estimated_unit_price ${MONEY}, currency_code varchar(3) NOT NULL,
        estimated_amount ${MONEY}, ordered_quantity ${QTY} NOT NULL DEFAULT 0, status varchar(20) NOT NULL,
        source_type varchar(30), source_reference_id uuid, source_reference_number varchar(60),
        demand_signal_id uuid, notes text, version integer NOT NULL,
        CONSTRAINT pk_requisition_line PRIMARY KEY (id),
        ${SITE_KEY('requisition_line')},
        CONSTRAINT uq_requisition_line_no UNIQUE (requisition_id, line_no),
        ${SITE_FK('requisition_line', 'requisition_id', 'requisition')},
        ${ORG_FK('requisition_line', 'item_id', 'item_ref')},
        ${ORG_FK('requisition_line', 'category_id', 'purchase_category')},
        ${ORG_FK('requisition_line', 'preferred_supplier_id', 'supplier')},
        CONSTRAINT ck_requisition_line_subject CHECK (item_id IS NOT NULL OR description IS NOT NULL),
        CONSTRAINT ck_requisition_line_quantity CHECK (quantity > 0 AND ordered_quantity >= 0),
        CONSTRAINT ck_requisition_line_price CHECK (estimated_unit_price IS NULL OR estimated_unit_price >= 0),
        CONSTRAINT ck_requisition_line_status CHECK (status IN ('open', 'partially_ordered', 'ordered', 'cancelled', 'closed'))
      )`);
    await m.exec(`CREATE INDEX ix_requisition_line_item ON ${S}.requisition_line (item_id)`);
    await m.exec(`
      CREATE TABLE ${S}.demand_signal (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, source_type varchar(30) NOT NULL,
        source_key varchar(200) NOT NULL, item_id uuid NOT NULL, quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL,
        needed_by date, reference_type varchar(40), reference_id uuid, reference_number varchar(60),
        status varchar(20) NOT NULL, requisition_id uuid, requisition_line_id uuid,
        data jsonb NOT NULL DEFAULT '{}', occurrences integer NOT NULL, first_seen_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL, resolved_at timestamptz, resolved_by uuid, resolution_reason text,
        version integer NOT NULL,
        CONSTRAINT pk_demand_signal PRIMARY KEY (id),
        CONSTRAINT uq_demand_signal_key UNIQUE (tenant_id, source_key),
        ${SITE_FK('demand_signal', 'requisition_id', 'requisition')},
        CONSTRAINT ck_demand_signal_source CHECK (source_type IN ('inventory_reorder', 'production_shortage',
          'maintenance_shortage', 'other_shortage')),
        CONSTRAINT ck_demand_signal_status CHECK (status IN ('open', 'converted', 'dismissed')),
        CONSTRAINT ck_demand_signal_quantity CHECK (quantity >= 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_demand_signal_open_reorder ON ${S}.demand_signal (tenant_id, site_id, item_id)
       WHERE status = 'open' AND source_type = 'inventory_reorder'`,
    );
    await m.exec(
      `CREATE INDEX ix_demand_signal_status ON ${S}.demand_signal (tenant_id, site_id, status)`,
    );

    // -- sourcing ----------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.rfq (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, rfq_number varchar(30) NOT NULL,
        title varchar(300) NOT NULL, status varchar(20) NOT NULL, requisition_id uuid, currency_code varchar(3) NOT NULL,
        response_due_at timestamptz, terms text, notes text, sent_at timestamptz, closed_at timestamptz,
        awarded_at timestamptz, cancel_reason text, ${AUDIT},
        CONSTRAINT pk_rfq PRIMARY KEY (id),
        ${SITE_KEY('rfq')},
        CONSTRAINT uq_rfq_number UNIQUE (tenant_id, rfq_number),
        ${SITE_FK('rfq', 'requisition_id', 'requisition')},
        CONSTRAINT ck_rfq_status CHECK (status IN ('draft', 'sent', 'closed', 'awarded', 'cancelled'))
      )`);
    await m.exec(`CREATE INDEX ix_rfq_status ON ${S}.rfq (tenant_id, site_id, status)`);
    await m.exec(`
      CREATE TABLE ${S}.rfq_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, rfq_id uuid NOT NULL, line_no integer NOT NULL,
        requisition_line_id uuid, item_id uuid, description varchar(500), quantity ${QTY} NOT NULL,
        uom varchar(10) NOT NULL, needed_by date, specification text,
        CONSTRAINT pk_rfq_line PRIMARY KEY (id),
        ${SITE_KEY('rfq_line')},
        CONSTRAINT uq_rfq_line_no UNIQUE (rfq_id, line_no),
        ${SITE_FK('rfq_line', 'rfq_id', 'rfq')},
        ${SITE_FK('rfq_line', 'requisition_line_id', 'requisition_line')},
        ${ORG_FK('rfq_line', 'item_id', 'item_ref')},
        CONSTRAINT ck_rfq_line_subject CHECK (item_id IS NOT NULL OR description IS NOT NULL),
        CONSTRAINT ck_rfq_line_quantity CHECK (quantity > 0)
      )`);
    await m.exec(`CREATE INDEX ix_rfq_line_requisition ON ${S}.rfq_line (requisition_line_id)`);
    await m.exec(`
      CREATE TABLE ${S}.rfq_supplier (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, rfq_id uuid NOT NULL, supplier_id uuid NOT NULL,
        contact_id uuid, status varchar(20) NOT NULL, invited_at timestamptz NOT NULL, sent_at timestamptz,
        responded_at timestamptz, decline_reason text, external_reference varchar(100),
        CONSTRAINT pk_rfq_supplier PRIMARY KEY (id),
        CONSTRAINT uq_rfq_supplier UNIQUE (rfq_id, supplier_id),
        ${SITE_FK('rfq_supplier', 'rfq_id', 'rfq')},
        ${ORG_FK('rfq_supplier', 'supplier_id', 'supplier')},
        CONSTRAINT ck_rfq_supplier_status CHECK (status IN ('invited', 'sent', 'responded', 'declined', 'no_response'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.quotation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, quotation_number varchar(30) NOT NULL,
        rfq_id uuid NOT NULL, supplier_id uuid NOT NULL, revision_no integer NOT NULL, revision_of_id uuid,
        status varchar(20) NOT NULL, supplier_reference varchar(60), source varchar(20) NOT NULL,
        received_at timestamptz NOT NULL, valid_until date, currency_code varchar(3) NOT NULL,
        exchange_rate ${RATE} NOT NULL, payment_term_id uuid, delivery_term_id uuid, incoterm_place varchar(100),
        lead_time_days integer, warranty_months integer, comments text, revision_reason text,
        subtotal ${MONEY} NOT NULL, discount_total ${MONEY} NOT NULL, tax_total ${MONEY} NOT NULL,
        charges_total ${MONEY} NOT NULL, total ${MONEY} NOT NULL, total_base ${MONEY} NOT NULL,
        is_late boolean NOT NULL, ${AUDIT},
        CONSTRAINT pk_quotation PRIMARY KEY (id),
        ${SITE_KEY('quotation')},
        CONSTRAINT uq_quotation_number UNIQUE (tenant_id, quotation_number),
        CONSTRAINT uq_quotation_revision_of UNIQUE (revision_of_id),
        ${SITE_FK('quotation', 'rfq_id', 'rfq')},
        ${SITE_FK('quotation', 'revision_of_id', 'quotation')},
        ${ORG_FK('quotation', 'supplier_id', 'supplier')},
        ${ORG_FK('quotation', 'payment_term_id', 'commercial_term')},
        ${ORG_FK('quotation', 'delivery_term_id', 'commercial_term')},
        CONSTRAINT ck_quotation_status CHECK (status IN ('received', 'evaluated', 'selected', 'not_selected',
          'superseded', 'withdrawn')),
        CONSTRAINT ck_quotation_source CHECK (source IN ('manual_entry', 'document', 'portal')),
        CONSTRAINT ck_quotation_rate CHECK (exchange_rate > 0),
        CONSTRAINT ck_quotation_totals CHECK (subtotal >= 0 AND discount_total >= 0 AND tax_total >= 0
          AND charges_total >= 0 AND total >= 0 AND total_base >= 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_quotation_current ON ${S}.quotation (rfq_id, supplier_id)
       WHERE status NOT IN ('superseded', 'withdrawn')`,
    );
    await m.exec(`CREATE INDEX ix_quotation_supplier ON ${S}.quotation (supplier_id, received_at)`);
    await m.exec(`
      CREATE TABLE ${S}.quotation_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, quotation_id uuid NOT NULL,
        rfq_line_id uuid NOT NULL, line_no integer NOT NULL, quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL,
        unit_price ${MONEY} NOT NULL, discount_percent ${PCT} NOT NULL, tax_rate_percent ${PCT} NOT NULL,
        amount ${MONEY} NOT NULL, tax_amount ${MONEY} NOT NULL, lead_time_days integer, min_order_quantity ${QTY},
        is_alternative boolean NOT NULL, alternative_description varchar(500), compliance varchar(20) NOT NULL,
        comments text,
        CONSTRAINT pk_quotation_line PRIMARY KEY (id),
        ${SITE_KEY('quotation_line')},
        CONSTRAINT uq_quotation_line_rfq_line UNIQUE (quotation_id, rfq_line_id),
        ${SITE_FK('quotation_line', 'quotation_id', 'quotation')},
        ${SITE_FK('quotation_line', 'rfq_line_id', 'rfq_line')},
        CONSTRAINT ck_quotation_line_values CHECK (quantity > 0 AND unit_price >= 0 AND amount >= 0 AND tax_amount >= 0),
        CONSTRAINT ck_quotation_line_percent CHECK (discount_percent BETWEEN 0 AND 100 AND tax_rate_percent BETWEEN 0 AND 100),
        CONSTRAINT ck_quotation_line_compliance CHECK (compliance IN ('compliant', 'partial', 'non_compliant'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.quotation_charge (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, quotation_id uuid NOT NULL,
        charge_type varchar(20) NOT NULL, description varchar(200), amount ${MONEY} NOT NULL,
        CONSTRAINT pk_quotation_charge PRIMARY KEY (id),
        ${SITE_FK('quotation_charge', 'quotation_id', 'quotation')},
        CONSTRAINT ck_quotation_charge_type CHECK (charge_type IN ${CHARGE_TYPES}),
        CONSTRAINT ck_quotation_charge_amount CHECK (amount >= 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.quotation_evaluation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, quotation_id uuid NOT NULL,
        scores jsonb NOT NULL DEFAULT '{}', technical_compliance varchar(20) NOT NULL, total_score ${PCT},
        recommendation varchar(20) NOT NULL, notes text, evaluated_by uuid NOT NULL, evaluated_at timestamptz NOT NULL,
        CONSTRAINT pk_quotation_evaluation PRIMARY KEY (id),
        ${SITE_FK('quotation_evaluation', 'quotation_id', 'quotation')},
        CONSTRAINT ck_quotation_evaluation_compliance CHECK (technical_compliance IN ('compliant', 'partial', 'non_compliant')),
        CONSTRAINT ck_quotation_evaluation_recommendation CHECK (recommendation IN ('recommended', 'acceptable', 'not_recommended'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.sourcing_decision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, decision_number varchar(30) NOT NULL,
        rfq_id uuid NOT NULL, quotation_id uuid NOT NULL, supplier_id uuid NOT NULL, status varchar(20) NOT NULL,
        selection_basis varchar(20) NOT NULL, justification text, is_lowest_cost boolean NOT NULL,
        quotation_count integer NOT NULL, comparison jsonb, total_amount ${MONEY} NOT NULL,
        currency_code varchar(3) NOT NULL, total_base ${MONEY} NOT NULL, approval_request_id uuid,
        decided_by uuid NOT NULL, decided_at timestamptz NOT NULL, approved_at timestamptz, cancel_reason text, ${AUDIT},
        CONSTRAINT pk_sourcing_decision PRIMARY KEY (id),
        ${SITE_KEY('sourcing_decision')},
        CONSTRAINT uq_sourcing_decision_number UNIQUE (tenant_id, decision_number),
        ${SITE_FK('sourcing_decision', 'rfq_id', 'rfq')},
        ${SITE_FK('sourcing_decision', 'quotation_id', 'quotation')},
        ${ORG_FK('sourcing_decision', 'supplier_id', 'supplier')},
        CONSTRAINT ck_sourcing_decision_status CHECK (status IN ('pending_approval', 'approved', 'rejected', 'cancelled')),
        CONSTRAINT ck_sourcing_decision_basis CHECK (selection_basis IN ('best_value', 'lowest_price', 'technical',
          'single_source', 'emergency', 'other'))
      )`);
    await m.exec(`CREATE INDEX ix_sourcing_decision_rfq ON ${S}.sourcing_decision (rfq_id)`);
    await m.exec(`
      CREATE TABLE ${S}.sourcing_award (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, decision_id uuid NOT NULL,
        rfq_line_id uuid NOT NULL, quotation_line_id uuid NOT NULL, quantity ${QTY} NOT NULL,
        unit_price ${MONEY} NOT NULL, amount ${MONEY} NOT NULL,
        CONSTRAINT pk_sourcing_award PRIMARY KEY (id),
        ${SITE_KEY('sourcing_award')},
        CONSTRAINT uq_sourcing_award_line UNIQUE (decision_id, rfq_line_id),
        ${SITE_FK('sourcing_award', 'decision_id', 'sourcing_decision')},
        ${SITE_FK('sourcing_award', 'rfq_line_id', 'rfq_line')},
        ${SITE_FK('sourcing_award', 'quotation_line_id', 'quotation_line')},
        CONSTRAINT ck_sourcing_award_values CHECK (quantity > 0 AND unit_price >= 0 AND amount >= 0)
      )`);

    // -- approvals ---------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.approval_request (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, request_number varchar(30) NOT NULL,
        subject_type varchar(30) NOT NULL, subject_id uuid NOT NULL, subject_number varchar(60) NOT NULL,
        summary varchar(500) NOT NULL, amount ${MONEY} NOT NULL, currency_code varchar(3) NOT NULL,
        amount_base ${MONEY} NOT NULL, rule_id uuid, required_levels smallint NOT NULL, current_level smallint NOT NULL,
        status varchar(20) NOT NULL, requested_by uuid NOT NULL, owner_user_id uuid, requested_at timestamptz NOT NULL,
        due_at timestamptz, escalated_at timestamptz, escalation_count integer NOT NULL DEFAULT 0,
        completed_at timestamptz, payload jsonb NOT NULL DEFAULT '{}', version integer NOT NULL,
        CONSTRAINT pk_approval_request PRIMARY KEY (id),
        ${ORG_KEY('approval_request')},
        CONSTRAINT uq_approval_request_number UNIQUE (tenant_id, request_number),
        ${ORG_FK('approval_request', 'rule_id', 'approval_rule')},
        CONSTRAINT ck_approval_request_subject CHECK (subject_type IN ${SUBJECTS}),
        CONSTRAINT ck_approval_request_levels CHECK (required_levels BETWEEN 1 AND 3 AND current_level BETWEEN 0 AND required_levels),
        CONSTRAINT ck_approval_request_status CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'cancelled')),
        CONSTRAINT ck_approval_request_amount CHECK (amount >= 0 AND amount_base >= 0)
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_request_open ON ${S}.approval_request (tenant_id, subject_type, subject_id)
       WHERE status = 'pending'`,
    );
    await m.exec(
      `CREATE INDEX ix_approval_request_status ON ${S}.approval_request (tenant_id, status, site_id)`,
    );
    await m.exec(`CREATE INDEX ix_approval_request_subject ON ${S}.approval_request (subject_id)`);
    await m.exec(`
      CREATE TABLE ${S}.approval_decision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid, request_id uuid NOT NULL, level smallint NOT NULL,
        decision varchar(20) NOT NULL, decided_by uuid NOT NULL, on_behalf_of uuid, comments text,
        decided_at timestamptz NOT NULL,
        CONSTRAINT pk_approval_decision PRIMARY KEY (id),
        ${ORG_FK('approval_decision', 'request_id', 'approval_request')},
        CONSTRAINT ck_approval_decision_kind CHECK (decision IN ('approved', 'rejected', 'changes_requested'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_approval_decision_level ON ${S}.approval_decision (request_id, level)
       WHERE decision = 'approved'`,
    );

    // -- purchase orders ---------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.purchase_order (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, po_number varchar(30) NOT NULL,
        revision_no integer NOT NULL, status varchar(30) NOT NULL, supplier_id uuid NOT NULL,
        supplier_code varchar(40) NOT NULL, supplier_name varchar(200) NOT NULL, procurement_type varchar(20) NOT NULL,
        is_emergency boolean NOT NULL, buyer_user_id uuid NOT NULL, department_id uuid, order_date date NOT NULL,
        expected_delivery_date date, currency_code varchar(3) NOT NULL, exchange_rate ${RATE} NOT NULL,
        payment_term_id uuid, payment_terms_text varchar(500), delivery_term_id uuid, delivery_terms_text varchar(500),
        incoterm_place varchar(100), delivery_address jsonb, billing_address jsonb, terms_text text, notes text,
        source_type varchar(30) NOT NULL, sourcing_decision_id uuid, sourcing_exception varchar(20),
        sourcing_justification text, subtotal ${MONEY} NOT NULL, discount_total ${MONEY} NOT NULL,
        tax_total ${MONEY} NOT NULL, charges_total ${MONEY} NOT NULL, total ${MONEY} NOT NULL,
        total_base ${MONEY} NOT NULL, approval_request_id uuid, approved_at timestamptz, approved_by uuid,
        issued_at timestamptz, issued_by uuid, acknowledged_at timestamptz, confirmed_at timestamptz,
        closed_at timestamptz, closed_by uuid, close_reason text, cancel_reason text, hold_reason text,
        status_before_hold varchar(30), reissue_required boolean NOT NULL DEFAULT false,
        amendment_pending boolean NOT NULL DEFAULT false, attributes jsonb NOT NULL DEFAULT '{}', ${AUDIT},
        CONSTRAINT pk_purchase_order PRIMARY KEY (id),
        ${SITE_KEY('purchase_order')},
        CONSTRAINT uq_purchase_order_number UNIQUE (tenant_id, po_number),
        ${ORG_FK('purchase_order', 'supplier_id', 'supplier')},
        ${SITE_FK('purchase_order', 'sourcing_decision_id', 'sourcing_decision')},
        ${ORG_FK('purchase_order', 'payment_term_id', 'commercial_term')},
        ${ORG_FK('purchase_order', 'delivery_term_id', 'commercial_term')},
        CONSTRAINT ck_purchase_order_status CHECK (status IN ('draft', 'pending_approval', 'approved', 'issued',
          'acknowledged', 'partially_confirmed', 'confirmed', 'partially_received', 'received', 'on_hold',
          'cancelled', 'closed')),
        CONSTRAINT ck_purchase_order_type CHECK (procurement_type IN ${PURCHASE_TYPES}),
        CONSTRAINT ck_purchase_order_source CHECK (source_type IN ('requisition', 'sourcing_decision', 'manual')),
        CONSTRAINT ck_purchase_order_exception CHECK (sourcing_exception IS NULL OR sourcing_exception IN
          ('single_source', 'emergency', 'framework', 'other')),
        CONSTRAINT ck_purchase_order_rate CHECK (exchange_rate > 0),
        CONSTRAINT ck_purchase_order_totals CHECK (subtotal >= 0 AND discount_total >= 0 AND tax_total >= 0
          AND charges_total >= 0 AND total >= 0 AND total_base >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_purchase_order_status ON ${S}.purchase_order (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_purchase_order_supplier ON ${S}.purchase_order (supplier_id, order_date)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.purchase_order_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, purchase_order_id uuid NOT NULL,
        line_no integer NOT NULL, item_id uuid, description varchar(500), category_id uuid,
        supplier_item_code varchar(60), quantity ${QTY} NOT NULL, uom varchar(10) NOT NULL,
        unit_price ${MONEY} NOT NULL, discount_percent ${PCT} NOT NULL, tax_code_id uuid,
        tax_rate_percent ${PCT} NOT NULL, amount ${MONEY} NOT NULL, tax_amount ${MONEY} NOT NULL,
        requested_date date, original_promised_date date, confirmed_date date, confirmed_quantity ${QTY},
        received_quantity ${QTY} NOT NULL DEFAULT 0, accepted_quantity ${QTY} NOT NULL DEFAULT 0,
        rejected_quantity ${QTY} NOT NULL DEFAULT 0, cancelled_quantity ${QTY} NOT NULL DEFAULT 0,
        status varchar(20) NOT NULL, quotation_line_id uuid, notes text, version integer NOT NULL,
        CONSTRAINT pk_purchase_order_line PRIMARY KEY (id),
        ${SITE_KEY('purchase_order_line')},
        CONSTRAINT uq_purchase_order_line_no UNIQUE (purchase_order_id, line_no),
        ${SITE_FK('purchase_order_line', 'purchase_order_id', 'purchase_order')},
        ${SITE_FK('purchase_order_line', 'quotation_line_id', 'quotation_line')},
        ${ORG_FK('purchase_order_line', 'item_id', 'item_ref')},
        ${ORG_FK('purchase_order_line', 'category_id', 'purchase_category')},
        ${ORG_FK('purchase_order_line', 'tax_code_id', 'tax_code')},
        CONSTRAINT ck_purchase_order_line_subject CHECK (item_id IS NOT NULL OR description IS NOT NULL),
        CONSTRAINT ck_purchase_order_line_values CHECK (quantity > 0 AND unit_price >= 0 AND amount >= 0 AND tax_amount >= 0),
        CONSTRAINT ck_purchase_order_line_percent CHECK (discount_percent BETWEEN 0 AND 100 AND tax_rate_percent BETWEEN 0 AND 100),
        CONSTRAINT ck_purchase_order_line_quantities CHECK (received_quantity >= 0 AND accepted_quantity >= 0
          AND rejected_quantity >= 0 AND cancelled_quantity >= 0 AND cancelled_quantity <= quantity
          AND received_quantity = accepted_quantity + rejected_quantity
          AND (confirmed_quantity IS NULL OR confirmed_quantity >= 0)),
        CONSTRAINT ck_purchase_order_line_status CHECK (status IN ('open', 'partially_received', 'received', 'cancelled', 'closed'))
      )`);
    await m.exec(`CREATE INDEX ix_purchase_order_line_item ON ${S}.purchase_order_line (item_id)`);
    await m.exec(`
      CREATE TABLE ${S}.po_line_requisition (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, po_line_id uuid NOT NULL,
        requisition_line_id uuid NOT NULL, quantity ${QTY} NOT NULL, created_at timestamptz NOT NULL,
        CONSTRAINT pk_po_line_requisition PRIMARY KEY (id),
        CONSTRAINT uq_po_line_requisition UNIQUE (po_line_id, requisition_line_id),
        ${SITE_FK('po_line_requisition', 'po_line_id', 'purchase_order_line')},
        ${SITE_FK('po_line_requisition', 'requisition_line_id', 'requisition_line')},
        CONSTRAINT ck_po_line_requisition_quantity CHECK (quantity >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_po_line_requisition_line ON ${S}.po_line_requisition (requisition_line_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.purchase_order_charge (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, purchase_order_id uuid NOT NULL,
        charge_type varchar(20) NOT NULL, description varchar(200), amount ${MONEY} NOT NULL,
        CONSTRAINT pk_purchase_order_charge PRIMARY KEY (id),
        ${SITE_FK('purchase_order_charge', 'purchase_order_id', 'purchase_order')},
        CONSTRAINT ck_purchase_order_charge_type CHECK (charge_type IN ${CHARGE_TYPES}),
        CONSTRAINT ck_purchase_order_charge_amount CHECK (amount >= 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.purchase_order_revision (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, purchase_order_id uuid NOT NULL,
        revision_no integer NOT NULL, kind varchar(20) NOT NULL, status varchar(20) NOT NULL, reason text,
        changes jsonb NOT NULL DEFAULT '{}', snapshot jsonb, is_material boolean NOT NULL,
        total_before ${MONEY}, total_after ${MONEY}, approval_request_id uuid, created_by uuid NOT NULL,
        created_at timestamptz NOT NULL, applied_at timestamptz,
        CONSTRAINT pk_purchase_order_revision PRIMARY KEY (id),
        CONSTRAINT uq_purchase_order_revision_no UNIQUE (purchase_order_id, revision_no, kind),
        ${SITE_FK('purchase_order_revision', 'purchase_order_id', 'purchase_order')},
        CONSTRAINT ck_purchase_order_revision_kind CHECK (kind IN ('issue', 'amendment')),
        CONSTRAINT ck_purchase_order_revision_status CHECK (status IN ('pending_approval', 'applied', 'rejected', 'cancelled'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_purchase_order_revision_pending ON ${S}.purchase_order_revision (purchase_order_id)
       WHERE status = 'pending_approval'`,
    );
    await m.exec(`
      CREATE TABLE ${S}.purchase_order_confirmation (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, purchase_order_id uuid NOT NULL,
        confirmation_no integer NOT NULL, kind varchar(20) NOT NULL, supplier_reference varchar(60),
        lines jsonb NOT NULL DEFAULT '[]', notes text, confirmed_at timestamptz NOT NULL,
        recorded_by uuid NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_purchase_order_confirmation PRIMARY KEY (id),
        CONSTRAINT uq_purchase_order_confirmation_no UNIQUE (purchase_order_id, confirmation_no),
        ${SITE_FK('purchase_order_confirmation', 'purchase_order_id', 'purchase_order')},
        CONSTRAINT ck_purchase_order_confirmation_kind CHECK (kind IN ('acknowledgement', 'confirmation', 'rejection'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.price_history (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, item_id uuid NOT NULL,
        supplier_id uuid NOT NULL, purchase_order_id uuid, po_line_id uuid, quotation_id uuid,
        source varchar(20) NOT NULL, document_number varchar(30) NOT NULL, unit_price ${MONEY} NOT NULL,
        currency_code varchar(3) NOT NULL, unit_price_base ${MONEY} NOT NULL, quantity ${QTY} NOT NULL,
        uom varchar(10) NOT NULL, price_date date NOT NULL, created_at timestamptz NOT NULL,
        CONSTRAINT pk_price_history PRIMARY KEY (id),
        CONSTRAINT ck_price_history_source CHECK (source IN ('purchase_order', 'quotation'))
      )`);
    await m.exec(`CREATE INDEX ix_price_history_item ON ${S}.price_history (item_id, price_date)`);
    await m.exec(
      `CREATE INDEX ix_price_history_supplier ON ${S}.price_history (supplier_id, price_date)`,
    );

    // -- deliveries --------------------------------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.supplier_delivery (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, delivery_number varchar(30) NOT NULL,
        purchase_order_id uuid NOT NULL, supplier_id uuid NOT NULL, status varchar(30) NOT NULL,
        supplier_reference varchar(60), carrier varchar(200), transport_mode varchar(20), tracking_number varchar(100),
        shipment_reference varchar(100), estimated_ship_date date, actual_ship_date date, expected_arrival_date date,
        original_expected_arrival_date date, actual_arrival_at timestamptz, is_delayed boolean NOT NULL DEFAULT false,
        delayed_flagged_at timestamptz, notes text, cancel_reason text, ${AUDIT},
        CONSTRAINT pk_supplier_delivery PRIMARY KEY (id),
        ${SITE_KEY('supplier_delivery')},
        CONSTRAINT uq_supplier_delivery_number UNIQUE (tenant_id, delivery_number),
        ${SITE_FK('supplier_delivery', 'purchase_order_id', 'purchase_order')},
        ${ORG_FK('supplier_delivery', 'supplier_id', 'supplier')},
        CONSTRAINT ck_supplier_delivery_status CHECK (status IN ('expected', 'shipped', 'in_transit', 'arrived',
          'partially_received', 'received', 'cancelled'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_supplier_delivery_reference ON ${S}.supplier_delivery (tenant_id, supplier_id, supplier_reference)
       WHERE supplier_reference IS NOT NULL AND status <> 'cancelled'`,
    );
    await m.exec(
      `CREATE INDEX ix_supplier_delivery_po ON ${S}.supplier_delivery (purchase_order_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_supplier_delivery_status ON ${S}.supplier_delivery (tenant_id, site_id, status)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.supplier_delivery_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, delivery_id uuid NOT NULL,
        po_line_id uuid NOT NULL, quantity ${QTY} NOT NULL, received_quantity ${QTY} NOT NULL DEFAULT 0,
        CONSTRAINT pk_supplier_delivery_line PRIMARY KEY (id),
        CONSTRAINT uq_supplier_delivery_line UNIQUE (delivery_id, po_line_id),
        ${SITE_FK('supplier_delivery_line', 'delivery_id', 'supplier_delivery')},
        ${SITE_FK('supplier_delivery_line', 'po_line_id', 'purchase_order_line')},
        CONSTRAINT ck_supplier_delivery_line_quantity CHECK (quantity > 0 AND received_quantity >= 0)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.delivery_event (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, delivery_id uuid NOT NULL,
        event_type varchar(20) NOT NULL, occurred_at timestamptz NOT NULL, location varchar(200),
        description varchar(1000), expected_arrival_date date, external_event_id varchar(100),
        recorded_by uuid NOT NULL, recorded_at timestamptz NOT NULL,
        CONSTRAINT pk_delivery_event PRIMARY KEY (id),
        ${SITE_FK('delivery_event', 'delivery_id', 'supplier_delivery')},
        CONSTRAINT ck_delivery_event_type CHECK (event_type IN ('shipped', 'in_transit', 'customs', 'out_for_delivery',
          'arrived', 'delayed', 'eta_changed', 'note'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_delivery_event_external ON ${S}.delivery_event (delivery_id, external_event_id)
       WHERE external_event_id IS NOT NULL`,
    );
    await m.exec(
      `CREATE INDEX ix_delivery_event_delivery ON ${S}.delivery_event (delivery_id, occurred_at)`,
    );

    // -- goods receipts and discrepancies ----------------------------------------------------
    await m.exec(`
      CREATE TABLE ${S}.goods_receipt (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, receipt_number varchar(30) NOT NULL,
        purchase_order_id uuid NOT NULL, supplier_id uuid NOT NULL, delivery_id uuid, status varchar(30) NOT NULL,
        received_at timestamptz NOT NULL, received_by_employee_id uuid, delivery_note_number varchar(60),
        packing_list_number varchar(60), carrier varchar(200), notes text, over_receipt_reason text,
        validated_by uuid, validated_at timestamptz, posting_attempts integer NOT NULL DEFAULT 0,
        posting_requested_at timestamptz, posted_at timestamptz, inventory_movement_id uuid,
        inventory_movement_number varchar(40), posting_error_code varchar(60), posting_error text,
        reversal_reason text, reversal_requested_at timestamptz, reversal_movement_id uuid,
        reversal_movement_number varchar(40), reversed_at timestamptz, cancel_reason text, ${AUDIT},
        CONSTRAINT pk_goods_receipt PRIMARY KEY (id),
        ${SITE_KEY('goods_receipt')},
        CONSTRAINT uq_goods_receipt_number UNIQUE (tenant_id, receipt_number),
        ${SITE_FK('goods_receipt', 'purchase_order_id', 'purchase_order')},
        ${SITE_FK('goods_receipt', 'delivery_id', 'supplier_delivery')},
        ${ORG_FK('goods_receipt', 'supplier_id', 'supplier')},
        CONSTRAINT ck_goods_receipt_status CHECK (status IN ('draft', 'validated', 'posting', 'posted', 'posting_failed',
          'reversal_pending', 'reversed', 'cancelled'))
      )`);
    await m.exec(`CREATE INDEX ix_goods_receipt_po ON ${S}.goods_receipt (purchase_order_id)`);
    await m.exec(
      `CREATE INDEX ix_goods_receipt_status ON ${S}.goods_receipt (tenant_id, site_id, status)`,
    );
    await m.exec(
      `CREATE INDEX ix_goods_receipt_pending ON ${S}.goods_receipt (posting_requested_at)
       WHERE status IN ('posting', 'reversal_pending')`,
    );
    await m.exec(`
      CREATE TABLE ${S}.goods_receipt_line (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, goods_receipt_id uuid NOT NULL,
        po_line_id uuid NOT NULL, line_no integer NOT NULL, item_id uuid, uom varchar(10) NOT NULL,
        delivery_note_quantity ${QTY}, received_quantity ${QTY} NOT NULL, accepted_quantity ${QTY} NOT NULL,
        rejected_quantity ${QTY} NOT NULL, damaged_quantity ${QTY} NOT NULL, missing_quantity ${QTY} NOT NULL,
        location_id uuid, lot_number varchar(60), supplier_lot_number varchar(100), manufactured_on date,
        expires_on date, serial_numbers text[] NOT NULL DEFAULT '{}', unit_cost_base ${MONEY},
        rejection_reason varchar(500), notes text, inventory_lot_id uuid, inventory_status varchar(20),
        quality_result varchar(20), quality_reference varchar(60),
        CONSTRAINT pk_goods_receipt_line PRIMARY KEY (id),
        ${SITE_KEY('goods_receipt_line')},
        CONSTRAINT uq_goods_receipt_line_no UNIQUE (goods_receipt_id, line_no),
        ${SITE_FK('goods_receipt_line', 'goods_receipt_id', 'goods_receipt')},
        ${SITE_FK('goods_receipt_line', 'po_line_id', 'purchase_order_line')},
        CONSTRAINT ck_goods_receipt_line_quantities CHECK (received_quantity > 0 AND accepted_quantity >= 0
          AND rejected_quantity >= 0 AND damaged_quantity >= 0 AND missing_quantity >= 0
          AND received_quantity = accepted_quantity + rejected_quantity AND damaged_quantity <= rejected_quantity
          AND (delivery_note_quantity IS NULL OR delivery_note_quantity >= 0)),
        CONSTRAINT ck_goods_receipt_line_dates CHECK (expires_on IS NULL OR manufactured_on IS NULL OR expires_on >= manufactured_on)
      )`);
    await m.exec(
      `CREATE INDEX ix_goods_receipt_line_po_line ON ${S}.goods_receipt_line (po_line_id)`,
    );
    await m.exec(
      `CREATE INDEX ix_goods_receipt_line_lot ON ${S}.goods_receipt_line (inventory_lot_id)`,
    );
    await m.exec(`
      CREATE TABLE ${S}.discrepancy (
        id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL, discrepancy_number varchar(30) NOT NULL,
        source varchar(20) NOT NULL, purchase_order_id uuid NOT NULL, po_line_id uuid, delivery_id uuid,
        goods_receipt_id uuid, goods_receipt_line_id uuid, supplier_id uuid NOT NULL,
        discrepancy_type varchar(30) NOT NULL, quantity ${QTY}, description text NOT NULL, status varchar(20) NOT NULL,
        resolution varchar(30), resolution_notes text, resolved_by uuid, resolved_at timestamptz, ${AUDIT},
        CONSTRAINT pk_discrepancy PRIMARY KEY (id),
        CONSTRAINT uq_discrepancy_number UNIQUE (tenant_id, discrepancy_number),
        ${SITE_FK('discrepancy', 'purchase_order_id', 'purchase_order')},
        ${SITE_FK('discrepancy', 'po_line_id', 'purchase_order_line')},
        ${SITE_FK('discrepancy', 'delivery_id', 'supplier_delivery')},
        ${SITE_FK('discrepancy', 'goods_receipt_id', 'goods_receipt')},
        ${SITE_FK('discrepancy', 'goods_receipt_line_id', 'goods_receipt_line')},
        ${ORG_FK('discrepancy', 'supplier_id', 'supplier')},
        CONSTRAINT ck_discrepancy_source CHECK (source IN ('delivery', 'goods_receipt')),
        CONSTRAINT ck_discrepancy_type CHECK (discrepancy_type IN ('short_shipment', 'over_shipment', 'damaged', 'missing',
          'wrong_item', 'quality_rejection', 'late_delivery', 'documentation', 'other')),
        CONSTRAINT ck_discrepancy_status CHECK (status IN ('open', 'resolved', 'cancelled')),
        CONSTRAINT ck_discrepancy_resolution CHECK (resolution IS NULL OR resolution IN ('replacement', 'credit_note',
          'return_to_supplier', 'accepted', 'written_off', 'other')),
        CONSTRAINT ck_discrepancy_quantity CHECK (quantity IS NULL OR quantity >= 0)
      )`);
    await m.exec(
      `CREATE INDEX ix_discrepancy_supplier ON ${S}.discrepancy (supplier_id, created_at)`,
    );
    await m.exec(`CREATE INDEX ix_discrepancy_po ON ${S}.discrepancy (purchase_order_id)`);

    // -- RLS and grants -----------------------------------------------------------------------
    const projections = ['site_ref', 'department_ref', 'item_ref', 'employee_ref'];
    const orgTables = [
      'number_sequence',
      'purchase_category',
      'commercial_term',
      'tax_code',
      'exchange_rate',
      'approval_rule',
      'approval_authority',
      'approval_delegation',
      'supplier',
      'supplier_contact',
      'supplier_address',
      'supplier_category',
      'supplier_item',
      'supplier_certification',
      'supplier_qualification',
      'supplier_communication',
      'supplier_quality_record',
      'approval_request',
      'approval_decision',
    ];
    const plantTables = [
      'requisition',
      'requisition_line',
      'demand_signal',
      'rfq',
      'rfq_line',
      'rfq_supplier',
      'quotation',
      'quotation_line',
      'quotation_charge',
      'quotation_evaluation',
      'sourcing_decision',
      'sourcing_award',
      'purchase_order',
      'purchase_order_line',
      'po_line_requisition',
      'purchase_order_charge',
      'purchase_order_revision',
      'purchase_order_confirmation',
      'price_history',
      'supplier_delivery',
      'supplier_delivery_line',
      'delivery_event',
      'goods_receipt',
      'goods_receipt_line',
      'discrepancy',
    ];
    for (const table of [...projections, ...orgTables, ...plantTables]) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.enableTenantRls(`${S}.procurement_policy`);
    for (const table of plantTables) await m.enableSiteRls(`${S}.${table}`);

    const q = (tables: string[]) => tables.map((t) => `${S}.${t}`);
    const appendOnly = [
      'exchange_rate',
      'supplier_qualification',
      'supplier_communication',
      'quotation_evaluation',
      'approval_decision',
      'purchase_order_confirmation',
      'price_history',
      'delivery_event',
    ];
    await m.grantServiceRoles({
      schemas: [S],
      mutable: q([
        ...projections,
        ...orgTables.filter((t) => !appendOnly.includes(t)),
        ...plantTables.filter((t) => !appendOnly.includes(t)),
        'procurement_policy',
      ]),
      appendOnly: q(appendOnly),
    });
    // Assignments and the lines of draft documents are replaced by audited commands.
    await m.exec(
      `GRANT DELETE ON ${q([
        'supplier_category',
        'requisition_line',
        'rfq_line',
        'rfq_supplier',
        'quotation_line',
        'quotation_charge',
        'purchase_order_line',
        'purchase_order_charge',
        'po_line_requisition',
        'supplier_delivery_line',
        'goods_receipt_line',
      ]).join(', ')} TO ${m.appRole}`,
    );
  },
};
