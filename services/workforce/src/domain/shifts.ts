/**
 * Shift templates, dated instances and roster resolution (plan §4.5).
 * Templates hold local times; instances hold instants computed in the plant's time zone.
 */
import { ErrorCollector, ValidationFailed } from '@mom/kernel';
import { addDays, addMinutes, daysBetween, minutesBetween, parseTime, zonedInstant } from './time';

export interface BreakTemplate {
  name: string;
  start_offset_minutes: number;
  duration_minutes: number;
  is_paid: boolean;
}

export interface ShiftTemplate {
  start_time: string;
  end_time: string;
  breaks: BreakTemplate[];
}

/** Nominal duration (local clock) and whether the shift ends on the next day. */
export function shiftShape(startTime: string, endTime: string) {
  const start = parseTime(startTime);
  const end = parseTime(endTime);
  const crossesMidnight = end <= start;
  const duration = crossesMidnight ? end - start + 1440 : end - start;
  return { crossesMidnight, durationMinutes: duration };
}

/** Breaks must lie inside the shift and must not overlap (SHIFT_INVALID). */
export function validateShift(template: ShiftTemplate): void {
  const { durationMinutes } = shiftShape(template.start_time, template.end_time);
  const errors = new ErrorCollector();
  const sorted = [...template.breaks]
    .map((b, index) => ({ ...b, index }))
    .sort((a, b) => a.start_offset_minutes - b.start_offset_minutes);
  let lastEnd = -1;
  for (const b of sorted) {
    if (b.start_offset_minutes + b.duration_minutes > durationMinutes) {
      errors.add(`breaks.${b.index}`, 'The break must end within the shift', 'BREAK_OUTSIDE_SHIFT');
    }
    if (b.start_offset_minutes < lastEnd) {
      errors.add(`breaks.${b.index}`, 'Breaks must not overlap', 'BREAK_OVERLAP');
    }
    lastEnd = Math.max(lastEnd, b.start_offset_minutes + b.duration_minutes);
  }
  const unpaid = template.breaks
    .filter((b) => !b.is_paid)
    .reduce((s, b) => s + b.duration_minutes, 0);
  if (unpaid >= durationMinutes) {
    errors.add('breaks', 'Unpaid breaks must be shorter than the shift', 'BREAKS_TOO_LONG');
  }
  if (errors.violations.length > 0) {
    throw new ValidationFailed('The shift definition is invalid', {
      code: 'SHIFT_INVALID',
      violations: errors.violations,
    });
  }
}

export function breakTotals(breaks: BreakTemplate[]) {
  let paid = 0;
  let unpaid = 0;
  for (const b of breaks) {
    if (b.is_paid) paid += b.duration_minutes;
    else unpaid += b.duration_minutes;
  }
  return { paid, unpaid };
}

export interface InstancePlan {
  startsAt: Date;
  endsAt: Date;
  plannedMinutes: number;
  paidBreakMinutes: number;
  unpaidBreakMinutes: number;
  breaks: { name: string; starts_at: string; ends_at: string; is_paid: boolean }[];
}

/**
 * Instance of `template` on local `workDate` in `timeZone`. The real duration follows DST
 * (a 22:00–06:00 shift lasts 7 h or 9 h on transition nights); breaks are placed by offset
 * from the real start and clipped to the real end.
 */
export function planInstance(
  template: ShiftTemplate,
  workDate: string,
  timeZone: string,
): InstancePlan {
  const { crossesMidnight } = shiftShape(template.start_time, template.end_time);
  const startsAt = zonedInstant(workDate, template.start_time, timeZone);
  const endsAt = zonedInstant(
    crossesMidnight ? addDays(workDate, 1) : workDate,
    template.end_time,
    timeZone,
  );
  const breaks: InstancePlan['breaks'] = [];
  let paid = 0;
  let unpaid = 0;
  for (const b of [...template.breaks].sort(
    (x, y) => x.start_offset_minutes - y.start_offset_minutes,
  )) {
    const bs = addMinutes(startsAt, b.start_offset_minutes);
    if (bs >= endsAt) continue;
    const be = new Date(Math.min(addMinutes(bs, b.duration_minutes).getTime(), endsAt.getTime()));
    const minutes = minutesBetween(bs, be);
    if (b.is_paid) paid += minutes;
    else unpaid += minutes;
    breaks.push({
      name: b.name,
      starts_at: bs.toISOString(),
      ends_at: be.toISOString(),
      is_paid: b.is_paid,
    });
  }
  const duration = minutesBetween(startsAt, endsAt);
  return {
    startsAt,
    endsAt,
    plannedMinutes: Math.max(0, duration - unpaid),
    paidBreakMinutes: paid,
    unpaidBreakMinutes: unpaid,
    breaks,
  };
}

/** 1-based day of a pattern cycle on `date` (day 1 falls on `anchor`). */
export function patternDay(anchor: string, cycleLength: number, date: string): number {
  const diff = daysBetween(anchor, date);
  return (((diff % cycleLength) + cycleLength) % cycleLength) + 1;
}

/** Pattern days must be within the cycle and unique (PATTERN_INVALID). */
export function validatePattern(
  cycleLength: number,
  days: { day_number: number; shift_id: string | null }[],
): void {
  const errors = new ErrorCollector();
  const seen = new Set<number>();
  days.forEach((d, i) => {
    if (d.day_number > cycleLength) {
      errors.add(
        `days.${i}.day_number`,
        `Day must be between 1 and ${cycleLength}`,
        'OUT_OF_CYCLE',
      );
    }
    if (seen.has(d.day_number)) errors.add(`days.${i}.day_number`, 'Duplicate day', 'DUPLICATE');
    seen.add(d.day_number);
  });
  if (!days.some((d) => d.shift_id)) {
    errors.add('days', 'The pattern needs at least one working day', 'NO_WORKING_DAY');
  }
  if (errors.violations.length > 0) {
    throw new ValidationFailed('The shift pattern is invalid', {
      code: 'PATTERN_INVALID',
      violations: errors.violations,
    });
  }
}

export interface AssignmentForRoster {
  id: string;
  assignment_type: 'regular' | 'temporary';
  shift_id: string | null;
  shift_pattern_id: string | null;
  pattern_anchor_date: string | null;
  effective_from: string;
  effective_to: string | null;
}

export interface PatternForRoster {
  cycle_length_days: number;
  days: Map<number, string | null>;
}

/**
 * Shift (template id) an employee works on `date`: a temporary assignment covering the date
 * wins over the regular one; a pattern rest day yields null. Returns the source assignment.
 */
export function resolveRosterShift(
  assignments: AssignmentForRoster[],
  patterns: Map<string, PatternForRoster>,
  date: string,
): { shiftId: string; assignmentId: string } | null {
  const covering = assignments.filter(
    (a) => a.effective_from <= date && (a.effective_to === null || a.effective_to >= date),
  );
  const chosen =
    covering.find((a) => a.assignment_type === 'temporary') ??
    covering.find((a) => a.assignment_type === 'regular');
  if (!chosen) return null;
  if (chosen.shift_id) return { shiftId: chosen.shift_id, assignmentId: chosen.id };
  const pattern = chosen.shift_pattern_id ? patterns.get(chosen.shift_pattern_id) : undefined;
  if (!pattern) return null;
  const day = patternDay(
    chosen.pattern_anchor_date ?? chosen.effective_from,
    pattern.cycle_length_days,
    date,
  );
  const shiftId = pattern.days.get(day) ?? null;
  return shiftId ? { shiftId, assignmentId: chosen.id } : null;
}
