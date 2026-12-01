/**
 * Repositories. Tenant isolation is enforced by RLS on the transaction, so no
 * tenant filter is needed here. Updates are guarded by the version loaded
 * (optimistic locking): a concurrent change makes the UPDATE match no row.
 */
import { and, asc, eq } from 'drizzle-orm';
import { NotFound, VersionConflict } from '@mom/kernel';
import type { Queryable } from '@mom/service-kit';
import { Site } from '../domain/site';
import { Tenant } from '../domain/tenant';
import { siteTable, tenantTable } from './tables';

type SiteRow = typeof siteTable.$inferSelect;

function toSite(row: SiteRow): Site {
  return Site.rehydrate({ ...row });
}

export class SiteRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Site> {
    const query = this.db.select().from(siteTable).where(eq(siteTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Site ${id} not found`, { code: 'SITE_NOT_FOUND' });
    return toSite(row);
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: siteTable.id })
      .from(siteTable)
      .where(eq(siteTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(): Promise<Site[]> {
    return (await this.db.select().from(siteTable).orderBy(asc(siteTable.code))).map(toSite);
  }

  async save(site: Site): Promise<void> {
    const values = {
      code: site.code,
      name: site.name,
      timeZone: site.timeZone,
      status: site.status,
      address: site.address,
      version: site.version,
      updatedAt: site.updatedAt,
    };
    if (site.isNew) {
      await this.db
        .insert(siteTable)
        .values({ ...values, id: site.id, tenantId: site.tenantId, createdAt: site.createdAt });
    } else {
      const updated = await this.db
        .update(siteTable)
        .set(values)
        .where(and(eq(siteTable.id, site.id), eq(siteTable.version, site.persistedVersion)))
        .returning({ id: siteTable.id });
      if (updated.length === 0) {
        throw new VersionConflict('The record was modified concurrently; reload and retry');
      }
    }
    site.markPersisted();
  }
}

export class TenantRepository {
  constructor(private readonly db: Queryable) {}

  async findByCode(code: string): Promise<Tenant | null> {
    const [row] = await this.db
      .select()
      .from(tenantTable)
      .where(eq(tenantTable.code, Tenant.normalizeCode(code)))
      .limit(1);
    return row ? Tenant.rehydrate(row) : null;
  }

  async insert(tenant: Tenant): Promise<void> {
    await this.db.insert(tenantTable).values({
      id: tenant.id,
      tenantId: tenant.tenantId,
      code: tenant.code,
      name: tenant.name,
      status: tenant.status,
      version: tenant.version,
      createdAt: tenant.createdAt,
    });
    tenant.markPersisted();
  }
}
