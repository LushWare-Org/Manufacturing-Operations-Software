/** Shared controller plumbing (same shape as the other services): permission-scoped reads and commands. */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { NotFound, PermissionDenied, type Clock, type JsonObject } from '@mom/kernel';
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
import { systemEnv, type Env } from '../application/events';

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

  /**
   * Read organization data (configuration, the supplier master) that any of several roles needs.
   * Plant-owned rows read inside are still limited to the plants of the first permission held.
   */
  readAny<T>(
    principal: Principal,
    permissions: readonly string[],
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    const held = permissions.find((p) => principal.hasAnyPermission(p));
    if (!held) {
      throw new PermissionDenied(`Missing one of ${permissions.join(', ')}`, {
        details: { permissions: [...permissions] },
      });
    }
    return this.db.tenantTx(principalScope(principal, held), fn);
  }

  /**
   * Read the caller's own work (their tasks, notifications, delegations) across every plant: the
   * query itself filters by the caller, so no plant scope is applied.
   */
  readMine<T>(principal: Principal, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.tenantTx(principalScope(principal, null), fn);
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

/** Request body as an object (commands validate it; this only lets path params be merged in). */
export const body = (b: unknown) =>
  b && typeof b === 'object' ? (b as Record<string, unknown>) : {};

/** Sets the ETag of a detail view that carries a version, and returns the view. */
export function withEtag<T extends { version?: number }>(reply: FastifyReply, view: T): T {
  if (typeof view.version === 'number') etag(reply, view.version);
  return view;
}

export const BASE = 'api/v1/workflow';
export const at = (path: string) => (d: JsonObject) => `/${BASE}/${path}/${String(d.id)}`;

/** An environment for computations that read through the command layer but store nothing. */
export const readEnv = (tx: Tx, principal: Principal, now: Date): Env => ({
  ...systemEnv(tx, principal.tenantId, now, () => undefined),
});
