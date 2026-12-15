import { afterEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import {
  loadSettings,
  runMaintenance,
  runService,
  selectProcesses,
  type MaintenanceJob,
} from '../src';

// No query is sent in these tests: the pools are created and closed without connecting.
const settings = loadSettings(
  {
    serviceName: 'test',
    databaseUrl: 'postgres://a@127.0.0.1:1/x',
    databaseSystemUrl: 'postgres://b@127.0.0.1:1/x',
    databaseOwnerUrl: 'postgres://c@127.0.0.1:1/x',
  },
  {},
  {},
);

const job = (run: MaintenanceJob['run']): MaintenanceJob => ({
  label: 'maintenance',
  intervalEnv: 'TEST_MAINTENANCE_INTERVAL_SECONDS',
  defaultIntervalSeconds: 3600,
  run,
});

afterEach(() => {
  process.exitCode = undefined;
});

describe('selectProcesses', () => {
  const consumers = () => [];
  const maintenance = job(async () => ({}));

  it('runs every process the service has by default', () => {
    expect(selectProcesses({ consumers, maintenance }, undefined)).toEqual([
      'api',
      'relay',
      'consumers',
      'maintenance',
    ]);
    expect(selectProcesses({ consumers }, '')).toEqual(['api', 'relay', 'consumers']);
  });

  it('runs the subset named in MOM_PROCESSES, in a fixed order', () => {
    expect(selectProcesses({ consumers, maintenance }, ' maintenance, api ')).toEqual([
      'api',
      'maintenance',
    ]);
  });

  it('rejects unknown processes and ones the service lacks', () => {
    expect(() => selectProcesses({ consumers }, 'api,worker')).toThrow(/"worker"/);
    expect(() => selectProcesses({ consumers }, 'maintenance')).toThrow(/"maintenance"/);
  });
});

describe('runMaintenance', () => {
  it('runs once and fails the exit code when the pass reports failures', async () => {
    let runs = 0;
    await runMaintenance(
      settings,
      job(async () => (runs++, { failures: 2 })),
      { once: true },
    );
    expect(runs).toBe(1);
    expect(process.exitCode).toBe(1);
  });

  it('keeps going after a failed pass until stopped', async () => {
    const controller = new AbortController();
    let runs = 0;
    process.env.TEST_MAINTENANCE_INTERVAL_SECONDS = '0';
    try {
      await runMaintenance(
        settings,
        job(async () => {
          runs++;
          if (runs === 1) throw new Error('boom');
          if (runs === 3) controller.abort();
          return {};
        }),
        { signal: controller.signal },
      );
    } finally {
      delete process.env.TEST_MAINTENANCE_INTERVAL_SECONDS;
    }
    expect(runs).toBe(3);
    expect(process.exitCode).toBeUndefined();
  });
});

describe('runService', () => {
  it('stops the other processes and exits non-zero when one fails', async () => {
    let maintenanceRuns = 0;
    await runService(
      {
        settings,
        rolePrefix: 'test',
        migrations: [],
        createApp: async (): Promise<NestFastifyApplication> => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error('port in use');
        },
        maintenance: job(async () => (maintenanceRuns++, {})),
      },
      { MOM_MIGRATE_ON_START: 'false', MOM_PROCESSES: 'api,maintenance' },
    );
    // Without the failing API stopping it, the hourly maintenance loop would never return.
    expect(maintenanceRuns).toBe(1);
    expect(process.exitCode).toBe(1);
  });
});
