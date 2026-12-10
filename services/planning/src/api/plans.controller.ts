/** Production plans: lifecycle, orders, evaluation, scenarios, comparison and progress (plan §7). */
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
import { PLAN_ACTIONS, PlannableOrdersQuery, ProductionPlanListQuery } from '@mom/contracts';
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
import { EvaluatePlan, latestEvaluation } from '../application/evaluation';
import {
  comparePlans,
  CreatePlan,
  CreateScenario,
  listPlans,
  PlanActionCommand,
  planDetail,
  plannableOrders,
  planProgress,
  planVersions,
  ReplacePlanOrders,
  UpdatePlan,
} from '../application/plans';
import { CreateRun } from '../application/runs';
import { Api, at, BASE, body, checkAction, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
const CompareWith = z.object({ with: z.uuid() });

@Controller(BASE)
@ApiTags('planning-production-plans')
export class PlansController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('orders/plannable')
  plannable(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(PlannableOrdersQuery)) q: z.output<typeof PlannableOrdersQuery>,
  ) {
    return this.api.readAny(p, [P.PLAN_MANAGE, P.PLAN_READ, P.SCHEDULE_CREATE], (tx) =>
      plannableOrders(tx, q),
    );
  }

  @Get('production-plans')
  list(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ProductionPlanListQuery)) q: z.output<typeof ProductionPlanListQuery>,
  ) {
    return this.api.read(p, P.PLAN_READ, (tx) => listPlans(tx, q));
  }

  @Post('production-plans')
  create(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreatePlan, b, p, rq, rp, { location: at('production-plans') });
  }

  @Get('production-plans/:id')
  detail(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.read(p, P.PLAN_READ, async (tx) => withEtag(rp, await planDetail(tx, id)));
  }

  @Patch('production-plans/:id')
  update(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdatePlan, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Put('production-plans/:id/orders')
  orders(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(ReplacePlanOrders, { ...body(b), id }, p, rq, rp, { versioned: true });
  }

  @Post('production-plans/:id/evaluate')
  evaluate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(EvaluatePlan, { id }, p, rq, rp);
  }

  @Get('production-plans/:id/evaluations/latest')
  evaluation(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.PLAN_READ, async (tx) => {
      const e = await latestEvaluation(tx, id);
      if (!e) throw notFound('EVALUATION_NOT_FOUND', 'The plan has not been evaluated yet');
      return e;
    });
  }

  @Get('production-plans/:id/versions')
  versions(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.PLAN_READ, (tx) => planVersions(tx, id));
  }

  @Post('production-plans/:id/scenarios')
  scenario(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateScenario, { ...body(b), id }, p, rq, rp, {
      location: at('production-plans'),
    });
  }

  @Get('production-plans/:id/compare')
  compare(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(CompareWith)) q: z.output<typeof CompareWith>,
  ) {
    return this.api.read(p, P.PLAN_READ, (tx) => comparePlans(tx, id, q.with));
  }

  /** Shortcut for a scheduling run over the plan's orders. */
  @Post('production-plans/:id/generate-schedule')
  generate(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateRun, { ...body(b), plan_id: id }, p, rq, rp, {
      location: at('scheduling-runs'),
    });
  }

  @Get('production-plans/:id/progress')
  progress(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.read(p, P.PLAN_READ, (tx) => planProgress(tx, id));
  }

  @Post('production-plans/:id/:action')
  action(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, PLAN_ACTIONS);
    return this.api.run(PlanActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
