/**
 * Outbox relay: publishes committed outbox rows to Kafka (at-least-once).
 *
 * - Reads pending rows in commit order with `FOR UPDATE SKIP LOCKED`, so several
 *   relay replicas can run safely.
 * - Message key = aggregate id, so Kafka keeps per-aggregate order within a
 *   partition. Value = structured-mode CloudEvent JSON. Headers carry tenant,
 *   type and correlation for routing and tracing without parsing the body.
 * - A batch is marked dispatched only after the broker acknowledged all of it.
 *   On failure nothing is marked and the whole batch is retried; consumers
 *   de-duplicate by event id (inbox), so redelivery is safe.
 */
import { asc, inArray, isNull, sql } from 'drizzle-orm';
import { SystemClock, type Clock } from '@mom/kernel';
import type { Database } from '../db/database';
import { rowToCloudEvent, type OutboxRow } from './envelope';
import { PublishError, type EventPublisher, type OutboundMessage } from './transport';

export const CLOUDEVENTS_CONTENT_TYPE = 'application/cloudevents+json; charset=utf-8';

export function toMessage(row: OutboxRow): OutboundMessage {
  const event = rowToCloudEvent(row);
  return {
    topic: row.topic,
    key: row.aggregateId,
    value: JSON.stringify(event),
    headers: [
      { key: 'content-type', value: CLOUDEVENTS_CONTENT_TYPE },
      { key: 'ce_id', value: event.id },
      { key: 'ce_type', value: event.type },
      { key: 'tenantid', value: event.tenantid },
      { key: 'correlationid', value: event.correlationid },
    ],
  };
}

export class OutboxRelay {
  constructor(
    private readonly db: Database,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock = new SystemClock(),
    private readonly log: Pick<Console, 'warn'> = console,
  ) {}

  /** Publish one batch. Returns the number of rows dispatched. */
  async runOnce(batchSize = 200): Promise<number> {
    const outbox = this.db.platform.outboxEvent;
    return this.db.systemTx(async (tx) => {
      const rows = await tx
        .select()
        .from(outbox)
        .where(isNull(outbox.dispatchedAt))
        .orderBy(asc(outbox.seq))
        .limit(batchSize)
        .for('update', { skipLocked: true });
      if (rows.length === 0) return 0;
      const seqs = rows.map((r) => r.seq);
      try {
        await this.publisher.publish(rows.map(toMessage));
      } catch (error) {
        if (!(error instanceof PublishError)) throw error;
        this.log.warn(`outbox publish failed for ${rows.length} rows: ${error.message}`);
        await tx
          .update(outbox)
          .set({ attempts: sql`${outbox.attempts} + 1`, lastError: error.message.slice(0, 2000) })
          .where(inArray(outbox.seq, seqs));
        return 0;
      }
      await tx
        .update(outbox)
        .set({
          dispatchedAt: this.clock.now(),
          attempts: sql`${outbox.attempts} + 1`,
          lastError: null,
        })
        .where(inArray(outbox.seq, seqs));
      return rows.length;
    });
  }
}
