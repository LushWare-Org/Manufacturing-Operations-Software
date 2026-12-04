/**
 * Custom roles. System roles are read-only. Nobody can put a permission into a
 * role that they do not hold themselves organization-wide (owners excepted).
 */
import { z } from 'zod';
import { CreateRoleBody, SetRolePermissionsBody, UpdateRoleBody } from '@mom/contracts';
import { Conflict } from '@mom/kernel';
import { defineCommand, diffSnapshots } from '@mom/service-kit';
import { assertCanAddPermissions } from '../domain/rbac';
import { Role } from '../domain/role';
import { loadActorAccess, RoleRepository } from '../infrastructure/access.repository';
import { roleView } from './views';

export const CreateRole = defineCommand({
  type: 'organization.CreateRole.v1',
  permission: 'organization.role.manage',
  schema: CreateRoleBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new RoleRepository(ctx.tx);
    const actor = await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId);
    assertCanAddPermissions(actor, cmd.permissions);
    const role = Role.create({
      tenantId: ctx.tenantId,
      code: cmd.code,
      name: cmd.name,
      description: cmd.description,
      permissions: cmd.permissions,
      catalog: await repo.catalogCodes(),
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.findByCode(role.code)) {
      throw new Conflict(`Role code ${role.code} already exists`, { code: 'ROLE_CODE_EXISTS' });
    }
    await repo.save(role);
    ctx.track(role);
    return roleView(role);
  },
});

export const UpdateRole = defineCommand({
  type: 'organization.UpdateRole.v1',
  permission: 'organization.role.manage',
  schema: z.object({ role_id: z.uuid(), changes: UpdateRoleBody }),
  async handle(cmd, ctx) {
    const repo = new RoleRepository(ctx.tx);
    const role = await repo.get(cmd.role_id, { forUpdate: true });
    ctx.requireVersion(role);
    const before = role.snapshot();
    if (role.update(cmd.changes, ctx.now, ctx.principal.id)) {
      await repo.save(role);
      ctx.track(role);
    }
    ctx.audit({
      resourceType: 'Role',
      resourceId: role.id,
      changes: diffSnapshots(before, role.snapshot()),
    });
    return roleView(role, await repo.assignmentCount(role.id));
  },
});

export const SetRolePermissions = defineCommand({
  type: 'organization.SetRolePermissions.v1',
  permission: 'organization.role.manage',
  schema: z.object({ role_id: z.uuid(), body: SetRolePermissionsBody }),
  async handle(cmd, ctx) {
    const repo = new RoleRepository(ctx.tx);
    const role = await repo.get(cmd.role_id, { forUpdate: true });
    ctx.requireVersion(role);
    const before = role.snapshot();
    const current = new Set(role.permissions);
    assertCanAddPermissions(
      await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId),
      cmd.body.permissions.filter((p) => !current.has(p)),
    );
    const { added, removed } = role.setPermissions(
      cmd.body.permissions,
      await repo.catalogCodes(),
      ctx.now,
      ctx.principal.id,
    );
    if (added.length > 0 || removed.length > 0) {
      await repo.save(role);
      ctx.track(role);
    }
    ctx.audit({
      resourceType: 'Role',
      resourceId: role.id,
      changes: diffSnapshots(before, role.snapshot()),
    });
    return roleView(role, await repo.assignmentCount(role.id));
  },
});

export const DeleteRole = defineCommand({
  type: 'organization.DeleteRole.v1',
  permission: 'organization.role.manage',
  schema: z.strictObject({ role_id: z.uuid() }),
  async handle(cmd, ctx) {
    const repo = new RoleRepository(ctx.tx);
    const role = await repo.get(cmd.role_id, { forUpdate: true });
    ctx.requireVersion(role);
    role.markDeleted(ctx.now);
    const assigned = await repo.assignmentCount(role.id);
    const invited = await repo.pendingInvitationCount(role.id);
    if (assigned > 0 || invited > 0) {
      throw new Conflict('The role is still in use', {
        code: 'ROLE_IN_USE',
        details: { assignments: assigned, pending_invitations: invited },
      });
    }
    await repo.delete(role);
    ctx.track(role);
    ctx.audit({
      resourceType: 'Role',
      resourceId: role.id,
      changes: { code: { from: role.code, to: null } },
    });
    return { id: role.id, deleted: true };
  },
});

export const ROLE_COMMANDS = [CreateRole, UpdateRole, SetRolePermissions, DeleteRole];
