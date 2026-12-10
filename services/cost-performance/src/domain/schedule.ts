/**
 * Schedule-based planned time (plan §4.3, basis "schedule"): a machine's scheduled time is the union
 * of the operations the plant's published schedule puts on it, either directly (resource type
 * machine) or on one of its workstations. Pure: epoch milliseconds.
 *
 * The schedule is only a basis where it exists: a day no published schedule covers, or a machine
 * the schedule loads only at work-center level (it cannot say which machine of the work center
 * runs), falls back to the calendar / status basis and says why. A covered day with no operation
 * on the machine has no scheduled time: the machine was not planned to run.
 */
import { clip, merge, type Span } from './time';

export interface ScheduledOperation {
  resourceType: string | null;
  resourceId: string | null;
  workCenterId: string | null;
  start: number;
  end: number;
}

export interface ScheduleTarget {
  machineId: string;
  workstationIds: readonly string[];
  workCenterId: string | null;
}

export type ScheduleBasis =
  | { kind: 'schedule'; spans: Span[]; operations: number }
  | { kind: 'fallback'; reason: 'NO_SCHEDULE' | 'SCHEDULE_NOT_MACHINE_LEVEL' };

/** The machine's scheduled spans within [from, to), or why the schedule cannot be the basis. */
export function scheduleBasis(
  covered: boolean,
  operations: readonly ScheduledOperation[],
  target: ScheduleTarget,
  from: number,
  to: number,
): ScheduleBasis {
  if (!covered) return { kind: 'fallback', reason: 'NO_SCHEDULE' };
  const workstations = new Set(target.workstationIds);
  const own = operations.filter(
    (o) =>
      o.end > from &&
      o.start < to &&
      ((o.resourceType === 'machine' && o.resourceId === target.machineId) ||
        (o.resourceType === 'workstation' &&
          o.resourceId !== null &&
          workstations.has(o.resourceId))),
  );
  if (own.length === 0 && target.workCenterId) {
    const coarse = operations.some(
      (o) =>
        o.end > from &&
        o.start < to &&
        o.workCenterId === target.workCenterId &&
        (o.resourceType === 'work_center' || o.resourceType === null),
    );
    if (coarse) return { kind: 'fallback', reason: 'SCHEDULE_NOT_MACHINE_LEVEL' };
  }
  const spans = merge(
    clip(
      own.map((o): Span => [o.start, o.end]),
      from,
      to,
    ),
  );
  return { kind: 'schedule', spans, operations: own.length };
}
