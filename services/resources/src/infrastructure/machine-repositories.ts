/**
 * Machine & Asset repositories. Tenant and plant isolation come from RLS on the
 * transaction; versioned aggregates are saved with optimistic locking.
 */
import {
  and,
  asc,
  count,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { NotFound, VersionConflict, type AggregateRoot } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import {
  AssetLocation,
  AvailabilityPeriod,
  CatalogEntry,
  Machine,
  Meter,
  type CatalogKind,
  type RefFacts,
} from '../domain/machine';
import { Integration, Sensor, Threshold } from '../domain/sensors';
import {
  assetLocationTable,
  assignmentTable,
  availabilityPeriodTable,
  capabilityDefinitionTable,
  departmentRefTable,
  downtimeReasonTable,
  integrationTable,
  machineCategoryTable,
  machineManufacturerTable,
  machineTable,
  meterTable,
  sensorTable,
  specificationDefinitionTable,
  thresholdTable,
} from './machine-tables';
import { productionLineTable, workCenterTable, workstationTable } from './tables';

export const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');
const conflict = () =>
  new VersionConflict('The record was modified concurrently; reload and retry');

// Drizzle's generic table typing is too deep for a shared helper; the callers pass
// matching tables and value objects.
/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyTable = PgTable & { id: PgColumn; version: PgColumn };

async function persist(
  db: Queryable,
  table: AnyTable,
  aggregate: AggregateRoot,
  insert: Record<string, unknown>,
  update: Record<string, unknown>,
): Promise<void> {
  if (aggregate.isNew) {
    await db.insert(table).values({ ...insert, ...update, version: aggregate.version } as any);
  } else {
    const rows = await db
      .update(table)
      .set({ ...update, version: aggregate.version } as any)
      .where(and(eq(table.id, aggregate.id), eq(table.version, aggregate.persistedVersion)))
      .returning({ id: table.id });
    if (rows.length === 0) throw conflict();
  }
  aggregate.markPersisted();
}

const audited = (a: {
  id: string;
  tenantId: string;
  createdAt: Date;
  createdBy: string | null;
}) => ({ id: a.id, tenantId: a.tenantId, createdAt: a.createdAt, createdBy: a.createdBy });

async function getRow<T>(
  query: { limit(n: number): any },
  forUpdate: boolean | undefined,
  notFound: () => Error,
): Promise<T> {
  const q = query.limit(1);
  const [row] = (forUpdate ? await q.for('update') : await q) as T[];
  if (!row) throw notFound();
  return row;
}

// -- catalogs --------------------------------------------------------------------------------------
const CATALOG_TABLES = {
  machine_category: machineCategoryTable,
  machine_manufacturer: machineManufacturerTable,
  downtime_reason: downtimeReasonTable,
  capability_definition: capabilityDefinitionTable,
  specification_definition: specificationDefinitionTable,
} as const;

const COMMON = new Set([
  'id',
  'tenantId',
  'code',
  'name',
  'description',
  'status',
  'version',
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
]);
const NOT_FOUND_CODE: Record<CatalogKind, string> = {
  machine_category: 'MACHINE_CATEGORY_NOT_FOUND',
  machine_manufacturer: 'MANUFACTURER_NOT_FOUND',
  downtime_reason: 'DOWNTIME_REASON_NOT_FOUND',
  capability_definition: 'CAPABILITY_DEFINITION_NOT_FOUND',
  specification_definition: 'SPECIFICATION_DEFINITION_NOT_FOUND',
};

export class CatalogRepository {
  private readonly table: (typeof CATALOG_TABLES)[CatalogKind];

  constructor(
    private readonly db: Queryable,
    readonly kind: CatalogKind,
  ) {
    this.table = CATALOG_TABLES[kind];
  }

  private toEntry(row: Record<string, unknown>): CatalogEntry {
    const extra = Object.fromEntries(Object.entries(row).filter(([k]) => !COMMON.has(k)));
    return CatalogEntry.rehydrate(this.kind, { ...(row as any), extra });
  }

  async find(id: string, forUpdate = false): Promise<CatalogEntry | null> {
    const q = this.db
      .select()
      .from(this.table as any)
      .where(eq(this.table.id, id))
      .limit(1);
    const [row] = forUpdate ? await q.for('update') : await q;
    return row ? this.toEntry(row as Record<string, unknown>) : null;
  }

  async get(id: string, forUpdate = false): Promise<CatalogEntry> {
    const entry = await this.find(id, forUpdate);
    if (!entry) {
      throw new NotFound(`${this.kind.replace('_', ' ')} ${id} not found`, {
        code: NOT_FOUND_CODE[this.kind],
      });
    }
    return entry;
  }

  async facts(id: string): Promise<RefFacts> {
    const e = await this.get(id);
    return { id: e.id, siteId: null, status: e.status, label: this.kind.replace('_', ' ') };
  }

  async findByCode(code: string): Promise<CatalogEntry | null> {
    const [row] = await this.db
      .select()
      .from(this.table as any)
      .where(eq(this.table.code, code.trim().toUpperCase()))
      .limit(1);
    return row ? this.toEntry(row as Record<string, unknown>) : null;
  }

  async list(options: {
    status?: string;
    q?: string;
    categoryId?: string;
  }): Promise<CatalogEntry[]> {
    const filters: SQL[] = [];
    if (options.status) filters.push(eq(this.table.status, options.status as any));
    const q = options.q?.trim();
    if (q) {
      const p = `%${escapeLike(q)}%`;
      filters.push(or(ilike(this.table.code, p), ilike(this.table.name, p))!);
    }
    if (options.categoryId && this.kind === 'specification_definition') {
      filters.push(
        or(
          eq(specificationDefinitionTable.categoryId, options.categoryId),
          isNull(specificationDefinitionTable.categoryId),
        )!,
      );
    }
    const rows = await this.db
      .select()
      .from(this.table as any)
      .where(and(...filters))
      .orderBy(asc(this.table.code))
      .limit(1000);
    return rows.map((r) => this.toEntry(r as Record<string, unknown>));
  }

  async byIds(ids: string[]): Promise<Map<string, CatalogEntry>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select()
      .from(this.table as any)
      .where(inArray(this.table.id, [...new Set(ids)]));
    return new Map(
      rows.map((r) => {
        const e = this.toEntry(r as Record<string, unknown>);
        return [e.id, e];
      }),
    );
  }

  async save(e: CatalogEntry): Promise<void> {
    await persist(
      this.db,
      this.table as unknown as AnyTable,
      e,
      { ...audited(e), code: e.code },
      {
        name: e.name,
        description: e.description,
        status: e.status,
        ...e.extra,
        updatedAt: e.updatedAt,
        updatedBy: e.updatedBy,
      },
    );
  }

  async machineCount(categoryIds: string[]): Promise<Map<string, number>> {
    if (this.kind !== 'machine_category' || categoryIds.length === 0) return new Map();
    const rows = await this.db
      .select({ id: machineTable.categoryId, n: count() })
      .from(machineTable)
      .where(
        and(
          inArray(machineTable.categoryId, categoryIds),
          ne(machineTable.lifecycleStatus, 'disposed'),
        ),
      )
      .groupBy(machineTable.categoryId);
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }
}

// -- references owned elsewhere ---------------------------------------------------------------------
export async function workCenterFacts(db: Queryable, id: string): Promise<RefFacts> {
  const [row] = await db
    .select({
      id: workCenterTable.id,
      siteId: workCenterTable.siteId,
      status: workCenterTable.status,
    })
    .from(workCenterTable)
    .where(eq(workCenterTable.id, id))
    .limit(1);
  if (!row) throw new NotFound('Work center not found', { code: 'WORK_CENTER_NOT_FOUND' });
  return { ...row, label: 'work center' };
}

export async function productionLineFacts(db: Queryable, id: string): Promise<RefFacts> {
  const [row] = await db
    .select({
      id: productionLineTable.id,
      siteId: productionLineTable.siteId,
      status: productionLineTable.status,
    })
    .from(productionLineTable)
    .where(eq(productionLineTable.id, id))
    .limit(1);
  if (!row) throw new NotFound('Production line not found', { code: 'PRODUCTION_LINE_NOT_FOUND' });
  return { ...row, label: 'production line' };
}

export async function workstationFacts(
  db: Queryable,
  id: string,
): Promise<RefFacts & { code: string; name: string; workCenterId: string }> {
  const [row] = await db
    .select({
      id: workstationTable.id,
      siteId: workstationTable.siteId,
      status: workstationTable.status,
      code: workstationTable.code,
      name: workstationTable.name,
      workCenterId: workstationTable.workCenterId,
    })
    .from(workstationTable)
    .where(eq(workstationTable.id, id))
    .limit(1);
  if (!row) throw new NotFound('Workstation not found', { code: 'WORKSTATION_NOT_FOUND' });
  return { ...row, label: 'workstation' };
}

export async function departmentFacts(db: Queryable, id: string): Promise<RefFacts> {
  const [row] = await db
    .select({
      id: departmentRefTable.id,
      siteId: departmentRefTable.siteId,
      status: departmentRefTable.status,
    })
    .from(departmentRefTable)
    .where(eq(departmentRefTable.id, id))
    .limit(1);
  if (!row) throw new NotFound('Department not found', { code: 'DEPARTMENT_NOT_FOUND' });
  return { ...row, label: 'department' };
}

// -- locations -------------------------------------------------------------------------------------
export class AssetLocationRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<AssetLocation> {
    const row = await getRow<typeof assetLocationTable.$inferSelect>(
      this.db.select().from(assetLocationTable).where(eq(assetLocationTable.id, id)),
      forUpdate,
      () => new NotFound(`Location ${id} not found`, { code: 'LOCATION_NOT_FOUND' }),
    );
    return AssetLocation.rehydrate(row);
  }

  async facts(id: string): Promise<RefFacts> {
    const l = await this.get(id);
    return { id: l.id, siteId: l.siteId, status: l.status, label: 'location' };
  }

  async codeExists(siteId: string, code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: assetLocationTable.id })
      .from(assetLocationTable)
      .where(and(eq(assetLocationTable.siteId, siteId), eq(assetLocationTable.code, code)))
      .limit(1);
    return rows.length > 0;
  }

  /** Ids from `id` up to the root (inclusive). */
  async ancestors(id: string): Promise<string[]> {
    const rows = await this.db.execute<{ id: string }>(sql`
      WITH RECURSIVE up(id, parent_location_id, depth) AS (
        SELECT id, parent_location_id, 0 FROM resources.asset_location WHERE id = ${id}
        UNION ALL
        SELECT l.id, l.parent_location_id, up.depth + 1
          FROM resources.asset_location l JOIN up ON l.id = up.parent_location_id
         WHERE up.depth < 50)
      SELECT id FROM up ORDER BY depth`);
    return rows.rows.map((r) => r.id);
  }

  /** `id` and all its descendants. */
  async descendants(id: string): Promise<string[]> {
    const rows = await this.db.execute<{ id: string }>(sql`
      WITH RECURSIVE down(id, depth) AS (
        SELECT id, 0 FROM resources.asset_location WHERE id = ${id}
        UNION ALL
        SELECT l.id, down.depth + 1
          FROM resources.asset_location l JOIN down ON l.parent_location_id = down.id
         WHERE down.depth < 50)
      SELECT id FROM down`);
    return rows.rows.map((r) => r.id);
  }

  async path(id: string): Promise<{ id: string; code: string; name: string }[]> {
    const ids = await this.ancestors(id);
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({
        id: assetLocationTable.id,
        code: assetLocationTable.code,
        name: assetLocationTable.name,
      })
      .from(assetLocationTable)
      .where(inArray(assetLocationTable.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids
      .reverse()
      .map((i) => byId.get(i))
      .filter((r): r is NonNullable<typeof r> => !!r);
  }

  async inUse(id: string): Promise<boolean> {
    const [children] = await this.db
      .select({ n: count() })
      .from(assetLocationTable)
      .where(
        and(eq(assetLocationTable.parentLocationId, id), eq(assetLocationTable.status, 'active')),
      );
    const [machines] = await this.db
      .select({ n: count() })
      .from(machineTable)
      .where(
        and(
          eq(machineTable.locationId, id),
          inArray(machineTable.lifecycleStatus, [
            'registered',
            'commissioning',
            'active',
            'temporarily_decommissioned',
          ]),
        ),
      );
    return Number(children?.n ?? 0) + Number(machines?.n ?? 0) > 0;
  }

  async list(options: { siteId?: string; status?: string; q?: string }): Promise<AssetLocation[]> {
    const filters: SQL[] = [];
    if (options.siteId) filters.push(eq(assetLocationTable.siteId, options.siteId));
    if (options.status) filters.push(eq(assetLocationTable.status, options.status as any));
    const q = options.q?.trim();
    if (q) {
      const p = `%${escapeLike(q)}%`;
      filters.push(or(ilike(assetLocationTable.code, p), ilike(assetLocationTable.name, p))!);
    }
    const rows = await this.db
      .select()
      .from(assetLocationTable)
      .where(and(...filters))
      .orderBy(asc(assetLocationTable.code))
      .limit(2000);
    return rows.map((r) => AssetLocation.rehydrate(r));
  }

  async machineCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: machineTable.locationId, n: count() })
      .from(machineTable)
      .where(
        and(inArray(machineTable.locationId, ids), ne(machineTable.lifecycleStatus, 'disposed')),
      )
      .groupBy(machineTable.locationId);
    return new Map(rows.map((r) => [r.id!, Number(r.n)]));
  }

  async save(l: AssetLocation): Promise<void> {
    await persist(
      this.db,
      assetLocationTable,
      l,
      { ...audited(l), siteId: l.siteId, code: l.code },
      {
        parentLocationId: l.parentLocationId,
        name: l.name,
        locationType: l.locationType,
        description: l.description,
        status: l.status,
        updatedAt: l.updatedAt,
        updatedBy: l.updatedBy,
      },
    );
  }
}

// -- machines --------------------------------------------------------------------------------------
export interface MachineListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  categoryId?: string;
  lifecycleStatus?: string;
  operationalStatus?: string;
  locationIds?: string[];
  workCenterId?: string;
  productionLineId?: string;
  includeRetired?: boolean;
  q?: string;
  ids?: string[];
}

export class MachineRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Machine> {
    const row = await getRow<typeof machineTable.$inferSelect>(
      this.db.select().from(machineTable).where(eq(machineTable.id, id)),
      options.forUpdate,
      () => new NotFound(`Machine ${id} not found`, { code: 'MACHINE_NOT_FOUND' }),
    );
    const machine = Machine.rehydrate(row);
    machine.workstations = await this.activeWorkstations(id);
    return machine;
  }

  async facts(id: string): Promise<RefFacts> {
    const [row] = await this.db
      .select({
        id: machineTable.id,
        siteId: machineTable.siteId,
        status: machineTable.lifecycleStatus,
      })
      .from(machineTable)
      .where(eq(machineTable.id, id))
      .limit(1);
    if (!row) throw new NotFound(`Machine ${id} not found`, { code: 'MACHINE_NOT_FOUND' });
    // Parent machines must not be retired; checkRef wants 'active' for "usable".
    const usable = !['retired', 'disposed'].includes(row.status);
    return {
      id: row.id,
      siteId: row.siteId,
      status: usable ? 'active' : row.status,
      label: 'machine',
    };
  }

  async lifecycleFacts(id: string): Promise<RefFacts> {
    const [row] = await this.db
      .select({
        id: machineTable.id,
        siteId: machineTable.siteId,
        status: machineTable.lifecycleStatus,
      })
      .from(machineTable)
      .where(eq(machineTable.id, id))
      .limit(1);
    if (!row) throw new NotFound(`Machine ${id} not found`, { code: 'MACHINE_NOT_FOUND' });
    return { ...row, label: 'machine' };
  }

  async exists(column: 'machineCode' | 'assetNumber', value: string, exceptId?: string) {
    const rows = await this.db
      .select({ id: machineTable.id })
      .from(machineTable)
      .where(
        and(eq(machineTable[column], value), exceptId ? ne(machineTable.id, exceptId) : undefined),
      )
      .limit(1);
    return rows.length > 0;
  }

  async serialExists(manufacturerId: string | null, serial: string, exceptId?: string) {
    const rows = await this.db
      .select({ id: machineTable.id })
      .from(machineTable)
      .where(
        and(
          eq(machineTable.serialNumber, serial),
          manufacturerId
            ? eq(machineTable.manufacturerId, manufacturerId)
            : isNull(machineTable.manufacturerId),
          exceptId ? ne(machineTable.id, exceptId) : undefined,
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async activeWorkstations(machineId: string) {
    const rows = await this.db
      .select({
        workstationId: assignmentTable.workstationId,
        assignmentType: assignmentTable.assignmentType,
      })
      .from(assignmentTable)
      .where(and(eq(assignmentTable.machineId, machineId), isNull(assignmentTable.effectiveTo)))
      .orderBy(asc(assignmentTable.effectiveFrom));
    return rows;
  }

  filters(options: Omit<MachineListOptions, 'limit'>): SQL[] {
    const f: SQL[] = [];
    if (options.after) f.push(gt(machineTable.id, options.after));
    if (options.ids)
      f.push(
        inArray(
          machineTable.id,
          options.ids.length ? options.ids : ['00000000-0000-0000-0000-000000000000'],
        ),
      );
    if (options.siteId) f.push(eq(machineTable.siteId, options.siteId));
    if (options.categoryId) f.push(eq(machineTable.categoryId, options.categoryId));
    if (options.lifecycleStatus) {
      f.push(eq(machineTable.lifecycleStatus, options.lifecycleStatus as any));
    } else if (!options.includeRetired) {
      f.push(
        inArray(machineTable.lifecycleStatus, [
          'registered',
          'commissioning',
          'active',
          'temporarily_decommissioned',
        ]),
      );
    }
    if (options.operationalStatus) {
      f.push(eq(machineTable.operationalStatus, options.operationalStatus as any));
    }
    if (options.locationIds) {
      f.push(
        inArray(
          machineTable.locationId,
          options.locationIds.length
            ? options.locationIds
            : ['00000000-0000-0000-0000-000000000000'],
        ),
      );
    }
    if (options.workCenterId) f.push(eq(machineTable.workCenterId, options.workCenterId));
    if (options.productionLineId)
      f.push(eq(machineTable.productionLineId, options.productionLineId));
    const q = options.q?.trim();
    if (q) {
      const p = `%${escapeLike(q)}%`;
      f.push(
        or(
          ilike(machineTable.machineCode, p),
          ilike(machineTable.name, p),
          ilike(machineTable.assetNumber, p),
          ilike(machineTable.serialNumber, p),
        )!,
      );
    }
    return f;
  }

  async list(options: MachineListOptions): Promise<Machine[]> {
    const rows = await this.db
      .select()
      .from(machineTable)
      .where(and(...this.filters(options)))
      .orderBy(asc(machineTable.id))
      .limit(options.limit);
    return rows.map((r) => Machine.rehydrate(r));
  }

  /** Persist master data and the cached status (status columns never bump the version). */
  async save(m: Machine): Promise<void> {
    await persist(
      this.db,
      machineTable,
      m,
      { ...audited(m), siteId: m.siteId, machineCode: m.machineCode },
      {
        assetNumber: m.assetNumber,
        name: m.name,
        description: m.description,
        categoryId: m.categoryId,
        manufacturerId: m.manufacturerId,
        model: m.model,
        serialNumber: m.serialNumber,
        yearBuilt: m.yearBuilt,
        ownershipType: m.ownershipType,
        ownerName: m.ownerName,
        purchaseDate: m.purchaseDate,
        installationDate: m.installationDate,
        commissioningDate: m.commissioningDate,
        warrantyStartDate: m.warrantyStartDate,
        warrantyEndDate: m.warrantyEndDate,
        criticality: m.criticality,
        parentMachineId: m.parentMachineId,
        locationId: m.locationId,
        workCenterId: m.workCenterId,
        productionLineId: m.productionLineId,
        departmentId: m.departmentId,
        lifecycleStatus: m.lifecycleStatus,
        operationalStatus: m.operationalStatus,
        statusSince: m.statusSince,
        statusSource: m.statusSource,
        statusReasonCodeId: m.statusReasonCodeId,
        statusReason: m.statusReason,
        statusMode: m.statusMode,
        notes: m.notes,
        updatedAt: m.updatedAt,
        updatedBy: m.updatedBy,
      },
    );
  }

  /** Write only the cached status (the machine row is locked by the caller). */
  async saveStatus(m: Machine): Promise<void> {
    await this.db
      .update(machineTable)
      .set({
        operationalStatus: m.operationalStatus,
        statusSince: m.statusSince,
        statusSource: m.statusSource,
        statusReasonCodeId: m.statusReasonCodeId,
        statusReason: m.statusReason,
      })
      .where(eq(machineTable.id, m.id));
  }
}

// -- availability periods --------------------------------------------------------------------------
export class AvailabilityPeriodRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<AvailabilityPeriod> {
    const row = await getRow<typeof availabilityPeriodTable.$inferSelect>(
      this.db.select().from(availabilityPeriodTable).where(eq(availabilityPeriodTable.id, id)),
      forUpdate,
      () => new NotFound(`Availability period ${id} not found`, { code: 'PERIOD_NOT_FOUND' }),
    );
    return AvailabilityPeriod.rehydrate(row);
  }

  async inWindow(machineIds: string[], from: Date, to: Date, activeOnly = false) {
    if (machineIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(availabilityPeriodTable)
      .where(
        and(
          inArray(availabilityPeriodTable.machineId, machineIds),
          sql`${availabilityPeriodTable.startAt} < ${to.toISOString()}`,
          sql`${availabilityPeriodTable.endAt} > ${from.toISOString()}`,
          activeOnly ? eq(availabilityPeriodTable.status, 'active') : undefined,
        ),
      )
      .orderBy(asc(availabilityPeriodTable.startAt));
    return rows.map((r) => AvailabilityPeriod.rehydrate(r));
  }

  async futureBlocking(machineId: string, now: Date): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(availabilityPeriodTable)
      .where(
        and(
          eq(availabilityPeriodTable.machineId, machineId),
          eq(availabilityPeriodTable.status, 'active'),
          inArray(availabilityPeriodTable.availabilityType, ['reserved', 'planned_maintenance']),
          sql`${availabilityPeriodTable.endAt} > ${now.toISOString()}`,
        ),
      );
    return Number(row?.n ?? 0);
  }

  async save(p: AvailabilityPeriod): Promise<void> {
    await persist(
      this.db,
      availabilityPeriodTable,
      p,
      {
        ...audited(p),
        siteId: p.siteId,
        machineId: p.machineId,
        availabilityType: p.availabilityType,
        sourceType: p.sourceType,
        sourceReference: p.sourceReference,
      },
      {
        startAt: p.startAt,
        endAt: p.endAt,
        reason: p.reason,
        status: p.status,
        cancelledReason: p.cancelledReason,
        updatedAt: p.updatedAt,
        updatedBy: p.updatedBy,
      },
    );
  }
}

// -- meters ----------------------------------------------------------------------------------------
export class MeterRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<Meter> {
    const row = await getRow<typeof meterTable.$inferSelect>(
      this.db.select().from(meterTable).where(eq(meterTable.id, id)),
      forUpdate,
      () => new NotFound(`Meter ${id} not found`, { code: 'METER_NOT_FOUND' }),
    );
    return Meter.rehydrate(row);
  }

  async forMachine(machineId: string): Promise<Meter[]> {
    const rows = await this.db
      .select()
      .from(meterTable)
      .where(eq(meterTable.machineId, machineId))
      .orderBy(asc(meterTable.code));
    return rows.map((r) => Meter.rehydrate(r));
  }

  async bySensor(sensorIds: string[]): Promise<Meter[]> {
    if (sensorIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(meterTable)
      .where(and(inArray(meterTable.sensorId, sensorIds), eq(meterTable.status, 'active')))
      .orderBy(asc(meterTable.id))
      .for('update');
    return rows.map((r) => Meter.rehydrate(r));
  }

  async codeExists(machineId: string, code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: meterTable.id })
      .from(meterTable)
      .where(and(eq(meterTable.machineId, machineId), eq(meterTable.code, code)))
      .limit(1);
    return rows.length > 0;
  }

  async save(m: Meter): Promise<void> {
    await persist(
      this.db,
      meterTable,
      m,
      {
        ...audited(m),
        siteId: m.siteId,
        machineId: m.machineId,
        code: m.code,
        meterType: m.meterType,
        unit: m.unit,
      },
      {
        name: m.name,
        source: m.source,
        sensorId: m.sensorId,
        maxRatePerHour: m.maxRatePerHour,
        lifetimeOffset: m.lifetimeOffset,
        currentValue: m.currentValue,
        currentLifetimeValue: m.currentLifetimeValue,
        currentReadingAt: m.currentReadingAt,
        status: m.status,
        updatedAt: m.updatedAt,
        updatedBy: m.updatedBy,
      },
    );
  }
}

// -- sensors ---------------------------------------------------------------------------------------
export interface SensorListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  machineId?: string;
  integrationId?: string;
  status?: string;
  measurementType?: string;
  q?: string;
}

export class SensorRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<Sensor> {
    const row = await getRow<typeof sensorTable.$inferSelect>(
      this.db.select().from(sensorTable).where(eq(sensorTable.id, id)),
      forUpdate,
      () => new NotFound(`Sensor ${id} not found`, { code: 'SENSOR_NOT_FOUND' }),
    );
    return Sensor.rehydrate(row);
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: sensorTable.id })
      .from(sensorTable)
      .where(eq(sensorTable.sensorCode, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(options: SensorListOptions): Promise<Sensor[]> {
    const f: SQL[] = [];
    if (options.after) f.push(gt(sensorTable.id, options.after));
    if (options.siteId) f.push(eq(sensorTable.siteId, options.siteId));
    if (options.machineId) f.push(eq(sensorTable.machineId, options.machineId));
    if (options.integrationId) f.push(eq(sensorTable.integrationId, options.integrationId));
    if (options.status) f.push(eq(sensorTable.status, options.status as any));
    if (options.measurementType) {
      f.push(eq(sensorTable.measurementType, options.measurementType as any));
    }
    const q = options.q?.trim();
    if (q) {
      const p = `%${escapeLike(q)}%`;
      f.push(
        or(
          ilike(sensorTable.sensorCode, p),
          ilike(sensorTable.name, p),
          ilike(sensorTable.externalId, p),
        )!,
      );
    }
    const rows = await this.db
      .select()
      .from(sensorTable)
      .where(and(...f))
      .orderBy(asc(sensorTable.id))
      .limit(options.limit);
    return rows.map((r) => Sensor.rehydrate(r));
  }

  async installedCount(machineId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(sensorTable)
      .where(and(eq(sensorTable.machineId, machineId), ne(sensorTable.status, 'retired')));
    return Number(row?.n ?? 0);
  }

  /** Sensors of an integration matched by code or external id, locked in id order. */
  async forIngestion(integrationId: string, keys: string[]): Promise<Sensor[]> {
    if (keys.length === 0) return [];
    const upper = keys.map((k) => k.toUpperCase());
    const rows = await this.db
      .select()
      .from(sensorTable)
      .where(
        and(
          eq(sensorTable.integrationId, integrationId),
          or(inArray(sensorTable.externalId, keys), inArray(sensorTable.sensorCode, upper)),
        ),
      )
      .orderBy(asc(sensorTable.id))
      .for('update');
    return rows.map((r) => Sensor.rehydrate(r));
  }

  async save(s: Sensor): Promise<void> {
    await persist(
      this.db,
      sensorTable,
      s,
      {
        ...audited(s),
        siteId: s.siteId,
        sensorCode: s.sensorCode,
        measurementType: s.measurementType,
        unit: s.unit,
      },
      {
        machineId: s.machineId,
        integrationId: s.integrationId,
        externalId: s.externalId,
        name: s.name,
        sensorType: s.sensorType,
        manufacturerId: s.manufacturerId,
        model: s.model,
        serialNumber: s.serialNumber,
        installationDate: s.installationDate,
        installedAt: s.installedAt,
        samplingIntervalSeconds: s.samplingIntervalSeconds,
        staleAfterSeconds: s.staleAfterSeconds,
        status: s.status,
        connectivity: s.connectivity,
        healthStatus: s.healthStatus,
        updatedAt: s.updatedAt,
        updatedBy: s.updatedBy,
      },
    );
  }

  /** Telemetry state (no version bump: high-frequency, not master data). */
  async saveTelemetry(s: Sensor): Promise<void> {
    await this.db
      .update(sensorTable)
      .set({
        connectivity: s.connectivity,
        healthStatus: s.healthStatus,
        lastSeenAt: s.lastSeenAt,
        lastRecordedAt: s.lastRecordedAt,
        lastNumericValue: s.lastNumericValue,
        lastTextValue: s.lastTextValue,
        lastQuality: s.lastQuality,
      })
      .where(eq(sensorTable.id, s.id));
  }
}

export class ThresholdRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<Threshold> {
    const row = await getRow<typeof thresholdTable.$inferSelect>(
      this.db.select().from(thresholdTable).where(eq(thresholdTable.id, id)),
      forUpdate,
      () => new NotFound(`Threshold ${id} not found`, { code: 'THRESHOLD_NOT_FOUND' }),
    );
    return Threshold.rehydrate(row);
  }

  async forSensors(sensorIds: string[], activeOnly = false): Promise<Threshold[]> {
    if (sensorIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(thresholdTable)
      .where(
        and(
          inArray(thresholdTable.sensorId, sensorIds),
          activeOnly ? eq(thresholdTable.status, 'active') : undefined,
        ),
      )
      .orderBy(asc(thresholdTable.id));
    return rows.map((r) => Threshold.rehydrate(r));
  }

  async save(t: Threshold): Promise<void> {
    await persist(
      this.db,
      thresholdTable,
      t,
      {
        ...audited(t),
        siteId: t.siteId,
        sensorId: t.sensorId,
        thresholdType: t.thresholdType,
        severity: t.severity,
      },
      { value: t.value, status: t.status, updatedAt: t.updatedAt, updatedBy: t.updatedBy },
    );
  }
}

export class IntegrationRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, forUpdate = false): Promise<Integration> {
    const row = await getRow<typeof integrationTable.$inferSelect>(
      this.db.select().from(integrationTable).where(eq(integrationTable.id, id)),
      forUpdate,
      () => new NotFound(`Integration ${id} not found`, { code: 'INTEGRATION_NOT_FOUND' }),
    );
    return Integration.rehydrate(row);
  }

  async facts(id: string): Promise<RefFacts> {
    const i = await this.get(id);
    return { id: i.id, siteId: i.siteId, status: i.status, label: 'integration' };
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: integrationTable.id })
      .from(integrationTable)
      .where(eq(integrationTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(siteId?: string): Promise<Integration[]> {
    const rows = await this.db
      .select()
      .from(integrationTable)
      .where(siteId ? eq(integrationTable.siteId, siteId) : undefined)
      .orderBy(asc(integrationTable.code));
    return rows.map((r) => Integration.rehydrate(r));
  }

  async sensorCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: sensorTable.integrationId, n: count() })
      .from(sensorTable)
      .where(and(inArray(sensorTable.integrationId, ids), ne(sensorTable.status, 'retired')))
      .groupBy(sensorTable.integrationId);
    return new Map(rows.map((r) => [r.id!, Number(r.n)]));
  }

  async save(i: Integration): Promise<void> {
    await persist(
      this.db,
      integrationTable,
      i,
      { ...audited(i), siteId: i.siteId, code: i.code, integrationType: i.integrationType },
      {
        name: i.name,
        keyHash: i.keyHash,
        keyHint: i.keyHint,
        status: i.status,
        lastUsedAt: i.lastUsedAt,
        updatedAt: i.updatedAt,
        updatedBy: i.updatedBy,
      },
    );
  }

  async touchUsed(id: string, now: Date): Promise<void> {
    await this.db
      .update(integrationTable)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(integrationTable.id, id),
          or(
            isNull(integrationTable.lastUsedAt),
            sql`${integrationTable.lastUsedAt} < ${new Date(now.getTime() - 60_000).toISOString()}`,
          ),
        ),
      );
  }
}
