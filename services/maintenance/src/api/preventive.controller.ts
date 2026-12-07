/**
 * Preventive maintenance (plan §7): procedures, plans, schedules (per machine), occurrences and
 * the upcoming / overdue views. Reads need maintenance.preventive.read; changes preventive.manage.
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
import { OccurrenceListQuery, PlanListQuery, ScheduleListQuery } from '@mom/contracts';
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
import { PERMISSIONS as P } from '../application/common';
import {
  ChangePlanStatus,
  ChangeProcedureStatus,
  ChangeScheduleStatus,
  CreatePlan,
  CreateProcedure,
  CreateSchedule,
  GenerateOccurrence,
  listOccurrences,
  listPlans,
  listProcedures,
  listSchedules,
  planDetail,
  procedureDetail,
  SetPlanParts,
  SetProcedureSteps,
  SkipOccurrence,
  UpdatePlan,
  UpdateProcedure,
  UpdateSchedule,
  upcoming,
} from '../application/preventive';
import { Api, at, body, checkAction, withEtag } from './support';

const ProcedureQuery = z.object({
  status: z.string().max(20).optional(),
  q: z.string().max(100).optional(),
});
const UpcomingQuery = z.object({
  site_id: z.uuid().optional(),
  machine_id: z.uuid().optional(),
  days: z.coerce.number().int().min(1).max(366).default(30),
});
const PROCEDURE_ACTIONS = ['activate', 'retire'] as const;
const PLAN_ACTIONS = ['activate', 'suspend', 'retire'] as const;
const SCHEDULE_ACTIONS = ['suspend', 'resume'] as const;

@Controller('api/v1/maintenance')
@ApiTags('maintenance-preventive')
export class PreventiveController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- procedures ----------------------------------------------------------------------------------
  @Get('procedures')
  procedures(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ProcedureQuery)) q: z.output<typeof ProcedureQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) => listProcedures(tx, q));
  }

  @Post('procedures')
  createProcedure(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateProcedure, b, principal, request, reply, {
      location: at('procedures'),
    });
  }

  @Get('procedures/:id')
  procedure(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PM_READ, async (tx) =>
      withEtag(reply, await procedureDetail(tx, id)),
    );
  }

  @Patch('procedures/:id')
  updateProcedure(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateProcedure, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Put('procedures/:id/steps')
  setSteps(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SetProcedureSteps, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('procedures/:id/:action')
  procedureStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, PROCEDURE_ACTIONS);
    return this.api.run(ChangeProcedureStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- plans ---------------------------------------------------------------------------------------
  @Get('preventive-plans')
  plans(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(PlanListQuery)) q: z.output<typeof PlanListQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) => listPlans(tx, q));
  }

  @Post('preventive-plans')
  createPlan(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreatePlan, b, principal, request, reply, {
      location: at('preventive-plans'),
    });
  }

  @Get('preventive-plans/:id')
  plan(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.PM_READ, async (tx) =>
      withEtag(reply, await planDetail(tx, id, this.api.now())),
    );
  }

  @Patch('preventive-plans/:id')
  updatePlan(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdatePlan, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Put('preventive-plans/:id/parts')
  setParts(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SetPlanParts, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('preventive-plans/:id/schedules')
  createSchedule(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateSchedule, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('preventive-plans/:id/:action')
  planStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, PLAN_ACTIONS);
    return this.api.run(
      ChangePlanStatus,
      { ...body(b), id, action: a },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- schedules -----------------------------------------------------------------------------------
  @Get('schedules')
  schedules(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ScheduleListQuery)) q: z.output<typeof ScheduleListQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) => listSchedules(tx, q, this.api.now()));
  }

  @Get('schedules/upcoming')
  upcoming(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(UpcomingQuery)) q: z.output<typeof UpcomingQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) => upcoming(tx, q, this.api.now()));
  }

  @Get('schedules/overdue')
  overdue(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(OccurrenceListQuery)) q: z.output<typeof OccurrenceListQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) =>
      listOccurrences(tx, { ...q, status: 'open', overdue: true }),
    );
  }

  @Patch('schedules/:id')
  updateSchedule(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateSchedule, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('schedules/:id/generate')
  generate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(GenerateOccurrence, { id }, principal, request, reply);
  }

  @Post('schedules/:id/:action')
  scheduleStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, SCHEDULE_ACTIONS);
    return this.api.run(ChangeScheduleStatus, { id, action: a }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- occurrences ---------------------------------------------------------------------------------
  @Get('occurrences')
  occurrences(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(OccurrenceListQuery)) q: z.output<typeof OccurrenceListQuery>,
  ) {
    return this.api.read(principal, P.PM_READ, (tx) => listOccurrences(tx, q));
  }

  @Post('occurrences/:id/skip')
  skip(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SkipOccurrence, { ...body(b), id }, principal, request, reply);
  }
}
