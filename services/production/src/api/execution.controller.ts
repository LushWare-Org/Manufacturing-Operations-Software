/**
 * Shop-floor endpoints: work orders (queue, split, assign, lifecycle), production
 * records (output, rework resolution, reversal), WIP and the production dashboard.
 * Gateway routes: /api/v1/work-orders, /api/v1/production-records, /api/v1/wip,
 * /api/v1/production/dashboard, /api/v1/production/policy (release approval, J §13.1).
 */
import {
  Body,
  Controller,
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
  CreateWorkOrderBody,
  ProductionDashboard,
  ProductionRecord,
  ProductionRecordListQuery,
  RecordProductionBody,
  RecordResult,
  ReverseRecordBody,
  StatusActionBody,
  UpdateWorkOrderBody,
  WORK_ORDER_ACTIONS,
  WipQuery,
  WipRow,
  WorkOrder,
  WorkOrderListQuery,
  WorkOrderStatus,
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
  principalScope,
  requirePermission,
  runCommand,
  toPage,
  type CommandBus,
  type Database,
  type Principal,
  type Tx,
} from '@mom/service-kit';
import { PERMISSIONS, recordViews, workOrderViews } from '../application/common';
import { dashboard, wip } from '../application/queries';
import { loadPolicy, policyView, PutProductionPolicy } from '../application/release-approval';
import {
  ChangeWorkOrderStatus,
  CreateWorkOrder,
  FollowPlanning,
  RecordProduction,
  ReverseRecord,
  UpdateWorkOrder,
} from '../application/work-orders';
import { RecordRepository, WorkOrderRepository } from '../infrastructure/repositories';
import { parseStatuses } from './orders.controller';

const QUEUE: WorkOrderStatus[] = ['ready', 'in_progress', 'partially_completed', 'on_hold'];

@Controller('api/v1')
@ApiTags('execution')
export class ExecutionController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  private read<T>(
    principal: Principal,
    permission: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    requirePermission(principal, permission, { anySite: true });
    return this.db.tenantTx(principalScope(principal, permission), fn);
  }

  // -- work orders -------------------------------------------------------------------------------
  @Get('work-orders')
  @ApiResult(page(WorkOrder))
  async listWorkOrders(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WorkOrderListQuery)) query: z.output<typeof WorkOrderListQuery>,
  ) {
    const now = new Date();
    const views = await this.read(principal, PERMISSIONS.WORK_ORDER_READ, async (tx) => {
      const statuses =
        (parseStatuses(query.status, WorkOrderStatus.options) as WorkOrderStatus[] | undefined) ??
        (query.queue ? QUEUE : undefined);
      const rows = await new WorkOrderRepository(tx).list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        siteId: query.site_id,
        orderId: query.order_id,
        workCenterId: query.work_center_id,
        workstationId: query.workstation_id,
        statuses,
      });
      return workOrderViews(tx, rows, now);
    });
    return toPage(views, query.limit, (v) => v);
  }

  @Get('work-orders/:id')
  @ApiResult(WorkOrder)
  async getWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const [view] = await this.read(principal, PERMISSIONS.WORK_ORDER_READ, async (tx) =>
      workOrderViews(tx, [await new WorkOrderRepository(tx).get(id)], new Date()),
    );
    reply.header('etag', `"${view!.version}"`);
    return view;
  }

  @Post('work-orders')
  @ApiCommand({ body: CreateWorkOrderBody, response: WorkOrder, status: 201 })
  async createWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateWorkOrder, body, principal, request, reply, {
      location: (data) => `/api/v1/work-orders/${String(data.id)}`,
    });
  }

  @Patch('work-orders/:id')
  @ApiCommand({ body: UpdateWorkOrderBody, response: WorkOrder })
  async updateWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateWorkOrderBody)) body: z.output<typeof UpdateWorkOrderBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateWorkOrder,
      { ...body, work_order_id: id },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  /** Record output or a rework resolution (Idempotency-Key makes double taps safe). */
  @Post('work-orders/:id/records')
  @ApiCommand({ body: RecordProductionBody, response: RecordResult, status: 201 })
  async record(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), work_order_id: id };
    return runCommand(this.bus, RecordProduction, payload, principal, request, reply);
  }

  /** Hand the work order's dates back to planning (schedule slot, else the order's dates). */
  @Post('work-orders/:id/follow-planning')
  @ApiCommand({ response: WorkOrder })
  async followPlanning(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, FollowPlanning, { work_order_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  /** POST /work-orders/{id}/start | pause | resume | complete | hold | release-hold | cancel | reject. */
  @Post('work-orders/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: WorkOrder })
  async workOrderAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') raw: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const action = raw.replace('-', '_');
    if (!(WORK_ORDER_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown work order action '${raw}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeWorkOrderStatus,
      { work_order_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- records -----------------------------------------------------------------------------------
  @Get('production-records')
  @ApiResult(page(ProductionRecord))
  async listRecords(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ProductionRecordListQuery))
    query: z.output<typeof ProductionRecordListQuery>,
  ) {
    const views = await this.read(principal, PERMISSIONS.ORDER_READ, async (tx) =>
      recordViews(
        tx,
        await new RecordRepository(tx).list({
          after: decodeCursor(query.cursor),
          limit: query.limit + 1,
          siteId: query.site_id,
          orderId: query.order_id,
          workOrderId: query.work_order_id,
          workstationId: query.workstation_id,
        }),
      ),
    );
    return toPage(views, query.limit, (v) => v);
  }

  @Post('production-records/:id/reverse')
  @ApiCommand({ body: ReverseRecordBody, response: RecordResult, status: 201 })
  async reverse(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), record_id: id };
    return runCommand(this.bus, ReverseRecord, payload, principal, request, reply);
  }

  // -- WIP and dashboard ---------------------------------------------------------------------------
  @Get('wip')
  @ApiResult(z.array(WipRow))
  async wip(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(WipQuery)) query: z.output<typeof WipQuery>,
  ) {
    return this.read(principal, PERMISSIONS.ORDER_READ, (tx) =>
      wip(tx, query.group_by, { siteId: query.site_id, orderId: query.order_id }),
    );
  }

  @Get('production/policy')
  async policy(@CurrentPrincipal() principal: Principal) {
    return this.read(principal, PERMISSIONS.ORDER_READ, async (tx) =>
      policyView(await loadPolicy(tx)),
    );
  }

  @Put('production/policy')
  async putPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, PutProductionPolicy, body, principal, request, reply);
  }

  @Get('production/dashboard')
  @ApiResult(ProductionDashboard)
  async dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(z.object({ site_id: z.uuid().optional() }))) query: { site_id?: string },
  ) {
    return this.read(principal, PERMISSIONS.ORDER_READ, (tx) =>
      dashboard(tx, query.site_id, new Date()),
    );
  }
}
