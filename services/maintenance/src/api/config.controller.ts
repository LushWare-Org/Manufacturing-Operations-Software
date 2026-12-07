/**
 * Configuration (plan §7): policy, work order types, failure codes, labour rates and teams.
 * Reads need maintenance.work_order.read (labour rates: cost.read); changes config.manage.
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
import { FailureCodeQuery } from '@mom/contracts';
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
  AddTeamMember,
  ChangeFailureCodeStatus,
  ChangeWorkOrderTypeStatus,
  CreateFailureCode,
  CreateLaborRate,
  CreateTeam,
  CreateWorkOrderType,
  getPolicy,
  listFailureCodes,
  listLaborRates,
  listTeams,
  listWorkOrderTypes,
  PutPolicy,
  RemoveTeamMember,
  SeedFailureCodes,
  SeedWorkOrderTypes,
  UpdateFailureCode,
  UpdateLaborRate,
  UpdateTeam,
  UpdateWorkOrderType,
} from '../application/catalog';
import { PERMISSIONS as P } from '../application/common';
import { Api, at, checkAction } from './support';

const STATUS_ACTIONS = ['activate', 'deactivate'] as const;
const TypeQuery = z.object({ status: z.string().max(20).optional() });
const RateQuery = z.object({ site_id: z.uuid().optional(), employee_id: z.uuid().optional() });
const TeamQuery = z.object({ site_id: z.uuid().optional() });

@Controller('api/v1/maintenance')
@ApiTags('maintenance-configuration')
export class ConfigController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- policy --------------------------------------------------------------------------------------
  @Get('policy')
  policy(@CurrentPrincipal() principal: Principal) {
    return this.api.read(principal, P.WO_READ, (tx) => getPolicy(tx));
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(PutPolicy, b, principal, request, reply, { versioned: true });
  }

  // -- work order types ----------------------------------------------------------------------------
  @Get('work-order-types')
  types(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(TypeQuery)) q: z.output<typeof TypeQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listWorkOrderTypes(tx, q.status));
  }

  @Post('work-order-types')
  createType(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateWorkOrderType, b, principal, request, reply, {
      location: at('work-order-types'),
    });
  }

  @Post('work-order-types/seed-defaults')
  seedTypes(
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SeedWorkOrderTypes, {}, principal, request, reply);
  }

  @Patch('work-order-types/:id')
  updateType(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateWorkOrderType, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('work-order-types/:id/:action')
  typeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(ChangeWorkOrderTypeStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- failure codes -------------------------------------------------------------------------------
  @Get('failure-codes')
  failureCodes(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(FailureCodeQuery)) q: z.output<typeof FailureCodeQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listFailureCodes(tx, q));
  }

  @Post('failure-codes')
  createFailureCode(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateFailureCode, b, principal, request, reply, {
      location: at('failure-codes'),
    });
  }

  @Post('failure-codes/seed-defaults')
  seedFailureCodes(
    @CurrentPrincipal() principal: Principal,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SeedFailureCodes, {}, principal, request, reply);
  }

  @Patch('failure-codes/:id')
  updateFailureCode(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateFailureCode, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('failure-codes/:id/:action')
  failureCodeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, STATUS_ACTIONS);
    return this.api.run(ChangeFailureCodeStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- labour rates --------------------------------------------------------------------------------
  @Get('labor-rates')
  laborRates(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(RateQuery)) q: z.output<typeof RateQuery>,
  ) {
    return this.api.read(principal, P.COST_READ, (tx) => listLaborRates(tx, q));
  }

  @Post('labor-rates')
  createLaborRate(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateLaborRate, b, principal, request, reply, {
      location: at('labor-rates'),
    });
  }

  @Patch('labor-rates/:id')
  updateLaborRate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateLaborRate, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- teams ---------------------------------------------------------------------------------------
  @Get('teams')
  teams(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(TeamQuery)) q: z.output<typeof TeamQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => listTeams(tx, q));
  }

  @Post('teams')
  createTeam(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateTeam, b, principal, request, reply, { location: at('teams') });
  }

  @Patch('teams/:id')
  updateTeam(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateTeam, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('teams/:id/members')
  addMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddTeamMember, { id, member: b ?? {} }, principal, request, reply);
  }

  @Post('teams/:id/members/:employeeId/remove')
  removeMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('employeeId', new UuidPipe()) employeeId: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      RemoveTeamMember,
      { id, employee_id: employeeId },
      principal,
      request,
      reply,
    );
  }
}
