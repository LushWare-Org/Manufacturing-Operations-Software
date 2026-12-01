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
