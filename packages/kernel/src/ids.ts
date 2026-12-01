/**
 * Identifier generation.
 *
 * All entity IDs are UUIDv7 (RFC 9562): time-ordered, so they index well and sort
 * by creation time, and safe to generate on offline devices (ADR-011).
 */
import { v7, validate, version } from 'uuid';

export type Uuid = string;

export function uuid7(): Uuid {
  return v7();
}

export function isUuid(value: unknown): value is Uuid {
  return typeof value === 'string' && validate(value);
}

/** Unix-millisecond timestamp embedded in a UUIDv7. */
export function uuid7TimestampMs(value: Uuid): number {
  if (!validate(value) || version(value) !== 7) {
    throw new Error(`not a UUIDv7: ${value}`);
  }
  return parseInt(value.replace(/-/g, '').slice(0, 12), 16);
}
