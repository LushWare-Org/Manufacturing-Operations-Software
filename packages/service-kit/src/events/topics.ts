/**
 * Kafka topic naming (docs/09 §9.8).
 *
 * Event types are `mom.<context>.<entity>.<event>.v<major>`. They map to:
 * - domain events -> `mom.<context>.<entity>.events.v<major>` (key = aggregate id)
 * - state         -> `mom.<context>.<entity>.state.v<major>`  (compacted, key = aggregate id)
 * - dead letters  -> `<consumer-group>.dlq`
 */

export type MessageKind = 'event' | 'state';

const TYPE = /^mom\.([a-z0-9_]+)\.([a-z0-9_]+)\.([a-z0-9_]+)\.v(\d+)$/;

export interface ParsedEventType {
  context: string;
  entity: string;
  name: string;
  major: number;
}

export function parseEventType(eventType: string): ParsedEventType {
  const match = TYPE.exec(eventType);
  if (!match) {
    throw new Error(`event type '${eventType}' must look like mom.<context>.<entity>.<event>.v<N>`);
  }
  const [, context, entity, name, major] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  return { context, entity, name, major: Number(major) };
}

export function topicFor(eventType: string, kind: MessageKind = 'event'): string {
  const { context, entity, major } = parseEventType(eventType);
  return `mom.${context}.${entity}.${kind === 'event' ? 'events' : 'state'}.v${major}`;
}

export function stateType(eventPrefix: string, major = 1): string {
  return `${eventPrefix}.state.v${major}`;
}

export function dlqTopic(consumerGroup: string): string {
  return `${consumerGroup}.dlq`;
}
