/**
 * Command bus: the single write path for every state change (ADR-004).
 *
 * UI, integrations, edge connectors and future agents all execute named
 * commands through this pipeline:
 *
 *   validate payload (Zod)
 *     → authorize (permission x site scope)
 *     → idempotency lookup (replay stored response)
 *     → approval gate (policy engine plugs in here)
 *     → handler (loads aggregates, enforces invariants, saves, records events)
 *     → [dry_run: roll back and return projected result]
 *     → outbox events + state snapshots + transition log + audit + idempotency record
 *     → COMMIT (atomic)
 *
 * Rejected commands (domain errors, permission denials) are audited too, in a
 * separate transaction. Rejected attempts matter for security reviews and,
 * later, for evaluating agent behaviour.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { type z } from 'zod';
import {
  Conflict,
  DomainError,
  IdempotencyKeyReused,
  PermissionDenied,
  SystemClock,
  ValidationFailed,
  VersionConflict,
  toJson,
  uuid7,
  type AggregateRoot,
  type Clock,
  type JsonObject,
  type StateTransitionRecord,
} from '@mom/kernel';
import { pgError, type Database, type Tx } from '../db/database';
import { IDEMPOTENCY_PK } from '../db/platform-tables';
import { wrapEvent, type EventEnvelope } from '../events/envelope';
import { appendToOutbox } from '../events/outbox';
import { stateType } from '../events/topics';
import type { Principal } from '../identity/principal';

export interface CommandMetadata {
  commandId: string;
  idempotencyKey: string | null;
  correlationId: string | null;
  expectedVersion: number | null;
  reason: string | null;
  dryRun: boolean;
  client: Record<string, unknown> | null;
}

export function commandMetadata(partial: Partial<CommandMetadata> = {}): CommandMetadata {
  return {
    commandId: uuid7(),
    idempotencyKey: null,
    correlationId: null,
    expectedVersion: null,
    reason: null,
    dryRun: false,
    client: null,
    ...partial,
  };
}

export class CommandContext {
  readonly tracked: AggregateRoot[] = [];

  constructor(
    readonly principal: Principal,
    readonly meta: CommandMetadata,
    readonly tx: Tx,
    readonly now: Date,
  ) {}

  get tenantId(): string {
    return this.principal.tenantId;
  }

  /** Register an aggregate whose events and transitions must be persisted. */
  track(aggregate: AggregateRoot): void {
    if (!this.tracked.includes(aggregate)) this.tracked.push(aggregate);
  }

  /** Enforce If-Match / expectedVersion against the loaded aggregate. */
  requireVersion(aggregate: AggregateRoot): void {
    const expected = this.meta.expectedVersion;
    if (expected !== null && aggregate.version !== expected) {
      throw new VersionConflict(
        `${aggregate.meta.aggregateType} was modified (expected version ${expected}, current ${aggregate.version})`,
        { details: { expected_version: expected, current_version: aggregate.version } },
      );
    }
  }
}

export interface CommandDefinition<S extends z.ZodType = z.ZodType> {
  /** e.g. "product_definition.CreateItem.v1" */
  type: string;
  permission: string;
  schema: S;
  successStatus?: number;
  approvalPoint?: string;
  /** Site the command acts on (for site-scoped principals). Defaults to payload.site_id. */
  siteId?: (payload: z.output<S>) => string | null | undefined;
  handle(payload: z.output<S>, ctx: CommandContext): Promise<object>;
}

export function defineCommand<S extends z.ZodType>(
  definition: CommandDefinition<S>,
): CommandDefinition<S> {
  return definition;
}

export interface ApprovalDecision {
  required: boolean;
  policyId?: string;
  reason?: string;
}

/**
 * Approval gate port. The configurable policy engine (conditions, approver
 * rules, SLAs, escalation) lands in Phase 1 sprint 4; until then every command
 * passes, but the seam is already part of the pipeline.
 */
export interface ApprovalGate {
  evaluate(
    command: CommandDefinition,
    payload: unknown,
    ctx: CommandContext,
  ): Promise<ApprovalDecision>;
}

export const noApprovalGate: ApprovalGate = { evaluate: async () => ({ required: false }) };

export interface CommandResult {
  commandId: string;
  commandType: string;
  status: 'executed' | 'dry_run' | 'replayed';
  statusCode: number;
  data: JsonObject;
  events: { id: string; type: string }[];
}

class DryRunRollback extends Error {
  constructor(readonly result: CommandResult) {
    super('dry run');
  }
}

/** Stable JSON (sorted keys) so equal payloads hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function zodViolations(error: z.ZodError) {
  return error.issues.map((issue) => ({
    field: issue.path.map(String).join('.'),
    message: issue.message,
    code: issue.code.toUpperCase(),
  }));
}

export interface CommandBusOptions {
  clock?: Clock;
  approvalGate?: ApprovalGate;
  idempotencyTtlMs?: number;
}

export class CommandBus {
  private readonly clock: Clock;
  private readonly gate: ApprovalGate;
  private readonly ttlMs: number;
  private readonly definitions = new Map<string, CommandDefinition>();

  constructor(
    private readonly db: Database,
    options: CommandBusOptions = {},
  ) {
    this.clock = options.clock ?? new SystemClock();
    this.gate = options.approvalGate ?? noApprovalGate;
    this.ttlMs = options.idempotencyTtlMs ?? 7 * 24 * 3600 * 1000;
  }

  register(...definitions: CommandDefinition[]): this {
    for (const d of definitions) {
      if (this.definitions.has(d.type)) throw new Error(`command already registered: ${d.type}`);
      this.definitions.set(d.type, d);
    }
    return this;
  }

  get registered(): string[] {
    return [...this.definitions.keys()].sort();
  }

  async execute<S extends z.ZodType>(
    command: CommandDefinition<S>,
    rawPayload: unknown,
    principal: Principal,
    meta: CommandMetadata = commandMetadata(),
  ): Promise<CommandResult> {
    if (this.definitions.get(command.type) !== command) {
      throw new Error(`no handler registered for ${command.type}`);
    }
    const parsed = command.schema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new ValidationFailed('Command validation failed', {
        violations: zodViolations(parsed.error),
      });
    }
    const payload = parsed.data as z.output<S>;

    try {
      const siteId = command.siteId
        ? command.siteId(payload)
        : ((payload as { site_id?: unknown }).site_id as string | undefined);
      if (!principal.can(command.permission, typeof siteId === 'string' ? siteId : null)) {
        throw new PermissionDenied(`Missing permission ${command.permission}`, {
          details: { permission: command.permission },
        });
      }
      return await this.run(command, payload, principal, meta);
    } catch (error) {
      if (error instanceof DryRunRollback) return error.result;
      const pg = pgError(error);
      if (pg?.code === '23505') {
        if (pg.constraint === IDEMPOTENCY_PK && meta.idempotencyKey) {
          // A concurrent request with the same key won the race; replay its result.
          const replay = await this.db.tenantTx(principal.tenantId, (tx) =>
            this.findReplay(tx, command, payload, principal, meta),
          );
          if (replay) return replay;
        }
        const conflict = new Conflict('The change conflicts with existing data', {
          code: 'UNIQUE_VIOLATION',
          details: { constraint: pg.constraint ?? null },
        });
        await this.auditRejection(command, payload, principal, meta, conflict);
        throw conflict;
      }
      if (error instanceof DomainError) {
        await this.auditRejection(command, payload, principal, meta, error);
      }
      throw error;
    }
  }

  private async run<S extends z.ZodType>(
    command: CommandDefinition<S>,
    payload: z.output<S>,
    principal: Principal,
    meta: CommandMetadata,
  ): Promise<CommandResult> {
    const now = this.clock.now();
    const requestHash = hashRequest(command.type, payload);
    const successStatus = command.successStatus ?? 200;

    return this.db.tenantTx(principal.tenantId, async (tx) => {
      if (meta.idempotencyKey && !meta.dryRun) {
        const replay = await this.findReplay(tx, command, payload, principal, meta, requestHash);
        if (replay) return replay;
      }

      const ctx = new CommandContext(principal, meta, tx, now);
      const decision = await this.gate.evaluate(command as CommandDefinition, payload, ctx);
      if (decision.required) {
        // Approval requests (202 Accepted + approval_request_id) arrive with the
        // policy engine in Phase 1 sprint 4.
        throw new PermissionDenied('This action requires approval', {
          code: 'APPROVAL_REQUIRED',
          details: {
            approval_point: command.approvalPoint ?? null,
            policy: decision.policyId ?? null,
          },
        });
      }

      const data = toJson(await command.handle(payload, ctx));

      const correlationId = meta.correlationId ?? meta.commandId;
      const actor = principal.asActor();
      const wrapOptions = {
        tenantId: principal.tenantId,
        commandId: meta.commandId,
        correlationId,
        actor,
      };
      const envelopes: EventEnvelope[] = [];
      const transitions: StateTransitionRecord[] = [];
      for (const aggregate of ctx.tracked) {
        const events = aggregate.pullEvents();
        for (const event of events) envelopes.push(wrapEvent(event, wrapOptions));
        const last = events.at(-1);
        if (last && aggregate.meta.publishesState) {
          // One snapshot per changed aggregate per command -> compacted topic.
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
      const eventRefs = envelopes
        .filter((e) => e.kind === 'event')
        .map((e) => ({ id: e.id, type: e.type }));

      if (meta.dryRun) {
        throw new DryRunRollback({
          commandId: meta.commandId,
          commandType: command.type,
          status: 'dry_run',
          statusCode: 200,
          data,
          events: eventRefs,
        });
      }

      const platform = this.db.platform;
      await appendToOutbox(tx, platform, envelopes, now);
      if (transitions.length > 0) {
        await tx.insert(platform.stateTransitionLog).values(
          transitions.map((t) => ({
            id: uuid7(),
            tenantId: principal.tenantId,
            entityType: t.entityType,
            entityId: t.entityId,
            action: t.action,
            fromState: t.fromState,
            toState: t.toState,
            reason: t.reason,
            commandId: meta.commandId,
            actorId: principal.id,
            occurredAt: t.occurredAt,
          })),
        );
      }
      await tx
        .insert(platform.auditRecord)
        .values(auditValues(command, payload, principal, meta, now, 'executed', { result: data }));
      if (meta.idempotencyKey) {
        await tx.insert(platform.idempotencyRecord).values({
          tenantId: principal.tenantId,
          principalId: principal.id,
          key: meta.idempotencyKey,
          commandType: command.type,
          requestHash,
          commandId: meta.commandId,
          statusCode: successStatus,
          response: { data, events: eventRefs },
          createdAt: now,
          expiresAt: new Date(now.getTime() + this.ttlMs),
        });
      }
      return {
        commandId: meta.commandId,
        commandType: command.type,
        status: 'executed' as const,
        statusCode: successStatus,
        data,
        events: eventRefs,
      };
    });
  }

  private async findReplay(
    tx: Tx,
    command: CommandDefinition,
    payload: unknown,
    principal: Principal,
    meta: CommandMetadata,
    requestHash = hashRequest(command.type, payload),
  ): Promise<CommandResult | null> {
    const record = this.db.platform.idempotencyRecord;
    const [row] = await tx
      .select()
      .from(record)
      .where(
        and(
          eq(record.tenantId, principal.tenantId),
          eq(record.principalId, principal.id),
          eq(record.key, meta.idempotencyKey ?? ''),
        ),
      )
      .limit(1);
    if (!row) return null;
    if (row.requestHash !== requestHash || row.commandType !== command.type) {
      throw new IdempotencyKeyReused('Idempotency-Key was already used for a different request', {
        details: { original_command_id: row.commandId },
      });
    }
    const response = row.response as { data: JsonObject; events?: { id: string; type: string }[] };
    return {
      commandId: row.commandId,
      commandType: row.commandType,
      status: 'replayed',
      statusCode: row.statusCode,
      data: response.data,
      events: response.events ?? [],
    };
  }

  private async auditRejection(
    command: CommandDefinition,
    payload: unknown,
    principal: Principal,
    meta: CommandMetadata,
    error: DomainError,
  ): Promise<void> {
    if (meta.dryRun) return;
    const errorDoc = toJson({
      code: error.code,
      message: error.message,
      violations: error.violations,
      details: error.details,
    });
    await this.db.tenantTx(principal.tenantId, async (tx) => {
      await tx.insert(this.db.platform.auditRecord).values(
        auditValues(command, payload, principal, meta, this.clock.now(), 'rejected', {
          error: errorDoc,
        }),
      );
    });
  }
}

function hashRequest(type: string, payload: unknown): string {
  return createHash('sha256')
    .update(`${type}:${canonicalJson(payload)}`)
    .digest('hex');
}

function auditValues(
  command: CommandDefinition,
  payload: unknown,
  principal: Principal,
  meta: CommandMetadata,
  now: Date,
  status: 'executed' | 'rejected',
  extra: { result?: JsonObject; error?: JsonObject },
) {
  return {
    id: uuid7(),
    tenantId: principal.tenantId,
    commandId: meta.commandId,
    commandType: command.type,
    status,
    actor: principal.asActor(),
    payload: toJson(payload),
    result: extra.result ?? null,
    error: extra.error ?? null,
    reason: meta.reason,
    correlationId: meta.correlationId ?? meta.commandId,
    idempotencyKey: meta.idempotencyKey,
    client: meta.client,
    recordedAt: now,
  };
}
