/**
 * Members, role assignments and invitations.
 *
 * Guard rails (also covered by RLS where the database can express them):
 *  - you cannot change your own roles or status;
 *  - you cannot grant or take away a role holding permissions you lack;
 *  - only an owner can touch the Owner role or another owner;
 *  - the organization always keeps at least one active owner;
 *  - an invitation can only be answered by the user with the invited, verified email.
 */
import { z } from 'zod';
import { CreateInvitationBody, SetMemberRolesBody } from '@mom/contracts';
import { Conflict, NotFound, PermissionDenied, ValidationFailed } from '@mom/kernel';
import { defineCommand, type CommandContext } from '@mom/service-kit';
import { Invitation } from '../domain/invitation';
import { Member } from '../domain/member';
import {
  assertCanGrant,
  assertNotSelf,
  assertOwnersRemain,
  OWNER_ROLE,
  type ActorAccess,
  type RoleFacts,
} from '../domain/rbac';
import {
  assignmentKey,
  InvitationRepository,
  loadActorAccess,
  MemberRepository,
  NotificationRepository,
  ProfileRepository,
  RoleRepository,
  type Assignment,
} from '../infrastructure/access.repository';
import { OrganizationRepository, SiteRepository } from '../infrastructure/repositories';
import { invitationView, memberView } from './views';

async function roleFacts(ctx: CommandContext, ids: string[]): Promise<Map<string, RoleFacts>> {
  const facts = await new RoleRepository(ctx.tx).facts([...new Set(ids)]);
  for (const id of ids) {
    if (!facts.has(id))
      throw new NotFound('Role not found', { code: 'ROLE_NOT_FOUND', details: { role_id: id } });
  }
  return facts;
}

async function checkSites(ctx: CommandContext, siteIds: (string | null)[]): Promise<void> {
  const sites = new SiteRepository(ctx.tx);
  for (const id of new Set(siteIds)) {
    if (id && !(await sites.exists(id))) {
      throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND', details: { site_id: id } });
    }
  }
}

function ownerIsOrgWide(role: RoleFacts, siteId: string | null): void {
  if (role.code === OWNER_ROLE && siteId !== null) {
    throw new ValidationFailed('The Owner role is always organization-wide', {
      violations: [
        {
          field: 'site_id',
          message: 'Owners cannot be limited to a plant',
          code: 'OWNER_ORG_WIDE',
        },
      ],
    });
  }
}

async function holdsOwner(members: MemberRepository, memberId: string): Promise<boolean> {
  const assignments = (await members.assignments([memberId])).get(memberId) ?? [];
  return assignments.some((a) => a.role_code === OWNER_ROLE && a.site_id === null);
}

/**
 * Only owners act on owners; and when an owner stops being an active owner
 * (suspended, removed, role taken away) another active owner must remain.
 */
async function guardOwner(
  actor: ActorAccess,
  members: MemberRepository,
  target: Member,
  options: { leaving: boolean },
): Promise<void> {
  if (!(await holdsOwner(members, target.id))) return;
  if (!actor.isOwner) {
    throw new PermissionDenied('Only an owner can change another owner', {
      code: 'ESCALATION_DENIED',
    });
  }
  if (options.leaving && target.status === 'active') {
    assertOwnersRemain((await members.activeOwnerIds()).filter((id) => id !== target.id).length);
  }
}

// -- members -----------------------------------------------------------------------------------

export const SetMemberRoles = defineCommand({
  type: 'organization.SetMemberRoles.v1',
  permission: 'organization.role.assign',
  schema: z.object({ member_id: z.uuid(), body: SetMemberRolesBody }),
  async handle(cmd, ctx) {
    const members = new MemberRepository(ctx.tx, ctx.tenantId);
    const actor = await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId);
    assertNotSelf(actor, cmd.member_id, 'roles');
    const member = await members.get(cmd.member_id, { forUpdate: true });
    ctx.requireVersion(member);
    if (member.status === 'removed') {
      throw new Conflict('The member was removed', { code: 'MEMBER_REMOVED' });
    }

    const desired = new Map<string, Assignment>();
    for (const a of cmd.body.assignments) {
      const assignment = { roleId: a.role_id, siteId: a.site_id ?? null };
      desired.set(assignmentKey(assignment), assignment);
    }
    const current = new Map<string, Assignment>();
    for (const a of (await members.assignments([member.id])).get(member.id) ?? []) {
      const assignment = { roleId: a.role_id, siteId: a.site_id };
      current.set(assignmentKey(assignment), assignment);
    }
    const added = [...desired].filter(([k]) => !current.has(k)).map(([, a]) => a);
    const removed = [...current].filter(([k]) => !desired.has(k)).map(([, a]) => a);

    const facts = await roleFacts(
      ctx,
      [...added, ...removed].map((a) => a.roleId),
    );
    await checkSites(
      ctx,
      added.map((a) => a.siteId),
    );
    for (const a of [...added, ...removed]) {
      const role = facts.get(a.roleId)!;
      ownerIsOrgWide(role, a.siteId);
      assertCanGrant(actor, role);
    }
    if (removed.some((a) => facts.get(a.roleId)!.code === OWNER_ROLE && a.siteId === null)) {
      await guardOwner(actor, members, member, { leaving: true });
    }

    if (added.length > 0 || removed.length > 0) {
      await members.removeAssignments(member.id, removed);
      await members.addAssignments(member.id, added, ctx.now, ctx.principal.id);
      const wire = (list: Assignment[]) =>
        list.map((a) => ({ role_id: a.roleId, site_id: a.siteId }));
      member.rolesChanged(wire(added), wire(removed), ctx.now, ctx.principal.id);
      await members.save(member);
      await members.publishAccess(member, ctx.now);
      ctx.track(member);
      await new NotificationRepository(ctx.tx).add(
        ctx.tenantId,
        [
          {
            recipientUserId: member.userId,
            type: 'member.roles_changed',
            title: 'Your roles were changed',
            resourceType: 'Member',
            resourceId: member.id,
          },
        ],
        ctx.now,
      );
    }
    ctx.audit({
      resourceType: 'Member',
      resourceId: member.id,
      changes: {
        roles: {
          from: [...current.values()].map((a) => ({ role_id: a.roleId, site_id: a.siteId })),
          to: [...desired.values()].map((a) => ({ role_id: a.roleId, site_id: a.siteId })),
        },
      },
    });
    return memberView(await members.getWithProfile(member.id));
  },
});

export const ChangeMemberStatus = defineCommand({
  type: 'organization.ChangeMemberStatus.v1',
  permission: 'organization.member.update',
  schema: z.strictObject({
    member_id: z.uuid(),
    action: z.enum(['suspend', 'reactivate']),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const members = new MemberRepository(ctx.tx, ctx.tenantId);
    const actor = await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId);
    assertNotSelf(actor, cmd.member_id, 'membership status');
    const member = await members.get(cmd.member_id, { forUpdate: true });
    ctx.requireVersion(member);
    await guardOwner(actor, members, member, { leaving: cmd.action === 'suspend' });
    const before = member.status;
    member.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason, ctx.principal.id);
    await members.save(member);
    await members.publishAccess(member, ctx.now);
    ctx.track(member);
    ctx.audit({
      resourceType: 'Member',
      resourceId: member.id,
      changes: { status: { from: before, to: member.status } },
    });
    return memberView(await members.getWithProfile(member.id));
  },
});

export const RemoveMember = defineCommand({
  type: 'organization.RemoveMember.v1',
  permission: 'organization.member.remove',
  schema: z.strictObject({ member_id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle(cmd, ctx) {
    const members = new MemberRepository(ctx.tx, ctx.tenantId);
    const actor = await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId);
    assertNotSelf(actor, cmd.member_id, 'membership');
    const member = await members.get(cmd.member_id, { forUpdate: true });
    ctx.requireVersion(member);
    await guardOwner(actor, members, member, { leaving: true });
    const before = member.status;
    member.apply('remove', ctx.now, cmd.reason ?? ctx.meta.reason, ctx.principal.id);
    await members.removeAllAssignments(member.id);
    await members.save(member);
    await members.publishAccess(member, ctx.now);
    ctx.track(member);
    ctx.audit({
      resourceType: 'Member',
      resourceId: member.id,
      changes: { status: { from: before, to: member.status } },
    });
    return { id: member.id, status: member.status };
  },
});

// -- invitations -------------------------------------------------------------------------------

export const CreateInvitation = defineCommand({
  type: 'organization.CreateInvitation.v1',
  permission: 'organization.member.invite',
  schema: CreateInvitationBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const email = cmd.email.trim().toLowerCase();
    const siteId = cmd.site_id ?? null;
    const actor = await loadActorAccess(ctx.tx, ctx.principal, ctx.tenantId);
    const role = (await roleFacts(ctx, [cmd.role_id])).get(cmd.role_id)!;
    ownerIsOrgWide(role, siteId);
    assertCanGrant(actor, role);
    await checkSites(ctx, [siteId]);

    const existing = await new MemberRepository(ctx.tx, ctx.tenantId).findByEmail(email);
    if (existing && existing.status !== 'removed') {
      throw new Conflict('This person is already a member', { code: 'ALREADY_MEMBER' });
    }
    const invitations = new InvitationRepository(ctx.tx, ctx.tenantId);
    const pending = await invitations.findPending(email);
    if (pending) {
      if (!pending.isExpired(ctx.now)) {
        throw new Conflict('An invitation to this email is already pending', {
          code: 'INVITATION_PENDING',
          details: { invitation_id: pending.id },
        });
      }
      pending.expire(ctx.now);
      await invitations.save(pending);
      ctx.track(pending);
    }

    const invitation = Invitation.create({
      tenantId: ctx.tenantId,
      email,
      roleId: role.id,
      siteId,
      message: cmd.message,
      invitedBy: ctx.principal.id,
      now: ctx.now,
    });
    await invitations.save(invitation);
    ctx.track(invitation);
    ctx.audit({ resourceType: 'Invitation', resourceId: invitation.id });
    const org = await new OrganizationRepository(ctx.tx).get(ctx.tenantId);
    return invitationView(invitation, {
      organizationName: org.profile.name,
      roleName: (await new RoleRepository(ctx.tx).get(role.id)).name,
      invitedByName: ctx.principal.displayName,
    });
  },
});

export const RevokeInvitation = defineCommand({
  type: 'organization.RevokeInvitation.v1',
  permission: 'organization.member.invite',
  schema: z.strictObject({ invitation_id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle(cmd, ctx) {
    const invitations = new InvitationRepository(ctx.tx, ctx.tenantId);
    const invitation = await invitations.get(cmd.invitation_id, { forUpdate: true });
    ctx.requireVersion(invitation);
    invitation.revoke(ctx.now, ctx.principal.id, cmd.reason ?? ctx.meta.reason);
    await invitations.save(invitation);
    ctx.track(invitation);
    return invitationView(invitation, {});
  },
});

/**
 * The invitee accepts or declines. Runs in the invitation's organization (the
 * caller is not a member yet), found by the controller from an invitation the
 * caller can see. The email binding is the authorization.
 */
export const RespondToInvitation = defineCommand({
  type: 'organization.RespondToInvitation.v1',
  permission: null,
  schema: z.strictObject({
    organization_id: z.uuid(),
    invitation_id: z.uuid(),
    answer: z.enum(['accept', 'decline']),
  }),
  tenantId: (cmd) => cmd.organization_id,
  async handle(cmd, ctx) {
    const userId = ctx.principal.id;
    await new ProfileRepository(ctx.tx).ensure(ctx.principal, ctx.now);
    const invitations = new InvitationRepository(ctx.tx, ctx.tenantId);
    const invitation = await invitations.get(cmd.invitation_id, { forUpdate: true });
    // Validates email, status and expiry; the row is written last because the
    // membership RLS policies require the invitation to still be pending.
    invitation.respond(cmd.answer, { userId, email: ctx.principal.email }, ctx.now);

    let memberId: string | null = null;
    if (cmd.answer === 'accept') {
      const members = new MemberRepository(ctx.tx, ctx.tenantId);
      let member = await members.findByUser(userId, { forUpdate: true });
      if (member && member.status !== 'removed') {
        throw new Conflict('You are already a member of this organization', {
          code: 'ALREADY_MEMBER',
        });
      }
      if (member) member.rejoin(invitation.invitedBy, ctx.now);
      else {
        member = Member.join({
          tenantId: ctx.tenantId,
          userId,
          invitedBy: invitation.invitedBy,
          now: ctx.now,
          via: 'invitation',
        });
      }
      await members.save(member);
      await members.addAssignments(
        member.id,
        [{ roleId: invitation.roleId, siteId: invitation.siteId }],
        ctx.now,
        invitation.invitedBy,
      );
      await members.publishAccess(member, ctx.now);
      ctx.track(member);
      memberId = member.id;
    }
    await invitations.save(invitation);
    ctx.track(invitation);
    await new NotificationRepository(ctx.tx).add(
      ctx.tenantId,
      [
        {
          recipientUserId: invitation.invitedBy,
          type: `invitation.${invitation.status}`,
          title: `${ctx.principal.displayName} ${invitation.status} your invitation`,
          resourceType: memberId ? 'Member' : 'Invitation',
          resourceId: memberId ?? invitation.id,
        },
      ],
      ctx.now,
    );
    ctx.audit({
      resourceType: 'Invitation',
      resourceId: invitation.id,
      changes: { status: { from: 'pending', to: invitation.status } },
    });
    return {
      organization_id: ctx.tenantId,
      invitation_id: invitation.id,
      status: invitation.status,
      member_id: memberId,
    };
  },
});

export const MEMBER_COMMANDS = [
  SetMemberRoles,
  ChangeMemberStatus,
  RemoveMember,
  CreateInvitation,
  RevokeInvitation,
  RespondToInvitation,
];
