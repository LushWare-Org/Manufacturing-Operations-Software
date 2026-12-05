/** Pure Machine & Asset rules: status decisions, utilization, availability, meters, units. */
import { describe, expect, it } from 'vitest';
import {
  breaches,
  decideStatus,
  evaluateMeterReading,
  freeWindows,
  peakOf,
  spanSeconds,
  summarize,
  toSensorUnit,
  utilizationRow,
  type OpenInterval,
} from '../src/domain/operations';
import { Machine, MACHINE_LIFECYCLE } from '../src/domain/machine';
import { Integration, parseApiKey, secretMatches } from '../src/domain/sensors';

const t = (iso: string) => new Date(`2026-12-01T${iso}Z`);
const now = t('12:00:00');
const open = (
  status: OpenInterval['status'],
  at = t('08:00:00'),
  source: OpenInterval['sourceType'] = 'manual',
): OpenInterval => ({
  status,
  startedAt: at,
  sourceType: source,
  reasonCodeId: null,
  reason: null,
});
const req = (
  status: OpenInterval['status'],
  source: OpenInterval['sourceType'] = 'manual',
  at = t('11:00:00'),
  reason: string | null = null,
) => ({
  status,
  source,
  at,
  reasonCodeId: null,
  reason,
});

describe('status decisions (§4.4)', () => {
  const base = { lifecycle: 'active' as const, mode: 'automatic' as const, now };

  it('changes, ignores duplicates and enforces the lifecycle gate', () => {
    expect(decideStatus({ ...base, open: open('idle'), request: req('running') })).toBe('changed');
    expect(decideStatus({ ...base, open: open('running'), request: req('running') })).toBe(
      'unchanged',
    );
    expect(() =>
      decideStatus({
        ...base,
        lifecycle: 'registered',
        open: open('offline'),
        request: req('running'),
      }),
    ).toThrow(expect.objectContaining({ code: 'MACHINE_NOT_OPERATIONAL' }));
    expect(
      decideStatus({
        ...base,
        lifecycle: 'retired',
        open: open('offline'),
        request: req('running', 'sensor'),
      }),
    ).toBe('ignored');
    // The system may always set offline (decommission/retire).
    expect(
      decideStatus({
        ...base,
        lifecycle: 'retired',
        open: open('idle'),
        request: req('offline', 'system'),
      }),
    ).toBe('changed');
  });

  it('rejects manual times out of order but treats automated ones as stale', () => {
    expect(() =>
      decideStatus({
        ...base,
        open: open('idle'),
        request: req('running', 'manual', t('07:00:00')),
      }),
    ).toThrow(expect.objectContaining({ code: 'STATUS_TIME_INVALID' }));
    expect(() =>
      decideStatus({
        ...base,
        open: open('idle'),
        request: req('running', 'manual', t('12:05:00')),
      }),
    ).toThrow(expect.objectContaining({ code: 'STATUS_TIME_INVALID' }));
    expect(
      decideStatus({
        ...base,
        open: open('idle'),
        request: req('running', 'sensor', t('07:00:00')),
      }),
    ).toBe('stale');
  });

  it('keeps faulted / maintenance sticky against automated sources', () => {
    expect(
      decideStatus({ ...base, open: open('faulted'), request: req('running', 'sensor') }),
    ).toBe('ignored');
    expect(() => decideStatus({ ...base, open: open('faulted'), request: req('idle') })).toThrow(
      expect.objectContaining({ code: 'REASON_REQUIRED' }),
    );
    expect(
      decideStatus({
        ...base,
        open: open('faulted'),
        request: req('idle', 'manual', t('11:00:00'), 'Reset'),
      }),
    ).toBe('changed');
    // A sensor-raised fault is not sticky.
    expect(
      decideStatus({
        ...base,
        open: open('faulted', t('08:00:00'), 'sensor'),
        request: req('running', 'sensor'),
      }),
    ).toBe('changed');
  });

  it('applies status modes and reserves unknown for the system', () => {
    expect(
      decideStatus({
        ...base,
        mode: 'manual',
        open: open('idle'),
        request: req('running', 'sensor'),
      }),
    ).toBe('ignored');
    expect(
      decideStatus({
        ...base,
        mode: 'automatic',
        open: open('idle'),
        request: req('running', 'production'),
      }),
    ).toBe('ignored');
    expect(
      decideStatus({
        ...base,
        mode: 'production',
        open: open('idle'),
        request: req('running', 'production'),
      }),
    ).toBe('changed');
    expect(() => decideStatus({ ...base, open: open('idle'), request: req('unknown') })).toThrow();
  });
});

describe('utilization (§4.5)', () => {
  const window = { from: t('00:00:00'), to: t('10:00:00') };
  it('clips to the window and counts gaps as unknown', () => {
    const c = summarize(
      [
        { status: 'offline', startedAt: t('00:00:00'), endedAt: t('02:00:00') },
        { status: 'running', startedAt: t('02:00:00'), endedAt: t('06:00:00') },
        { status: 'planned_downtime', startedAt: t('06:00:00'), endedAt: t('07:00:00') },
        { status: 'faulted', startedAt: t('07:00:00'), endedAt: t('08:00:00') },
        // 08:00–09:00 has no interval → unknown
        { status: 'idle', startedAt: t('09:00:00'), endedAt: null },
      ],
      window,
      t('00:00:00'),
      now,
    );
    expect(c.calendar).toBe(36000);
    expect(c.seconds).toMatchObject({
      running: 14400,
      not_scheduled: 7200,
      planned_stop: 3600,
      unplanned_stop: 3600,
      idle: 3600,
      unknown: 3600,
    });
    expect(c.unplannedStops).toBe(1);
    const row = utilizationRow('m', 'M', c, { low: 30, high: 85 });
    // available = 10h − 2h offline − 1h unknown = 7h; PPT = 6h
    expect(row.available_seconds).toBe(25200);
    expect(row.planned_production_seconds).toBe(21600);
    expect(row.utilization_pct).toBe(57.14);
    expect(row.availability_pct).toBe(66.67);
    expect(row.calendar_utilization_pct).toBe(44.44);
    expect(row.band).toBe('normal');
  });

  it('starts at registration and reports no data without time', () => {
    const c = summarize([], window, t('11:00:00'), now);
    expect(c.calendar).toBe(0);
    expect(utilizationRow('m', 'M', c, { low: 30, high: 85 }).band).toBe('no_data');
  });
});

describe('availability (§4.6)', () => {
  it('subtracts merged exclusive periods from the window', () => {
    const free = freeWindows({ start: t('00:00:00'), end: t('10:00:00') }, [
      { start: t('02:00:00'), end: t('04:00:00') },
      { start: t('03:00:00'), end: t('05:00:00') },
      { start: t('09:00:00'), end: t('11:00:00') },
    ]);
    expect(
      free.map((w) => [w.start.toISOString().slice(11, 16), w.end.toISOString().slice(11, 16)]),
    ).toEqual([
      ['00:00', '02:00'],
      ['05:00', '09:00'],
    ]);
    expect(spanSeconds(free)).toBe(6 * 3600);
  });
});

describe('meters (§4.7)', () => {
  const meter = { meterType: 'running_hours' as const, maxRatePerHour: null, lifetimeOffset: '0' };
  const latest = {
    id: 'r1',
    value: '100',
    lifetimeValue: '100',
    recordedAt: t('08:00:00'),
    readingType: 'reading' as const,
    previous: null,
  };
  const evaluate = (over: Partial<Parameters<typeof evaluateMeterReading>[0]>) =>
    evaluateMeterReading({
      meter,
      latest,
      type: 'reading',
      value: '102',
      at: t('10:00:00'),
      now,
      reason: null,
      ...over,
    });

  it('accepts increasing readings and computes the delta', () => {
    expect(evaluate({})).toMatchObject({
      value: '102',
      lifetimeValue: '102',
      delta: '2',
      isAbnormal: false,
    });
  });

  it('rejects decreases, out-of-order and impossible hour-meter rates', () => {
    expect(() => evaluate({ value: '99' })).toThrow(
      expect.objectContaining({ code: 'METER_DECREASED' }),
    );
    expect(() => evaluate({ at: t('07:00:00') })).toThrow(
      expect.objectContaining({ code: 'READING_OUT_OF_ORDER' }),
    );
    expect(() => evaluate({ value: '103' })).toThrow(
      expect.objectContaining({ code: 'METER_RATE_IMPOSSIBLE' }),
    );
  });

  it('flags abnormal rates on other meters', () => {
    const r = evaluate({
      meter: { meterType: 'operating_cycles', maxRatePerHour: '10', lifetimeOffset: '0' },
      value: '150',
    });
    expect(r.isAbnormal).toBe(true);
  });

  it('keeps the lifetime continuous through resets and replacements', () => {
    expect(() => evaluate({ type: 'reset', value: '0' })).toThrow(
      expect.objectContaining({ code: 'REASON_REQUIRED' }),
    );
    const reset = evaluate({ type: 'reset', value: '0', reason: 'Replaced counter' });
    expect(reset).toMatchObject({ value: '0', lifetimeValue: '100', offset: '100', delta: '0' });
    const after = evaluateMeterReading({
      meter: { ...meter, lifetimeOffset: '100' },
      latest: {
        ...latest,
        value: '0',
        lifetimeValue: '100',
        recordedAt: t('10:00:00'),
        readingType: 'reset',
      },
      type: 'reading',
      value: '1',
      at: t('11:00:00'),
      now,
      reason: null,
    });
    expect(after).toMatchObject({ lifetimeValue: '101', delta: '1' });
  });

  it('corrects only the latest normal reading, against the one before it', () => {
    const r = evaluate({
      type: 'correction',
      value: '101',
      reason: 'Typo',
      latest: {
        ...latest,
        value: '150',
        previous: { value: '100', lifetimeValue: '100', recordedAt: t('06:00:00') },
      },
    });
    expect(r).toMatchObject({ value: '101', delta: '1' });
    expect(() =>
      evaluate({
        type: 'correction',
        value: '1',
        reason: 'x',
        latest: { ...latest, readingType: 'reset' },
      }),
    ).toThrow(expect.objectContaining({ code: 'READING_NOT_LATEST' }));
  });
});

describe('units and thresholds (§4.8, §4.9)', () => {
  it('converts to the canonical unit and refuses unknown units', () => {
    expect(toSensorUnit('temperature', 'C', '212', 'F')).toBe('100');
    expect(toSensorUnit('pressure', 'bar', '250', 'kPa')).toBe('2.5');
    expect(toSensorUnit('temperature', 'C', '20', null)).toBe('20');
    expect(() => toSensorUnit('temperature', 'C', '20', 'psi')).toThrow(
      expect.objectContaining({ code: 'UNIT_INVALID' }),
    );
  });

  it('evaluates max/min thresholds and peaks', () => {
    expect(breaches({ id: 't', thresholdType: 'max', value: '80' }, '80.5')).toBe(true);
    expect(breaches({ id: 't', thresholdType: 'min', value: '2' }, '2')).toBe(false);
    expect(peakOf('max', '81', '85')).toBe('85');
    expect(peakOf('min', '1', '0.5')).toBe('0.5');
  });
});

describe('machine lifecycle and integration keys', () => {
  it('declares the lifecycle of §4.2', () => {
    expect(MACHINE_LIFECYCLE.allowedActions('registered')).toEqual([
      'activate',
      'retire',
      'start_commissioning',
    ]);
    expect(MACHINE_LIFECYCLE.allowedActions('retired')).toEqual(['dispose']);
    expect(MACHINE_LIFECYCLE.allowedActions('disposed')).toEqual([]);
  });

  it('requires a reason to retire and keeps the version for status', () => {
    const m = Machine.register({
      tenantId: crypto.randomUUID(),
      siteId: 'site',
      machineCode: 'cnc-01',
      category: { id: 'cat', siteId: null, status: 'active', label: 'category' },
      refs: {},
      location: null,
      edits: { name: 'CNC 1' },
      now,
      actorId: 'u',
    });
    expect(m.machineCode).toBe('CNC-01');
    expect(() => m.applyLifecycle('retire', now, 'u', null)).toThrow(
      expect.objectContaining({ code: 'REASON_REQUIRED' }),
    );
    const v = m.version;
    m.cacheStatus({
      status: 'running',
      since: now,
      source: 'manual',
      reasonCodeId: null,
      reason: null,
    });
    expect(m.version).toBe(v);
  });

  it('issues keys that verify only with the right secret', () => {
    const i = Integration.create({
      tenantId: 't',
      siteId: 's',
      code: 'gw-1',
      name: 'Gateway',
      integrationType: 'edge_device',
      now,
      actorId: 'u',
    });
    const parsed = parseApiKey(i.apiKey!)!;
    expect(parsed.id).toBe(i.id);
    expect(secretMatches(parsed.secret, i.keyHash)).toBe(true);
    expect(secretMatches(`${parsed.secret}x`, i.keyHash)).toBe(false);
    expect(parseApiKey('nonsense')).toBeNull();
  });
});
