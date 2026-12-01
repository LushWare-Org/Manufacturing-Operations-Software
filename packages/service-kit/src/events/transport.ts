/**
 * Message transport abstraction over Kafka.
 *
 * Production uses the Confluent client (librdkafka, see kafka.ts). Tests and
 * single-process demos use the in-memory implementation, which has the same
 * semantics for keys, per-key ordering, commits and redelivery.
 */

export interface MessageHeader {
  key: string;
  value: string;
}

export interface OutboundMessage {
  topic: string;
  key: string;
  value: string;
  headers?: MessageHeader[];
}

export interface InboundMessage {
  topic: string;
  key: string | null;
  value: string;
  headers: MessageHeader[];
  partition: number;
  offset: string;
}

export function headerValue(message: InboundMessage, name: string): string | undefined {
  return message.headers.find((h) => h.key === name)?.value;
}

export class PublishError extends Error {
  override readonly name = 'PublishError';
}

export interface EventPublisher {
  /** Publish all messages durably (acks=all) or throw PublishError. */
  publish(messages: OutboundMessage[]): Promise<void>;
  close?(): Promise<void>;
}

export type MessageHandler = (message: InboundMessage) => Promise<void>;

export interface MessageSource {
  /**
   * Deliver messages one at a time. The offset is committed only after `onMessage`
   * resolves, so a crash means redelivery (at-least-once). Resolves after `signal` aborts.
   */
  consume(topics: string[], onMessage: MessageHandler, signal: AbortSignal): Promise<void>;
}

// -- In-memory (tests, local single-process demos) ------------------------------------------

/** A minimal log: one partition per topic, offsets, committed positions per group. */
export class InMemoryBroker {
  readonly topics = new Map<string, OutboundMessage[]>();
  readonly committed = new Map<string, number>();
  failNextPublish = false;

  publisher(): EventPublisher {
    return {
      publish: async (messages) => {
        if (this.failNextPublish) {
          this.failNextPublish = false;
          throw new PublishError('simulated broker outage');
        }
        for (const m of messages) {
          const log = this.topics.get(m.topic) ?? [];
          log.push(m);
          this.topics.set(m.topic, log);
        }
      },
    };
  }

  source(groupId: string): InMemorySource {
    return new InMemorySource(this, groupId);
  }

  messages(topic: string): OutboundMessage[] {
    return [...(this.topics.get(topic) ?? [])];
  }
}

export class InMemorySource implements MessageSource {
  constructor(
    private readonly broker: InMemoryBroker,
    private readonly groupId: string,
  ) {}

  private position(topic: string): number {
    return this.broker.committed.get(`${this.groupId}|${topic}`) ?? 0;
  }

  /** Read without committing (simulates a consumer that crashes before commit). */
  peek(topic: string): InboundMessage | null {
    const offset = this.position(topic);
    const m = this.broker.topics.get(topic)?.[offset];
    return m ? toInbound(m, offset) : null;
  }

  /** Process everything currently available, committing after each message. */
  async drain(topics: string[], onMessage: MessageHandler): Promise<number> {
    let handled = 0;
    for (;;) {
      let progressed = false;
      for (const topic of topics) {
        const message = this.peek(topic);
        if (!message) continue;
        await onMessage(message);
        this.broker.committed.set(`${this.groupId}|${topic}`, Number(message.offset) + 1);
        handled += 1;
        progressed = true;
      }
      if (!progressed) return handled;
    }
  }

  async consume(topics: string[], onMessage: MessageHandler, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      if ((await this.drain(topics, onMessage)) === 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  }
}

function toInbound(m: OutboundMessage, offset: number): InboundMessage {
  return {
    topic: m.topic,
    key: m.key,
    value: m.value,
    headers: m.headers ?? [],
    partition: 0,
    offset: String(offset),
  };
}
