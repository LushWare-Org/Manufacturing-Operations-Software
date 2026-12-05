/**
 * Workforce domain rules without a database (plan §4, §8.1): local time and DST, shift
 * instances and patterns, qualification, attendance reconciliation, working time and
 * availability.
 */
import { describe, expect, it } from 'vitest';
import { InvalidStateTransition, ValidationFailed } from '@mom/kernel';
import {
  DEFAULT_POLICY,
  isDuplicate,
  reconcile,
  timeValidation,
  type PolicyFacts,
} from '../src/domain/attendance';
import { availabilitySegments, availableMinutes } from '../src/domain/availability';
import { EMPLOYEE_LIFECYCLE, TASK_LIFECYCLE, taskAllowedActions } from '../src/domain/lifecycle';
import {
  certificationValidity,
  defaultExpiry,
  evaluateQualification,
  type CertificationFacts,
  type RequirementFacts,
} from '../src/domain/qualification';
import {
  patternDay,
  planInstance,
  resolveRosterShift,
  validatePattern,
  validateShift,
} from '../src/domain/shifts';
import {
  addMonths,
  localDate,
  minutesInDailyWindow,
  weekStart,
  zonedInstant,
} from '../src/domain/time';
import { calculateWorkingTime } from '../src/domain/working-time';

const at = (s: string) => new Date(s);

describe('local time', () => {
  it('converts plant-local wall time, moving DST gaps forward and taking the earlier overlap', () => {
    expect(zonedInstant('2026-07-01', '08:00', 'Europe/Berlin').toISOString()).toBe(
      '2026-07-01T06:00:00.000Z',
    );
    expect(zonedInstant('2026-01-15', '08:00', 'Asia/Colombo').toISOString()).toBe(
      '2026-01-15T02:30:00.000Z',
    );
    // 02:30 does not exist on 29 March 2026 in Berlin: 03:30 CEST.
    expect(zonedInstant('2026-03-29', '02:30', 'Europe/Berlin').toISOString()).toBe(
      '2026-03-29T01:30:00.000Z',
    );
    // 02:30 happens twice on 25 October 2026: the first (CEST) is used.
    expect(zonedInstant('2026-10-25', '02:30', 'Europe/Berlin').toISOString()).toBe(
      '2026-10-25T00:30:00.000Z',
    );
    expect(localDate(at('2026-12-31T23:30:00Z'), 'Asia/Colombo')).toBe('2027-01-01');
  });

  it('does calendar arithmetic', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(weekStart('2026-12-05')).toBe('2026-11-30'); // Saturday → Monday
    expect(defaultExpiry('2026-03-15', 24)).toBe('2028-03-15');
    expect(defaultExpiry('2026-03-15', null)).toBeNull();
  });

  it('counts minutes inside a night window that crosses midnight', () => {
    expect(
      minutesInDailyWindow(
        at('2026-06-01T20:00:00Z'),
        at('2026-06-02T08:00:00Z'),
        '22:00',
        '06:00',
        'UTC',
      ),
    ).toBe(480);
    expect(
      minutesInDailyWindow(
        at('2026-06-01T08:00:00Z'),
        at('2026-06-01T16:00:00Z'),
        '22:00',
        '06:00',
        'UTC',
      ),
    ).toBe(0);
  });
});

describe('shifts and patterns', () => {
  const night = {
    start_time: '22:00',
    end_time: '06:00',
    breaks: [{ name: 'Meal', start_offset_minutes: 240, duration_minutes: 30, is_paid: false }],
  };

  it('plans instances in plant time, following DST on transition nights', () => {
    const normal = planInstance(night, '2026-06-10', 'Europe/Berlin');
    expect(normal.startsAt.toISOString()).toBe('2026-06-10T20:00:00.000Z');
    expect(normal.endsAt.toISOString()).toBe('2026-06-11T04:00:00.000Z');
    expect(normal.plannedMinutes).toBe(450);
    expect(normal.breaks[0]).toMatchObject({
      starts_at: '2026-06-11T00:00:00.000Z',
      is_paid: false,
    });
    // Spring forward: 7 h; fall back: 9 h.
    expect(planInstance(night, '2026-03-28', 'Europe/Berlin').plannedMinutes).toBe(420 - 30);
    expect(planInstance(night, '2026-10-24', 'Europe/Berlin').plannedMinutes).toBe(540 - 30);
  });

  it('rejects breaks outside the shift or overlapping', () => {
    expect(() =>
      validateShift({
        start_time: '06:00',
        end_time: '14:00',
        breaks: [{ name: 'Late', start_offset_minutes: 470, duration_minutes: 30, is_paid: false }],
      }),
    ).toThrow(ValidationFailed);
    expect(() =>
      validateShift({
        start_time: '06:00',
        end_time: '14:00',
        breaks: [
          { name: 'A', start_offset_minutes: 120, duration_minutes: 30, is_paid: true },
          { name: 'B', start_offset_minutes: 140, duration_minutes: 15, is_paid: false },
        ],
      }),
    ).toThrow(ValidationFailed);
    expect(() => validateShift(night)).not.toThrow();
  });

  it('rotates patterns from the anchor and lets temporary assignments win', () => {
    expect(patternDay('2026-12-01', 4, '2026-12-01')).toBe(1);
    expect(patternDay('2026-12-01', 4, '2026-12-06')).toBe(2);
    expect(patternDay('2026-12-01', 4, '2026-11-30')).toBe(4);
    expect(() => validatePattern(4, [{ day_number: 5, shift_id: 'x' }])).toThrow(ValidationFailed);
    expect(() => validatePattern(2, [{ day_number: 1, shift_id: null }])).toThrow(ValidationFailed);

    const patterns = new Map([
      [
        'p',
        {
          cycle_length_days: 4,
          days: new Map<number, string | null>([
            [1, 'DAY'],
            [2, 'DAY'],
            [3, null],
            [4, null],
          ]),
        },
      ],
    ]);
    const regular = {
      id: 'r',
      assignment_type: 'regular' as const,
      shift_id: null,
      shift_pattern_id: 'p',
      pattern_anchor_date: '2026-12-01',
      effective_from: '2026-11-01',
      effective_to: null,
    };
    const temporary = {
      id: 't',
      assignment_type: 'temporary' as const,
      shift_id: 'NIGHT',
      shift_pattern_id: null,
      pattern_anchor_date: null,
      effective_from: '2026-12-02',
      effective_to: '2026-12-02',
    };
    expect(resolveRosterShift([regular], patterns, '2026-12-01')).toEqual({
      shiftId: 'DAY',
      assignmentId: 'r',
    });
    expect(resolveRosterShift([regular], patterns, '2026-12-03')).toBeNull();
    expect(resolveRosterShift([regular, temporary], patterns, '2026-12-02')).toEqual({
      shiftId: 'NIGHT',
      assignmentId: 't',
    });
    expect(resolveRosterShift([regular], patterns, '2026-10-01')).toBeNull();
  });
});

describe('qualification', () => {
  const cert = (over: Partial<CertificationFacts> = {}): CertificationFacts => ({
    id: 'c1',
    certification_type_id: 'FORK',
    issued_on: '2025-01-01',
    expires_on: '2027-01-01',
    verification_status: 'verified',
    status: 'active',
    ...over,
  });
  const reqs: RequirementFacts[] = [
    {
      id: 'r1',
      requirement_type: 'skill',
      skill_id: 'CNC',
      min_level_rank: 3,
      certification_type_id: null,
      assignment_role: null,
      is_mandatory: true,
      code: 'CNC',
      name: 'CNC',
    },
    {
      id: 'r2',
      requirement_type: 'certification',
      skill_id: null,
      min_level_rank: null,
      certification_type_id: 'FORK',
      assignment_role: 'operator',
      is_mandatory: true,
      code: 'FORK',
      name: 'Forklift',
    },
    {
      id: 'r3',
      requirement_type: 'headcount',
      skill_id: null,
      min_level_rank: null,
      certification_type_id: null,
      assignment_role: 'operator',
      is_mandatory: true,
      code: 'HC',
      name: 'Operators',
    },
    {
      id: 'r4',
      requirement_type: 'skill',
      skill_id: 'WELD',
      min_level_rank: 2,
      certification_type_id: null,
      assignment_role: null,
      is_mandatory: false,
      code: 'WELD',
      name: 'Welding',
    },
  ];
  const skill = { skill_id: 'CNC', level_rank: 3, status: 'active' as const, valid_until: null };

  it('reports certificate validity with an expiring window', () => {
    expect(certificationValidity(cert(), '2026-12-05', 30).validity).toBe('expiring');
    expect(certificationValidity(cert(), '2026-11-01', 30).validity).toBe('valid');
    expect(certificationValidity(cert(), '2027-01-02', 30)).toEqual({
      validity: 'expired',
      daysToExpiry: -1,
    });
    expect(
      certificationValidity(cert({ verification_status: 'pending' }), '2026-06-01', 30).validity,
    ).toBe('pending_verification');
    expect(certificationValidity(cert({ status: 'superseded' }), '2026-06-01', 30).validity).toBe(
      'superseded',
    );
  });

  it('qualifies only with every mandatory requirement met over the whole window', () => {
    expect(evaluateQualification(reqs, [skill], [cert()], 'operator', ['2026-12-05']).status).toBe(
      'qualified',
    );
    // Inspectors are not bound by the operator-only certificate requirement.
    expect(evaluateQualification(reqs, [skill], [], 'inspector', ['2026-12-05']).status).toBe(
      'qualified',
    );
    const low = evaluateQualification(reqs, [{ ...skill, level_rank: 2 }], [cert()], 'operator', [
      '2026-12-05',
    ]);
    expect(low).toMatchObject({
      status: 'not_qualified',
      unmet: [{ requirement_id: 'r1', problem: 'insufficient_level' }],
    });
    // The certificate expires during the task window.
    const expiring = evaluateQualification(reqs, [skill], [cert()], 'operator', [
      '2026-12-31',
      '2027-01-02',
    ]);
    expect(expiring.unmet.map((u) => [u.requirement_id, u.problem])).toEqual([['r2', 'expired']]);
    const unverified = evaluateQualification(
      reqs,
      [skill],
      [cert({ verification_status: 'pending' })],
      'operator',
      ['2026-12-05'],
    );
    expect(unverified.unmet[0]).toMatchObject({ problem: 'not_verified' });
    expect(
      evaluateQualification([reqs[2]!, reqs[3]!], [], [], 'operator', ['2026-12-05']).status,
    ).toBe('not_required');
    const lapsed = evaluateQualification(
      reqs,
      [{ ...skill, valid_until: '2026-12-01' }],
      [cert()],
      'operator',
      ['2026-12-05'],
    );
    expect(lapsed.unmet[0]).toMatchObject({ requirement_id: 'r1', problem: 'expired' });
  });
});

describe('attendance', () => {
  const entry = {
    id: 'e1',
    shift_instance_id: 'i1',
    work_date: '2026-12-01',
    starts_at: at('2026-12-01T06:00:00Z'),
    ends_at: at('2026-12-01T14:00:00Z'),
  };
  const ev = (
    id: string,
    type: 'clock_in' | 'clock_out' | 'break_start' | 'break_end',
    t: string,
  ) => ({
    id,
    event_type: type,
    occurred_at: at(t),
  });
  const run = (
    events: ReturnType<typeof ev>[],
    now = '2026-12-02T00:00:00Z',
    leaves: { start: Date; end: Date }[] = [],
  ) =>
    reconcile({
      entries: [entry],
      events,
      leaves,
      policy: DEFAULT_POLICY,
      now: at(now),
      timeZone: 'UTC',
    });

  it('validates timestamps and detects duplicates within 60 seconds', () => {
    const now = at('2026-12-05T10:00:00Z');
    expect(timeValidation(at('2026-12-05T10:04:00Z'), now)).toBeNull();
    expect(timeValidation(at('2026-12-05T10:06:00Z'), now)).toMatch(/future/);
    expect(timeValidation(at('2026-11-01T10:00:00Z'), now)).toMatch(/31 days/);
    const existing = [{ event_type: 'clock_in', occurred_at: at('2026-12-05T06:00:00Z') }];
    expect(isDuplicate(at('2026-12-05T06:00:45Z'), 'clock_in', existing)).toBe(true);
    expect(isDuplicate(at('2026-12-05T06:02:00Z'), 'clock_in', existing)).toBe(false);
    expect(isDuplicate(at('2026-12-05T06:00:30Z'), 'clock_out', existing)).toBe(false);
  });

  it('classifies present, late, early departure, absent, leave and missing punches', () => {
    const present = run([
      ev('a', 'clock_in', '2026-12-01T05:55:00Z'),
      ev('b', 'clock_out', '2026-12-01T14:02:00Z'),
    ]);
    expect(present[0]).toMatchObject({
      status: 'present',
      attendedMinutes: 487,
      exceptions: [],
      lateMinutes: 0,
    });

    const late = run([
      ev('a', 'clock_in', '2026-12-01T06:20:00Z'),
      ev('b', 'clock_out', '2026-12-01T13:30:00Z'),
    ]);
    expect(late[0]).toMatchObject({
      status: 'late',
      lateMinutes: 20,
      earlyDepartureMinutes: 30,
      exceptions: ['late_arrival', 'early_departure'],
    });

    expect(run([])[0]).toMatchObject({ status: 'absent', exceptions: ['absent'] });
    expect(run([], '2026-12-01T10:00:00Z')[0]).toMatchObject({ status: 'pending' });
    expect(
      run([], undefined, [
        { start: at('2026-12-01T00:00:00Z'), end: at('2026-12-02T00:00:00Z') },
      ])[0],
    ).toMatchObject({ status: 'on_leave' });

    const noOut = run([ev('a', 'clock_in', '2026-12-01T06:00:00Z')]);
    expect(noOut[0]).toMatchObject({ status: 'incomplete', exceptions: ['missing_clock_out'] });
    expect(
      run([ev('a', 'clock_in', '2026-12-01T06:00:00Z')], '2026-12-01T15:00:00Z')[0],
    ).toMatchObject({ status: 'pending' });
  });

  it('records breaks and puts events outside every window on an unscheduled record', () => {
    const records = run(
      [
        ev('a', 'clock_in', '2026-12-01T06:00:00Z'),
        ev('b', 'break_start', '2026-12-01T10:00:00Z'),
        ev('c', 'break_end', '2026-12-01T10:30:00Z'),
        ev('d', 'clock_out', '2026-12-01T14:00:00Z'),
        ev('x', 'clock_in', '2026-12-01T22:00:00Z'),
        ev('y', 'clock_out', '2026-12-01T23:30:00Z'),
      ],
      '2026-12-03T00:00:00Z',
    );
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ status: 'present', breakMinutes: 30, eventCount: 4 });
    expect(records[1]).toMatchObject({
      rosterEntryId: null,
      status: 'unscheduled',
      attendedMinutes: 90,
      exceptions: ['unscheduled'],
    });
  });
});

describe('working time', () => {
  const policy = (over: Partial<PolicyFacts> = {}): PolicyFacts => ({ ...DEFAULT_POLICY, ...over });
  const schedule = {
    plannedMinutes: 450,
    breaks: [
      { starts_at: '2026-12-01T10:00:00Z', ends_at: '2026-12-01T10:30:00Z', is_paid: false },
    ],
  };
  const base = {
    clockInAt: at('2026-12-01T06:00:00Z'),
    clockOutAt: at('2026-12-01T15:00:00Z'),
    attendedMinutes: 540,
    recordedBreaks: [],
    schedule,
    timeZone: 'UTC',
    workedEarlierSameDay: 0,
  };

  it('deducts unpaid breaks and splits regular and overtime by shift', () => {
    expect(calculateWorkingTime({ ...base, policy: policy() })).toMatchObject({
      scheduledMinutes: 450,
      unpaidBreakMinutes: 30,
      workedMinutes: 510,
      regularMinutes: 450,
      overtimeMinutes: 60,
      nightMinutes: 0,
    });
  });

  it('uses recorded breaks over scheduled ones, rounding and the daily basis', () => {
    const r = calculateWorkingTime({
      ...base,
      recordedBreaks: [{ start: at('2026-12-01T11:00:00Z'), end: at('2026-12-01T11:45:00Z') }],
      policy: policy({ overtime_basis: 'daily', rounding_minutes: 15 }),
      workedEarlierSameDay: 0,
    });
    expect(r).toMatchObject({
      unpaidBreakMinutes: 45,
      workedMinutes: 495,
      overtimeMinutes: 15,
      regularMinutes: 480,
    });
    const second = calculateWorkingTime({
      ...base,
      policy: policy({ overtime_basis: 'daily' }),
      workedEarlierSameDay: 420,
    });
    expect(second.overtimeMinutes).toBe(450);
    expect(
      calculateWorkingTime({ ...base, policy: policy({ overtime_basis: 'none' }) }).overtimeMinutes,
    ).toBe(0);
  });

  it('counts night minutes and returns zero without both punches', () => {
    const night = calculateWorkingTime({
      ...base,
      clockInAt: at('2026-12-01T21:00:00Z'),
      clockOutAt: at('2026-12-02T05:00:00Z'),
      attendedMinutes: 480,
      schedule: null,
      policy: policy({ overtime_basis: 'none' }),
    });
    expect(night).toMatchObject({ workedMinutes: 480, nightMinutes: 420 });
    expect(
      calculateWorkingTime({ ...base, clockOutAt: null, policy: policy() }).workedMinutes,
    ).toBe(0);
  });
});

describe('availability', () => {
  it('applies precedence leave > absent > assigned > restricted > available > off shift', () => {
    const segments = availabilitySegments({
      from: at('2026-12-01T00:00:00Z'),
      to: at('2026-12-02T00:00:00Z'),
      roster: [
        { start: at('2026-12-01T06:00:00Z'), end: at('2026-12-01T14:00:00Z'), reference: 'DAY' },
      ],
      periods: [
        {
          start: at('2026-12-01T12:00:00Z'),
          end: at('2026-12-01T16:00:00Z'),
          reference: 'leave',
          type: 'leave',
        },
        {
          start: at('2026-12-01T06:00:00Z'),
          end: at('2026-12-01T08:00:00Z'),
          reference: 'light duty',
          type: 'restricted',
        },
      ],
      attendanceAbsent: [],
      assignments: [
        { start: at('2026-12-01T09:00:00Z'), end: at('2026-12-01T11:00:00Z'), reference: 'WO-1' },
      ],
    });
    expect(
      segments.map((s) => [
        s.status,
        s.start.toISOString().slice(11, 16),
        s.end.toISOString().slice(11, 16),
      ]),
    ).toEqual([
      ['off_shift', '00:00', '06:00'],
      ['restricted', '06:00', '08:00'],
      ['available', '08:00', '09:00'],
      ['assigned', '09:00', '11:00'],
      ['available', '11:00', '12:00'],
      ['on_leave', '12:00', '16:00'],
      ['off_shift', '16:00', '00:00'],
    ]);
    expect(availableMinutes(segments)).toBe(120 + 60 + 60);
  });
});

describe('lifecycles', () => {
  it('allows only defined employee and task transitions', () => {
    expect(EMPLOYEE_LIFECYCLE.target('onboarding', 'activate')).toBe('active');
    expect(EMPLOYEE_LIFECYCLE.target('active', 'terminate')).toBe('terminated');
    expect(EMPLOYEE_LIFECYCLE.target('terminated', 'rehire')).toBe('active');
    expect(() => EMPLOYEE_LIFECYCLE.target('archived', 'activate')).toThrow(InvalidStateTransition);
    expect(TASK_LIFECYCLE.target('planned', 'start')).toBe('in_progress');
    expect(() => TASK_LIFECYCLE.target('completed', 'start')).toThrow(InvalidStateTransition);
    expect(taskAllowedActions('planned')).toContain('reassign');
    expect(taskAllowedActions('completed')).toEqual([]);
  });
});
