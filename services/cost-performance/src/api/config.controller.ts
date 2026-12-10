/** Policy, status classification, downtime reasons, calendars, ideal cycle times, runs and data quality (plan §7). */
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
import type { z } from 'zod';
import { CalculationRunListQuery, DataQualityListQuery } from '@mom/contracts';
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
import { notFound, PERMISSIONS as P } from '../application/common';
import {
  CreateDowntimeReason,
  CreateIdealCycleTime,
  getCalendar,
  getPolicy,
  listIdealCycleTimes,
  listReasons,
  loadClassificationRows,
  PutCalendar,
  PutStatusClassifications,
  UpdateDowntimeReason,
  UpdateIdealCycleTime,
  UpdatePolicy,
} from '../application/config';
import { getRun, listIssues, listRuns, ResolveIssue } from '../application/runs';
import { Api, BASE, body, IdealQ, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;

/** Configuration is read by everyone who reads or configures costs and performance. */
const CONFIG_READERS = [
  P.CONFIG_MANAGE,
  P.COST_READ,
  P.PERFORMANCE_READ,
  P.RATE_READ,
  P.DOWNTIME_RECORD,
];
const RUN_READERS = [P.CALCULATION_RUN, P.COST_READ, P.PERFORMANCE_READ, P.AUDIT_READ];

@Controller(BASE)
@ApiTags('cost-performance-configuration')
export class ConfigController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- policy and classification -----------------------------------------------------------------
  @Get('policy')
  async policy(@CurrentPrincipal() p: Principal, @Res({ passthrough: true }) rp: Rp) {
    return withEtag(rp, await this.api.readAny(p, CONFIG_READERS, (tx) => getPolicy(tx)));
  }

  @Put('policy')
  putPolicy(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    // the policy exists implicitly (defaults); If-Match is checked when sent
    return this.api.run(UpdatePolicy, b, p, rq, rp);
  }

  @Get('status-classifications')
  classifications(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => loadClassificationRows(tx));
  }

  @Put('status-classifications')
  putClassifications(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(PutStatusClassifications, b, p, rq, rp);
  }

  // -- downtime reasons --------------------------------------------------------------------------
  @Get('downtime-reasons')
  reasons(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listReasons(tx));
  }

  @Post('downtime-reasons')
  createReason(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateDowntimeReason, b, p, rq, rp);
  }

  @Patch('downtime-reasons/:id')
  updateReason(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateDowntimeReason, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- calendars ---------------------------------------------------------------------------------
  @Get('calendars/:siteId')
  calendar(
    @CurrentPrincipal() p: Principal,
    @Param('siteId', new UuidPipe()) siteId: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, CONFIG_READERS, async (tx) => {
      const c = await getCalendar(tx, siteId);
      if (!c)
        throw notFound(
          'CALENDAR_NOT_FOUND',
          'No performance calendar is configured for this plant',
        );
      return withEtag(rp, c);
    });
  }

  @Put('calendars/:siteId')
  putCalendar(
    @CurrentPrincipal() p: Principal,
    @Param('siteId', new UuidPipe()) siteId: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    // an upsert: If-Match is checked when sent (the first PUT creates the calendar)
    return this.api.run(PutCalendar, { ...body(b), site_id: siteId }, p, rq, rp);
  }

  // -- ideal cycle times -------------------------------------------------------------------------
  @Get('ideal-cycle-times')
  idealTimes(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(IdealQ)) q: z.output<typeof IdealQ>,
  ) {
    return this.api.readAny(p, CONFIG_READERS, (tx) => listIdealCycleTimes(tx, q));
  }

  @Post('ideal-cycle-times')
  createIdealTime(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateIdealCycleTime, b, p, rq, rp);
  }

  @Patch('ideal-cycle-times/:id')
  updateIdealTime(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateIdealCycleTime, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  // -- calculation runs and data quality ---------------------------------------------------------
  @Get('calculation-runs')
  runs(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CalculationRunListQuery)) q: z.output<typeof CalculationRunListQuery>,
  ) {
    return this.api.readAny(p, RUN_READERS, (tx) => listRuns(tx, q));
  }

  @Get('calculation-runs/:id')
  run(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.readAny(p, RUN_READERS, (tx) => getRun(tx, id));
  }

  @Get('data-quality-issues')
  issues(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(DataQualityListQuery)) q: z.output<typeof DataQualityListQuery>,
  ) {
    return this.api.readAny(p, RUN_READERS, (tx) => listIssues(tx, q));
  }

  @Post('data-quality-issues/:id/resolve')
  resolve(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ResolveIssue, { ...body(b), id }, p, rq, rp);
  }
}
