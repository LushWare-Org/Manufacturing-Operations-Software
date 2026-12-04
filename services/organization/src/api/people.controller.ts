/** Members, invitations, roles and the permission catalog. */
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateInvitationBody,
  CreateRoleBody,
  Invitation as InvitationResource,
  InvitationStatus,
  Member as MemberResource,
  MemberStatus,
  Permission,
  Role as RoleResource,
  SetMemberRolesBody,
  SetRolePermissionsBody,
  StatusActionBody,
  UpdateRoleBody,
} from '@mom/contracts';
import { NotFound, type Clock } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  requirePermission,
  runCommand,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  ChangeMemberStatus,
  CreateInvitation,
  RemoveMember,
  RevokeInvitation,
  SetMemberRoles,
} from '../application/members';
import { CreateRole, DeleteRole, SetRolePermissions, UpdateRole } from '../application/roles';
import { invitationView, memberView, roleView } from '../application/views';
import {
  InvitationRepository,
  MemberRepository,
  RoleRepository,
} from '../infrastructure/access.repository';
import type { AuthAdmin } from '../infrastructure/storage';
import { AUTH_ADMIN, InjectFiles, type FilesConfig } from './files';

const MemberQuery = z.object({
  status: MemberStatus.optional(),
  q: z.string().max(100).optional(),
});

@Controller('api/v1/members')
@ApiTags('members')
export class MembersController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  @Get()
  @ApiResult(z.array(MemberResource))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MemberQuery)) query: z.output<typeof MemberQuery>,
  ) {
    requirePermission(principal, 'organization.member.read');
    const members = await this.db.principalTx(principal, (tx) =>
      new MemberRepository(tx, principal.tenantId).list(query),
    );
    return members.map(memberView);
  }

  @Get(':id')
  @ApiResult(MemberResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'organization.member.read');
    const member = await this.db.principalTx(principal, (tx) =>
      new MemberRepository(tx, principal.tenantId).getWithProfile(id),
    );
    reply.header('etag', `"${member.member.version}"`);
    return memberView(member);
  }

  /** Replace the member's role assignments (organization-wide or per plant). */
  @Put(':id/roles')
  @ApiCommand({ body: SetMemberRolesBody, response: MemberResource })
  async setRoles(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      SetMemberRoles,
      { member_id: id, body: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  /** POST /members/{id}/suspend | /reactivate | /remove (If-Match required). */
  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: MemberResource })
  async action(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (action === 'remove') {
      return runCommand(
        this.bus,
        RemoveMember,
        { member_id: id, reason: body.reason },
        principal,
        request,
        reply,
        { versioned: true },
      );
    }
    if (action !== 'suspend' && action !== 'reactivate') {
      throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeMemberStatus,
      { member_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}

const InvitationQuery = z.object({ status: InvitationStatus.optional() });

@Controller('api/v1/invitations')
@ApiTags('invitations')
export class InvitationsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AUTH_ADMIN) private readonly authAdmin: AuthAdmin,
    @InjectFiles() private readonly files: FilesConfig,
  ) {}

  @Get()
  @ApiResult(z.array(InvitationResource))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(InvitationQuery)) query: z.output<typeof InvitationQuery>,
  ) {
    requirePermission(principal, 'organization.member.read');
    const rows = await this.db.principalTx(principal, (tx) =>
      new InvitationRepository(tx, principal.tenantId).list(query),
    );
    return rows.map((r) =>
      invitationView(
        r.invitation,
        { roleName: r.roleName, invitedByName: r.invitedByName },
        this.clock,
      ),
    );
  }

  /**
   * Invite someone by email. The invitation lives in the database; in Supabase
   * mode the person also gets Supabase's sign-up email when they have no account
   * yet (best effort: they can still sign up and see the invitation).
   */
  @Post()
  @ApiCommand({ body: CreateInvitationBody, response: InvitationResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const data = await runCommand(this.bus, CreateInvitation, body, principal, request, reply, {
      location: (d) => `/api/v1/invitations/${String(d.id)}`,
    });
    if (reply.statusCode === 201 && typeof data.email === 'string') {
      await this.authAdmin
        .inviteUser(data.email, `${this.files.publicWebUrl}/invitations`)
        .catch(() => false);
    }
    return data;
  }

  @Post(':id/revoke')
  @ApiCommand({ body: StatusActionBody, response: InvitationResource })
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      RevokeInvitation,
      { invitation_id: id, reason: body.reason },
      principal,
      request,
      reply,
    );
  }
}

@Controller('api/v1/roles')
@ApiTags('roles')
export class RolesController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  @Get()
  @ApiResult(z.array(RoleResource))
  async list(@CurrentPrincipal() principal: Principal) {
    requirePermission(principal, 'organization.role.read');
    const roles = await this.db.principalTx(principal, (tx) => new RoleRepository(tx).list());
    return roles.map((r) => roleView(r.role, r.memberCount));
  }

  @Get(':id')
  @ApiResult(RoleResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'organization.role.read');
    const view = await this.db.principalTx(principal, async (tx) => {
      const repo = new RoleRepository(tx);
      const role = await repo.get(id);
      return roleView(role, await repo.assignmentCount(id));
    });
    reply.header('etag', `"${view.version}"`);
    return view;
  }

  @Post()
  @ApiCommand({ body: CreateRoleBody, response: RoleResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateRole, body, principal, request, reply, {
      location: (d) => `/api/v1/roles/${String(d.id)}`,
    });
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateRoleBody, response: RoleResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateRole,
      { role_id: id, changes: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Put(':id/permissions')
  @ApiCommand({ body: SetRolePermissionsBody, response: RoleResource })
  async setPermissions(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      SetRolePermissions,
      { role_id: id, body: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Delete(':id')
  @ApiCommand({ response: z.object({ id: z.uuid(), deleted: z.boolean() }) })
  async remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, DeleteRole, { role_id: id }, principal, request, reply, {
      versioned: true,
    });
  }
}

@Controller('api/v1/permissions')
@ApiTags('roles')
export class PermissionsController {
  constructor(@Inject(DB) private readonly db: Database) {}

  @Get()
  @ApiResult(z.array(Permission))
  async list(@CurrentPrincipal() principal: Principal) {
    requirePermission(principal, 'organization.role.read');
    return this.db.principalTx(principal, (tx) => new RoleRepository(tx).catalog());
  }
}
