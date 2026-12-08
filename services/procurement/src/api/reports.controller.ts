/**
 * Procurement dashboard, reports, price history and the document timeline (plan §10, §11).
 * Spend analysis needs procurement.spend.read; the other reports procurement.report.read.
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { z } from 'zod';
import {
  PriceHistoryQuery,
  ProcurementDashboardQuery,
  ProcurementReportQuery,
  REPORT_KINDS,
  TimelineQuery,
} from '@mom/contracts';
import type { Clock } from '@mom/kernel';
import {
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  transitionHistory,
  ZodPipe,
  type CommandBus,
  type Database,
  type Principal,
} from '@mom/service-kit';
import { PERMISSIONS as P } from '../application/common';
import { dashboard, priceHistory, REPORTS, timeline } from '../application/reports';
import { Api, BASE, checkAction } from './support';

const TIMELINE_PERMISSION: Record<z.output<typeof TimelineQuery>['type'], string> = {
  requisition: P.REQUISITION_READ,
  rfq: P.RFQ_READ,
  quotation: P.RFQ_READ,
  sourcing_decision: P.RFQ_READ,
  purchase_order: P.PO_READ,
  delivery: P.PO_READ,
  goods_receipt: P.RECEIPT_READ,
  supplier: P.SUPPLIER_READ,
};

@Controller(BASE)
@ApiTags('procurement-reports')
export class ReportsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(ProcurementDashboardQuery)) q: z.output<typeof ProcurementDashboardQuery>,
  ) {
    return this.api.read(principal, P.REPORT_READ, (tx) =>
      dashboard(tx, principal, q.site_id, this.api.now()),
    );
  }

  @Get('reports/:name')
  report(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Query(new ZodPipe(ProcurementReportQuery)) q: z.output<typeof ProcurementReportQuery>,
  ) {
    const kind = checkAction(name, REPORT_KINDS);
    const permission =
      kind === 'procurement-expenditure' || kind === 'purchase-price-analysis'
        ? P.SPEND_READ
        : P.REPORT_READ;
    return this.api.read(principal, permission, (tx) => REPORTS[kind](tx, q, this.api.now()));
  }

  @Get('price-history')
  prices(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(PriceHistoryQuery)) q: z.output<typeof PriceHistoryQuery>,
  ) {
    return this.api.readAny(principal, [P.PO_READ, P.RFQ_READ, P.SPEND_READ], (tx) =>
      priceHistory(tx, q),
    );
  }

  @Get('timeline')
  timeline(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(TimelineQuery)) q: z.output<typeof TimelineQuery>,
  ) {
    return this.api.read(principal, TIMELINE_PERMISSION[q.type], (tx) =>
      timeline(tx, q, (ids) => transitionHistory(tx, this.api.db.platform, ids)),
    );
  }
}
