/** Machine performance, OEE and the downtime registry (plan §7). */
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { CpDowntimeListQuery, DOWNTIME_ACTIONS, PerformanceQuery } from '@mom/contracts';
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
  downtimeAnalysis,
  DowntimeActionCommand,
  getDowntime,
  listDowntime,
  RecordDowntime,
} from '../application/downtime';
import {
  CalculatePerformance,
  machinePerformanceList,
  machinePeriods,
  oeeAggregate,
  oeeLossAnalysis,
  oeeTrend,
  reliabilityList,
} from '../application/machine-performance';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
type Perf = z.output<typeof PerformanceQuery>;
type DowntimeQ = z.output<typeof CpDowntimeListQuery>;

@Controller(BASE)
@ApiTags('cost-performance-performance')
export class PerformanceController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- machines ----------------------------------------------------------------------------------
  @Get('machine-performance')
  machines(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PerformanceQuery)) q: Perf) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) =>
      machinePerformanceList(tx, q, this.api.now()),
    );
  }

  @Get('machine-performance/reliability')
  reliability(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PerformanceQuery)) q: Perf) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => reliabilityList(tx, q, this.api.now()));
  }

  @Post('machine-performance/calculate')
  calculate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CalculatePerformance, body(b), p, rq, rp);
  }

  @Get('machine-performance/:machineId')
  machine(
    @CurrentPrincipal() p: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(PerformanceQuery)) q: Perf,
  ) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) =>
      machinePeriods(tx, machineId, q, this.api.now()),
    );
  }

  // -- OEE ---------------------------------------------------------------------------------------
  @Get('oee')
  oee(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PerformanceQuery)) q: Perf) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => oeeAggregate(tx, q, this.api.now()));
  }

  @Get('oee/trends')
  trends(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PerformanceQuery)) q: Perf) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => oeeTrend(tx, q, this.api.now()));
  }

  @Get('oee/loss-analysis')
  losses(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PerformanceQuery)) q: Perf) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => oeeLossAnalysis(tx, q, this.api.now()));
  }

  // -- downtime ----------------------------------------------------------------------------------
  @Get('downtime-events')
  downtime(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CpDowntimeListQuery)) q: DowntimeQ,
  ) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => listDowntime(tx, q, this.api.now()));
  }

  @Post('downtime-events')
  record(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RecordDowntime, body(b), p, rq, rp, { location: at('downtime-events') });
  }

  @Get('downtime-events/:id')
  incident(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.PERFORMANCE_READ, async (tx) =>
      withEtag(rp, await getDowntime(tx, id, this.api.now())),
    );
  }

  @Post('downtime-events/:id/:action')
  act(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, DOWNTIME_ACTIONS);
    return this.api.run(DowntimeActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  @Get('downtime-analysis')
  analysis(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CpDowntimeListQuery)) q: DowntimeQ,
  ) {
    return this.api.read(p, P.PERFORMANCE_READ, (tx) => downtimeAnalysis(tx, q, this.api.now()));
  }
}
