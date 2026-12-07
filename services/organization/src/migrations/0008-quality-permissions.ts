/**
 * Quality Management permissions (docs/DEV_SECTIONS/G-quality-management.md §9).
 *
 * Adds the catalog entries for inspection plans, inspections, defects, non-conformances, CAPA,
 * batch quality decisions, approvals, reports and configuration; creates the system roles Quality
 * Manager, Quality Engineer and Quality Inspector in every existing organization; and grants the
 * new permissions to the system roles. Organizations created later get the same roles and grants
 * from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const QUALITY_PERMISSIONS: [string, string, Scope][] = [
  ['quality.plan.read', 'View inspection plans, checkpoints and the quality configuration', 'site'],
  [
    'quality.plan.manage',
    'Maintain inspection plans, versions, checkpoints and assignments',
    'org',
  ],
  ['quality.plan.approve', 'Approve or reject inspection plan versions (not your own)', 'org'],
  ['quality.inspection.read', 'View inspections, results and measurements', 'site'],
  ['quality.inspection.create', 'Create inspections and re-inspections', 'site'],
  ['quality.inspection.execute', 'Start inspections, record results and retests, submit', 'site'],
  ['quality.inspection.review', 'Review submitted inspections (not your own)', 'site'],
  ['quality.defect.read', 'View defects', 'site'],
  ['quality.defect.report', 'Report defects', 'site'],
  ['quality.defect.disposition', 'Disposition and cancel defects', 'site'],
  ['quality.ncr.read', 'View non-conformance reports', 'site'],
  ['quality.ncr.create', 'Raise non-conformance reports', 'site'],
  [
    'quality.ncr.manage',
    'Review non-conformances, record containment, investigate and manage actions',
    'site',
  ],
  ['quality.ncr.disposition', 'Decide the disposition of non-conformances', 'site'],
  ['quality.ncr.close', 'Verify, close and reopen non-conformances', 'site'],
  ['quality.capa.read', 'View corrective and preventive actions', 'site'],
  ['quality.capa.manage', 'Create and run CAPA: root cause analysis, action plans', 'site'],
  ['quality.capa.complete_action', 'Complete CAPA actions assigned to you', 'site'],
  ['quality.capa.verify', 'Verify the effectiveness of CAPA (not as its owner)', 'site'],
  ['quality.batch.read', 'View batch quality status, decisions and history', 'site'],
  ['quality.batch.hold', 'Put batches on hold or in quarantine', 'site'],
  ['quality.batch.release', 'Release batches and accept them conditionally', 'site'],
  ['quality.batch.reject', 'Reject batches or send them to rework', 'site'],
  ['quality.approval.decide', 'Decide quality approval requests (not for your own work)', 'site'],
  ['quality.report.read', 'View quality dashboards, reports and KPIs', 'site'],
  [
    'quality.config.manage',
    'Maintain the quality policy, checkpoint types, defect codes and delegations',
    'org',
  ],
  ['quality.event.read', 'View quality domain events', 'org'],
  ['quality.audit.read', 'View the quality audit log', 'org'],
];

/** The new system roles (prompt: Quality Manager, Quality Engineer, Quality Inspector). */
export const QUALITY_ROLES = [
  {
    code: 'quality_manager',
    name: 'Quality Manager',
    description:
      'Runs quality: plans and their approval, releases, dispositions, NCR closure, CAPA verification and configuration.',
  },
  {
    code: 'quality_engineer',
    name: 'Quality Engineer',
    description:
      'Engineers quality: inspection plans, defect and NCR investigation, CAPA, rejections and rework.',
  },
  {
    code: 'quality_inspector',
    name: 'Quality Inspector',
    description:
      'Inspects: executes inspections, records measurements and defects, raises NCRs and holds batches.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `quality.${c}`);

const READ = P('plan.read inspection.read defect.read');
const ALL_SITE = QUALITY_PERMISSIONS.filter(([, , s]) => s === 'site').map(([c]) => c);

const MANAGER = [...ALL_SITE, ...P('plan.manage plan.approve config.manage audit.read')];

/** New grants per system role (the Owner role holds all permissions already). */
export const QUALITY_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [...MANAGER, 'quality.event.read'],
  quality_manager: MANAGER,
  quality_engineer: [
    ...READ,
    ...P(
      'plan.manage inspection.create inspection.execute inspection.review defect.report ' +
        'defect.disposition ncr.read ncr.create ncr.manage ncr.disposition capa.read capa.manage ' +
        'capa.complete_action batch.read batch.hold batch.reject approval.decide report.read',
    ),
  ],
  quality_inspector: [
    ...READ,
    ...P(
      'inspection.create inspection.execute defect.report ncr.read ncr.create capa.read ' +
        'capa.complete_action batch.read batch.hold',
    ),
  ],
  factory_manager: [
    ...READ,
    ...P(
      'inspection.create inspection.review defect.report ncr.read ncr.create ncr.disposition ' +
        'capa.read capa.complete_action batch.read batch.hold approval.decide report.read audit.read',
    ),
  ],
  supervisor: [
    ...READ,
    ...P(
      'inspection.create inspection.execute inspection.review defect.report defect.disposition ' +
        'ncr.read ncr.create ncr.manage capa.read capa.complete_action batch.read batch.hold report.read',
    ),
  ],
  employee: [...READ, 'quality.defect.report'],
  read_only: [...READ, ...P('ncr.read capa.read batch.read report.read audit.read')],
};

/** Quality roles also read the master data they work with (items, machines, people, stock, orders). */
export const QUALITY_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'organization.document.upload',
  'product_definition.item.read',
  'resources.machine.read',
  'workforce.employee.read',
  'workforce.skill.read',
  'inventory.item.read',
  'inventory.stock.read',
  'inventory.movement.read',
  'production.order.read',
];

/** Role-specific grants in other modules. */
export const QUALITY_ROLE_EXTRA: Record<string, readonly string[]> = {
  quality_manager: ['maintenance.breakdown.report'],
  quality_engineer: ['maintenance.breakdown.report'],
};

export const qualityPermissions: Migration = {
  id: '0008_quality_permissions',
  async up(m) {
    for (const [code, description, scope] of QUALITY_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of QUALITY_ROLES) {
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
        [role.code, [...QUALITY_ROLE_BASE, ...(QUALITY_ROLE_EXTRA[role.code] ?? [])]],
      );
    }
    for (const [role, permissions] of Object.entries(QUALITY_ROLE_GRANTS)) {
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
