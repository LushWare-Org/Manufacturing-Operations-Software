/**
 * Kafka transport on Confluent's official client (librdkafka), KafkaJS-style API.
 *
 * - Producer: idempotent, acks=all, so per-partition order and no broker-side
 *   duplicates on retry.
 * - Consumer: manual commits. The offset is committed only after the handler
 *   (inbox insert + effects) committed in Postgres.
 * - Topics: producer and consumer create a topic before first use (`ensureTopics`),
 *   so `*.state.v*` topics are compacted. A broker's auto-create would make them
 *   ordinary topics whose old messages expire, and a new consumer group could no
 *   longer rebuild its reference data from them.
 */
import kafkaPackage from '@confluentinc/kafka-javascript';
import type { KafkaJS as KafkaTypes } from '@confluentinc/kafka-javascript';
import {
  PublishError,
  type EventPublisher,
  type InboundMessage,
  type MessageHandler,
  type MessageSource,
  type OutboundMessage,
} from './transport';

const { KafkaJS } = kafkaPackage;

function client(bootstrapServers: string, clientId: string): KafkaTypes.Kafka {
  return new KafkaJS.Kafka({
    kafkaJS: {
      brokers: bootstrapServers.split(',').map((b) => b.trim()),
      clientId,
      logLevel: KafkaJS.logLevel.WARN,
    },
  });
}

export class KafkaPublisher implements EventPublisher {
  private readonly producer: KafkaTypes.Producer;
  private connected: Promise<void> | null = null;
  /** Topics known to exist with the right configuration. */
  private readonly ready = new Set<string>();

  constructor(
    private readonly bootstrapServers: string,
    clientId: string,
  ) {
    this.producer = client(bootstrapServers, clientId).producer({
      'linger.ms': 5,
      'compression.type': 'lz4',
      kafkaJS: { idempotent: true, acks: -1 },
    });
  }

  private connect(): Promise<void> {
    this.connected ??= this.producer.connect().catch((error: unknown) => {
      this.connected = null;
      throw error;
    });
    return this.connected;
  }

  async publish(messages: OutboundMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const byTopic = new Map<string, KafkaTypes.Message[]>();
    for (const m of messages) {
      const list = byTopic.get(m.topic) ?? [];
      list.push({
        key: m.key,
        value: m.value,
        headers: Object.fromEntries((m.headers ?? []).map((h) => [h.key, h.value])),
      });
      byTopic.set(m.topic, list);
    }
    try {
      const fresh = [...byTopic.keys()].filter((t) => !this.ready.has(t));
      if (fresh.length > 0) {
        await ensureTopics(this.bootstrapServers, fresh);
        for (const t of fresh) this.ready.add(t);
      }
      await this.connect();
      await this.producer.sendBatch({
        topicMessages: [...byTopic].map(([topic, msgs]) => ({ topic, messages: msgs })),
      });
    } catch (error) {
      throw new PublishError(`kafka publish failed: ${(error as Error).message}`, { cause: error });
    }
  }

  async close(): Promise<void> {
    if (this.connected) await this.producer.disconnect();
  }
}

function headerToString(value: KafkaTypes.IHeaders[string]): string {
  if (value === undefined) return '';
  const first = Array.isArray(value) ? value[0] : value;
  return first === undefined ? '' : first.toString();
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * `ensureTopics` for a long-running consumer: a broker that is still starting (or briefly
 * unreachable) is retried with backoff instead of ending the process. Returns false when
 * `signal` aborted first.
 */
async function ensureTopicsPatiently(
  bootstrapServers: string,
  topics: string[],
  signal: AbortSignal,
): Promise<boolean> {
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      await ensureTopics(bootstrapServers, topics);
      return true;
    } catch (error) {
      const delay = Math.min(500 * 2 ** (attempt - 1), 15_000);
      console.warn(
        `kafka topic setup failed (attempt ${attempt}), retrying in ${delay} ms: ${(error as Error).message}`,
      );
      await pause(delay, signal);
    }
  }
  return false;
}

export class KafkaSource implements MessageSource {
  constructor(
    private readonly bootstrapServers: string,
    private readonly groupId: string,
  ) {}

  async consume(topics: string[], onMessage: MessageHandler, signal: AbortSignal): Promise<void> {
    const consumer = client(this.bootstrapServers, this.groupId).consumer({
      'allow.auto.create.topics': true,
      kafkaJS: { groupId: this.groupId, fromBeginning: true, autoCommit: false },
    });
    if (!(await ensureTopicsPatiently(this.bootstrapServers, topics, signal))) return;
    await consumer.connect();
    await consumer.subscribe({ topics });
    const stopped = new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    await consumer.run({
      eachMessage: async ({ topic, partition, message }) => {
        const inbound: InboundMessage = {
          topic,
          partition,
          offset: message.offset,
          key: message.key ? message.key.toString() : null,
          value: message.value ? message.value.toString() : '',
          headers: Object.entries(message.headers ?? {}).map(([key, value]) => ({
            key,
            value: headerToString(value),
          })),
        };
        await onMessage(inbound);
        await consumer.commitOffsets([
          { topic, partition, offset: (BigInt(message.offset) + 1n).toString() },
        ]);
      },
    });
    await stopped;
    await consumer.disconnect();
  }
}

/** Create topics up front (compacted for state topics). Safe to call repeatedly. */
export async function ensureTopics(
  bootstrapServers: string,
  topics: string[],
  options: { partitions?: number } = {},
): Promise<void> {
  const admin = client(bootstrapServers, 'mom-admin').admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = topics.filter((t) => !existing.has(t));
    if (missing.length === 0) return;
    try {
      await admin.createTopics({
        topics: missing.map((topic) => ({
          topic,
          numPartitions: options.partitions ?? 3,
          configEntries: /\.state\.v\d+$/.test(topic)
            ? [{ name: 'cleanup.policy', value: 'compact' }]
            : [],
        })),
      });
    } catch (error) {
      // Another process created them first: fine, as long as they exist now.
      const now = new Set(await admin.listTopics());
      if (!missing.every((t) => now.has(t))) throw error;
    }
  } finally {
    await admin.disconnect();
  }
}

/** True when a broker answers within `timeoutMs` (used to skip Kafka tests). */
export async function kafkaAvailable(bootstrapServers: string, timeoutMs = 3000): Promise<boolean> {
  const admin = client(bootstrapServers, 'mom-probe').admin();
  try {
    await Promise.race([
      admin.connect().then(() => admin.listTopics({ timeout: timeoutMs })),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    await admin.disconnect().catch(() => undefined);
  }
}
