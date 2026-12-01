/**
 * Service configuration (environment variables prefixed `MOM_`).
 *
 * Each service runs in its own container with its own environment, so every
 * service reads the same variable names (`MOM_DATABASE_URL` ...). Services
 * pass only their local-development defaults.
 */
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes'].includes(v.toLowerCase())));

export const ServiceSettingsSchema = z
  .object({
    serviceName: z.string().min(1),
    environment: z.string().default('development'),
    port: z.coerce.number().int().default(8000),

    // Runtime role (<svc>_app): row-level security enforced. On Supabase use the
    // Supavisor *transaction* pooler (port 6543).
    databaseUrl: z.string().min(1),
    // Relay / cross-tenant jobs (<svc>_system): sees all tenants via an explicit RLS policy.
    databaseSystemUrl: z.string().min(1),
    // Schema owner: migrations and admin bootstrap only. On Supabase use the direct
    // connection or the *session* pooler (port 5432), never the transaction pooler.
    databaseOwnerUrl: z.string().min(1),
    // Keep "platform" when the service has its own database; set e.g.
    // "organization_platform" when services share one database (one Supabase project).
    databasePlatformSchema: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/)
      .default('platform'),
    databasePoolSize: z.coerce.number().int().min(1).default(5),
    // TLS to the database (always on for Supabase). Without a CA the connection is
    // encrypted but the server certificate is not verified.
    databaseSsl: bool.default(false),
    // Path to the server CA certificate (Supabase: Settings → Database → SSL). Enables
    // full verification (implies databaseSsl).
    databaseSslCa: z.string().optional(),

    kafkaBootstrapServers: z.string().default('localhost:19092'),

    authMode: z.enum(['dev', 'oidc']).default('dev'),
    oidcIssuer: z.string().optional(),
    oidcAudience: z.string().default('mom-api'),
    oidcTenantClaim: z.string().default('tenant_id'),
  })
  .superRefine((s, ctx) => {
    if (s.environment === 'production' && s.authMode === 'dev') {
      ctx.addIssue({ code: 'custom', message: 'Dev auth is not allowed in production' });
    }
    if (s.authMode === 'oidc' && !s.oidcIssuer) {
      ctx.addIssue({ code: 'custom', message: 'MOM_OIDC_ISSUER is required for OIDC auth' });
    }
  });

export type ServiceSettings = z.output<typeof ServiceSettingsSchema>;
export type ServiceSettingsInput = z.input<typeof ServiceSettingsSchema>;

const ENV_KEYS: Record<keyof ServiceSettingsInput, string> = {
  serviceName: 'MOM_SERVICE_NAME',
  environment: 'MOM_ENVIRONMENT',
  port: 'MOM_PORT',
  databaseUrl: 'MOM_DATABASE_URL',
  databaseSystemUrl: 'MOM_DATABASE_SYSTEM_URL',
  databaseOwnerUrl: 'MOM_DATABASE_OWNER_URL',
  databasePlatformSchema: 'MOM_DATABASE_PLATFORM_SCHEMA',
  databasePoolSize: 'MOM_DATABASE_POOL_SIZE',
  databaseSsl: 'MOM_DATABASE_SSL',
  databaseSslCa: 'MOM_DATABASE_SSL_CA',
  kafkaBootstrapServers: 'MOM_KAFKA_BOOTSTRAP_SERVERS',
  authMode: 'MOM_AUTH_MODE',
  oidcIssuer: 'MOM_OIDC_ISSUER',
  oidcAudience: 'MOM_OIDC_AUDIENCE',
  oidcTenantClaim: 'MOM_OIDC_TENANT_CLAIM',
};

/**
 * Load settings: explicit overrides > environment (`MOM_*`, plus `.env` in the
 * working directory if present) > service defaults.
 */
export function loadSettings(
  defaults: Partial<ServiceSettingsInput> & { serviceName: string },
  overrides: Partial<ServiceSettingsInput> = {},
  env: NodeJS.ProcessEnv = process.env,
): ServiceSettings {
  if (env === process.env && existsSync('.env')) process.loadEnvFile('.env');
  const fromEnv: Record<string, string> = {};
  for (const [key, name] of Object.entries(ENV_KEYS)) {
    const value = env[name];
    if (value !== undefined && value !== '') fromEnv[key] = value;
  }
  const parsed = ServiceSettingsSchema.safeParse({ ...defaults, ...fromEnv, ...overrides });
  if (!parsed.success) {
    throw new Error(`Invalid service settings: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** node-postgres TLS options for the settings (undefined = plain TCP, local only). */
export function sslOptions(
  settings: Pick<ServiceSettings, 'databaseSsl' | 'databaseSslCa'>,
): DbSsl | undefined {
  if (settings.databaseSslCa) {
    return { ca: readFileSync(settings.databaseSslCa, 'utf8'), rejectUnauthorized: true };
  }
  return settings.databaseSsl ? { rejectUnauthorized: false } : undefined;
}

export interface DbSsl {
  ca?: string;
  rejectUnauthorized: boolean;
}

/** Local docker-compose Postgres (host port 5433): one database + two roles per service. */
export function localDbUrls(
  database: string,
  rolePrefix: string,
  host = 'localhost:5433',
): Pick<ServiceSettingsInput, 'databaseUrl' | 'databaseSystemUrl' | 'databaseOwnerUrl'> {
  return {
    databaseUrl: `postgres://${rolePrefix}_app:${rolePrefix}_app@${host}/${database}`,
    databaseSystemUrl: `postgres://${rolePrefix}_system:${rolePrefix}_system@${host}/${database}`,
    databaseOwnerUrl: `postgres://postgres:postgres@${host}/${database}`,
  };
}
