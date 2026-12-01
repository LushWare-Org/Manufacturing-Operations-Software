/** Site endpoints (gateway route: /api/v1/sites → organization-service). */
import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateSiteBody,
  SITE_ACTIONS,
  Site as SiteResource,
  StatusActionBody,
} from '@mom/contracts';
import { NotFound } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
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
import { ChangeSiteStatus, CreateSite, siteView } from '../application/commands';
import { SiteRepository } from '../infrastructure/repositories';

@Controller('api/v1/sites')
@ApiTags('sites')
export class SitesController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  @Get()
  @ApiResult(z.array(SiteResource))
  async list(@CurrentPrincipal() principal: Principal) {
    requirePermission(principal, 'organization.site.read');
    const sites = await this.db.tenantTx(principal.tenantId, (tx) => new SiteRepository(tx).list());
    return sites.map(siteView);
  }

  @Get(':id')
  @ApiResult(SiteResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'organization.site.read');
    const site = await this.db.tenantTx(principal.tenantId, (tx) => new SiteRepository(tx).get(id));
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
    if (!(SITE_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown site action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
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
