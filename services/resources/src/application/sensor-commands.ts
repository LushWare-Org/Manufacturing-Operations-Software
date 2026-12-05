/** Sensor, threshold and integration commands (plan §5.4). */
import { z } from 'zod';
import {
  CATALOG_ACTIONS,
  CreateIntegrationBody,
  CreateSensorBody,
  CreateThresholdBody,
  InstallSensorBody,
  ReasonBody,
  SENSOR_ACTIONS,
  UpdateSensorBody,
  UpdateThresholdBody,
} from '@mom/contracts';
import { Conflict, NotFound } from '@mom/kernel';
import { defineCommand, type CommandContext, type CommandDefinition } from '@mom/service-kit';
import type { RefFacts } from '../domain/machine';
import { Integration, Sensor, Threshold } from '../domain/sensors';
import {
  CatalogRepository,
  IntegrationRepository,
  MachineRepository,
  SensorRepository,
  ThresholdRepository,
} from '../infrastructure/machine-repositories';
import { meterTable } from '../infrastructure/machine-tables';
import { and, eq } from 'drizzle-orm';
import { authorize, requireActiveSite } from './commands';
import { MACHINE_PERMISSIONS as P } from './machine-commands';
import { timeline } from './machine-ops';
import { integrationView, sensorView, thresholdView } from './machine-views';

const actor = (ctx: CommandContext) => ctx.principal.id;
const reasonOf = (ctx: CommandContext, r: string | null | undefined) =>
  r?.trim() || ctx.meta.reason || null;

async function loadSensor(ctx: CommandContext, id: string) {
  const sensor = await new SensorRepository(ctx.tx).get(id, true);
  authorize(ctx, P.SENSOR_MANAGE, sensor.siteId);
  return sensor;
}

async function machineCode(ctx: CommandContext, id: string | null) {
  if (!id) return null;
  return (await new MachineRepository(ctx.tx).get(id)).machineCode;
}

async function sensorTimeline(
  ctx: CommandContext,
  machineId: string,
  type: string,
  summary: string,
  details: object,
) {
  const machine = await new MachineRepository(ctx.tx).get(machineId);
  await timeline(ctx.tx, {
    machine,
    type,
    summary,
    details: details as Record<string, unknown>,
    source: 'user',
    actorId: actor(ctx),
    at: ctx.now,
    now: ctx.now,
  });
}

export const RegisterSensor = defineCommand({
  type: 'resources.RegisterSensor.v1',
  permission: P.SENSOR_MANAGE,
  scopePermission: P.SENSOR_READ,
  schema: CreateSensorBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new SensorRepository(ctx.tx);
    const machine = cmd.machine_id
      ? await new MachineRepository(ctx.tx).lifecycleFacts(cmd.machine_id)
      : null;
    const sensor = Sensor.register({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      sensorCode: cmd.sensor_code,
      name: cmd.name,
      sensorType: cmd.sensor_type,
      measurementType: cmd.measurement_type,
      unit: cmd.unit ?? null,
      machine,
      integration: cmd.integration_id
        ? await new IntegrationRepository(ctx.tx).facts(cmd.integration_id)
        : null,
      manufacturer: cmd.manufacturer_id
        ? await new CatalogRepository(ctx.tx, 'machine_manufacturer').facts(cmd.manufacturer_id)
        : null,
      edits: {
        externalId: cmd.external_id ?? null,
        model: cmd.model ?? null,
        serialNumber: cmd.serial_number ?? null,
        installationDate: cmd.installation_date ?? null,
        samplingIntervalSeconds: cmd.sampling_interval_seconds ?? null,
        staleAfterSeconds: cmd.stale_after_seconds,
      },
      now: ctx.now,
      actorId: actor(ctx),
    });
    if (await repo.codeExists(sensor.sensorCode)) {
      throw new Conflict(`Sensor code ${sensor.sensorCode} already exists`, {
        code: 'CODE_EXISTS',
      });
    }
    await repo.save(sensor);
    if (sensor.machineId) {
      await sensorTimeline(
        ctx,
        sensor.machineId,
        'sensor.installed',
        `Sensor ${sensor.sensorCode} installed`,
        { sensor_id: sensor.id },
      );
    }
    ctx.track(sensor);
    return sensorView(sensor, ctx.now, await machineCode(ctx, sensor.machineId));
  },
});

export const UpdateSensor = defineCommand({
  type: 'resources.UpdateSensor.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: z.object({ sensor_id: z.uuid(), changes: UpdateSensorBody }),
  async handle(cmd, ctx) {
    const sensor = await loadSensor(ctx, cmd.sensor_id);
    ctx.requireVersion(sensor);
    const c = cmd.changes;
    let integration: RefFacts | null | undefined;
    if (c.integration_id !== undefined) {
      integration = c.integration_id
        ? await new IntegrationRepository(ctx.tx).facts(c.integration_id)
        : null;
    }
    let manufacturer: RefFacts | null | undefined;
    if (c.manufacturer_id !== undefined) {
      manufacturer = c.manufacturer_id
        ? await new CatalogRepository(ctx.tx, 'machine_manufacturer').facts(c.manufacturer_id)
        : null;
    }
    const changes = sensor.update(
      {
        name: c.name,
        sensorType: c.sensor_type,
        externalId: c.external_id,
        model: c.model,
        serialNumber: c.serial_number,
        installationDate: c.installation_date,
        samplingIntervalSeconds: c.sampling_interval_seconds,
        staleAfterSeconds: c.stale_after_seconds,
        healthStatus: c.health_status,
      },
      { integration, manufacturer },
      ctx.now,
      actor(ctx),
    );
    if (Object.keys(changes).length) {
      await new SensorRepository(ctx.tx).save(sensor);
      ctx.track(sensor);
    }
    ctx.audit({ resourceType: 'Sensor', resourceId: sensor.id, changes });
    return sensorView(sensor, ctx.now, await machineCode(ctx, sensor.machineId));
  },
});

export const InstallSensor = defineCommand({
  type: 'resources.InstallSensor.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: InstallSensorBody.extend({ sensor_id: z.uuid() }),
  async handle(cmd, ctx) {
    const sensor = await loadSensor(ctx, cmd.sensor_id);
    ctx.requireVersion(sensor);
    const machine = await new MachineRepository(ctx.tx).lifecycleFacts(cmd.machine_id);
    const reason = reasonOf(ctx, cmd.reason);
    sensor.install(machine, ctx.now, actor(ctx), reason);
    await new SensorRepository(ctx.tx).save(sensor);
    await sensorTimeline(
      ctx,
      machine.id,
      'sensor.installed',
      `Sensor ${sensor.sensorCode} installed${reason ? ` — ${reason}` : ''}`,
      { sensor_id: sensor.id },
    );
    ctx.track(sensor);
    return sensorView(sensor, ctx.now, await machineCode(ctx, sensor.machineId));
  },
});

export const UninstallSensor = defineCommand({
  type: 'resources.UninstallSensor.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: ReasonBody.extend({ sensor_id: z.uuid() }),
  async handle(cmd, ctx) {
    const sensor = await loadSensor(ctx, cmd.sensor_id);
    ctx.requireVersion(sensor);
    const reason = reasonOf(ctx, cmd.reason);
    const machineId = sensor.uninstall(ctx.now, actor(ctx), reason);
    // Meters fed by this sensor fall back to manual entry.
    await ctx.tx
      .update(meterTable)
      .set({ sensorId: null, source: 'manual' })
      .where(and(eq(meterTable.sensorId, sensor.id), eq(meterTable.machineId, machineId)));
    await new SensorRepository(ctx.tx).save(sensor);
    await sensorTimeline(
      ctx,
      machineId,
      'sensor.uninstalled',
      `Sensor ${sensor.sensorCode} uninstalled${reason ? ` — ${reason}` : ''}`,
      { sensor_id: sensor.id },
    );
    ctx.track(sensor);
    return sensorView(sensor, ctx.now, null);
  },
});

export const ChangeSensorStatus = defineCommand({
  type: 'resources.ChangeSensorStatus.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: z.object({
    sensor_id: z.uuid(),
    action: z.enum(SENSOR_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const sensor = await loadSensor(ctx, cmd.sensor_id);
    ctx.requireVersion(sensor);
    sensor.apply(cmd.action, ctx.now, actor(ctx), reasonOf(ctx, cmd.reason));
    await new SensorRepository(ctx.tx).save(sensor);
    ctx.track(sensor);
    return sensorView(sensor, ctx.now, await machineCode(ctx, sensor.machineId));
  },
});

// -- thresholds ------------------------------------------------------------------------------------
export const CreateThreshold = defineCommand({
  type: 'resources.CreateSensorThreshold.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: CreateThresholdBody.extend({ sensor_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const sensor = await loadSensor(ctx, cmd.sensor_id);
    const existing = await new ThresholdRepository(ctx.tx).forSensors([sensor.id], true);
    if (
      existing.some((t) => t.thresholdType === cmd.threshold_type && t.severity === cmd.severity)
    ) {
      throw new Conflict(
        `An active ${cmd.severity} ${cmd.threshold_type} threshold exists; change it instead`,
        {
          code: 'THRESHOLD_EXISTS',
        },
      );
    }
    const threshold = Threshold.create({
      sensor,
      thresholdType: cmd.threshold_type,
      severity: cmd.severity,
      value: cmd.value,
      now: ctx.now,
      actorId: actor(ctx),
    });
    await new ThresholdRepository(ctx.tx).save(threshold);
    ctx.track(threshold);
    return thresholdView(threshold);
  },
});

async function loadThreshold(ctx: CommandContext, sensorId: string, thresholdId: string) {
  const sensor = await loadSensor(ctx, sensorId);
  const threshold = await new ThresholdRepository(ctx.tx).get(thresholdId, true);
  if (threshold.sensorId !== sensor.id)
    throw new NotFound('Threshold not found', { code: 'THRESHOLD_NOT_FOUND' });
  ctx.requireVersion(threshold);
  return threshold;
}

export const UpdateThreshold = defineCommand({
  type: 'resources.UpdateSensorThreshold.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: UpdateThresholdBody.extend({ sensor_id: z.uuid(), threshold_id: z.uuid() }),
  async handle(cmd, ctx) {
    const threshold = await loadThreshold(ctx, cmd.sensor_id, cmd.threshold_id);
    const changes = threshold.update(cmd.value, ctx.now, actor(ctx));
    if (Object.keys(changes).length) {
      await new ThresholdRepository(ctx.tx).save(threshold);
      ctx.track(threshold);
    }
    ctx.audit({ resourceType: 'SensorThreshold', resourceId: threshold.id, changes });
    return thresholdView(threshold);
  },
});

export const ChangeThresholdStatus = defineCommand({
  type: 'resources.ChangeSensorThresholdStatus.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: z.object({
    sensor_id: z.uuid(),
    threshold_id: z.uuid(),
    action: z.enum(CATALOG_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const threshold = await loadThreshold(ctx, cmd.sensor_id, cmd.threshold_id);
    threshold.apply(cmd.action, ctx.now, actor(ctx), reasonOf(ctx, cmd.reason));
    await new ThresholdRepository(ctx.tx).save(threshold);
    ctx.track(threshold);
    return thresholdView(threshold);
  },
});

// -- integrations ----------------------------------------------------------------------------------
export const CreateIntegration = defineCommand({
  type: 'resources.CreateSensorIntegration.v1',
  permission: P.INTEGRATION_MANAGE,
  scopePermission: P.SENSOR_READ,
  schema: CreateIntegrationBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new IntegrationRepository(ctx.tx);
    const integration = Integration.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      code: cmd.code,
      name: cmd.name,
      integrationType: cmd.integration_type,
      now: ctx.now,
      actorId: actor(ctx),
    });
    if (await repo.codeExists(integration.code)) {
      throw new Conflict(`Integration code ${integration.code} already exists`, {
        code: 'CODE_EXISTS',
      });
    }
    await repo.save(integration);
    ctx.track(integration);
    return { ...integrationView(integration, 0), api_key: integration.apiKey! };
  },
});

async function loadIntegration(ctx: CommandContext, id: string) {
  const integration = await new IntegrationRepository(ctx.tx).get(id, true);
  authorize(ctx, P.INTEGRATION_MANAGE, integration.siteId);
  return integration;
}

export const RotateIntegrationKey = defineCommand({
  type: 'resources.RotateSensorIntegrationKey.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: z.object({ integration_id: z.uuid() }),
  async handle(cmd, ctx) {
    const integration = await loadIntegration(ctx, cmd.integration_id);
    integration.rotate(ctx.now, actor(ctx));
    await new IntegrationRepository(ctx.tx).save(integration);
    ctx.track(integration);
    return { ...integrationView(integration), api_key: integration.apiKey! };
  },
});

export const RevokeIntegration = defineCommand({
  type: 'resources.RevokeSensorIntegration.v1',
  permission: null,
  scopePermission: P.SENSOR_READ,
  schema: ReasonBody.extend({ integration_id: z.uuid() }),
  async handle(cmd, ctx) {
    const integration = await loadIntegration(ctx, cmd.integration_id);
    integration.revoke(ctx.now, actor(ctx), reasonOf(ctx, cmd.reason));
    await new IntegrationRepository(ctx.tx).save(integration);
    ctx.track(integration);
    return integrationView(integration);
  },
});

export const SENSOR_COMMANDS: CommandDefinition[] = [
  RegisterSensor,
  UpdateSensor,
  InstallSensor,
  UninstallSensor,
  ChangeSensorStatus,
  CreateThreshold,
  UpdateThreshold,
  ChangeThresholdStatus,
  CreateIntegration,
  RotateIntegrationKey,
  RevokeIntegration,
] as CommandDefinition[];
