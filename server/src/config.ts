/**
 * Monolith configuration.
 *
 * Each microservice container reads the same variable names (MOM_DATABASE_URL, ...). In one
 * process those would collide, so the values that differ per service are namespaced with the
 * service's key (MOM_<KEY>_..., KEY = name upper-cased with "_": PRODUCT_DEFINITION, ...).
 * Every other MOM_* variable (MOM_KAFKA_BOOTSTRAP_SERVERS, MOM_AUTH_MODE, MOM_SUPABASE_URL,
 * MOM_DATABASE_SSL, ...) is shared and read by each service's own loadSettings as usual.
 *
 *   MOM_PORT                            the monolith's HTTP port (default 8000)
 *   MOM_DATABASE_HOST                   host:port of the local Postgres (default localhost:5433):
 *                                       mom_<svc> databases with <svc>_app/_system roles
 *   MOM_DATABASE_SHARED=true            services share one database (one Supabase project):
 *                                       platform schema defaults to <role_prefix>_platform
 *   MOM_<KEY>_DATABASE_URL              per service (override the local defaults)
 *   MOM_<KEY>_DATABASE_SYSTEM_URL
 *   MOM_<KEY>_DATABASE_OWNER_URL
 *   MOM_<KEY>_DATABASE_PLATFORM_SCHEMA
 *   MOM_<KEY>_DATABASE_POOL_SIZE        (else the shared MOM_DATABASE_POOL_SIZE)
 *   MOM_ACCESS_MODE                     default "remote": services ask organization for
 *                                       permissions over HTTP, at this server's own address
 *   MOM_PROCESSES=api,relay,...         run a subset (as each service's all.js)
 *   MOM_MIGRATE_ON_START=false          skip migrations
 *   MOM_<KEY>_<INTERVAL_ENV>            per-service maintenance interval, e.g.
 *                                       MOM_INVENTORY_MAINTENANCE_INTERVAL_SECONDS (else the
 *                                       service's usual variable, then its default)
 *   MOM_WEB_DIST                        optional: serve the built web app (apps/web/dist)
 */
import { localDbUrls, type MaintenanceJob, type ServiceSettings } from '@mom/service-kit';
import type { ServiceModule } from './services';

/** Global variables that would point all twelve services at the same place. */
const PER_SERVICE_ONLY = [
  'MOM_DATABASE_URL',
  'MOM_DATABASE_SYSTEM_URL',
  'MOM_DATABASE_OWNER_URL',
  'MOM_DATABASE_PLATFORM_SCHEMA',
  'MOM_SERVICE_NAME',
  'MOM_ACCESS_URL',
] as const;

export function envKey(service: string): string {
  return service.toUpperCase().replace(/-/g, '_');
}

export interface ServerConfig {
  port: number;
  /** Address the services use to reach organization's /api/v1/me/access through this server. */
  selfUrl: string;
  webDist?: string;
  migrateOnStart: boolean;
  processes?: string;
}

const nonEmpty = (v: string | undefined) => (v !== undefined && v.trim() !== '' ? v : undefined);

export function serverConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const offending = PER_SERVICE_ONLY.filter((name) => nonEmpty(env[name]));
  if (offending.length) {
    throw new Error(
      `${offending.join(', ')} cannot be set for the monolith: it would apply to every ` +
        `service. Use the per-service form, e.g. MOM_INVENTORY_${offending[0]!.slice(4)}.`,
    );
  }
  const port = Number(nonEmpty(env.MOM_PORT) ?? 8000);
  if (!Number.isInteger(port) || port <= 0)
    throw new Error(`MOM_PORT: invalid port "${env.MOM_PORT}"`);
  return {
    port,
    selfUrl: `http://127.0.0.1:${port}`,
    webDist: nonEmpty(env.MOM_WEB_DIST),
    migrateOnStart: (env.MOM_MIGRATE_ON_START ?? 'true') !== 'false',
    processes: nonEmpty(env.MOM_PROCESSES),
  };
}

/** One service's settings: its own defaults, the shared MOM_* environment, then its MOM_<KEY>_*. */
export function serviceSettings(
  service: ServiceModule,
  config: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): ServiceSettings {
  const key = envKey(service.name);
  const own = (name: string) => nonEmpty(env[`MOM_${key}_${name}`]);
  const local = localDbUrls(
    service.database,
    service.rolePrefix,
    nonEmpty(env.MOM_DATABASE_HOST) ?? 'localhost:5433',
  );
  const shared = ['1', 'true', 'yes'].includes((env.MOM_DATABASE_SHARED ?? '').toLowerCase());
  const platformSchema =
    own('DATABASE_PLATFORM_SCHEMA') ?? (shared ? `${service.rolePrefix}_platform` : undefined);
  const poolSize = own('DATABASE_POOL_SIZE');

  return service.settings({
    port: config.port,
    databaseUrl: own('DATABASE_URL') ?? local.databaseUrl,
    databaseSystemUrl: own('DATABASE_SYSTEM_URL') ?? local.databaseSystemUrl,
    databaseOwnerUrl: own('DATABASE_OWNER_URL') ?? local.databaseOwnerUrl,
    ...(platformSchema ? { databasePlatformSchema: platformSchema } : {}),
    ...(poolSize ? { databasePoolSize: poolSize } : {}),
    // As in docker-compose: every service but organization resolves permissions from
    // organization's memberships; organization is the source of truth itself.
    ...(service.name === 'organization'
      ? {}
      : { accessMode: (nonEmpty(env.MOM_ACCESS_MODE) ?? 'remote') as 'remote' | 'template' }),
    accessUrl: config.selfUrl,
  });
}

/**
 * The service's maintenance job, reading its interval from MOM_<KEY>_<intervalEnv> first so
 * services that share a variable name (MAINTENANCE_INTERVAL_SECONDS) can be tuned apart.
 */
export function maintenanceJob(
  service: ServiceModule,
  env: NodeJS.ProcessEnv = process.env,
): MaintenanceJob | undefined {
  const job = service.maintenance;
  if (!job) return undefined;
  const fallback = Number(nonEmpty(env[job.intervalEnv]) ?? job.defaultIntervalSeconds);
  return {
    ...job,
    intervalEnv: `MOM_${envKey(service.name)}_${job.intervalEnv}`,
    defaultIntervalSeconds: fallback,
  };
}
