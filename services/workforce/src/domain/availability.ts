/**
 * Employee availability over a window (plan §4.8). Precedence, highest first:
 * leave / absence / training / unavailable (approved periods) > absent (attendance) >
 * assigned (exclusive task or scheduled workstation) > restricted > available (rostered) >
 * off_shift.
 */
import type { EmployeeAvailabilityStatus } from '@mom/contracts';
import { minutesBetween } from './time';

export interface TimedFact {
  start: Date;
  end: Date;
  reference: string | null;
}

export interface AvailabilityInput {
  from: Date;
  to: Date;
  roster: TimedFact[];
  /** Approved periods by type. */
  periods: (TimedFact & { type: string })[];
  attendanceAbsent: TimedFact[];
  assignments: TimedFact[];
}

export interface Segment {
  status: EmployeeAvailabilityStatus;
  start: Date;
  end: Date;
  reference: string | null;
}

const PERIOD_STATUS: Record<string, EmployeeAvailabilityStatus> = {
  leave: 'on_leave',
  absence: 'absent',
  training: 'training',
  temporarily_unavailable: 'unavailable',
  other: 'unavailable',
  restricted: 'restricted',
};

const covers = (f: TimedFact, t: number) => f.start.getTime() <= t && t < f.end.getTime();

function statusAt(
  input: AvailabilityInput,
  t: number,
): { status: EmployeeAvailabilityStatus; reference: string | null } {
  const blocking = input.periods.find((p) => p.type !== 'restricted' && covers(p, t));
  if (blocking)
    return { status: PERIOD_STATUS[blocking.type] ?? 'unavailable', reference: blocking.reference };
  const absent = input.attendanceAbsent.find((a) => covers(a, t));
  if (absent) return { status: 'absent', reference: absent.reference };
  const assigned = input.assignments.find((a) => covers(a, t));
  if (assigned) return { status: 'assigned', reference: assigned.reference };
  const restricted = input.periods.find((p) => p.type === 'restricted' && covers(p, t));
  if (restricted) return { status: 'restricted', reference: restricted.reference };
  const shift = input.roster.find((r) => covers(r, t));
  if (shift) return { status: 'available', reference: shift.reference };
  return { status: 'off_shift', reference: null };
}

export function availabilitySegments(input: AvailabilityInput): Segment[] {
  const from = input.from.getTime();
  const to = input.to.getTime();
  if (to <= from) return [];
  const points = new Set<number>([from, to]);
  for (const f of [
    ...input.roster,
    ...input.periods,
    ...input.attendanceAbsent,
    ...input.assignments,
  ]) {
    for (const t of [f.start.getTime(), f.end.getTime()]) if (t > from && t < to) points.add(t);
  }
  const sorted = [...points].sort((a, b) => a - b);
  const segments: Segment[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const s = sorted[i]!;
    const e = sorted[i + 1]!;
    const { status, reference } = statusAt(input, s);
    const last = segments.at(-1);
    if (last && last.status === status && last.reference === reference) last.end = new Date(e);
    else segments.push({ status, start: new Date(s), end: new Date(e), reference });
  }
  return segments;
}

export function availableMinutes(segments: Segment[]): number {
  return segments
    .filter((s) => s.status === 'available' || s.status === 'restricted')
    .reduce((sum, s) => sum + minutesBetween(s.start, s.end), 0);
}
