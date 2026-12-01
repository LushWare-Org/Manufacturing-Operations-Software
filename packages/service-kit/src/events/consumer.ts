/**
 * Inbox consumer: idempotent, tenant-scoped event handling (docs/09 §9.7).
 *
 * For each message:
 *   1. parse the CloudEvent and take the tenant from it
 *   2. open a tenant transaction (RLS applies, as for API requests)
 *   3. INSERT into <platform>.inbox_event (consumer, event_id) ON CONFLICT DO NOTHING.
 *      If the row already exists, this is a redelivery: skip it.
 *   4. run the handlers in the *same* transaction, then commit
 *   5. the source commits the Kafka offset
 *
 * Effects plus inbox row commit atomically, so every event has exactly one effect
 * even though delivery is at-least-once. Handler failures are retried with
 * backoff; after `maxAttempts` the message goes to `<consumer>.dlq` and
 * consumption continues, so a poison message cannot block the partition.
 */
import { CloudEvent } from '@mom/contracts';
import { SystemClock, type Clock } from '@mom/kernel';
import type { Database, Tx } from '../db/database';
import { globMatch } from '../identity/principal';
import { dlqTopic } from './topics';
import type { EventPublisher, InboundMessage, MessageSource } from './transport';

export type EventHandler = (event: CloudEvent, tx: Tx) => Promise<void>;

export type Outcome = 'processed' | 'duplicate' | 'ignored' | 'dead_lettered';

interface Registration {
  pattern: string;
  fn: EventHandler;
}

export interface EventConsumerOptions {
  dlqPublisher: EventPublisher;
  clock?: Clock;
  maxAttempts?: number;
  backoffMs?: number;
  log?: Pick<Console, 'warn' | 'error' | 'info'>;
}

export class EventConsumer {
  private readonly handlers: Registration[] = [];
  private readonly topicSet = new Set<string>();
  private readonly clock: Clock;
  private readonly maxAttempts: number;
  private readonly backoffMs: number;
  private readonly log: Pick<Console, 'warn' | 'error' | 'info'>;

  constructor(
    private readonly db: Database,
    readonly name: string,
    private readonly options: EventConsumerOptions,
  ) {
    this.clock = options.clock ?? new SystemClock();
    this.maxAttempts = options.maxAttempts ?? 5;
    this.backoffMs = options.backoffMs ?? 500;
    this.log = options.log ?? console;
  }

  /** Register `fn` for events whose type matches the glob `pattern`, arriving on `topic`. */
  on(topic: string, pattern: string, fn: EventHandler): this {
    this.topicSet.add(topic);
    this.handlers.push({ pattern, fn });
    return this;
  }

  get topics(): string[] {
    return [...this.topicSet].sort();
  }

  async handle(message: InboundMessage): Promise<Outcome> {
    let event: CloudEvent;
    try {
      event = CloudEvent.parse(JSON.parse(message.value));
    } catch (error) {
      this.log.error(`${this.name}: unparseable message at ${message.topic}@${message.offset}`);
      await this.deadLetter(message, `unparseable: ${(error as Error).message}`);
      return 'dead_lettered';
    }

    const handlers = this.handlers.filter((h) => globMatch(event.type, h.pattern));
    if (handlers.length === 0) return 'ignored';

    const inbox = this.db.platform.inboxEvent;
    let lastError = '';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        return await this.db.tenantTx(event.tenantid, async (tx) => {
          const inserted = await tx
            .insert(inbox)
            .values({
              consumer: this.name,
              eventId: event.id,
              tenantId: event.tenantid,
              eventType: event.type,
              sourceTopic: message.topic,
              processedAt: this.clock.now(),
            })
            .onConflictDoNothing()
            .returning({ eventId: inbox.eventId });
          if (inserted.length === 0) return 'duplicate' as const;
          for (const h of handlers) await h.fn(event, tx);
          return 'processed' as const;
        });
      } catch (error) {
        const err = error as Error;
        lastError = `${err.name}: ${err.message}${err.cause ? ` (${String((err.cause as Error).message ?? err.cause)})` : ''}`;
        this.log.warn(
          `${this.name}: handling ${event.id} failed (attempt ${attempt}/${this.maxAttempts}): ${lastError}`,
        );
        if (attempt < this.maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, this.backoffMs * attempt));
        }
      }
    }
    await this.deadLetter(message, lastError);
    return 'dead_lettered';
  }

  private async deadLetter(message: InboundMessage, error: string): Promise<void> {
    await this.options.dlqPublisher.publish([
      {
        topic: dlqTopic(this.name),
        key: message.key ?? '',
        value: message.value,
        headers: [
          ...message.headers,
          { key: 'dlq_error', value: error.slice(0, 1000) },
          { key: 'dlq_source', value: `${message.topic}@${message.offset}` },
        ],
      },
    ]);
  }

  /** Consume until `signal` aborts. */
  async run(source: MessageSource, signal: AbortSignal): Promise<void> {
    this.log.info(`consumer ${this.name} started on ${this.topics.join(', ')}`);
    await source.consume(
      this.topics,
      async (message) => {
        await this.handle(message);
      },
      signal,
    );
    this.log.info(`consumer ${this.name} stopped`);
  }
}
