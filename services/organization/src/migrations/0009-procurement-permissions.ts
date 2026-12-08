/**
 * Procurement Management permissions (docs/DEV_SECTIONS/H-procurement-management.md §9).
 *
 * Adds the catalog entries for requisitions, suppliers, RFQs and quotations, purchase orders,
 * deliveries, goods receipts, approvals, spend, reports and configuration; creates the system
 * roles Procurement Manager, Buyer and Receiving Officer in every existing organization; and grants
 * the new permissions to the system roles. Organizations created later get the same roles and
 * grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const PROCUREMENT_PERMISSIONS: [string, string, Scope][] = [
  ['procurement.requisition.read', 'View purchase requisitions and demand signals', 'site'],
  ['procurement.requisition.create', 'Create and submit purchase requisitions', 'site'],
  [
    'procurement.requisition.manage',
    "Manage others' requisitions: edit, cancel, close; convert or dismiss demand signals",
    'site',
  ],
  ['procurement.requisition.approve', 'Approve purchase requisitions (not your own)', 'site'],
  [
    'procurement.supplier.read',
    'View suppliers, their catalog, certificates and performance',
    'org',
  ],
  [
    'procurement.supplier.manage',
    'Register and maintain suppliers, contacts, catalog, certificates and qualification',
    'org',
  ],
  ['procurement.supplier.approve', 'Approve, suspend and reactivate suppliers', 'org'],
  ['procurement.rfq.read', 'View RFQs, quotations and comparisons', 'site'],
  [
    'procurement.rfq.manage',
    'Create RFQs, invite suppliers, send them and record quotations',
    'site',
  ],
  ['procurement.rfq.evaluate', 'Evaluate quotations', 'site'],
  ['procurement.rfq.award', 'Select suppliers and propose awards', 'site'],
  ['procurement.po.read', 'View purchase orders and supplier deliveries', 'site'],
  ['procurement.po.create', 'Create and edit draft purchase orders and submit them', 'site'],
  ['procurement.po.approve', 'Approve purchase orders, amendments and cancellations', 'site'],
  ['procurement.po.issue', 'Issue purchase orders and record supplier confirmations', 'site'],
  ['procurement.po.amend', 'Amend issued purchase orders', 'site'],
  ['procurement.po.cancel', 'Cancel, hold and close purchase orders', 'site'],
  ['procurement.delivery.record', 'Record supplier deliveries, tracking and discrepancies', 'site'],
  ['procurement.receipt.read', 'View goods receipts and receiving work lists', 'site'],
  ['procurement.receipt.create', 'Record goods receipts', 'site'],
  ['procurement.receipt.validate', 'Validate goods receipts', 'site'],
  ['procurement.receipt.post', 'Post goods receipts to inventory', 'site'],
  [
    'procurement.receipt.over_receive',
    'Accept quantities beyond the order and its tolerance (with a reason)',
    'site',
  ],
  ['procurement.receipt.reverse', 'Reverse posted goods receipts', 'site'],
  [
    'procurement.approval.decide',
    'Decide procurement approval requests (not for your own documents)',
    'site',
  ],
  ['procurement.spend.read', 'View procurement expenditure and purchase price analysis', 'site'],
  ['procurement.report.read', 'View procurement dashboards, reports and KPIs', 'site'],
  [
    'procurement.config.manage',
    'Maintain the procurement policy, categories, terms, tax codes, rates and approval rules',
    'org',
  ],
  ['procurement.event.read', 'View procurement domain events', 'org'],
  ['procurement.audit.read', 'View the procurement audit log', 'org'],
];

/** The new system roles (prompt: procurement manager, buyer, receiving officer). */
export const PROCUREMENT_ROLES = [
  {
    code: 'procurement_manager',
    name: 'Procurement Manager',
    description:
      'Runs procurement: approvals within authority, supplier approval, awards, PO approval, amendments, reversals and configuration.',
  },
  {
    code: 'buyer',
    name: 'Buyer',
    description:
      'Procurement officer and supplier manager: suppliers, RFQs, quotations, awards, purchase orders and deliveries.',
  },
  {
    code: 'receiving_officer',
    name: 'Receiving Officer',
    description:
      'Receives goods: deliveries, goods receipts, validation, posting to inventory and discrepancies.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `procurement.${c}`);

const ALL = PROCUREMENT_PERMISSIONS.map(([c]) => c);

/** New grants per system role (the Owner role holds all permissions already). */
export const PROCUREMENT_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: ALL,
  procurement_manager: ALL.filter((c) => c !== 'procurement.event.read'),
  buyer: P(
    'requisition.read requisition.create requisition.manage supplier.read supplier.manage rfq.read ' +
      'rfq.manage rfq.evaluate rfq.award po.read po.create po.issue po.amend po.cancel delivery.record ' +
      'receipt.read spend.read report.read',
  ),
  receiving_officer: P(
    'requisition.read supplier.read po.read delivery.record receipt.read receipt.create ' +
      'receipt.validate receipt.post',
  ),
  factory_manager: P(
    'requisition.read requisition.create requisition.approve supplier.read rfq.read po.read po.approve ' +
      'receipt.read approval.decide spend.read report.read audit.read',
  ),
  supervisor: P(
    'requisition.read requisition.create requisition.approve supplier.read po.read receipt.read ' +
      'approval.decide report.read',
  ),
  employee: P('requisition.read requisition.create'),
  read_only: P(
    'requisition.read supplier.read rfq.read po.read receipt.read spend.read report.read audit.read',
  ),
};

/** Procurement roles also read the master data they work with (plants, items, people, stock). */
export const PROCUREMENT_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'organization.document.upload',
  'product_definition.item.read',
  'workforce.employee.read',
  'inventory.item.read',
  'inventory.stock.read',
  'inventory.warehouse.read',
];

export const procurementPermissions: Migration = {
  id: '0009_procurement_permissions',
  async up(m) {
    for (const [code, description, scope] of PROCUREMENT_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of PROCUREMENT_ROLES) {
      await m.exec(
        `INSERT INTO organization.role (id, tenant_id, code, name, description, is_system, all_permissions,
                                        version, created_at, updated_at)
         SELECT gen_random_uuid(), t.id, $1, $2, $3, true, false, 1, now(), now()
           FROM organization.tenant t
         ON CONFLICT (tenant_id, code) DO NOTHING`,
        [role.code, role.name, role.description],
      );
      await m.exec(
        `INSERT INTO organization.role_permission (tenant_id, role_id, permission_code)
         SELECT r.tenant_id, r.id, p.code
           FROM organization.role r
          CROSS JOIN unnest($2::text[]) AS p(code)
          JOIN organization.permission pc ON pc.code = p.code
          WHERE r.is_system AND r.code = $1
         ON CONFLICT DO NOTHING`,
        [role.code, PROCUREMENT_ROLE_BASE],
      );
    }
    for (const [role, permissions] of Object.entries(PROCUREMENT_ROLE_GRANTS)) {
      await m.exec(
        `INSERT INTO organization.role_permission (tenant_id, role_id, permission_code)
         SELECT r.tenant_id, r.id, p.code
           FROM organization.role r
          CROSS JOIN unnest($2::text[]) AS p(code)
          WHERE r.is_system AND r.code = $1
         ON CONFLICT DO NOTHING`,
        [role, permissions],
      );
    }
  },
};
