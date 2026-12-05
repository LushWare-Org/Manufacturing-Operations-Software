/**
 * Machine & Asset API (plan §5.1–§5.3): catalogs, locations and machines.
 * Reads run in a transaction scoped to the plants where the caller holds the read
 * permission; writes are bus commands (idempotency, If-Match, audit, outbox).
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { and, asc, desc, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import {
  AssetLocation as AssetLocationSchema,
  AssetLocationListQuery,
  AssignDowntimeReasonBody,
  AssignWorkstationBody,
  AvailabilityQuery,
  CATALOG_ACTIONS,
  CapabilityInput,
  CreateAssetLocationBody,
  CreateAvailabilityPeriodBody,
  CreateMachineBody,
  CreateMeterBody,
  DOWNTIME_STATUSES,
  DashboardQuery,
  MACHINE_LIFECYCLE_ACTIONS,
  Machine as MachineSchema,
  MachineDetail as MachineDetailSchema,
  MachineEventQuery,
  MachineListQuery,
  MeterReadingQuery,
  ReasonBody,
  ReclassifyIntervalBody,
  RecordMachineEventBody,
  RecordMeterReadingBody,
  RelocateMachineBody,
  ReviseCapabilityBody,
  ReviseSpecificationBody,
  SpecificationInput,
  StateTransition,
  StatusActionBody,
  StatusTransitionBody,
  SuitabilityQuery,
  TimeWindowQuery,
  UpdateAssetLocationBody,
  UpdateAvailabilityPeriodBody,
  UpdateMachineBody,
  UpdateMeterBody,
  UtilizationQuery,
  AvailabilityPeriod as AvailabilityPeriodSchema,
  MachineCapability as MachineCapabilitySchema,
  MachineEvent as MachineEventSchema,
  MachineSpecification as MachineSpecificationSchema,
  Meter as MeterSchema,
  MeterReading as MeterReadingSchema,
  StateInterval as StateIntervalSchema,
  StatusChangeResult as StatusChangeResultSchema,
  WorkstationAssignment as WorkstationAssignmentSchema,
  page,
} from '@mom/contracts';
import { NotFound } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  UuidPipe,
  ZodPipe,
  decodeCursor,
  encodeCursor,
  principalScope,
  requirePermission,
  runCommand,
  toPage,
  transitionHistory,
  type CommandBus,
  type CommandDefinition,
  type Database,
  type Principal,
  type Tx,
} from '@mom/service-kit';
import type { Clock } from '@mom/kernel';
import { Sensor } from '../domain/sensors';
import { resolveWindow } from '../domain/operations';
import {
  AddCapability,
  AddSpecification,
  AssignIntervalReason,
  AssignWorkstation,
  CancelAvailabilityPeriod,
  ChangeAssetLocationStatus,
  ChangeMachineLifecycle,
  ChangeMachineStatus,
  CreateAssetLocation,
  CreateAvailabilityPeriod,
  CreateMeter,
  EndCapability,
  EndSpecification,
  EndWorkstationAssignment,
  MACHINE_PERMISSIONS as P,
  ReclassifyInterval,
  RecordMachineEvent,
  RecordMeterReading,
  RegisterMachine,
  RelocateMachine,
  ReviseCapability,
  ReviseSpecification,
  UpdateAssetLocation,
  UpdateAvailabilityPeriod,
  UpdateMachine,
  UpdateMeter,
} from '../application/machine-commands';
import { openInterval, reasonNames } from '../application/machine-ops';
import {
  availability,
  dashboard,
  intervalsInWindow,
  listMachineViews,
  machineDetail,
  machineHistory,
  operatingHours,
  statusBoard,
  suitability,
  utilizationReport,
} from '../application/machine-queries';
import {
  assignmentView,
  capabilityView,
  eventView,
  intervalView,
  locationView,
  machineView,
  meterView,
  readingView,
  sensorView,
  specView,
  violationView,
} from '../application/machine-views';
import {
  AssetLocationRepository,
  MachineRepository,
  MeterRepository,
  type MachineListOptions,
} from '../infrastructure/machine-repositories';
import {
  assetLocationTable,
  assignmentTable,
  capabilityDefinitionTable,
  capabilityLimitTable,
  capabilityTable,
  locationHistoryTable,
  machineTable,
  meterReadingTable,
  sensorTable,
  specificationTable,
  violationTable,
} from '../infrastructure/machine-tables';
import { workstationTable } from '../infrastructure/tables';

function checkAction(action: string, allowed: readonly string[]): void {
  if (!allowed.includes(action)) {
    throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
  }
}

const HistoryFlag = z.object({
  history: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

@Controller('api/v1')
@ApiTags('machines')
export class MachinesController {
  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private read<T>(
    principal: Principal,
    permission: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    requirePermission(principal, permission, { anySite: true });
    return this.db.tenantTx(principalScope(principal, permission), fn);
  }

  private run(
    command: CommandDefinition,
    payload: unknown,
    principal: Principal,
    request: FastifyRequest,
    reply: FastifyReply,
    options: { versioned?: boolean; location?: (d: Record<string, unknown>) => string } = {},
  ) {
    return runCommand(this.bus, command, payload, principal, request, reply, options as never);
  }

  /** Load a machine readable by the caller (404 outside their plants). */
  private machine(tx: Tx, id: string) {
    return new MachineRepository(tx).get(id);
  }

  // -- locations -------------------------------------------------------------------------------------
  @Get('asset-locations')
  @ApiResult(page(AssetLocationSchema))
  async listLocations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AssetLocationListQuery)) q: z.output<typeof AssetLocationListQuery>,
  ) {
    return this.read(principal, P.LOCATION_READ, async (tx) => {
      const repo = new AssetLocationRepository(tx);
      const rows = await repo.list({ siteId: q.site_id, status: q.status, q: q.q });
      const counts = await repo.machineCounts(rows.map((r) => r.id));
      return { items: rows.map((l) => locationView(l, counts.get(l.id) ?? 0)), next_cursor: null };
    });
  }

  @Get('asset-locations/:id')
  async getLocation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const l = await this.read(principal, P.LOCATION_READ, (tx) =>
      new AssetLocationRepository(tx).get(id),
    );
    reply.header('etag', `"${l.version}"`);
    return locationView(l);
  }

  @Post('asset-locations')
  @ApiCommand({ body: CreateAssetLocationBody, response: AssetLocationSchema, status: 201 })
  async createLocation(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(CreateAssetLocation, body, principal, request, reply, {
      location: (d) => `/api/v1/asset-locations/${String(d.id)}`,
    });
  }

  @Patch('asset-locations/:id')
  @ApiCommand({ body: UpdateAssetLocationBody, response: AssetLocationSchema })
  async updateLocation(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      UpdateAssetLocation,
      { location_id: id, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('asset-locations/:id/:action')
  async locationAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, CATALOG_ACTIONS);
    return this.run(
      ChangeAssetLocationStatus,
      { location_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- machine collections ---------------------------------------------------------------------------
  private async listOptions(
    tx: Tx,
    q: Partial<z.output<typeof MachineListQuery>>,
  ): Promise<Omit<MachineListOptions, 'limit'>> {
    return {
      siteId: q.site_id,
      categoryId: q.category_id,
      lifecycleStatus: q.lifecycle_status,
      operationalStatus: q.operational_status,
      locationIds: q.location_id
        ? await new AssetLocationRepository(tx).descendants(q.location_id)
        : undefined,
      workCenterId: q.work_center_id,
      productionLineId: q.production_line_id,
      includeRetired: q.include_retired,
      q: q.q,
    };
  }

  @Get('machines')
  @ApiResult(page(MachineSchema))
  async listMachines(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MachineListQuery)) q: z.output<typeof MachineListQuery>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      const rows = await new MachineRepository(tx).list({
        ...(await this.listOptions(tx, q)),
        after: decodeCursor(q.cursor),
        limit: q.limit + 1,
      });
      const views = await listMachineViews(tx, rows.slice(0, q.limit));
      const byId = new Map(views.map((v) => [v.id, v]));
      return toPage(rows, q.limit, (m) => byId.get(m.id)!);
    });
  }

  @Get('machines/status-board')
  async board(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(MachineListQuery)) q: z.output<typeof MachineListQuery>,
  ) {
    return this.read(principal, P.READ, async (tx) =>
      statusBoard(tx, await this.listOptions(tx, q), this.clock.now()),
    );
  }

  @Get('machines/dashboard')
  async dashboard(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(DashboardQuery)) q: z.output<typeof DashboardQuery>,
  ) {
    return this.read(principal, P.READ, async (tx) =>
      dashboard(tx, await this.listOptions(tx, q), this.clock.now()),
    );
  }

  @Get('machines/utilization')
  async utilization(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(UtilizationQuery)) q: z.output<typeof UtilizationQuery>,
  ) {
    const now = this.clock.now();
    const window = resolveWindow(q, now);
    return this.read(principal, P.READ, async (tx) => {
      const machines = await new MachineRepository(tx).list({
        siteId: q.site_id,
        categoryId: q.category_id,
        includeRetired: true,
        limit: 5000,
      });
      return utilizationReport(
        tx,
        machines.filter((m) => m.lifecycleStatus !== 'registered' || m.createdAt < window.to),
        window,
        q.group_by,
        { low: q.low_threshold, high: q.high_threshold },
        now,
      );
    });
  }

  @Get('machines/availability')
  async availabilityList(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(AvailabilityQuery)) q: z.output<typeof AvailabilityQuery>,
  ) {
    const now = this.clock.now();
    const window =
      q.from || q.to
        ? resolveWindow(q, now)
        : { from: now, to: new Date(now.getTime() + 7 * 86_400_000) };
    return this.read(principal, P.READ, async (tx) => {
      const machines = await new MachineRepository(tx).list({
        siteId: q.site_id,
        categoryId: q.category_id,
        productionLineId: q.production_line_id,
        workCenterId: q.work_center_id,
        limit: 2000,
      });
      return availability(tx, machines, window, now);
    });
  }

  @Post('machines/suitability')
  @HttpCode(200)
  async suitability(
    @CurrentPrincipal() principal: Principal,
    @Body(new ZodPipe(SuitabilityQuery)) body: z.output<typeof SuitabilityQuery>,
  ) {
    return this.read(principal, P.READ, (tx) => suitability(tx, body, this.clock.now()));
  }

  @Post('machines')
  @ApiCommand({ body: CreateMachineBody, response: MachineSchema, status: 201 })
  async register(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(RegisterMachine, body, principal, request, reply, {
      location: (d) => `/api/v1/machines/${String(d.id)}`,
    });
  }

  @Get('workstations/:id/machines')
  async workstationMachines(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      const rows = await tx
        .select({ a: assignmentTable, code: machineTable.machineCode, name: machineTable.name })
        .from(assignmentTable)
        .innerJoin(machineTable, eq(machineTable.id, assignmentTable.machineId))
        .where(and(eq(assignmentTable.workstationId, id), isNull(assignmentTable.effectiveTo)));
      return rows.map((r) => assignmentView(r.a, { machine_code: r.code, machine_name: r.name }));
    });
  }

  // -- one machine -----------------------------------------------------------------------------------
  @Get('machines/:id')
  @ApiResult(MachineDetailSchema)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const { machine, view } = await this.read(principal, P.READ, (tx) =>
      machineDetail(tx, id, this.clock.now()),
    );
    reply.header('etag', `"${machine.version}"`);
    return view;
  }

  @Patch('machines/:id')
  @ApiCommand({ body: UpdateMachineBody, response: MachineSchema })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(UpdateMachine, { machine_id: id, changes: body }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('machines/:id/lifecycle-history')
  @ApiResult(z.array(StateTransition))
  async lifecycleHistory(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      return transitionHistory(tx, this.db.platform, [id]);
    });
  }

  @Get('machines/:id/location-history')
  async locationHistory(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await tx
        .select()
        .from(locationHistoryTable)
        .where(eq(locationHistoryTable.machineId, id))
        .orderBy(desc(locationHistoryTable.effectiveFrom));
      const ids = [
        ...new Set(
          rows.flatMap((r) => [r.fromLocationId, r.toLocationId]).filter((x): x is string => !!x),
        ),
      ];
      const locs = ids.length
        ? await tx
            .select({
              id: assetLocationTable.id,
              code: assetLocationTable.code,
              name: assetLocationTable.name,
            })
            .from(assetLocationTable)
            .where(inArray(assetLocationTable.id, ids))
        : [];
      const byId = new Map(locs.map((l) => [l.id, l]));
      return rows.map((r) => ({
        id: r.id,
        from_location_id: r.fromLocationId,
        from_location: r.fromLocationId ? (byId.get(r.fromLocationId) ?? null) : null,
        to_location_id: r.toLocationId,
        to_location: byId.get(r.toLocationId) ?? null,
        effective_from: r.effectiveFrom.toISOString(),
        effective_to: r.effectiveTo?.toISOString() ?? null,
        reason: r.reason,
        moved_by: r.movedBy,
      }));
    });
  }

  @Post('machines/:id/relocate')
  @ApiCommand({ body: RelocateMachineBody, response: MachineSchema })
  async relocate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(RelocateMachineBody)) body: z.output<typeof RelocateMachineBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(RelocateMachine, { ...body, machine_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  // assignments
  @Get('machines/:id/workstation-assignments')
  async assignments(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(HistoryFlag)) q: z.output<typeof HistoryFlag>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await tx
        .select({ a: assignmentTable, code: workstationTable.code, name: workstationTable.name })
        .from(assignmentTable)
        .leftJoin(workstationTable, eq(workstationTable.id, assignmentTable.workstationId))
        .where(
          and(
            eq(assignmentTable.machineId, id),
            q.history ? undefined : isNull(assignmentTable.effectiveTo),
          ),
        )
        .orderBy(desc(assignmentTable.effectiveFrom));
      return rows.map((r) =>
        assignmentView(r.a, { workstation_code: r.code, workstation_name: r.name }),
      );
    });
  }

  @Post('machines/:id/workstation-assignments')
  @ApiCommand({ body: AssignWorkstationBody, response: WorkstationAssignmentSchema })
  async assign(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(AssignWorkstationBody)) body: z.output<typeof AssignWorkstationBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(AssignWorkstation, { ...body, machine_id: id }, principal, request, reply);
  }

  @Post('machines/:id/workstation-assignments/:aid/end')
  async endAssignment(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('aid', new UuidPipe()) aid: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      EndWorkstationAssignment,
      { ...body, machine_id: id, assignment_id: aid },
      principal,
      request,
      reply,
    );
  }

  // specifications
  @Get('machines/:id/specifications')
  async specifications(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(HistoryFlag)) q: z.output<typeof HistoryFlag>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await tx
        .select()
        .from(specificationTable)
        .where(
          and(
            eq(specificationTable.machineId, id),
            q.history ? undefined : isNull(specificationTable.effectiveTo),
          ),
        )
        .orderBy(asc(specificationTable.code), desc(specificationTable.effectiveFrom));
      return rows.map(specView);
    });
  }

  @Post('machines/:id/specifications')
  @ApiCommand({ body: SpecificationInput, response: MachineSpecificationSchema })
  async addSpec(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      AddSpecification,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('machines/:id/specifications/:sid')
  @ApiCommand({ body: ReviseSpecificationBody, response: MachineSpecificationSchema })
  async reviseSpec(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('sid', new UuidPipe()) sid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      ReviseSpecification,
      { ...(body as object), machine_id: id, specification_id: sid },
      principal,
      request,
      reply,
    );
  }

  @Post('machines/:id/specifications/:sid/end')
  async endSpec(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('sid', new UuidPipe()) sid: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      EndSpecification,
      { ...body, machine_id: id, specification_id: sid },
      principal,
      request,
      reply,
    );
  }

  // capabilities
  @Get('machines/:id/capabilities')
  async capabilities(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(HistoryFlag)) q: z.output<typeof HistoryFlag>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await tx
        .select({ c: capabilityTable, d: capabilityDefinitionTable })
        .from(capabilityTable)
        .innerJoin(
          capabilityDefinitionTable,
          eq(capabilityDefinitionTable.id, capabilityTable.capabilityDefinitionId),
        )
        .where(
          and(
            eq(capabilityTable.machineId, id),
            q.history ? undefined : isNull(capabilityTable.effectiveTo),
          ),
        )
        .orderBy(asc(capabilityDefinitionTable.code), desc(capabilityTable.effectiveFrom));
      const limits = rows.length
        ? await tx
            .select()
            .from(capabilityLimitTable)
            .where(
              inArray(
                capabilityLimitTable.capabilityId,
                rows.map((r) => r.c.id),
              ),
            )
            .orderBy(asc(capabilityLimitTable.parameterCode))
        : [];
      return rows.map((r) =>
        capabilityView(
          r.c,
          r.d,
          limits.filter((l) => l.capabilityId === r.c.id),
        ),
      );
    });
  }

  @Post('machines/:id/capabilities')
  @ApiCommand({ body: CapabilityInput, response: MachineCapabilitySchema })
  async addCapability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      AddCapability,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('machines/:id/capabilities/:cid')
  @ApiCommand({ body: ReviseCapabilityBody, response: MachineCapabilitySchema })
  async reviseCapability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('cid', new UuidPipe()) cid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      ReviseCapability,
      { ...(body as object), machine_id: id, capability_id: cid },
      principal,
      request,
      reply,
    );
  }

  @Post('machines/:id/capabilities/:cid/end')
  async endCapability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('cid', new UuidPipe()) cid: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      EndCapability,
      { ...body, machine_id: id, capability_id: cid },
      principal,
      request,
      reply,
    );
  }

  // operational status
  @Get('machines/:id/status')
  async status(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    const now = this.clock.now();
    return this.read(principal, P.READ, async (tx) => {
      const machine = await this.machine(tx, id);
      const open = await openInterval(tx, id);
      const reasons = await reasonNames(tx, [open?.reasonCodeId ?? null]);
      return {
        machine: machineView(machine),
        interval: open ? intervalView(open, now, reasons) : null,
      };
    });
  }

  @Get('machines/:id/status-history')
  async statusHistory(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const now = this.clock.now();
    const window = resolveWindow(q, now);
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = (await intervalsInWindow(tx, [id], window.from, window.to)).reverse();
      const reasons = await reasonNames(
        tx,
        rows.map((r) => r.reasonCodeId),
      );
      return rows.map((r) => intervalView(r, now, reasons));
    });
  }

  @Get('machines/:id/downtime')
  async downtime(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const now = this.clock.now();
    const window = resolveWindow(q, now, 30);
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = (await intervalsInWindow(tx, [id], window.from, window.to))
        .filter(
          (r) =>
            DOWNTIME_STATUSES.includes(r.status) ||
            r.status === 'under_maintenance' ||
            r.status === 'planned_downtime',
        )
        .reverse();
      const reasons = await reasonNames(
        tx,
        rows.map((r) => r.reasonCodeId),
      );
      return rows.map((r) => intervalView(r, now, reasons));
    });
  }

  @Post('machines/:id/status-transitions')
  @ApiCommand({ body: StatusTransitionBody, response: StatusChangeResultSchema })
  async changeStatus(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      ChangeMachineStatus,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('machines/:id/status-history/:iid')
  @ApiCommand({ body: AssignDowntimeReasonBody, response: StateIntervalSchema })
  async assignReason(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('iid', new UuidPipe()) iid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      AssignIntervalReason,
      { ...(body as object), machine_id: id, interval_id: iid },
      principal,
      request,
      reply,
    );
  }

  @Post('machines/:id/status-history/:iid/reclassify')
  @ApiCommand({ body: ReclassifyIntervalBody, response: StateIntervalSchema })
  async reclassify(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('iid', new UuidPipe()) iid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      ReclassifyInterval,
      { ...(body as object), machine_id: id, interval_id: iid },
      principal,
      request,
      reply,
    );
  }

  @Get('machines/:id/utilization')
  async machineUtilization(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(UtilizationQuery)) q: z.output<typeof UtilizationQuery>,
  ) {
    const now = this.clock.now();
    const window = resolveWindow(q, now);
    return this.read(principal, P.READ, async (tx) => {
      const machine = await this.machine(tx, id);
      const report = await utilizationReport(
        tx,
        [machine],
        window,
        'machine',
        { low: q.low_threshold, high: q.high_threshold },
        now,
      );
      return report;
    });
  }

  // availability
  @Get('machines/:id/availability')
  async machineAvailability(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const now = this.clock.now();
    const window =
      q.from || q.to
        ? resolveWindow(q, now)
        : {
            from: new Date(now.getTime() - 86_400_000),
            to: new Date(now.getTime() + 14 * 86_400_000),
          };
    return this.read(
      principal,
      P.READ,
      async (tx) => (await availability(tx, [await this.machine(tx, id)], window, now))[0],
    );
  }

  @Post('machines/:id/availability-periods')
  @ApiCommand({ body: CreateAvailabilityPeriodBody, response: AvailabilityPeriodSchema })
  async createPeriod(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      CreateAvailabilityPeriod,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('machines/:id/availability-periods/:pid')
  @ApiCommand({ body: UpdateAvailabilityPeriodBody, response: AvailabilityPeriodSchema })
  async updatePeriod(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('pid', new UuidPipe()) pid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      UpdateAvailabilityPeriod,
      { machine_id: id, period_id: pid, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('machines/:id/availability-periods/:pid/cancel')
  async cancelPeriod(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('pid', new UuidPipe()) pid: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      CancelAvailabilityPeriod,
      { ...body, machine_id: id, period_id: pid },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // meters
  @Get('machines/:id/meters')
  async meters(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      return (await new MeterRepository(tx).forMachine(id)).map(meterView);
    });
  }

  @Post('machines/:id/meters')
  @ApiCommand({ body: CreateMeterBody, response: MeterSchema })
  async createMeter(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      CreateMeter,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('machines/:id/meters/:mid')
  @ApiCommand({ body: UpdateMeterBody, response: MeterSchema })
  async updateMeter(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('mid', new UuidPipe()) mid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      UpdateMeter,
      { machine_id: id, meter_id: mid, changes: body },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Get('machines/:id/meter-readings')
  async readings(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(MeterReadingQuery)) q: z.output<typeof MeterReadingQuery>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await tx
        .select()
        .from(meterReadingTable)
        .where(
          and(
            eq(meterReadingTable.machineId, id),
            q.meter_id ? eq(meterReadingTable.meterId, q.meter_id) : undefined,
            q.from ? gte(meterReadingTable.recordedAt, new Date(q.from)) : undefined,
            q.to ? lte(meterReadingTable.recordedAt, new Date(q.to)) : undefined,
          ),
        )
        .orderBy(desc(meterReadingTable.recordedAt), desc(meterReadingTable.createdAt))
        .limit(q.limit);
      return rows.map(readingView);
    });
  }

  @Post('machines/:id/meter-readings')
  @ApiCommand({ body: RecordMeterReadingBody, response: MeterReadingSchema })
  async recordReading(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      RecordMeterReading,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  @Get('machines/:id/operating-hours')
  async operatingHours(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const now = this.clock.now();
    const window = resolveWindow(q, now, 30);
    return this.read(principal, P.READ, async (tx) =>
      operatingHours(tx, await this.machine(tx, id), window, now),
    );
  }

  // history
  @Get('machines/:id/history')
  async history(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(MachineEventQuery)) q: z.output<typeof MachineEventQuery>,
  ) {
    return this.read(principal, P.READ, async (tx) => {
      await this.machine(tx, id);
      const rows = await machineHistory(tx, id, { ...q, cursor: decodeCursor(q.cursor) });
      const items = rows.slice(0, q.limit);
      return {
        items: items.map(eventView),
        next_cursor: rows.length > q.limit && items.length ? encodeCursor(items.at(-1)!.id) : null,
      };
    });
  }

  @Post('machines/:id/events')
  @ApiCommand({ body: RecordMachineEventBody, response: MachineEventSchema })
  async recordEvent(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      RecordMachineEvent,
      { ...(body as object), machine_id: id },
      principal,
      request,
      reply,
    );
  }

  // sensors & telemetry of a machine
  @Get('machines/:id/sensors')
  async machineSensors(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    const now = this.clock.now();
    return this.read(principal, P.SENSOR_READ, async (tx) => {
      const rows = await tx
        .select()
        .from(sensorTable)
        .where(eq(sensorTable.machineId, id))
        .orderBy(asc(sensorTable.sensorCode));
      return rows.map((r) => sensorView(Sensor.rehydrate(r), now));
    });
  }

  @Get('machines/:id/telemetry')
  async telemetry(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    const now = this.clock.now();
    return this.read(principal, P.TELEMETRY_READ, async (tx) => {
      const sensors = await tx
        .select()
        .from(sensorTable)
        .where(and(eq(sensorTable.machineId, id), eq(sensorTable.status, 'active')))
        .orderBy(asc(sensorTable.sensorCode));
      const open = await tx
        .select()
        .from(violationTable)
        .where(and(eq(violationTable.machineId, id), isNull(violationTable.endedAt)))
        .orderBy(desc(violationTable.startedAt));
      const codes = new Map(sensors.map((s) => [s.id, s.sensorCode]));
      return {
        machine_id: id,
        sensors: sensors.map((r) => sensorView(Sensor.rehydrate(r), now)),
        open_violations: open.map((v) => violationView(v, codes.get(v.sensorId) ?? null)),
      };
    });
  }

  @Get('machines/:id/threshold-violations')
  async machineViolations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const window = resolveWindow(q, this.clock.now(), 30);
    return this.read(principal, P.TELEMETRY_READ, async (tx) => {
      const rows = await tx
        .select({ v: violationTable, code: sensorTable.sensorCode })
        .from(violationTable)
        .innerJoin(sensorTable, eq(sensorTable.id, violationTable.sensorId))
        .where(and(eq(violationTable.machineId, id), gte(violationTable.startedAt, window.from)))
        .orderBy(desc(violationTable.startedAt))
        .limit(500);
      return rows.map((r) => violationView(r.v, r.code));
    });
  }

  // lifecycle actions (registered last: static sub-paths above win anyway)
  @Post('machines/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: MachineSchema })
  async lifecycle(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, MACHINE_LIFECYCLE_ACTIONS);
    return this.run(
      ChangeMachineLifecycle,
      { machine_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }
}
