/**
 * Planning & Scheduling permissions (docs/DEV_SECTIONS/I-planning-scheduling.md §9).
 *
 * Adds the catalog entries for production plans, capacity, resource availability, materials,
 * schedules, revisions, priorities, exceptions, reports and configuration; creates the system
 * roles Production Planner, Scheduling Supervisor and Planning Administrator in every existing
 * organization; and grants the new permissions to the system roles. Organizations created later
 * get the same roles and grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const PLANNING_PERMISSIONS: [string, string, Scope][] = [
  ['planning.plan.read', 'View production plans, evaluations, scenarios and plan progress', 'site'],
  [
    'planning.plan.manage',
    'Create and edit production plans, choose their orders, evaluate them, submit them and create scenarios',
    'site',
  ],
  [
    'planning.plan.approve',
    'Approve, return, release, suspend, resume, complete and cancel production plans',
    'site',
  ],
  ['planning.capacity.read', 'View capacity plans, loads, bottlenecks and utilization', 'site'],
  ['planning.capacity.calculate', 'Create and calculate capacity plans', 'site'],
  [
    'planning.resource.read',
    'View machine and workforce availability, calendars and reservations',
    'site',
  ],
  ['planning.material.read', 'View material requirements, shortages and order readiness', 'site'],
  [
    'planning.material.request_procurement',
    'Ask procurement for materials missing from a plan or schedule',
    'site',
  ],
  [
    'planning.schedule.read',
    'View schedules, versions, the Gantt chart, runs and conflicts',
    'site',
  ],
  [
    'planning.schedule.create',
    'Run the scheduler, create draft schedules, move operations, simulate and submit versions',
    'site',
  ],
  ['planning.schedule.approve', 'Approve or reject schedule versions (not your own)', 'site'],
  ['planning.schedule.publish', 'Publish approved schedule versions and reserve resources', 'site'],
  ['planning.schedule.lock', 'Lock, unlock, archive and cancel schedules', 'site'],
  ['planning.revision.create', 'Create schedule revisions and reschedule them', 'site'],
  ['planning.revision.approve', 'Approve, reject and publish schedule revisions', 'site'],
  [
    'planning.priority.change',
    'Set order priority level, customer importance and due dates',
    'site',
  ],
  ['planning.priority.override', 'Override calculated order priorities (with a reason)', 'site'],
  ['planning.exception.manage', 'Acknowledge, resolve and dismiss planning exceptions', 'site'],
  ['planning.report.read', 'View the planning dashboard, reports and KPIs', 'site'],
  [
    'planning.config.manage',
    'Maintain the planning policy, calendars, capacity profiles and scheduling rules',
    'org',
  ],
  ['planning.audit.read', 'View the planning audit log', 'org'],
];

/** The new system roles (prompt: production planner, scheduling supervisor, planning administrator). */
export const PLANNING_ROLES = [
  {
    code: 'planner',
    name: 'Production Planner',
    description:
      'Builds production plans, runs the scheduler, edits draft schedules, creates revisions and handles exceptions.',
  },
  {
    code: 'scheduling_supervisor',
    name: 'Scheduling Supervisor',
    description:
      'Approves plans, schedule versions and revisions, publishes schedules, overrides priorities and requests materials.',
  },
  {
    code: 'planning_administrator',
    name: 'Planning Administrator',
    description:
      'Maintains the planning policy, calendars, capacity profiles and scheduling rules.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `planning.${c}`);

const ALL = PLANNING_PERMISSIONS.map(([c]) => c);
const READ = P('plan.read capacity.read resource.read material.read schedule.read report.read');

/** New grants per system role (the Owner role holds all permissions already). */
export const PLANNING_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: ALL,
  planner: [
    ...READ,
    ...P(
      'plan.manage capacity.calculate schedule.create revision.create priority.change exception.manage',
    ),
  ],
  scheduling_supervisor: ALL.filter(
    (c) => c !== 'planning.config.manage' && c !== 'planning.audit.read',
  ),
  planning_administrator: [...READ, ...P('config.manage audit.read')],
  factory_manager: [
    ...READ,
    ...P(
      'plan.approve capacity.calculate material.request_procurement schedule.approve schedule.publish ' +
        'schedule.lock revision.approve priority.change priority.override exception.manage audit.read',
    ),
  ],
  supervisor: [...READ, ...P('exception.manage')],
  read_only: [...READ, ...P('audit.read')],
};

/** Planning roles also read the master data they plan with (plants, items, resources, people, stock). */
export const PLANNING_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'product_definition.item.read',
  'product_definition.bom.read',
  'product_definition.routing.read',
  'production.order.read',
  'resources.machine.read',
  'resources.work_center.read',
  'resources.workstation.read',
  'workforce.availability.read',
  'workforce.employee.read',
  'inventory.item.read',
  'inventory.stock.read',
];

export const planningPermissions: Migration = {
  id: '0010_planning_permissions',
  async up(m) {
    for (const [code, description, scope] of PLANNING_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of PLANNING_ROLES) {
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
        [role.code, PLANNING_ROLE_BASE],
      );
    }
    for (const [role, permissions] of Object.entries(PLANNING_ROLE_GRANTS)) {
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
