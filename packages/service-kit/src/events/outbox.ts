/** Writing to the outbox (always inside the caller's business transaction). */
import { toJson, uuid7, type AggregateRoot } from '@mom/kernel';
import type { Queryable } from '../db/database';
import type { PlatformTables } from '../db/platform-tables';
import type { Actor } from '../identity/principal';
import { wrapEvent, type EventEnvelope } from './envelope';
import { stateType } from './topics';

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

/**
 * Outbox writes for aggregates changed outside the command bus (event consumers): their domain
 * events, one state snapshot per changed aggregate that publishes state, and their state
 * transitions, exactly as the bus records them for a command.
 */
export async function appendAggregates(
  tx: Queryable,
  platform: PlatformTables,
  aggregates: AggregateRoot[],
  options: { tenantId: string; actor: Actor; actorId: string; correlationId?: string },
  now: Date,
): Promise<number> {
  const commandId = uuid7();
  const wrapOptions = {
    tenantId: options.tenantId,
    commandId,
    correlationId: options.correlationId ?? commandId,
    actor: options.actor,
  };
  const envelopes: EventEnvelope[] = [];
  const transitions = [];
  for (const aggregate of aggregates) {
    const events = aggregate.pullEvents();
    for (const event of events) envelopes.push(wrapEvent(event, wrapOptions));
    const last = events.at(-1);
    if (last && aggregate.meta.publishesState) {
      envelopes.push(
        wrapEvent(
          {
            type: stateType(aggregate.meta.eventPrefix),
            aggregateType: aggregate.meta.aggregateType,
            aggregateId: aggregate.id,
            aggregateVersion: aggregate.version,
            occurredAt: last.occurredAt,
            data: toJson(aggregate.stateSnapshot()),
            siteId: last.siteId,
          },
          { ...wrapOptions, kind: 'state' },
        ),
      );
    }
    transitions.push(...aggregate.pullTransitions());
  }
  await appendToOutbox(tx, platform, envelopes, now);
  if (transitions.length > 0) {
    await tx.insert(platform.stateTransitionLog).values(
      transitions.map((t) => ({
        id: uuid7(),
        tenantId: options.tenantId,
        entityType: t.entityType,
        entityId: t.entityId,
        action: t.action,
        fromState: t.fromState,
        toState: t.toState,
        reason: t.reason,
        commandId,
        actorId: options.actorId,
        occurredAt: t.occurredAt,
      })),
    );
  }
  return envelopes.length;
}
