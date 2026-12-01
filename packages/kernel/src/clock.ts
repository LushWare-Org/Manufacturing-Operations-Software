/**
 * Time abstraction.
 *
 * Domain code never calls `new Date()` directly; it receives a Clock. Tests use
 * `FixedClock` to time-travel (e.g. simulating 12 months of PM generation).
 * All instants are UTC; site time zones are applied only for calendar/shift logic.
 */

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

/** Deterministic clock for tests. Advance explicitly with `advance`. */
export class FixedClock implements Clock {
  private current: number;

  constructor(start: Date) {
    if (Number.isNaN(start.getTime())) throw new Error('FixedClock requires a valid date');
    this.current = start.getTime();
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }

  set(value: Date): void {
    if (Number.isNaN(value.getTime())) throw new Error('FixedClock requires a valid date');
    this.current = value.getTime();
  }
}

/** True for IANA time zone names known to the runtime (e.g. "Asia/Colombo", "UTC"). */
export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}
