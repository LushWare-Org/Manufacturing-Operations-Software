/**
 * Cost & Performance Management permissions (docs/DEV_SECTIONS/K-cost-performance-management.md §9).
 *
 * Adds the catalog entries for production costs, cost breakdown, labor cost and compensation,
 * machine performance and downtime, rates and standard costs, calculations, adjustments,
 * allocation, periods, configuration, reports and audit; creates the system roles Cost &
 * Performance Administrator, Cost Manager, Finance Manager and Cost Analyst in every existing
 * organization; and grants the new permissions to the system roles. Organizations created later get
 * the same roles and grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 *
 * Grants are not the whole story: approving rates, standard costs and adjustments and verifying
 * downtime also require a different person than the one who submitted (separation of duties).
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const COST_PERFORMANCE_PERMISSIONS: [string, string, Scope][] = [
  [
    'cost_performance.cost.read',
    'View production order cost totals, cost per unit, variances and trends',
    'site',
  ],
  [
    'cost_performance.cost_breakdown.read',
    'View cost lines and the material, machine and overhead drill-down and calculation history',
    'site',
  ],
  ['cost_performance.labor_cost.read', 'View labor cost per order and operation', 'site'],
  [
    'cost_performance.compensation.view',
    'View employee-level labor cost and employee or job-title labor rates',
    'site',
  ],
  [
    'cost_performance.performance.read',
    'View machine time, utilization, OEE, downtime and reliability',
    'site',
  ],
  [
    'cost_performance.downtime.record',
    'Record, classify, resolve and close downtime incidents',
    'site',
  ],
  ['cost_performance.downtime.verify', 'Verify downtime incidents (not your own)', 'site'],
  [
    'cost_performance.rate.read',
    'View labor and machine rates, standard costs and exchange rates',
    'org',
  ],
  [
    'cost_performance.rate.manage',
    'Create, submit and retire rates and standard costs; maintain exchange rates',
    'org',
  ],
  [
    'cost_performance.rate.approve',
    'Approve or reject rates and standard costs (not your own)',
    'org',
  ],
  ['cost_performance.calculation.run', 'Run cost and performance calculations', 'site'],
  ['cost_performance.adjustment.create', 'Draft, submit and cancel cost adjustments', 'site'],
  [
    'cost_performance.adjustment.approve',
    'Approve, reject and reverse cost adjustments (not your own)',
    'site',
  ],
  [
    'cost_performance.allocation.manage',
    'Maintain cost pools and allocation rules and run allocations',
    'site',
  ],
  ['cost_performance.period.manage', 'Create, close and reopen cost periods', 'site'],
  [
    'cost_performance.period.recalculate_closed',
    'Recalculate orders and machine-days in a closed cost period (with a reason)',
    'site',
  ],
  [
    'cost_performance.config.manage',
    'Maintain the cost policy, status classification, downtime reasons, calendars and ideal cycle times',
    'org',
  ],
  [
    'cost_performance.report.read',
    'View the cost and performance dashboard, analytics and KPIs',
    'site',
  ],
  ['cost_performance.report.export', 'Export cost and performance reports (CSV)', 'site'],
  ['cost_performance.audit.read', 'View calculation inputs, runs and data quality issues', 'org'],
];

export const COST_PERFORMANCE_ROLES = [
  {
    code: 'cost_performance_administrator',
    name: 'Cost & Performance Administrator',
    description:
      'Configures cost and performance: policy, status classification, downtime reasons, calendars, ideal cycle times, rates, periods and allocation.',
  },
  {
    code: 'cost_manager',
    name: 'Cost Manager',
    description:
      'Owns production cost: approves rates, standard costs and adjustments, manages allocation and closes periods.',
  },
  {
    code: 'finance_manager',
    name: 'Finance Manager',
    description: 'Approves rates, standard costs and cost adjustments and closes cost periods.',
  },
  {
    code: 'cost_analyst',
    name: 'Cost Analyst',
    description:
      'Analyses production costs, variances and performance and drafts cost adjustments.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `cost_performance.${c}`);

const ALL = COST_PERFORMANCE_PERMISSIONS.map(([c]) => c);
const VIEW = P('cost.read performance.read report.read');
const ANALYSIS = [...VIEW, ...P('cost_breakdown.read labor_cost.read report.export')];
const FINANCE = [
  ...ANALYSIS,
  ...P(
    'compensation.view rate.read rate.manage rate.approve calculation.run adjustment.create adjustment.approve allocation.manage period.manage period.recalculate_closed audit.read',
  ),
];

/** New grants per system role (the Owner role holds all permissions already). */
export const COST_PERFORMANCE_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: ALL,
  cost_performance_administrator: [
    ...ANALYSIS,
    ...P(
      'downtime.record downtime.verify rate.read rate.manage calculation.run allocation.manage period.manage config.manage audit.read',
    ),
  ],
  cost_manager: FINANCE,
  finance_manager: FINANCE,
  cost_analyst: [...ANALYSIS, ...P('rate.read calculation.run adjustment.create audit.read')],
  factory_manager: [
    ...ANALYSIS,
    ...P('downtime.record downtime.verify rate.read calculation.run adjustment.approve'),
  ],
  maintenance_manager: P(
    'performance.read report.read downtime.record downtime.verify calculation.run',
  ),
  maintenance_planner: P('performance.read report.read downtime.record'),
  supervisor: P('performance.read report.read downtime.record'),
  quality_manager: VIEW,
  quality_engineer: VIEW,
  planner: VIEW,
  read_only: VIEW,
};

/** The new roles also read the plants, departments, items and the people they cost. */
export const COST_PERFORMANCE_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'product_definition.item.read',
];

export const costPerformancePermissions: Migration = {
  id: '0013_cost_performance_permissions',
  async up(m) {
    for (const [code, description, scope] of COST_PERFORMANCE_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of COST_PERFORMANCE_ROLES) {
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
        [role.code, COST_PERFORMANCE_ROLE_BASE],
      );
    }
    for (const [role, permissions] of Object.entries(COST_PERFORMANCE_ROLE_GRANTS)) {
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
