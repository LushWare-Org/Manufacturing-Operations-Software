/** Routing repository: a revision is loaded and saved with operations and dependencies. */
import Decimal from 'decimal.js';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Routing, type Dependency, type RoutingOperationState } from '../domain/routing';
import type { DefinitionListOptions } from './bom.repository';
import { routingDependencyTable, routingOperationTable, routingTable } from './tables';

const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');
const norm = (value: string) => new Decimal(value).toFixed();

type RoutingRow = typeof routingTable.$inferSelect;

function rehydrate(
  row: RoutingRow,
  operations: RoutingOperationState[],
  dependencies: Dependency[],
): Routing {
  return Routing.rehydrate({ ...row, number: row.routingNumber, operations, dependencies });
}

export class RoutingRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Routing> {
    const query = this.db.select().from(routingTable).where(eq(routingTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Routing ${id} not found`, { code: 'ROUTING_NOT_FOUND' });
    return this.load(row);
  }

  private async load(row: RoutingRow): Promise<Routing> {
    const operations = await this.db
      .select()
      .from(routingOperationTable)
      .where(eq(routingOperationTable.routingId, row.id))
      .orderBy(asc(routingOperationTable.sequence));
    const dependencies = await this.db
      .select()
      .from(routingDependencyTable)
      .where(eq(routingDependencyTable.routingId, row.id));
    return rehydrate(
      row,
      operations.map((o) => ({
        id: o.id,
        operationCode: o.operationCode,
        sequence: o.sequence,
        name: o.name,
        description: o.description,
        instructions: o.instructions,
        workCenterId: o.workCenterId,
        workstationId: o.workstationId,
        setupMinutes: norm(o.setupMinutes),
        runMinutesPerUnit: norm(o.runMinutesPerUnit),
        isMandatory: o.isMandatory,
        documentId: o.documentId,
      })),
      dependencies.map((d) => ({ predecessorId: d.predecessorId, successorId: d.successorId })),
    );
  }

  async list(options: DefinitionListOptions): Promise<Routing[]> {
    const filters: SQL[] = [];
    if (options.after) filters.push(gt(routingTable.id, options.after));
    if (options.itemId) filters.push(eq(routingTable.itemId, options.itemId));
    if (options.status) filters.push(eq(routingTable.status, options.status));
    const q = options.q?.trim();
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      filters.push(
        or(ilike(routingTable.routingNumber, pattern), ilike(routingTable.name, pattern))!,
      );
    }
    const rows = await this.db
      .select()
      .from(routingTable)
      .where(and(...filters))
      .orderBy(asc(routingTable.id))
      .limit(options.limit);
    return rows.map((r) => rehydrate(r, [], []));
  }

  async operationCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: routingOperationTable.routingId, n: count() })
      .from(routingOperationTable)
      .where(inArray(routingOperationTable.routingId, ids))
      .groupBy(routingOperationTable.routingId);
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }

  async revisions(routingNumber: string): Promise<Routing[]> {
    const rows = await this.db
      .select()
      .from(routingTable)
      .where(eq(routingTable.routingNumber, routingNumber))
      .orderBy(desc(routingTable.revision));
    return rows.map((r) => rehydrate(r, [], []));
  }

  async numberExists(routingNumber: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: routingTable.id })
      .from(routingTable)
      .where(eq(routingTable.routingNumber, routingNumber))
      .limit(1);
    return rows.length > 0;
  }

  async maxRevision(routingNumber: string): Promise<number> {
    const [row] = await this.db
      .select({ max: sql<number>`coalesce(max(${routingTable.revision}), 0)::int` })
      .from(routingTable)
      .where(eq(routingTable.routingNumber, routingNumber));
    return Number(row?.max ?? 0);
  }

  async findActive(
    routingNumber: string,
    options: { forUpdate?: boolean } = {},
  ): Promise<Routing | null> {
    const query = this.db
      .select()
      .from(routingTable)
      .where(and(eq(routingTable.routingNumber, routingNumber), eq(routingTable.status, 'active')))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? this.load(row) : null;
  }

  async effective(itemId: string, siteId: string | null, day: string): Promise<Routing | null> {
    const plant = siteId
      ? or(eq(routingTable.siteId, siteId), isNull(routingTable.siteId))!
      : isNull(routingTable.siteId);
    const [row] = await this.db
      .select()
      .from(routingTable)
      .where(
        and(
          eq(routingTable.itemId, itemId),
          eq(routingTable.status, 'active'),
          plant,
          sql`(${routingTable.effectiveFrom} IS NULL OR ${routingTable.effectiveFrom} <= ${day}::date)`,
          sql`(${routingTable.effectiveTo} IS NULL OR ${routingTable.effectiveTo} >= ${day}::date)`,
        ),
      )
      .orderBy(sql`${routingTable.siteId} NULLS LAST`, desc(routingTable.revision))
      .limit(1);
    return row ? this.load(row) : null;
  }

  async save(routing: Routing): Promise<void> {
    const values = {
      siteId: routing.siteId,
      name: routing.name,
      description: routing.description,
      sequencing: routing.sequencing,
      status: routing.status,
      effectiveFrom: routing.effectiveFrom,
      effectiveTo: routing.effectiveTo,
      approvedAt: routing.approvedAt,
      approvedBy: routing.approvedBy,
      activatedAt: routing.activatedAt,
      activatedBy: routing.activatedBy,
      version: routing.version,
      updatedAt: routing.updatedAt,
      updatedBy: routing.updatedBy,
    };
    if (routing.isNew) {
      await this.db.insert(routingTable).values({
        ...values,
        id: routing.id,
        tenantId: routing.tenantId,
        itemId: routing.itemId,
        routingNumber: routing.routingNumber,
        revision: routing.revision,
        createdAt: routing.createdAt,
        createdBy: routing.createdBy,
      });
    } else {
      const updated = await this.db
        .update(routingTable)
        .set(values)
        .where(
          and(eq(routingTable.id, routing.id), eq(routingTable.version, routing.persistedVersion)),
        )
        .returning({ id: routingTable.id });
      if (updated.length === 0) {
        throw new VersionConflict('The record was modified concurrently; reload and retry');
      }
    }
    if (routing.linesDirty) await this.writeLines(routing);
    routing.linesDirty = false;
    routing.markPersisted();
  }

  private async writeLines(routing: Routing): Promise<void> {
    if (!routing.isNew) {
      await this.db
        .delete(routingDependencyTable)
        .where(eq(routingDependencyTable.routingId, routing.id));
      await this.db
        .delete(routingOperationTable)
        .where(eq(routingOperationTable.routingId, routing.id));
    }
    if (routing.operations.length > 0) {
      await this.db.insert(routingOperationTable).values(
        routing.operations.map((o) => ({
          id: o.id,
          tenantId: routing.tenantId,
          routingId: routing.id,
          operationCode: o.operationCode,
          sequence: o.sequence,
          name: o.name,
          description: o.description,
          instructions: o.instructions,
          workCenterId: o.workCenterId,
          workstationId: o.workstationId,
          setupMinutes: o.setupMinutes,
          runMinutesPerUnit: o.runMinutesPerUnit,
          isMandatory: o.isMandatory,
          documentId: o.documentId,
        })),
      );
    }
    if (routing.dependencies.length > 0) {
      await this.db.insert(routingDependencyTable).values(
        routing.dependencies.map((d) => ({
          tenantId: routing.tenantId,
          routingId: routing.id,
          predecessorId: d.predecessorId,
          successorId: d.successorId,
        })),
      );
    }
  }
}
