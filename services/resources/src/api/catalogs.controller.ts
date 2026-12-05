/**
 * Machine catalogs (plan §5.1): one controller per catalog path, all served by the same
 * generic handlers. Organization-level master data: reads need resources.machine.read in
 * any plant, changes need resources.machine_catalog.manage.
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
import { CATALOG_ACTIONS, CatalogListQuery, StatusActionBody } from '@mom/contracts';
import { NotFound } from '@mom/kernel';
import {
  BUS,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  principalScope,
  requirePermission,
  runCommand,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { CATALOG_COMMANDS, MACHINE_PERMISSIONS as P } from '../application/machine-commands';
import { catalogView } from '../application/machine-views';
import type { CatalogKind } from '../domain/machine';
import { CatalogRepository } from '../infrastructure/machine-repositories';

export const CATALOG_PATHS: Record<string, CatalogKind> = {
  'machine-categories': 'machine_category',
  'machine-manufacturers': 'machine_manufacturer',
  'downtime-reasons': 'downtime_reason',
  'capability-definitions': 'capability_definition',
  'specification-definitions': 'specification_definition',
};

function catalogController(path: string, kind: CatalogKind): Type<unknown> {
  const [create, update, status] = CATALOG_COMMANDS[kind];

  @Controller(`api/v1/${path}`)
  @ApiTags('machine-catalogs')
  class CatalogController {
    constructor(
      @Inject(DB) readonly db: Database,
      @Inject(BUS) readonly bus: CommandBus,
    ) {}

    private read<T>(principal: Principal, fn: (repo: CatalogRepository) => Promise<T>): Promise<T> {
      requirePermission(principal, P.READ, { anySite: true });
      return this.db.tenantTx(principalScope(principal, null), (tx) =>
        fn(new CatalogRepository(tx, kind)),
      );
    }

    @Get()
    async list(
      @CurrentPrincipal() principal: Principal,
      @Query(new ZodPipe(CatalogListQuery)) q: z.output<typeof CatalogListQuery>,
    ) {
      return this.read(principal, async (repo) => {
        const rows = await repo.list({ status: q.status, q: q.q, categoryId: q.category_id });
        const counts = await repo.machineCount(rows.map((r) => r.id));
        return {
          items: rows.map((r) =>
            catalogView(
              r,
              kind === 'machine_category' ? { machine_count: counts.get(r.id) ?? 0 } : {},
            ),
          ),
          next_cursor: null,
        };
      });
    }

    @Get(':id')
    async get(
      @CurrentPrincipal() principal: Principal,
      @Param('id', new UuidPipe()) id: string,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      const entry = await this.read(principal, (repo) => repo.get(id));
      reply.header('etag', `"${entry.version}"`);
      return catalogView(entry);
    }

    @Post()
    async create(
      @CurrentPrincipal() principal: Principal,
      @Body() body: unknown,
      @Req() request: FastifyRequest,
      @Res({ passthrough: true }) reply: FastifyReply,
    ) {
      return runCommand(this.bus, create, body, principal, request, reply, {
        location: (d) => `/api/v1/${path}/${String(d.id)}`,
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
      return runCommand(this.bus, update, { id, changes: body }, principal, request, reply, {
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
      if (!(CATALOG_ACTIONS as readonly string[]).includes(action)) {
        throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
      }
      return runCommand(
        this.bus,
        status,
        { id, action, reason: body.reason },
        principal,
        request,
        reply,
        {
          versioned: true,
        },
      );
    }
  }
  Object.defineProperty(CatalogController, 'name', { value: `${kind}Controller` });
  return CatalogController;
}

export const CATALOG_CONTROLLERS = Object.entries(CATALOG_PATHS).map(([path, kind]) =>
  catalogController(path, kind),
);
