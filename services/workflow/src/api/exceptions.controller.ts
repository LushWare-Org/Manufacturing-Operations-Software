/** Operational exceptions, exception types, escalations and escalation policies (plan §7). */
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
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
import type { z } from 'zod';
import { WF_EXCEPTION_ACTIONS, WfEscalationListQuery, WfExceptionListQuery } from '@mom/contracts';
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
  AcknowledgeEscalation,
  listPolicies,
  PutEscalationPolicy,
} from '../application/escalations';
import {
  AddCorrectiveAction,
  AddExceptionLink,
  AddExceptionNote,
  AssignException,
  CreateException,
  ExceptionActionCommand,
  exceptionDetail,
  listExceptions,
  listExceptionTypes,
  PutExceptionType,
  RemoveExceptionLink,
  RequestExceptionApproval,
  UpdateCorrectiveAction,
} from '../application/exceptions';
import { listEscalations } from '../application/views';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('workflow-exceptions-escalations')
export class ExceptionsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- exceptions --------------------------------------------------------------------------------
  @Get('exceptions')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfExceptionListQuery)) q: z.output<typeof WfExceptionListQuery>,
  ) {
    return this.api.read(p, P.EXCEPTION_READ, (tx) => listExceptions(tx, q, p, this.api.now()));
  }

  @Post('exceptions')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateException, b, p, rq, rp, { location: at('exceptions') });
  }

  @Get('exceptions/:id')
  detail(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.EXCEPTION_READ, async (tx) =>
      withEtag(rp, await exceptionDetail(tx, id, this.api.now())),
    );
  }

  @Post('exceptions/:id/assign')
  @HttpCode(200)
  assign(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AssignException, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('exceptions/:id/notes')
  note(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddExceptionNote, { ...body(b), id }, p, rq, rp);
  }

  @Post('exceptions/:id/corrective-actions')
  addAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddCorrectiveAction, { ...body(b), id }, p, rq, rp);
  }

  @Patch('corrective-actions/:id')
  updateAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateCorrectiveAction, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('exceptions/:id/links')
  link(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AddExceptionLink, { ...body(b), id }, p, rq, rp);
  }

  @Delete('exceptions/:id/links/:linkId')
  unlink(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('linkId', new UuidPipe()) linkId: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RemoveExceptionLink, { id, link_id: linkId }, p, rq, rp);
  }

  @Post('exceptions/:id/request-approval')
  approval(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RequestExceptionApproval, { ...body(b), id }, p, rq, rp);
  }

  @Post('exceptions/:id/:action')
  @HttpCode(200)
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, WF_EXCEPTION_ACTIONS);
    return this.api.run(ExceptionActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- exception types ---------------------------------------------------------------------------
  @Get('exception-types')
  types(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, [P.EXCEPTION_READ, P.CONFIG_MANAGE], async (tx) => ({
      items: await listExceptionTypes(tx),
    }));
  }

  @Put('exception-types/:code')
  putType(
    @CurrentPrincipal() p: Principal,
    @Param('code') code: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutExceptionType, { ...body(b), code }, p, rq, rp);
  }

  // -- escalations -------------------------------------------------------------------------------
  @Get('escalations')
  escalations(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(WfEscalationListQuery)) q: z.output<typeof WfEscalationListQuery>,
  ) {
    return this.api.read(p, P.ESCALATION_READ, (tx) => listEscalations(tx, q));
  }

  @Post('escalations/:id/acknowledge')
  @HttpCode(200)
  acknowledge(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(AcknowledgeEscalation, { id }, p, rq, rp, { versioned: true });
  }

  @Get('escalation-policies')
  policies(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(
      p,
      [P.ESCALATION_READ, P.CONFIG_MANAGE, P.DEFINITION_READ],
      async (tx) => ({
        items: await listPolicies(tx),
      }),
    );
  }

  @Put('escalation-policies/:code')
  putPolicy(
    @CurrentPrincipal() p: Principal,
    @Param('code') code: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutEscalationPolicy, { ...body(b), code }, p, rq, rp);
  }
}
