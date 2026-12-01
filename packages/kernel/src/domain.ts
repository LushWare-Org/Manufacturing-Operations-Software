/**
 * Aggregate and domain-event base types.
 *
 * Aggregates record domain events and state transitions while they change. The
 * command pipeline collects them and writes them to the outbox, the transition
 * log and the audit log in the same database transaction as the state change.
 */
import type { Uuid } from './ids';

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/**
 * A fact that happened inside an aggregate.
 *
 * `type` follows `mom.<context>.<entity>.<event>.v<major>`, e.g.
 * `mom.product_definition.item.created.v1` (docs/04 §4.8).
 */
export interface DomainEvent {
  type: string;
  aggregateType: string;
  aggregateId: Uuid;
  aggregateVersion: number;
  occurredAt: Date;
  data: JsonObject;
  siteId: Uuid | null;
}

export interface StateTransitionRecord {
  entityType: string;
  entityId: Uuid;
  action: string;
  fromState: string | null;
  toState: string;
  occurredAt: Date;
  reason: string | null;
}

/** Convert a plain value (Dates, nested objects) to JSON-safe data for events and audit. */
export function toJson<T>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value ?? {})) as JsonObject;
}

export interface AggregateMeta {
  /** e.g. "Item" */
  aggregateType: string;
  /** "mom.<service-context>.<entity>", e.g. "mom.product_definition.item" */
  eventPrefix: string;
  /**
   * Reference-data aggregates publish their latest snapshot to a compacted
   * "<prefix>.state.v1" topic so other services can keep local projections
   * (event-carried state transfer, docs/09 §9.6).
   */
  publishesState: boolean;
}

/**
 * Base for aggregates. Persistence-ignorant: repositories map rows to instances
 * with `rehydrate` and use `persistedVersion` for optimistic locking
 * (`UPDATE ... WHERE version = persistedVersion`).
 */
export abstract class AggregateRoot {
  abstract readonly meta: AggregateMeta;

  id: Uuid;
  tenantId: Uuid;
  version: number;

  private pendingEvents: DomainEvent[] = [];
  private pendingTransitions: StateTransitionRecord[] = [];
  private touched = false;
  private isNewFlag = false;
  private persisted: number;

  protected constructor(id: Uuid, tenantId: Uuid, version: number) {
    this.id = id;
    this.tenantId = tenantId;
    this.version = version;
    this.persisted = version;
  }

  /** Full public state for the compacted state topic (override when publishing state). */
  stateSnapshot(): JsonObject {
    throw new Error(`${this.meta.aggregateType} does not publish state`);
  }

  get isNew(): boolean {
    return this.isNewFlag;
  }

  /** Version currently stored in the database (guard for optimistic locking). */
  get persistedVersion(): number {
    return this.persisted;
  }

  protected markNew(): void {
    this.isNewFlag = true;
  }

  /** Bump `version` once per unit of work (first change since load or last save). */
  private touch(): void {
    if (this.touched) return;
    if (!this.isNewFlag) this.version += 1;
    this.touched = true;
  }

  protected recordEvent(
    name: string,
    occurredAt: Date,
    data: unknown = {},
    options: { siteId?: Uuid | null; majorVersion?: number } = {},
  ): void {
    this.touch();
    this.pendingEvents.push({
      type: `${this.meta.eventPrefix}.${name}.v${options.majorVersion ?? 1}`,
      aggregateType: this.meta.aggregateType,
      aggregateId: this.id,
      aggregateVersion: this.version,
      occurredAt,
      data: toJson(data),
      siteId: options.siteId ?? null,
    });
  }

  protected recordTransition(
    action: string,
    fromState: string | null,
    toState: string,
    occurredAt: Date,
    reason: string | null = null,
  ): void {
    this.pendingTransitions.push({
      entityType: this.meta.aggregateType,
      entityId: this.id,
      action,
      fromState,
      toState,
      occurredAt,
      reason,
    });
  }

  /** Called by repositories after a successful INSERT/UPDATE. */
  markPersisted(): void {
    this.isNewFlag = false;
    this.touched = false;
    this.persisted = this.version;
  }

  /** Hand pending events to the persistence pipeline. */
  pullEvents(): DomainEvent[] {
    const events = this.pendingEvents;
    this.pendingEvents = [];
    return events;
  }

  pullTransitions(): StateTransitionRecord[] {
    const transitions = this.pendingTransitions;
    this.pendingTransitions = [];
    return transitions;
  }
}
