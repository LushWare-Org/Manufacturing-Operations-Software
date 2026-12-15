/**
 * All processes of a service in one container (`node dist/all.js`): migrations, then the API,
 * outbox relay, event consumers and maintenance loop side by side in one Node process.
 *
 *   MOM_MIGRATE_ON_START=false   skip migrations (run them as a separate job instead); default true.
 *                                Safe with several replicas: migrations take an advisory lock.
 *   MOM_PROCESSES=api,relay      run a subset, e.g. to scale the API apart from the workers later;
 *                                default: every process the service has.
 *
 * If one process fails the others are stopped and the container exits non-zero, so the
 * orchestrator restarts it whole. SIGINT/SIGTERM stops every process cleanly.
 */
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { Database } from './db/database';
import type { Migration } from './db/migrations';
import type { EventConsumer } from './events/consumer';
import type { KafkaPublisher } from './events/kafka';
import { listen } from './http/app';
import {
  runConsumers,
  runMaintenance,
  runMigrations,
  runRelay,
  type MaintenanceJob,
} from './runners';
import type { ServiceSettings } from './settings';

export const SERVICE_PROCESSES = ['api', 'relay', 'consumers', 'maintenance'] as const;
export type ServiceProcess = (typeof SERVICE_PROCESSES)[number];

export interface ServiceDefinition {
  settings: ServiceSettings;
  rolePrefix: string;
  migrations: Migration[];
  createApp: (settings: ServiceSettings) => Promise<NestFastifyApplication>;
  consumers?: (db: Database, dlq: KafkaPublisher) => EventConsumer[];
  maintenance?: MaintenanceJob;
}

/** The processes to run: those named in `requested` (MOM_PROCESSES), else all the service has. */
export function selectProcesses(
  definition: Pick<ServiceDefinition, 'consumers' | 'maintenance'>,
  requested: string | undefined,
): ServiceProcess[] {
  const available = SERVICE_PROCESSES.filter(
    (p) =>
      (p !== 'consumers' || definition.consumers) &&
      (p !== 'maintenance' || definition.maintenance),
  );
  if (!requested?.trim()) return available;
  const names = requested
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!(available as readonly string[]).includes(name)) {
      throw new Error(
        `MOM_PROCESSES: unknown or unavailable process "${name}" (available: ${available.join(', ')})`,
      );
    }
  }
  return available.filter((p) => names.includes(p));
}

/**
 * Stop signal that stays subscribed: Nest's shutdown hook re-raises the signal once the API has
 * closed, which would otherwise kill the process before the relay and consumers finish.
 */
function persistentStopSignal(serviceName: string): AbortController {
  const controller = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    console.log(`${serviceName} received ${signal}, stopping`);
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return controller;
}

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

export async function runService(
  definition: ServiceDefinition,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const { settings } = definition;
  const name = settings.serviceName;
  const processes = selectProcesses(definition, env.MOM_PROCESSES);
  // Subscribed before the API exists, so this handler runs ahead of Nest's.
  const controller = persistentStopSignal(name);
  const signal = controller.signal;

  if ((env.MOM_MIGRATE_ON_START ?? 'true') !== 'false') {
    await runMigrations(settings, {
      rolePrefix: definition.rolePrefix,
      migrations: definition.migrations,
    });
  }
  console.log(`${name} starting: ${processes.join(', ')}`);

  const start = (kind: ServiceProcess, task: () => Promise<void>) =>
    task().catch((error: unknown) => {
      console.error(`${name} ${kind} failed, stopping the service`, error);
      process.exitCode = 1;
      controller.abort();
    });

  const tasks = processes.map((kind) => {
    switch (kind) {
      case 'api':
        return start(kind, async () => {
          if (signal.aborted) return;
          const app = await definition.createApp(settings);
          try {
            await listen(app, settings);
            await aborted(signal);
          } finally {
            await app.close();
          }
        });
      case 'relay':
        return start(kind, () => runRelay(settings, signal));
      case 'consumers':
        return start(kind, () => runConsumers(settings, definition.consumers!, signal));
      case 'maintenance':
        return start(kind, () => runMaintenance(settings, definition.maintenance!, { signal }));
    }
  });

  await Promise.all(tasks);
  console.log(`${name} stopped`);
}
