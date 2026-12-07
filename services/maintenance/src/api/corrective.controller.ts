/**
 * Corrective maintenance (plan §7): breakdowns with milestones, defects, root cause analysis and
 * corrective actions, and downtime events with their phase intervals.
 */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type z } from 'zod';
import { BreakdownListQuery, DefectListQuery, DowntimeListQuery } from '@mom/contracts';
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
  AddBreakdownNote,
  AddCorrectiveAction,
  breakdownDetail,
  CancelBreakdown,
  CloseBreakdown,
  CompleteRca,
  CreateBreakdownWorkOrder,
  CreateDefectWorkOrder,
  CreateRca,
  DecideCorrectiveAction,
  DecideDefect,
  defectDetail,
  listBreakdowns,
  listDefects,
  rcaDetail,
  RecordBreakdownMilestone,
  ReportBreakdown,
  ReportDefect,
  ResolveBreakdown,
  UpdateCorrectiveAction,
  UpdateRca,
  VerifyBreakdown,
} from '../application/breakdowns';
import { PERMISSIONS as P } from '../application/common';
import {
  CreateDowntime,
  downtimeDetail,
  EndDowntime,
  listDowntime,
  SwitchDowntimePhase,
} from '../application/downtime';
import { Api, at, body, checkAction, withEtag } from './support';

const DEFECT_ACTIONS = ['defer', 'reject'] as const;
const CORRECTIVE_ACTIONS = ['complete', 'cancel'] as const;

@Controller('api/v1/maintenance')
@ApiTags('maintenance-corrective')
export class CorrectiveController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- breakdowns ----------------------------------------------------------------------------------
  @Get('breakdowns')
  breakdowns(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(BreakdownListQuery)) q: z.output<typeof BreakdownListQuery>,
  ) {
    return this.api.read(principal, P.BREAKDOWN_READ, (tx) =>
      listBreakdowns(tx, q, this.api.now()),
    );
  }

  @Post('breakdowns')
  report(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ReportBreakdown, b, principal, request, reply, {
      location: at('breakdowns'),
    });
  }

  @Get('breakdowns/:id')
  breakdown(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.BREAKDOWN_READ, async (tx) =>
      withEtag(reply, await breakdownDetail(tx, id, this.api.now())),
    );
  }

  @Post('breakdowns/:id/milestones')
  milestone(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(RecordBreakdownMilestone, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('breakdowns/:id/notes')
  note(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddBreakdownNote, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('breakdowns/:id/verify')
  verify(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(VerifyBreakdown, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('breakdowns/:id/resolve')
  resolve(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ResolveBreakdown, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('breakdowns/:id/close')
  close(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CloseBreakdown, { id }, principal, request, reply);
  }

  @Post('breakdowns/:id/cancel')
  cancel(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CancelBreakdown, { ...body(b), id }, principal, request, reply);
  }

  @Post('breakdowns/:id/create-work-order')
  breakdownWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateBreakdownWorkOrder, { id, body: b ?? {} }, principal, request, reply);
  }

  // -- defects -------------------------------------------------------------------------------------
  @Get('defects')
  defects(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DefectListQuery)) q: z.output<typeof DefectListQuery>,
  ) {
    return this.api.read(principal, P.BREAKDOWN_READ, (tx) => listDefects(tx, q));
  }

  @Post('defects')
  reportDefect(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(ReportDefect, b, principal, request, reply, { location: at('defects') });
  }

  @Get('defects/:id')
  defect(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.BREAKDOWN_READ, async (tx) =>
      withEtag(reply, await defectDetail(tx, id)),
    );
  }

  @Post('defects/:id/create-work-order')
  defectWorkOrder(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateDefectWorkOrder, { id, body: b ?? {} }, principal, request, reply);
  }

  @Post('defects/:id/:action')
  decideDefect(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, DEFECT_ACTIONS);
    return this.api.run(DecideDefect, { id, action: a, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  // -- root cause analysis -------------------------------------------------------------------------
  @Post('rca')
  createRca(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateRca, b, principal, request, reply, { location: at('rca') });
  }

  @Get('rca/:id')
  rca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.BREAKDOWN_READ, async (tx) =>
      withEtag(reply, await rcaDetail(tx, id)),
    );
  }

  @Patch('rca/:id')
  updateRca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(UpdateRca, { id, changes: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('rca/:id/complete')
  completeRca(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CompleteRca, { id }, principal, request, reply, { versioned: true });
  }

  @Post('rca/:id/actions')
  addAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(AddCorrectiveAction, { id, body: b ?? {} }, principal, request, reply);
  }

  @Patch('corrective-actions/:id')
  updateAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(
      UpdateCorrectiveAction,
      { id, changes: b ?? {} },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  @Post('corrective-actions/:id/:action')
  decideAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, CORRECTIVE_ACTIONS);
    return this.api.run(
      DecideCorrectiveAction,
      { id, action: a, body: b ?? {} },
      principal,
      request,
      reply,
      {
        versioned: true,
      },
    );
  }

  // -- downtime ------------------------------------------------------------------------------------
  @Get('downtime-events')
  downtime(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DowntimeListQuery)) q: z.output<typeof DowntimeListQuery>,
  ) {
    return this.api.read(principal, P.DOWNTIME_READ, (tx) => listDowntime(tx, q, this.api.now()));
  }

  @Post('downtime-events')
  createDowntime(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateDowntime, b, principal, request, reply, {
      location: at('downtime-events'),
    });
  }

  @Get('downtime-events/:id')
  downtimeEvent(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.DOWNTIME_READ, async (tx) =>
      withEtag(reply, await downtimeDetail(tx, id, this.api.now())),
    );
  }

  @Post('downtime-events/:id/phase')
  switchPhase(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(SwitchDowntimePhase, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('downtime-events/:id/end')
  endDowntime(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(EndDowntime, { id, body: b ?? {} }, principal, request, reply, {
      versioned: true,
    });
  }
}
