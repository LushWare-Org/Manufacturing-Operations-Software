/**
 * Workflow & Approval Management permissions (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §9).
 *
 * Adds the catalog entries for workflow definitions, approval requests and tasks, rules and
 * authority, delegations, exceptions, escalations, production change requests, reports and
 * configuration; creates the system role Workflow Administrator in every existing organization;
 * and grants the new permissions to the system roles. Organizations created later get the same
 * roles and grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 *
 * Who may decide a particular task is not decided by these grants alone: the engine also checks
 * the assignment, delegation, authority limits and separation of duties when the decision is made.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const WORKFLOW_PERMISSIONS: [string, string, Scope][] = [
  ['workflow.definition.read', 'View workflow definitions, versions and templates', 'org'],
  [
    'workflow.definition.manage',
    'Create workflow definitions and edit, validate and simulate draft versions',
    'org',
  ],
  [
    'workflow.definition.publish',
    'Publish workflow versions and activate or deactivate definitions',
    'org',
  ],
  ['workflow.request.read', 'View approval requests, workflow instances and their history', 'site'],
  [
    'workflow.request.create',
    'Create, submit and withdraw your own approval requests and comment on requests',
    'site',
  ],
  [
    'workflow.request.manage',
    'Cancel any approval request, record execution outcomes and cancel or retry workflow instances',
    'site',
  ],
  [
    'workflow.task.decide',
    'Decide approval tasks assigned to you (assignment, authority and separation of duties still apply)',
    'site',
  ],
  ['workflow.task.reassign', "Reassign other people's approval tasks", 'site'],
  [
    'workflow.sod.override',
    'Override an overridable separation-of-duties rule when deciding (with a reason)',
    'site',
  ],
  ['workflow.rule.read', 'View approval authority limits and separation-of-duties rules', 'org'],
  [
    'workflow.rule.manage',
    'Maintain approval authority limits and separation-of-duties rules',
    'org',
  ],
  ['workflow.delegation.manage', 'Delegate your own approval authority for a period', 'org'],
  ['workflow.delegation.admin', "Create and revoke other people's delegations", 'org'],
  ['workflow.exception.read', 'View operational exceptions', 'site'],
  ['workflow.exception.create', 'Raise operational exceptions and comment on them', 'site'],
  [
    'workflow.exception.manage',
    'Assign, investigate, resolve, close and reopen operational exceptions',
    'site',
  ],
  ['workflow.escalation.read', 'View escalations; acknowledge escalations sent to you', 'site'],
  ['workflow.change.read', 'View production change requests', 'site'],
  ['workflow.change.create', 'Create and submit production change requests', 'site'],
  [
    'workflow.change.execute',
    'Retry or record the execution of approved production change requests and close them',
    'site',
  ],
  ['workflow.config.manage', 'Maintain escalation policies and exception types', 'org'],
  ['workflow.report.read', 'View the workflow dashboard, reports and KPIs', 'site'],
  ['workflow.audit.read', 'View the workflow activity timeline across requests', 'org'],
];

export const WORKFLOW_ROLES = [
  {
    code: 'workflow_administrator',
    name: 'Workflow Administrator',
    description:
      'Designs and publishes workflows, maintains approval rules, authority limits, escalation policies and exception types, and reassigns stuck approvals.',
  },
] as const;

const P = (codes: string) => codes.split(' ').map((c) => `workflow.${c}`);

const ALL = WORKFLOW_PERMISSIONS.map(([c]) => c);
const READ = P(
  'definition.read request.read rule.read exception.read escalation.read change.read report.read',
);
const REQUESTER = P('request.create exception.create change.create delegation.manage');
const APPROVER = [...REQUESTER, ...P('task.decide')];

/** New grants per system role (the Owner role holds all permissions already). */
export const WORKFLOW_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: ALL,
  workflow_administrator: [
    ...READ,
    ...P(
      'definition.manage definition.publish rule.manage config.manage request.manage task.reassign delegation.admin delegation.manage audit.read',
    ),
  ],
  factory_manager: [
    ...READ,
    ...APPROVER,
    ...P('task.reassign sod.override exception.manage change.execute request.manage audit.read'),
  ],
  department_manager: [...READ, ...APPROVER],
  supervisor: [...READ, ...APPROVER, ...P('exception.manage')],
  employee: P(
    'request.read request.create exception.read exception.create change.read change.create delegation.manage',
  ),
  read_only: [...READ, ...P('audit.read')],
  inventory_manager: [...READ, ...APPROVER, ...P('exception.manage')],
  maintenance_manager: [...READ, ...APPROVER, ...P('exception.manage')],
  maintenance_planner: [...READ, ...REQUESTER, ...P('exception.manage')],
  quality_manager: [...READ, ...APPROVER, ...P('exception.manage')],
  quality_engineer: [...READ, ...REQUESTER, ...P('exception.manage')],
  quality_inspector: P('request.read request.create exception.read exception.create'),
  procurement_manager: [...READ, ...APPROVER, ...P('exception.manage')],
  buyer: [...READ, ...REQUESTER],
  planner: [...READ, ...REQUESTER, ...P('exception.manage')],
  scheduling_supervisor: [...READ, ...APPROVER, ...P('exception.manage change.execute')],
};

/** The workflow administrator also reads the plants, departments and people it routes to. */
export const WORKFLOW_ROLE_BASE = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.member.read',
  'organization.role.read',
  'organization.document.read',
];

export const workflowPermissions: Migration = {
  id: '0011_workflow_permissions',
  async up(m) {
    for (const [code, description, scope] of WORKFLOW_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const role of WORKFLOW_ROLES) {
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
        [role.code, WORKFLOW_ROLE_BASE],
      );
    }
    for (const [role, permissions] of Object.entries(WORKFLOW_ROLE_GRANTS)) {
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
