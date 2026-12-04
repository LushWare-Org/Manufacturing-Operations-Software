/**
 * Roles: a named set of permissions inside one organization. System roles are
 * seeded at organization creation and are read-only (clone them to customise).
 */
import { ROLE_CODE_REGEX } from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  PermissionDenied,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
} from '@mom/kernel';
import { clean, type Snapshot } from './common';
import type { SystemRoleDefinition } from './rbac';

const META: AggregateMeta = {
  aggregateType: 'Role',
  eventPrefix: 'mom.organization.role',
  publishesState: false,
};

export interface RoleState {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  allPermissions: boolean;
  permissions: string[];
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class Role extends AggregateRoot {
  readonly meta = META;
  readonly code: string;
  name: string;
  description: string | null;
  readonly isSystem: boolean;
  readonly allPermissions: boolean;
  permissions: string[];
  /** Permissions as loaded (the repository diffs against them). */
  readonly persistedPermissions: ReadonlySet<string>;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: RoleState) {
    super(s.id, s.tenantId, s.version);
    this.code = s.code;
    this.name = s.name;
    this.description = s.description;
    this.isSystem = s.isSystem;
    this.allPermissions = s.allPermissions;
    this.permissions = [...new Set(s.permissions)].sort();
    this.persistedPermissions = new Set(this.permissions);
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(state: RoleState): Role {
    return new Role(state);
  }

  static seedSystem(
    tenantId: string,
    def: SystemRoleDefinition,
    now: Date,
    actorId: string | null,
  ) {
    const role = new Role({
      id: uuid7(),
      tenantId,
      code: def.code,
      name: def.name,
      description: def.description,
      isSystem: true,
      allPermissions: def.allPermissions,
      permissions: [...def.permissions],
      version: 1,
      createdAt: now,
      updatedAt: now,
      createdBy: actorId,
      updatedBy: actorId,
    });
    role.markNew();
    return role;
  }

  static create(input: {
    tenantId: string;
    code: string;
    name: string;
    description?: string | null;
    permissions: string[];
    catalog: ReadonlySet<string>;
    now: Date;
    actorId: string;
  }): Role {
    const code = input.code.trim().toLowerCase();
    const name = input.name.trim();
    const errors = new ErrorCollector();
    if (!ROLE_CODE_REGEX.test(code)) {
      errors.add('code', '2-50 chars: a-z, 0-9, _ (starts with a letter)', 'INVALID_CODE');
    }
    if (!name) errors.add('name', 'Name is required', 'REQUIRED');
    checkPermissions(input.permissions, input.catalog, errors);
    errors.throwIfAny('Invalid role');
    const role = new Role({
      id: uuid7(),
      tenantId: input.tenantId,
      code,
      name,
      description: clean(input.description),
      isSystem: false,
      allPermissions: false,
      permissions: input.permissions,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    role.markNew();
    role.recordEvent('created', input.now, {
      role_id: role.id,
      code,
      name,
      permissions: role.permissions,
    });
    return role;
  }

  private assertEditable(): void {
    if (this.isSystem) {
      throw new PermissionDenied('System roles are read-only; create a custom role instead', {
        code: 'SYSTEM_ROLE_READ_ONLY',
      });
    }
  }

  snapshot(): Snapshot {
    return { name: this.name, description: this.description, permissions: this.permissions };
  }

  update(changes: { name?: string; description?: string | null }, now: Date, actorId: string) {
    this.assertEditable();
    const before = JSON.stringify(this.snapshot());
    if (changes.name !== undefined) {
      const name = changes.name.trim();
      if (!name) {
        throw new ValidationFailed('Invalid role', {
          violations: [{ field: 'name', message: 'Name is required', code: 'REQUIRED' }],
        });
      }
      this.name = name;
    }
    if (changes.description !== undefined) this.description = clean(changes.description);
    if (JSON.stringify(this.snapshot()) === before) return false;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('updated', now, { role_id: this.id, code: this.code, name: this.name });
    return true;
  }

  /** Replace the permission set. Returns what was added and removed. */
  setPermissions(
    permissions: string[],
    catalog: ReadonlySet<string>,
    now: Date,
    actorId: string,
  ): { added: string[]; removed: string[] } {
    this.assertEditable();
    const errors = new ErrorCollector();
    checkPermissions(permissions, catalog, errors);
    errors.throwIfAny('Invalid permissions');
    const next = [...new Set(permissions)].sort();
    const current = new Set(this.permissions);
    const added = next.filter((p) => !current.has(p));
    const removed = this.permissions.filter((p) => !next.includes(p));
    if (added.length === 0 && removed.length === 0) return { added, removed };
    this.permissions = next;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('permissions_changed', now, {
      role_id: this.id,
      code: this.code,
      added,
      removed,
    });
    return { added, removed };
  }

  markDeleted(now: Date): void {
    this.assertEditable();
    this.recordEvent('deleted', now, { role_id: this.id, code: this.code });
  }
}

function checkPermissions(
  permissions: string[],
  catalog: ReadonlySet<string>,
  errors: ErrorCollector,
): void {
  const unknown = permissions.filter((p) => !catalog.has(p));
  if (unknown.length > 0) {
    errors.add('permissions', `Unknown permissions: ${unknown.join(', ')}`, 'UNKNOWN_PERMISSION');
  }
}
