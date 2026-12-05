/**
 * Workforce Management permissions (docs/DEV_SECTIONS/D-workforce-management.md §2.4).
 *
 * Adds the catalog entries for employees, skills, certifications, shifts, working time,
 * availability, assignments and attendance, and grants them to the system roles of existing
 * organizations. Organizations created later get the same grants from SYSTEM_ROLES
 * (domain/rbac.ts); a unit test keeps them in step. `workforce.attendance.ingest` is granted
 * to no human role: only integration principals built from an API key act with it.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const WORKFORCE_PERMISSIONS: [string, string, Scope][] = [
  [
    'workforce.employee.read',
    'View the employee directory: work contact, plants, job and status',
    'site',
  ],
  [
    'workforce.employee.read_private',
    'View private employee data: personal and emergency contacts, identifiers, birth date',
    'site',
  ],
  ['workforce.employee.create', 'Register employees', 'site'],
  [
    'workforce.employee.update',
    'Edit employees, plant memberships, user links and identifiers',
    'site',
  ],
  [
    'workforce.employee.lifecycle',
    'Activate, deactivate, terminate, rehire and archive employees',
    'site',
  ],
  ['workforce.employment_history.read', 'View employment history and change logs', 'site'],
  [
    'workforce.catalog.manage',
    'Maintain job titles, employee categories, skills, proficiency scales and certification types',
    'org',
  ],
  ['workforce.skill.read', 'View skills, the skill matrix and qualification status', 'site'],
  ['workforce.skill.assess', 'Record skill assessments and revoke skills', 'site'],
  ['workforce.certification.read', 'View employee certifications', 'site'],
  ['workforce.certification.manage', 'Record, renew and revoke certifications', 'site'],
  ['workforce.certification.verify', 'Verify or reject certifications', 'site'],
  ['workforce.requirement.manage', 'Maintain workforce qualification requirements', 'site'],
  ['workforce.shift.read', 'View shifts, patterns and rosters', 'site'],
  [
    'workforce.shift.manage',
    'Maintain shifts, breaks and patterns; generate shift instances',
    'site',
  ],
  ['workforce.shift.assign', 'Assign employees to shifts and patterns', 'site'],
  ['workforce.working_time.read', 'View working hours and adjustments', 'site'],
  ['workforce.working_time.adjust', 'Request working-time adjustments', 'site'],
  ['workforce.working_time.approve', 'Approve working time and decide adjustments', 'site'],
  ['workforce.availability.read', 'View workforce availability', 'site'],
  ['workforce.availability.manage', 'Record leave, absence and other unavailability', 'site'],
  ['workforce.availability.approve', 'Approve or reject unavailability requests', 'site'],
  ['workforce.assignment.manage', 'Assign employees to workstations', 'site'],
  ['workforce.task_assignment.read', 'View production task assignments and labour time', 'site'],
  ['workforce.task_assignment.create', 'Assign employees to work orders and tasks', 'site'],
  [
    'workforce.task_assignment.update',
    'Reschedule, reassign, start and stop task assignments',
    'site',
  ],
  ['workforce.task_assignment.cancel', 'Cancel task assignments', 'site'],
  [
    'workforce.task_assignment.override',
    'Assign employees who do not meet the qualification requirements (with a reason)',
    'site',
  ],
  ['workforce.attendance.read', 'View attendance records, events and exceptions', 'site'],
  ['workforce.attendance.record', 'Record attendance events for others', 'site'],
  ['workforce.attendance.correct', 'Correct attendance and re-run reconciliation', 'site'],
  [
    'workforce.attendance.integration',
    'Manage attendance devices, integrations and API keys',
    'site',
  ],
  ['workforce.attendance.ingest', 'Send attendance events (integration API keys only)', 'site'],
  ['workforce.event.read', 'View workforce domain events', 'org'],
  ['workforce.audit.read', 'View the workforce audit log', 'org'],
];

const READ = [
  'workforce.employee.read',
  'workforce.skill.read',
  'workforce.certification.read',
  'workforce.shift.read',
  'workforce.task_assignment.read',
];
const MANAGEMENT = [
  ...READ,
  'workforce.employee.read_private',
  'workforce.employee.create',
  'workforce.employee.update',
  'workforce.employee.lifecycle',
  'workforce.employment_history.read',
  'workforce.catalog.manage',
  'workforce.skill.assess',
  'workforce.certification.manage',
  'workforce.certification.verify',
  'workforce.requirement.manage',
  'workforce.shift.manage',
  'workforce.shift.assign',
  'workforce.working_time.read',
  'workforce.working_time.adjust',
  'workforce.working_time.approve',
  'workforce.availability.read',
  'workforce.availability.manage',
  'workforce.availability.approve',
  'workforce.assignment.manage',
  'workforce.task_assignment.create',
  'workforce.task_assignment.update',
  'workforce.task_assignment.cancel',
  'workforce.task_assignment.override',
  'workforce.attendance.read',
  'workforce.attendance.record',
  'workforce.attendance.correct',
  'workforce.attendance.integration',
  'workforce.audit.read',
];

/** New grants per system role (the Owner role holds all permissions already). */
export const WORKFORCE_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [...MANAGEMENT, 'workforce.event.read'],
  factory_manager: MANAGEMENT,
  department_manager: [
    ...READ,
    'workforce.employment_history.read',
    'workforce.working_time.read',
    'workforce.working_time.approve',
    'workforce.availability.read',
    'workforce.availability.manage',
    'workforce.availability.approve',
    'workforce.attendance.read',
  ],
  supervisor: [
    ...READ,
    'workforce.skill.assess',
    'workforce.certification.manage',
    'workforce.shift.assign',
    'workforce.working_time.read',
    'workforce.working_time.adjust',
    'workforce.availability.read',
    'workforce.availability.manage',
    'workforce.assignment.manage',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'workforce.task_assignment.cancel',
    'workforce.attendance.read',
    'workforce.attendance.record',
    'workforce.attendance.correct',
  ],
  employee: READ,
  read_only: [...READ, 'workforce.availability.read', 'workforce.audit.read'],
};

export const workforcePermissions: Migration = {
  id: '0005_workforce_permissions',
  async up(m) {
    for (const [code, description, scope] of WORKFORCE_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const [role, permissions] of Object.entries(WORKFORCE_ROLE_GRANTS)) {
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
