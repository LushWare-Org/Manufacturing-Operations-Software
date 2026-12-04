/**
 * The signed-in user: profile, organizations, access, invitations, notifications.
 * User-scoped: no X-Organization-Id needed (except GET /me/access).
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  AccessGrant,
  ImageUploadBody,
  Invitation as InvitationResource,
  MyOrganization,
  NotificationPage,
  Profile as ProfileResource,
  UpdateProfileBody,
  UploadTicket,
} from '@mom/contracts';
import { isValidTimeZone, NotFound, ValidationFailed, type Clock } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UserScoped,
  UuidPipe,
  ZodPipe,
  decodeCursor,
  runCommand,
  toPage,
  type CommandBus,
  type Database,
  type Principal,
  type Tx,
} from '@mom/service-kit';
import { RespondToInvitation } from '../application/members';
import { notificationView, profileView } from '../application/views';
import { paths } from '../domain/files';
import {
  InvitationRepository,
  MemberRepository,
  NotificationRepository,
  ProfileRepository,
} from '../infrastructure/access.repository';
import { imageUrl, InjectFiles, uploadTicket, type FilesConfig } from './files';

const NotificationQuery = z.object({
  unread: z.enum(['true', 'false']).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

interface MyInvitationRow {
  id: string;
  tenant_id: string;
  organization_name: string;
  email: string;
  role_id: string;
  role_name: string;
  site_id: string | null;
  status: InvitationResource['status'];
  message: string | null;
  expires_at: Date | string;
  invited_by: string;
  invited_by_name: string | null;
  created_at: Date | string;
  version: number;
  [key: string]: unknown;
}

const iso = (v: Date | string) => new Date(v).toISOString();

@Controller('api/v1/me')
@ApiTags('me')
@UserScoped()
export class MeController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(CLOCK) private readonly clock: Clock,
    @InjectFiles() private readonly files: FilesConfig,
  ) {}

  /** The caller's own rows (profile, notifications, invitations): no organization. */
  private userTx<T>(principal: Principal, fn: (tx: Tx) => Promise<T>) {
    return this.db.tenantTx({ tenantId: '', userId: principal.id, email: principal.email }, fn);
  }

  @Get()
  @ApiResult(ProfileResource)
  async profile(@CurrentPrincipal() principal: Principal) {
    const row = await this.userTx(principal, (tx) =>
      new ProfileRepository(tx).ensure(principal, this.clock.now()),
    );
    return profileView(row, await imageUrl(this.files, row.avatarPath));
  }

  @Patch()
  @ApiCommand({ body: UpdateProfileBody, response: ProfileResource })
  async updateProfile(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(UpdateProfileBody)) body: z.output<typeof UpdateProfileBody>,
  ) {
    if (body.avatar_path) {
      if (!paths.isAvatar(principal.id, body.avatar_path)) {
        throw new ValidationFailed('Invalid avatar path', {
          violations: [
            { field: 'avatar_path', message: 'Upload the picture first', code: 'INVALID_PATH' },
          ],
        });
      }
      if (!(await this.files.storage.stat(this.files.buckets.images, body.avatar_path))) {
        throw new ValidationFailed('The picture was not uploaded', { code: 'UPLOAD_NOT_FOUND' });
      }
    }
    if (body.time_zone && !isValidTimeZone(body.time_zone)) {
      throw new ValidationFailed('Invalid time zone', {
        violations: [
          { field: 'time_zone', message: 'Unknown IANA time zone', code: 'INVALID_TIME_ZONE' },
        ],
      });
    }
    const now = this.clock.now();
    const row = await this.userTx(principal, async (tx) => {
      const repo = new ProfileRepository(tx);
      await repo.ensure(principal, now);
      return repo.update(principal.id, {
        ...(body.full_name !== undefined ? { fullName: body.full_name } : {}),
        ...(body.phone !== undefined ? { phone: body.phone ?? null } : {}),
        ...(body.locale !== undefined ? { locale: body.locale } : {}),
        ...(body.time_zone !== undefined ? { timeZone: body.time_zone ?? null } : {}),
        ...(body.preferences !== undefined ? { preferences: body.preferences } : {}),
        ...(body.avatar_path !== undefined ? { avatarPath: body.avatar_path ?? null } : {}),
        updatedAt: now,
      });
    });
    return profileView(row, await imageUrl(this.files, row.avatarPath));
  }

  @Post('avatar/upload-url')
  @ApiCommand({ body: ImageUploadBody, response: UploadTicket })
  async avatarUpload(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(ImageUploadBody)) body: z.output<typeof ImageUploadBody>,
  ) {
    return uploadTicket(
      this.files.storage,
      this.files.buckets.images,
      paths.avatar(principal.id, body.mime_type),
    );
  }

  @Get('organizations')
  @ApiResult(z.array(MyOrganization))
  async organizations(@CurrentPrincipal() principal: Principal) {
    const result = await this.userTx(principal, (tx) =>
      tx.execute<{
        id: string;
        code: string;
        name: string;
        status: string;
        membership_status: string;
        roles: string[];
      }>(sql`SELECT * FROM organization.my_organizations()`),
    );
    return result.rows;
  }

  /** What the caller may do in the active organization (X-Organization-Id). */
  @Get('access')
  @ApiResult(AccessGrant)
  async access(@CurrentPrincipal() principal: Principal) {
    if (!principal.hasTenant) {
      throw new ValidationFailed('Choose an organization (X-Organization-Id header)', {
        code: 'ORGANIZATION_REQUIRED',
      });
    }
    const member = await this.db.principalTx(principal, (tx) =>
      new MemberRepository(tx, principal.tenantId).findByUser(principal.id),
    );
    if (!member) throw new NotFound('Membership not found', { code: 'NOT_A_MEMBER' });
    return {
      organization_id: principal.tenantId,
      user_id: principal.id,
      member_id: member.id,
      roles: [...principal.roles].sort(),
      permissions: [...principal.permissions].sort(),
      site_permissions: Object.fromEntries(
        [...principal.sitePermissions].map(([site, perms]) => [site, [...perms].sort()]),
      ),
    };
  }

  /** Pending invitations addressed to the caller's verified email. */
  @Get('invitations')
  @ApiResult(z.array(InvitationResource))
  async invitations(@CurrentPrincipal() principal: Principal) {
    if (!principal.email) return [];
    const result = await this.userTx(principal, (tx) =>
      tx.execute<MyInvitationRow>(sql`SELECT * FROM organization.my_invitations()`),
    );
    return result.rows.map((r) => ({
      id: r.id,
      organization_id: r.tenant_id,
      organization_name: r.organization_name,
      email: r.email,
      role_id: r.role_id,
      role_name: r.role_name,
      site_id: r.site_id,
      status: r.status,
      message: r.message,
      expires_at: iso(r.expires_at),
      invited_by: r.invited_by,
      invited_by_name: r.invited_by_name,
      created_at: iso(r.created_at),
      version: r.version,
    }));
  }

  @Post('invitations/:id/:answer')
  @ApiCommand({ response: z.object({ organization_id: z.uuid(), status: z.string() }) })
  async respond(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('answer') answer: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (answer !== 'accept' && answer !== 'decline') {
      throw new NotFound(`Unknown action '${answer}'`, { code: 'ACTION_NOT_FOUND' });
    }
    const organizationId = await this.userTx(principal, (tx) =>
      InvitationRepository.tenantOf(tx, id),
    );
    if (!organizationId)
      throw new NotFound('Invitation not found', { code: 'INVITATION_NOT_FOUND' });
    return runCommand(
      this.bus,
      RespondToInvitation,
      { organization_id: organizationId, invitation_id: id, answer },
      principal,
      request,
      reply,
    );
  }

  @Get('notifications')
  @ApiResult(NotificationPage)
  async notifications(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(NotificationQuery)) query: z.output<typeof NotificationQuery>,
  ) {
    return this.userTx(principal, async (tx) => {
      const repo = new NotificationRepository(tx);
      const rows = await repo.list({
        unreadOnly: query.unread === 'true',
        before: decodeCursor(query.cursor),
        limit: query.limit,
      });
      return {
        ...toPage(rows, query.limit, notificationView),
        unread_count: await repo.unreadCount(),
      };
    });
  }

  @Post('notifications/read')
  @ApiCommand({ response: z.object({ updated: z.number() }) })
  async readAll(@CurrentPrincipal() principal: Principal) {
    const updated = await this.userTx(principal, (tx) =>
      new NotificationRepository(tx).markRead(this.clock.now()),
    );
    return { updated };
  }

  @Post('notifications/:id/read')
  @ApiCommand({ response: z.object({ updated: z.number() }) })
  async readOne(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    const updated = await this.userTx(principal, (tx) =>
      new NotificationRepository(tx).markRead(this.clock.now(), id),
    );
    return { updated };
  }
}
