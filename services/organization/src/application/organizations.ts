/** Organization commands: self-service creation and profile/settings updates. */
import { z } from 'zod';
import { CreateOrganizationBody, UpdateOrganizationBody } from '@mom/contracts';
import { Conflict, NotFound, ValidationFailed } from '@mom/kernel';
import { defineCommand, diffSnapshots, nameUuid } from '@mom/service-kit';
import { paths } from '../domain/files';
import { Member } from '../domain/member';
import { Organization } from '../domain/organization';
import { OWNER_ROLE, SYSTEM_ROLES } from '../domain/rbac';
import { Role } from '../domain/role';
import {
  MemberRepository,
  ProfileRepository,
  RoleRepository,
} from '../infrastructure/access.repository';
import { OrganizationRepository } from '../infrastructure/repositories';
import type { FileStorage } from '../infrastructure/storage';
import { organizationView } from './views';

export interface CommandDeps {
  storage: FileStorage;
  buckets: { documents: string; images: string };
}

/**
 * Any signed-in user can create an organization and becomes its owner. The new
 * organization's id is derived from the user and the Idempotency-Key, so a retry
 * targets the same organization and replays instead of creating a second one.
 */
export const CreateOrganization = defineCommand({
  type: 'organization.CreateOrganization.v1',
  permission: null,
  schema: CreateOrganizationBody,
  successStatus: 201,
  tenantId: (_payload, principal, meta) =>
    nameUuid(`organization:${principal.id}:${meta.idempotencyKey ?? meta.commandId}`),
  async handle(cmd, ctx) {
    const actor = ctx.principal.id;
    await new ProfileRepository(ctx.tx).ensure(ctx.principal, ctx.now);

    const org = Organization.create({ id: ctx.tenantId, body: cmd, now: ctx.now, actorId: actor });
    if (!(await new OrganizationRepository(ctx.tx).insert(org))) {
      throw new Conflict(`Organization code ${org.code} is already taken`, {
        code: 'ORGANIZATION_CODE_EXISTS',
        violations: [
          {
            field: 'code',
            message: 'This code is already taken',
            code: 'ORGANIZATION_CODE_EXISTS',
          },
        ],
      });
    }

    // Seed the system roles, then make the creator the owner (allowed by the
    // in_org_bootstrap() RLS rule only inside this very transaction).
    const roles = new RoleRepository(ctx.tx);
    let owner: Role | null = null;
    for (const def of SYSTEM_ROLES) {
      const role = Role.seedSystem(org.id, def, ctx.now, actor);
      await roles.save(role);
      if (def.code === OWNER_ROLE) owner = role;
    }
    const members = new MemberRepository(ctx.tx, org.id);
    const member = Member.join({
      tenantId: org.id,
      userId: actor,
      invitedBy: null,
      now: ctx.now,
      via: 'creation',
    });
    await members.save(member);
    await members.addAssignments(member.id, [{ roleId: owner!.id, siteId: null }], ctx.now, actor);
    await members.publishAccess(member, ctx.now);

    ctx.track(org);
    ctx.track(member);
    ctx.audit({ resourceType: 'Tenant', resourceId: org.id });
    return organizationView(org);
  },
});

export function organizationCommands(deps: CommandDeps) {
  const UpdateOrganization = defineCommand({
    type: 'organization.UpdateOrganization.v1',
    permission: 'organization.org.update',
    schema: z.object({ organization_id: z.uuid(), changes: UpdateOrganizationBody }),
    async handle(cmd, ctx) {
      if (cmd.organization_id !== ctx.tenantId) {
        throw new NotFound('Organization not found', { code: 'ORGANIZATION_NOT_FOUND' });
      }
      const logo = cmd.changes.logo_path;
      if (logo) {
        if (!paths.isOrganizationLogo(ctx.tenantId, logo)) {
          throw new ValidationFailed('Invalid logo path', {
            violations: [
              { field: 'logo_path', message: 'Upload the logo first', code: 'INVALID_PATH' },
            ],
          });
        }
        if (!(await deps.storage.stat(deps.buckets.images, logo))) {
          throw new ValidationFailed('The logo was not uploaded', { code: 'UPLOAD_NOT_FOUND' });
        }
      }
      const repo = new OrganizationRepository(ctx.tx);
      const org = await repo.get(ctx.tenantId, { forUpdate: true });
      ctx.requireVersion(org);
      const before = org.snapshot();
      if (org.update(cmd.changes, ctx.now, ctx.principal.id)) {
        await repo.save(org);
        ctx.track(org);
      }
      ctx.audit({
        resourceType: 'Tenant',
        resourceId: org.id,
        changes: diffSnapshots(before, org.snapshot()),
      });
      return organizationView(org);
    },
  });
  return { UpdateOrganization };
}
