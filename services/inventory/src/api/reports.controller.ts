/**
 * Section I: inventory reports and the dashboard (plan §5.10). Monetary columns are filled only
 * for callers with inventory.valuation.read in the plant (organization-wide for cross-plant totals);
 * the valuation report itself requires it.
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { type z } from 'zod';
import { InventoryDashboardQuery, InventoryReportQuery } from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { canSeeValue, PERMISSIONS as P } from '../application/common';
import {
  agingReport,
  consumptionReport,
  dashboard,
  expiryReport,
  movementReport,
  reorderReport,
  stockSummary,
  stockValuation,
  turnoverReport,
  varianceReport,
} from '../application/reports';
import type { ValueVisible } from '../application/queries';
import type { Queryable } from '@mom/service-kit';
import { Api, checkAction } from './support';

type Q = z.output<typeof InventoryReportQuery>;
type Runner = (db: Queryable, q: Q, visible: ValueVisible, now: Date) => Promise<unknown>;

const REPORTS: Record<string, Runner> = {
  'stock-summary': stockSummary,
  'stock-movements': movementReport,
  'stock-valuation': stockValuation,
  'material-consumption': consumptionReport,
  expiry: expiryReport,
  'stock-aging': (db, q, _v, now) => agingReport(db, q, now),
  turnover: turnoverReport,
  reorder: (db, q, _v, now) => reorderReport(db, q, now),
  variance: varianceReport,
};
const REPORT_NAMES = Object.keys(REPORTS);

@Controller('api/v1/inventory')
@ApiTags('inventory-reports')
export class ReportsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(InventoryDashboardQuery)) q: z.output<typeof InventoryDashboardQuery>,
  ) {
    return this.api.read(principal, P.STOCK_READ, (tx) =>
      dashboard(tx, q.site_id, (siteId) => canSeeValue(principal, siteId), this.api.now()),
    );
  }

  @Get('reports/:name')
  report(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Query(new ZodPipe(InventoryReportQuery)) q: Q,
  ) {
    const report = checkAction(name, REPORT_NAMES);
    const permission = report === 'stock-valuation' ? P.VALUATION_READ : P.REPORT_READ;
    return this.api.read(principal, permission, (tx) =>
      REPORTS[report]!(tx, q, (siteId) => canSeeValue(principal, siteId), this.api.now()),
    );
  }
}
