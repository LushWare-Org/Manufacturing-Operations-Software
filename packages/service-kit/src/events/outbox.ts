/** Writing to the outbox (always inside the caller's business transaction). */
import type { Queryable } from '../db/database';
import type { PlatformTables } from '../db/platform-tables';
import type { EventEnvelope } from './envelope';

export async function appendToOutbox(
  tx: Queryable,
  platform: PlatformTables,
  envelopes: EventEnvelope[],
  now: Date,
): Promise<void> {
  if (envelopes.length === 0) return;
  await tx.insert(platform.outboxEvent).values(
    envelopes.map((e) => ({
      id: e.id,
      tenantId: e.tenantId,
      siteId: e.siteId,
      kind: e.kind,
      topic: e.topic,
      type: e.type,
      source: e.source,
      subject: e.subject,
      aggregateType: e.aggregateType,
      aggregateId: e.aggregateId,
      aggregateVersion: e.aggregateVersion,
      commandId: e.commandId,
      correlationId: e.correlationId,
      causationId: e.causationId,
      actor: e.actor,
      data: e.data,
      occurredAt: e.time,
      recordedAt: now,
    })),
  );
}
