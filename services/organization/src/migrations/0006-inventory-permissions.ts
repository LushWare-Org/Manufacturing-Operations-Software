/**
 * Inventory & Materials Management permissions (docs/DEV_SECTIONS/E-inventory-materials-management.md §9.1).
 *
 * Adds the catalog entries for items, units, warehouses, stock, movements, lots, reservations,
 * consumption, adjustments and reports; creates the system roles Inventory Manager, Inventory
 * Controller and Warehouse Operator in every existing organization; and grants the new
 * permissions to the system roles. Organizations created later get the same roles and grants
 * from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const INVENTORY_PERMISSIONS: [string, string, Scope][] = [
  [
    'inventory.item.read',
    'View inventory items, units, conversions, suppliers and stock policies',
    'site',
  ],
  [
    'inventory.item.manage',
    'Maintain item inventory settings, units, conversions, identifiers, suppliers and part compatibility',
    'org',
  ],
  [
    'inventory.stock_policy.manage',
    'Maintain minimum, maximum and reorder levels per plant',
    'site',
  ],
  ['inventory.policy.manage', 'Maintain the organization inventory policy', 'org'],
  ['inventory.warehouse.read', 'View warehouses and storage locations', 'site'],
  ['inventory.warehouse.manage', 'Maintain warehouses and storage locations', 'site'],
  [
    'inventory.stock.read',
    'View stock balances, availability, lots, serial numbers and the ledger',
    'site',
  ],
  ['inventory.movement.read', 'View stock movements', 'site'],
  ['inventory.movement.create', 'Create stock movement drafts', 'site'],
  ['inventory.movement.post', 'Post stock movements to the ledger', 'site'],
  ['inventory.movement.reverse', 'Reverse posted stock movements (with a reason)', 'site'],
  ['inventory.lot.manage', 'Create and edit lots', 'site'],
  ['inventory.quality.manage', 'Quarantine, release, block and reject stock and lots', 'site'],
  ['inventory.reservation.read', 'View material reservations', 'site'],
  ['inventory.reservation.create', 'Create and submit material reservations', 'site'],
  ['inventory.reservation.approve', 'Approve or reject material reservations', 'site'],
  ['inventory.reservation.release', 'Release and cancel material reservations', 'site'],
  ['inventory.reservation.issue', 'Issue reserved materials', 'site'],
  ['inventory.consumption.read', 'View material consumption and variance', 'site'],
  [
    'inventory.consumption.record',
    'Maintain consumption plans, record wastage, close records',
    'site',
  ],
  ['inventory.adjustment.read', 'View stock adjustments and counts', 'site'],
  ['inventory.adjustment.create', 'Create, edit, submit and cancel stock adjustments', 'site'],
  ['inventory.adjustment.approve', 'Approve or reject stock adjustments (not your own)', 'site'],
  ['inventory.adjustment.post', 'Post approved stock adjustments', 'site'],
  ['inventory.report.read', 'View inventory reports', 'site'],
  ['inventory.valuation.read', 'View inventory costs and values', 'site'],
  ['inventory.event.read', 'View inventory domain events', 'org'],
  ['inventory.audit.read', 'View the inventory audit log', 'org'],
];

/** The new system roles (prompt: Inventory/Warehouse Manager, Inventory Controller, Warehouse Operator). */
export const INVENTORY_ROLES = [
  {
    code: 'inventory_manager',
    name: 'Inventory Manager',
    description:
      'Runs inventory and warehouses: settings, stock, reservations, adjustments and reports.',
  },
  {
    code: 'inventory_controller',
    name: 'Inventory Controller',
    description: 'Counts and adjusts stock, maintains stock policies, reads reports and values.',
  },
  {
    code: 'warehouse_operator',
    name: 'Warehouse Operator',
    description: 'Receives, moves, issues and labels stock.',
  },
] as const;

const READ = [
  'inventory.item.read',
  'inventory.warehouse.read',
  'inventory.stock.read',
  'inventory.reservation.read',
];
const ALL_SITE = INVENTORY_PERMISSIONS.filter(([, , s]) => s === 'site').map(([c]) => c);

const MANAGER = [
  ...ALL_SITE,
  'inventory.item.manage',
  'inventory.policy.manage',
  'inventory.audit.read',
];
const FACTORY = ALL_SITE.filter((p) => p !== 'inventory.movement.reverse').concat(
  'inventory.audit.read',
);

/** New grants per system role (the Owner role holds all permissions already). */
export const INVENTORY_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [...MANAGER, 'inventory.event.read'],
  factory_manager: FACTORY,
  inventory_manager: MANAGER,
  inventory_controller: [
    ...READ,
    'inventory.stock_policy.manage',
    'inventory.movement.read',
    'inventory.movement.create',
    'inventory.lot.manage',
    'inventory.consumption.read',
    'inventory.adjustment.read',
    'inventory.adjustment.create',
    'inventory.adjustment.post',
    'inventory.report.read',
    'inventory.valuation.read',
  ],
  warehouse_operator: [
    ...READ,
    'inventory.movement.read',
    'inventory.movement.create',
    'inventory.movement.post',
    'inventory.lot.manage',
    'inventory.reservation.issue',
    'inventory.consumption.read',
    'inventory.adjustment.read',
  ],
  supervisor: [
    ...READ,
    'inventory.movement.read',
    'inventory.movement.create',
    'inventory.movement.post',
    'inventory.reservation.create',
    'inventory.reservation.release',
    'inventory.reservation.issue',
    'inventory.consumption.read',
    'inventory.consumption.record',
    'inventory.report.read',
  ],
  employee: READ,
  read_only: [
    ...READ,
    'inventory.movement.read',
    'inventory.consumption.read',
    'inventory.adjustment.read',
    'inventory.report.read',
    'inventory.valuation.read',
    'inventory.audit.read',
  ],
};

/** Inventory roles also read the organization and item master data they work with. */
export const INVENTORY_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'product_definition.item.read',
];

export const inventoryPermissions: Migration = {
  id: '0006_inventory_permissions',
  async up(m) {
    for (const [code, description, scope] of INVENTORY_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of INVENTORY_ROLES) {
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
          WHERE r.is_system AND r.code = $1
         ON CONFLICT DO NOTHING`,
        [role.code, INVENTORY_ROLE_BASE],
      );
    }
    for (const [role, permissions] of Object.entries(INVENTORY_ROLE_GRANTS)) {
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
