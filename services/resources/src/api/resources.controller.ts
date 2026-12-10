/**
 * Production lines, work centers and workstations
 * (gateway routes /api/v1/production-lines, /work-centers, /workstations).
 *
 * Reads run in a transaction scoped to the plants where the caller holds the read
 * permission (site_scope RLS). Writes are commands; lifecycle transitions are explicit
 * action endpoints, never a generic status PATCH.
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateProductionLineBody,
  CreateWorkCenterBody,
  CreateWorkstationBody,
  ProductionLine,
  RESOURCE_ACTIONS,
  ResourceListQuery,
  SetAvailabilityBody,
  StateTransition,
  StatusActionBody,
  UpdateProductionLineBody,
  UpdateWorkCenterBody,
  UpdateWorkstationBody,
  WORKSTATION_ACTIONS,
  WorkCenter,
  Workstation,
  WorkstationListQuery,
  WorkstationPlanningLoad,
  PlanningLoadQuery,
  page,
} from '@mom/contracts';
import { NotFound, ValidationFailed } from '@mom/kernel';
import { workstationPlanningLoad } from '../application/planning-reservations';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  decodeCursor,
  principalScope,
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
  ChangeProductionLineStatus,
  ChangeWorkCenterStatus,
  ChangeWorkstationStatus,
  CreateProductionLine,
  CreateWorkCenter,
  CreateWorkstation,
  PERMISSIONS,
  SetWorkstationAvailability,
  UpdateProductionLine,
  UpdateWorkCenter,
  UpdateWorkstation,
  productionLineView,
  workCenterView,
  workstationView,
} from '../application/commands';
import {
  ProductionLineRepository,
  WorkCenterRepository,
  WorkstationRepository,
} from '../infrastructure/repositories';

function checkAction(action: string, allowed: readonly string[]): void {
  if (!allowed.includes(action)) {
    throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
  }
}

@Controller('api/v1')
@ApiTags('resources')
export class ResourcesController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  /** Read in a transaction scoped to the plants where the caller holds `permission`. */
  private read<T>(
    principal: Principal,
    permission: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    requirePermission(principal, permission, { anySite: true });
    return this.db.tenantTx(principalScope(principal, permission), fn);
  }

  // -- production lines ------------------------------------------------------------------------
  @Get('production-lines')
  @ApiResult(page(ProductionLine))
  async listLines(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ResourceListQuery)) query: z.output<typeof ResourceListQuery>,
  ) {
    const rows = await this.read(principal, PERMISSIONS.WORK_CENTER_READ, (tx) =>
      new ProductionLineRepository(tx).list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        siteId: query.site_id,
        status: query.status,
        q: query.q,
      }),
    );
    return toPage(rows, query.limit, productionLineView);
  }

  @Post('production-lines')
  @ApiCommand({ body: CreateProductionLineBody, response: ProductionLine, status: 201 })
  async createLine(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateProductionLine, body, principal, request, reply);
  }

  @Patch('production-lines/:id')
  @ApiCommand({ body: UpdateProductionLineBody, response: ProductionLine })
  async updateLine(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateProductionLineBody)) body: z.output<typeof UpdateProductionLineBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateProductionLine,
      { production_line_id: id, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('production-lines/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: ProductionLine })
  async lineAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, RESOURCE_ACTIONS);
    return runCommand(
      this.bus,
      ChangeProductionLineStatus,
      { production_line_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- work centers ----------------------------------------------------------------------------
  @Get('work-centers')
  @ApiResult(page(WorkCenter))
  async listWorkCenters(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ResourceListQuery)) query: z.output<typeof ResourceListQuery>,
  ) {
    const { rows, counts } = await this.read(
      principal,
      PERMISSIONS.WORK_CENTER_READ,
      async (tx) => {
        const repo = new WorkCenterRepository(tx);
        const rows = await repo.list({
          after: decodeCursor(query.cursor),
          limit: query.limit + 1,
          siteId: query.site_id,
          status: query.status,
          q: query.q,
        });
        return { rows, counts: await repo.workstationCounts(rows.map((r) => r.id)) };
      },
    );
    return toPage(rows, query.limit, (wc) => workCenterView(wc, counts.get(wc.id) ?? 0));
  }

  @Get('work-centers/:id')
  @ApiResult(WorkCenter)
  async getWorkCenter(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { wc, n } = await this.read(principal, PERMISSIONS.WORK_CENTER_READ, async (tx) => {
      const repo = new WorkCenterRepository(tx);
      const wc = await repo.get(id);
      return { wc, n: (await repo.workstationCounts([id])).get(id) ?? 0 };
    });
    reply.header('etag', `"${wc.version}"`);
    return workCenterView(wc, n);
  }

  @Post('work-centers')
  @ApiCommand({ body: CreateWorkCenterBody, response: WorkCenter, status: 201 })
  async createWorkCenter(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateWorkCenter, body, principal, request, reply, {
      location: (data) => `/api/v1/work-centers/${String(data.id)}`,
    });
  }

  @Patch('work-centers/:id')
  @ApiCommand({ body: UpdateWorkCenterBody, response: WorkCenter })
  async updateWorkCenter(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateWorkCenterBody)) body: z.output<typeof UpdateWorkCenterBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateWorkCenter,
      { work_center_id: id, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('work-centers/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: WorkCenter })
  async workCenterAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, RESOURCE_ACTIONS);
    return runCommand(
      this.bus,
      ChangeWorkCenterStatus,
      { work_center_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- workstations ----------------------------------------------------------------------------
  @Get('workstations')
  @ApiResult(page(Workstation))
  async listWorkstations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkstationListQuery)) query: z.output<typeof WorkstationListQuery>,
  ) {
    const rows = await this.read(principal, PERMISSIONS.WORKSTATION_READ, (tx) =>
      new WorkstationRepository(tx).list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        siteId: query.site_id,
        status: query.status,
        q: query.q,
        workCenterId: query.work_center_id,
        productionLineId: query.production_line_id,
        availability: query.availability,
      }),
    );
    return toPage(rows, query.limit, workstationView);
  }

  @Get('workstations/:id')
  @ApiResult(Workstation)
  async getWorkstation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const ws = await this.read(principal, PERMISSIONS.WORKSTATION_READ, (tx) =>
      new WorkstationRepository(tx).get(id),
    );
    reply.header('etag', `"${ws.version}"`);
    return workstationView(ws);
  }

  @Get('workstations/:id/history')
  @ApiResult(z.array(StateTransition))
  async workstationHistory(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, PERMISSIONS.WORKSTATION_READ, async (tx) => {
      await new WorkstationRepository(tx).get(id); // 404 outside the caller's plants
      return transitionHistory(tx, this.db.platform, [id]);
    });
  }

  /** Planning's bookings on the workstation from the published schedules (I §12.2). */
  @Get('workstations/:id/planning-load')
  @ApiResult(WorkstationPlanningLoad)
  async workstationPlanningLoad(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(PlanningLoadQuery)) query: z.output<typeof PlanningLoadQuery>,
  ) {
    const from = query.from ? new Date(query.from) : new Date();
    const to = query.to ? new Date(query.to) : new Date(from.getTime() + 14 * 86_400_000);
    if (to <= from)
      throw new ValidationFailed('"to" must be after "from"', { code: 'INVALID_RANGE' });
    return this.read(principal, PERMISSIONS.WORKSTATION_READ, async (tx) => {
      const ws = await new WorkstationRepository(tx).get(id);
      return workstationPlanningLoad(tx, ws, from, to);
    });
  }

  @Post('workstations')
  @ApiCommand({ body: CreateWorkstationBody, response: Workstation, status: 201 })
  async createWorkstation(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateWorkstation, body, principal, request, reply, {
      location: (data) => `/api/v1/workstations/${String(data.id)}`,
    });
  }

  @Patch('workstations/:id')
  @ApiCommand({ body: UpdateWorkstationBody, response: Workstation })
  async updateWorkstation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateWorkstationBody)) body: z.output<typeof UpdateWorkstationBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateWorkstation,
      { workstation_id: id, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('workstations/:id/availability')
  @ApiCommand({ body: SetAvailabilityBody, response: Workstation })
  async setAvailability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(SetAvailabilityBody)) body: z.output<typeof SetAvailabilityBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      SetWorkstationAvailability,
      { ...body, workstation_id: id },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('workstations/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: Workstation })
  async workstationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, WORKSTATION_ACTIONS);
    return runCommand(
      this.bus,
      ChangeWorkstationStatus,
      { workstation_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
