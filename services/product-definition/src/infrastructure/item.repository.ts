/**
 * Item repository. Tenant isolation is enforced by RLS on the transaction, so no
 * tenant filter is needed here. Updates are guarded by the loaded version.
 */
import { and, asc, eq, gt, ilike, or, type SQL } from 'drizzle-orm';
import type { ItemStatus, ItemType } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Item } from '../domain/item';
import { itemTable } from './tables';

const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');

export class ItemRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Item> {
    const query = this.db.select().from(itemTable).where(eq(itemTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Item ${id} not found`, { code: 'ITEM_NOT_FOUND' });
    return Item.rehydrate(row);
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: itemTable.id })
      .from(itemTable)
      .where(eq(itemTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  /** Keyset page ordered by id (= creation order for UUIDv7). */
  async list(options: {
    after?: string | null;
    limit: number;
    itemType?: ItemType;
    status?: ItemStatus;
    q?: string;
  }): Promise<Item[]> {
    const filters: SQL[] = [];
    if (options.after) filters.push(gt(itemTable.id, options.after));
    if (options.itemType) filters.push(eq(itemTable.itemType, options.itemType));
    if (options.status) filters.push(eq(itemTable.status, options.status));
    const q = options.q?.trim();
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      filters.push(or(ilike(itemTable.code, pattern), ilike(itemTable.name, pattern))!);
    }
    const rows = await this.db
      .select()
      .from(itemTable)
      .where(and(...filters))
      .orderBy(asc(itemTable.id))
      .limit(options.limit);
    return rows.map((row) => Item.rehydrate(row));
  }

  async save(item: Item): Promise<void> {
    const values = {
      name: item.name,
      description: item.description,
      procurement: item.procurement,
      status: item.status,
      shelfLifeDays: item.shelfLifeDays,
      attributes: item.attributes,
      version: item.version,
      updatedAt: item.updatedAt,
    };
    if (item.isNew) {
      await this.db.insert(itemTable).values({
        ...values,
        id: item.id,
        tenantId: item.tenantId,
        code: item.code,
        itemType: item.itemType,
        baseUom: item.baseUom,
        tracking: item.tracking,
        createdAt: item.createdAt,
      });
    } else {
      const updated = await this.db
        .update(itemTable)
        .set(values)
        .where(and(eq(itemTable.id, item.id), eq(itemTable.version, item.persistedVersion)))
        .returning({ id: itemTable.id });
      if (updated.length === 0) {
        throw new VersionConflict('The record was modified concurrently; reload and retry');
      }
    }
    item.markPersisted();
  }
}
