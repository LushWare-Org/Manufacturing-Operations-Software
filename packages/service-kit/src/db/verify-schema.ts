/**
 * Drift check: does the migrated database match the Drizzle table definitions?
 *
 * Migrations are hand-written SQL (RLS, grants and roles need full control), so
 * each service runs this in its integration tests and in CI. It compares, per
 * table: column set, SQL type and nullability.
 */
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import pg from 'pg';

export interface SchemaDifference {
  table: string;
  column?: string;
  problem: string;
}

function normalizeType(type: string): string {
  return type
    .toLowerCase()
    .replace(/^character varying/, 'varchar')
    .replace(/^timestamp\((\d)\) with time zone/, 'timestamp with time zone')
    .replace(/^timestamptz$/, 'timestamp with time zone')
    .replace(/^time without time zone$/, 'time')
    .replace(/,\s+/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function verifySchema(
  ownerUrl: string,
  tables: PgTable[],
): Promise<SchemaDifference[]> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  const differences: SchemaDifference[] = [];
  try {
    for (const table of tables) {
      const config = getTableConfig(table);
      const schema = config.schema ?? 'public';
      const qualified = `${schema}.${config.name}`;
      const { rows } = await client.query<{ name: string; type: string; not_null: boolean }>(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped`,
        [schema, config.name],
      );
      if (rows.length === 0) {
        differences.push({ table: qualified, problem: 'table missing in database' });
        continue;
      }
      const actual = new Map(rows.map((r) => [r.name, r]));
      for (const column of config.columns) {
        const found = actual.get(column.name);
        actual.delete(column.name);
        if (!found) {
          differences.push({
            table: qualified,
            column: column.name,
            problem: 'column missing in database',
          });
          continue;
        }
        const expectedType = normalizeType(column.getSQLType());
        const actualType = normalizeType(found.type);
        if (expectedType !== actualType) {
          differences.push({
            table: qualified,
            column: column.name,
            problem: `type ${actualType} in database, ${expectedType} in model`,
          });
        }
        const expectedNotNull = column.notNull || column.primary;
        if (expectedNotNull !== found.not_null) {
          differences.push({
            table: qualified,
            column: column.name,
            problem: `nullability differs (database NOT NULL=${found.not_null})`,
          });
        }
      }
      for (const extra of actual.keys()) {
        differences.push({ table: qualified, column: extra, problem: 'column not in model' });
      }
    }
  } finally {
    await client.end();
  }
  return differences;
}
