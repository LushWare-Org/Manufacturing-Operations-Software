/**
 * Production order endpoints (gateway route /api/v1/production-orders).
 *
 * Reads run in a transaction scoped to the plants where the caller may read orders
 * (site_scope RLS): another plant's order is simply not found. Lifecycle transitions
 * are explicit action endpoints (If-Match required).
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CreateProductionOrderBody,
  OPERATION_ACTIONS,
  ORDER_ACTIONS,
  OrderMaterial,
  OrderOperation,
  OrderProgress,
  OrderStatus,
  ProductionOrder,
  ProductionOrderListQuery,
  ProductionRecord,
  StateTransition,
  StatusActionBody,
  UpdateProductionOrderBody,
  WipRow,
  WorkOrder,
  page,
} from '@mom/contracts';
import { NotFound, ValidationFailed } from '@mom/kernel';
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
  PERMISSIONS,
  materialView,
  operationView,
  orderView,
  readExecution,
  recordViews,
  resourceRefs,
  workOrderViews,
} from '../application/common';
import { latestReleaseRequest, ReleaseRequestAction } from '../application/release-approval';
import {
  ChangeOperationStatus,
  ChangeOrderStatus,
  CreateProductionOrder,
  UpdateProductionOrder,
} from '../application/orders';
import { wip } from '../application/queries';
import {
  OrderRepository,
  RecordRepository,
  ReferenceRepository,
  SnapshotRepository,
} from '../infrastructure/repositories';

export function parseStatuses(
  raw: string | undefined,
  allowed: readonly string[],
): string[] | undefined {
  if (!raw) return undefined;
  const statuses = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unknown = statuses.filter((s) => !allowed.includes(s));
  if (unknown.length > 0) {
    throw new ValidationFailed('Unknown status', {
      violations: [
        { field: 'status', message: `Unknown status ${unknown.join(', ')}`, code: 'INVALID' },
      ],
    });
  }
  return statuses;
}

@Controller('api/v1/production-orders')
@ApiTags('production-orders')
export class OrdersController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  private read<T>(principal: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    requirePermission(principal, PERMISSIONS.ORDER_READ, { anySite: true });
    return this.db.tenantTx(principalScope(principal, PERMISSIONS.ORDER_READ), fn);
  }

  @Get()
  @ApiResult(page(ProductionOrder))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ProductionOrderListQuery)) query: z.output<typeof ProductionOrderListQuery>,
  ) {
    const now = new Date();
    const orders = await this.read(principal, (tx) =>
      new OrderRepository(tx).list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        siteId: query.site_id,
        statuses: parseStatuses(query.status, OrderStatus.options) as OrderStatus[] | undefined,
        itemId: query.item_id,
        q: query.q,
        delayedAt: query.delayed ? now : undefined,
      }),
    );
    return toPage(orders, query.limit, (o) => orderView(o, now));
  }

  @Get(':id')
  @ApiResult(ProductionOrder)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const order = await this.read(principal, (tx) => new OrderRepository(tx).get(id));
    reply.header('etag', `"${order.version}"`);
    return orderView(order, new Date());
  }

  @Get(':id/operations')
  @ApiResult(z.array(OrderOperation))
  async operations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const exec = await readExecution(tx, await new OrderRepository(tx).get(id));
      const refs = await resourceRefs(
        tx,
        exec.operations.map((o) => o.def.workCenterId),
        exec.operations.map((o) => o.def.workstationId),
      );
      const now = new Date();
      return exec.operations.map((op) => operationView(exec, op, refs, now));
    });
  }

  @Get(':id/materials')
  @ApiResult(z.array(OrderMaterial))
  async materials(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      await new OrderRepository(tx).get(id);
      const rows = await new SnapshotRepository(tx).materials(id);
      const items = await new ReferenceRepository(tx).items(rows.map((m) => m.itemId));
      return rows.map((m) => materialView(m, items));
    });
  }

  @Get(':id/work-orders')
  @ApiResult(z.array(WorkOrder))
  async workOrders(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const exec = await readExecution(tx, await new OrderRepository(tx).get(id));
      return workOrderViews(tx, exec.workOrders, new Date());
    });
  }

  @Get(':id/records')
  @ApiResult(z.array(ProductionRecord))
  async records(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, async (tx) => {
      await new OrderRepository(tx).get(id);
      return recordViews(tx, await new RecordRepository(tx).list({ orderId: id, limit: 10_000 }));
    });
  }

  @Get(':id/progress')
  @ApiResult(OrderProgress)
  async progress(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) =>
      (await readExecution(tx, await new OrderRepository(tx).get(id))).progress(new Date()),
    );
  }

  @Get(':id/wip')
  @ApiResult(z.array(WipRow))
  async wip(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, async (tx) => {
      await new OrderRepository(tx).get(id);
      return wip(tx, 'operation', { orderId: id });
    });
  }

  /** Status history of the order, its operations and its work orders. */
  @Get(':id/history')
  @ApiResult(z.array(StateTransition))
  async history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, async (tx) => {
      const exec = await readExecution(tx, await new OrderRepository(tx).get(id));
      return transitionHistory(tx, this.db.platform, [
        id,
        ...exec.operations.map((o) => o.id),
        ...exec.workOrders.map((w) => w.id),
      ]);
    });
  }

  @Post()
  @ApiCommand({ body: CreateProductionOrderBody, response: ProductionOrder, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateProductionOrder, body, principal, request, reply, {
      location: (data) => `/api/v1/production-orders/${String(data.id)}`,
    });
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateProductionOrderBody, response: ProductionOrder })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateProductionOrderBody)) body: z.output<typeof UpdateProductionOrderBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      UpdateProductionOrder,
      { ...body, order_id: id },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  /** POST /production-orders/{id}/operations/{opId}/complete | skip (If-Match: operation version). */
  @Post(':id/operations/:opId/:action')
  @ApiCommand({ body: StatusActionBody, response: z.object({ order: ProductionOrder }) })
  async operationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('opId', new UuidPipe()) opId: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(OPERATION_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown operation action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeOperationStatus,
      { order_id: id, operation_id: opId, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  /** The order's latest release request (J §13.1); null when it never needed one. */
  @Get(':id/release-request')
  async releaseRequest(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => ({
      release_request: await latestReleaseRequest(tx, id, principal),
    }));
  }

  /** POST /production-orders/{id}/release-request/approve | reject | cancel. */
  @Post(':id/release-request/:action')
  async releaseRequestAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() body: { comments?: string | null } | undefined,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!['approve', 'reject', 'cancel'].includes(action)) {
      throw new NotFound(`Unknown release request action '${action}'`, {
        code: 'ACTION_NOT_FOUND',
      });
    }
    return runCommand(
      this.bus,
      ReleaseRequestAction,
      { order_id: id, action, comments: body?.comments ?? null },
      principal,
      request,
      reply,
    );
  }

  /** POST /production-orders/{id}/confirm | reopen | … | cancel (If-Match required). */
  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: ProductionOrder })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(ORDER_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown order action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeOrderStatus,
      { order_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
