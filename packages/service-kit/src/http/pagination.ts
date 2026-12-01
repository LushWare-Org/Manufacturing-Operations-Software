/**
 * Keyset (cursor) pagination over UUIDv7 primary keys.
 *
 * UUIDv7 ids are time-ordered, so `ORDER BY id` is creation order and the cursor
 * is simply the last id seen. This stays stable under concurrent inserts.
 */
import { ValidationFailed } from '@mom/kernel';

export function encodeCursor(lastId: string): string {
  return Buffer.from(lastId.replace(/-/g, ''), 'hex').toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): string | null {
  if (!cursor) return null;
  const hex = Buffer.from(cursor, 'base64url').toString('hex');
  if (hex.length !== 32) throw new ValidationFailed('Invalid cursor', { code: 'INVALID_CURSOR' });
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Fetch `limit + 1` rows, then call this to build the page. */
export function toPage<T, R extends { id: string }>(
  rows: R[],
  limit: number,
  view: (row: R) => T,
): { items: T[]; next_cursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(view),
    next_cursor: rows.length > limit && last ? encodeCursor(last.id) : null,
  };
}
