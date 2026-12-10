/** Scheduling runs, schedules, versions, Gantt and manual edits (plan §7). */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  CompareQuery,
  GanttQuery,
  ProductionScheduleListQuery,
  RunListQuery,
  SCHEDULE_ACTIONS,
  VERSION_ACTIONS,
} from '@mom/contracts';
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
import { CancelRun, CreateRun, listRuns, runDetail } from '../application/runs';
import {
  compareVersions,
  CreateSchedule,
  gantt,
  listSchedules,
  MoveOperation,
  ScheduleActionCommand,
  scheduleActuals,
  scheduleDetail,
  VersionActionCommand,
  versionDetail,
} from '../application/schedules';
import { one } from '../infrastructure/sql';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;

@Controller(BASE)
@ApiTags('planning-schedules')
export class SchedulesController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- runs --------------------------------------------------------------------------------------
  @Post('scheduling-runs')
  createRun(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRun, b, p, rq, rp, { location: at('scheduling-runs') });
  }

  @Get('scheduling-runs')
  runs(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(RunListQuery)) q: z.output<typeof RunListQuery>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => listRuns(tx, q));
  }

  @Get('scheduling-runs/:id')
  run(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => runDetail(tx, id));
  }

  /** The run and the draft version it produced. */
  @Get('scheduling-runs/:id/results')
  results(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.SCHEDULE_READ, async (tx) => {
      const run = await runDetail(tx, id);
      const version = run.result_version_id ? await versionDetail(tx, run.result_version_id) : null;
      return { run, version };
    });
  }

  @Post('scheduling-runs/:id/cancel')
  cancelRun(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CancelRun, { id }, p, rq, rp);
  }

  // -- schedules ---------------------------------------------------------------------------------
  @Get('schedules')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ProductionScheduleListQuery))
    q: z.output<typeof ProductionScheduleListQuery>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => listSchedules(tx, q));
  }

  @Post('schedules')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateSchedule, b, p, rq, rp, { location: at('schedules') });
  }

  @Get('schedules/:id')
  detail(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, async (tx) =>
      withEtag(rp, await scheduleDetail(tx, id)),
    );
  }

  @Get('schedules/:id/gantt')
  gantt(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(GanttQuery)) q: z.output<typeof GanttQuery>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => gantt(tx, id, q, this.api.now()));
  }

  @Get('schedules/:id/actuals')
  actuals(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => scheduleActuals(tx, id));
  }

  @Post('schedules/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, SCHEDULE_ACTIONS);
    return this.api.run(ScheduleActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- versions ----------------------------------------------------------------------------------
  @Get('schedule-versions/compare')
  compare(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CompareQuery)) q: z.output<typeof CompareQuery>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => compareVersions(tx, q.base, q.target));
  }

  @Get('schedule-versions/:id')
  version(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, async (tx) =>
      withEtag(rp, await versionDetail(tx, id)),
    );
  }

  @Post('schedule-versions/:id/:action')
  versionAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, VERSION_ACTIONS);
    return this.api.run(VersionActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  /** Move / reassign / pin an operation of a draft version (If-Match = the version's version). */
  @Patch('scheduled-operations/:id')
  async move(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const op = await this.api.read(p, P.SCHEDULE_READ, (tx) =>
      one<{ version_id: string }>(
        tx,
        sql`SELECT version_id FROM planning.scheduled_operation WHERE id = ${id}`,
      ),
    );
    if (!op) throw notFound('OPERATION_NOT_FOUND', 'Scheduled operation not found');
    return this.api.run(
      MoveOperation,
      { ...body(b), id: op.version_id, operation_id: id },
      p,
      rq,
      rp,
      { versioned: true },
    );
  }
}
