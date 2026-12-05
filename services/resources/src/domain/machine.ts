/**
 * Machine & Asset aggregates (docs/DEV_SECTIONS/C-machine-asset-management.md §4):
 * catalog entries, physical locations, machines, availability periods and meters.
 *
 * Versioning: `version` covers master data only (identity, lifecycle, location,
 * functional assignment). Operational status, specifications, capabilities and meter
 * readings are recorded through `EventStream`, so a machine that changes status every
 * minute never invalidates someone's edit form (If-Match) or a projection.
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import type {
  AssignmentType,
  AvailabilitySource,
  AvailabilityStatus,
  AvailabilityType,
  CatalogAction,
  CatalogStatus,
  Criticality,
  LifecycleStatus,
  LocationType,
  MachineLifecycleAction,
  MeterSource,
  MeterType,
  OperationalStatus,
  OwnershipType,
  StatusMode,
  StatusSource,
} from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  ValidationFailed,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';
import { applyChanges, checkName, normalizeCode, type ChangeSet } from './resources';

export type { ChangeSet };

export const CATALOG_LIFECYCLE = new StateMachine<CatalogStatus, CatalogAction>('Catalog', [
  { action: 'activate', from: ['inactive'], to: 'active' },
  { action: 'deactivate', from: ['active'], to: 'inactive' },
]);

export const MACHINE_LIFECYCLE = new StateMachine<LifecycleStatus, MachineLifecycleAction>(
  'Machine',
  [
    { action: 'start_commissioning', from: ['registered'], to: 'commissioning' },
    {
      action: 'activate',
      from: ['registered', 'commissioning', 'temporarily_decommissioned'],
      to: 'active',
    },
    { action: 'decommission', from: ['active', 'commissioning'], to: 'temporarily_decommissioned' },
    {
      action: 'retire',
      from: ['registered', 'commissioning', 'active', 'temporarily_decommissioned'],
      to: 'retired',
    },
    { action: 'dispose', from: ['retired'], to: 'disposed' },
  ],
);

/** Lifecycle states in which the machine can operate (status changes allowed). */
export const OPERATIONAL_LIFECYCLES: readonly LifecycleStatus[] = ['active', 'commissioning'];
const REASON_ACTIONS: readonly MachineLifecycleAction[] = ['decommission', 'retire', 'dispose'];
const LIFECYCLE_EVENT: Record<MachineLifecycleAction, string> = {
  start_commissioning: 'commissioning_started',
  activate: 'activated',
  decommission: 'decommissioned',
  retire: 'retired',
  dispose: 'disposed',
};

export function requireReason(reason: string | null | undefined, what: string): string {
  if (!reason?.trim()) {
    throw new ValidationFailed(`A reason is required to ${what}`, {
      code: 'REASON_REQUIRED',
      violations: [{ field: 'reason', message: 'A reason is required', code: 'REQUIRED' }],
    });
  }
  return reason.trim();
}

/** Facts about a referenced row that validation needs. */
export interface RefFacts {
  id: string;
  siteId: string | null;
  status: string;
  label: string;
}

export function checkRef(
  errors: ErrorCollector,
  field: string,
  siteId: string | null,
  ref: RefFacts | null | undefined,
): void {
  if (!ref) return;
  if (siteId && ref.siteId && ref.siteId !== siteId) {
    errors.add(field, `The ${ref.label} belongs to another plant`, 'WRONG_PLANT');
  } else if (ref.status !== 'active') {
    errors.add(field, `The ${ref.label} is inactive`, 'INACTIVE');
  }
}

/**
 * Events that belong to a machine or sensor without changing its versioned master data
 * (status, specifications, readings…). The command bus persists them like any aggregate.
 */
export class EventStream extends AggregateRoot {
  readonly meta: AggregateMeta;

  constructor(
    aggregateType: string,
    eventPrefix: string,
    id: string,
    tenantId: string,
    version: number,
    readonly siteId: string,
  ) {
    super(id, tenantId, version);
    this.meta = { aggregateType, eventPrefix, publishesState: false };
    this.markNew(); // never bumps the version
  }

  static forMachine(m: { id: string; tenantId: string; version: number; siteId: string }) {
    return new EventStream(
      'Machine',
      'mom.resources.machine',
      m.id,
      m.tenantId,
      m.version,
      m.siteId,
    );
  }

  static forSensor(s: { id: string; tenantId: string; version: number; siteId: string }) {
    return new EventStream('Sensor', 'mom.resources.sensor', s.id, s.tenantId, s.version, s.siteId);
  }

  emit(name: string, now: Date, data: object): void {
    this.recordEvent(name, now, data, { siteId: this.siteId });
  }

  transition(
    action: string,
    from: string | null,
    to: string,
    now: Date,
    reason: string | null,
  ): void {
    this.recordTransition(action, from, to, now, reason);
  }
}

// -- catalogs --------------------------------------------------------------------------------------
export type CatalogKind =
  | 'machine_category'
  | 'machine_manufacturer'
  | 'downtime_reason'
  | 'capability_definition'
  | 'specification_definition';

export const CATALOG_META: Record<CatalogKind, { type: string; prefix: string; label: string }> = {
  machine_category: {
    type: 'MachineCategory',
    prefix: 'mom.resources.machine_category',
    label: 'machine category',
  },
  machine_manufacturer: {
    type: 'MachineManufacturer',
    prefix: 'mom.resources.machine_manufacturer',
    label: 'manufacturer',
  },
  downtime_reason: {
    type: 'DowntimeReason',
    prefix: 'mom.resources.downtime_reason',
    label: 'downtime reason',
  },
  capability_definition: {
    type: 'CapabilityDefinition',
    prefix: 'mom.resources.capability_definition',
    label: 'capability',
  },
  specification_definition: {
    type: 'SpecificationDefinition',
    prefix: 'mom.resources.specification_definition',
    label: 'specification definition',
  },
};

export interface CatalogState {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string | null;
  status: CatalogStatus;
  /** Kind-specific columns (camelCase, as in the Drizzle model). */
  extra: Record<string, unknown>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class CatalogEntry extends AggregateRoot {
  readonly meta: AggregateMeta;
  readonly kind: CatalogKind;
  readonly code: string;
  name: string;
  description: string | null;
  status: CatalogStatus;
  extra: Record<string, unknown>;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(kind: CatalogKind, s: CatalogState) {
    super(s.id, s.tenantId, s.version);
    this.kind = kind;
    this.meta = {
      aggregateType: CATALOG_META[kind].type,
      eventPrefix: CATALOG_META[kind].prefix,
      publishesState: false,
    };
    this.code = s.code;
    this.name = s.name;
    this.description = s.description;
    this.status = s.status;
    this.extra = { ...s.extra };
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(kind: CatalogKind, s: CatalogState): CatalogEntry {
    return new CatalogEntry(kind, s);
  }

  static create(
    kind: CatalogKind,
    input: {
      tenantId: string;
      code: string;
      name: string;
      description?: string | null;
      extra: Record<string, unknown>;
      now: Date;
      actorId: string;
    },
  ): CatalogEntry {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    errors.throwIfAny(`Invalid ${CATALOG_META[kind].label}`);
    const entry = new CatalogEntry(kind, {
      id: uuid7(),
      tenantId: input.tenantId,
      code,
      name: input.name.trim(),
      description: input.description ?? null,
      status: 'active',
      extra: input.extra,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    entry.markNew();
    entry.recordEvent('created', input.now, entry.snapshot());
    return entry;
  }

  update(
    input: { name?: string; description?: string | null; extra?: Record<string, unknown> },
    now: Date,
    actorId: string,
  ): ChangeSet {
    if (input.name !== undefined) {
      const errors = new ErrorCollector();
      checkName(errors, input.name);
      errors.throwIfAny(`Invalid ${CATALOG_META[this.kind].label}`);
    }
    const changes = applyChanges<CatalogEntry>(
      this,
      { name: input.name?.trim(), description: input.description },
      {},
    );
    for (const [key, value] of Object.entries(input.extra ?? {})) {
      if (value === undefined) continue;
      if (JSON.stringify(this.extra[key] ?? null) !== JSON.stringify(value)) {
        changes[key] = { from: this.extra[key] ?? null, to: value };
        this.extra[key] = value;
      }
    }
    if (Object.keys(changes).length) {
      this.updatedAt = now;
      this.updatedBy = actorId;
      this.recordEvent('updated', now, { id: this.id, changes });
    }
    return changes;
  }

  apply(action: string, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = CATALOG_LIFECYCLE.target(from, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent('status_changed', now, { id: this.id, action, from, to: this.status, reason });
  }

  get allowedActions(): CatalogAction[] {
    return CATALOG_LIFECYCLE.allowedActions(this.status);
  }

  snapshot(): JsonObject {
    return {
      id: this.id,
      code: this.code,
      name: this.name,
      status: this.status,
      ...(JSON.parse(JSON.stringify(this.extra)) as JsonObject),
    };
  }
}

// -- locations -------------------------------------------------------------------------------------
export interface AssetLocationState {
  id: string;
  tenantId: string;
  siteId: string;
  parentLocationId: string | null;
  code: string;
  name: string;
  locationType: LocationType;
  description: string | null;
  status: CatalogStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class AssetLocation extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'AssetLocation',
    eventPrefix: 'mom.resources.asset_location',
    publishesState: false,
  };
  readonly siteId: string;
  parentLocationId: string | null;
  readonly code: string;
  name: string;
  locationType: LocationType;
  description: string | null;
  status: CatalogStatus;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: AssetLocationState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.parentLocationId = s.parentLocationId;
    this.code = s.code;
    this.name = s.name;
    this.locationType = s.locationType;
    this.description = s.description;
    this.status = s.status;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: AssetLocationState): AssetLocation {
    return new AssetLocation(s);
  }

  static create(input: {
    tenantId: string;
    siteId: string;
    parent: RefFacts | null;
    code: string;
    name: string;
    locationType: LocationType;
    description?: string | null;
    now: Date;
    actorId: string;
  }): AssetLocation {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    checkRef(errors, 'parent_location_id', input.siteId, input.parent);
    errors.throwIfAny('Invalid location');
    const location = new AssetLocation({
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      parentLocationId: input.parent?.id ?? null,
      code,
      name: input.name.trim(),
      locationType: input.locationType,
      description: input.description ?? null,
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    location.markNew();
    location.recordEvent('created', input.now, location.snapshot(), { siteId: input.siteId });
    return location;
  }

  /** `ancestors` = ids from the new parent up to the root (cycle check). */
  update(
    input: {
      name?: string;
      locationType?: LocationType;
      description?: string | null;
      parent?: RefFacts | null;
      ancestors?: readonly string[];
    },
    now: Date,
    actorId: string,
  ): ChangeSet {
    const errors = new ErrorCollector();
    if (input.name !== undefined) checkName(errors, input.name);
    if (input.parent) {
      checkRef(errors, 'parent_location_id', this.siteId, input.parent);
      if (input.parent.id === this.id || input.ancestors?.includes(this.id)) {
        errors.add(
          'parent_location_id',
          'A location cannot be placed inside itself',
          'LOCATION_CYCLE',
        );
      }
    }
    errors.throwIfAny('Invalid location');
    const changes = applyChanges<AssetLocation>(
      this,
      {
        name: input.name?.trim(),
        locationType: input.locationType,
        description: input.description,
        parentLocationId: input.parent === undefined ? undefined : (input.parent?.id ?? null),
      },
      { locationType: 'location_type', parentLocationId: 'parent_location_id' },
    );
    if (Object.keys(changes).length) {
      this.updatedAt = now;
      this.updatedBy = actorId;
      this.recordEvent('updated', now, { id: this.id, changes }, { siteId: this.siteId });
    }
    return changes;
  }

  apply(action: string, now: Date, actorId: string, reason: string | null): void {
    const from = this.status;
    this.status = CATALOG_LIFECYCLE.target(from, action);
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition(action, from, this.status, now, reason);
    this.recordEvent(
      'status_changed',
      now,
      { id: this.id, action, from, to: this.status, reason },
      { siteId: this.siteId },
    );
  }

  get allowedActions(): CatalogAction[] {
    return CATALOG_LIFECYCLE.allowedActions(this.status);
  }

  snapshot(): JsonObject {
    return {
      location_id: this.id,
      site_id: this.siteId,
      parent_location_id: this.parentLocationId,
      code: this.code,
      name: this.name,
      location_type: this.locationType,
      status: this.status,
    };
  }
}

// -- machines --------------------------------------------------------------------------------------
export interface MachineState {
  id: string;
  tenantId: string;
  siteId: string;
  machineCode: string;
  assetNumber: string | null;
  name: string;
  description: string | null;
  categoryId: string;
  manufacturerId: string | null;
  model: string | null;
  serialNumber: string | null;
  yearBuilt: number | null;
  ownershipType: OwnershipType;
  ownerName: string | null;
  purchaseDate: string | null;
  installationDate: string | null;
  commissioningDate: string | null;
  warrantyStartDate: string | null;
  warrantyEndDate: string | null;
  criticality: Criticality;
  parentMachineId: string | null;
  locationId: string | null;
  workCenterId: string | null;
  productionLineId: string | null;
  departmentId: string | null;
  lifecycleStatus: LifecycleStatus;
  operationalStatus: OperationalStatus;
  statusSince: Date;
  statusSource: StatusSource;
  statusReasonCodeId: string | null;
  statusReason: string | null;
  statusMode: StatusMode;
  notes: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

/** Editable descriptive fields (wire name → state key). */
const MACHINE_FIELDS = {
  name: 'name',
  asset_number: 'assetNumber',
  description: 'description',
  model: 'model',
  serial_number: 'serialNumber',
  year_built: 'yearBuilt',
  ownership_type: 'ownershipType',
  owner_name: 'ownerName',
  purchase_date: 'purchaseDate',
  installation_date: 'installationDate',
  commissioning_date: 'commissioningDate',
  warranty_start_date: 'warrantyStartDate',
  warranty_end_date: 'warrantyEndDate',
  criticality: 'criticality',
  status_mode: 'statusMode',
  notes: 'notes',
} as const satisfies Record<string, keyof MachineState>;

/** References (wire name → state key), validated by the application layer. */
const MACHINE_REFS = {
  category_id: 'categoryId',
  manufacturer_id: 'manufacturerId',
  parent_machine_id: 'parentMachineId',
  work_center_id: 'workCenterId',
  production_line_id: 'productionLineId',
  department_id: 'departmentId',
} as const satisfies Record<string, keyof MachineState>;

export type MachineRefs = Partial<Record<keyof typeof MACHINE_REFS, RefFacts | null>>;
export type MachineEdits = Partial<{
  [K in keyof typeof MACHINE_FIELDS]: MachineState[(typeof MACHINE_FIELDS)[K]];
}>;

function checkDates(errors: ErrorCollector, s: Partial<MachineState>): void {
  if (s.warrantyStartDate && s.warrantyEndDate && s.warrantyEndDate < s.warrantyStartDate) {
    errors.add('warranty_end_date', 'Warranty ends before it starts', 'INVALID_RANGE');
  }
  if (s.installationDate && s.commissioningDate && s.commissioningDate < s.installationDate) {
    errors.add('commissioning_date', 'Commissioning is before installation', 'INVALID_RANGE');
  }
}

export class Machine extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'Machine',
    eventPrefix: 'mom.resources.machine',
    // Reference data for production, maintenance and planning (machine_ref projections).
    publishesState: true,
  };
  readonly siteId: string;
  readonly machineCode: string;
  assetNumber: string | null;
  name: string;
  description: string | null;
  categoryId: string;
  manufacturerId: string | null;
  model: string | null;
  serialNumber: string | null;
  yearBuilt: number | null;
  ownershipType: OwnershipType;
  ownerName: string | null;
  purchaseDate: string | null;
  installationDate: string | null;
  commissioningDate: string | null;
  warrantyStartDate: string | null;
  warrantyEndDate: string | null;
  criticality: Criticality;
  parentMachineId: string | null;
  locationId: string | null;
  workCenterId: string | null;
  productionLineId: string | null;
  departmentId: string | null;
  lifecycleStatus: LifecycleStatus;
  operationalStatus: OperationalStatus;
  statusSince: Date;
  statusSource: StatusSource;
  statusReasonCodeId: string | null;
  statusReason: string | null;
  statusMode: StatusMode;
  notes: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;
  /** Active workstation assignments (loaded for the state snapshot). */
  workstations: { workstationId: string; assignmentType: AssignmentType }[] = [];

  private constructor(s: MachineState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.machineCode = s.machineCode;
    this.assetNumber = s.assetNumber;
    this.name = s.name;
    this.description = s.description;
    this.categoryId = s.categoryId;
    this.manufacturerId = s.manufacturerId;
    this.model = s.model;
    this.serialNumber = s.serialNumber;
    this.yearBuilt = s.yearBuilt;
    this.ownershipType = s.ownershipType;
    this.ownerName = s.ownerName;
    this.purchaseDate = s.purchaseDate;
    this.installationDate = s.installationDate;
    this.commissioningDate = s.commissioningDate;
    this.warrantyStartDate = s.warrantyStartDate;
    this.warrantyEndDate = s.warrantyEndDate;
    this.criticality = s.criticality;
    this.parentMachineId = s.parentMachineId;
    this.locationId = s.locationId;
    this.workCenterId = s.workCenterId;
    this.productionLineId = s.productionLineId;
    this.departmentId = s.departmentId;
    this.lifecycleStatus = s.lifecycleStatus;
    this.operationalStatus = s.operationalStatus;
    this.statusSince = s.statusSince;
    this.statusSource = s.statusSource;
    this.statusReasonCodeId = s.statusReasonCodeId;
    this.statusReason = s.statusReason;
    this.statusMode = s.statusMode;
    this.notes = s.notes;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: MachineState): Machine {
    return new Machine(s);
  }

  static register(input: {
    tenantId: string;
    siteId: string;
    machineCode: string;
    category: RefFacts;
    refs: MachineRefs;
    location: RefFacts | null;
    edits: MachineEdits & { name: string };
    now: Date;
    actorId: string;
  }): Machine {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.machineCode);
    checkName(errors, input.edits.name);
    checkRef(errors, 'category_id', null, input.category);
    for (const [field, ref] of Object.entries(input.refs)) {
      checkRef(errors, field, input.siteId, ref);
    }
    checkRef(errors, 'location_id', input.siteId, input.location);
    const e = input.edits;
    const state: MachineState = {
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      machineCode: code,
      assetNumber: e.asset_number ?? null,
      name: e.name.trim(),
      description: e.description ?? null,
      categoryId: input.category.id,
      manufacturerId: input.refs.manufacturer_id?.id ?? null,
      model: e.model ?? null,
      serialNumber: e.serial_number ?? null,
      yearBuilt: e.year_built ?? null,
      ownershipType: e.ownership_type ?? 'owned',
      ownerName: e.owner_name ?? null,
      purchaseDate: e.purchase_date ?? null,
      installationDate: e.installation_date ?? null,
      commissioningDate: e.commissioning_date ?? null,
      warrantyStartDate: e.warranty_start_date ?? null,
      warrantyEndDate: e.warranty_end_date ?? null,
      criticality: e.criticality ?? 'B',
      parentMachineId: input.refs.parent_machine_id?.id ?? null,
      locationId: input.location?.id ?? null,
      workCenterId: input.refs.work_center_id?.id ?? null,
      productionLineId: input.refs.production_line_id?.id ?? null,
      departmentId: input.refs.department_id?.id ?? null,
      lifecycleStatus: 'registered',
      operationalStatus: 'offline',
      statusSince: input.now,
      statusSource: 'system',
      statusReasonCodeId: null,
      statusReason: null,
      statusMode: e.status_mode ?? 'manual',
      notes: e.notes ?? null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    };
    checkDates(errors, state);
    errors.throwIfAny('Invalid machine');
    const machine = new Machine(state);
    machine.markNew();
    machine.recordTransition('register', null, 'registered', input.now);
    machine.recordEvent('registered', input.now, machine.stateSnapshot(), {
      siteId: machine.siteId,
    });
    return machine;
  }

  private requireEditable(): void {
    if (this.lifecycleStatus === 'disposed') {
      throw new InvalidStateTransition('Disposed machines cannot be changed', {
        code: 'MACHINE_RETIRED',
      });
    }
  }

  update(edits: MachineEdits, refs: MachineRefs, now: Date, actorId: string): ChangeSet {
    this.requireEditable();
    const errors = new ErrorCollector();
    if (edits.name !== undefined) checkName(errors, edits.name);
    for (const [field, ref] of Object.entries(refs)) {
      checkRef(errors, field, field === 'category_id' ? null : this.siteId, ref);
      if (field === 'parent_machine_id' && ref?.id === this.id) {
        errors.add(field, 'A machine cannot be its own parent', 'INVALID');
      }
    }
    const next: Partial<Machine> = {};
    for (const [wire, key] of Object.entries(MACHINE_FIELDS)) {
      const value = edits[wire as keyof MachineEdits];
      if (value !== undefined) {
        (next as Record<string, unknown>)[key] =
          wire === 'name' && typeof value === 'string' ? value.trim() : value;
      }
    }
    for (const [wire, key] of Object.entries(MACHINE_REFS)) {
      const ref = refs[wire as keyof MachineRefs];
      if (ref !== undefined) (next as Record<string, unknown>)[key] = ref?.id ?? null;
    }
    checkDates(errors, { ...this, ...next } as Partial<MachineState>);
    errors.throwIfAny('Invalid machine');
    const wireOf = Object.fromEntries(
      [...Object.entries(MACHINE_FIELDS), ...Object.entries(MACHINE_REFS)].map(([w, k]) => [k, w]),
    ) as Partial<Record<keyof Machine, string>>;
    const changes = applyChanges<Machine>(this, next, wireOf);
    if (Object.keys(changes).length) {
      this.touchUpdate(now, actorId);
      this.recordEvent('updated', now, { machine_id: this.id, changes }, { siteId: this.siteId });
    }
    return changes;
  }

  /** Lifecycle transition; the caller applies side effects (status, assignments). */
  applyLifecycle(
    action: MachineLifecycleAction,
    now: Date,
    actorId: string,
    reason: string | null,
  ): { from: LifecycleStatus; to: LifecycleStatus } {
    const from = this.lifecycleStatus;
    const to = MACHINE_LIFECYCLE.target(from, action);
    if (REASON_ACTIONS.includes(action)) requireReason(reason, action.replace('_', ' '));
    this.lifecycleStatus = to;
    if (action === 'activate' && !this.commissioningDate) {
      this.commissioningDate = now.toISOString().slice(0, 10);
    }
    this.touchUpdate(now, actorId);
    this.recordTransition(action, from, to, now, reason);
    this.recordEvent(
      LIFECYCLE_EVENT[action],
      now,
      { machine_id: this.id, machine_code: this.machineCode, action, from, to, reason },
      { siteId: this.siteId },
    );
    return { from, to };
  }

  relocate(location: RefFacts, now: Date, actorId: string, reason: string | null): boolean {
    this.requireEditable();
    const errors = new ErrorCollector();
    checkRef(errors, 'location_id', this.siteId, location);
    errors.throwIfAny('Invalid location');
    if (location.id === this.locationId) return false;
    const from = this.locationId;
    this.locationId = location.id;
    this.touchUpdate(now, actorId);
    this.recordEvent(
      'relocated',
      now,
      { machine_id: this.id, from_location_id: from, to_location_id: location.id, reason },
      { siteId: this.siteId },
    );
    return true;
  }

  /** Functional assignment changed: bump the version and publish the new state. */
  assignmentsChanged(name: string, now: Date, actorId: string, data: object): void {
    this.touchUpdate(now, actorId);
    this.recordEvent(name, now, { machine_id: this.id, ...data }, { siteId: this.siteId });
  }

  /** Cache of the open status interval (written with it, under the machine row lock). */
  cacheStatus(s: {
    status: OperationalStatus;
    since: Date;
    source: StatusSource;
    reasonCodeId: string | null;
    reason: string | null;
  }): void {
    this.operationalStatus = s.status;
    this.statusSince = s.since;
    this.statusSource = s.source;
    this.statusReasonCodeId = s.reasonCodeId;
    this.statusReason = s.reason;
  }

  private touchUpdate(now: Date, actorId: string): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
  }

  get isOperational(): boolean {
    return OPERATIONAL_LIFECYCLES.includes(this.lifecycleStatus);
  }

  get allowedActions(): MachineLifecycleAction[] {
    return MACHINE_LIFECYCLE.allowedActions(this.lifecycleStatus);
  }

  override stateSnapshot(): JsonObject {
    return {
      machine_id: this.id,
      site_id: this.siteId,
      machine_code: this.machineCode,
      name: this.name,
      category_id: this.categoryId,
      work_center_id: this.workCenterId,
      production_line_id: this.productionLineId,
      location_id: this.locationId,
      lifecycle_status: this.lifecycleStatus,
      workstations: this.workstations.map((w) => ({
        workstation_id: w.workstationId,
        assignment_type: w.assignmentType,
      })),
    };
  }
}

// -- availability periods --------------------------------------------------------------------------
export interface AvailabilityPeriodState {
  id: string;
  tenantId: string;
  siteId: string;
  machineId: string;
  availabilityType: AvailabilityType;
  startAt: Date;
  endAt: Date;
  reason: string | null;
  sourceType: AvailabilitySource;
  sourceReference: string | null;
  status: AvailabilityStatus;
  cancelledReason: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

function checkPeriod(start: Date, end: Date): void {
  if (end.getTime() <= start.getTime()) {
    throw new ValidationFailed('The period must end after it starts', {
      code: 'INVALID_RANGE',
      violations: [{ field: 'end_at', message: 'Must be after the start', code: 'INVALID_RANGE' }],
    });
  }
}

export class AvailabilityPeriod extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'MachineAvailabilityPeriod',
    eventPrefix: 'mom.resources.machine_availability',
    publishesState: false,
  };
  readonly siteId: string;
  readonly machineId: string;
  readonly availabilityType: AvailabilityType;
  startAt: Date;
  endAt: Date;
  reason: string | null;
  readonly sourceType: AvailabilitySource;
  readonly sourceReference: string | null;
  status: AvailabilityStatus;
  cancelledReason: string | null;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: AvailabilityPeriodState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.machineId = s.machineId;
    this.availabilityType = s.availabilityType;
    this.startAt = s.startAt;
    this.endAt = s.endAt;
    this.reason = s.reason;
    this.sourceType = s.sourceType;
    this.sourceReference = s.sourceReference;
    this.status = s.status;
    this.cancelledReason = s.cancelledReason;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: AvailabilityPeriodState): AvailabilityPeriod {
    return new AvailabilityPeriod(s);
  }

  static create(input: {
    machine: Machine;
    availabilityType: AvailabilityType;
    startAt: Date;
    endAt: Date;
    reason: string | null;
    sourceType: AvailabilitySource;
    sourceReference: string | null;
    now: Date;
    actorId: string;
  }): AvailabilityPeriod {
    checkPeriod(input.startAt, input.endAt);
    if (['retired', 'disposed'].includes(input.machine.lifecycleStatus)) {
      throw new InvalidStateTransition('Retired machines have no availability calendar', {
        code: 'MACHINE_RETIRED',
      });
    }
    const p = new AvailabilityPeriod({
      id: uuid7(),
      tenantId: input.machine.tenantId,
      siteId: input.machine.siteId,
      machineId: input.machine.id,
      availabilityType: input.availabilityType,
      startAt: input.startAt,
      endAt: input.endAt,
      reason: input.reason,
      sourceType: input.sourceType,
      sourceReference: input.sourceReference,
      status: 'active',
      cancelledReason: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    p.markNew();
    return p;
  }

  update(
    input: { startAt?: Date; endAt?: Date; reason?: string | null },
    now: Date,
    actorId: string,
  ): ChangeSet {
    if (this.status !== 'active') {
      throw new InvalidStateTransition('Cancelled periods cannot be changed', {
        code: 'PERIOD_CANCELLED',
      });
    }
    checkPeriod(input.startAt ?? this.startAt, input.endAt ?? this.endAt);
    const changes = applyChanges<AvailabilityPeriod>(
      this,
      { startAt: input.startAt, endAt: input.endAt, reason: input.reason },
      { startAt: 'start_at', endAt: 'end_at' },
    );
    if (Object.keys(changes).length) {
      this.updatedAt = now;
      this.updatedBy = actorId;
    }
    return changes;
  }

  cancel(reason: string | null, now: Date, actorId: string): void {
    if (this.status !== 'active') {
      throw new InvalidStateTransition('The period is already cancelled', {
        code: 'PERIOD_CANCELLED',
      });
    }
    this.status = 'cancelled';
    this.cancelledReason = reason;
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordTransition('cancel', 'active', 'cancelled', now, reason);
  }

  /** Touch the version so the bus persists the change and audit sees it. */
  markChanged(now: Date): void {
    this.recordEvent(
      'changed',
      now,
      { period_id: this.id, machine_id: this.machineId, status: this.status },
      { siteId: this.siteId },
    );
  }

  /** Exclusive periods block the machine; restricted ones only limit it. */
  get isExclusive(): boolean {
    return this.status === 'active' && this.availabilityType !== 'restricted';
  }

  snapshot(): JsonObject {
    return {
      period_id: this.id,
      machine_id: this.machineId,
      availability_type: this.availabilityType,
      start_at: this.startAt.toISOString(),
      end_at: this.endAt.toISOString(),
      status: this.status,
      source_type: this.sourceType,
      source_reference: this.sourceReference,
      reason: this.reason,
    };
  }
}

// -- meters ----------------------------------------------------------------------------------------
export interface MeterState {
  id: string;
  tenantId: string;
  siteId: string;
  machineId: string;
  code: string;
  name: string;
  meterType: MeterType;
  unit: string;
  source: MeterSource;
  sensorId: string | null;
  maxRatePerHour: string | null;
  lifetimeOffset: string;
  currentValue: string | null;
  currentLifetimeValue: string | null;
  currentReadingAt: Date | null;
  status: CatalogStatus;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
  updatedBy: string | null;
}

export class Meter extends AggregateRoot {
  readonly meta: AggregateMeta = {
    aggregateType: 'MachineMeter',
    eventPrefix: 'mom.resources.machine_meter',
    publishesState: false,
  };
  readonly siteId: string;
  readonly machineId: string;
  readonly code: string;
  name: string;
  readonly meterType: MeterType;
  readonly unit: string;
  source: MeterSource;
  sensorId: string | null;
  maxRatePerHour: string | null;
  lifetimeOffset: string;
  currentValue: string | null;
  currentLifetimeValue: string | null;
  currentReadingAt: Date | null;
  status: CatalogStatus;
  readonly createdAt: Date;
  updatedAt: Date;
  readonly createdBy: string | null;
  updatedBy: string | null;

  private constructor(s: MeterState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.machineId = s.machineId;
    this.code = s.code;
    this.name = s.name;
    this.meterType = s.meterType;
    this.unit = s.unit;
    this.source = s.source;
    this.sensorId = s.sensorId;
    this.maxRatePerHour = s.maxRatePerHour;
    this.lifetimeOffset = s.lifetimeOffset;
    this.currentValue = s.currentValue;
    this.currentLifetimeValue = s.currentLifetimeValue;
    this.currentReadingAt = s.currentReadingAt;
    this.status = s.status;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
    this.createdBy = s.createdBy;
    this.updatedBy = s.updatedBy;
  }

  static rehydrate(s: MeterState): Meter {
    return new Meter(s);
  }

  static create(input: {
    machine: Machine;
    code: string;
    name: string;
    meterType: MeterType;
    unit: string;
    source: MeterSource;
    sensor: RefFacts | null;
    maxRatePerHour: string | null;
    now: Date;
    actorId: string;
  }): Meter {
    const errors = new ErrorCollector();
    const code = normalizeCode(errors, input.code);
    checkName(errors, input.name);
    checkRef(errors, 'sensor_id', input.machine.siteId, input.sensor);
    if (input.source === 'sensor' && !input.sensor) {
      errors.add('sensor_id', 'A sensor-fed meter needs a sensor', 'REQUIRED');
    }
    errors.throwIfAny('Invalid meter');
    const meter = new Meter({
      id: uuid7(),
      tenantId: input.machine.tenantId,
      siteId: input.machine.siteId,
      machineId: input.machine.id,
      code,
      name: input.name.trim(),
      meterType: input.meterType,
      unit: input.unit,
      source: input.source,
      sensorId: input.sensor?.id ?? null,
      maxRatePerHour: input.maxRatePerHour,
      lifetimeOffset: '0',
      currentValue: null,
      currentLifetimeValue: null,
      currentReadingAt: null,
      status: 'active',
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
      createdBy: input.actorId,
      updatedBy: input.actorId,
    });
    meter.markNew();
    return meter;
  }

  update(
    input: {
      name?: string;
      maxRatePerHour?: string | null;
      sensor?: RefFacts | null;
      status?: CatalogStatus;
    },
    now: Date,
    actorId: string,
  ): ChangeSet {
    const errors = new ErrorCollector();
    if (input.name !== undefined) checkName(errors, input.name);
    if (input.sensor) checkRef(errors, 'sensor_id', this.siteId, input.sensor);
    errors.throwIfAny('Invalid meter');
    const changes = applyChanges<Meter>(
      this,
      {
        name: input.name?.trim(),
        maxRatePerHour: input.maxRatePerHour,
        sensorId: input.sensor === undefined ? undefined : (input.sensor?.id ?? null),
        source:
          input.sensor === undefined ? undefined : input.sensor === null ? 'manual' : 'sensor',
        status: input.status,
      },
      { maxRatePerHour: 'max_rate_per_hour', sensorId: 'sensor_id' },
    );
    if (Object.keys(changes).length) this.stamp(now, actorId);
    return changes;
  }

  /** Accept a reading computed by `evaluateMeterReading` (domain/operations.ts). */
  accept(
    r: { value: string; lifetimeValue: string; offset: string; at: Date },
    now: Date,
    actorId: string,
  ) {
    this.currentValue = r.value;
    this.currentLifetimeValue = r.lifetimeValue;
    this.lifetimeOffset = r.offset;
    this.currentReadingAt = r.at;
    this.stamp(now, actorId);
  }

  private stamp(now: Date, actorId: string): void {
    this.updatedAt = now;
    this.updatedBy = actorId;
    this.recordEvent('changed', now, { meter_id: this.id }, { siteId: this.siteId });
  }
}
