/**
 * Role-based access control rules (docs/DEV_SECTIONS/A-platform-core.md §2.2 A5).
 *
 * - System roles are seeded into every organization and are read-only.
 * - Escalation guards: nobody can grant more than they hold, only owners touch
 *   the Owner role, nobody edits their own assignments, and the last owner stays.
 *
 * Framework-free: the application layer loads the facts and calls these checks.
 */
import { Conflict, PermissionDenied } from '@mom/kernel';
import { PRODUCTION_ROLE_GRANTS } from '../migrations/0003-production-permissions';
import { MACHINE_ROLE_GRANTS } from '../migrations/0004-machine-permissions';
import { WORKFORCE_ROLE_GRANTS } from '../migrations/0005-workforce-permissions';
import {
  INVENTORY_ROLE_BASE,
  INVENTORY_ROLE_GRANTS,
  INVENTORY_ROLES,
} from '../migrations/0006-inventory-permissions';
import {
  MAINTENANCE_ROLE_BASE,
  MAINTENANCE_ROLE_EXTRA,
  MAINTENANCE_ROLE_GRANTS,
  MAINTENANCE_ROLES,
} from '../migrations/0007-maintenance-permissions';
import {
  QUALITY_ROLE_BASE,
  QUALITY_ROLE_EXTRA,
  QUALITY_ROLE_GRANTS,
  QUALITY_ROLES,
} from '../migrations/0008-quality-permissions';
import {
  PROCUREMENT_ROLE_BASE,
  PROCUREMENT_ROLE_GRANTS,
  PROCUREMENT_ROLES,
} from '../migrations/0009-procurement-permissions';
import {
  PLANNING_ROLE_BASE,
  PLANNING_ROLE_GRANTS,
  PLANNING_ROLES,
} from '../migrations/0010-planning-permissions';
import {
  WORKFLOW_ROLE_BASE,
  WORKFLOW_ROLE_GRANTS,
  WORKFLOW_ROLES,
} from '../migrations/0011-workflow-permissions';
import { PRODUCTION_CONFIG_ROLE_GRANTS } from '../migrations/0012-production-config-permission';
import {
  COST_PERFORMANCE_ROLE_BASE,
  COST_PERFORMANCE_ROLE_GRANTS,
  COST_PERFORMANCE_ROLES,
} from '../migrations/0013-cost-performance-permissions';

export const OWNER_ROLE = 'owner';

export interface SystemRoleDefinition {
  code: string;
  name: string;
  description: string;
  allPermissions: boolean;
  permissions: readonly string[];
}

const READ = [
  'organization.org.read',
  'organization.site.read',
  'organization.department.read',
  'organization.document.read',
  'product_definition.item.read',
];

/** Every permission in the current catalog except owner-only rights (Owner holds "all"). */
const ADMIN = [
  ...READ,
  'organization.org.update',
  'organization.site.create',
  'organization.site.update',
  'organization.site.change_status',
  'organization.department.create',
  'organization.department.update',
  'organization.department.change_status',
  'organization.member.read',
  'organization.member.invite',
  'organization.member.update',
  'organization.member.remove',
  'organization.role.read',
  'organization.role.manage',
  'organization.role.assign',
  'organization.document.upload',
  'organization.document.archive',
  'organization.audit.read',
  'organization.event.read',
  'product_definition.item.create',
  'product_definition.item.update',
  'product_definition.item.change_status',
  'product_definition.event.read',
  'product_definition.audit.read',
];

/** Module B–K grants (migrations 0003–0013 give existing organizations the same). */
const withProduction = (code: string, permissions: readonly string[]): string[] => [
  ...permissions,
  ...(PRODUCTION_ROLE_GRANTS[code] ?? []),
  ...(MACHINE_ROLE_GRANTS[code] ?? []),
  ...(WORKFORCE_ROLE_GRANTS[code] ?? []),
  ...(INVENTORY_ROLE_GRANTS[code] ?? []),
  ...(MAINTENANCE_ROLE_GRANTS[code] ?? []),
  ...(QUALITY_ROLE_GRANTS[code] ?? []),
  ...(PROCUREMENT_ROLE_GRANTS[code] ?? []),
  ...(PLANNING_ROLE_GRANTS[code] ?? []),
  ...(WORKFLOW_ROLE_GRANTS[code] ?? []),
  ...(PRODUCTION_CONFIG_ROLE_GRANTS[code] ?? []),
  ...(COST_PERFORMANCE_ROLE_GRANTS[code] ?? []),
];

const BASE_ROLES: readonly SystemRoleDefinition[] = [
  {
    code: OWNER_ROLE,
    name: 'Organization Owner',
    description: 'Full control, including permissions added by future modules.',
    allPermissions: true,
    permissions: [],
  },
  {
    code: 'admin',
    name: 'Organization Administrator',
    description: 'Manages the organization, plants, people, roles and documents.',
    allPermissions: false,
    permissions: ADMIN,
  },
  {
    code: 'factory_manager',
    name: 'Factory Manager',
    description: 'Runs one or more plants: plant settings, departments and documents.',
    allPermissions: false,
    permissions: [
      ...READ,
      'organization.site.update',
      'organization.site.change_status',
      'organization.department.create',
      'organization.department.update',
      'organization.department.change_status',
      'organization.member.read',
      'organization.role.read',
      'organization.document.upload',
      'organization.document.archive',
      'organization.audit.read',
    ],
  },
  {
    code: 'department_manager',
    name: 'Department Manager',
    description: 'Maintains departments and their documents.',
    allPermissions: false,
    permissions: [
      ...READ,
      'organization.department.update',
      'organization.member.read',
      'organization.role.read',
      'organization.document.upload',
      'organization.document.archive',
    ],
  },
  {
    code: 'supervisor',
    name: 'Supervisor',
    description: 'Shop-floor supervision; uploads documents.',
    allPermissions: false,
    permissions: [...READ, 'organization.member.read', 'organization.document.upload'],
  },
  {
    code: 'employee',
    name: 'Employee',
    description: 'Day-to-day access to plants, departments and documents.',
    allPermissions: false,
    permissions: READ,
  },
  {
    code: 'read_only',
    name: 'Read-Only User',
    description: 'Can view everything that is not personal, changes nothing.',
    allPermissions: false,
    permissions: [
      ...READ,
      'organization.member.read',
      'organization.role.read',
      'organization.audit.read',
      'product_definition.audit.read',
    ],
  },
  // Module E (migration 0006 creates them in existing organizations).
  ...INVENTORY_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: INVENTORY_ROLE_BASE,
  })),
  // Module F (migration 0007 creates them in existing organizations).
  ...MAINTENANCE_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: [...MAINTENANCE_ROLE_BASE, ...(MAINTENANCE_ROLE_EXTRA[r.code] ?? [])],
  })),
  // Module G (migration 0008 creates them in existing organizations).
  ...QUALITY_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: [...QUALITY_ROLE_BASE, ...(QUALITY_ROLE_EXTRA[r.code] ?? [])],
  })),
  // Module H (migration 0009 creates them in existing organizations).
  ...PROCUREMENT_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: PROCUREMENT_ROLE_BASE,
  })),
  // Module I (migration 0010 creates them in existing organizations).
  ...PLANNING_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: PLANNING_ROLE_BASE,
  })),
  // Module J (migration 0011 creates it in existing organizations).
  ...WORKFLOW_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: WORKFLOW_ROLE_BASE,
  })),
  // Module K (migration 0013 creates them in existing organizations).
  ...COST_PERFORMANCE_ROLES.map((r) => ({
    code: r.code,
    name: r.name,
    description: r.description,
    allPermissions: false,
    permissions: COST_PERFORMANCE_ROLE_BASE,
  })),
];

export const SYSTEM_ROLES: readonly SystemRoleDefinition[] = BASE_ROLES.map((role) => ({
  ...role,
  permissions: withProduction(role.code, role.permissions),
}));

/** The facts about the acting member that escalation checks need. */
export interface ActorAccess {
  memberId: string;
  isOwner: boolean;
  /** Organization-wide permissions (no plant scope). */
  permissions: ReadonlySet<string>;
}

export interface RoleFacts {
  id: string;
  code: string;
  isSystem: boolean;
  allPermissions: boolean;
  permissions: readonly string[];
}

/** You can grant a role only if you hold all of it organization-wide (owners hold everything). */
export function assertCanGrant(actor: ActorAccess, role: RoleFacts): void {
  if (role.code === OWNER_ROLE && !actor.isOwner) {
    throw new PermissionDenied('Only an owner can grant or remove the Owner role', {
      code: 'ESCALATION_DENIED',
    });
  }
  if (actor.isOwner) return;
  if (role.allPermissions) {
    throw new PermissionDenied(`Only an owner can grant ${role.code}`, {
      code: 'ESCALATION_DENIED',
    });
  }
  const missing = role.permissions.filter((p) => !actor.permissions.has(p));
  if (missing.length > 0) {
    throw new PermissionDenied(`You cannot grant role ${role.code}: it has permissions you lack`, {
      code: 'ESCALATION_DENIED',
      details: { missing_permissions: missing },
    });
  }
}

/** Adding permissions to a role: same rule, per permission. */
export function assertCanAddPermissions(actor: ActorAccess, added: readonly string[]): void {
  if (actor.isOwner) return;
  const missing = added.filter((p) => !actor.permissions.has(p));
  if (missing.length > 0) {
    throw new PermissionDenied('You cannot add permissions you do not hold yourself', {
      code: 'ESCALATION_DENIED',
      details: { missing_permissions: missing },
    });
  }
}

export function assertNotSelf(actor: ActorAccess, targetMemberId: string, what: string): void {
  if (actor.memberId === targetMemberId) {
    throw new PermissionDenied(`You cannot change your own ${what}`, { code: 'SELF_MODIFICATION' });
  }
}

/** At least one active owner must remain. */
export function assertOwnersRemain(remainingActiveOwners: number): void {
  if (remainingActiveOwners < 1) {
    throw new Conflict('The organization must keep at least one active owner', {
      code: 'LAST_OWNER',
    });
  }
}
