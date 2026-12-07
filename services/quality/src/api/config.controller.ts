/**
 * Configuration (plan §7): policy, checkpoint types, the defect / root-cause taxonomy, the
 * checkpoint library and approval delegations.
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
import { QualityCatalogStatus, QualityCodeQuery } from '@mom/contracts';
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
import {
  CreateCheckpointTemplate,
  CreateCheckpointType,
  CreateDelegation,
  CreateQualityCode,
  getPolicy,
  getTemplate,
  listCheckpointTypes,
  listCodes,
  listDelegations,
  listTemplates,
  PutPolicy,
  RevokeDelegation,
  SeedCheckpointTypes,
  SeedQualityCodes,
  SetCheckpointTemplateStatus,
  SetCheckpointTypeStatus,
  SetQualityCodeStatus,
  UpdateCheckpointTemplate,
  UpdateCheckpointType,
  UpdateQualityCode,
} from '../application/catalog';
import { PERMISSIONS as P } from '../application/common';
import { Api, at, body, checkAction, withEtag } from './support';

const STATUS_ACTIONS = ['activate', 'deactivate'] as const;
const StatusQuery = z.object({
  status: QualityCatalogStatus.optional(),
  q: z.string().max(100).optional(),
});

@Controller('api/v1/quality')
@ApiTags('quality-config')
export class ConfigController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- policy --------------------------------------------------------------------------------------
  @Get('policy')
  policy(
    @CurrentPrincipal() principal: Principal,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) =>
      withEtag(reply, await getPolicy(tx)),
    );
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(PutPolicy, b ?? {}, principal, request, reply);
  }

  // -- checkpoint types ----------------------------------------------------------------------------
  @Get('checkpoint-types')
  types(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StatusQuery)) q: z.output<typeof StatusQuery>,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({
      items: await listCheckpointTypes(tx, q.status),
    }));
  }

  @Post('checkpoint-types')
  createType(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateCheckpointType, b, principal, request, reply, {
      location: at('checkpoint-types'),
    });
  }

  @Post('checkpoint-types/seed-defaults')
  seedTypes(
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SeedCheckpointTypes, {}, principal, request, reply);
  }

  @Patch('checkpoint-types/:id')
  updateType(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateCheckpointType, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('checkpoint-types/:id/:action')
  typeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(SetCheckpointTypeStatus, { id, action: a }, principal, request, reply);
  }

  // -- taxonomy codes ------------------------------------------------------------------------------
  @Get('codes')
  codes(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(QualityCodeQuery)) q: z.output<typeof QualityCodeQuery>,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({ items: await listCodes(tx, q) }));
  }

  @Post('codes')
  createCode(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateQualityCode, b, principal, request, reply, { location: at('codes') });
  }

  @Post('codes/seed-defaults')
  seedCodes(
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SeedQualityCodes, {}, principal, request, reply);
  }

  @Patch('codes/:id')
  updateCode(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateQualityCode, { id, changes: b ?? {} }, principal, request, reply);
  }

  @Post('codes/:id/:action')
  codeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(SetQualityCodeStatus, { id, action: a }, principal, request, reply);
  }

  // -- checkpoint library --------------------------------------------------------------------------
  @Get('checkpoints')
  checkpoints(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(StatusQuery)) q: z.output<typeof StatusQuery>,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) => ({
      items: await listTemplates(tx, q),
    }));
  }

  @Post('checkpoints')
  createCheckpoint(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateCheckpointTemplate, b, principal, request, reply, {
      location: at('checkpoints'),
    });
  }

  @Get('checkpoints/:id')
  checkpoint(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PLAN_READ, async (tx) =>
      withEtag(reply, await getTemplate(tx, id)),
    );
  }

  @Patch('checkpoints/:id')
  updateCheckpoint(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      UpdateCheckpointTemplate,
      { id, changes: b ?? {} },
      principal,
      request,
      reply,
    );
  }

  @Post('checkpoints/:id/:action')
  checkpointStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(SetCheckpointTemplateStatus, { id, action: a }, principal, request, reply);
  }

  // -- delegations ---------------------------------------------------------------------------------
  @Get('delegations')
  delegations(@CurrentPrincipal() principal: Principal) {
    return this.api.read(principal, P.APPROVAL_DECIDE, async (tx) => ({
      items: await listDelegations(tx, principal.id, principal.hasAnyPermission(P.CONFIG_MANAGE)),
    }));
  }

  @Post('delegations')
  createDelegation(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateDelegation, b, principal, request, reply, {
      location: at('delegations'),
    });
  }

  @Post('delegations/:id/revoke')
  revokeDelegation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RevokeDelegation, { id, ...body({}) }, principal, request, reply);
  }
}
