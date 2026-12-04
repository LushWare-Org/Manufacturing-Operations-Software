/**
 * Production Management permissions (docs/DEV_SECTIONS/B-production-management.md §2.4).
 *
 * Adds the catalog entries for BOMs, routings, work centers/workstations and
 * production execution, and grants them to the system roles of organizations
 * that already exist. Organizations created later get the same grants from
 * SYSTEM_ROLES (domain/rbac.ts); a unit test keeps the two in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const PRODUCTION_PERMISSIONS: [string, string, Scope][] = [
  ['product_definition.bom.read', 'View bills of materials', 'org'],
  ['product_definition.bom.create', 'Create BOMs and new BOM revisions', 'org'],
  ['product_definition.bom.update', 'Edit draft BOMs and submit them for approval', 'org'],
  ['product_definition.bom.approve', 'Approve, activate and archive BOM revisions', 'org'],
  ['product_definition.routing.read', 'View routings', 'org'],
  ['product_definition.routing.create', 'Create routings and new routing revisions', 'org'],
  ['product_definition.routing.update', 'Edit draft routings and submit them for approval', 'org'],
  ['product_definition.routing.approve', 'Approve, activate and archive routing revisions', 'org'],
  ['resources.work_center.read', 'View work centers and production lines', 'site'],
  ['resources.work_center.manage', 'Create and edit work centers and production lines', 'site'],
  ['resources.workstation.read', 'View workstations', 'site'],
  ['resources.workstation.manage', 'Create and edit workstations', 'site'],
  ['resources.workstation.set_availability', 'Change workstation availability', 'site'],
  ['resources.event.read', 'Read the resources event feed', 'org'],
  ['resources.audit.read', 'View the resources audit log', 'org'],
  ['production.order.read', 'View production orders, progress and WIP', 'site'],
  ['production.order.create', 'Create production orders', 'site'],
  ['production.order.update', 'Edit production orders', 'site'],
  ['production.order.confirm', 'Confirm, reopen or reject production orders', 'site'],
  ['production.order.plan', 'Plan production orders', 'site'],
  [
    'production.order.release',
    'Release production orders to the shop floor or take them back',
    'site',
  ],
  ['production.order.hold', 'Put production orders on hold and resume them', 'site'],
  ['production.order.complete', 'Complete production orders', 'site'],
  ['production.order.close', 'Close completed production orders', 'site'],
  ['production.order.cancel', 'Cancel production orders', 'site'],
  ['production.work_order.read', 'View work orders and the work queue', 'site'],
  [
    'production.work_order.manage',
    'Create, split, assign, hold, cancel and reject work orders',
    'site',
  ],
  [
    'production.work_order.execute',
    'Start, pause and resume work orders and record output',
    'site',
  ],
  [
    'production.work_order.complete',
    'Complete work orders and complete or skip operations',
    'site',
  ],
  ['production.record.correct', 'Reverse production records', 'site'],
  ['production.event.read', 'Read the production event feed', 'org'],
  ['production.audit.read', 'View the production audit log', 'org'],
];

const READ = [
  'product_definition.bom.read',
  'product_definition.routing.read',
  'resources.work_center.read',
  'resources.workstation.read',
  'production.order.read',
  'production.work_order.read',
];
const ENGINEERING = [
  'product_definition.bom.create',
  'product_definition.bom.update',
  'product_definition.bom.approve',
  'product_definition.routing.create',
  'product_definition.routing.update',
  'product_definition.routing.approve',
  'resources.work_center.manage',
  'resources.workstation.manage',
];
const PLANNING = [
  'production.order.create',
  'production.order.update',
  'production.order.confirm',
  'production.order.plan',
  'production.order.release',
  'production.order.close',
  'production.order.cancel',
];
const SUPERVISION = [
  'resources.workstation.set_availability',
  'production.order.hold',
  'production.order.complete',
  'production.work_order.manage',
  'production.record.correct',
];
const EXECUTION = ['production.work_order.execute', 'production.work_order.complete'];

/** New grants per system role (the Owner role holds all permissions already). */
export const PRODUCTION_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [
    ...READ,
    ...ENGINEERING,
    ...PLANNING,
    ...SUPERVISION,
    ...EXECUTION,
    'resources.event.read',
    'resources.audit.read',
    'production.event.read',
    'production.audit.read',
  ],
  factory_manager: [
    ...READ,
    ...ENGINEERING,
    ...PLANNING,
    ...SUPERVISION,
    ...EXECUTION,
    'resources.audit.read',
    'production.audit.read',
  ],
  department_manager: READ,
  supervisor: [...READ, ...SUPERVISION, ...EXECUTION],
  employee: [...READ, ...EXECUTION],
  read_only: [...READ, 'resources.audit.read', 'production.audit.read'],
};

export const productionPermissions: Migration = {
  id: '0003_production_permissions',
  async up(m) {
    for (const [code, description, scope] of PRODUCTION_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    // Existing organizations: extend their (read-only) system roles.
    for (const [role, permissions] of Object.entries(PRODUCTION_ROLE_GRANTS)) {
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
