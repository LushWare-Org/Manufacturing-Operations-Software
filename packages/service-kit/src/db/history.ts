/**
 * Status history from the state transition log the command bus writes in every
 * command transaction. Services expose it per entity instead of keeping their own
 * `*_status_history` tables.
 */
import { asc, inArray } from 'drizzle-orm';
import type { Queryable } from './database';
import type { PlatformTables } from './platform-tables';

export interface TransitionView {
  id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  from_state: string | null;
  to_state: string;
  reason: string | null;
  actor_id: string;
  command_id: string;
  occurred_at: string;
}

/** Transitions of the given entities, oldest first (tenant-scoped by RLS). */
export async function transitionHistory(
  db: Queryable,
  platform: PlatformTables,
  entityIds: readonly string[],
): Promise<TransitionView[]> {
  if (entityIds.length === 0) return [];
  const log = platform.stateTransitionLog;
  const rows = await db
    .select()
    .from(log)
    .where(inArray(log.entityId, [...entityIds]))
    .orderBy(asc(log.occurredAt), asc(log.id));
  return rows.map((r) => ({
    id: r.id,
    entity_type: r.entityType,
    entity_id: r.entityId,
    action: r.action,
    from_state: r.fromState,
    to_state: r.toState,
    reason: r.reason,
    actor_id: r.actorId,
    command_id: r.commandId,
    occurred_at: r.occurredAt.toISOString(),
  }));
}
