/**
 * Maintenance Management permissions (docs/DEV_SECTIONS/F-maintenance-management.md §9).
 *
 * Adds the catalog entries for work orders, preventive maintenance, breakdowns and defects,
 * downtime, labour, spare-part planning, costs, reports and configuration; creates the system
 * roles Maintenance Manager, Maintenance Planner and Maintenance Technician in every existing
 * organization; and grants the new permissions to the system roles. Organizations created later
 * get the same roles and grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const MAINTENANCE_PERMISSIONS: [string, string, Scope][] = [
  ['maintenance.work_order.read', 'View maintenance work orders, assignments and history', 'site'],
  ['maintenance.work_order.create', 'Create and submit maintenance work orders', 'site'],
  [
    'maintenance.work_order.approve',
    'Approve or reject maintenance work orders (not your own)',
    'site',
  ],
  [
    'maintenance.work_order.plan',
    'Plan, schedule, edit and cancel maintenance work orders; maintain tasks and teams on them',
    'site',
  ],
  [
    'maintenance.work_order.execute',
    'Accept, start, hold and complete maintenance work; record tasks, findings and components',
    'site',
  ],
  [
    'maintenance.work_order.inspect',
    'Inspect completed maintenance work (not your own completion)',
    'site',
  ],
  ['maintenance.work_order.close', 'Close completed maintenance work orders', 'site'],
  [
    'maintenance.work_order.reopen',
    'Reopen closed maintenance work orders (with a reason)',
    'site',
  ],
  [
    'maintenance.preventive.read',
    'View preventive maintenance plans, schedules and procedures',
    'site',
  ],
  [
    'maintenance.preventive.manage',
    'Maintain preventive maintenance plans, schedules and procedures',
    'site',
  ],
  ['maintenance.breakdown.read', 'View breakdowns, defects and root cause analyses', 'site'],
  ['maintenance.breakdown.report', 'Report equipment breakdowns and defects', 'site'],
  [
    'maintenance.breakdown.manage',
    'Record breakdown milestones, verify, resolve, analyse root causes and convert defects',
    'site',
  ],
  ['maintenance.downtime.read', 'View maintenance downtime and equipment availability', 'site'],
  ['maintenance.downtime.record', 'Record maintenance downtime events and intervals', 'site'],
  ['maintenance.labor.record', 'Record labour on maintenance work orders', 'site'],
  ['maintenance.labor.manage', "Record and void anyone's maintenance labour", 'site'],
  ['maintenance.material.plan', 'Maintain spare-part requirements of work orders', 'site'],
  ['maintenance.cost.read', 'View maintenance costs and labour rates', 'site'],
  [
    'maintenance.cost.record',
    'Record maintenance cost estimates, expenses and adjustments',
    'site',
  ],
  [
    'maintenance.cost.approve',
    'Approve or reject maintenance cost adjustments (not your own)',
    'site',
  ],
  ['maintenance.report.read', 'View maintenance reports and KPIs', 'site'],
  [
    'maintenance.config.manage',
    'Maintain maintenance policy, work order types, failure codes, labour rates and teams',
    'org',
  ],
  ['maintenance.event.read', 'View maintenance domain events', 'org'],
  ['maintenance.audit.read', 'View the maintenance audit log', 'org'],
];

/** The new system roles (prompt: Maintenance Manager, Planner, Technician). */
export const MAINTENANCE_ROLES = [
  {
    code: 'maintenance_manager',
    name: 'Maintenance Manager',
    description:
      'Runs maintenance: approvals, closing and reopening, costs, preventive plans, reports and configuration.',
  },
  {
    code: 'maintenance_planner',
    name: 'Maintenance Planner',
    description:
      'Plans and schedules maintenance: preventive plans, work orders, technicians and spare parts.',
  },
  {
    code: 'maintenance_technician',
    name: 'Maintenance Technician',
    description:
      'Carries out maintenance: accepts and executes work orders, records findings, labour and breakdowns.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `maintenance.${c}`);

const READ = P('work_order.read breakdown.read');
const ALL_SITE = MAINTENANCE_PERMISSIONS.filter(([, , s]) => s === 'site').map(([c]) => c);

const MANAGER = [...ALL_SITE, 'maintenance.config.manage', 'maintenance.audit.read'];

/** New grants per system role (the Owner role holds all permissions already). */
export const MAINTENANCE_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [...MANAGER, 'maintenance.event.read'],
  maintenance_manager: MANAGER,
  factory_manager: [
    ...READ,
    ...P(
      'work_order.create work_order.approve work_order.plan work_order.inspect work_order.close ' +
        'preventive.read breakdown.report breakdown.manage downtime.read downtime.record ' +
        'material.plan cost.read cost.approve report.read audit.read',
    ),
  ],
  maintenance_planner: [
    ...READ,
    ...P(
      'work_order.create work_order.plan preventive.read preventive.manage breakdown.report ' +
        'breakdown.manage downtime.read downtime.record labor.record material.plan cost.read ' +
        'cost.record report.read',
    ),
  ],
  maintenance_technician: [
    ...READ,
    ...P(
      'work_order.create work_order.execute preventive.read breakdown.report breakdown.manage ' +
        'downtime.read downtime.record labor.record material.plan',
    ),
  ],
  supervisor: [
    ...READ,
    ...P(
      'work_order.create work_order.approve work_order.plan work_order.execute work_order.inspect ' +
        'work_order.close preventive.read breakdown.report breakdown.manage downtime.read ' +
        'downtime.record labor.record labor.manage material.plan report.read',
    ),
  ],
  employee: [...READ, 'maintenance.breakdown.report'],
  read_only: [...READ, ...P('preventive.read downtime.read cost.read report.read audit.read')],
};

/**
 * Maintenance roles also read the master data they work with and act in the owning services
 * for the steps the web orchestrates (workforce assignments, inventory reservations).
 */
export const MAINTENANCE_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'product_definition.item.read',
  'resources.machine.read',
  'workforce.employee.read',
  'workforce.skill.read',
  'workforce.shift.read',
  'workforce.availability.read',
  'workforce.task_assignment.read',
  'inventory.item.read',
  'inventory.stock.read',
  'inventory.reservation.read',
  'inventory.consumption.read',
];

/** Role-specific grants in other modules, for the orchestrated steps. */
export const MAINTENANCE_ROLE_EXTRA: Record<string, readonly string[]> = {
  maintenance_manager: [
    'organization.document.upload',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'workforce.task_assignment.cancel',
    'workforce.task_assignment.override',
    'inventory.reservation.create',
    'inventory.reservation.release',
    'resources.machine.record_event',
  ],
  maintenance_planner: [
    'organization.document.upload',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'workforce.task_assignment.cancel',
    'inventory.reservation.create',
    'inventory.reservation.release',
  ],
  maintenance_technician: [
    'organization.document.upload',
    'workforce.task_assignment.update',
    'resources.machine.record_reading',
  ],
};

export const maintenancePermissions: Migration = {
  id: '0007_maintenance_permissions',
  async up(m) {
    for (const [code, description, scope] of MAINTENANCE_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of MAINTENANCE_ROLES) {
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
        [role.code, [...MAINTENANCE_ROLE_BASE, ...(MAINTENANCE_ROLE_EXTRA[role.code] ?? [])]],
      );
    }
    for (const [role, permissions] of Object.entries(MAINTENANCE_ROLE_GRANTS)) {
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
