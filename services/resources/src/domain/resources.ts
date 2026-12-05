/**
 * Production infrastructure: production lines, work centers and workstations
 * (docs/DEV_SECTIONS/B-production-management.md §3.1, §4.4).
 *
 * A workstation is a place/resource where an operation is performed. It is not a
 * machine: machines (Machine & Asset module) will reference workstations later.
 * Lifecycle status (is it in use?) and operational availability (can work start there
 * now?) are separate and change through separate commands.
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import Decimal from 'decimal.js';
import type {
  ResourceAction,
  ResourceStatus,
  WorkstationAction,
  WorkstationAvailability,
  WorkstationStatus,
  WorkstationType,
} from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._/-]{0,39}$/;

export const RESOURCE_LIFECYCLE = new StateMachine<ResourceStatus, ResourceAction>('Resource', [
  { action: 'activate', from: ['inactive'], to: 'active' },
  { action: 'deactivate', from: ['active'], to: 'inactive' },
]);

export const WORKSTATION_LIFECYCLE = new StateMachine<WorkstationStatus, WorkstationAction>(
  'Workstation',
  [
    { action: 'activate', from: ['inactive'], to: 'active' },
    { action: 'deactivate', from: ['active'], to: 'inactive' },
    { action: 'retire', from: ['active', 'inactive'], to: 'retired' },
  ],
);

export type ChangeSet = Record<string, { from: unknown; to: unknown }>;

interface Audited {
  id: string;
  tenantId: string;
  siteId: string;
  code: string;
  name: string;
  description: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export function normalizeCode(errors: ErrorCollector, raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) {
    errors.add('code', "1-40 chars: A-Z, 0-9, '.', '_', '/', '-'", 'INVALID_CODE');
  }
  return code;
}

export function checkName(errors: ErrorCollector, name: string): void {
  if (!name.trim()) errors.add('name', 'Name is required', 'REQUIRED');
}

/** Apply `next` onto `target`, returning the field-level changes (wire names). */
export function applyChanges<T extends object>(
  target: T,
  next: Partial<T>,
  wire: Partial<Record<keyof T, string>>,
): ChangeSet {
  const changes: ChangeSet = {};
  for (const [key, value] of Object.entries(next) as [keyof T, unknown][]) {
    if (value === undefined) continue;
    const current = target[key];
    if (JSON.stringify(current) !== JSON.stringify(value)) {
      changes[wire[key] ?? String(key)] = { from: current, to: value };
      (target as Record<keyof T, unknown>)[key] = value;
    }
  }
  return changes;
}

abstract class PlantResource extends AggregateRoot {
  siteId: string;
  code: string;
  name: string;
  description: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  protected constructor(s: Audited) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.code = s.code;
    this.name = s.name;
    this.description = s.description;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  protected touchUpdate(now: Date, actorId: string): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
  }
}

// -- production line --------------------------------------------------------------------------------
export interface ProductionLineState extends Audited {
  status: ResourceStatus;
}

export class ProductionLine extends PlantResource {
  readonly meta: AggregateMeta = {
    aggregateType: 'ProductionLine',
    eventPrefix: 'mom.resources.production_line',
    publishesState: false,
  };
  status: ResourceStatus;

  private constructor(s: ProductionLineState) {
    super(s);
    this.status = s.status;
  }

  static rehydrate(s: ProductionLineState): ProductionLine {
    return new ProductionLine(s);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    code: string;
    name: string;
    description?: string | null;
    now: Date;
    actorId: string;
  }): ProductionLine {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    errors.throwIfAny('Invalid production line');
    const line = new ProductionLine({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      code,
      name: input.name.trim(),
      description: input.description ?? null,
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    line.markNew();
    line.recordTransition('create', null, 'active', input.now);
    line.recordEvent('created', input.now, line.snapshot(), { siteId: line.siteId });
    return line;
  }

  update(input: { name?: string; description?: string | null }, now: Date, actorId: string) {
    if (input.name !== undefined) {
      const errors = new ErrorCollector();
      checkName(errors, input.name);
      errors.throwIfAny('Invalid production line');
    }
    const changes = applyChanges<ProductionLine>(
      this,
      { name: input.name?.trim(), description: input.description },
      {},
    );
    if (Object.keys(changes).length) {
      this.touchUpdate(now, actorId);
      this.recordEvent(
        'updated',
        now,
        { production_line_id: this.id, changes },
        { siteId: this.siteId },
      );
    }
    return changes;
  }

  apply(action: string, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = RESOURCE_LIFECYCLE.target(from, action);
    this.touchUpdate(now, actorId);
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { production_line_id: this.id, action, from, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  get allowedActions(): ResourceAction[] {
    return RESOURCE_LIFECYCLE.allowedActions(this.status);
  }

  snapshot(): JsonObject {
    return {
      production_line_id: this.id,
      site_id: this.siteId,
      code: this.code,
      name: this.name,
      status: this.status,
    };
  }
}

// -- work center ------------------------------------------------------------------------------------
export interface WorkCenterState extends Audited {
  workCenterType: string;
  capacityUnits: number;
  efficiencyPct: string;
  status: ResourceStatus;
}

function checkEfficiency(errors: ErrorCollector, value: string): string {
  const d = new Decimal(value);
  if (d.lte(0) || d.gt(200)) {
    errors.add('efficiency_pct', 'Efficiency must be above 0 and at most 200 %', 'OUT_OF_RANGE');
  }
  return d.toFixed();
}

export class WorkCenter extends PlantResource {
  readonly meta: AggregateMeta = {
    aggregateType: 'WorkCenter',
    eventPrefix: 'mom.resources.work_center',
    // Reference data for product-definition (routings) and production.
    publishesState: true,
  };
  workCenterType: string;
  capacityUnits: number;
  efficiencyPct: string;
  status: ResourceStatus;

  private constructor(s: WorkCenterState) {
    super(s);
    this.workCenterType = s.workCenterType;
    this.capacityUnits = s.capacityUnits;
    this.efficiencyPct = new Decimal(s.efficiencyPct).toFixed();
    this.status = s.status;
  }

  static rehydrate(s: WorkCenterState): WorkCenter {
    return new WorkCenter(s);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    code: string;
    name: string;
    description?: string | null;
    workCenterType: string;
    capacityUnits: number;
    efficiencyPct: string;
    now: Date;
    actorId: string;
  }): WorkCenter {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    const efficiencyPct = checkEfficiency(errors, input.efficiencyPct);
    errors.throwIfAny('Invalid work center');
    const wc = new WorkCenter({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      code,
      name: input.name.trim(),
      description: input.description ?? null,
      workCenterType: input.workCenterType.trim().toLowerCase(),
      capacityUnits: input.capacityUnits,
      efficiencyPct,
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    wc.markNew();
    wc.recordTransition('create', null, 'active', input.now);
    wc.recordEvent('created', input.now, wc.snapshot(), { siteId: wc.siteId });
    return wc;
  }

  update(
    input: {
      name?: string;
      description?: string | null;
      workCenterType?: string;
      capacityUnits?: number;
      efficiencyPct?: string;
    },
    now: Date,
    actorId: string,
  ): ChangeSet {
    const errors = new ErrorCollector();
    if (input.name !== undefined) checkName(errors, input.name);
    const efficiencyPct =
      input.efficiencyPct !== undefined ? checkEfficiency(errors, input.efficiencyPct) : undefined;
    errors.throwIfAny('Invalid work center');
    const changes = applyChanges<WorkCenter>(
      this,
      {
        name: input.name?.trim(),
        description: input.description,
        workCenterType: input.workCenterType?.trim().toLowerCase(),
        capacityUnits: input.capacityUnits,
        efficiencyPct,
      },
      {
        workCenterType: 'work_center_type',
        capacityUnits: 'capacity_units',
        efficiencyPct: 'efficiency_pct',
      },
    );
    if (Object.keys(changes).length) {
      this.touchUpdate(now, actorId);
      this.recordEvent(
        'updated',
        now,
        { work_center_id: this.id, changes },
        { siteId: this.siteId },
      );
    }
    return changes;
  }

  apply(action: string, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = RESOURCE_LIFECYCLE.target(from, action);
    this.touchUpdate(now, actorId);
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { work_center_id: this.id, action, from, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  get allowedActions(): ResourceAction[] {
    return RESOURCE_LIFECYCLE.allowedActions(this.status);
  }

  override stateSnapshot(): JsonObject {
    return this.snapshot();
  }

  snapshot(): JsonObject {
    return {
      work_center_id: this.id,
      site_id: this.siteId,
      code: this.code,
      name: this.name,
      work_center_type: this.workCenterType,
      capacity_units: this.capacityUnits,
      efficiency_pct: this.efficiencyPct,
      status: this.status,
    };
  }
}

// -- workstation ------------------------------------------------------------------------------------
export interface WorkstationState extends Audited {
  workCenterId: string;
  productionLineId: string | null;
  workstationType: WorkstationType;
  capacityUnits: number;
  status: WorkstationStatus;
  availability: WorkstationAvailability;
  availabilityReason: string | null;
}

/** What the application layer knows about a work center or line a workstation is put on. */
export interface ParentFacts {
  id: string;
  siteId: string;
  status: ResourceStatus;
}

function checkParent(
  errors: ErrorCollector,
  field: string,
  siteId: string,
  parent: ParentFacts,
  label: string,
): void {
  if (parent.siteId !== siteId) {
    errors.add(field, `The ${label} belongs to another plant`, 'WRONG_PLANT');
  } else if (parent.status !== 'active') {
    errors.add(field, `The ${label} is inactive`, 'INACTIVE');
  }
}

export class Workstation extends PlantResource {
  readonly meta: AggregateMeta = {
    aggregateType: 'Workstation',
    eventPrefix: 'mom.resources.workstation',
    publishesState: true,
  };
  workCenterId: string;
  productionLineId: string | null;
  workstationType: WorkstationType;
  capacityUnits: number;
  status: WorkstationStatus;
  availability: WorkstationAvailability;
  availabilityReason: string | null;

  private constructor(s: WorkstationState) {
    super(s);
    this.workCenterId = s.workCenterId;
    this.productionLineId = s.productionLineId;
    this.workstationType = s.workstationType;
    this.capacityUnits = s.capacityUnits;
    this.status = s.status;
    this.availability = s.availability;
    this.availabilityReason = s.availabilityReason;
  }

  static rehydrate(s: WorkstationState): Workstation {
    return new Workstation(s);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    workCenter: ParentFacts;
    productionLine: ParentFacts | null;
    code: string;
    name: string;
    description?: string | null;
    workstationType: WorkstationType;
    capacityUnits: number;
    now: Date;
    actorId: string;
  }): Workstation {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    checkParent(errors, 'work_center_id', input.siteId, input.workCenter, 'work center');
    if (input.productionLine) {
      checkParent(
        errors,
        'production_line_id',
        input.siteId,
        input.productionLine,
        'production line',
      );
    }
    errors.throwIfAny('Invalid workstation');
    const ws = new Workstation({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      workCenterId: input.workCenter.id,
      productionLineId: input.productionLine?.id ?? null,
      code,
      name: input.name.trim(),
      description: input.description ?? null,
      workstationType: input.workstationType,
      capacityUnits: input.capacityUnits,
      status: 'active',
      availability: 'available',
      availabilityReason: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    ws.markNew();
    ws.recordTransition('create', null, 'active', input.now);
    ws.recordEvent('created', input.now, ws.snapshot(), { siteId: ws.siteId });
    return ws;
  }

  update(
    input: {
      name?: string;
      description?: string | null;
      workstationType?: WorkstationType;
      capacityUnits?: number;
      workCenter?: ParentFacts;
      productionLine?: ParentFacts | null;
    },
    now: Date,
    actorId: string,
  ): ChangeSet {
    if (this.status === 'retired') {
      throw new InvalidStateTransition('Retired workstations cannot be changed', {
        code: 'WORKSTATION_RETIRED',
      });
    }
    const errors = new ErrorCollector();
    if (input.name !== undefined) checkName(errors, input.name);
    if (input.workCenter) {
      checkParent(errors, 'work_center_id', this.siteId, input.workCenter, 'work center');
    }
    if (input.productionLine) {
      checkParent(
        errors,
        'production_line_id',
        this.siteId,
        input.productionLine,
        'production line',
      );
    }
    errors.throwIfAny('Invalid workstation');
    const changes = applyChanges<Workstation>(
      this,
      {
        name: input.name?.trim(),
        description: input.description,
        workstationType: input.workstationType,
        capacityUnits: input.capacityUnits,
        workCenterId: input.workCenter?.id,
        productionLineId:
          input.productionLine === undefined ? undefined : (input.productionLine?.id ?? null),
      },
      {
        workstationType: 'workstation_type',
        capacityUnits: 'capacity_units',
        workCenterId: 'work_center_id',
        productionLineId: 'production_line_id',
      },
    );
    if (Object.keys(changes).length) {
      this.touchUpdate(now, actorId);
      this.recordEvent(
        'updated',
        now,
        { workstation_id: this.id, changes },
        { siteId: this.siteId },
      );
    }
    return changes;
  }

  apply(action: string, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = WORKSTATION_LIFECYCLE.target(from, action);
    if (this.status === 'retired') {
      this.availability = 'unavailable';
      this.availabilityReason = reason ?? 'Retired';
    }
    this.touchUpdate(now, actorId);
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { workstation_id: this.id, action, from, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  /** Operational availability (e.g. maintenance) with an optional reason. */
  setAvailability(
    availability: WorkstationAvailability,
    reason: string | null,
    now: Date,
    actorId: string,
  ): boolean {
    if (this.status === 'retired') {
      throw new InvalidStateTransition('Retired workstations cannot change availability', {
        code: 'WORKSTATION_RETIRED',
      });
    }
    if (availability === this.availability && reason === this.availabilityReason) return false;
    const from = this.availability;
    this.availability = availability;
    this.availabilityReason = availability === 'available' ? null : reason;
    this.touchUpdate(now, actorId);
    this.recordTransition('set_availability', from, availability, now, reason);
    this.recordEvent(
      'availability_changed',
      now,
      { workstation_id: this.id, from, to: availability, reason },
      { siteId: this.siteId },
    );
    return true;
  }

  get allowedActions(): WorkstationAction[] {
    return WORKSTATION_LIFECYCLE.allowedActions(this.status);
  }

  override stateSnapshot(): JsonObject {
    return this.snapshot();
  }

  snapshot(): JsonObject {
    return {
      workstation_id: this.id,
      site_id: this.siteId,
      work_center_id: this.workCenterId,
      production_line_id: this.productionLineId,
      code: this.code,
      name: this.name,
      workstation_type: this.workstationType,
      capacity_units: this.capacityUnits,
      status: this.status,
      availability: this.availability,
    };
  }
}
