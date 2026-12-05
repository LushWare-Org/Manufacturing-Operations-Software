/** Shared controller plumbing: permission-scoped read transactions and command execution. */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { NotFound, type Clock, type JsonObject } from '@mom/kernel';
import {
  principalScope,
  requirePermission,
  runCommand,
  type CommandBus,
  type CommandDefinition,
  type Database,
  type Principal,
  type Tx,
} from '@mom/service-kit';

export class Api {
  constructor(
    readonly db: Database,
    readonly bus: CommandBus,
    readonly clock: Clock,
  ) {}

  now(): Date {
    return this.clock.now();
  }

  /** Read in the plants where the caller holds `permission` (RLS filters the rest). */
  read<T>(principal: Principal, permission: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    requirePermission(principal, permission, { anySite: true });
    return this.db.tenantTx(principalScope(principal, permission), fn);
  }

  run(
    command: CommandDefinition,
    payload: unknown,
    principal: Principal,
    request: FastifyRequest,
    reply: FastifyReply,
    options: { versioned?: boolean; location?: (data: JsonObject) => string } = {},
  ) {
    return runCommand(this.bus, command, payload, principal, request, reply, options);
  }
}

export function checkAction<T extends string>(action: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(action)) {
    throw new NotFound(`Unknown action '${action}'`, { code: 'ACTION_NOT_FOUND' });
  }
  return action as T;
}

export function etag(reply: FastifyReply, version: number) {
  reply.header('etag', `"${version}"`);
}
