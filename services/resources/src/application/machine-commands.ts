/**
 * Machine & Asset commands (plan §4, §5). Each runs in one bus transaction with audit,
 * transition log, outbox events and equipment-timeline entries. Changes to existing
 * records are authorized against the loaded record's plant.
 */
import { and, desc, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import { z } from 'zod';
import {
  AssignDowntimeReasonBody,
  AssignWorkstationBody,
  CATALOG_ACTIONS,
  CapabilityInput,
  CreateAssetLocationBody,
  CreateAvailabilityPeriodBody,
  CreateCapabilityDefinitionBody,
  CreateDowntimeReasonBody,
  CreateMachineBody,
  CreateMachineCategoryBody,
  CreateManufacturerBody,
  CreateMeterBody,
  CreateSpecificationDefinitionBody,
  MACHINE_LIFECYCLE_ACTIONS,
  ReasonBody,
  ReclassifyIntervalBody,
  RecordMachineEventBody,
  RecordMeterReadingBody,
  RelocateMachineBody,
  ReviseCapabilityBody,
  ReviseSpecificationBody,
  SpecificationInput,
  StatusTransitionBody,
  UpdateAssetLocationBody,
  UpdateAvailabilityPeriodBody,
  UpdateCapabilityDefinitionBody,
  UpdateDowntimeReasonBody,
  UpdateMachineBody,
  UpdateMachineCategoryBody,
  UpdateManufacturerBody,
  UpdateMeterBody,
  UpdateSpecificationDefinitionBody,
  type ValueKind,
} from '@mom/contracts';
import { Conflict, NotFound, ValidationFailed, uuid7 } from '@mom/kernel';
import {
  defineCommand,
  pgError,
  type CommandContext,
  type CommandDefinition,
  type Queryable,
} from '@mom/service-kit';
import {
  AssetLocation,
  AvailabilityPeriod,
  CatalogEntry,
  EventStream,
  Machine,
  Meter,
  type CatalogKind,
  type MachineEdits,
  type MachineRefs,
  type RefFacts,
} from '../domain/machine';
import { evaluateMeterReading } from '../domain/operations';
import {
  AssetLocationRepository,
  AvailabilityPeriodRepository,
  CatalogRepository,
  MachineRepository,
  MeterRepository,
  SensorRepository,
  departmentFacts,
  productionLineFacts,
  workCenterFacts,
  workstationFacts,
} from '../infrastructure/machine-repositories';
import {
  assignmentTable,
  availabilityPeriodTable,
  capabilityLimitTable,
  capabilityTable,
  locationHistoryTable,
  machineEventTable,
  meterReadingTable,
  specificationTable,
  stateIntervalTable,
} from '../infrastructure/machine-tables';
import { authorize, requireActiveSite } from './commands';
import { changeStatus, reasonNames, timeline } from './machine-ops';
import {
  assignmentView,
  capabilityView,
  catalogView,
  eventView,
  intervalView,
  locationView,
  machineView,
  meterView,
  periodView,
  readingView,
  specView,
} from './machine-views';

export const MACHINE_PERMISSIONS = {
  READ: 'resources.machine.read',
  CREATE: 'resources.machine.create',
  UPDATE: 'resources.machine.update',
  LIFECYCLE: 'resources.machine.lifecycle',
  RELOCATE: 'resources.machine.relocate',
  SET_STATUS: 'resources.machine.set_status',
  CORRECT_STATUS: 'resources.machine.correct_status',
  SCHEDULE: 'resources.machine.schedule',
  RECORD_READING: 'resources.machine.record_reading',
  CORRECT_READING: 'resources.machine.correct_reading',
  RECORD_EVENT: 'resources.machine.record_event',
  SPEC_MANAGE: 'resources.machine_spec.manage',
  CAPABILITY_MANAGE: 'resources.machine_capability.manage',
  LOCATION_READ: 'resources.asset_location.read',
  LOCATION_MANAGE: 'resources.asset_location.manage',
  CATALOG_MANAGE: 'resources.machine_catalog.manage',
  SENSOR_READ: 'resources.sensor.read',
  SENSOR_MANAGE: 'resources.sensor.manage',
  TELEMETRY_READ: 'resources.telemetry.read',
  INTEGRATION_MANAGE: 'resources.integration.manage',
  TELEMETRY_INGEST: 'resources.telemetry.ingest',
} as const;

const P = MACHINE_PERMISSIONS;
const actor = (ctx: CommandContext) => ctx.principal.id;
const reasonOf = (ctx: CommandContext, r: string | null | undefined) =>
  r?.trim() || ctx.meta.reason || null;
const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

async function loadMachine(ctx: CommandContext, id: string, permission: string) {
  const machine = await new MachineRepository(ctx.tx).get(id, { forUpdate: true });
  authorize(ctx, permission, machine.siteId);
  return machine;
}

function base(m: Machine, ctx: CommandContext) {
  return { machine: m, source: 'user' as const, actorId: actor(ctx), at: ctx.now, now: ctx.now };
}

// -- catalogs --------------------------------------------------------------------------------------
const CATALOG_SPECS: Record<
  CatalogKind,
  { name: string; create: z.ZodType; update: z.ZodType; extraKeys: string[] }
> = {
  machine_category: {
    name: 'MachineCategory',
    create: CreateMachineCategoryBody,
    update: UpdateMachineCategoryBody,
    extraKeys: [],
  },
  machine_manufacturer: {
    name: 'MachineManufacturer',
    create: CreateManufacturerBody,
    update: UpdateManufacturerBody,
    extraKeys: ['website', 'country_code'],
  },
  downtime_reason: {
    name: 'DowntimeReason',
    create: CreateDowntimeReasonBody,
    update: UpdateDowntimeReasonBody,
    extraKeys: ['reason_category'],
  },
  capability_definition: {
    name: 'CapabilityDefinition',
    create: CreateCapabilityDefinitionBody,
    update: UpdateCapabilityDefinitionBody,
    extraKeys: ['capability_type'],
  },
  specification_definition: {
    name: 'SpecificationDefinition',
    create: CreateSpecificationDefinitionBody,
    update: UpdateSpecificationDefinitionBody,
    extraKeys: ['category_id', 'value_kind', 'unit', 'is_critical', 'sort_order'],
  },
};

function catalogExtra(kind: CatalogKind, body: Record<string, unknown>, creating: boolean) {
  const extra: Record<string, unknown> = {};
  for (const key of CATALOG_SPECS[kind].extraKeys) {
    let value = body[key];
    if (value === undefined && creating) value = null;
    if (key === 'country_code' && typeof value === 'string') value = value.toUpperCase();
    if (value !== undefined) extra[camel(key)] = value;
  }
  return extra;
}

async function checkSpecDefinitionCategory(ctx: CommandContext, categoryId: unknown) {
  if (typeof categoryId !== 'string') return;
  const facts = await new CatalogRepository(ctx.tx, 'machine_category').facts(categoryId);
  if (facts.status !== 'active') {
    throw new ValidationFailed('The category is inactive', {
      code: 'INACTIVE',
      violations: [{ field: 'category_id', message: 'Inactive', code: 'INACTIVE' }],
    });
  }
}

function catalogCommands(kind: CatalogKind): CommandDefinition[] {
  const spec = CATALOG_SPECS[kind];
  const create = defineCommand({
    type: `resources.Create${spec.name}.v1`,
    permission: P.CATALOG_MANAGE,
    schema: spec.create as z.ZodType<Record<string, unknown> & { code: string; name: string }>,
    successStatus: 201,
    async handle(cmd, ctx) {
      const repo = new CatalogRepository(ctx.tx, kind);
      if (kind === 'specification_definition')
        await checkSpecDefinitionCategory(ctx, cmd.category_id);
      const entry = CatalogEntry.create(kind, {
        tenantId: ctx.tenantId,
        code: cmd.code,
        name: cmd.name,
        description: (cmd.description as string | null | undefined) ?? null,
        extra: catalogExtra(kind, cmd, true),
        now: ctx.now,
        actorId: actor(ctx),
      });
      if (await repo.findByCode(entry.code)) {
        throw new Conflict(`Code ${entry.code} already exists`, { code: 'CODE_EXISTS' });
      }
      await repo.save(entry);
      ctx.track(entry);
      return catalogView(entry);
    },
  });
  const update = defineCommand({
    type: `resources.Update${spec.name}.v1`,
    permission: P.CATALOG_MANAGE,
    schema: z.object({ id: z.uuid(), changes: spec.update as z.ZodType<Record<string, unknown>> }),
    async handle(cmd, ctx) {
      const repo = new CatalogRepository(ctx.tx, kind);
      const entry = await repo.get(cmd.id, true);
      ctx.requireVersion(entry);
      if (kind === 'specification_definition') {
        await checkSpecDefinitionCategory(ctx, cmd.changes.category_id);
      }
      const changes = entry.update(
        {
          name: cmd.changes.name as string | undefined,
          description: cmd.changes.description as string | null | undefined,
          extra: catalogExtra(kind, cmd.changes, false),
        },
        ctx.now,
        actor(ctx),
      );
      if (Object.keys(changes).length) {
        await repo.save(entry);
        ctx.track(entry);
      }
      ctx.audit({ resourceType: entry.meta.aggregateType, resourceId: entry.id, changes });
      return catalogView(entry);
    },
  });
  const status = defineCommand({
    type: `resources.Change${spec.name}Status.v1`,
    permission: P.CATALOG_MANAGE,
    schema: z.object({
      id: z.uuid(),
      action: z.enum(CATALOG_ACTIONS),
      reason: z.string().max(1000).nullish(),
    }),
    async handle(cmd, ctx) {
      const repo = new CatalogRepository(ctx.tx, kind);
      const entry = await repo.get(cmd.id, true);
      ctx.requireVersion(entry);
      entry.apply(cmd.action, ctx.now, actor(ctx), reasonOf(ctx, cmd.reason));
      await repo.save(entry);
      ctx.track(entry);
      return catalogView(entry);
    },
  });
  return [create, update, status] as CommandDefinition[];
}

export const CATALOG_KINDS: CatalogKind[] = [
  'machine_category',
  'machine_manufacturer',
  'downtime_reason',
  'capability_definition',
  'specification_definition',
];
export const CATALOG_COMMANDS = Object.fromEntries(
  CATALOG_KINDS.map((k) => [k, catalogCommands(k)]),
) as Record<CatalogKind, [CommandDefinition, CommandDefinition, CommandDefinition]>;

// -- locations -------------------------------------------------------------------------------------
export const CreateAssetLocation = defineCommand({
  type: 'resources.CreateAssetLocation.v1',
  permission: P.LOCATION_MANAGE,
  scopePermission: P.LOCATION_READ,
  schema: CreateAssetLocationBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new AssetLocationRepository(ctx.tx);
    const location = AssetLocation.create({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      parent: cmd.parent_location_id ? await repo.facts(cmd.parent_location_id) : null,
      code: cmd.code,
      name: cmd.name,
      locationType: cmd.location_type,
      description: cmd.description,
      now: ctx.now,
      actorId: actor(ctx),
    });
    if (await repo.codeExists(cmd.site_id, location.code)) {
      throw new Conflict(`Location code ${location.code} already exists`, { code: 'CODE_EXISTS' });
    }
    await repo.save(location);
    ctx.track(location);
    return locationView(location, 0);
  },
});

export const UpdateAssetLocation = defineCommand({
  type: 'resources.UpdateAssetLocation.v1',
  permission: null,
  scopePermission: P.LOCATION_READ,
  schema: z.object({ location_id: z.uuid(), changes: UpdateAssetLocationBody }),
  async handle(cmd, ctx) {
    const repo = new AssetLocationRepository(ctx.tx);
    const location = await repo.get(cmd.location_id, true);
    authorize(ctx, P.LOCATION_MANAGE, location.siteId);
    ctx.requireVersion(location);
    const parentId = cmd.changes.parent_location_id;
    const changes = location.update(
      {
        name: cmd.changes.name,
        locationType: cmd.changes.location_type,
        description: cmd.changes.description,
        parent: parentId === undefined ? undefined : parentId ? await repo.facts(parentId) : null,
        ancestors: parentId ? await repo.ancestors(parentId) : undefined,
      },
      ctx.now,
      actor(ctx),
    );
    if (Object.keys(changes).length) {
      await repo.save(location);
      ctx.track(location);
    }
    ctx.audit({ resourceType: 'AssetLocation', resourceId: location.id, changes });
    return locationView(location);
  },
});

export const ChangeAssetLocationStatus = defineCommand({
  type: 'resources.ChangeAssetLocationStatus.v1',
  permission: null,
  scopePermission: P.LOCATION_READ,
  schema: z.object({
    location_id: z.uuid(),
    action: z.enum(CATALOG_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new AssetLocationRepository(ctx.tx);
    const location = await repo.get(cmd.location_id, true);
    authorize(ctx, P.LOCATION_MANAGE, location.siteId);
    ctx.requireVersion(location);
    if (cmd.action === 'deactivate' && (await repo.inUse(location.id))) {
      throw new Conflict('Move its machines and active child locations first', {
        code: 'LOCATION_IN_USE',
      });
    }
    location.apply(cmd.action, ctx.now, actor(ctx), reasonOf(ctx, cmd.reason));
    await repo.save(location);
    ctx.track(location);
    return locationView(location);
  },
});

// -- machine registry ------------------------------------------------------------------------------
type RefKey = keyof MachineRefs;
async function resolveRefs(
  ctx: CommandContext,
  body: Partial<Record<RefKey, string | null | undefined>>,
): Promise<MachineRefs> {
  const refs: MachineRefs = {};
  const tx = ctx.tx;
  const loaders: Record<RefKey, (id: string) => Promise<RefFacts>> = {
    category_id: (id) => new CatalogRepository(tx, 'machine_category').facts(id),
    manufacturer_id: (id) => new CatalogRepository(tx, 'machine_manufacturer').facts(id),
    parent_machine_id: (id) => new MachineRepository(tx).facts(id),
    work_center_id: (id) => workCenterFacts(tx, id),
    production_line_id: (id) => productionLineFacts(tx, id),
    department_id: (id) => departmentFacts(tx, id),
  };
  for (const key of Object.keys(loaders) as RefKey[]) {
    const id = body[key];
    if (id === undefined) continue;
    refs[key] = id === null ? null : await loaders[key](id);
  }
  return refs;
}

async function checkUnique(
  ctx: CommandContext,
  m: {
    id?: string;
    assetNumber: string | null;
    serialNumber: string | null;
    manufacturerId: string | null;
  },
) {
  const repo = new MachineRepository(ctx.tx);
  if (m.assetNumber && (await repo.exists('assetNumber', m.assetNumber, m.id))) {
    throw new Conflict(`Asset number ${m.assetNumber} already exists`, {
      code: 'ASSET_NUMBER_EXISTS',
    });
  }
  if (m.serialNumber && (await repo.serialExists(m.manufacturerId, m.serialNumber, m.id))) {
    throw new Conflict(`Serial number ${m.serialNumber} already exists for this manufacturer`, {
      code: 'SERIAL_EXISTS',
    });
  }
}

async function insertInterval(
  ctx: CommandContext,
  m: Machine,
  status: 'offline',
  at: Date,
): Promise<void> {
  await ctx.tx.insert(stateIntervalTable).values({
    id: uuid7(),
    tenantId: m.tenantId,
    siteId: m.siteId,
    machineId: m.id,
    status,
    startedAt: at,
    endedAt: null,
    reasonCodeId: null,
    reason: null,
    sourceType: 'system',
    sourceReference: null,
    recordedBy: actor(ctx),
    originalStatus: null,
    correctedAt: null,
    correctedBy: null,
    createdAt: ctx.now,
  });
}

export const RegisterMachine = defineCommand({
  type: 'resources.RegisterMachine.v1',
  permission: P.CREATE,
  scopePermission: P.READ,
  schema: CreateMachineBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    await requireActiveSite(ctx, cmd.site_id);
    const repo = new MachineRepository(ctx.tx);
    const { category_id: _c, ...refBody } = cmd;
    const refs = await resolveRefs(ctx, {
      manufacturer_id: refBody.manufacturer_id,
      parent_machine_id: refBody.parent_machine_id,
      work_center_id: refBody.work_center_id,
      production_line_id: refBody.production_line_id,
      department_id: refBody.department_id,
    });
    const category = await new CatalogRepository(ctx.tx, 'machine_category').facts(cmd.category_id);
    const location = cmd.location_id
      ? await new AssetLocationRepository(ctx.tx).facts(cmd.location_id)
      : null;
    const machine = Machine.register({
      tenantId: ctx.tenantId,
      siteId: cmd.site_id,
      machineCode: cmd.machine_code,
      category,
      refs,
      location,
      edits: cmd as MachineEdits & { name: string },
      now: ctx.now,
      actorId: actor(ctx),
    });
    if (await repo.exists('machineCode', machine.machineCode)) {
      throw new Conflict(`Machine code ${machine.machineCode} already exists`, {
        code: 'CODE_EXISTS',
      });
    }
    await checkUnique(ctx, machine);
    await repo.save(machine);
    await insertInterval(ctx, machine, 'offline', ctx.now);
    if (machine.locationId) {
      await ctx.tx.insert(locationHistoryTable).values({
        id: uuid7(),
        tenantId: machine.tenantId,
        siteId: machine.siteId,
        machineId: machine.id,
        fromLocationId: null,
        toLocationId: machine.locationId,
        effectiveFrom: ctx.now,
        effectiveTo: null,
        reason: 'Registered',
        movedBy: actor(ctx),
        createdAt: ctx.now,
      });
    }
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'machine.registered',
      summary: `Registered ${machine.machineCode} — ${machine.name}`,
      details: { category_id: machine.categoryId, location_id: machine.locationId },
    });
    ctx.track(machine);
    return machineView(machine);
  },
});

export const UpdateMachine = defineCommand({
  type: 'resources.UpdateMachine.v1',
  permission: null,
  scopePermission: P.READ,
  schema: z.object({ machine_id: z.uuid(), changes: UpdateMachineBody }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.UPDATE);
    ctx.requireVersion(machine);
    const c = cmd.changes;
    const refs = await resolveRefs(ctx, {
      category_id: c.category_id,
      manufacturer_id: c.manufacturer_id,
      parent_machine_id: c.parent_machine_id,
      work_center_id: c.work_center_id,
      production_line_id: c.production_line_id,
      department_id: c.department_id,
    });
    const before = { category: machine.categoryId };
    const changes = machine.update(c as MachineEdits, refs, ctx.now, actor(ctx));
    if (Object.keys(changes).length) {
      if ('asset_number' in changes || 'serial_number' in changes || 'manufacturer_id' in changes) {
        await checkUnique(ctx, machine);
      }
      await new MachineRepository(ctx.tx).save(machine);
      const reclassified = before.category !== machine.categoryId;
      await timeline(ctx.tx, {
        ...base(machine, ctx),
        type: reclassified ? 'machine.reclassified' : 'machine.updated',
        summary: reclassified
          ? 'Machine reclassified'
          : `Updated ${Object.keys(changes).join(', ').replaceAll('_', ' ')}`,
        details: { changes },
      });
      ctx.track(machine);
    }
    ctx.audit({ resourceType: 'Machine', resourceId: machine.id, changes });
    return machineView(machine);
  },
});

async function endAssignments(ctx: CommandContext, machine: Machine, reason: string) {
  const ended = await ctx.tx
    .update(assignmentTable)
    .set({ effectiveTo: ctx.now, endedBy: actor(ctx) })
    .where(and(eq(assignmentTable.machineId, machine.id), isNull(assignmentTable.effectiveTo)))
    .returning({ workstationId: assignmentTable.workstationId });
  if (ended.length) {
    machine.workstations = [];
    machine.assignmentsChanged('workstation_unassigned', ctx.now, actor(ctx), {
      workstation_ids: ended.map((e) => e.workstationId),
      reason,
    });
  }
}

export const ChangeMachineLifecycle = defineCommand({
  type: 'resources.ChangeMachineLifecycle.v1',
  permission: null,
  scopePermission: P.READ,
  schema: z.object({
    machine_id: z.uuid(),
    action: z.enum(MACHINE_LIFECYCLE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.LIFECYCLE);
    ctx.requireVersion(machine);
    const reason = reasonOf(ctx, cmd.reason);
    if (cmd.action === 'retire') {
      if ((await new SensorRepository(ctx.tx).installedCount(machine.id)) > 0) {
        throw new Conflict('Uninstall the machine’s sensors first', {
          code: 'MACHINE_HAS_SENSORS',
        });
      }
      if (
        (await new AvailabilityPeriodRepository(ctx.tx).futureBlocking(machine.id, ctx.now)) > 0
      ) {
        throw new Conflict(
          'Cancel the machine’s future reservations and maintenance periods first',
          {
            code: 'MACHINE_HAS_RESERVATIONS',
          },
        );
      }
    }
    const { from, to } = machine.applyLifecycle(cmd.action, ctx.now, actor(ctx), reason);
    const stream = EventStream.forMachine(machine);
    if (cmd.action === 'activate' && machine.operationalStatus === 'offline') {
      await changeStatus(
        ctx.tx,
        machine,
        stream,
        { status: 'idle', source: 'system', at: ctx.now, actorId: actor(ctx), reason: 'Activated' },
        ctx.now,
      );
    } else if (['decommission', 'retire'].includes(cmd.action)) {
      await changeStatus(
        ctx.tx,
        machine,
        stream,
        { status: 'offline', source: 'system', at: ctx.now, actorId: actor(ctx), reason },
        ctx.now,
      );
    }
    if (cmd.action === 'retire') await endAssignments(ctx, machine, reason ?? 'Retired');
    await new MachineRepository(ctx.tx).save(machine);
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: `machine.${cmd.action}`,
      summary: `Lifecycle ${from.replaceAll('_', ' ')} → ${to.replaceAll('_', ' ')}${reason ? ` — ${reason}` : ''}`,
      details: { action: cmd.action, from, to, reason },
    });
    ctx.track(machine);
    ctx.track(stream);
    return machineView(machine);
  },
});

export const RelocateMachine = defineCommand({
  type: 'resources.RelocateMachine.v1',
  permission: null,
  scopePermission: P.READ,
  schema: RelocateMachineBody.extend({ machine_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.RELOCATE);
    ctx.requireVersion(machine);
    const location = await new AssetLocationRepository(ctx.tx).facts(cmd.location_id);
    const at = cmd.effective_at ? new Date(cmd.effective_at) : ctx.now;
    const reason = reasonOf(ctx, cmd.reason);
    const [current] = await ctx.tx
      .select()
      .from(locationHistoryTable)
      .where(
        and(
          eq(locationHistoryTable.machineId, machine.id),
          isNull(locationHistoryTable.effectiveTo),
        ),
      )
      .limit(1);
    if (at.getTime() > ctx.now.getTime() + 60_000 || (current && at <= current.effectiveFrom)) {
      throw new ValidationFailed(
        'The move time must be after the current placement and not in the future',
        {
          code: 'INVALID_RANGE',
          violations: [{ field: 'effective_at', message: 'Invalid time', code: 'INVALID_RANGE' }],
        },
      );
    }
    const from = machine.locationId;
    if (machine.relocate(location, ctx.now, actor(ctx), reason)) {
      if (current) {
        await ctx.tx
          .update(locationHistoryTable)
          .set({ effectiveTo: at })
          .where(eq(locationHistoryTable.id, current.id));
      }
      await ctx.tx.insert(locationHistoryTable).values({
        id: uuid7(),
        tenantId: machine.tenantId,
        siteId: machine.siteId,
        machineId: machine.id,
        fromLocationId: from,
        toLocationId: location.id,
        effectiveFrom: at,
        effectiveTo: null,
        reason,
        movedBy: actor(ctx),
        createdAt: ctx.now,
      });
      await new MachineRepository(ctx.tx).save(machine);
      await timeline(ctx.tx, {
        ...base(machine, ctx),
        at,
        type: 'machine.relocated',
        summary: `Relocated${reason ? ` — ${reason}` : ''}`,
        details: { from_location_id: from, to_location_id: location.id },
      });
      ctx.track(machine);
    }
    return machineView(machine);
  },
});

// -- workstation assignments -----------------------------------------------------------------------
export const AssignWorkstation = defineCommand({
  type: 'resources.AssignMachineWorkstation.v1',
  permission: null,
  scopePermission: P.READ,
  schema: AssignWorkstationBody.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.UPDATE);
    if (['retired', 'disposed'].includes(machine.lifecycleStatus)) {
      throw new Conflict('Retired machines cannot be assigned', { code: 'MACHINE_RETIRED' });
    }
    const ws = await workstationFacts(ctx.tx, cmd.workstation_id);
    if (ws.siteId !== machine.siteId) {
      throw new ValidationFailed('The workstation belongs to another plant', {
        code: 'WRONG_PLANT',
        violations: [{ field: 'workstation_id', message: 'Another plant', code: 'WRONG_PLANT' }],
      });
    }
    if (ws.status === 'retired') {
      throw new ValidationFailed('The workstation is retired', {
        code: 'INACTIVE',
        violations: [{ field: 'workstation_id', message: 'Retired', code: 'INACTIVE' }],
      });
    }
    const active = await ctx.tx
      .select()
      .from(assignmentTable)
      .where(
        and(
          isNull(assignmentTable.effectiveTo),
          sql`(${assignmentTable.machineId} = ${machine.id} OR ${assignmentTable.workstationId} = ${ws.id})`,
        ),
      );
    if (active.some((a) => a.machineId === machine.id && a.workstationId === ws.id)) {
      throw new Conflict('The machine is already assigned to this workstation', {
        code: 'ASSIGNMENT_EXISTS',
      });
    }
    if (cmd.assignment_type === 'primary') {
      const clash = active.find(
        (a) =>
          a.assignmentType === 'primary' &&
          (a.workstationId === ws.id || a.machineId === machine.id),
      );
      if (clash) {
        throw new Conflict(
          clash.workstationId === ws.id
            ? 'The workstation already has a primary machine'
            : 'The machine already has a primary workstation',
          { code: 'PRIMARY_EXISTS', details: { assignment_id: clash.id } },
        );
      }
    }
    const reason = reasonOf(ctx, cmd.reason);
    const [row] = await ctx.tx
      .insert(assignmentTable)
      .values({
        id: uuid7(),
        tenantId: machine.tenantId,
        siteId: machine.siteId,
        machineId: machine.id,
        workstationId: ws.id,
        assignmentType: cmd.assignment_type,
        effectiveFrom: ctx.now,
        effectiveTo: null,
        reason,
        createdBy: actor(ctx),
        endedBy: null,
        createdAt: ctx.now,
      })
      .returning();
    machine.workstations = [
      ...machine.workstations,
      { workstationId: ws.id, assignmentType: cmd.assignment_type },
    ];
    machine.assignmentsChanged('workstation_assigned', ctx.now, actor(ctx), {
      workstation_id: ws.id,
      assignment_type: cmd.assignment_type,
    });
    await new MachineRepository(ctx.tx).save(machine);
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'workstation.assigned',
      summary: `Assigned to workstation ${ws.code} (${cmd.assignment_type})`,
      details: { workstation_id: ws.id, assignment_type: cmd.assignment_type },
    });
    ctx.track(machine);
    return assignmentView(row!, { workstation_code: ws.code, workstation_name: ws.name });
  },
});

export const EndWorkstationAssignment = defineCommand({
  type: 'resources.EndMachineWorkstationAssignment.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReasonBody.extend({ machine_id: z.uuid(), assignment_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.UPDATE);
    const [row] = await ctx.tx
      .update(assignmentTable)
      .set({ effectiveTo: ctx.now, endedBy: actor(ctx) })
      .where(
        and(
          eq(assignmentTable.id, cmd.assignment_id),
          eq(assignmentTable.machineId, machine.id),
          isNull(assignmentTable.effectiveTo),
        ),
      )
      .returning();
    if (!row) throw new NotFound('Active assignment not found', { code: 'ASSIGNMENT_NOT_FOUND' });
    machine.workstations = machine.workstations.filter(
      (w) => w.workstationId !== row.workstationId,
    );
    machine.assignmentsChanged('workstation_unassigned', ctx.now, actor(ctx), {
      workstation_ids: [row.workstationId],
      reason: reasonOf(ctx, cmd.reason),
    });
    await new MachineRepository(ctx.tx).save(machine);
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'workstation.unassigned',
      summary: 'Workstation assignment ended',
      details: { workstation_id: row.workstationId },
    });
    ctx.track(machine);
    return assignmentView(row);
  },
});

// -- specifications --------------------------------------------------------------------------------
function specError(message: string, field = 'numeric_value') {
  return new ValidationFailed(message, {
    code: 'SPEC_VALUE_INVALID',
    violations: [{ field, message, code: 'SPEC_VALUE_INVALID' }],
  });
}

interface SpecValues {
  numeric_value?: string | null;
  text_value?: string | null;
  boolean_value?: boolean | null;
  minimum_value?: string | null;
  maximum_value?: string | null;
}

function checkSpecValues(kind: ValueKind, v: SpecValues) {
  if (kind === 'numeric') {
    if (v.numeric_value == null && v.minimum_value == null && v.maximum_value == null) {
      throw specError('A numeric specification needs a value or a range');
    }
    if (
      v.minimum_value != null &&
      v.maximum_value != null &&
      new Decimal(v.minimum_value).greaterThan(v.maximum_value)
    ) {
      throw specError('The minimum exceeds the maximum', 'minimum_value');
    }
    if (v.text_value != null || v.boolean_value != null)
      throw specError('Only numeric values allowed');
  } else if (kind === 'text') {
    if (!v.text_value) throw specError('A text specification needs a text value', 'text_value');
    if (v.numeric_value != null || v.boolean_value != null)
      throw specError('Only text allowed', 'text_value');
  } else {
    if (v.boolean_value == null)
      throw specError('A yes/no specification needs a value', 'boolean_value');
  }
}

type SpecRow = typeof specificationTable.$inferInsert;

async function currentSpec(ctx: CommandContext, machineId: string, specId: string) {
  const [row] = await ctx.tx
    .select()
    .from(specificationTable)
    .where(and(eq(specificationTable.id, specId), eq(specificationTable.machineId, machineId)))
    .limit(1)
    .for('update');
  if (!row) throw new NotFound('Specification not found', { code: 'SPECIFICATION_NOT_FOUND' });
  if (row.effectiveTo) {
    throw new Conflict('Only the current revision can be changed', { code: 'SPEC_NOT_CURRENT' });
  }
  return row;
}

function specEvent(stream: EventStream, ctx: CommandContext, row: SpecRow, change: string) {
  stream.emit('specification_updated', ctx.now, {
    machine_id: row.machineId,
    specification_id: row.id,
    code: row.code,
    change,
    numeric_value: row.numericValue ?? null,
    text_value: row.textValue ?? null,
    boolean_value: row.booleanValue ?? null,
    unit: row.unit ?? null,
    source: row.source,
  });
}

export const AddSpecification = defineCommand({
  type: 'resources.AddMachineSpecification.v1',
  permission: null,
  scopePermission: P.READ,
  schema: SpecificationInput.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.SPEC_MANAGE);
    let code = cmd.code?.trim().toUpperCase();
    let name = cmd.name;
    let kind = cmd.value_kind;
    let unit = cmd.unit ?? null;
    let critical = cmd.is_critical;
    if (cmd.definition_id) {
      const def = await new CatalogRepository(ctx.tx, 'specification_definition').get(
        cmd.definition_id,
      );
      if (def.status !== 'active')
        throw specError('The specification definition is inactive', 'definition_id');
      code = def.code;
      name = name ?? def.name;
      kind = def.extra.valueKind as ValueKind;
      unit = unit ?? (def.extra.unit as string | null) ?? null;
      critical = critical ?? (def.extra.isCritical as boolean);
    }
    if (!code || !name || !kind) {
      throw specError('Give a definition, or a code, name and value kind', 'definition_id');
    }
    checkSpecValues(kind, cmd);
    const [dupe] = await ctx.tx
      .select({ id: specificationTable.id })
      .from(specificationTable)
      .where(
        and(
          eq(specificationTable.machineId, machine.id),
          eq(specificationTable.code, code),
          eq(specificationTable.source, cmd.source),
          isNull(specificationTable.effectiveTo),
        ),
      )
      .limit(1);
    if (dupe) {
      throw new Conflict(`Specification ${code} (${cmd.source}) exists; revise it instead`, {
        code: 'CODE_EXISTS',
        details: { specification_id: dupe.id },
      });
    }
    const row: SpecRow = {
      id: uuid7(),
      tenantId: machine.tenantId,
      siteId: machine.siteId,
      machineId: machine.id,
      definitionId: cmd.definition_id ?? null,
      code,
      name,
      valueKind: kind,
      numericValue: cmd.numeric_value ?? null,
      textValue: cmd.text_value ?? null,
      booleanValue: cmd.boolean_value ?? null,
      unit,
      minimumValue: cmd.minimum_value ?? null,
      maximumValue: cmd.maximum_value ?? null,
      source: cmd.source,
      isCritical: critical ?? false,
      effectiveFrom: ctx.now,
      effectiveTo: null,
      supersedesId: null,
      changeReason: reasonOf(ctx, cmd.change_reason),
      createdBy: actor(ctx),
      createdAt: ctx.now,
    };
    const [saved] = await ctx.tx.insert(specificationTable).values(row).returning();
    const stream = EventStream.forMachine(machine);
    specEvent(stream, ctx, row, 'added');
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'specification.added',
      summary: `Specification ${code} added`,
      details: { specification_id: row.id, code },
    });
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineSpecification', resourceId: row.id });
    return specView(saved!);
  },
});

export const ReviseSpecification = defineCommand({
  type: 'resources.ReviseMachineSpecification.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReviseSpecificationBody.extend({ machine_id: z.uuid(), specification_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.SPEC_MANAGE);
    const current = await currentSpec(ctx, machine.id, cmd.specification_id);
    const pick = <T>(v: T | undefined, old: T) => (v === undefined ? old : v);
    const values = {
      numeric_value: pick(cmd.numeric_value, current.numericValue),
      text_value: pick(cmd.text_value, current.textValue),
      boolean_value: pick(cmd.boolean_value, current.booleanValue),
      minimum_value: pick(cmd.minimum_value, current.minimumValue),
      maximum_value: pick(cmd.maximum_value, current.maximumValue),
    };
    checkSpecValues(current.valueKind, values);
    await ctx.tx
      .update(specificationTable)
      .set({ effectiveTo: ctx.now })
      .where(eq(specificationTable.id, current.id));
    const row: SpecRow = {
      ...current,
      id: uuid7(),
      numericValue: values.numeric_value,
      textValue: values.text_value,
      booleanValue: values.boolean_value,
      minimumValue: values.minimum_value,
      maximumValue: values.maximum_value,
      unit: pick(cmd.unit, current.unit),
      isCritical: cmd.is_critical ?? current.isCritical,
      effectiveFrom: ctx.now,
      effectiveTo: null,
      supersedesId: current.id,
      changeReason: reasonOf(ctx, cmd.change_reason),
      createdBy: actor(ctx),
      createdAt: ctx.now,
    };
    const [saved] = await ctx.tx.insert(specificationTable).values(row).returning();
    const stream = EventStream.forMachine(machine);
    specEvent(stream, ctx, row, 'revised');
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'specification.revised',
      summary: `Specification ${row.code} revised${row.changeReason ? ` — ${row.changeReason}` : ''}`,
      details: {
        specification_id: row.id,
        supersedes_id: current.id,
        from: {
          numeric_value: current.numericValue,
          text_value: current.textValue,
          boolean_value: current.booleanValue,
        },
        to: values,
      },
    });
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineSpecification', resourceId: row.id });
    return specView(saved!);
  },
});

export const EndSpecification = defineCommand({
  type: 'resources.EndMachineSpecification.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReasonBody.extend({ machine_id: z.uuid(), specification_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.SPEC_MANAGE);
    const current = await currentSpec(ctx, machine.id, cmd.specification_id);
    const [saved] = await ctx.tx
      .update(specificationTable)
      .set({ effectiveTo: ctx.now })
      .where(eq(specificationTable.id, current.id))
      .returning();
    const stream = EventStream.forMachine(machine);
    specEvent(stream, ctx, current, 'ended');
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'specification.ended',
      summary: `Specification ${current.code} removed`,
      details: { specification_id: current.id, reason: reasonOf(ctx, cmd.reason) },
    });
    ctx.track(stream);
    return specView(saved!);
  },
});

// -- capabilities ----------------------------------------------------------------------------------
type LimitInput = z.output<typeof CapabilityInput>['limits'][number];

async function insertCapability(
  ctx: CommandContext,
  machine: Machine,
  definitionId: string,
  input: {
    notes?: string | null;
    configuration?: Record<string, unknown> | null;
    limits: LimitInput[];
    change_reason?: string | null;
  },
  supersedesId: string | null,
) {
  const codes = new Set<string>();
  for (const l of input.limits) {
    const code = l.parameter_code.toUpperCase();
    if (codes.has(code)) {
      throw new ValidationFailed(`Parameter ${code} is listed twice`, {
        code: 'VALIDATION_FAILED',
        violations: [{ field: 'limits', message: 'Duplicate parameter', code: 'DUPLICATE' }],
      });
    }
    codes.add(code);
    if (
      l.minimum_value != null &&
      l.maximum_value != null &&
      new Decimal(l.minimum_value).greaterThan(l.maximum_value)
    ) {
      throw specError(`Parameter ${code}: minimum exceeds maximum`, 'limits');
    }
  }
  const id = uuid7();
  const [cap] = await ctx.tx
    .insert(capabilityTable)
    .values({
      id,
      tenantId: machine.tenantId,
      siteId: machine.siteId,
      machineId: machine.id,
      capabilityDefinitionId: definitionId,
      notes: input.notes ?? null,
      configuration: input.configuration ?? null,
      effectiveFrom: ctx.now,
      effectiveTo: null,
      supersedesId,
      changeReason: reasonOf(ctx, input.change_reason),
      createdBy: actor(ctx),
      createdAt: ctx.now,
    })
    .returning();
  const limits = input.limits.length
    ? await ctx.tx
        .insert(capabilityLimitTable)
        .values(
          input.limits.map((l) => ({
            id: uuid7(),
            tenantId: machine.tenantId,
            siteId: machine.siteId,
            capabilityId: id,
            parameterCode: l.parameter_code.toUpperCase(),
            parameterName: l.parameter_name ?? l.parameter_code,
            limitKind: l.limit_kind,
            minimumValue: l.limit_kind === 'range' ? (l.minimum_value ?? null) : null,
            maximumValue: l.limit_kind === 'range' ? (l.maximum_value ?? null) : null,
            unit: l.unit ?? null,
            allowedValues: l.limit_kind === 'set' ? (l.allowed_values ?? null) : null,
          })),
        )
        .returning()
    : [];
  return { cap: cap!, limits };
}

async function currentCapability(ctx: CommandContext, machineId: string, capId: string) {
  const [row] = await ctx.tx
    .select()
    .from(capabilityTable)
    .where(and(eq(capabilityTable.id, capId), eq(capabilityTable.machineId, machineId)))
    .limit(1)
    .for('update');
  if (!row) throw new NotFound('Capability not found', { code: 'CAPABILITY_NOT_FOUND' });
  if (row.effectiveTo) {
    throw new Conflict('Only the current revision can be changed', {
      code: 'CAPABILITY_NOT_CURRENT',
    });
  }
  return row;
}

async function capabilityDef(ctx: CommandContext, id: string) {
  const def = await new CatalogRepository(ctx.tx, 'capability_definition').get(id);
  return {
    code: def.code,
    name: def.name,
    capabilityType: def.extra.capabilityType as string,
    status: def.status,
  };
}

export const AddCapability = defineCommand({
  type: 'resources.AddMachineCapability.v1',
  permission: null,
  scopePermission: P.READ,
  schema: CapabilityInput.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.CAPABILITY_MANAGE);
    const def = await capabilityDef(ctx, cmd.capability_definition_id);
    if (def.status !== 'active') {
      throw new ValidationFailed('The capability is inactive', {
        code: 'INACTIVE',
        violations: [{ field: 'capability_definition_id', message: 'Inactive', code: 'INACTIVE' }],
      });
    }
    const [dupe] = await ctx.tx
      .select({ id: capabilityTable.id })
      .from(capabilityTable)
      .where(
        and(
          eq(capabilityTable.machineId, machine.id),
          eq(capabilityTable.capabilityDefinitionId, cmd.capability_definition_id),
          isNull(capabilityTable.effectiveTo),
        ),
      )
      .limit(1);
    if (dupe) {
      throw new Conflict(`The machine already has capability ${def.code}; revise it instead`, {
        code: 'CAPABILITY_EXISTS',
        details: { capability_id: dupe.id },
      });
    }
    const { cap, limits } = await insertCapability(
      ctx,
      machine,
      cmd.capability_definition_id,
      cmd,
      null,
    );
    const stream = EventStream.forMachine(machine);
    stream.emit('capability_updated', ctx.now, {
      machine_id: machine.id,
      capability_id: cap.id,
      capability_code: def.code,
      change: 'added',
    });
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'capability.added',
      summary: `Capability ${def.code} added`,
      details: { capability_id: cap.id },
    });
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineCapability', resourceId: cap.id });
    return capabilityView(cap, def, limits);
  },
});

export const ReviseCapability = defineCommand({
  type: 'resources.ReviseMachineCapability.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReviseCapabilityBody.extend({ machine_id: z.uuid(), capability_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.CAPABILITY_MANAGE);
    const current = await currentCapability(ctx, machine.id, cmd.capability_id);
    const def = await capabilityDef(ctx, current.capabilityDefinitionId);
    await ctx.tx
      .update(capabilityTable)
      .set({ effectiveTo: ctx.now })
      .where(eq(capabilityTable.id, current.id));
    const { cap, limits } = await insertCapability(
      ctx,
      machine,
      current.capabilityDefinitionId,
      cmd,
      current.id,
    );
    const stream = EventStream.forMachine(machine);
    stream.emit('capability_updated', ctx.now, {
      machine_id: machine.id,
      capability_id: cap.id,
      capability_code: def.code,
      change: 'revised',
      supersedes_id: current.id,
    });
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'capability.revised',
      summary: `Capability ${def.code} revised`,
      details: { capability_id: cap.id, supersedes_id: current.id },
    });
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineCapability', resourceId: cap.id });
    return capabilityView(cap, def, limits);
  },
});

export const EndCapability = defineCommand({
  type: 'resources.EndMachineCapability.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReasonBody.extend({ machine_id: z.uuid(), capability_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.CAPABILITY_MANAGE);
    const current = await currentCapability(ctx, machine.id, cmd.capability_id);
    const def = await capabilityDef(ctx, current.capabilityDefinitionId);
    const [saved] = await ctx.tx
      .update(capabilityTable)
      .set({ effectiveTo: ctx.now })
      .where(eq(capabilityTable.id, current.id))
      .returning();
    const limits = await ctx.tx
      .select()
      .from(capabilityLimitTable)
      .where(eq(capabilityLimitTable.capabilityId, current.id));
    const stream = EventStream.forMachine(machine);
    stream.emit('capability_updated', ctx.now, {
      machine_id: machine.id,
      capability_id: current.id,
      capability_code: def.code,
      change: 'ended',
    });
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'capability.ended',
      summary: `Capability ${def.code} removed`,
      details: { capability_id: current.id, reason: reasonOf(ctx, cmd.reason) },
    });
    ctx.track(stream);
    return capabilityView(saved!, def, limits);
  },
});

// -- operational status ----------------------------------------------------------------------------
async function checkDowntimeReason(ctx: CommandContext, id: string | null | undefined) {
  if (!id) return;
  const reason = await new CatalogRepository(ctx.tx, 'downtime_reason').get(id);
  if (reason.status !== 'active') {
    throw new ValidationFailed('The downtime reason is inactive', {
      code: 'INACTIVE',
      violations: [{ field: 'reason_code_id', message: 'Inactive', code: 'INACTIVE' }],
    });
  }
}

export const ChangeMachineStatus = defineCommand({
  type: 'resources.ChangeMachineStatus.v1',
  permission: null,
  scopePermission: P.READ,
  schema: StatusTransitionBody.extend({ machine_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.SET_STATUS);
    await checkDowntimeReason(ctx, cmd.reason_code_id);
    const stream = EventStream.forMachine(machine);
    const { outcome, interval } = await changeStatus(
      ctx.tx,
      machine,
      stream,
      {
        status: cmd.status,
        source: cmd.source_type ?? 'manual',
        at: cmd.occurred_at ? new Date(cmd.occurred_at) : ctx.now,
        reasonCodeId: cmd.reason_code_id ?? null,
        reason: reasonOf(ctx, cmd.reason),
        sourceReference: cmd.source_reference ?? null,
        actorId: actor(ctx),
      },
      ctx.now,
    );
    ctx.track(stream);
    ctx.audit({
      resourceType: 'Machine',
      resourceId: machine.id,
      changes:
        outcome === 'changed' ? { operational_status: { from: null, to: cmd.status } } : null,
    });
    const reasons = await reasonNames(ctx.tx, [interval?.reasonCodeId ?? null]);
    return {
      outcome,
      machine: machineView(machine),
      interval: interval ? intervalView(interval, ctx.now, reasons) : null,
    };
  },
});

async function lockInterval(ctx: CommandContext, machineId: string, intervalId: string) {
  const [row] = await ctx.tx
    .select()
    .from(stateIntervalTable)
    .where(and(eq(stateIntervalTable.id, intervalId), eq(stateIntervalTable.machineId, machineId)))
    .limit(1)
    .for('update');
  if (!row) throw new NotFound('Status interval not found', { code: 'INTERVAL_NOT_FOUND' });
  return row;
}

export const AssignIntervalReason = defineCommand({
  type: 'resources.AssignMachineDowntimeReason.v1',
  permission: null,
  scopePermission: P.READ,
  schema: AssignDowntimeReasonBody.extend({ machine_id: z.uuid(), interval_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.CORRECT_STATUS);
    const row = await lockInterval(ctx, machine.id, cmd.interval_id);
    await checkDowntimeReason(ctx, cmd.reason_code_id);
    const reason = cmd.reason === undefined ? row.reason : (cmd.reason ?? null);
    const [saved] = await ctx.tx
      .update(stateIntervalTable)
      .set({
        reasonCodeId: cmd.reason_code_id,
        reason,
        correctedAt: ctx.now,
        correctedBy: actor(ctx),
      })
      .where(eq(stateIntervalTable.id, row.id))
      .returning();
    if (!row.endedAt) {
      machine.cacheStatus({
        status: machine.operationalStatus,
        since: machine.statusSince,
        source: machine.statusSource,
        reasonCodeId: cmd.reason_code_id,
        reason,
      });
      await new MachineRepository(ctx.tx).saveStatus(machine);
    }
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'status.reason_assigned',
      summary: `Downtime reason ${row.reasonCodeId ? 'changed' : 'assigned'} for ${row.status.replaceAll('_', ' ')} from ${row.startedAt.toISOString()}`,
      details: { interval_id: row.id, from: row.reasonCodeId, to: cmd.reason_code_id },
      isCorrection: row.reasonCodeId !== null,
    });
    ctx.audit({
      resourceType: 'MachineStateInterval',
      resourceId: row.id,
      changes: { reason_code_id: { from: row.reasonCodeId, to: cmd.reason_code_id } },
    });
    // cost-performance rebuilds the machine time ledger from corrections (docs/DEV_SECTIONS/K §1.3)
    const stream = EventStream.forMachine(machine);
    stream.emit('status_interval_corrected', ctx.now, {
      machine_id: machine.id,
      interval_id: row.id,
      started_at: row.startedAt.toISOString(),
      ended_at: row.endedAt ? row.endedAt.toISOString() : null,
      status: saved!.status,
      original_status: saved!.originalStatus ?? null,
      reason_code_id: saved!.reasonCodeId ?? null,
      reason: saved!.reason ?? null,
    });
    ctx.track(stream);
    const reasons = await reasonNames(ctx.tx, [saved!.reasonCodeId]);
    return intervalView(saved!, ctx.now, reasons);
  },
});

export const ReclassifyInterval = defineCommand({
  type: 'resources.ReclassifyMachineStatusInterval.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReclassifyIntervalBody.extend({ machine_id: z.uuid(), interval_id: z.uuid() }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.CORRECT_STATUS);
    const row = await lockInterval(ctx, machine.id, cmd.interval_id);
    if (!row.endedAt) {
      throw new Conflict('Only closed intervals can be reclassified; change the status instead', {
        code: 'INTERVAL_OPEN',
      });
    }
    if (cmd.status === 'unknown') {
      throw new ValidationFailed('Intervals cannot be reclassified to unknown', {
        code: 'VALIDATION_FAILED',
        violations: [{ field: 'status', message: 'Not allowed', code: 'INVALID' }],
      });
    }
    if (row.status === cmd.status) return intervalView(row, ctx.now);
    const [saved] = await ctx.tx
      .update(stateIntervalTable)
      .set({
        status: cmd.status,
        originalStatus: row.originalStatus ?? row.status,
        reason: cmd.reason,
        correctedAt: ctx.now,
        correctedBy: actor(ctx),
      })
      .where(eq(stateIntervalTable.id, row.id))
      .returning();
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'status.reclassified',
      summary: `Interval reclassified ${row.status.replaceAll('_', ' ')} → ${cmd.status.replaceAll('_', ' ')} — ${cmd.reason}`,
      details: {
        interval_id: row.id,
        from: row.status,
        to: cmd.status,
        started_at: row.startedAt.toISOString(),
        ended_at: row.endedAt.toISOString(),
      },
      isCorrection: true,
    });
    ctx.audit({
      resourceType: 'MachineStateInterval',
      resourceId: row.id,
      changes: { status: { from: row.status, to: cmd.status } },
    });
    // cost-performance rebuilds the machine time ledger from corrections (docs/DEV_SECTIONS/K §1.3)
    const stream = EventStream.forMachine(machine);
    stream.emit('status_interval_corrected', ctx.now, {
      machine_id: machine.id,
      interval_id: row.id,
      started_at: row.startedAt.toISOString(),
      ended_at: row.endedAt ? row.endedAt.toISOString() : null,
      status: saved!.status,
      original_status: saved!.originalStatus ?? null,
      reason_code_id: saved!.reasonCodeId ?? null,
      reason: saved!.reason ?? null,
    });
    ctx.track(stream);
    return intervalView(saved!, ctx.now);
  },
});

// -- availability ----------------------------------------------------------------------------------
async function checkOverlap(ctx: CommandContext, p: AvailabilityPeriod) {
  if (!p.isExclusive) return;
  const [clash] = await ctx.tx
    .select({ id: availabilityPeriodTable.id, type: availabilityPeriodTable.availabilityType })
    .from(availabilityPeriodTable)
    .where(
      and(
        eq(availabilityPeriodTable.machineId, p.machineId),
        eq(availabilityPeriodTable.status, 'active'),
        ne(availabilityPeriodTable.availabilityType, 'restricted'),
        ne(availabilityPeriodTable.id, p.id),
        lt(availabilityPeriodTable.startAt, p.endAt),
        gt(availabilityPeriodTable.endAt, p.startAt),
      ),
    )
    .limit(1);
  if (clash) {
    throw new Conflict('The period overlaps another reservation or unavailability', {
      code: 'AVAILABILITY_CONFLICT',
      details: { conflicting_period_id: clash.id, availability_type: clash.type },
    });
  }
}

async function savePeriod(ctx: CommandContext, p: AvailabilityPeriod) {
  try {
    await new AvailabilityPeriodRepository(ctx.tx).save(p);
  } catch (error) {
    if (pgError(error)?.code === '23P01') {
      throw new Conflict('The period overlaps another reservation or unavailability', {
        code: 'AVAILABILITY_CONFLICT',
      });
    }
    throw error;
  }
}

function availabilityEvent(
  machine: Machine,
  ctx: CommandContext,
  p: AvailabilityPeriod,
  change: string,
) {
  const stream = EventStream.forMachine(machine);
  stream.emit('availability_changed', ctx.now, { change, ...p.snapshot() });
  ctx.track(stream);
}

export const CreateAvailabilityPeriod = defineCommand({
  type: 'resources.CreateMachineAvailabilityPeriod.v1',
  permission: null,
  scopePermission: P.READ,
  schema: CreateAvailabilityPeriodBody.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.SCHEDULE);
    const period = AvailabilityPeriod.create({
      machine,
      availabilityType: cmd.availability_type,
      startAt: new Date(cmd.start_at),
      endAt: new Date(cmd.end_at),
      reason: reasonOf(ctx, cmd.reason),
      sourceType: cmd.source_type,
      sourceReference: cmd.source_reference ?? null,
      now: ctx.now,
      actorId: actor(ctx),
    });
    await checkOverlap(ctx, period);
    period.markChanged(ctx.now);
    await savePeriod(ctx, period);
    availabilityEvent(machine, ctx, period, 'created');
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'availability.created',
      summary: `${cmd.availability_type.replaceAll('_', ' ')} ${cmd.start_at} → ${cmd.end_at}`,
      details: { period_id: period.id, ...period.snapshot() },
    });
    ctx.track(period);
    return periodView(period);
  },
});

async function loadPeriod(ctx: CommandContext, machineId: string, periodId: string) {
  const machine = await loadMachine(ctx, machineId, P.SCHEDULE);
  const period = await new AvailabilityPeriodRepository(ctx.tx).get(periodId, true);
  if (period.machineId !== machine.id)
    throw new NotFound('Availability period not found', { code: 'PERIOD_NOT_FOUND' });
  ctx.requireVersion(period);
  return { machine, period };
}

export const UpdateAvailabilityPeriod = defineCommand({
  type: 'resources.UpdateMachineAvailabilityPeriod.v1',
  permission: null,
  scopePermission: P.READ,
  schema: z.object({
    machine_id: z.uuid(),
    period_id: z.uuid(),
    changes: UpdateAvailabilityPeriodBody,
  }),
  async handle(cmd, ctx) {
    const { machine, period } = await loadPeriod(ctx, cmd.machine_id, cmd.period_id);
    const changes = period.update(
      {
        startAt: cmd.changes.start_at ? new Date(cmd.changes.start_at) : undefined,
        endAt: cmd.changes.end_at ? new Date(cmd.changes.end_at) : undefined,
        reason: cmd.changes.reason,
      },
      ctx.now,
      actor(ctx),
    );
    if (Object.keys(changes).length) {
      await checkOverlap(ctx, period);
      period.markChanged(ctx.now);
      await savePeriod(ctx, period);
      availabilityEvent(machine, ctx, period, 'updated');
      await timeline(ctx.tx, {
        ...base(machine, ctx),
        type: 'availability.updated',
        summary: `Availability period changed`,
        details: { period_id: period.id, changes },
      });
      ctx.track(period);
    }
    ctx.audit({ resourceType: 'MachineAvailabilityPeriod', resourceId: period.id, changes });
    return periodView(period);
  },
});

export const CancelAvailabilityPeriod = defineCommand({
  type: 'resources.CancelMachineAvailabilityPeriod.v1',
  permission: null,
  scopePermission: P.READ,
  schema: ReasonBody.extend({ machine_id: z.uuid(), period_id: z.uuid() }),
  async handle(cmd, ctx) {
    const { machine, period } = await loadPeriod(ctx, cmd.machine_id, cmd.period_id);
    const reason = reasonOf(ctx, cmd.reason);
    period.cancel(reason, ctx.now, actor(ctx));
    period.markChanged(ctx.now);
    await savePeriod(ctx, period);
    availabilityEvent(machine, ctx, period, 'cancelled');
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'availability.cancelled',
      summary: `${period.availabilityType.replaceAll('_', ' ')} cancelled${reason ? ` — ${reason}` : ''}`,
      details: { period_id: period.id },
    });
    ctx.track(period);
    return periodView(period);
  },
});

// -- meters ----------------------------------------------------------------------------------------
type ReadingRow = typeof meterReadingTable.$inferSelect;

async function latestReadings(db: Queryable, meterId: string): Promise<ReadingRow[]> {
  return db
    .select()
    .from(meterReadingTable)
    .where(
      and(eq(meterReadingTable.meterId, meterId), isNull(meterReadingTable.correctedByReadingId)),
    )
    .orderBy(desc(meterReadingTable.recordedAt), desc(meterReadingTable.createdAt))
    .limit(2);
}

/** Record a meter reading on a locked meter (commands and sensor-fed meters). */
export async function recordReading(
  ctx: { tx: Queryable; now: Date; actorId: string | null },
  machine: { id: string; tenantId: string; siteId: string },
  meter: Meter,
  input: {
    type: 'reading' | 'reset' | 'replacement' | 'correction';
    value: string;
    at: Date;
    reason: string | null;
    source: ReadingRow['sourceType'];
    sourceReference: string | null;
  },
): Promise<ReadingRow> {
  const [latest, previous] = await latestReadings(ctx.tx, meter.id);
  const evaluation = evaluateMeterReading({
    meter,
    latest: latest
      ? {
          id: latest.id,
          value: latest.value,
          lifetimeValue: latest.lifetimeValue,
          recordedAt: latest.recordedAt,
          readingType: latest.readingType,
          previous: previous
            ? {
                value: previous.value,
                recordedAt: previous.recordedAt,
                lifetimeValue: previous.lifetimeValue,
              }
            : null,
        }
      : null,
    type: input.type,
    value: input.value,
    at: input.type === 'correction' && latest ? latest.recordedAt : input.at,
    now: ctx.now,
    reason: input.reason,
  });
  const id = uuid7();
  const [row] = await ctx.tx
    .insert(meterReadingTable)
    .values({
      id,
      tenantId: machine.tenantId,
      siteId: machine.siteId,
      machineId: machine.id,
      meterId: meter.id,
      readingType: input.type,
      value: evaluation.value,
      lifetimeValue: evaluation.lifetimeValue,
      delta: evaluation.delta,
      recordedAt: input.type === 'correction' && latest ? latest.recordedAt : input.at,
      sourceType: input.source,
      sourceReference: input.sourceReference,
      isAbnormal: evaluation.isAbnormal,
      abnormalReason: evaluation.abnormalReason,
      correctsReadingId: input.type === 'correction' ? latest!.id : null,
      correctedByReadingId: null,
      reason: input.reason,
      recordedBy: ctx.actorId,
      createdAt: ctx.now,
    })
    .returning();
  if (input.type === 'correction') {
    await ctx.tx
      .update(meterReadingTable)
      .set({ correctedByReadingId: id })
      .where(eq(meterReadingTable.id, latest!.id));
  }
  meter.accept(
    {
      value: evaluation.value,
      lifetimeValue: evaluation.lifetimeValue,
      offset: evaluation.offset,
      at: row!.recordedAt,
    },
    ctx.now,
    ctx.actorId ?? meter.updatedBy ?? '',
  );
  await new MeterRepository(ctx.tx).save(meter);
  return row!;
}

export const CreateMeter = defineCommand({
  type: 'resources.CreateMachineMeter.v1',
  permission: null,
  scopePermission: P.READ,
  schema: CreateMeterBody.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.UPDATE);
    const repo = new MeterRepository(ctx.tx);
    let sensor: RefFacts | null = null;
    if (cmd.sensor_id) {
      const s = await new SensorRepository(ctx.tx).get(cmd.sensor_id);
      if (s.machineId !== machine.id) {
        throw new ValidationFailed('The sensor is not installed on this machine', {
          code: 'SENSOR_NOT_INSTALLED',
          violations: [
            { field: 'sensor_id', message: 'Not installed here', code: 'SENSOR_NOT_INSTALLED' },
          ],
        });
      }
      sensor = { id: s.id, siteId: s.siteId, status: s.status, label: 'sensor' };
    }
    const meter = Meter.create({
      machine,
      code: cmd.code,
      name: cmd.name,
      meterType: cmd.meter_type,
      unit: cmd.unit,
      source: cmd.sensor_id ? 'sensor' : cmd.source,
      sensor,
      maxRatePerHour: cmd.max_rate_per_hour ?? null,
      now: ctx.now,
      actorId: actor(ctx),
    });
    if (await repo.codeExists(machine.id, meter.code)) {
      throw new Conflict(`Meter ${meter.code} already exists on this machine`, {
        code: 'CODE_EXISTS',
      });
    }
    await repo.save(meter);
    if (cmd.initial_value != null) {
      await recordReading({ tx: ctx.tx, now: ctx.now, actorId: actor(ctx) }, machine, meter, {
        type: 'reading',
        value: cmd.initial_value,
        at: ctx.now,
        reason: 'Initial value',
        source: 'manual',
        sourceReference: null,
      });
    }
    await timeline(ctx.tx, {
      ...base(machine, ctx),
      type: 'meter.created',
      summary: `Meter ${meter.code} added`,
      details: { meter_id: meter.id },
    });
    ctx.track(meter);
    return meterView(meter);
  },
});

export const UpdateMeter = defineCommand({
  type: 'resources.UpdateMachineMeter.v1',
  permission: null,
  scopePermission: P.READ,
  schema: z.object({ machine_id: z.uuid(), meter_id: z.uuid(), changes: UpdateMeterBody }),
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.UPDATE);
    const repo = new MeterRepository(ctx.tx);
    const meter = await repo.get(cmd.meter_id, true);
    if (meter.machineId !== machine.id)
      throw new NotFound('Meter not found', { code: 'METER_NOT_FOUND' });
    ctx.requireVersion(meter);
    let sensor: RefFacts | null | undefined;
    if (cmd.changes.sensor_id !== undefined) {
      sensor = null;
      if (cmd.changes.sensor_id) {
        const s = await new SensorRepository(ctx.tx).get(cmd.changes.sensor_id);
        if (s.machineId !== machine.id) {
          throw new ValidationFailed('The sensor is not installed on this machine', {
            code: 'SENSOR_NOT_INSTALLED',
            violations: [
              { field: 'sensor_id', message: 'Not installed here', code: 'SENSOR_NOT_INSTALLED' },
            ],
          });
        }
        sensor = { id: s.id, siteId: s.siteId, status: s.status, label: 'sensor' };
      }
    }
    const changes = meter.update(
      {
        name: cmd.changes.name,
        maxRatePerHour: cmd.changes.max_rate_per_hour,
        sensor,
        status: cmd.changes.status,
      },
      ctx.now,
      actor(ctx),
    );
    if (Object.keys(changes).length) {
      await repo.save(meter);
      ctx.track(meter);
    }
    ctx.audit({ resourceType: 'MachineMeter', resourceId: meter.id, changes });
    return meterView(meter);
  },
});

export const RecordMeterReading = defineCommand({
  type: 'resources.RecordMachineMeterReading.v1',
  permission: null,
  scopePermission: P.READ,
  schema: RecordMeterReadingBody.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(
      ctx,
      cmd.machine_id,
      cmd.reading_type === 'reading' ? P.RECORD_READING : P.CORRECT_READING,
    );
    const meter = await new MeterRepository(ctx.tx).get(cmd.meter_id, true);
    if (meter.machineId !== machine.id)
      throw new NotFound('Meter not found', { code: 'METER_NOT_FOUND' });
    if (meter.status !== 'active')
      throw new Conflict('The meter is inactive', { code: 'INACTIVE' });
    const reason = reasonOf(ctx, cmd.reason);
    const row = await recordReading(
      { tx: ctx.tx, now: ctx.now, actorId: actor(ctx) },
      machine,
      meter,
      {
        type: cmd.reading_type,
        value: cmd.value,
        at: cmd.recorded_at ? new Date(cmd.recorded_at) : ctx.now,
        reason,
        source: cmd.source_type,
        sourceReference: cmd.source_reference ?? null,
      },
    );
    const stream = EventStream.forMachine(machine);
    stream.emit('meter_reading_recorded', row.recordedAt, {
      machine_id: machine.id,
      meter_id: meter.id,
      meter_code: meter.code,
      meter_type: meter.meterType,
      reading_type: row.readingType,
      value: row.value,
      lifetime_value: row.lifetimeValue,
      delta: row.delta,
      unit: meter.unit,
      is_abnormal: row.isAbnormal,
    });
    if (row.readingType !== 'reading' || row.isAbnormal) {
      await timeline(ctx.tx, {
        ...base(machine, ctx),
        at: row.recordedAt,
        type: `meter.${row.readingType === 'reading' ? 'abnormal_reading' : row.readingType}`,
        summary: `Meter ${meter.code}: ${row.readingType} ${row.value} ${meter.unit}${row.abnormalReason ? ` (${row.abnormalReason})` : ''}${reason ? ` — ${reason}` : ''}`,
        details: {
          meter_id: meter.id,
          reading_id: row.id,
          value: row.value,
          lifetime_value: row.lifetimeValue,
        },
        isCorrection: row.readingType === 'correction',
      });
    }
    ctx.track(meter);
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineMeterReading', resourceId: row.id });
    return readingView(row);
  },
});

// -- equipment history -----------------------------------------------------------------------------
export const RecordMachineEvent = defineCommand({
  type: 'resources.RecordMachineEvent.v1',
  permission: null,
  scopePermission: P.READ,
  schema: RecordMachineEventBody.extend({ machine_id: z.uuid() }),
  successStatus: 201,
  async handle(cmd, ctx) {
    const machine = await loadMachine(ctx, cmd.machine_id, P.RECORD_EVENT);
    if (cmd.corrects_event_id) {
      const [orig] = await ctx.tx
        .select({ id: machineEventTable.id })
        .from(machineEventTable)
        .where(
          and(
            eq(machineEventTable.id, cmd.corrects_event_id),
            eq(machineEventTable.machineId, machine.id),
          ),
        )
        .limit(1);
      if (!orig)
        throw new NotFound('The corrected event was not found', { code: 'EVENT_NOT_FOUND' });
    }
    const at = cmd.occurred_at ? new Date(cmd.occurred_at) : ctx.now;
    if (at.getTime() > ctx.now.getTime() + 60_000) {
      throw new ValidationFailed('The event time is in the future', {
        code: 'INVALID_RANGE',
        violations: [{ field: 'occurred_at', message: 'In the future', code: 'INVALID_RANGE' }],
      });
    }
    const id = await timeline(ctx.tx, {
      machine,
      type: cmd.event_type,
      summary: cmd.summary,
      details: cmd.details,
      source: cmd.source_type,
      sourceReference: cmd.source_reference ?? null,
      actorId: actor(ctx),
      at,
      now: ctx.now,
      isCorrection: !!cmd.corrects_event_id,
      correctsEventId: cmd.corrects_event_id ?? null,
    });
    const stream = EventStream.forMachine(machine);
    stream.emit('history_recorded', at, {
      machine_id: machine.id,
      event_id: id,
      event_type: cmd.event_type,
      summary: cmd.summary,
    });
    ctx.track(stream);
    ctx.audit({ resourceType: 'MachineEvent', resourceId: id });
    const [row] = await ctx.tx.select().from(machineEventTable).where(eq(machineEventTable.id, id));
    return eventView(row!);
  },
});

export const MACHINE_COMMANDS: CommandDefinition[] = [
  ...Object.values(CATALOG_COMMANDS).flat(),
  CreateAssetLocation,
  UpdateAssetLocation,
  ChangeAssetLocationStatus,
  RegisterMachine,
  UpdateMachine,
  ChangeMachineLifecycle,
  RelocateMachine,
  AssignWorkstation,
  EndWorkstationAssignment,
  AddSpecification,
  ReviseSpecification,
  EndSpecification,
  AddCapability,
  ReviseCapability,
  EndCapability,
  ChangeMachineStatus,
  AssignIntervalReason,
  ReclassifyInterval,
  CreateAvailabilityPeriod,
  UpdateAvailabilityPeriod,
  CancelAvailabilityPeriod,
  CreateMeter,
  UpdateMeter,
  RecordMeterReading,
  RecordMachineEvent,
] as CommandDefinition[];
