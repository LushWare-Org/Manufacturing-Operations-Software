import { describe, expect, it } from 'vitest';
import { envKey, maintenanceJob, serverConfig, serviceSettings } from '../src/config';
import { selectProcesses } from '../src/monolith';
import { SERVICES } from '../src/services';

const service = (name: string) => SERVICES.find((s) => s.name === name)!;

describe('serverConfig', () => {
  it('defaults to port 8000 and migrations on start', () => {
    expect(serverConfig({})).toMatchObject({
      port: 8000,
      selfUrl: 'http://127.0.0.1:8000',
      migrateOnStart: true,
    });
  });

  it('refuses variables that would apply to every service', () => {
    expect(() => serverConfig({ MOM_DATABASE_URL: 'postgres://x' })).toThrow(
      /MOM_INVENTORY_DATABASE_URL/,
    );
    expect(() => serverConfig({ MOM_DATABASE_PLATFORM_SCHEMA: 'x' })).toThrow();
  });
});

describe('serviceSettings', () => {
  const config = serverConfig({ MOM_PORT: '9000' });

  it('gives each service its own local database and roles', () => {
    const s = serviceSettings(service('product-definition'), config, {});
    expect(s.serviceName).toBe('product-definition');
    expect(s.databaseUrl).toBe(
      'postgres://product_definition_app:product_definition_app@localhost:5433/mom_product_definition',
    );
    expect(s.databaseOwnerUrl).toBe(
      'postgres://postgres:postgres@localhost:5433/mom_product_definition',
    );
    expect(s.databasePlatformSchema).toBe('platform');
  });

  it('reads per-service overrides and the shared environment', () => {
    const env = {
      MOM_INVENTORY_DATABASE_URL: 'postgres://inv_app@db/mom',
      MOM_INVENTORY_DATABASE_POOL_SIZE: '2',
      MOM_KAFKA_BOOTSTRAP_SERVERS: 'redpanda:9092',
      MOM_DATABASE_HOST: 'postgres:5432',
    };
    const inv = serviceSettings(service('inventory'), config, env);
    expect(inv.databaseUrl).toBe('postgres://inv_app@db/mom');
    expect(inv.databasePoolSize).toBe(2);
    expect(inv.databaseSystemUrl).toContain('@postgres:5432/mom_inventory');
    const q = serviceSettings(service('quality'), config, env);
    expect(q.databaseUrl).toContain('@postgres:5432/mom_quality');
    expect(q.databasePoolSize).toBe(5);
  });

  it('uses per-service platform schemas when the database is shared', () => {
    const s = serviceSettings(service('cost-performance'), config, { MOM_DATABASE_SHARED: 'true' });
    expect(s.databasePlatformSchema).toBe('cost_performance_platform');
  });

  it('resolves permissions remotely through this server, except organization', () => {
    const wf = serviceSettings(service('workflow'), config, {});
    expect(wf.accessMode).toBe('remote');
    expect(wf.accessUrl).toBe('http://127.0.0.1:9000');
    expect(serviceSettings(service('organization'), config, {}).accessMode).toBe('template');
    expect(
      serviceSettings(service('workflow'), config, { MOM_ACCESS_MODE: 'template' }).accessMode,
    ).toBe('template');
  });
});

describe('maintenanceJob', () => {
  it('reads a per-service interval, then the service variable, then the default', () => {
    const inv = service('inventory');
    const base = inv.maintenance!;
    const job = maintenanceJob(inv, {})!;
    expect(job.intervalEnv).toBe(`MOM_INVENTORY_${base.intervalEnv}`);
    expect(job.defaultIntervalSeconds).toBe(base.defaultIntervalSeconds);
    expect(maintenanceJob(inv, { [base.intervalEnv]: '42' })!.defaultIntervalSeconds).toBe(42);
    expect(maintenanceJob(service('organization'), {})).toBeUndefined();
  });
});

describe('selectProcesses', () => {
  it('defaults to all and validates names', () => {
    expect(selectProcesses(undefined)).toEqual(['api', 'relay', 'consumers', 'maintenance']);
    expect(selectProcesses('relay, api')).toEqual(['api', 'relay']);
    expect(() => selectProcesses('api,worker')).toThrow(/worker/);
  });
});

it('envKey', () => {
  expect(envKey('cost-performance')).toBe('COST_PERFORMANCE');
});
