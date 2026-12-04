/**
 * Repositories. Tenant isolation and permissions are enforced by RLS on the
 * transaction (the session carries organization, user and email), so queries
 * here need no tenant filter. Updates are guarded by the version loaded
 * (optimistic locking): a concurrent change makes the UPDATE match no row.
 */
import { and, asc, eq, ilike, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { DepartmentStatus, SiteStatus, SiteType } from '@mom/contracts';
import { NotFound, VersionConflict } from '@mom/kernel';
import { pgError, type Queryable } from '@mom/service-kit';
import { addressFromColumns, addressToColumns } from '../domain/common';
import { Department, type ParentFacts } from '../domain/department';
import { Organization } from '../domain/organization';
import { Site } from '../domain/site';
import { departmentTable, siteTable, tenantTable } from './tables';

function conflict(): VersionConflict {
  return new VersionConflict('The record was modified concurrently; reload and retry');
}

function likeEscape(q: string): string {
  return `%${q.trim().replace(/[%_\\]/g, '\\$&')}%`;
}

// -- organizations -----------------------------------------------------------------------------

type TenantRow = typeof tenantTable.$inferSelect;

function toOrganization(r: TenantRow): Organization {
  return Organization.rehydrate({
    id: r.id,
    code: r.code,
    status: r.status,
    name: r.name,
    legalName: r.legalName,
    industry: r.industry as Organization['profile']['industry'],
    companySize: r.companySize as Organization['profile']['companySize'],
    email: r.email,
    phone: r.phone,
    website: r.website,
    taxRegistrationNumber: r.taxRegistrationNumber,
    logoPath: r.logoPath,
    address: addressFromColumns(r),
    timeZone: r.timeZone,
    defaultCurrency: r.defaultCurrency,
    settings: r.settings,
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    createdBy: r.createdBy,
    updatedBy: r.updatedBy,
  });
}

export class OrganizationRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Organization> {
    const query = this.db.select().from(tenantTable).where(eq(tenantTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound('Organization not found', { code: 'ORGANIZATION_NOT_FOUND' });
    return toOrganization(row);
  }

  /** Owner connection only (provisioning): RLS hides other organizations from users. */
  async findByCode(code: string): Promise<Organization | null> {
    const [row] = await this.db
      .select()
      .from(tenantTable)
      .where(eq(tenantTable.code, Organization.normalizeCode(code)))
      .limit(1);
    return row ? toOrganization(row) : null;
  }

  private values(org: Organization) {
    const p = org.profile;
    return {
      name: p.name,
      status: org.status,
      legalName: p.legalName,
      industry: p.industry,
      companySize: p.companySize,
      email: p.email,
      phone: p.phone,
      website: p.website,
      taxRegistrationNumber: p.taxRegistrationNumber,
      logoPath: p.logoPath,
      ...addressToColumns(p.address),
      timeZone: p.timeZone,
      defaultCurrency: p.defaultCurrency,
      settings: p.settings,
      version: org.version,
      updatedAt: org.updatedAt,
      updatedBy: org.updatedBy,
    };
  }

  /**
   * Insert unless the code is taken. Returns false if taken.
   *
   * A plain INSERT, not ON CONFLICT DO NOTHING: with ON CONFLICT, PostgreSQL applies
   * the SELECT policy to the new row, which cannot pass before the organization
   * exists. No savepoint either: in_org_bootstrap() matches the row's xmin against the
   * top-level transaction id. A taken code aborts the transaction, which is fine
   * because the command fails with ORGANIZATION_CODE_EXISTS anyway.
   */
  async insert(org: Organization): Promise<boolean> {
    try {
      await this.db.insert(tenantTable).values({
        ...this.values(org),
        id: org.id,
        tenantId: org.id,
        code: org.code,
        createdAt: org.createdAt,
        createdBy: org.createdBy,
      });
    } catch (error) {
      const pg = pgError(error);
      if (pg?.code === '23505' && pg.constraint === 'uq_tenant_code') return false;
      throw error;
    }
    org.markPersisted();
    return true;
  }

  async save(org: Organization): Promise<void> {
    const updated = await this.db
      .update(tenantTable)
      .set(this.values(org))
      .where(and(eq(tenantTable.id, org.id), eq(tenantTable.version, org.persistedVersion)))
      .returning({ id: tenantTable.id });
    if (updated.length === 0) throw conflict();
    org.markPersisted();
  }
}

// -- sites -------------------------------------------------------------------------------------

type SiteRow = typeof siteTable.$inferSelect;

function toSite(r: SiteRow): Site {
  return Site.rehydrate({
    id: r.id,
    tenantId: r.tenantId,
    code: r.code,
    name: r.name,
    siteType: r.siteType,
    timeZone: r.timeZone,
    status: r.status,
    description: r.description,
    email: r.email,
    phone: r.phone,
    address: addressFromColumns(r),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    createdBy: r.createdBy,
    updatedBy: r.updatedBy,
  });
}

export interface SiteFilters {
  status?: SiteStatus;
  siteType?: SiteType;
  q?: string;
  /** null = all sites; otherwise only these ids. */
  only?: ReadonlySet<string> | null;
}

export class SiteRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Site> {
    const query = this.db.select().from(siteTable).where(eq(siteTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Site ${id} not found`, { code: 'SITE_NOT_FOUND' });
    return toSite(row);
  }

  async exists(id: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: siteTable.id })
      .from(siteTable)
      .where(eq(siteTable.id, id));
    return rows.length > 0;
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: siteTable.id })
      .from(siteTable)
      .where(eq(siteTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  async list(filters: SiteFilters = {}): Promise<Site[]> {
    const where: SQL[] = [];
    if (filters.status) where.push(eq(siteTable.status, filters.status));
    if (filters.siteType) where.push(eq(siteTable.siteType, filters.siteType));
    if (filters.q?.trim()) {
      where.push(
        or(
          ilike(siteTable.code, likeEscape(filters.q)),
          ilike(siteTable.name, likeEscape(filters.q)),
        )!,
      );
    }
    if (filters.only) {
      if (filters.only.size === 0) return [];
      where.push(inArray(siteTable.id, [...filters.only]));
    }
    const rows = await this.db
      .select()
      .from(siteTable)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(siteTable.code));
    return rows.map(toSite);
  }

  async save(site: Site): Promise<void> {
    const d = site.details;
    const values = {
      code: site.code,
      name: d.name,
      siteType: d.siteType,
      timeZone: d.timeZone,
      status: site.status,
      description: d.description,
      email: d.email,
      phone: d.phone,
      ...addressToColumns(d.address),
      version: site.version,
      updatedAt: site.updatedAt,
      updatedBy: site.updatedBy,
    };
    if (site.isNew) {
      await this.db.insert(siteTable).values({
        ...values,
        id: site.id,
        tenantId: site.tenantId,
        createdAt: site.createdAt,
        createdBy: site.createdBy,
      });
    } else {
      const updated = await this.db
        .update(siteTable)
        .set(values)
        .where(and(eq(siteTable.id, site.id), eq(siteTable.version, site.persistedVersion)))
        .returning({ id: siteTable.id });
      if (updated.length === 0) throw conflict();
    }
    site.markPersisted();
  }
}

// -- departments -------------------------------------------------------------------------------

type DepartmentRow = typeof departmentTable.$inferSelect;

function toDepartment(r: DepartmentRow): Department {
  return Department.rehydrate({ ...r });
}

export interface DepartmentFilters {
  siteId?: string | null;
  /** Only organization-wide departments. */
  organizationWide?: boolean;
  status?: DepartmentStatus;
  q?: string;
}

export class DepartmentRepository {
  constructor(private readonly db: Queryable) {}

  async get(id: string, options: { forUpdate?: boolean } = {}): Promise<Department> {
    const query = this.db.select().from(departmentTable).where(eq(departmentTable.id, id)).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFound(`Department ${id} not found`, { code: 'DEPARTMENT_NOT_FOUND' });
    return toDepartment(row);
  }

  async codeExists(code: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: departmentTable.id })
      .from(departmentTable)
      .where(eq(departmentTable.code, code))
      .limit(1);
    return rows.length > 0;
  }

  /** The parent and its ancestors, for the hierarchy rules. */
  async parentFacts(parentId: string): Promise<ParentFacts> {
    const rows = await this.db.execute<{
      id: string;
      site_id: string | null;
      status: string;
      depth: number;
    }>(sql`
      WITH RECURSIVE chain AS (
        SELECT id, parent_id, site_id, status, 0 AS depth
          FROM organization.department WHERE id = ${parentId}
        UNION ALL
        SELECT d.id, d.parent_id, d.site_id, d.status, c.depth + 1
          FROM organization.department d JOIN chain c ON d.id = c.parent_id
         WHERE c.depth < 20
      )
      SELECT id, site_id, status, depth FROM chain ORDER BY depth`);
    const [parent, ...ancestors] = rows.rows;
    if (!parent) {
      throw new NotFound('Parent department not found', { code: 'DEPARTMENT_NOT_FOUND' });
    }
    return {
      id: parent.id,
      siteId: parent.site_id,
      status: parent.status as DepartmentStatus,
      ancestorIds: ancestors.map((a) => a.id),
    };
  }

  async list(filters: DepartmentFilters = {}): Promise<Department[]> {
    const where: SQL[] = [];
    if (filters.organizationWide) where.push(isNull(departmentTable.siteId));
    else if (filters.siteId) where.push(eq(departmentTable.siteId, filters.siteId));
    if (filters.status) where.push(eq(departmentTable.status, filters.status));
    if (filters.q?.trim()) {
      where.push(
        or(
          ilike(departmentTable.code, likeEscape(filters.q)),
          ilike(departmentTable.name, likeEscape(filters.q)),
        )!,
      );
    }
    const rows = await this.db
      .select()
      .from(departmentTable)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(departmentTable.code));
    return rows.map(toDepartment);
  }

  async save(d: Department): Promise<void> {
    const values = {
      siteId: d.siteId,
      parentId: d.parentId,
      code: d.code,
      name: d.name,
      description: d.description,
      status: d.status,
      version: d.version,
      updatedAt: d.updatedAt,
      updatedBy: d.updatedBy,
    };
    if (d.isNew) {
      await this.db.insert(departmentTable).values({
        ...values,
        id: d.id,
        tenantId: d.tenantId,
        createdAt: d.createdAt,
        createdBy: d.createdBy,
      });
    } else {
      const updated = await this.db
        .update(departmentTable)
        .set(values)
        .where(and(eq(departmentTable.id, d.id), eq(departmentTable.version, d.persistedVersion)))
        .returning({ id: departmentTable.id });
      if (updated.length === 0) throw conflict();
    }
    d.markPersisted();
  }
}
