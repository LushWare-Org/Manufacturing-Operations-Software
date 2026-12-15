/**
 * Process entry points shared by services: outbox relay loop, event consumers and
 * migrations. Each stops cleanly on SIGINT/SIGTERM (Kubernetes rolling updates).
 */
import { Database } from './db/database';
import { migrate, type Migration } from './db/migrations';
import { type EventConsumer } from './events/consumer';
import { KafkaPublisher, KafkaSource } from './events/kafka';
import { OutboxRelay } from './events/relay';
import { sslOptions, type ServiceSettings } from './settings';

export function stopSignal(): AbortSignal {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => controller.abort());
  }
  return controller.signal;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

export async function runRelay(settings: ServiceSettings, signal = stopSignal()): Promise<void> {
  const db = Database.fromSettings(settings);
  const publisher = new KafkaPublisher(
    settings.kafkaBootstrapServers,
    `${settings.serviceName}-relay`,
  );
  const relay = new OutboxRelay(db, publisher);
  console.log(`${settings.serviceName} outbox relay started -> ${settings.kafkaBootstrapServers}`);
  try {
    while (!signal.aborted) {
      try {
        if ((await relay.runOnce()) === 0) await sleep(500, signal);
      } catch (error) {
        console.error('relay iteration failed', error);
        await sleep(2000, signal);
      }
    }
  } finally {
    await publisher.close();
    await db.close();
    console.log(`${settings.serviceName} outbox relay stopped`);
  }
}

export async function runConsumers(
  settings: ServiceSettings,
  build: (db: Database, dlq: KafkaPublisher) => EventConsumer[],
  signal = stopSignal(),
): Promise<void> {
  const db = Database.fromSettings(settings);
  const dlq = new KafkaPublisher(settings.kafkaBootstrapServers, `${settings.serviceName}-dlq`);
  try {
    await Promise.all(
      build(db, dlq).map((consumer) =>
        consumer.run(new KafkaSource(settings.kafkaBootstrapServers, consumer.name), signal),
      ),
    );
  } finally {
    await dlq.close();
    await db.close();
  }
}

/** A periodic maintenance pass of a service (expiries, escalations, roll-ups, schedulers). */
export interface MaintenanceJob {
  /** Log label after the service name, e.g. "maintenance" or "scheduler". */
  label: string;
  /** Env var holding the interval in seconds, e.g. MAINTENANCE_INTERVAL_SECONDS. */
  intervalEnv: string;
  defaultIntervalSeconds: number;
  /** One pass. A numeric `failures` above 0 in the result fails a `once` run. */
  run: (db: Database, now: Date) => Promise<object>;
}

/**
 * Runs a maintenance job every interval until stopped, or once (`once`: cron / Kubernetes
 * job; failures set a non-zero exit code). A failed pass is logged and retried next interval.
 */
export async function runMaintenance(
  settings: ServiceSettings,
  job: MaintenanceJob,
  options: { once?: boolean; signal?: AbortSignal } = {},
): Promise<void> {
  const once = options.once ?? false;
  const signal = options.signal ?? stopSignal();
  const intervalMs = Number(process.env[job.intervalEnv] ?? job.defaultIntervalSeconds) * 1000;
  const db = Database.fromSettings(settings);
  try {
    do {
      try {
        const result = await job.run(db, new Date());
        console.log(`${settings.serviceName} ${job.label}`, JSON.stringify(result));
        const failures = (result as { failures?: unknown }).failures;
        if (once && typeof failures === 'number' && failures > 0) process.exitCode = 1;
      } catch (error) {
        console.error(`${settings.serviceName} ${job.label} failed`, error);
        if (once) process.exitCode = 1;
      }
      if (!once) await sleep(intervalMs, signal);
    } while (!once && !signal.aborted);
  } finally {
    await db.close();
  }
}

export async function runMigrations(
  settings: ServiceSettings,
  options: { rolePrefix: string; migrations: Migration[] },
): Promise<void> {
  const applied = await migrate({
    ownerUrl: settings.databaseOwnerUrl,
    service: settings.serviceName,
    rolePrefix: options.rolePrefix,
    platformSchema: settings.databasePlatformSchema,
    ssl: sslOptions(settings),
    migrations: options.migrations,
    log: console.log,
  });
  console.log(
    applied.length
      ? `${settings.serviceName}: applied ${applied.join(', ')}`
      : `${settings.serviceName}: database is up to date`,
  );
}
