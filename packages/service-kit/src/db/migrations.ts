/**
 * Forward-only, per-service SQL migrations with the platform conventions built in.
 *
 * Each service keeps an ordered list of migrations (`src/migrations/index.ts`).
 * The runner applies pending ones in order, each in its own transaction, under
 * an advisory lock (safe with several replicas starting at once), and records
 * them in `public.mom_schema_migrations_<service>`. Services sharing one
 * database (one Supabase project) therefore never collide.
 *
 * Role names are `<prefix>_app` (RLS enforced) and `<prefix>_system`
 * (relay/jobs). The system role sees all tenants through an explicit
 * `system_access` RLS policy, not BYPASSRLS. That works on managed Postgres
 * (Supabase), where the migration user is not a superuser, and it limits the
 * bypass to this service's tables. Roles are created NOLOGIN if missing;
 * environments set LOGIN and passwords out of band (infra/supabase/bootstrap.sql).
 */
import pg from 'pg';
import type { DbSsl } from '../settings';

export interface GrantSpec {
  /** The service's own schemas (besides the platform schema). */
  schemas: string[];
  /** Tables the app role may SELECT, INSERT and UPDATE. */
  mutable?: string[];
  /** Tables the app role may only SELECT. */
  readOnly?: string[];
  /** Ledgers: the app role may SELECT and INSERT, never UPDATE or DELETE. */
  appendOnly?: string[];
}

export interface MigrationContext {
  /** Platform schema name (`platform` or e.g. `organization_platform`). */
  readonly platform: string;
  readonly appRole: string;
  readonly systemRole: string;
  /** Run raw SQL (DDL). Use `$1`-style parameters for values. */
  exec(statement: string, values?: unknown[]): Promise<void>;
  ensureRoles(): Promise<void>;
  createPlatformTables(): Promise<void>;
  /** Tenant isolation for the app role + full access for this service's system role. */
  enableTenantRls(table: string, column?: string): Promise<void>;
  /**
   * Plant scope for the app role: a RESTRICTIVE policy (ANDed with tenant isolation)
   * that admits only rows whose `column` is in the session's `app.site_ids`, or every
   * row when it is '*'. Unset or empty means no plant rows (fails closed).
   */
  enableSiteRls(table: string, column?: string): Promise<void>;
  grantServiceRoles(spec: GrantSpec): Promise<void>;
  /**
   * Audit records v2: resource type/id and field-level changes (Platform Core).
   * Every service applies it once, in its own migration.
   */
  extendAuditRecord(): Promise<void>;
}

export interface Migration {
  /** Sortable id, e.g. "0001_initial". Never rename an applied migration. */
  id: string;
  up(m: MigrationContext): Promise<void>;
}

export interface MigrateOptions {
  ownerUrl: string;
  /** Service name, used for the history table, e.g. "organization". */
  service: string;
  rolePrefix: string;
  platformSchema?: string;
  ssl?: DbSsl;
  migrations: Migration[];
  log?: (message: string) => void;
}

export const TENANT_PREDICATE =
  "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid";

/** Plant scope: '*' = all plants, otherwise a uuid[] literal; unset/'' = none. */
export const SITE_PREDICATE =
  "(current_setting('app.site_ids', true) = '*' OR %COLUMN% = ANY (COALESCE(NULLIF(NULLIF(current_setting('app.site_ids', true), ''), '*'), '{}')::uuid[]))";

const IDENT = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`unsafe SQL identifier: ${name}`);
  return name;
}

function context(client: pg.ClientBase, platform: string, rolePrefix: string): MigrationContext {
  const schema = ident(platform);
  const app = ident(`${rolePrefix}_app`);
  const system = ident(`${rolePrefix}_system`);
  const exec = async (statement: string, values?: unknown[]) => {
    await client.query(statement, values);
  };
  const platformTables = [
    'outbox_event',
    'inbox_event',
    'audit_record',
    'state_transition_log',
    'idempotency_record',
  ].map((t) => `${schema}.${t}`);

  const ctx: MigrationContext = {
    platform: schema,
    appRole: app,
    systemRole: system,
    exec,

    async ensureRoles() {
      await exec(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${app}') THEN
            CREATE ROLE ${app} NOLOGIN;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${system}') THEN
            CREATE ROLE ${system} NOLOGIN;
          END IF;
        END $$;`);
    },

    async createPlatformTables() {
      await exec(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      await exec(`
        CREATE TABLE ${schema}.outbox_event (
          seq bigint GENERATED ALWAYS AS IDENTITY,
          id uuid NOT NULL,
          tenant_id uuid NOT NULL,
          site_id uuid,
          kind varchar(10) NOT NULL DEFAULT 'event',
          topic varchar(200) NOT NULL,
          type varchar(200) NOT NULL,
          source varchar(300) NOT NULL,
          subject varchar(300) NOT NULL,
          aggregate_type varchar(100) NOT NULL,
          aggregate_id uuid NOT NULL,
          aggregate_version integer NOT NULL,
          command_id uuid NOT NULL,
          correlation_id uuid NOT NULL,
          causation_id uuid NOT NULL,
          actor jsonb NOT NULL,
          data jsonb NOT NULL,
          occurred_at timestamptz NOT NULL,
          recorded_at timestamptz NOT NULL,
          dispatched_at timestamptz,
          attempts integer NOT NULL DEFAULT 0,
          last_error text,
          CONSTRAINT pk_outbox_event PRIMARY KEY (seq),
          CONSTRAINT uq_outbox_event_id UNIQUE (id)
        )`);
      await exec(
        `CREATE INDEX ix_outbox_event_pending ON ${schema}.outbox_event (seq) WHERE dispatched_at IS NULL`,
      );
      await exec(
        `CREATE INDEX ix_outbox_event_tenant_seq ON ${schema}.outbox_event (tenant_id, seq)`,
      );
      await exec(
        `CREATE INDEX ix_outbox_event_aggregate ON ${schema}.outbox_event (aggregate_id, seq)`,
      );
      await exec(`
        CREATE TABLE ${schema}.inbox_event (
          consumer varchar(100) NOT NULL,
          event_id uuid NOT NULL,
          tenant_id uuid NOT NULL,
          event_type varchar(200) NOT NULL,
          source_topic varchar(200) NOT NULL,
          processed_at timestamptz NOT NULL,
          CONSTRAINT pk_inbox_event PRIMARY KEY (consumer, event_id)
        )`);
      await exec(`
        CREATE TABLE ${schema}.audit_record (
          id uuid NOT NULL,
          tenant_id uuid NOT NULL,
          command_id uuid NOT NULL,
          command_type varchar(150) NOT NULL,
          status varchar(20) NOT NULL,
          actor jsonb NOT NULL,
          payload jsonb NOT NULL,
          result jsonb,
          error jsonb,
          reason text,
          correlation_id uuid NOT NULL,
          idempotency_key varchar(200),
          client jsonb,
          recorded_at timestamptz NOT NULL,
          CONSTRAINT pk_audit_record PRIMARY KEY (id)
        )`);
      await exec(
        `CREATE INDEX ix_audit_record_tenant_recorded ON ${schema}.audit_record (tenant_id, recorded_at)`,
      );
      await exec(`CREATE INDEX ix_audit_record_command ON ${schema}.audit_record (command_id)`);
      await exec(`
        CREATE TABLE ${schema}.state_transition_log (
          id uuid NOT NULL,
          tenant_id uuid NOT NULL,
          entity_type varchar(100) NOT NULL,
          entity_id uuid NOT NULL,
          action varchar(100) NOT NULL,
          from_state varchar(50),
          to_state varchar(50) NOT NULL,
          reason text,
          command_id uuid NOT NULL,
          actor_id uuid NOT NULL,
          occurred_at timestamptz NOT NULL,
          CONSTRAINT pk_state_transition_log PRIMARY KEY (id)
        )`);
      await exec(
        `CREATE INDEX ix_state_transition_log_entity ON ${schema}.state_transition_log (entity_id, occurred_at)`,
      );
      await exec(`
        CREATE TABLE ${schema}.idempotency_record (
          tenant_id uuid NOT NULL,
          principal_id uuid NOT NULL,
          key varchar(200) NOT NULL,
          command_type varchar(150) NOT NULL,
          request_hash varchar(64) NOT NULL,
          command_id uuid NOT NULL,
          status_code integer NOT NULL,
          response jsonb NOT NULL,
          created_at timestamptz NOT NULL,
          expires_at timestamptz NOT NULL,
          CONSTRAINT pk_idempotency_record PRIMARY KEY (tenant_id, principal_id, key)
        )`);
      for (const table of platformTables) await ctx.enableTenantRls(table);
    },

    async enableTenantRls(table, column = 'tenant_id') {
      const t = ident(table);
      const predicate = TENANT_PREDICATE.replace('tenant_id', ident(column));
      await exec(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
      await exec(
        `CREATE POLICY tenant_isolation ON ${t} USING (${predicate}) WITH CHECK (${predicate})`,
      );
      await exec(`CREATE POLICY system_access ON ${t} TO ${system} USING (true) WITH CHECK (true)`);
    },

    async enableSiteRls(table, column = 'site_id') {
      const t = ident(table);
      const predicate = SITE_PREDICATE.replace('%COLUMN%', ident(column));
      await exec(
        `CREATE POLICY site_scope ON ${t} AS RESTRICTIVE TO ${app} USING (${predicate}) WITH CHECK (${predicate})`,
      );
    },

    async grantServiceRoles(spec) {
      const schemas = [schema, ...spec.schemas.map(ident)].join(', ');
      const list = (tables: string[]) => tables.map(ident).join(', ');
      await exec(`GRANT USAGE ON SCHEMA ${schemas} TO ${app}, ${system}`);
      if (spec.mutable?.length) {
        await exec(`GRANT SELECT, INSERT, UPDATE ON ${list(spec.mutable)} TO ${app}`);
      }
      if (spec.readOnly?.length) {
        await exec(`GRANT SELECT ON ${list(spec.readOnly)} TO ${app}`);
      }
      await exec(
        `GRANT SELECT, INSERT ON ${list([...platformTables, ...(spec.appendOnly ?? [])])} TO ${app}`,
      );
      await exec(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schemas} TO ${system}`);
      await exec(
        `GRANT UPDATE (dispatched_at, attempts, last_error) ON ${schema}.outbox_event TO ${system}`,
      );
      await exec(`GRANT DELETE ON ${schema}.idempotency_record TO ${system}`);
    },

    async extendAuditRecord() {
      await exec(`
        ALTER TABLE ${schema}.audit_record
          ADD COLUMN IF NOT EXISTS resource_type varchar(100),
          ADD COLUMN IF NOT EXISTS resource_id uuid,
          ADD COLUMN IF NOT EXISTS changes jsonb`);
      await exec(
        `CREATE INDEX IF NOT EXISTS ix_audit_record_resource ON ${schema}.audit_record (tenant_id, resource_type, resource_id)`,
      );
    },
  };
  return ctx;
}

export function historyTable(service: string): string {
  return `public.mom_schema_migrations_${ident(service.replace(/-/g, '_'))}`;
}

/** Apply pending migrations. Returns the ids applied in this run. */
export async function migrate(options: MigrateOptions): Promise<string[]> {
  const log = options.log ?? (() => undefined);
  const ids = options.migrations.map((m) => m.id);
  if (new Set(ids).size !== ids.length) throw new Error('duplicate migration ids');
  if ([...ids].sort().join() !== ids.join())
    throw new Error('migrations must be listed in id order');

  const client = new pg.Client({
    connectionString: options.ownerUrl,
    ssl: options.ssl,
  });
  await client.connect();
  const history = historyTable(options.service);
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [history]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS ${history} (id varchar(200) PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = new Set(
      (await client.query<{ id: string }>(`SELECT id FROM ${history}`)).rows.map((r) => r.id),
    );
    const ctx = context(client, options.platformSchema ?? 'platform', options.rolePrefix);
    for (const migration of options.migrations) {
      if (done.has(migration.id)) continue;
      log(`applying ${options.service} ${migration.id}`);
      await client.query('BEGIN');
      try {
        await migration.up(ctx);
        await client.query(`INSERT INTO ${history} (id) VALUES ($1)`, [migration.id]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${migration.id} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
      applied.push(migration.id);
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [history]).catch(() => undefined);
    await client.end();
  }
  return applied;
}

/**
 * Drop everything a service's migrations created (tests and local resets only).
 * Roles are cluster-wide and shared with other databases, so they are kept.
 */
export async function dropServiceSchemas(options: {
  ownerUrl: string;
  service: string;
  schemas: string[];
}): Promise<void> {
  const client = new pg.Client({ connectionString: options.ownerUrl });
  await client.connect();
  try {
    for (const schema of options.schemas) {
      await client.query(`DROP SCHEMA IF EXISTS ${ident(schema)} CASCADE`);
    }
    await client.query(`DROP TABLE IF EXISTS ${historyTable(options.service)}`);
  } finally {
    await client.end();
  }
}
