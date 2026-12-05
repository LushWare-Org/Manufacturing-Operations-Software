/**
 * Workforce catalogs (plan §3.2, §5.1): one controller per catalog path, all served by the same
 * generic handlers. Organization-level master data: reads need workforce.employee.read in any
 * plant, changes need workforce.catalog.manage.
 */
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  type Type,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  StatusActionBody,
  WORKFORCE_CATALOG_PATHS,
  WorkforceCatalogQuery,
  type WorkforceCatalogKind,
} from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { CATALOG_COMMANDS, catalogViews, getCatalog, listCatalog } from '../application/catalogs';
import { PERMISSIONS as P } from '../application/common';
import { Api, checkAction, etag } from './support';

function catalogController(kind: WorkforceCatalogKind, path: string): Type<unknown> {
  const [create, update, status] = CATALOG_COMMANDS[kind];

  @Controller(`api/v1/workforce/${path}`)
  @ApiTags('workforce-catalogs')
  class WorkforceCatalogController {
    private readonly api: Api;
    constructor(
      @Inject(DB) db: Database,
      @Inject(BUS) bus: CommandBus,
      @Inject(CLOCK) clock: Clock,
    ) {
      this.api = new Api(db, bus, clock);
    }

    @Get()
    async list(
      @CurrentPrincipal() principal: Principal,
      @Query(new ZodPipe(WorkforceCatalogQuery)) q: z.output<typeof WorkforceCatalogQuery>,
    ) {
      // Catalogs are organization-wide: any plant with employee read is enough.
      const items = await this.api.read(principal, P.EMPLOYEE_READ, (tx) =>
        listCatalog(tx, kind, q),
      );
      return { items, next_cursor: null };
    }

    @Get(':id')
    async get(
      @CurrentPrincipal() principal: Principal,
      @Param('id', new UuidPipe()) id: string,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      const [entry] = await this.api.read(principal, P.EMPLOYEE_READ, async (tx) =>
        catalogViews(tx, kind, [await getCatalog(tx, kind, id)]),
      );
      etag(reply, entry!.version);
      return entry;
    }

    @Post()
    async create(
      @CurrentPrincipal() principal: Principal,
      @Body() body: unknown,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      return this.api.run(create, body, principal, request, reply, {
        location: (d) => `/api/v1/workforce/${path}/${String(d.id)}`,
      });
    }

    @Patch(':id')
    async update(
      @CurrentPrincipal() principal: Principal,
      @Param('id', new UuidPipe()) id: string,
      @Body() body: unknown,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      return this.api.run(update, { id, changes: body }, principal, request, reply, {
        versioned: true,
      });
    }

    @Post(':id/:action')
    async action(
      @CurrentPrincipal() principal: Principal,
      @Param('id', new UuidPipe()) id: string,
      @Param('action') action: string,
      @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      checkAction(action, ['activate', 'deactivate'] as const);
      return this.api.run(status, { id, action, reason: body.reason }, principal, request, reply, {
        versioned: true,
      });
    }
  }
  Object.defineProperty(WorkforceCatalogController, 'name', {
    value: `Workforce_${kind}_Controller`,
  });
  return WorkforceCatalogController;
}

export const CATALOG_CONTROLLERS = (
  Object.entries(WORKFORCE_CATALOG_PATHS) as [WorkforceCatalogKind, string][]
).map(([kind, path]) => catalogController(kind, path));
