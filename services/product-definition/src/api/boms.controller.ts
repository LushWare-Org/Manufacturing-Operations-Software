/**
 * BOM endpoints (gateway routes /api/v1/boms, /api/v1/items/{id}/boms|where-used).
 * Reads are resources; writes are commands (Idempotency-Key; If-Match on changes to
 * an existing revision); lifecycle transitions are explicit action endpoints.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  Bom,
  BomExplosion,
  BomLineInput,
  CreateBomBody,
  DEFINITION_ACTIONS,
  DefinitionListQuery,
  DuplicateBomBody,
  ExplodeQuery,
  StateTransition,
  StatusActionBody,
  UpdateBomBody,
  UpdateBomLineBody,
  ValidationReport,
  WhereUsedEntry,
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
  AddBomLine,
  BOM_PERMISSIONS,
  ChangeBomStatus,
  CreateBom,
  CreateBomRevision,
  DuplicateBom,
  RemoveBomLine,
  UpdateBom,
  UpdateBomLine,
  bomView,
} from '../application/boms';
import { explode, whereUsed } from '../application/structure';
import { bomProblems } from '../application/validation';
import { LIVE_STATUSES } from '../domain/definition';
import { BomRepository } from '../infrastructure/bom.repository';
import { ReferenceRepository } from '../infrastructure/reference.repository';

const location = (data: Record<string, unknown>) => `/api/v1/boms/${String(data.id)}`;
const today = () => new Date().toISOString().slice(0, 10);

@Controller('api/v1')
@ApiTags('boms')
export class BomsController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
  ) {}

  private read<T>(principal: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    requirePermission(principal, BOM_PERMISSIONS.READ);
    return this.db.tenantTx(principal.tenantId, fn);
  }

  private async list(principal: Principal, query: z.output<typeof DefinitionListQuery>) {
    return this.read(principal, async (tx) => {
      const repo = new BomRepository(tx);
      const boms = await repo.list({
        after: decodeCursor(query.cursor),
        limit: query.limit + 1,
        itemId: query.item_id,
        status: query.status,
        q: query.q,
      });
      const counts = await repo.lineCounts(boms.map((b) => b.id));
      const views = await Promise.all(boms.map((b) => bomView(tx, b, counts.get(b.id) ?? 0)));
      return toPage(views, query.limit, (v) => v);
    });
  }

  @Get('boms')
  @ApiResult(page(Bom))
  async listBoms(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DefinitionListQuery)) query: z.output<typeof DefinitionListQuery>,
  ) {
    return this.list(principal, query);
  }

  @Get('items/:id/boms')
  @ApiResult(page(Bom))
  async itemBoms(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(DefinitionListQuery)) query: z.output<typeof DefinitionListQuery>,
  ) {
    return this.list(principal, { ...query, item_id: id });
  }

  @Get('items/:id/where-used')
  @ApiResult(z.array(WhereUsedEntry))
  async whereUsed(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const item = (await new ReferenceRepository(tx).items([id])).get(id);
      if (!item) throw new NotFound(`Item ${id} not found`, { code: 'ITEM_NOT_FOUND' });
      return whereUsed(tx, id, LIVE_STATUSES);
    });
  }

  @Get('boms/:id')
  @ApiResult(Bom)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const view = await this.read(principal, async (tx) =>
      bomView(tx, await new BomRepository(tx).get(id)),
    );
    reply.header('etag', `"${view.version}"`);
    return view;
  }

  @Get('boms/:id/revisions')
  @ApiResult(z.array(Bom))
  async revisions(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const repo = new BomRepository(tx);
      const bom = await repo.get(id);
      const revisions = await repo.revisions(bom.bomNumber);
      const counts = await repo.lineCounts(revisions.map((r) => r.id));
      return Promise.all(revisions.map((r) => bomView(tx, r, counts.get(r.id) ?? 0)));
    });
  }

  @Get('boms/:id/validate')
  @ApiResult(ValidationReport)
  async validate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, async (tx) => {
      const problems = await bomProblems(
        new ReferenceRepository(tx),
        await new BomRepository(tx).get(id),
      );
      return { valid: problems.length === 0, problems };
    });
  }

  @Get('boms/:id/explode')
  @ApiResult(BomExplosion)
  async explode(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(ExplodeQuery)) query: z.output<typeof ExplodeQuery>,
  ) {
    return this.read(principal, async (tx) =>
      explode(tx, await new BomRepository(tx).get(id), query.quantity, query.date ?? today()),
    );
  }

  @Get('boms/:id/history')
  @ApiResult(z.array(StateTransition))
  async history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, async (tx) => {
      await new BomRepository(tx).get(id);
      return transitionHistory(tx, this.db.platform, [id]);
    });
  }

  @Post('boms')
  @ApiCommand({ body: CreateBomBody, response: Bom, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateBom, body, principal, request, reply, { location });
  }

  @Patch('boms/:id')
  @ApiCommand({ body: UpdateBomBody, response: Bom })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(UpdateBomBody)) body: z.output<typeof UpdateBomBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, UpdateBom, { ...body, bom_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('boms/:id/lines')
  @ApiCommand({ body: BomLineInput, response: Bom, status: 201 })
  async addLine(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), bom_id: id };
    return runCommand(this.bus, AddBomLine, payload, principal, request, reply, {
      versioned: true,
    });
  }

  @Patch('boms/:id/lines/:lineId')
  @ApiCommand({ body: UpdateBomLineBody, response: Bom })
  async updateLine(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('lineId', new UuidPipe()) lineId: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), bom_id: id, line_id: lineId };
    return runCommand(this.bus, UpdateBomLine, payload, principal, request, reply, {
      versioned: true,
    });
  }

  @Delete('boms/:id/lines/:lineId')
  @ApiCommand({ response: Bom })
  async removeLine(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('lineId', new UuidPipe()) lineId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(
      this.bus,
      RemoveBomLine,
      { bom_id: id, line_id: lineId },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('boms/:id/revisions')
  @ApiCommand({ response: Bom, status: 201 })
  async newRevision(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return runCommand(this.bus, CreateBomRevision, { bom_id: id }, principal, request, reply, {
      location,
    });
  }

  @Post('boms/:id/duplicate')
  @ApiCommand({ body: DuplicateBomBody, response: Bom, status: 201 })
  async duplicate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const payload = { ...(body as object), bom_id: id };
    return runCommand(this.bus, DuplicateBom, payload, principal, request, reply, { location });
  }

  /** POST /boms/{id}/submit | return | approve | activate | archive (If-Match required). */
  @Post('boms/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: Bom })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    if (!(DEFINITION_ACTIONS as readonly string[]).includes(action)) {
      throw new NotFound(`Unknown BOM action '${action}'`, { code: 'ACTION_NOT_FOUND' });
    }
    return runCommand(
      this.bus,
      ChangeBomStatus,
      { bom_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
