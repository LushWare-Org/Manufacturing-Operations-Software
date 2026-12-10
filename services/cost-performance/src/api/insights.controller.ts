/** Insights: anomalies found by the detectors and observations by agents or people (plan §12.4). */
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { INSIGHT_ACTIONS, InsightListQuery } from '@mom/contracts';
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
  CreateInsight,
  DetectInsights,
  getInsight,
  InsightActionCommand,
  listInsights,
} from '../application/insights';
import { Api, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const READERS = [P.COST_READ, P.PERFORMANCE_READ];

@Controller(BASE)
@ApiTags('cost-performance-insights')
export class InsightsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('insights')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(InsightListQuery)) q: z.output<typeof InsightListQuery>,
  ) {
    return this.api.readAny(p, READERS, (tx) => listInsights(tx, q, p));
  }

  @Post('insights')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateInsight, b, p, rq, rp);
  }

  @Post('insights/detect')
  detect(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(DetectInsights, b ?? {}, p, rq, rp);
  }

  @Get('insights/:id')
  async one(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return withEtag(rp, await this.api.readAny(p, READERS, (tx) => getInsight(tx, id, p)));
  }

  @Post('insights/:id/:action')
  act(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, INSIGHT_ACTIONS);
    return this.api.run(InsightActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
