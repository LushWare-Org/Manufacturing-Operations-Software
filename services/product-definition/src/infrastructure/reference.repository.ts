/**
 * Lookups used by BOM/routing validation: items, plants, work-center and workstation
 * projections, and the recursive BOM structure queries (cycle check, where-used).
 */
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { DefinitionStatus, ItemStatus, ItemType, ProcurementType } from '@mom/contracts';
import type { UomConversionRow } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { LIVE_STATUSES } from '../domain/definition';
import {
  itemTable,
  siteRefTable,
  uomConversionRefTable,
  workCenterRefTable,
  workstationRefTable,
} from './tables';

export interface ItemFacts {
  id: string;
  code: string;
  name: string;
  baseUom: string;
  itemType: ItemType;
  procurement: ProcurementType;
  status: ItemStatus;
}

export interface WorkCenterFacts {
  id: string;
  siteId: string;
  code: string;
  name: string;
  status: string;
}

export interface WorkstationFacts extends WorkCenterFacts {
  workCenterId: string;
  availability: string;
}

/** Guard against corrupted data in recursive walks (cycles are prevented on write). */
export const MAX_DEPTH = 50;

export class ReferenceRepository {
  constructor(private readonly db: Queryable) {}

  async items(ids: readonly string[]): Promise<Map<string, ItemFacts>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({
        id: itemTable.id,
        code: itemTable.code,
        name: itemTable.name,
        baseUom: itemTable.baseUom,
        itemType: itemTable.itemType,
        procurement: itemTable.procurement,
        status: itemTable.status,
      })
      .from(itemTable)
      .where(inArray(itemTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  /** Active conversions (inventory's catalog) for these items and every item. */
  async conversions(itemIds: readonly string[]): Promise<UomConversionRow[]> {
    const rows = await this.db
      .select({
        item_id: uomConversionRefTable.itemId,
        from_uom: uomConversionRefTable.fromUom,
        to_uom: uomConversionRefTable.toUom,
        factor: uomConversionRefTable.factor,
      })
      .from(uomConversionRefTable)
      .where(
        and(
          eq(uomConversionRefTable.status, 'active'),
          itemIds.length > 0
            ? or(
                isNull(uomConversionRefTable.itemId),
                inArray(uomConversionRefTable.itemId, [...new Set(itemIds)]),
              )
            : isNull(uomConversionRefTable.itemId),
        ),
      );
    return rows;
  }

  async site(id: string): Promise<{ id: string; status: string } | null> {
    const [row] = await this.db
      .select({ id: siteRefTable.id, status: siteRefTable.status })
      .from(siteRefTable)
      .where(eq(siteRefTable.id, id))
      .limit(1);
    return row ?? null;
  }

  async workCenters(ids: readonly string[]): Promise<Map<string, WorkCenterFacts>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({
        id: workCenterRefTable.id,
        siteId: workCenterRefTable.siteId,
        code: workCenterRefTable.code,
        name: workCenterRefTable.name,
        status: workCenterRefTable.status,
      })
      .from(workCenterRefTable)
      .where(inArray(workCenterRefTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  async workstations(ids: readonly string[]): Promise<Map<string, WorkstationFacts>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({
        id: workstationRefTable.id,
        siteId: workstationRefTable.siteId,
        workCenterId: workstationRefTable.workCenterId,
        code: workstationRefTable.code,
        name: workstationRefTable.name,
        status: workstationRefTable.status,
        availability: workstationRefTable.availability,
      })
      .from(workstationRefTable)
      .where(inArray(workstationRefTable.id, [...new Set(ids)]));
    return new Map(rows.map((r) => [r.id, r]));
  }

  /**
   * Serialise BOM structure changes of one organization, so two concurrent edits
   * (A gets B, B gets A) cannot both pass the cycle check. Released at commit.
   */
  async lockBomStructure(tenantId: string): Promise<void> {
    await this.db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`bom-structure:${tenantId}`}))`,
    );
  }

  /**
   * Does `parentItemId` appear below `childItemId` in any live BOM (components and
   * alternatives)? Returns the item path child → … → parent, or null. BOM `exceptBomId`
   * (the revision being edited, whose lines are checked in memory) is ignored.
   */
  async pathToParent(
    childItemId: string,
    parentItemId: string,
    exceptBomId: string | null,
  ): Promise<string[] | null> {
    const statuses = sql.join(
      LIVE_STATUSES.map((s) => sql`${s}`),
      sql`, `,
    );
    const result = await this.db.execute<{ path: string[] }>(sql`
      WITH RECURSIVE edge AS (
        SELECT b.item_id AS parent, bi.component_item_id AS child
          FROM product_definition.bom b
          JOIN product_definition.bom_item bi ON bi.bom_id = b.id
         WHERE b.status IN (${statuses}) AND b.id IS DISTINCT FROM ${exceptBomId}::uuid
        UNION
        SELECT b.item_id, a.alternative_item_id
          FROM product_definition.bom b
          JOIN product_definition.bom_item_alternative a ON a.bom_id = b.id
         WHERE b.status IN (${statuses}) AND b.id IS DISTINCT FROM ${exceptBomId}::uuid
      ), walk (item_id, path) AS (
        SELECT ${childItemId}::uuid, ARRAY[${childItemId}::uuid]
        UNION ALL
        SELECT e.child, w.path || e.child
          FROM walk w JOIN edge e ON e.parent = w.item_id
         WHERE cardinality(w.path) <= ${MAX_DEPTH} AND NOT e.child = ANY (w.path)
      )
      SELECT path::text[] AS path FROM walk WHERE item_id = ${parentItemId}::uuid LIMIT 1`);
    const row = result.rows[0];
    if (!row) return null;
    return typeof row.path === 'string' ? parsePgArray(row.path) : row.path;
  }

  /** Every BOM line using `itemId`, then the BOMs using those parents, upwards. */
  async whereUsed(
    itemId: string,
    statuses: DefinitionStatus[],
  ): Promise<
    {
      level: number;
      bom_id: string;
      bom_number: string;
      revision: number;
      status: DefinitionStatus;
      parent_item_id: string;
      component_item_id: string;
      quantity: string;
      uom: string;
    }[]
  > {
    const list = sql.join(
      statuses.map((s) => sql`${s}`),
      sql`, `,
    );
    const result = await this.db.execute<{
      level: number;
      bom_id: string;
      bom_number: string;
      revision: number;
      status: DefinitionStatus;
      parent_item_id: string;
      component_item_id: string;
      quantity: string;
      uom: string;
    }>(sql`
      WITH RECURSIVE used AS (
        SELECT 1 AS level, b.id AS bom_id, b.bom_number, b.revision, b.status,
               b.item_id AS parent_item_id, bi.component_item_id, bi.quantity, bi.uom,
               ARRAY[bi.component_item_id, b.item_id] AS path
          FROM product_definition.bom_item bi
          JOIN product_definition.bom b ON b.id = bi.bom_id
         WHERE bi.component_item_id = ${itemId}::uuid AND b.status IN (${list})
        UNION ALL
        SELECT u.level + 1, b.id, b.bom_number, b.revision, b.status,
               b.item_id, bi.component_item_id, bi.quantity, bi.uom, u.path || b.item_id
          FROM used u
          JOIN product_definition.bom_item bi ON bi.component_item_id = u.parent_item_id
          JOIN product_definition.bom b ON b.id = bi.bom_id
         WHERE b.status IN (${list}) AND u.level < ${MAX_DEPTH} AND NOT b.item_id = ANY (u.path)
      )
      SELECT DISTINCT level, bom_id, bom_number, revision, status, parent_item_id,
             component_item_id, quantity::text AS quantity, uom
        FROM used ORDER BY level, bom_number, revision`);
    return result.rows.map((r) => ({ ...r, level: Number(r.level), revision: Number(r.revision) }));
  }
}

function parsePgArray(value: string): string[] {
  return value
    .replace(/^\{|\}$/g, '')
    .split(',')
    .filter(Boolean);
}
