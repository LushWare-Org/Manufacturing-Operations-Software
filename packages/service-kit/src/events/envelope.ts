/** CloudEvents 1.0 envelope with MOM extensions (docs/04 §4.8). */
import type { CloudEvent } from '@mom/contracts';
import { uuid7, type DomainEvent, type JsonObject } from '@mom/kernel';
import type { PlatformTables } from '../db/platform-tables';
import type { Actor } from '../identity/principal';
import { parseEventType, topicFor, type MessageKind } from './topics';

export interface EventEnvelope {
  id: string;
  kind: MessageKind;
  topic: string;
  type: string;
  source: string;
  subject: string;
  time: Date;
  tenantId: string;
  siteId: string | null;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  commandId: string;
  correlationId: string;
  causationId: string;
  actor: Actor;
  data: JsonObject;
}

export function wrapEvent(
  event: DomainEvent,
  options: {
    tenantId: string;
    commandId: string;
    correlationId: string;
    actor: Actor;
    kind?: MessageKind;
  },
): EventEnvelope {
  const kind = options.kind ?? 'event';
  const { context } = parseEventType(event.type);
  return {
    id: uuid7(),
    kind,
    topic: topicFor(event.type, kind),
    type: event.type,
    source: `mom://tenant/${options.tenantId}/${context}`,
    subject: `${event.aggregateType}/${event.aggregateId}`,
    time: event.occurredAt,
    tenantId: options.tenantId,
    siteId: event.siteId,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    aggregateVersion: event.aggregateVersion,
    commandId: options.commandId,
    correlationId: options.correlationId,
    causationId: options.commandId,
    actor: options.actor,
    data: event.data,
  };
}

export type OutboxRow = PlatformTables['outboxEvent']['$inferSelect'];

/** Serialize an outbox row as a structured-mode CloudEvent. */
export function rowToCloudEvent(row: OutboxRow): CloudEvent {
  return {
    specversion: '1.0',
    id: row.id,
    source: row.source,
    type: row.type,
    subject: row.subject,
    time: row.occurredAt.toISOString(),
    datacontenttype: 'application/json',
    tenantid: row.tenantId,
    siteid: row.siteId,
    correlationid: row.correlationId,
    causationid: row.causationId,
    actor: row.actor as Record<string, unknown>,
    aggregatetype: row.aggregateType,
    aggregateid: row.aggregateId,
    aggregateversion: row.aggregateVersion,
    sequence: row.seq,
    data: row.data as Record<string, unknown>,
  };
}
