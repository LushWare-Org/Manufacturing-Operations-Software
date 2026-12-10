/**
 * Raw SQL helpers. Rows come back with snake_case keys (matching the API contract); the
 * driver returns timestamptz/date as text, so `iso()` / `day()` normalise them.
 */
import { sql, type SQL } from 'drizzle-orm';
import type { Queryable } from '@mom/service-kit';

export type Row = Record<string, unknown>;

export async function rows<T = Row>(db: Queryable, query: SQL): Promise<T[]> {
  const result = await db.execute(query);
  return result.rows as T[];
}

export async function one<T = Row>(db: Queryable, query: SQL): Promise<T | null> {
  return (await rows<T>(db, query))[0] ?? null;
}

const PG_TS = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))?$/;

/** Parse a timestamptz value (Date or PostgreSQL text) to a Date. */
export function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const m = PG_TS.exec(text);
  if (m) return new Date(`${m[1]}T${m[2]}${m[3]}:${m[4] ?? '00'}`);
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) throw new Error(`not a timestamp: ${text}`);
  return d;
}

export const toDateOrNull = (value: unknown): Date | null =>
  value === null || value === undefined ? null : toDate(value);

/** ISO-8601 instant for API responses. */
export const iso = (value: unknown): string => toDate(value).toISOString();
export const isoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : iso(value);

/** 'YYYY-MM-DD' for date columns. */
export const day = (value: unknown): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
export const dayOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : day(value);

/** 'HH:MM' for time columns. */
export const hhmm = (value: unknown): string => String(value).slice(0, 5);

/** SQL uuid[] literal parameter. */
export const uuidArray = (ids: readonly string[]) => sql`${`{${ids.join(',')}}`}::uuid[]`;
export const textArray = (values: readonly string[]) =>
  sql`${`{${values.map((v) => `"${v.replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[]`;

export const escapeLike = (value: string) => value.replace(/[%_\\]/g, '\\$&');

/** Join non-empty SQL conditions with AND (TRUE when none). */
export function where(conditions: (SQL | null | undefined | false)[]): SQL {
  const parts = conditions.filter((c): c is SQL => Boolean(c));
  return parts.length === 0 ? sql`TRUE` : sql.join(parts, sql` AND `);
}

export const csv = (value: string | undefined) =>
  value
    ? value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

/**
 * Runs queries one after another and returns their results in order. A transaction is a single
 * connection: queries started together would only queue in the driver (which pg deprecates), so
 * they are awaited in turn instead of with Promise.all.
 */
export async function inSequence<T extends readonly unknown[] | []>(tasks: {
  [K in keyof T]: () => Promise<T[K]>;
}): Promise<{ -readonly [K in keyof T]: T[K] }> {
  const out: unknown[] = [];
  for (const task of tasks as readonly (() => Promise<unknown>)[]) out.push(await task());
  return out as { -readonly [K in keyof T]: T[K] };
}
