/**
 * Dashboard, KPI reports and equipment views (plan §7, §10). Reports need
 * maintenance.report.read; the cost report also needs maintenance.cost.read.
 */
import { Controller, Get, Inject, Param, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { type z } from 'zod';
import {
  DowntimeListQuery,
  HistoryQuery,
  MaintenanceDashboardQuery,
  ReportQuery,
  WindowQuery,
} from '@mom/contracts';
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
  type Queryable,
} from '@mom/service-kit';
import { PERMISSIONS as P } from '../application/common';
import { listDowntime, machineAvailability } from '../application/downtime';
import {
  backlogReport,
  complianceReport,
  costReport,
  dashboard,
  downtimeReport,
  equipmentCosts,
  equipmentHistory,
  equipmentSummary,
  reliabilityReport,
  repeatFailureReport,
  technicianReport,
  workOrderReport,
} from '../application/reports';
import { Api, checkAction } from './support';

type Q = z.output<typeof ReportQuery>;
const REPORTS: Record<string, (db: Queryable, q: Q, now: Date) => Promise<unknown>> = {
  reliability: reliabilityReport,
  downtime: downtimeReport,
  'preventive-compliance': complianceReport,
  'maintenance-costs': costReport,
  backlog: backlogReport,
  technicians: technicianReport,
  'repeat-failures': repeatFailureReport,
  'work-orders': workOrderReport,
};
const REPORT_NAMES = Object.keys(REPORTS);

@Controller('api/v1/maintenance')
@ApiTags('maintenance-reports')
export class ReportsController {
  private readonly api: Api;
  constructor(@Inject(DB) db: Database, @Inject(BUS) bus: CommandBus, @Inject(CLOCK) clock: Clock) {
    this.api = new Api(db, bus, clock);
  }

  @Get('dashboard')
  dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MaintenanceDashboardQuery)) q: z.output<typeof MaintenanceDashboardQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => dashboard(tx, q, this.api.now()));
  }

  @Get('reports/:name')
  report(
    @CurrentPrincipal() principal: Principal,
    @Param('name') name: string,
    @Query(new ZodPipe(ReportQuery)) q: Q,
  ) {
    const report = checkAction(name, REPORT_NAMES);
    if (report === 'maintenance-costs')
      requirePermission(principal, P.COST_READ, { anySite: true });
    return this.api.read(principal, P.REPORT_READ, (tx) => REPORTS[report]!(tx, q, this.api.now()));
  }

  // -- equipment -----------------------------------------------------------------------------------
  @Get('equipment/:machineId/summary')
  summary(
    @CurrentPrincipal() principal: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(WindowQuery)) q: z.output<typeof WindowQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) =>
      equipmentSummary(tx, machineId, q, this.api.now()),
    );
  }

  @Get('equipment/:machineId/history')
  history(
    @CurrentPrincipal() principal: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(HistoryQuery)) q: z.output<typeof HistoryQuery>,
  ) {
    return this.api.read(principal, P.WO_READ, (tx) => equipmentHistory(tx, machineId, q));
  }

  @Get('equipment/:machineId/downtime')
  downtime(
    @CurrentPrincipal() principal: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(DowntimeListQuery)) q: z.output<typeof DowntimeListQuery>,
  ) {
    return this.api.read(principal, P.DOWNTIME_READ, (tx) =>
      listDowntime(tx, { ...q, machine_id: machineId }, this.api.now()),
    );
  }

  @Get('equipment/:machineId/availability')
  availability(
    @CurrentPrincipal() principal: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(WindowQuery)) q: z.output<typeof WindowQuery>,
  ) {
    return this.api.read(principal, P.DOWNTIME_READ, (tx) =>
      machineAvailability(tx, machineId, q, this.api.now()),
    );
  }

  @Get('equipment/:machineId/maintenance-costs')
  costs(
    @CurrentPrincipal() principal: Principal,
    @Param('machineId', new UuidPipe()) machineId: string,
    @Query(new ZodPipe(ReportQuery)) q: Q,
  ) {
    return this.api.read(principal, P.COST_READ, (tx) =>
      equipmentCosts(tx, machineId, q, this.api.now()),
    );
  }
}
