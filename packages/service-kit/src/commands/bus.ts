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
import { pgError, principalScope, type Database, type SessionScope, type Tx } from '../db/database';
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

/** Field-level change set recorded in the audit log: `{ field: { from, to } }`. */
export type ChangeSet = Record<string, { from: unknown; to: unknown }>;

/** Compare two flat snapshots and return the fields that differ. */
export function diffSnapshots(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): ChangeSet {
  const changes: ChangeSet = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const from = before[key] ?? null;
    const to = after[key] ?? null;
    if (canonicalJson(from) !== canonicalJson(to)) changes[key] = { from, to };
  }
  return changes;
}

export interface AuditResource {
  resourceType: string;
  resourceId: string | null;
  changes?: ChangeSet | null;
}

export class CommandContext {
  readonly tracked: AggregateRoot[] = [];
  auditResource: AuditResource | null = null;

  constructor(
    readonly principal: Principal,
    readonly meta: CommandMetadata,
    readonly tx: Tx,
    readonly now: Date,
    /** The organization the command runs in (usually the principal's). */
    readonly tenantId: string = principal.tenantId,
  ) {}

  /** Register an aggregate whose events and transitions must be persisted. */
  track(aggregate: AggregateRoot): void {
    if (!this.tracked.includes(aggregate)) this.tracked.push(aggregate);
  }

  /**
   * Describe what the command changed, for the audit log. Defaults to the first
   * tracked aggregate without field changes.
   */
  audit(resource: AuditResource): void {
    this.auditResource = resource;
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
  /**
   * Permission checked before the handler runs. `null` = any authenticated user;
   * the handler then enforces its own rule (e.g. "only the invitee").
   */
  permission: string | null;
  schema: S;
  /**
   * Organization the command runs in, when it is not the principal's active one
   * (creating an organization, answering an invitation). The resulting
   * transaction, audit and events belong to that organization.
   */
  tenantId?: (payload: z.output<S>, principal: Principal, meta: CommandMetadata) => string;
  successStatus?: number;
  approvalPoint?: string;
  /**
   * Permission whose plant grants scope the command's transaction (`app.site_ids`).
   * Defaults to the bus's `sitePermission`.
   */
  scopePermission?: string;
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
  /**
   * Plant scope of every command transaction (`app.site_ids`): the plants where the
   * principal holds this permission. Unset = all plants (services without plant RLS).
   */
  sitePermission?: string;
}

export class CommandBus {
  private readonly clock: Clock;
  private readonly gate: ApprovalGate;
  private readonly ttlMs: number;
  private readonly sitePermission: string | null;
  private readonly definitions = new Map<string, CommandDefinition>();

  constructor(
    private readonly db: Database,
    options: CommandBusOptions = {},
  ) {
    this.clock = options.clock ?? new SystemClock();
    this.gate = options.approvalGate ?? noApprovalGate;
    this.ttlMs = options.idempotencyTtlMs ?? 7 * 24 * 3600 * 1000;
    this.sitePermission = options.sitePermission ?? null;
  }

  /** Session scope of a command transaction: organization, user and plants. */
  private scope(principal: Principal, tenantId: string, command?: CommandDefinition): SessionScope {
    const permission = command?.scopePermission ?? this.sitePermission;
    return { ...principalScope(principal, permission), tenantId };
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

    const tenantId = command.tenantId
      ? command.tenantId(payload, principal, meta)
      : principal.tenantId;
    if (!tenantId) {
      throw new PermissionDenied('Choose an organization first', { code: 'ORGANIZATION_REQUIRED' });
    }
    const scope = this.scope(principal, tenantId, command as CommandDefinition);

    try {
      if (command.permission !== null) {
        const siteId = command.siteId
          ? command.siteId(payload)
          : ((payload as { site_id?: unknown }).site_id as string | undefined);
        if (!principal.can(command.permission, typeof siteId === 'string' ? siteId : null)) {
          throw new PermissionDenied(`Missing permission ${command.permission}`, {
            details: { permission: command.permission },
          });
        }
      }
      return await this.run(command, payload, principal, meta, tenantId);
    } catch (error) {
      if (error instanceof DryRunRollback) return error.result;
      const pg = pgError(error);
      if (pg?.code === '23505') {
        if (pg.constraint === IDEMPOTENCY_PK && meta.idempotencyKey) {
          // A concurrent request with the same key won the race; replay its result.
          const replay = await this.db.tenantTx(scope, (tx) =>
            this.findReplay(tx, command, payload, principal, meta, tenantId),
          );
          if (replay) return replay;
        }
        const conflict = new Conflict('The change conflicts with existing data', {
          code: 'UNIQUE_VIOLATION',
          details: { constraint: pg.constraint ?? null },
        });
        await this.auditRejection(command, payload, principal, meta, conflict, tenantId);
        throw conflict;
      }
      if (pg?.code === '42501') {
        // Row-level security refused the write: the database's authorization agrees
        // with ours only if this never happens. Report it as a permission error.
        const denied = new PermissionDenied('The database refused this change', {
          code: 'PERMISSION_DENIED',
        });
        await this.auditRejection(command, payload, principal, meta, denied, tenantId);
        throw denied;
      }
      if (error instanceof DomainError) {
        await this.auditRejection(command, payload, principal, meta, error, tenantId);
      }
      throw error;
    }
  }

  private async run<S extends z.ZodType>(
    command: CommandDefinition<S>,
    payload: z.output<S>,
    principal: Principal,
    meta: CommandMetadata,
    tenantId: string,
  ): Promise<CommandResult> {
    const now = this.clock.now();
    const requestHash = hashRequest(command.type, payload);
    const successStatus = command.successStatus ?? 200;
    const scope = this.scope(principal, tenantId, command as CommandDefinition);

    return this.db.tenantTx(scope, async (tx) => {
      if (meta.idempotencyKey && !meta.dryRun) {
        const replay = await this.findReplay(
          tx,
          command,
          payload,
          principal,
          meta,
          tenantId,
          requestHash,
        );
        if (replay) return replay;
      }

      const ctx = new CommandContext(principal, meta, tx, now, tenantId);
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
        tenantId,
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
            tenantId,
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
      const first = ctx.tracked[0];
      const resource =
        ctx.auditResource ??
        (first ? { resourceType: first.meta.aggregateType, resourceId: first.id } : null);
      await tx.insert(platform.auditRecord).values(
        auditValues(command, payload, principal, meta, now, 'executed', tenantId, {
          result: data,
          resource,
        }),
      );
      if (meta.idempotencyKey) {
        await tx.insert(platform.idempotencyRecord).values({
          tenantId,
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
    tenantId: string,
    requestHash = hashRequest(command.type, payload),
  ): Promise<CommandResult | null> {
    const record = this.db.platform.idempotencyRecord;
    const [row] = await tx
      .select()
      .from(record)
      .where(
        and(
          eq(record.tenantId, tenantId),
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
    tenantId: string,
  ): Promise<void> {
    if (meta.dryRun) return;
    const errorDoc = toJson({
      code: error.code,
      message: error.message,
      violations: error.violations,
      details: error.details,
    });
    const scope = this.scope(principal, tenantId, command as CommandDefinition);
    try {
      await this.db.tenantTx(scope, async (tx) => {
        await tx.insert(this.db.platform.auditRecord).values(
          auditValues(command, payload, principal, meta, this.clock.now(), 'rejected', tenantId, {
            error: errorDoc,
          }),
        );
      });
    } catch (auditError) {
      // Never hide the original rejection (e.g. the organization does not exist,
      // so its audit row cannot reference it). Log and move on.
      console.warn(`could not audit rejected ${command.type}`, (auditError as Error).message);
    }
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
  tenantId: string,
  extra: { result?: JsonObject; error?: JsonObject; resource?: AuditResource | null },
) {
  return {
    id: uuid7(),
    tenantId,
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
    resourceType: extra.resource?.resourceType ?? null,
    resourceId: extra.resource?.resourceId ?? null,
    changes: extra.resource?.changes ? toJson(extra.resource.changes) : null,
    recordedAt: now,
  };
}
