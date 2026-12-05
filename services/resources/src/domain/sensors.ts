/**
 * Sensors, thresholds and integrations (plan §3.8, §4.8, §5.4–§5.5).
 * Telemetry `last_*` columns are maintained by ingestion without a version bump.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  CatalogAction,
  CatalogStatus,
  Connectivity,
  HealthStatus,
  IntegrationStatus,
  IntegrationType,
  MeasurementType,
  ReadingQuality,
  SensorAction,
  SensorStatus,
  SensorType,
  Severity,
  ThresholdType,
} from '@mom/contracts';
import {
  AggregateRoot,
  Conflict,
  ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import { CATALOG_LIFECYCLE, checkRef, type RefFacts } from './machine';
import { sensorUnit } from './operations';
import { applyChanges, checkName, normalizeCode, type ChangeSet } from './resources';

export const SENSOR_LIFECYCLE = new StateMachine<SensorStatus, SensorAction>('Sensor', [
  { action: 'activate', from: ['inactive'], to: 'active' },
  { action: 'deactivate', from: ['active'], to: 'inactive' },
  { action: 'retire', from: ['active', 'inactive'], to: 'retired' },
]);

export interface SensorState {
  id: string;
  tenantId: string;
  siteId: string;
  machineId: string | null;
  integrationId: string | null;
  sensorCode: string;
  externalId: string | null;
  name: string;
  sensorType: SensorType;
  measurementType: MeasurementType;
  unit: string | null;
  manufacturerId: string | null;
  model: string | null;
  serialNumber: string | null;
  installationDate: string | null;
  installedAt: Date | null;
  samplingIntervalSeconds: number | null;
  staleAfterSeconds: number;
  status: SensorStatus;
  connectivity: Connectivity;
  healthStatus: HealthStatus;
  lastSeenAt: Date | null;
  lastRecordedAt: Date | null;
  lastNumericValue: string | null;
  lastTextValue: string | null;
  lastQuality: ReadingQuality | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export type SensorEdits = Partial<{
  name: string;
  sensorType: SensorType;
  externalId: string | null;
  model: string | null;
  serialNumber: string | null;
  installationDate: string | null;
  samplingIntervalSeconds: number | null;
  staleAfterSeconds: number;
  healthStatus: HealthStatus;
}>;

const SENSOR_WIRE: Partial<Record<keyof Sensor, string>> = {
  sensorType: 'sensor_type',
  externalId: 'external_id',
  serialNumber: 'serial_number',
  installationDate: 'installation_date',
  samplingIntervalSeconds: 'sampling_interval_seconds',
  staleAfterSeconds: 'stale_after_seconds',
  healthStatus: 'health_status',
  integrationId: 'integration_id',
  manufacturerId: 'manufacturer_id',
};

export class Sensor extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'Sensor',
    eventPrefix: 'mom.resources.sensor',
    publishesState: false,
  };
  readonly siteId: string;
  machineId: string | null;
  integrationId: string | null;
  readonly sensorCode: string;
  externalId: string | null;
  name: string;
  sensorType: SensorType;
  readonly measurementType: MeasurementType;
  readonly unit: string | null;
  manufacturerId: string | null;
  model: string | null;
  serialNumber: string | null;
  installationDate: string | null;
  installedAt: Date | null;
  samplingIntervalSeconds: number | null;
  staleAfterSeconds: number;
  status: SensorStatus;
  connectivity: Connectivity;
  healthStatus: HealthStatus;
  lastSeenAt: Date | null;
  lastRecordedAt: Date | null;
  lastNumericValue: string | null;
  lastTextValue: string | null;
  lastQuality: ReadingQuality | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: SensorState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.machineId = s.machineId;
    this.integrationId = s.integrationId;
    this.sensorCode = s.sensorCode;
    this.externalId = s.externalId;
    this.name = s.name;
    this.sensorType = s.sensorType;
    this.measurementType = s.measurementType;
    this.unit = s.unit;
    this.manufacturerId = s.manufacturerId;
    this.model = s.model;
    this.serialNumber = s.serialNumber;
    this.installationDate = s.installationDate;
    this.installedAt = s.installedAt;
    this.samplingIntervalSeconds = s.samplingIntervalSeconds;
    this.staleAfterSeconds = s.staleAfterSeconds;
    this.status = s.status;
    this.connectivity = s.connectivity;
    this.healthStatus = s.healthStatus;
    this.lastSeenAt = s.lastSeenAt;
    this.lastRecordedAt = s.lastRecordedAt;
    this.lastNumericValue = s.lastNumericValue;
    this.lastTextValue = s.lastTextValue;
    this.lastQuality = s.lastQuality;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: SensorState): Sensor {
    return new Sensor(s);
  }

  static register(input: {
    tenantId: string;
    siteId: string;
    sensorCode: string;
    name: string;
    sensorType: SensorType;
    measurementType: MeasurementType;
    unit: string | null;
    machine: RefFacts | null;
    integration: RefFacts | null;
    manufacturer: RefFacts | null;
    edits: SensorEdits;
    now: Date;
    actorId: string;
  }): Sensor {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.sensorCode);
    checkName(errors, input.name);
    checkRef(errors, 'integration_id', input.siteId, input.integration);
    checkRef(errors, 'manufacturer_id', null, input.manufacturer);
    if (input.machine) {
      if (input.machine.siteId !== input.siteId) {
        errors.add('machine_id', 'The machine belongs to another plant', 'WRONG_PLANT');
      } else if (['retired', 'disposed'].includes(input.machine.status)) {
        errors.add('machine_id', 'The machine is retired', 'MACHINE_RETIRED');
      }
    }
    const unit = sensorUnit(input.measurementType, input.unit);
    if (input.measurementType === 'other' && !unit) {
      errors.add('unit', 'Sensors of type "other" declare their unit', 'REQUIRED');
    }
    errors.throwIfAny('Invalid sensor');
    const e = input.edits;
    const sensor = new Sensor({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      machineId: input.machine?.id ?? null,
      integrationId: input.integration?.id ?? null,
      sensorCode: code,
      externalId: e.externalId ?? null,
      name: input.name.trim(),
      sensorType: input.sensorType,
      measurementType: input.measurementType,
      unit,
      manufacturerId: input.manufacturer?.id ?? null,
      model: e.model ?? null,
      serialNumber: e.serialNumber ?? null,
      installationDate: e.installationDate ?? null,
      installedAt: input.machine ? input.now : null,
      samplingIntervalSeconds: e.samplingIntervalSeconds ?? null,
      staleAfterSeconds: e.staleAfterSeconds ?? 300,
      status: 'active',
      connectivity: 'unknown',
      healthStatus: 'unknown',
      lastSeenAt: null,
      lastRecordedAt: null,
      lastNumericValue: null,
      lastTextValue: null,
      lastQuality: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    sensor.markNew();
    sensor.recordEvent('registered', input.now, sensor.snapshot(), { siteId: input.siteId });
    return sensor;
  }

  private requireNotRetired(): void {
    if (this.status === 'retired') {
      throw new InvalidStateTransition('Retired sensors cannot be changed', {
        code: 'SENSOR_RETIRED',
      });
    }
  }

  update(
    edits: SensorEdits,
    refs: { integration?: RefFacts | null; manufacturer?: RefFacts | null },
    now: Date,
    actorId: string,
  ): ChangeSet {
    this.requireNotRetired();
    const errors = new ErrorCollector();
    if (edits.name !== undefined) checkName(errors, edits.name);
    if (refs.integration) checkRef(errors, 'integration_id', this.siteId, refs.integration);
    if (refs.manufacturer) checkRef(errors, 'manufacturer_id', null, refs.manufacturer);
    errors.throwIfAny('Invalid sensor');
    const changes = applyChanges<Sensor>(
      this,
      {
        ...edits,
        name: edits.name?.trim(),
        integrationId: refs.integration === undefined ? undefined : (refs.integration?.id ?? null),
        manufacturerId:
          refs.manufacturer === undefined ? undefined : (refs.manufacturer?.id ?? null),
      },
      SENSOR_WIRE,
    );
    if (Object.keys(changes).length) {
      this.stamp(now, actorId);
      this.recordEvent('updated', now, { sensor_id: this.id, changes }, { siteId: this.siteId });
    }
    return changes;
  }

  install(machine: RefFacts, now: Date, actorId: string, reason: string | null): void {
    this.requireNotRetired();
    if (this.machineId) {
      throw new Conflict('The sensor is installed on a machine; uninstall it first', {
        code: 'SENSOR_INSTALLED',
        details: { machine_id: this.machineId },
      });
    }
    const errors = new ErrorCollector();
    if (machine.siteId !== this.siteId) {
      errors.add('machine_id', 'The machine belongs to another plant', 'WRONG_PLANT');
    } else if (['retired', 'disposed'].includes(machine.status)) {
      errors.add('machine_id', 'The machine is retired', 'MACHINE_RETIRED');
    }
    errors.throwIfAny('Invalid installation');
    this.machineId = machine.id;
    this.installedAt = now;
    this.stamp(now, actorId);
    this.recordEvent(
      'installed',
      now,
      { sensor_id: this.id, sensor_code: this.sensorCode, machine_id: machine.id, reason },
      { siteId: this.siteId },
    );
  }

  uninstall(now: Date, actorId: string, reason: string | null): string {
    const machineId = this.machineId;
    if (!machineId) {
      throw new Conflict('The sensor is not installed', { code: 'SENSOR_NOT_INSTALLED' });
    }
    this.machineId = null;
    this.installedAt = null;
    this.stamp(now, actorId);
    this.recordEvent(
      'uninstalled',
      now,
      { sensor_id: this.id, sensor_code: this.sensorCode, machine_id: machineId, reason },
      { siteId: this.siteId },
    );
    return machineId;
  }

  apply(action: SensorAction, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    const to = SENSOR_LIFECYCLE.target(from, action);
    if (action === 'retire' && this.machineId) {
      throw new Conflict('Uninstall the sensor before retiring it', { code: 'SENSOR_INSTALLED' });
    }
    this.status = to;
    this.stamp(now, actorId);
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { sensor_id: this.id, action, from, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  isStale(now: Date): boolean {
    if (this.status !== 'active') return false;
    const seen = this.lastSeenAt ?? this.installedAt ?? this.createdAt;
    return now.getTime() - seen.getTime() > this.staleAfterSeconds * 1000;
  }

  get allowedActions(): SensorAction[] {
    return SENSOR_LIFECYCLE.allowedActions(this.status);
  }

  private stamp(now: Date, actorId: string): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
  }

  snapshot(): JsonObject {
    return {
      sensor_id: this.id,
      site_id: this.siteId,
      sensor_code: this.sensorCode,
      name: this.name,
      machine_id: this.machineId,
      measurement_type: this.measurementType,
      unit: this.unit,
      status: this.status,
    };
  }
}

// -- thresholds ------------------------------------------------------------------------------------
export interface ThresholdState {
  id: string;
  tenantId: string;
  siteId: string;
  sensorId: string;
  thresholdType: ThresholdType;
  severity: Severity;
  value: string;
  status: CatalogStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class Threshold extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'SensorThreshold',
    eventPrefix: 'mom.resources.sensor_threshold',
    publishesState: false,
  };
  readonly siteId: string;
  readonly sensorId: string;
  readonly thresholdType: ThresholdType;
  readonly severity: Severity;
  value: string;
  status: CatalogStatus;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: ThresholdState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.sensorId = s.sensorId;
    this.thresholdType = s.thresholdType;
    this.severity = s.severity;
    this.value = s.value;
    this.status = s.status;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: ThresholdState): Threshold {
    return new Threshold(s);
  }

  static create(input: {
    sensor: Sensor;
    thresholdType: ThresholdType;
    severity: Severity;
    value: string;
    now: Date;
    actorId: string;
  }): Threshold {
    if (input.sensor.unit === null) {
      throw new InvalidStateTransition('Thresholds need a numeric sensor', {
        code: 'SENSOR_NOT_NUMERIC',
      });
    }
    const t = new Threshold({
      id: uuid7(),
      tenantId: input.sensor.tenantId,
      siteId: input.sensor.siteId,
      sensorId: input.sensor.id,
      thresholdType: input.thresholdType,
      severity: input.severity,
      value: input.value,
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    t.markNew();
    t.recordEvent('created', input.now, t.snapshot(), { siteId: t.siteId });
    return t;
  }

  update(value: string, now: Date, actorId: string): ChangeSet {
    const changes = applyChanges<Threshold>(this, { value }, {});
    if (Object.keys(changes).length) {
      this.updatedAt = now;
      this.updatedBy = actorId;
      this.recordEvent('updated', now, { threshold_id: this.id, changes }, { siteId: this.siteId });
    }
    return changes;
  }

  apply(action: CatalogAction, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = CATALOG_LIFECYCLE.target(from, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { threshold_id: this.id, action, from, to: this.status },
      { siteId: this.siteId },
    );
  }

  get allowedActions(): CatalogAction[] {
    return CATALOG_LIFECYCLE.allowedActions(this.status);
  }

  snapshot(): JsonObject {
    return {
      threshold_id: this.id,
      sensor_id: this.sensorId,
      threshold_type: this.thresholdType,
      severity: this.severity,
      value: this.value,
      status: this.status,
    };
  }
}

// -- integrations ----------------------------------------------------------------------------------
export interface IntegrationState {
  id: string;
  tenantId: string;
  siteId: string;
  code: string;
  name: string;
  integrationType: IntegrationType;
  keyHash: string;
  keyHint: string;
  status: IntegrationStatus;
  lastUsedAt: Date | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** Constant-time comparison of a presented secret with the stored hash. */
export function secretMatches(secret: string, keyHash: string): boolean {
  const a = Buffer.from(hashSecret(secret), 'hex');
  const b = Buffer.from(keyHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Parse `X-Api-Key: <integration id>.<secret>`. */
export function parseApiKey(raw: string | undefined): { id: string; secret: string } | null {
  const match = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,200})$/i.exec(raw?.trim() ?? '');
  return match ? { id: match[1]!.toLowerCase(), secret: match[2]! } : null;
}

export class Integration extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'SensorIntegration',
    eventPrefix: 'mom.resources.sensor_integration',
    publishesState: false,
  };
  readonly siteId: string;
  readonly code: string;
  name: string;
  readonly integrationType: IntegrationType;
  keyHash: string;
  keyHint: string;
  status: IntegrationStatus;
  lastUsedAt: Date | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;
  /** Set when a key was generated in this unit of work; shown to the caller once. */
  issuedSecret: string | null = null;

  private constructor(s: IntegrationState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.code = s.code;
    this.name = s.name;
    this.integrationType = s.integrationType;
    this.keyHash = s.keyHash;
    this.keyHint = s.keyHint;
    this.status = s.status;
    this.lastUsedAt = s.lastUsedAt;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: IntegrationState): Integration {
    return new Integration(s);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    code: string;
    name: string;
    integrationType: IntegrationType;
    now: Date;
    actorId: string;
  }): Integration {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    errors.throwIfAny('Invalid integration');
    const i = new Integration({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      code,
      name: input.name.trim(),
      integrationType: input.integrationType,
      keyHash: '',
      keyHint: '',
      status: 'active',
      lastUsedAt: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    i.markNew();
    i.issueKey();
    i.recordEvent('created', input.now, { integration_id: i.id, code }, { siteId: i.siteId });
    return i;
  }

  private issueKey(): void {
    const secret = randomBytes(32).toString('base64url');
    this.keyHash = hashSecret(secret);
    this.keyHint = `…${secret.slice(-4)}`;
    this.issuedSecret = secret;
  }

  get apiKey(): string | null {
    return this.issuedSecret ? `${this.id}.${this.issuedSecret}` : null;
  }

  rotate(now: Date, actorId: string): void {
    if (this.status !== 'active') {
      throw new InvalidStateTransition('Revoked integrations cannot get a new key', {
        code: 'INTEGRATION_REVOKED',
      });
    }
    this.issueKey();
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('key_rotated', now, { integration_id: this.id }, { siteId: this.siteId });
  }

  revoke(now: Date, actorId: string, reason: string | null): void {
    if (this.status !== 'active') {
      throw new InvalidStateTransition('The integration is already revoked', {
        code: 'INTEGRATION_REVOKED',
      });
    }
    this.status = 'revoked';
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition('revoke', 'active', 'revoked', now, reason);
    this.recordEvent('revoked', now, { integration_id: this.id, reason }, { siteId: this.siteId });
  }
}
