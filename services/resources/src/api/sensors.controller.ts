/**
 * Sensors, thresholds, integrations and the telemetry ingestion boundary (plan §5.4–§5.5).
 */
import {
  Body,
  Controller,
  Get,
  Headers,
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
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  CATALOG_ACTIONS,
  CreateIntegrationBody,
  CreateSensorBody,
  CreateThresholdBody,
  InstallSensorBody,
  IntegrationWithKey,
  ReasonBody,
  SENSOR_ACTIONS,
  Sensor as SensorSchema,
  SensorIntegration as SensorIntegrationSchema,
  SensorListQuery,
  SensorReadingQuery,
  SensorThreshold as SensorThresholdSchema,
  StateTransition,
  StatusActionBody,
  TelemetryBatch,
  TelemetryResult,
  TimeWindowQuery,
  UpdateSensorBody,
  UpdateThresholdBody,
  page,
} from '@mom/contracts';
import { NotFound, type Clock } from '@mom/kernel';
import {
  ApiCommand,
  ApiResult,
  BUS,
  CLOCK,
  CurrentPrincipal,
  DB,
  Public,
  UuidPipe,
  ZodPipe,
  decodeCursor,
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
import { MACHINE_PERMISSIONS as P } from '../application/machine-commands';
import { sensorReadings } from '../application/machine-queries';
import {
  integrationView,
  sensorView,
  thresholdView,
  violationView,
} from '../application/machine-views';
import {
  ChangeSensorStatus,
  ChangeThresholdStatus,
  CreateIntegration,
  CreateThreshold,
  InstallSensor,
  RegisterSensor,
  RevokeIntegration,
  RotateIntegrationKey,
  UninstallSensor,
  UpdateSensor,
  UpdateThreshold,
} from '../application/sensor-commands';
import { RateLimited, RateLimiter, TelemetryIngestor } from '../application/telemetry';
import { resolveWindow } from '../domain/operations';
import {
  IntegrationRepository,
  SensorRepository,
  ThresholdRepository,
} from '../infrastructure/machine-repositories';
import {
  connectivityEventTable,
  machineTable,
  violationTable,
} from '../infrastructure/machine-tables';

function checkAction(action: string, allowed: readonly string[]): void {
  if (!allowed.includes(action)) {
    throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
  }
}

const limiter = new RateLimiter();

@Controller('api/v1')
@ApiTags('sensors')
export class SensorsController {
  private readonly ingestor: TelemetryIngestor;

  constructor(
    @Inject(DB) private readonly db: Database,
    @Inject(BUS) private readonly bus: CommandBus,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.ingestor = new TelemetryIngestor(db);
  }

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
    options: { versioned?: boolean } = {},
  ) {
    return runCommand(this.bus, command, payload, principal, request, reply, options);
  }

  private async codes(tx: Tx, machineIds: (string | null)[]) {
    const ids = [...new Set(machineIds.filter((x): x is string => !!x))];
    if (!ids.length) return new Map<string, string>();
    const rows = await tx
      .select({ id: machineTable.id, code: machineTable.machineCode })
      .from(machineTable)
      .where(inArray(machineTable.id, ids));
    return new Map(rows.map((r) => [r.id, r.code]));
  }

  // -- sensors ---------------------------------------------------------------------------------------
  @Get('sensors')
  @ApiResult(page(SensorSchema))
  async list(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(SensorListQuery)) q: z.output<typeof SensorListQuery>,
  ) {
    const now = this.clock.now();
    return this.read(principal, P.SENSOR_READ, async (tx) => {
      let rows = await new SensorRepository(tx).list({
        after: decodeCursor(q.cursor),
        limit: q.limit + 1,
        siteId: q.site_id,
        machineId: q.machine_id,
        integrationId: q.integration_id,
        status: q.status,
        measurementType: q.measurement_type,
        q: q.q,
      });
      if (q.stale !== undefined) rows = rows.filter((s) => s.isStale(now) === q.stale);
      const codes = await this.codes(
        tx,
        rows.map((r) => r.machineId),
      );
      return toPage(rows, q.limit, (s) =>
        sensorView(s, now, s.machineId ? (codes.get(s.machineId) ?? null) : null),
      );
    });
  }

  @Get('sensors/:id')
  @ApiResult(SensorSchema)
  async get(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const now = this.clock.now();
    const { s, code } = await this.read(principal, P.SENSOR_READ, async (tx) => {
      const s = await new SensorRepository(tx).get(id);
      return { s, code: (await this.codes(tx, [s.machineId])).get(s.machineId ?? '') ?? null };
    });
    reply.header('etag', `"${s.version}"`);
    return sensorView(s, now, code);
  }

  @Post('sensors')
  @ApiCommand({ body: CreateSensorBody, response: SensorSchema, status: 201 })
  async create(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(RegisterSensor, body, principal, request, reply);
  }

  @Patch('sensors/:id')
  @ApiCommand({ body: UpdateSensorBody, response: SensorSchema })
  async update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(UpdateSensor, { sensor_id: id, changes: body }, principal, request, reply, {
      versioned: true,
    });
  }

  @Post('sensors/:id/install')
  @ApiCommand({ body: InstallSensorBody, response: SensorSchema })
  async install(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      InstallSensor,
      { ...(body as object), sensor_id: id },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('sensors/:id/uninstall')
  @ApiCommand({ body: ReasonBody, response: SensorSchema })
  async uninstall(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(UninstallSensor, { ...body, sensor_id: id }, principal, request, reply, {
      versioned: true,
    });
  }

  @Get('sensors/:id/history')
  @ApiResult(z.array(StateTransition))
  async history(@CurrentPrincipal() principal: Principal, @Param('id', new UuidPipe()) id: string) {
    return this.read(principal, P.SENSOR_READ, async (tx) => {
      await new SensorRepository(tx).get(id);
      return transitionHistory(tx, this.db.platform, [id]);
    });
  }

  @Get('sensors/:id/readings')
  async readings(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(SensorReadingQuery)) q: z.output<typeof SensorReadingQuery>,
  ) {
    const window = resolveWindow(q, this.clock.now(), 1);
    return this.read(principal, P.TELEMETRY_READ, async (tx) =>
      sensorReadings(tx, await new SensorRepository(tx).get(id), window, q.resolution, q.limit),
    );
  }

  @Get('sensors/:id/connectivity')
  async connectivity(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, P.TELEMETRY_READ, async (tx) => {
      await new SensorRepository(tx).get(id);
      const rows = await tx
        .select()
        .from(connectivityEventTable)
        .where(eq(connectivityEventTable.sensorId, id))
        .orderBy(desc(connectivityEventTable.occurredAt))
        .limit(200);
      return rows.map((r) => ({
        id: r.id,
        sensor_id: r.sensorId,
        machine_id: r.machineId,
        connectivity: r.connectivity,
        occurred_at: r.occurredAt.toISOString(),
        detail: r.detail,
      }));
    });
  }

  @Get('sensors/:id/thresholds')
  async thresholds(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
  ) {
    return this.read(principal, P.SENSOR_READ, async (tx) => {
      await new SensorRepository(tx).get(id);
      return (await new ThresholdRepository(tx).forSensors([id])).map(thresholdView);
    });
  }

  @Post('sensors/:id/thresholds')
  @ApiCommand({ body: CreateThresholdBody, response: SensorThresholdSchema, status: 201 })
  async createThreshold(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      CreateThreshold,
      { ...(body as object), sensor_id: id },
      principal,
      request,
      reply,
    );
  }

  @Patch('sensors/:id/thresholds/:tid')
  @ApiCommand({ body: UpdateThresholdBody, response: SensorThresholdSchema })
  async updateThreshold(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('tid', new UuidPipe()) tid: string,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(
      UpdateThreshold,
      { ...(body as object), sensor_id: id, threshold_id: tid },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Post('sensors/:id/thresholds/:tid/:action')
  async thresholdAction(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('tid', new UuidPipe()) tid: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, CATALOG_ACTIONS);
    return this.run(
      ChangeThresholdStatus,
      { sensor_id: id, threshold_id: tid, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  @Get('sensors/:id/threshold-violations')
  async violations(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Query(new ZodPipe(TimeWindowQuery)) q: z.output<typeof TimeWindowQuery>,
  ) {
    const window = resolveWindow(q, this.clock.now(), 30);
    return this.read(principal, P.TELEMETRY_READ, async (tx) => {
      const sensor = await new SensorRepository(tx).get(id);
      const rows = await tx
        .select()
        .from(violationTable)
        .where(and(eq(violationTable.sensorId, id), gte(violationTable.startedAt, window.from)))
        .orderBy(desc(violationTable.startedAt))
        .limit(500);
      return rows.map((v) => violationView(v, sensor.sensorCode));
    });
  }

  @Post('sensors/:id/:action')
  @ApiCommand({ body: StatusActionBody, response: SensorSchema })
  async action(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Param('action') action: string,
    @Body(new ZodPipe(StatusActionBody)) body: StatusActionBody,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    checkAction(action, SENSOR_ACTIONS);
    return this.run(
      ChangeSensorStatus,
      { sensor_id: id, action, reason: body.reason },
      principal,
      request,
      reply,
      { versioned: true },
    );
  }

  // -- integrations ----------------------------------------------------------------------------------
  @Get('sensor-integrations')
  @ApiResult(z.array(SensorIntegrationSchema))
  async integrations(
    @CurrentPrincipal() principal: Principal,
    @Query(new ZodPipe(z.object({ site_id: z.uuid().optional() }))) q: { site_id?: string },
  ) {
    return this.read(principal, P.INTEGRATION_MANAGE, async (tx) => {
      const repo = new IntegrationRepository(tx);
      const rows = await repo.list(q.site_id);
      const counts = await repo.sensorCounts(rows.map((r) => r.id));
      return rows.map((i) => integrationView(i, counts.get(i.id) ?? 0));
    });
  }

  @Post('sensor-integrations')
  @ApiCommand({ body: CreateIntegrationBody, response: IntegrationWithKey, status: 201 })
  async createIntegration(
    @CurrentPrincipal() principal: Principal,
    @Body() body: unknown,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(CreateIntegration, body, principal, request, reply);
  }

  @Post('sensor-integrations/:id/rotate-key')
  @ApiCommand({ response: IntegrationWithKey })
  async rotate(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(RotateIntegrationKey, { integration_id: id }, principal, request, reply);
  }

  @Post('sensor-integrations/:id/revoke')
  @ApiCommand({ body: ReasonBody, response: SensorIntegrationSchema })
  async revoke(
    @CurrentPrincipal() principal: Principal,
    @Param('id', new UuidPipe()) id: string,
    @Body(new ZodPipe(ReasonBody)) body: z.output<typeof ReasonBody>,
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    return this.run(RevokeIntegration, { ...body, integration_id: id }, principal, request, reply);
  }

  // -- ingestion boundary ----------------------------------------------------------------------------
  /**
   * Edge gateways post batches with `X-Api-Key: <integration id>.<secret>` and
   * `X-Organization-Id`. Not a user session: the key authenticates one integration
   * of one plant, and only that integration's sensors are accepted.
   */
  @Public()
  @Post('integrations/telemetry')
  @HttpCode(200)
  @ApiCommand({ body: TelemetryBatch, response: TelemetryResult })
  async ingest(
    @Headers('x-api-key') apiKey: string | undefined,
    @Headers('x-organization-id') tenantId: string | undefined,
    @Body() body: unknown,
  ) {
    // Authenticate before validating, so an unauthenticated caller learns nothing about the payload.
    const integration = await this.ingestor.authenticate(tenantId, apiKey);
    const now = this.clock.now();
    if (!limiter.take(integration.id, now.getTime())) {
      throw new RateLimited('Too many telemetry requests; slow down', { code: 'RATE_LIMITED' });
    }
    return this.ingestor.ingest(integration, new ZodPipe(TelemetryBatch).transform(body), now);
  }
}
