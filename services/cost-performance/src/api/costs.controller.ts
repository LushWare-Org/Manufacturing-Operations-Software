/** Dashboard, KPIs and cost analytics: production, material, labor, maintenance and quality costs (plan §7). */
import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ProductionCostListQuery } from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  requirePermission,
  UuidPipe,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { adjustmentsOf } from '../application/adjustments';
import {
  costByOperation,
  costByProduct,
  costTrend,
  dashboard,
  kpiValues,
  laborCosts,
  maintenanceCosts,
  materialCosts,
  priceHistory,
  qualityCosts,
} from '../application/analytics';
import { PERMISSIONS as P } from '../application/common';
import {
  CalculateOrderCosts,
  getOrderCost,
  listOrderCosts,
  orderHistory,
} from '../application/order-costs';
import { KPI_DEFINITIONS } from '../domain/kpis';
import { Api, BASE, body, LaborQ, PriceQ, RangeQ, toCsv, TrendQ } from './support';

type Rq = FastifyRequest;
type Rp = FastifyReply;
type Range = z.output<typeof RangeQ>;
type CostList = z.output<typeof ProductionCostListQuery>;

/** Overview pages are open to everyone who reads costs, performance or reports. */
const OVERVIEW = [P.COST_READ, P.PERFORMANCE_READ, P.REPORT_READ];

@Controller(BASE)
@ApiTags('cost-performance-costs')
export class CostsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  // -- dashboard and KPIs ------------------------------------------------------------------------
  @Get('dashboard')
  dashboard(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.readAny(p, OVERVIEW, (tx) => dashboard(tx, q, this.api.now()));
  }

  @Get('kpi-definitions')
  kpiDefinitions(@CurrentPrincipal() p: Principal) {
    return this.api.readAny(p, OVERVIEW, async () => KPI_DEFINITIONS);
  }

  @Get('kpis')
  kpis(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.readAny(p, OVERVIEW, (tx) => kpiValues(tx, q, this.api.now()));
  }

  // -- production costs --------------------------------------------------------------------------
  @Get('production-costs')
  list(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(ProductionCostListQuery)) q: CostList) {
    return this.api.read(p, P.COST_READ, (tx) => listOrderCosts(tx, q));
  }

  @Get('production-costs/export')
  async export(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ProductionCostListQuery)) q: CostList,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    requirePermission(p, P.REPORT_EXPORT, { anySite: true });
    const all = [];
    let cursor = q.cursor;
    // bounded: an export is a report, not a data dump (10 000 orders)
    for (let i = 0; i < 50; i++) {
      const page = await this.api.read(p, P.COST_READ, (tx) =>
        listOrderCosts(tx, { ...q, cursor, limit: 200 }),
      );
      all.push(...page.items);
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    rp.header('content-type', 'text/csv; charset=utf-8');
    rp.header('content-disposition', 'attachment; filename="production-costs.csv"');
    return toCsv(
      [
        'order_number',
        'item_code',
        'item_name',
        'order_status',
        'currency',
        'finished_good_quantity',
        'scrap_quantity',
        'material',
        'labor',
        'machine',
        'overhead',
        'actual_total',
        'standard_total',
        'cost_per_unit',
        'standard_cost_per_unit',
        'variance_vs_standard',
        'variance_vs_standard_pct',
        'scrap_loss',
        'completeness',
        'calculated_at',
      ],
      all.map((r) => [
        r.order_number,
        r.item.code,
        r.item.name,
        r.order_status,
        r.currency,
        r.finished_good_quantity,
        r.scrap_quantity,
        r.actual.material,
        r.actual.labor,
        r.actual.machine,
        r.actual.overhead,
        r.actual.total,
        r.standard?.total ?? null,
        r.cost_per_unit,
        r.standard_cost_per_unit,
        r.variance_vs_standard,
        r.variance_vs_standard_pct,
        r.scrap_loss,
        r.completeness,
        r.calculated_at,
      ]),
    );
  }

  @Get('production-costs/orders/:orderId')
  order(@CurrentPrincipal() p: Principal, @Param('orderId', new UuidPipe()) orderId: string) {
    return this.api.read(p, P.COST_READ, (tx) => getOrderCost(tx, orderId, p, adjustmentsOf));
  }

  @Get('production-costs/orders/:orderId/history')
  history(@CurrentPrincipal() p: Principal, @Param('orderId', new UuidPipe()) orderId: string) {
    return this.api.read(p, P.COST_READ, (tx) => orderHistory(tx, orderId));
  }

  @Post('production-costs/calculate')
  calculate(
    @CurrentPrincipal() p: Principal,
    @Body() b: unknown,
    @Req() rq: Rq,
    @Res({ passthrough: true }) rp: Rp,
  ) {
    return this.api.run(CalculateOrderCosts, body(b), p, rq, rp);
  }

  @Get('production-costs/variances')
  variances(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(ProductionCostListQuery)) q: CostList,
  ) {
    return this.api.read(p, P.COST_READ, (tx) => listOrderCosts(tx, { ...q, sort: 'variance' }));
  }

  @Get('production-costs/trends')
  trends(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(TrendQ)) q: z.output<typeof TrendQ>) {
    return this.api.read(p, P.COST_READ, (tx) => costTrend(tx, q, this.api.now()));
  }

  @Get('production-costs/products')
  products(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.read(p, P.COST_READ, (tx) => costByProduct(tx, q, this.api.now()));
  }

  @Get('production-costs/operations')
  operations(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.read(p, P.BREAKDOWN_READ, (tx) => costByOperation(tx, q, this.api.now()));
  }

  // -- material and labor ------------------------------------------------------------------------
  @Get('material-costs')
  materials(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.read(p, P.BREAKDOWN_READ, (tx) => materialCosts(tx, q, this.api.now()));
  }

  @Get('material-costs/variances')
  async materialVariances(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    const list = await this.api.read(p, P.BREAKDOWN_READ, (tx) =>
      materialCosts(tx, q, this.api.now()),
    );
    const size = (v: string | null) => (v === null ? 0 : Math.abs(Number(v)));
    return list
      .filter((r) => r.price_variance !== null || r.usage_variance !== null)
      .sort(
        (a, b) =>
          size(b.price_variance) +
          size(b.usage_variance) -
          size(a.price_variance) -
          size(a.usage_variance),
      );
  }

  @Get('material-costs/price-history')
  prices(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(PriceQ)) q: z.output<typeof PriceQ>) {
    return this.api.read(p, P.BREAKDOWN_READ, (tx) =>
      priceHistory(tx, q.item_id, q, this.api.now()),
    );
  }

  @Get('labor-costs')
  labor(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(LaborQ)) q: z.output<typeof LaborQ>) {
    return this.api.read(p, P.LABOR_READ, (tx) => laborCosts(tx, q, this.api.now(), p));
  }

  @Get('labor-costs/productivity')
  productivity(
    @CurrentPrincipal() p: Principal,
    @Query(new ZodPipe(LaborQ)) q: z.output<typeof LaborQ>,
  ) {
    return this.api.read(p, P.LABOR_READ, async (tx) =>
      (await laborCosts(tx, q, this.api.now(), p)).map(
        ({ cost: _c, overtime_premium: _o, ...r }) => r,
      ),
    );
  }

  // -- maintenance and quality -------------------------------------------------------------------
  @Get('maintenance-costs')
  maintenance(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.read(p, P.COST_READ, (tx) => maintenanceCosts(tx, q, this.api.now()));
  }

  @Get('quality-costs')
  quality(@CurrentPrincipal() p: Principal, @Query(new ZodPipe(RangeQ)) q: Range) {
    return this.api.read(p, P.COST_READ, (tx) => qualityCosts(tx, q, this.api.now()));
  }
}
