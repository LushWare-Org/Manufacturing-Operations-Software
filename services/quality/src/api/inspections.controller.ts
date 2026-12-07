/** Inspections (plan §7): creation, result recording, retests, submission, review, re-inspection. */
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { type z } from 'zod';
import { InspectionListQuery } from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  transitionHistory,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type CommandDefinition,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { PERMISSIONS as P } from '../application/common';
import {
  CancelInspection,
  CreateInspection,
  inspectionDetail,
  listInspections,
  RecordResults,
  Reinspect,
  RetestResults,
  ReviewInspection,
  StartInspection,
  SubmitInspection,
} from '../application/inspections';
import { rows } from '../infrastructure/sql';
import { Api, at, body, checkAction, withEtag } from './support';

const ACTIONS: Record<string, CommandDefinition> = {
  start: StartInspection,
  'record-results': RecordResults,
  retest: RetestResults,
  submit: SubmitInspection,
  review: ReviewInspection,
  cancel: CancelInspection,
  reinspect: Reinspect,
};

@Controller('api/v1/quality')
@ApiTags('quality-inspections')
export class InspectionsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('inspections')
  list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(InspectionListQuery)) q: z.output<typeof InspectionListQuery>,
  ) {
    return this.api.read(principal, P.INSPECTION_READ, (tx) => listInspections(tx, q));
  }

  @Post('inspections')
  create(
    @CurrentPrincipal() principal: Principal,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.run(CreateInspection, b, principal, request, reply, {
      location: at('inspections'),
    });
  }

  @Get('inspections/:id')
  detail(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.api.read(principal, P.INSPECTION_READ, async (tx) =>
      withEtag(reply, await inspectionDetail(tx, id)),
    );
  }

  @Get('inspections/:id/history')
  history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(principal, P.INSPECTION_READ, async (tx) => {
      const visible = await rows(tx, sql`SELECT 1 FROM quality.inspection WHERE id = ${id}`);
      return {
        items: visible.length ? await transitionHistory(tx, this.api.db.platform, [id]) : [],
      };
    });
  }

  @Post('inspections/:id/:action')
  action(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const a = checkAction(action, Object.keys(ACTIONS));
    const payload = a === 'start' ? { id } : { id, body: body(b) };
    return this.api.run(ACTIONS[a]!, payload, principal, request, reply, {
      ...(a === 'reinspect' ? { location: at('inspections') } : {}),
    });
  }
}
