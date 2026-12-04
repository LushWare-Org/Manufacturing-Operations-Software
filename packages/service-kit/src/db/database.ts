/**
 * Connection pools and tenant-scoped transactions.
 *
 * Tenant isolation is defence in depth (docs/03 §3.5):
 * 1. Repositories only see the caller's tenant.
 * 2. PostgreSQL row-level security: every tenant-owned table has a policy on
 *    `tenant_id = current_setting('app.tenant_id')`. The API connects as the
 *    non-owner role `<svc>_app`, so the policy always applies.
 *
 * `app.tenant_id` is set *transaction-locally* (`set_config(..., true)`) at the
 * start of every transaction, so a pooled connection never leaks a tenant into
 * the next request. That also makes the scheme safe behind PgBouncer / Supabase
 * Supavisor in transaction mode. node-postgres sends unnamed statements by
 * default, which those poolers support.
 */
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { sslOptions, type DbSsl, type ServiceSettings } from '../settings';
import { platformTables, type PlatformTables } from './platform-tables';

export type Db = NodePgDatabase<Record<string, never>>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Anything that can run queries: the pool-backed db or an open transaction. */
export type Queryable = Db | Tx;

/**
 * Who a transaction acts for. Set transaction-locally as `app.tenant_id`,
 * `app.user_id` and `app.user_email`, which RLS policies read.
 */
export interface SessionScope {
  tenantId: string;
  userId?: string | null;
  email?: string | null;
  /**
   * Plants (sites) the transaction may see in plant-owned tables (restrictive
   * `site_scope` RLS policy, see `MigrationContext.enableSiteRls`). null or
   * undefined = every plant of the tenant (organization-wide grants, consumers, jobs).
   */
  siteIds?: readonly string[] | null;
}

/** Value of the `app.site_ids` session setting: '*' (all plants) or a uuid[] literal. */
export function siteIdsSetting(siteIds: readonly string[] | null | undefined): string {
  if (siteIds === null || siteIds === undefined) return '*';
  return `{${siteIds.join(',')}}`;
}

/**
 * Session scope for a principal acting with `permission`: the plants where it holds
 * that permission (every plant when it is granted organization-wide).
 */
export function principalScope(
  principal: {
    tenantId: string;
    id: string;
    email: string | null;
    sitesWith(permission: string): Set<string> | null;
  },
  permission?: string | null,
): SessionScope {
  const sites = permission ? principal.sitesWith(permission) : null;
  return {
    tenantId: principal.tenantId,
    userId: principal.id,
    email: principal.email,
    siteIds: sites === null ? null : [...sites].sort(),
  };
}

export interface DatabaseOptions {
  appUrl: string;
  systemUrl: string;
  platformSchema?: string;
  poolSize?: number;
  ssl?: DbSsl;
}

export function createPool(url: string, options: { max?: number; ssl?: DbSsl } = {}): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max: options.max ?? 5,
    ssl: options.ssl,
    application_name: 'mom',
  });
}

export class Database {
  readonly platform: PlatformTables;
  private readonly appPool: pg.Pool;
  private readonly systemPool: pg.Pool;
  private readonly appDb: Db;
  private readonly systemDb: Db;

  constructor(options: DatabaseOptions) {
    this.platform = platformTables(options.platformSchema ?? 'platform');
    const poolOptions = { max: options.poolSize ?? 5, ssl: options.ssl };
    this.appPool = createPool(options.appUrl, poolOptions);
    this.systemPool = createPool(options.systemUrl, poolOptions);
    this.appDb = drizzle(this.appPool);
    this.systemDb = drizzle(this.systemPool);
  }

  static fromSettings(settings: ServiceSettings): Database {
    return new Database({
      appUrl: settings.databaseUrl,
      systemUrl: settings.databaseSystemUrl,
      platformSchema: settings.databasePlatformSchema,
      poolSize: settings.databasePoolSize,
      ssl: sslOptions(settings),
    });
  }

  /**
   * Transaction bound to one tenant and (optionally) one user (RLS). Throwing
   * rolls back. A tenant of '' means "no organization" (user-level requests).
   */
  async tenantTx<T>(scope: string | SessionScope, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const s: SessionScope = typeof scope === 'string' ? { tenantId: scope } : scope;
    return this.appDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.tenant_id', ${s.tenantId}, true),
                   set_config('app.user_id', ${s.userId ?? ''}, true),
                   set_config('app.user_email', ${(s.email ?? '').toLowerCase()}, true),
                   set_config('app.site_ids', ${siteIdsSetting(s.siteIds)}, true)`,
      );
      return fn(tx);
    });
  }

  /** Transaction for a principal: its organization, user id and email. */
  async principalTx<T>(
    principal: { tenantId: string; id: string; email: string | null },
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.tenantTx(
      { tenantId: principal.tenantId, userId: principal.id, email: principal.email },
      fn,
    );
  }

  /** Cross-tenant transaction for workers (relay, jobs). Never use it to serve API requests. */
  async systemTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.systemDb.transaction(fn);
  }

  async ping(): Promise<void> {
    await this.appDb.execute(sql`SELECT 1`);
  }

  async close(): Promise<void> {
    await Promise.all([this.appPool.end(), this.systemPool.end()]);
  }
}

/** Find the PostgreSQL error (code, constraint) inside a Drizzle-wrapped error. */
export function pgError(
  error: unknown,
): { code?: string; constraint?: string; message: string } | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const candidate = current as {
      code?: unknown;
      constraint?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/.test(candidate.code)) {
      return {
        code: candidate.code,
        constraint: typeof candidate.constraint === 'string' ? candidate.constraint : undefined,
        message: String(candidate.message ?? ''),
      };
    }
    current = candidate.cause;
  }
  return null;
}
