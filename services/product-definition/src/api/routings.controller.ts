/** Routing endpoints (gateway routes /api/v1/routings, /api/v1/items/{id}/routings). */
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
  CreateRoutingBody,
  DEFINITION_ACTIONS,
  DefinitionListQuery,
  DuplicateRoutingBody,
  Routing,
  RoutingOperationInput,
  SetDependenciesBody,
  StateTransition,
  StatusActionBody,
  UpdateRoutingBody,
  UpdateRoutingOperationBody,
  ValidationReport,
  page,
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
  decodeCursor,
  requirePermission,
  runCommand,
  toPage,
  transitionHistory,
  type CommandBus,
  type Database,
  type Principal,
  type Tx,
} from '@mom/service-kit';
import {
  AddRoutingOperation,
  ChangeRoutingStatus,
  CreateRouting,
  CreateRoutingRevision,
  DuplicateRouting,
  ROUTING_PERMISSIONS,
  RemoveRoutingOperation,
  SetRoutingDependencies,
  UpdateRouting,
  UpdateRoutingOperation,
  routingView,
} from '../application/routings';
import { routingProblems } from '../application/validation';
import { ReferenceRepository } from '../infrastructure/reference.repository';
import { RoutingRepository } from '../infrastructure/routing.repository';

const location = (data: Record<string, unknown>) => `/api/v1/routings/${String(data.id)}`;

@Controller('api/v1')
@ApiTags('routings')
export class RoutingsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  private read<T>(principal: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    requirePermission(principal, ROUTING_PERMISSIONS.READ);
    return this.db.tenantTx(principal.tenantId, fn);
  }

  private async list(principal: Principal, query: z.output<typeof DefinitionListQuery>) {
    return this.read(principal, async (tx) => {
      const repo = new RoutingRepository(tx);
      const routings = await repo.list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        itemId: query.item_id,
        status: query.status,
        q: query.q,
      });
      const counts = await repo.operationCounts(routings.map((r) => r.id));
      const views = await Promise.all(
        routings.map((r) => routingView(tx, r, counts.get(r.id) ?? 0)),
      );
      return toPage(views, query.limit, (v) => v);
    });
  }

  @Get('routings')
  @ApiResult(page(Routing))
  async listRoutings(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DefinitionListQuery)) query: z.output<typeof DefinitionListQuery>,
  ) {
    return this.list(principal, query);
  }

  @Get('items/:id/routings')
  @ApiResult(page(Routing))
  async itemRoutings(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(DefinitionListQuery)) query: z.output<typeof DefinitionListQuery>,
  ) {
    return this.list(principal, { ...query, item_id: id });
  }

  @Get('routings/:id')
  @ApiResult(Routing)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const view = await this.read(principal, async (tx) =>
      routingView(tx, await new RoutingRepository(tx).get(id)),
    );
    reply.header('etag', `"${view.version}"`);
    return view;
  }

  @Get('routings/:id/revisions')
  @ApiResult(z.array(Routing))
  async revisions(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const repo = new RoutingRepository(tx);
      const routing = await repo.get(id);
      const revisions = await repo.revisions(routing.routingNumber);
      const counts = await repo.operationCounts(revisions.map((r) => r.id));
      return Promise.all(revisions.map((r) => routingView(tx, r, counts.get(r.id) ?? 0)));
    });
  }

  @Get('routings/:id/validate')
  @ApiResult(ValidationReport)
  async validate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const problems = await routingProblems(
        new ReferenceRepository(tx),
        await new RoutingRepository(tx).get(id),
      );
      return { valid: problems.length === 0, problems };
    });
  }

  @Get('routings/:id/history')
  @ApiResult(z.array(StateTransition))
  async history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, async (tx) => {
      await new RoutingRepository(tx).get(id);
      return transitionHistory(tx, this.db.platform, [id]);
    });
  }

  @Post('routings')
  @ApiCommand({ body: CreateRoutingBody, response: Routing, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateRouting, body, principal, request, reply, { location });
  }

  @Patch('routings/:id')
  @ApiCommand({ body: UpdateRoutingBody, response: Routing })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateRoutingBody)) body: z.output<typeof UpdateRoutingBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateRouting,
      { ...body, routing_id: id },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('routings/:id/operations')
  @ApiCommand({ body: RoutingOperationInput, response: Routing, status: 201 })
  async addOperation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), routing_id: id };
    return runCommand(this.bus, AddRoutingOperation, payload, principal, request, reply, {
      versioned: true,
    });
  }

  @Patch('routings/:id/operations/:opId')
  @ApiCommand({ body: UpdateRoutingOperationBody, response: Routing })
  async updateOperation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('opId', new UuidPipe()) opId: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), routing_id: id, operation_id: opId };
    return runCommand(this.bus, UpdateRoutingOperation, payload, principal, request, reply, {
      versioned: true,
    });
  }

  @Delete('routings/:id/operations/:opId')
  @ApiCommand({ response: Routing })
  async removeOperation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('opId', new UuidPipe()) opId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      RemoveRoutingOperation,
      { routing_id: id, operation_id: opId },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Put('routings/:id/dependencies')
  @ApiCommand({ body: SetDependenciesBody, response: Routing })
  async setDependencies(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), routing_id: id };
    return runCommand(this.bus, SetRoutingDependencies, payload, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('routings/:id/revisions')
  @ApiCommand({ response: Routing, status: 201 })
  async newRevision(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      CreateRoutingRevision,
      { routing_id: id },
      principal,
      request,
      reply,
      {
        location,
      },
    );
  }

  @Post('routings/:id/duplicate')
  @ApiCommand({ body: DuplicateRoutingBody, response: Routing, status: 201 })
  async duplicate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), routing_id: id };
    return runCommand(this.bus, DuplicateRouting, payload, principal, request, reply, { location });
  }

  /** POST /routings/{id}/submit | return | approve | activate | archive (If-Match required). */
  @Post('routings/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: Routing })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(DEFINITION_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown routing action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeRoutingStatus,
      { routing_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
