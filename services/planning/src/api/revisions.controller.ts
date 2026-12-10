/** Revisions, priorities, exceptions and reports (plan §7). */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  EXCEPTION_ACTIONS,
  ExceptionListQuery,
  PlanningDashboardQuery,
  PlanningReportQuery,
  PriorityImpactBody,
  PriorityListQuery,
  REVISION_ACTIONS,
  RevisionListQuery,
} from '@mom/contracts';
import { NotFound, type Clock } from '@mom/kernel';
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
import { ExceptionActionCommand, exceptionView, listExceptions } from '../application/exceptions';
import {
  listPriorities,
  OverridePriority,
  priorityHistory,
  priorityImpact,
  priorityOf,
  RecalculatePriorities,
  SetPriority,
} from '../application/priorities';
import { dashboard, kpis } from '../application/reports';
import {
  CreateRevision,
  listRevisions,
  revisionDetail,
  RevisionActionCommand,
  revisionsOf,
} from '../application/revisions';
import { Api, at, BASE, body, checkAction, readEnv, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const REPORTS = [
  'kpis',
  'schedule-adherence',
  'utilization',
  'revisions',
  'material-readiness',
] as const;
/** Which KPI keys each named report shows. */
const REPORT_KPIS: Record<string, readonly string[]> = {
  'schedule-adherence': ['schedule_adherence', 'on_time_completion', 'plan_attainment'],
  utilization: ['capacity_utilization'],
  revisions: [
    'schedule_stability',
    'revisions',
    'run_success',
    'run_duration',
    'exceptions_raised',
    'exception_resolution',
  ],
};

@Controller(BASE)
@ApiTags('planning-revisions-priorities-exceptions')
export class RevisionsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- revisions ---------------------------------------------------------------------------------
  @Post('schedules/:id/revisions')
  createRevision(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRevision, { ...body(b), schedule_id: id }, p, rq, rp, {
      location: at('schedule-revisions'),
    });
  }

  @Get('schedules/:id/revisions')
  scheduleRevisions(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => revisionsOf(tx, id));
  }

  @Get('schedule-revisions')
  revisions(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(RevisionListQuery)) q: z.output<typeof RevisionListQuery>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) => listRevisions(tx, q));
  }

  @Get('schedule-revisions/:id')
  revision(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, async (tx) =>
      withEtag(rp, await revisionDetail(tx, id)),
    );
  }

  @Get('schedule-revisions/:id/impact')
  impact(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.SCHEDULE_READ, async (tx) => {
      const r = await revisionDetail(tx, id);
      return { revision_id: r.id, impact: r.impact, changes: r.changes };
    });
  }

  @Post('schedule-revisions/:id/:action')
  revisionAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, REVISION_ACTIONS);
    return this.api.run(RevisionActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- priorities --------------------------------------------------------------------------------
  @Get('production-priorities')
  priorities(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(PriorityListQuery)) q: z.output<typeof PriorityListQuery>,
  ) {
    return this.api.read(p, P.PLAN_READ, (tx) => listPriorities(tx, q, this.api.now()));
  }

  @Post('production-priorities')
  setPriority(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(SetPriority, b, p, rq, rp);
  }

  @Post('production-priorities/recalculate')
  recalculate(@CurrentPrincipal() p: Principal, @Req() rq: Rq, @Res({ passthrough: true }) rp: Rp) {
    return this.api.run(RecalculatePriorities, {}, p, rq, rp);
  }

  @Get('production-orders/:id/priority')
  priority(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.PLAN_READ, async (tx) =>
      withEtag(rp, await priorityOf(tx, id, this.api.now())),
    );
  }

  @Post('production-orders/:id/priority')
  override(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(OverridePriority, { ...body(b), production_order_id: id }, p, rq, rp);
  }

  @Get('production-orders/:id/priority-history')
  history(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.PLAN_READ, (tx) => priorityHistory(tx, id));
  }

  /** Simulation only: nothing is stored or published. */
  @Post('priority-impact-analysis')
  @HttpCode(200)
  priorityImpact(
    @CurrentPrincipal() p: Principal,
    @Body(new ZodPipe(PriorityImpactBody)) b: z.output<typeof PriorityImpactBody>,
  ) {
    return this.api.read(p, P.SCHEDULE_READ, (tx) =>
      priorityImpact(readEnv(tx, p, this.api.now()), b),
    );
  }

  // -- exceptions --------------------------------------------------------------------------------
  @Get('exceptions')
  exceptions(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ExceptionListQuery)) q: z.output<typeof ExceptionListQuery>,
  ) {
    return this.api.readAny(p, [P.SCHEDULE_READ, P.EXCEPTION_MANAGE], (tx) =>
      listExceptions(tx, q),
    );
  }

  @Get('exceptions/:id')
  exception(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.readAny(p, [P.SCHEDULE_READ, P.EXCEPTION_MANAGE], async (tx) =>
      withEtag(rp, await exceptionView(tx, id)),
    );
  }

  @Post('exceptions/:id/:action')
  exceptionAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, EXCEPTION_ACTIONS);
    return this.api.run(ExceptionActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- reports -----------------------------------------------------------------------------------
  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(PlanningDashboardQuery)) q: z.output<typeof PlanningDashboardQuery>,
  ) {
    return this.api.readAny(p, [P.REPORT_READ, P.PLAN_READ, P.SCHEDULE_READ], (tx) =>
      dashboard(tx, q, this.api.now()),
    );
  }

  @Get('reports/:report')
  report(
    @CurrentPrincipal() p: Principal,
    @Param('report') report: string,
    @Query(new ZodPipe(PlanningReportQuery)) q: z.output<typeof PlanningReportQuery>,
  ) {
    if (!(REPORTS as readonly string[]).includes(report)) {
      throw new NotFound(`Unknown report '${report}'`, { code: 'REPORT_NOT_FOUND' });
    }
    return this.api.read(p, P.REPORT_READ, async (tx) => {
      if (report === 'material-readiness') {
        const d = await dashboard(tx, { site_id: q.site_id }, this.api.now());
        return {
          material_readiness_pct: d.material_readiness_pct,
          material_shortages: d.material_shortages,
        };
      }
      const r = await kpis(tx, q, this.api.now());
      const keys = REPORT_KPIS[report];
      return keys ? { ...r, kpis: r.kpis.filter((k) => keys.includes(k.key)) } : r;
    });
  }
}
