/**
 * Kafka transport on Confluent's official client (librdkafka), KafkaJS-style API.
 *
 * - Producer: idempotent, acks=all, so per-partition order and no broker-side
 *   duplicates on retry.
 * - Consumer: manual commits. The offset is committed only after the handler
 *   (inbox insert + effects) committed in Postgres.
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

  constructor(bootstrapServers: string, clientId: string) {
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
    await admin.createTopics({
      topics: missing.map((topic) => ({
        topic,
        numPartitions: options.partitions ?? 3,
        configEntries: /\.state\.v\d+$/.test(topic)
          ? [{ name: 'cleanup.policy', value: 'compact' }]
          : [],
      })),
    });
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
