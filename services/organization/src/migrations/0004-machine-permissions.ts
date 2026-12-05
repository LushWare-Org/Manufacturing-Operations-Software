/**
 * Machine & Asset Management permissions (docs/DEV_SECTIONS/C-machine-asset-management.md §2.4).
 *
 * Adds the catalog entries for machines, locations, sensors and telemetry, and grants
 * them to the system roles of existing organizations. Organizations created later get
 * the same grants from SYSTEM_ROLES (domain/rbac.ts); a unit test keeps them in step.
 * `resources.telemetry.ingest` is granted to no human role: only integration
 * principals built from an API key act with it.
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const MACHINE_PERMISSIONS: [string, string, Scope][] = [
  [
    'resources.machine.read',
    'View machines, status, utilization, availability and history',
    'site',
  ],
  ['resources.machine.create', 'Register machines', 'site'],
  ['resources.machine.update', 'Edit machines, workstation assignments and meters', 'site'],
  [
    'resources.machine.lifecycle',
    'Commission, activate, decommission, retire and dispose machines',
    'site',
  ],
  ['resources.machine.relocate', 'Move machines between locations', 'site'],
  ['resources.machine.set_status', 'Change the operational status of machines', 'site'],
  [
    'resources.machine.correct_status',
    'Assign downtime reasons and reclassify status history',
    'site',
  ],
  ['resources.machine.schedule', 'Reserve machines and plan unavailability', 'site'],
  ['resources.machine.record_reading', 'Record meter readings', 'site'],
  ['resources.machine.correct_reading', 'Reset, replace and correct meter readings', 'site'],
  [
    'resources.machine.record_event',
    'Record maintenance, inspection and other history events',
    'site',
  ],
  ['resources.machine_spec.manage', 'Maintain machine specifications', 'site'],
  ['resources.machine_capability.manage', 'Maintain machine capabilities and limits', 'site'],
  ['resources.asset_location.read', 'View asset locations', 'site'],
  ['resources.asset_location.manage', 'Create and edit asset locations', 'site'],
  [
    'resources.machine_catalog.manage',
    'Maintain machine categories, manufacturers, downtime reasons and definitions',
    'org',
  ],
  ['resources.sensor.read', 'View sensors and thresholds', 'site'],
  ['resources.sensor.manage', 'Register, install and configure sensors and thresholds', 'site'],
  ['resources.telemetry.read', 'View sensor readings and threshold violations', 'site'],
  ['resources.integration.manage', 'Manage sensor integrations and their API keys', 'site'],
  ['resources.telemetry.ingest', 'Send telemetry (integration API keys only)', 'site'],
];

const READ = [
  'resources.machine.read',
  'resources.asset_location.read',
  'resources.sensor.read',
  'resources.telemetry.read',
];
const ENGINEERING = [
  'resources.machine.create',
  'resources.machine.update',
  'resources.machine.lifecycle',
  'resources.machine_spec.manage',
  'resources.machine_capability.manage',
  'resources.asset_location.manage',
  'resources.machine_catalog.manage',
  'resources.sensor.manage',
  'resources.integration.manage',
];
const SUPERVISION = [
  'resources.machine.relocate',
  'resources.machine.correct_status',
  'resources.machine.schedule',
  'resources.machine.correct_reading',
  'resources.machine.record_event',
];
const OPERATION = ['resources.machine.set_status', 'resources.machine.record_reading'];

/** New grants per system role (the Owner role holds all permissions already). */
export const MACHINE_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: [...READ, ...ENGINEERING, ...SUPERVISION, ...OPERATION],
  factory_manager: [...READ, ...ENGINEERING, ...SUPERVISION, ...OPERATION],
  department_manager: READ,
  supervisor: [...READ, ...SUPERVISION, ...OPERATION],
  employee: [...READ, ...OPERATION],
  read_only: READ,
};

export const machinePermissions: Migration = {
  id: '0004_machine_permissions',
  async up(m) {
    for (const [code, description, scope] of MACHINE_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const [role, permissions] of Object.entries(MACHINE_ROLE_GRANTS)) {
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
