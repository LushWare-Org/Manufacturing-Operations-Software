/**
 * Platform tables every service owns in its own database: transactional outbox
 * (= the service's durable event log), consumer inbox, audit log, uniform
 * state-transition history and idempotency records.
 *
 * The schema name is configurable (`MOM_DATABASE_PLATFORM_SCHEMA`) so several
 * services can share one database (one Supabase project), so the tables are
 * built by a factory and cached per schema name.
 */
import {
  bigint,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

function build(schemaName: string) {
  const schema = pgSchema(schemaName);

  const outboxEvent = schema.table(
    'outbox_event',
    {
      seq: bigint('seq', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
      id: uuid('id').notNull().unique('uq_outbox_event_id'),
      tenantId: uuid('tenant_id').notNull(),
      siteId: uuid('site_id'),
      // "event" -> mom.<ctx>.<entity>.events.vN ; "state" -> compacted mom.<ctx>.<entity>.state.vN
      kind: varchar('kind', { length: 10 }).notNull().default('event'),
      topic: varchar('topic', { length: 200 }).notNull(),
      type: varchar('type', { length: 200 }).notNull(),
      source: varchar('source', { length: 300 }).notNull(),
      subject: varchar('subject', { length: 300 }).notNull(),
      aggregateType: varchar('aggregate_type', { length: 100 }).notNull(),
      aggregateId: uuid('aggregate_id').notNull(),
      aggregateVersion: integer('aggregate_version').notNull(),
      commandId: uuid('command_id').notNull(),
      correlationId: uuid('correlation_id').notNull(),
      causationId: uuid('causation_id').notNull(),
      actor: jsonb('actor').notNull(),
      data: jsonb('data').notNull(),
      occurredAt: ts('occurred_at').notNull(),
      recordedAt: ts('recorded_at').notNull(),
      // Relay bookkeeping (updated only by the service's system role).
      dispatchedAt: ts('dispatched_at'),
      attempts: integer('attempts').notNull().default(0),
      lastError: text('last_error'),
    },
    (t) => [
      index('ix_outbox_event_pending')
        .on(t.seq)
        .where(sql`dispatched_at IS NULL`),
      index('ix_outbox_event_tenant_seq').on(t.tenantId, t.seq),
      index('ix_outbox_event_aggregate').on(t.aggregateId, t.seq),
    ],
  );

  const inboxEvent = schema.table(
    'inbox_event',
    {
      consumer: varchar('consumer', { length: 100 }).notNull(),
      eventId: uuid('event_id').notNull(),
      tenantId: uuid('tenant_id').notNull(),
      eventType: varchar('event_type', { length: 200 }).notNull(),
      sourceTopic: varchar('source_topic', { length: 200 }).notNull(),
      processedAt: ts('processed_at').notNull(),
    },
    (t) => [primaryKey({ name: 'pk_inbox_event', columns: [t.consumer, t.eventId] })],
  );

  const auditRecord = schema.table(
    'audit_record',
    {
      id: uuid('id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      commandId: uuid('command_id').notNull(),
      commandType: varchar('command_type', { length: 150 }).notNull(),
      status: varchar('status', { length: 20 }).notNull(), // executed | rejected
      actor: jsonb('actor').notNull(),
      payload: jsonb('payload').notNull(),
      result: jsonb('result'),
      error: jsonb('error'),
      reason: text('reason'),
      correlationId: uuid('correlation_id').notNull(),
      idempotencyKey: varchar('idempotency_key', { length: 200 }),
      client: jsonb('client'),
      recordedAt: ts('recorded_at').notNull(),
      // Added by MigrationContext.extendAuditRecord() (migration 0002 of each service).
      resourceType: varchar('resource_type', { length: 100 }),
      resourceId: uuid('resource_id'),
      changes: jsonb('changes'),
    },
    (t) => [
      index('ix_audit_record_tenant_recorded').on(t.tenantId, t.recordedAt),
      index('ix_audit_record_command').on(t.commandId),
      index('ix_audit_record_resource').on(t.tenantId, t.resourceType, t.resourceId),
    ],
  );

  const stateTransitionLog = schema.table(
    'state_transition_log',
    {
      id: uuid('id').primaryKey(),
      tenantId: uuid('tenant_id').notNull(),
      entityType: varchar('entity_type', { length: 100 }).notNull(),
      entityId: uuid('entity_id').notNull(),
      action: varchar('action', { length: 100 }).notNull(),
      fromState: varchar('from_state', { length: 50 }),
      toState: varchar('to_state', { length: 50 }).notNull(),
      reason: text('reason'),
      commandId: uuid('command_id').notNull(),
      actorId: uuid('actor_id').notNull(),
      occurredAt: ts('occurred_at').notNull(),
    },
    (t) => [index('ix_state_transition_log_entity').on(t.entityId, t.occurredAt)],
  );

  const idempotencyRecord = schema.table(
    'idempotency_record',
    {
      tenantId: uuid('tenant_id').notNull(),
      principalId: uuid('principal_id').notNull(),
      key: varchar('key', { length: 200 }).notNull(),
      commandType: varchar('command_type', { length: 150 }).notNull(),
      requestHash: varchar('request_hash', { length: 64 }).notNull(),
      commandId: uuid('command_id').notNull(),
      statusCode: integer('status_code').notNull(),
      response: jsonb('response').notNull(),
      createdAt: ts('created_at').notNull(),
      expiresAt: ts('expires_at').notNull(),
    },
    (t) => [
      primaryKey({
        name: IDEMPOTENCY_PK,
        columns: [t.tenantId, t.principalId, t.key],
      }),
    ],
  );

  return {
    schemaName,
    outboxEvent,
    inboxEvent,
    auditRecord,
    stateTransitionLog,
    idempotencyRecord,
  };
}

export const IDEMPOTENCY_PK = 'pk_idempotency_record';

export type PlatformTables = ReturnType<typeof build>;

const cache = new Map<string, PlatformTables>();

export function platformTables(schemaName = 'platform'): PlatformTables {
  let tables = cache.get(schemaName);
  if (!tables) {
    tables = build(schemaName);
    cache.set(schemaName, tables);
  }
  return tables;
}

export const PLATFORM_TABLE_NAMES = [
  'outbox_event',
  'inbox_event',
  'audit_record',
  'state_transition_log',
  'idempotency_record',
] as const;
