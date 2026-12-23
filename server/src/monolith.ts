/**
 * Every process of every service in one Node process, the way each service's `dist/all.js`
 * runs its own (packages/service-kit/src/service.ts): migrations first (advisory-locked), then
 * for each service its API, outbox relay, Kafka consumers and maintenance loop side by side.
 * The APIs share one HTTP port behind the in-process gateway (gateway.ts).
 *
 * Nothing about a service changes: same code, same database and roles, same Kafka topics,
 * consumer groups and client ids, same permission lookups (to organization, over HTTP).
 * If any process fails, everything stops and the process exits non-zero, so the
 * orchestrator restarts it whole. SIGINT/SIGTERM stops everything cleanly.
 */
import type { Server } from 'node:http';
import {
  runConsumers,
  runMaintenance,
  runMigrations,
  runRelay,
  SERVICE_PROCESSES,
  type MaintenanceJob,
  type ServiceProcess,
  type ServiceSettings,
} from '@mom/service-kit';
import { maintenanceJob, serverConfig, serviceSettings, type ServerConfig } from './config';
import { createGateway, type MountedService } from './gateway';
import { SERVICES, type ServiceModule } from './services';

/** MOM_PROCESSES for the whole server: each service runs those of them it has. */
export function selectProcesses(requested: string | undefined): ServiceProcess[] {
  if (!requested?.trim()) return [...SERVICE_PROCESSES];
  const names = requested
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
  for (const name of names) {
    if (!(SERVICE_PROCESSES as readonly string[]).includes(name)) {
      throw new Error(
        `MOM_PROCESSES: unknown process "${name}" (available: ${SERVICE_PROCESSES.join(', ')})`,
      );
    }
  }
  return SERVICE_PROCESSES.filter((p) => names.includes(p));
}

interface Planned {
  module: ServiceModule;
  settings: ServiceSettings;
  maintenance?: MaintenanceJob;
}

/**
 * Stop signal that stays subscribed: each Nest app's shutdown hook re-raises the signal once
 * its API has closed, which would otherwise end the process before relays and consumers stop.
 */
function persistentStopSignal(): AbortController {
  const controller = new AbortController();
  const onSignal = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    console.log(`server received ${signal}, stopping`);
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

const listenOn = (server: Server, port: number) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });

async function runApis(planned: Planned[], config: ServerConfig, signal: AbortSignal) {
  const mounted: MountedService[] = [];
  try {
    for (const p of planned) {
      if (signal.aborted) return;
      mounted.push({
        name: p.module.name,
        routes: p.module.routes,
        app: await p.module.createApp(p.settings),
      });
    }
    const gateway = await createGateway({ services: mounted, webDist: config.webDist });
    await listenOn(gateway, config.port);
    console.log(
      `server listening on :${config.port} (${mounted.length} services, docs: /docs` +
        `${config.webDist ? `, web app: ${config.webDist}` : ''})`,
    );
    await aborted(signal);
    await closeServer(gateway);
  } finally {
    for (const m of mounted.reverse()) {
      await m.app.close().catch((error: unknown) => {
        console.error(`${m.name} api did not close cleanly`, error);
      });
    }
  }
}

export async function runMonolith(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = serverConfig(env);
  const processes = selectProcesses(config.processes);
  const planned: Planned[] = SERVICES.map((module) => ({
    module,
    settings: serviceSettings(module, config, env),
    maintenance: maintenanceJob(module, env),
  }));
  // Subscribed before any Nest app exists, so this handler runs ahead of theirs.
  const controller = persistentStopSignal();
  const signal = controller.signal;

  if (config.migrateOnStart) {
    for (const p of planned) {
      if (signal.aborted) return;
      await runMigrations(p.settings, {
        rolePrefix: p.module.rolePrefix,
        migrations: p.module.migrations,
      });
    }
  }
  console.log(`server starting ${planned.length} services: ${processes.join(', ')}`);

  const start = (label: string, task: () => Promise<void>) =>
    task().catch((error: unknown) => {
      console.error(`${label} failed, stopping the server`, error);
      process.exitCode = 1;
      controller.abort();
    });

  const tasks: Promise<void>[] = [];
  if (processes.includes('api')) tasks.push(start('api', () => runApis(planned, config, signal)));
  for (const p of planned) {
    const name = p.module.name;
    if (processes.includes('relay')) {
      tasks.push(start(`${name} relay`, () => runRelay(p.settings, signal)));
    }
    if (processes.includes('consumers') && p.module.consumers) {
      const build = p.module.consumers;
      tasks.push(start(`${name} consumers`, () => runConsumers(p.settings, build, signal)));
    }
    if (processes.includes('maintenance') && p.maintenance) {
      const job = p.maintenance;
      tasks.push(start(`${name} maintenance`, () => runMaintenance(p.settings, job, { signal })));
    }
  }

  await Promise.all(tasks);
  console.log('server stopped');
}
