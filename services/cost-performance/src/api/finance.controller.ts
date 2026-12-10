/** Rates, standard costs, exchange rates, periods, cost allocation and adjustments (plan §7). */
import { Body, Controller, Get, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import {
  COST_ADJUSTMENT_ACTIONS,
  CostAdjustmentListQuery,
  RATE_ACTIONS,
  RATE_KINDS,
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
import {
  AdjustmentActionCommand,
  CreateCostAdjustment,
  listAdjustments,
} from '../application/adjustments';
import {
  allocationRun,
  CancelCostPool,
  CreateAllocationRule,
  CreateCostPool,
  listPools,
  listRules,
  RunAllocation,
  UpdateAllocationRule,
} from '../application/allocation';
import { PERMISSIONS as P } from '../application/common';
import { CreatePeriod, listPeriods, PeriodActionCommand } from '../application/periods';
import {
  CreateExchangeRate,
  CreateLaborRate,
  CreateMachineRate,
  CreateStandardCost,
  listExchangeRates,
  listRates,
  RateActionCommand,
  rateView,
} from '../application/rates';
import { Api, at, BASE, body, checkAction, PoolQ, RateQ, SiteQ, withEtag } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
type Rates = z.output<typeof RateQ>;
type Site = z.output<typeof SiteQ>;

const ALLOCATION_READERS = [P.ALLOCATION_MANAGE, P.COST_READ];
const ADJUSTMENT_READERS = [P.ADJUSTMENT_CREATE, P.ADJUSTMENT_APPROVE, P.COST_READ];
const PERIOD_READERS = [P.PERIOD_MANAGE, P.COST_READ, P.RATE_READ];
const FX_READERS = [P.RATE_READ, P.COST_READ, P.CONFIG_MANAGE];

@Controller(BASE)
@ApiTags('cost-performance-finance')
export class FinanceController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- rates and standard costs ------------------------------------------------------------------
  @Get('labor-rates')
  laborRates(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RateQ)) q: Rates) {
    return this.api.read(p, P.RATE_READ, (tx) => listRates(tx, 'labor-rates', q, p));
  }

  @Post('labor-rates')
  createLaborRate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateLaborRate, b, p, rq, rp, { location: at('labor-rates') });
  }

  @Get('machine-rates')
  machineRates(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RateQ)) q: Rates) {
    return this.api.read(p, P.RATE_READ, (tx) => listRates(tx, 'machine-rates', q, p));
  }

  @Post('machine-rates')
  createMachineRate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateMachineRate, b, p, rq, rp, { location: at('machine-rates') });
  }

  @Get('standard-costs')
  standardCosts(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RateQ)) q: Rates) {
    return this.api.read(p, P.RATE_READ, (tx) => listRates(tx, 'standard-costs', q, p));
  }

  @Post('standard-costs')
  createStandardCost(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateStandardCost, b, p, rq, rp, { location: at('standard-costs') });
  }

  @Get('exchange-rates')
  exchangeRates(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, FX_READERS, (tx) => listExchangeRates(tx));
  }

  @Post('exchange-rates')
  createExchangeRate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateExchangeRate, b, p, rq, rp);
  }

  @Get(':kind/:id')
  rate(
    @CurrentPrincipal() p: Principal,
    @Param('kind') kind: string,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const k = checkAction(kind, RATE_KINDS);
    return this.api.read(p, P.RATE_READ, async (tx) => withEtag(rp, await rateView(tx, k, id, p)));
  }

  @Post(':kind/:id/:action')
  rateAction(
    @CurrentPrincipal() p: Principal,
    @Param('kind') kind: string,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const k = checkAction(kind, RATE_KINDS);
    const a = checkAction(action, RATE_ACTIONS);
    return this.api.run(RateActionCommand, { ...body(b), kind: k, id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- periods -----------------------------------------------------------------------------------
  @Get('periods')
  periods(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(SiteQ)) q: Site) {
    return this.api.readAny(p, PERIOD_READERS, (tx) => listPeriods(tx, q));
  }

  @Post('periods')
  createPeriod(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreatePeriod, b, p, rq, rp);
  }

  @Post('periods/:id/:action')
  periodAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, ['close', 'reopen'] as const);
    return this.api.run(PeriodActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }

  // -- allocation --------------------------------------------------------------------------------
  @Get('cost-pools')
  pools(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PoolQ)) q: z.output<typeof PoolQ>) {
    return this.api.readAny(p, ALLOCATION_READERS, (tx) => listPools(tx, q));
  }

  @Post('cost-pools')
  createPool(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCostPool, b, p, rq, rp);
  }

  @Post('cost-pools/:id/cancel')
  cancelPool(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CancelCostPool, { id }, p, rq, rp, { versioned: true });
  }

  @Get('allocation-rules')
  rules(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(SiteQ)) q: Site) {
    return this.api.readAny(p, ALLOCATION_READERS, (tx) => listRules(tx, q));
  }

  @Post('allocation-rules')
  createRule(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateAllocationRule, b, p, rq, rp);
  }

  @Patch('allocation-rules/:id')
  updateRule(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(UpdateAllocationRule, { id, changes: b }, p, rq, rp, { versioned: true });
  }

  @Post('allocation-runs')
  runAllocation(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(RunAllocation, b, p, rq, rp, { location: at('allocation-runs') });
  }

  @Get('allocation-runs/:id')
  allocationRun(@CurrentPrincipal() p: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.api.readAny(p, ALLOCATION_READERS, (tx) => allocationRun(tx, id));
  }

  // -- adjustments -------------------------------------------------------------------------------
  @Get('cost-adjustments')
  adjustments(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(CostAdjustmentListQuery)) q: z.output<typeof CostAdjustmentListQuery>,
  ) {
    return this.api.readAny(p, ADJUSTMENT_READERS, (tx) => listAdjustments(tx, q));
  }

  @Post('cost-adjustments')
  createAdjustment(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CreateCostAdjustment, b, p, rq, rp);
  }

  @Post('cost-adjustments/:id/:action')
  adjustmentAction(
    @CurrentPrincipal() p: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    const a = checkAction(action, COST_ADJUSTMENT_ACTIONS);
    return this.api.run(AdjustmentActionCommand, { ...body(b), id, action: a }, p, rq, rp, {
      versioned: true,
    });
  }
}
