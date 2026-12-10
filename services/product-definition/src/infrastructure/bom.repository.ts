/**
 * BOM repository: a revision is loaded and saved with its lines and alternatives.
 * Tenant isolation is enforced by RLS; header updates are version-guarded. Draft
 * lines are rewritten on save (the database refuses it for non-draft revisions).
 */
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
import type { DefinitionStatus } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Bom, type BomLineState } from '../domain/bom';
import { bomItemAlternativeTable, bomItemTable, bomTable } from './tables';

const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');
const norm = (value: string) => new Decimal(value).toFixed();

type BomRow = typeof bomTable.$inferSelect;

export interface DefinitionListOptions {
  after?: string | null;
  limit: number;
  itemId?: string;
  status?: DefinitionStatus;
  q?: string;
}

function rehydrate(row: BomRow, lines: BomLineState[]): Bom {
  return Bom.rehydrate({
    ...row,
    number: row.bomNumber,
    baseQuantity: norm(row.baseQuantity),
    lines,
  });
}

export class BomRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Bom> {
    const query = this.db.select().from(bomTable).where(eq(bomTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`BOM ${id} not found`, { code: 'BOM_NOT_FOUND' });
    return rehydrate(row, await this.lines(id));
  }

  private async lines(bomId: string): Promise<BomLineState[]> {
    const rows = await this.db
      .select()
      .from(bomItemTable)
      .where(eq(bomItemTable.bomId, bomId))
      .orderBy(asc(bomItemTable.lineNo));
    const alternatives = await this.db
      .select()
      .from(bomItemAlternativeTable)
      .where(eq(bomItemAlternativeTable.bomId, bomId))
      .orderBy(asc(bomItemAlternativeTable.priority), asc(bomItemAlternativeTable.id));
    return rows.map((r) => ({
      id: r.id,
      lineNo: r.lineNo,
      componentItemId: r.componentItemId,
      quantity: norm(r.quantity),
      uom: r.uom,
      baseUom: r.baseUom ?? r.uom,
      conversionFactor: norm(r.conversionFactor),
      scrapPercentage: norm(r.scrapPercentage),
      isOptional: r.isOptional,
      consumeAtOperation: r.consumeAtOperation,
      issueMethod: r.issueMethod,
      notes: r.notes,
      alternatives: alternatives
        .filter((a) => a.bomItemId === r.id)
        .map((a) => ({
          id: a.id,
          itemId: a.alternativeItemId,
          quantity: norm(a.quantity),
          uom: a.uom,
          baseUom: a.baseUom ?? a.uom,
          conversionFactor: norm(a.conversionFactor),
          priority: a.priority,
          notes: a.notes,
        })),
    }));
  }

  /** Headers only (lines not loaded); `lineCounts` gives their sizes. */
  async list(options: DefinitionListOptions): Promise<Bom[]> {
    const filters: SQL[] = [];
    if (options.after) filters.push(gt(bomTable.id, options.after));
    if (options.itemId) filters.push(eq(bomTable.itemId, options.itemId));
    if (options.status) filters.push(eq(bomTable.status, options.status));
    const q = options.q?.trim();
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      filters.push(or(ilike(bomTable.bomNumber, pattern), ilike(bomTable.name, pattern))!);
    }
    const rows = await this.db
      .select()
      .from(bomTable)
      .where(and(...filters))
      .orderBy(asc(bomTable.id))
      .limit(options.limit);
    return rows.map((r) => rehydrate(r, []));
  }

  async lineCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ id: bomItemTable.bomId, n: count() })
      .from(bomItemTable)
      .where(inArray(bomItemTable.bomId, ids))
      .groupBy(bomItemTable.bomId);
    return new Map(rows.map((r) => [r.id, Number(r.n)]));
  }

  /** All revisions of a BOM number, newest first (headers only). */
  async revisions(bomNumber: string): Promise<Bom[]> {
    const rows = await this.db
      .select()
      .from(bomTable)
      .where(eq(bomTable.bomNumber, bomNumber))
      .orderBy(desc(bomTable.revision));
    return rows.map((r) => rehydrate(r, []));
  }

  async numberExists(bomNumber: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: bomTable.id })
      .from(bomTable)
      .where(eq(bomTable.bomNumber, bomNumber))
      .limit(1);
    return rows.length > 0;
  }

  async maxRevision(bomNumber: string): Promise<number> {
    const [row] = await this.db
      .select({ max: sql<number>`coalesce(max(${bomTable.revision}), 0)::int` })
      .from(bomTable)
      .where(eq(bomTable.bomNumber, bomNumber));
    return Number(row?.max ?? 0);
  }

  async findActive(bomNumber: string, options: { forUpdate?: boolean } = {}): Promise<Bom | null> {
    const query = this.db
      .select()
      .from(bomTable)
      .where(and(eq(bomTable.bomNumber, bomNumber), eq(bomTable.status, 'active')))
      .limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? rehydrate(row, await this.lines(row.id)) : null;
  }

  /**
   * The BOM that makes `itemId` on `day` for plant `siteId`: active, effective,
   * plant-specific preferred over all-plants.
   */
  async effective(itemId: string, siteId: string | null, day: string): Promise<Bom | null> {
    const plant = siteId
      ? or(eq(bomTable.siteId, siteId), isNull(bomTable.siteId))!
      : isNull(bomTable.siteId);
    const [row] = await this.db
      .select()
      .from(bomTable)
      .where(
        and(
          eq(bomTable.itemId, itemId),
          eq(bomTable.status, 'active'),
          plant,
          sql`(${bomTable.effectiveFrom} IS NULL OR ${bomTable.effectiveFrom} <= ${day}::date)`,
          sql`(${bomTable.effectiveTo} IS NULL OR ${bomTable.effectiveTo} >= ${day}::date)`,
        ),
      )
      .orderBy(sql`${bomTable.siteId} NULLS LAST`, desc(bomTable.revision))
      .limit(1);
    return row ? rehydrate(row, await this.lines(row.id)) : null;
  }

  /** Items (of `itemIds`) that have a BOM in one of `statuses`. */
  async itemsWithBom(itemIds: string[], statuses: DefinitionStatus[]): Promise<Set<string>> {
    if (itemIds.length === 0) return new Set();
    const rows = await this.db
      .selectDistinct({ id: bomTable.itemId })
      .from(bomTable)
      .where(and(inArray(bomTable.itemId, itemIds), inArray(bomTable.status, statuses)));
    return new Set(rows.map((r) => r.id));
  }

  async save(bom: Bom): Promise<void> {
    const values = {
      itemId: bom.itemId,
      siteId: bom.siteId,
      name: bom.name,
      description: bom.description,
      bomType: bom.bomType,
      baseQuantity: bom.baseQuantity,
      status: bom.status,
      effectiveFrom: bom.effectiveFrom,
      effectiveTo: bom.effectiveTo,
      approvedAt: bom.approvedAt,
      approvedBy: bom.approvedBy,
      activatedAt: bom.activatedAt,
      activatedBy: bom.activatedBy,
      version: bom.version,
      updatedAt: bom.updatedAt,
      updatedBy: bom.updatedBy,
    };
    if (bom.isNew) {
      await this.db.insert(bomTable).values({
        ...values,
        id: bom.id,
        tenantId: bom.tenantId,
        bomNumber: bom.bomNumber,
        revision: bom.revision,
        createdAt: bom.createdAt,
        createdBy: bom.createdBy,
      });
    } else {
      const updated = await this.db
        .update(bomTable)
        .set(values)
        .where(and(eq(bomTable.id, bom.id), eq(bomTable.version, bom.persistedVersion)))
        .returning({ id: bomTable.id });
      if (updated.length === 0) {
        throw new VersionConflict('The record was modified concurrently; reload and retry');
      }
    }
    if (bom.linesDirty) await this.writeLines(bom);
    bom.linesDirty = false;
    bom.markPersisted();
  }

  private async writeLines(bom: Bom): Promise<void> {
    if (!bom.isNew) {
      await this.db
        .delete(bomItemAlternativeTable)
        .where(eq(bomItemAlternativeTable.bomId, bom.id));
      await this.db.delete(bomItemTable).where(eq(bomItemTable.bomId, bom.id));
    }
    if (bom.lines.length === 0) return;
    await this.db.insert(bomItemTable).values(
      bom.lines.map((l) => ({
        id: l.id,
        tenantId: bom.tenantId,
        bomId: bom.id,
        parentItemId: bom.itemId,
        lineNo: l.lineNo,
        componentItemId: l.componentItemId,
        quantity: l.quantity,
        uom: l.uom,
        baseUom: l.baseUom,
        conversionFactor: l.conversionFactor,
        scrapPercentage: l.scrapPercentage,
        isOptional: l.isOptional,
        consumeAtOperation: l.consumeAtOperation,
        issueMethod: l.issueMethod,
        notes: l.notes,
      })),
    );
    const alternatives = bom.lines.flatMap((l) =>
      l.alternatives.map((a) => ({
        id: a.id,
        tenantId: bom.tenantId,
        bomId: bom.id,
        bomItemId: l.id,
        alternativeItemId: a.itemId,
        quantity: a.quantity,
        uom: a.uom,
        baseUom: a.baseUom,
        conversionFactor: a.conversionFactor,
        priority: a.priority,
        notes: a.notes,
      })),
    );
    if (alternatives.length > 0) await this.db.insert(bomItemAlternativeTable).values(alternatives);
  }
}
