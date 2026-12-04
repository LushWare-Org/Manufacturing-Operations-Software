/**
 * Repositories. Tenant and plant isolation are enforced by RLS on the transaction
 * (tenant_isolation + site_scope), so no tenant filter is needed here. Updates are
 * guarded by the loaded version (optimistic locking).
 */
import { and, asc, count, eq, gt, ilike, inArray, or, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { WorkstationAvailability } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { ProductionLine, WorkCenter, Workstation, type ParentFacts } from '../domain/resources';
import { productionLineTable, siteRefTable, workCenterTable, workstationTable } from './tables';

const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');
const conflict = () =>
  new VersionConflict('The record was modified concurrently; reload and retry');

export interface ListOptions {
  after?: string | null;
  limit: number;
  siteId?: string;
  status?: string;
  q?: string;
}

function commonFilters(
  table: { id: PgColumn; siteId: PgColumn; status: PgColumn; code: PgColumn; name: PgColumn },
  options: ListOptions,
): SQL[] {
  const filters: SQL[] = [];
  if (options.after) filters.push(gt(table.id, options.after));
  if (options.siteId) filters.push(eq(table.siteId, options.siteId));
  if (options.status) filters.push(eq(table.status, options.status));
  const q = options.q?.trim();
  if (q) {
    const pattern = `%${escapeLike(q)}%`;
    filters.push(or(ilike(table.code, pattern), ilike(table.name, pattern))!);
  }
  return filters;
}

export class SiteRefRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string): Promise<{ id: string; status: string; code: string } | null> {
    const [row] = await this.db
      .select({ id: siteRefTable.id, status: siteRefTable.status, code: siteRefTable.code })
      .from(siteRefTable)
      .where(eq(siteRefTable.id, id))
      .limit(1);
    return row ?? null;
  }
}

export class ProductionLineRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<ProductionLine> {
    const query = this.db
      .select()
      .from(productionLineTable)
      .where(eq(productionLineTable.id, id))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row)
      throw new NotFound(`Production line ${id} not found`, { code: 'PRODUCTION_LINE_NOT_FOUND' });
    return ProductionLine.rehydrate(row);
  }

  async facts(id: string): Promise<ParentFacts> {
    const line = await this.get(id);
    return { id: line.id, siteId: line.siteId, status: line.status };
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: productionLineTable.id })
      .from(productionLineTable)
      .where(eq(productionLineTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(options: ListOptions): Promise<ProductionLine[]> {
    const rows = await this.db
      .select()
      .from(productionLineTable)
      .where(and(...commonFilters(productionLineTable, options)))
      .orderBy(asc(productionLineTable.id))
      .limit(options.limit);
    return rows.map((r) => ProductionLine.rehydrate(r));
  }

  async save(line: ProductionLine): Promise<void> {
    const values = {
      name: line.name,
      description: line.description,
      status: line.status,
      version: line.version,
      updatedAt: line.updatedAt,
      updatedBy: line.updatedBy,
    };
    if (line.isNew) {
      await this.db.insert(productionLineTable).values({
        ...values,
        id: line.id,
        tenantId: line.tenantId,
        siteId: line.siteId,
        code: line.code,
        createdAt: line.createdAt,
        createdBy: line.createdBy,
      });
    } else {
      const updated = await this.db
        .update(productionLineTable)
        .set(values)
        .where(
          and(
            eq(productionLineTable.id, line.id),
            eq(productionLineTable.version, line.persistedVersion),
          ),
        )
        .returning({ id: productionLineTable.id });
      if (updated.length === 0) throw conflict();
    }
    line.markPersisted();
  }
}

export class WorkCenterRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<WorkCenter> {
    const query = this.db.select().from(workCenterTable).where(eq(workCenterTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Work center ${id} not found`, { code: 'WORK_CENTER_NOT_FOUND' });
    return WorkCenter.rehydrate(row);
  }

  async facts(id: string): Promise<ParentFacts> {
    const wc = await this.get(id);
    return { id: wc.id, siteId: wc.siteId, status: wc.status };
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: workCenterTable.id })
      .from(workCenterTable)
      .where(eq(workCenterTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(options: ListOptions): Promise<WorkCenter[]> {
    const rows = await this.db
      .select()
      .from(workCenterTable)
      .where(and(...commonFilters(workCenterTable, options)))
      .orderBy(asc(workCenterTable.id))
      .limit(options.limit);
    return rows.map((r) => WorkCenter.rehydrate(r));
  }

  /** Number of non-retired workstations per work center. */
  async workstationCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: workstationTable.workCenterId, n: count() })
      .from(workstationTable)
      .where(
        and(
          inArray(workstationTable.workCenterId, ids),
          inArray(workstationTable.status, ['active', 'inactive']),
        ),
      )
      .groupBy(workstationTable.workCenterId);
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }

  async activeWorkstationCount(id: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(workstationTable)
      .where(and(eq(workstationTable.workCenterId, id), eq(workstationTable.status, 'active')));
    return Number(row?.n ?? 0);
  }

  async save(wc: WorkCenter): Promise<void> {
    const values = {
      name: wc.name,
      description: wc.description,
      workCenterType: wc.workCenterType,
      capacityUnits: wc.capacityUnits,
      efficiencyPct: wc.efficiencyPct,
      status: wc.status,
      version: wc.version,
      updatedAt: wc.updatedAt,
      updatedBy: wc.updatedBy,
    };
    if (wc.isNew) {
      await this.db.insert(workCenterTable).values({
        ...values,
        id: wc.id,
        tenantId: wc.tenantId,
        siteId: wc.siteId,
        code: wc.code,
        createdAt: wc.createdAt,
        createdBy: wc.createdBy,
      });
    } else {
      const updated = await this.db
        .update(workCenterTable)
        .set(values)
        .where(and(eq(workCenterTable.id, wc.id), eq(workCenterTable.version, wc.persistedVersion)))
        .returning({ id: workCenterTable.id });
      if (updated.length === 0) throw conflict();
    }
    wc.markPersisted();
  }
}

export class WorkstationRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Workstation> {
    const query = this.db
      .select()
      .from(workstationTable)
      .where(eq(workstationTable.id, id))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Workstation ${id} not found`, { code: 'WORKSTATION_NOT_FOUND' });
    return Workstation.rehydrate(row);
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: workstationTable.id })
      .from(workstationTable)
      .where(eq(workstationTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(
    options: ListOptions & {
      workCenterId?: string;
      productionLineId?: string;
      availability?: WorkstationAvailability;
    },
  ): Promise<Workstation[]> {
    const filters = commonFilters(workstationTable, options);
    if (options.workCenterId) filters.push(eq(workstationTable.workCenterId, options.workCenterId));
    if (options.productionLineId) {
      filters.push(eq(workstationTable.productionLineId, options.productionLineId));
    }
    if (options.availability) filters.push(eq(workstationTable.availability, options.availability));
    const rows = await this.db
      .select()
      .from(workstationTable)
      .where(and(...filters))
      .orderBy(asc(workstationTable.id))
      .limit(options.limit);
    return rows.map((r) => Workstation.rehydrate(r));
  }

  async save(ws: Workstation): Promise<void> {
    const values = {
      workCenterId: ws.workCenterId,
      productionLineId: ws.productionLineId,
      name: ws.name,
      description: ws.description,
      workstationType: ws.workstationType,
      capacityUnits: ws.capacityUnits,
      status: ws.status,
      availability: ws.availability,
      availabilityReason: ws.availabilityReason,
      version: ws.version,
      updatedAt: ws.updatedAt,
      updatedBy: ws.updatedBy,
    };
    if (ws.isNew) {
      await this.db.insert(workstationTable).values({
        ...values,
        id: ws.id,
        tenantId: ws.tenantId,
        siteId: ws.siteId,
        code: ws.code,
        createdAt: ws.createdAt,
        createdBy: ws.createdBy,
      });
    } else {
      const updated = await this.db
        .update(workstationTable)
        .set(values)
        .where(
          and(eq(workstationTable.id, ws.id), eq(workstationTable.version, ws.persistedVersion)),
        )
        .returning({ id: workstationTable.id });
      if (updated.length === 0) throw conflict();
    }
    ws.markPersisted();
  }
}
