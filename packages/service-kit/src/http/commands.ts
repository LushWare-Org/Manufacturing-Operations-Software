/**
 * HTTP → command bridge.
 *
 * Standard command headers (docs/03 §3.6):
 * - `Idempotency-Key`: required on every command
 * - `If-Match`: expected aggregate version for mutations of existing aggregates
 * - `X-Correlation-Id`: optional, lets callers (e.g. agents) group causal chains
 * - `X-Change-Reason`: optional free-text reason recorded in audit/transition log
 * - `?dry_run=true`: validate and return the projected result without committing
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { PreconditionRequired, ValidationFailed, isUuid, type JsonObject } from '@mom/kernel';
import {
  commandMetadata,
  type CommandBus,
  type CommandDefinition,
  type CommandMetadata,
} from '../commands/bus';
import type { Principal } from '../identity/principal';

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

export function parseIfMatch(value: string | undefined): number | null {
  if (value === undefined) return null;
  const cleaned = value.trim().replace(/^W\//, '').replace(/"/g, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new PreconditionRequired('If-Match must be the resource version ETag');
  }
  return Number(cleaned);
}

export function metadataFromRequest(request: FastifyRequest, versioned: boolean): CommandMetadata {
  const query = (request.query ?? {}) as Record<string, string | undefined>;
  const dryRun = ['true', '1'].includes(String(query.dry_run ?? '').toLowerCase());
  const idempotencyKey = header(request, 'idempotency-key') ?? null;
  if (!idempotencyKey && !dryRun) {
    throw new PreconditionRequired('Idempotency-Key header is required for commands', {
      code: 'IDEMPOTENCY_KEY_REQUIRED',
    });
  }
  if (idempotencyKey && idempotencyKey.length > 200) {
    throw new ValidationFailed('Idempotency-Key is too long', {
      violations: [
        { field: 'Idempotency-Key', message: 'At most 200 characters', code: 'TOO_LONG' },
      ],
    });
  }
  const expectedVersion = parseIfMatch(header(request, 'if-match'));
  if (versioned && expectedVersion === null) {
    throw new PreconditionRequired('If-Match header is required to modify this resource');
  }
  const correlationId = header(request, 'x-correlation-id') ?? null;
  if (correlationId && !isUuid(correlationId)) {
    throw new ValidationFailed('X-Correlation-Id must be a UUID', {
      violations: [{ field: 'X-Correlation-Id', message: 'Must be a UUID', code: 'INVALID_UUID' }],
    });
  }
  return commandMetadata({
    idempotencyKey,
    correlationId,
    expectedVersion,
    reason: header(request, 'x-change-reason') ?? null,
    dryRun,
    client: { ip: request.ip, user_agent: header(request, 'user-agent') ?? null },
  });
}

/** Execute a command for an HTTP request and set the standard response headers. */
export async function runCommand<S extends z.ZodType>(
  bus: CommandBus,
  command: CommandDefinition<S>,
  payload: unknown,
  principal: Principal,
  request: FastifyRequest,
  reply: FastifyReply,
  options: { versioned?: boolean; location?: (data: JsonObject) => string } = {},
): Promise<JsonObject> {
  const result = await bus.execute(
    command,
    payload,
    principal,
    metadataFromRequest(request, options.versioned ?? false),
  );
  reply.status(result.statusCode);
  reply.header('x-command-id', result.commandId);
  reply.header('x-command-status', result.status);
  if (result.status === 'replayed') reply.header('idempotent-replayed', 'true');
  if (typeof result.data.version === 'number') reply.header('etag', `"${result.data.version}"`);
  if (result.statusCode === 201 && options.location)
    reply.header('location', options.location(result.data));
  return result.data;
}
