/**
 * Item endpoints (gateway route: /api/v1/items → product-definition-service).
 *
 * Reads are resource-oriented. Writes are commands: POST creates, PATCH edits
 * details (If-Match required), and lifecycle transitions are explicit action
 * endpoints (`POST /items/{id}/block`). There is no generic status PATCH (docs/03 §3.6).
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  CreateItemBody,
  ITEM_ACTIONS,
  Item as ItemResource,
  ItemListQuery,
  StatusActionBody,
  UpdateItemBody,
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
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { ChangeItemStatus, CreateItem, UpdateItem, itemView } from '../application/items';
import { ItemRepository } from '../infrastructure/item.repository';

@Controller('api/v1/items')
@ApiTags('items')
export class ItemsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  @Get()
  @ApiResult(page(ItemResource))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ItemListQuery)) query: z.output<typeof ItemListQuery>,
  ) {
    requirePermission(principal, 'product_definition.item.read');
    const items = await this.db.tenantTx(principal.tenantId, (tx) =>
      new ItemRepository(tx).list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        itemType: query.item_type,
        status: query.status,
        q: query.q,
      }),
    );
    return toPage(items, query.limit, itemView);
  }

  @Get(':id')
  @ApiResult(ItemResource)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    requirePermission(principal, 'product_definition.item.read');
    const item = await this.db.tenantTx(principal.tenantId, (tx) => new ItemRepository(tx).get(id));
    reply.header('etag', `"${item.version}"`);
    return itemView(item);
  }

  @Post()
  @ApiCommand({ body: CreateItemBody, response: ItemResource, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateItem, body, principal, request, reply, {
      location: (data) => `/api/v1/items/${String(data.id)}`,
    });
  }

  @Patch(':id')
  @ApiCommand({ body: UpdateItemBody, response: ItemResource })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateItemBody)) body: z.output<typeof UpdateItemBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, UpdateItem, { ...body, item_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  /** Lifecycle actions: POST /items/{id}/block | /unblock | /obsolete (If-Match required). */
  @Post(':id/:action')
  @ApiCommand({ body: StatusActionBody, response: ItemResource })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(ITEM_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown item action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeItemStatus,
      { item_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
