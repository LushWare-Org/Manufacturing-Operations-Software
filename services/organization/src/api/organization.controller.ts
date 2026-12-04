/** Organizations (tenants), plants (sites) and departments. */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateDepartmentBody,
  CreateOrganizationBody,
  CreateSiteBody,
  DEPARTMENT_ACTIONS,
  Department as DepartmentResource,
  DepartmentStatus,
  ImageUploadBody,
  Organization as OrganizationResource,
  SITE_ACTIONS,
  SITE_TYPES,
  Site as SiteResource,
  SiteStatus,
  StatusActionBody,
  UpdateDepartmentBody,
  UpdateOrganizationBody,
  UpdateSiteBody,
  UploadTicket,
} from '@mom/contracts';
import { NotFound } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CurrentPrincipal,
  DB,
  UserScoped,
  UuidPipe,
  ZodPipe,
  requirePermission,
  runCommand,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import {
  ChangeDepartmentStatus,
  CreateDepartment,
  UpdateDepartment,
} from '../application/departments';
import { COMMANDS, type BuiltCommands } from '../application/index';
import { CreateOrganization } from '../application/organizations';
import { ChangeSiteStatus, CreateSite, UpdateSite } from '../application/sites';
import { departmentView, organizationView, siteView } from '../application/views';
import { paths } from '../domain/files';
import {
  DepartmentRepository,
  OrganizationRepository,
  SiteRepository,
} from '../infrastructure/repositories';
import { imageUrl, InjectFiles, uploadTicket, type FilesConfig } from './files';

function assertAction(actions: readonly string[], action: string): void {
  if (!actions.includes(action)) {
    throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
  }
}

/** The path id must be the active organization: there is no cross-organization access. */
function assertActive(principal: Principal, id: string): void {
  if (principal.tenantId !== id) {
    throw new NotFound('Organization not found', { code: 'ORGANIZATION_NOT_FOUND' });
  }
}

@Controller('api/v1/organizations')
@ApiTags('organizations')
export class OrganizationsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(COMMANDS) private readonly commands: BuiltCommands,
    @InjectFiles() private readonly files: FilesConfig,
  ) {}

  /** Any signed-in user can create an organization; they become its owner. */
  @Post()
  @UserScoped()
  @ApiCommand({ body: CreateOrganizationBody, response: OrganizationResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateOrganization, body, principal, request, reply, {
      location: (data) => `/api/v1/organizations/${String(data.id)}`,
    });
  }

  @Get(':id')
  @ApiResult(OrganizationResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertActive(principal, id);
    requirePermission(principal, 'organization.org.read', { anySite: true });
    const org = await this.db.principalTx(principal, (tx) =>
      new OrganizationRepository(tx).get(id),
    );
    reply.header('etag', `"${org.version}"`);
    return organizationView(org, await imageUrl(this.files, org.profile.logoPath));
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateOrganizationBody, response: OrganizationResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertActive(principal, id);
    const data = await runCommand(
      this.bus,
      this.commands.UpdateOrganization,
      { organization_id: id, changes: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
    return {
      ...data,
      logo_url: await imageUrl(this.files, (data.logo_path as string | null) ?? null),
    };
  }

  @Post(':id/logo/upload-url')
  @ApiCommand({ body: ImageUploadBody, response: UploadTicket })
  async logoUpload(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(ImageUploadBody)) body: z.output<typeof ImageUploadBody>,
  ) {
    assertActive(principal, id);
    requirePermission(principal, 'organization.org.update');
    return uploadTicket(
      this.files.storage,
      this.files.buckets.images,
      paths.organizationLogo(id, body.mime_type),
    );
  }
}

const SiteQuery = z.object({
  status: SiteStatus.optional(),
  site_type: z.enum(Object.keys(SITE_TYPES) as [keyof typeof SITE_TYPES]).optional(),
  q: z.string().max(100).optional(),
});

/** Plants. Gateway route: /api/v1/sites → organization-service. */
@Controller('api/v1/sites')
@ApiTags('sites')
export class SitesController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  /** Plants the caller can see: all with organization-wide read, else their own. */
  @Get()
  @ApiResult(z.array(SiteResource))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SiteQuery)) query: z.output<typeof SiteQuery>,
  ) {
    requirePermission(principal, 'organization.site.read', { anySite: true });
    const sites = await this.db.principalTx(principal, (tx) =>
      new SiteRepository(tx).list({
        status: query.status,
        siteType: query.site_type,
        q: query.q,
        only: principal.sitesWith('organization.site.read'),
      }),
    );
    return sites.map(siteView);
  }

  @Get(':id')
  @ApiResult(SiteResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'organization.site.read', { siteId: id });
    const site = await this.db.principalTx(principal, (tx) => new SiteRepository(tx).get(id));
    reply.header('etag', `"${site.version}"`);
    return siteView(site);
  }

  @Post()
  @ApiCommand({ body: CreateSiteBody, response: SiteResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateSite, body, principal, request, reply, {
      location: (data) => `/api/v1/sites/${String(data.id)}`,
    });
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateSiteBody, response: SiteResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateSite,
      { site_id: id, changes: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  /** Lifecycle actions: POST /sites/{id}/activate | /deactivate (If-Match required). */
  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: SiteResource })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertAction(SITE_ACTIONS, action);
    return runCommand(
      this.bus,
      ChangeSiteStatus,
      { site_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}

const DepartmentQuery = z.object({
  site_id: z.uuid().optional(),
  organization_wide: z.enum(['true', 'false']).optional(),
  status: DepartmentStatus.optional(),
  q: z.string().max(100).optional(),
});

@Controller('api/v1/departments')
@ApiTags('departments')
export class DepartmentsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  /** Row-level security returns only departments the caller may read. */
  @Get()
  @ApiResult(z.array(DepartmentResource))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DepartmentQuery)) query: z.output<typeof DepartmentQuery>,
  ) {
    requirePermission(principal, 'organization.department.read', { anySite: true });
    const departments = await this.db.principalTx(principal, (tx) =>
      new DepartmentRepository(tx).list({
        siteId: query.site_id,
        organizationWide: query.organization_wide === 'true',
        status: query.status,
        q: query.q,
      }),
    );
    return departments.map(departmentView);
  }

  @Get(':id')
  @ApiResult(DepartmentResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'organization.department.read', { anySite: true });
    const department = await this.db.principalTx(principal, (tx) =>
      new DepartmentRepository(tx).get(id),
    );
    requirePermission(principal, 'organization.department.read', { siteId: department.siteId });
    reply.header('etag', `"${department.version}"`);
    return departmentView(department);
  }

  @Post()
  @ApiCommand({ body: CreateDepartmentBody, response: DepartmentResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateDepartment, body, principal, request, reply, {
      location: (data) => `/api/v1/departments/${String(data.id)}`,
    });
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateDepartmentBody, response: DepartmentResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateDepartment,
      { department_id: id, changes: body ?? {} },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: DepartmentResource })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    assertAction(DEPARTMENT_ACTIONS, action);
    return runCommand(
      this.bus,
      ChangeDepartmentStatus,
      { department_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
