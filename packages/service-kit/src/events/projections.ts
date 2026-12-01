/**
 * Reference projections: local read-only copies of another service's data.
 *
 * Fed from compacted `*.state.v*` topics. Updates are version-guarded, so
 * redelivered or out-of-order snapshots never overwrite newer state. A service
 * validates references (e.g. "is this site active?") against its projection
 * instead of calling the owner synchronously (docs/09 §9.2 rule 6).
 *
 * A projection table must have `id` (PK), `tenantId`, `version` and `syncedAt`
 * columns, plus whatever fields `mapper` returns.
 */
import { getTableColumns, lt, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { CloudEvent } from '@mom/contracts';
import type { Tx } from '../db/database';
import type { EventHandler } from './consumer';

type ReferenceTable = PgTable & {
  id: PgColumn;
  tenantId: PgColumn;
  version: PgColumn;
  syncedAt: PgColumn;
};

export type FieldMapper = (data: Record<string, unknown>) => Record<string, unknown>;

export async function upsertReference(
  tx: Tx,
  table: ReferenceTable,
  event: CloudEvent,
  mapper: FieldMapper,
): Promise<void> {
  const values: Record<string, unknown> = {
    id: event.aggregateid,
    tenantId: event.tenantid,
    version: event.aggregateversion,
    syncedAt: new Date(),
    ...mapper(event.data),
  };
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  const set: Record<string, unknown> = {};
  for (const key of Object.keys(values)) {
    const column = columns[key];
    if (!column) throw new Error(`projection column ${key} not in table`);
    if (key !== 'id' && key !== 'tenantId') set[key] = sql.raw(`excluded."${column.name}"`);
  }
  await tx
    .insert(table)
    .values(values as never)
    .onConflictDoUpdate({
      target: table.id,
      set: set as never,
      setWhere: lt(table.version, sql.raw('excluded."version"')),
    });
}

export function referenceHandler(table: ReferenceTable, mapper: FieldMapper): EventHandler {
  return (event, tx) => upsertReference(tx, table, event, mapper);
}
