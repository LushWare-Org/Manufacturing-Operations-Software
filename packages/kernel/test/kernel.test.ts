import { describe, expect, it } from 'vitest';
import {
  AggregateRoot,
  ErrorCollector,
  FixedClock,
  InvalidStateTransition,
  Quantity,
  StateMachine,
  ValidationFailed,
  VersionConflict,
  Conflict,
  uuid7,
  uuid7TimestampMs,
  type AggregateMeta,
} from '../src';

describe('uuid7', () => {
  it('has version 7 and RFC variant', () => {
    const id = uuid7();
    expect(id[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(id[19]);
  });

  it('embeds the current timestamp', () => {
    const before = Date.now();
    const ts = uuid7TimestampMs(uuid7());
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Date.now());
  });

  it('sorts by creation time', async () => {
    const first = uuid7();
    await new Promise((r) => setTimeout(r, 2));
    const second = uuid7();
    expect([second, first].sort()).toEqual([first, second]);
  });

  it('is unique', () => {
    expect(new Set(Array.from({ length: 10_000 }, uuid7)).size).toBe(10_000);
  });
});

describe('FixedClock', () => {
  it('advances deterministically', () => {
    const clock = new FixedClock(new Date('2026-01-01T00:00:00Z'));
    clock.advance(60_000);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:01:00.000Z');
    expect(() => new FixedClock(new Date('nope'))).toThrow();
  });
});

describe('Quantity', () => {
  it('is exact', () => {
    expect(
      Quantity.of('0.1', 'KG').add(Quantity.of('0.2', 'KG')).equals(Quantity.of('0.3', 'KG')),
    ).toBe(true);
    expect(Quantity.of(0.1, 'KG').mul(3).toString()).toBe('0.3 KG');
  });

  it('rejects unit mismatch', () => {
    expect(() => Quantity.of(1, 'KG').add(Quantity.of(1, 'EA'))).toThrow(/unit mismatch/);
    expect(() => Quantity.of(1, '')).toThrow();
  });

  it('roundtrips add then subtract', () => {
    const a = Quantity.of('12.345', 'M');
    const b = Quantity.of('0.005', 'M');
    expect(a.add(b).sub(b).equals(a)).toBe(true);
    expect(a.sub(a).isZero).toBe(true);
    expect(b.neg().isNegative).toBe(true);
  });
});

type Door = 'open' | 'closed' | 'locked';
const DOOR = new StateMachine<Door>('Door', [
  { action: 'close', from: ['open'], to: 'closed' },
  { action: 'open', from: ['closed'], to: 'open' },
  { action: 'lock', from: ['closed'], to: 'locked' },
]);

describe('StateMachine', () => {
  it('returns the target of a valid transition', () => {
    expect(DOOR.target('open', 'close')).toBe('closed');
  });

  it('rejects an invalid source with details', () => {
    try {
      DOOR.target('open', 'lock');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(InvalidStateTransition);
      expect(e).toBeInstanceOf(Conflict);
      const err = e as InvalidStateTransition;
      expect(err.code).toBe('INVALID_STATE_TRANSITION');
      expect(err.status).toBe(409);
      expect(err.details).toMatchObject({ from: 'open', allowed_from: ['closed'] });
    }
  });

  it('rejects unknown actions', () => {
    expect(() => DOOR.target('open', 'fly')).toThrow(/no action/);
  });

  it('lists allowed actions', () => {
    expect(DOOR.allowedActions('closed')).toEqual(['lock', 'open']);
    expect(DOOR.actions).toEqual(['close', 'lock', 'open']);
  });

  it('rejects duplicate actions', () => {
    expect(
      () =>
        new StateMachine<Door>('X', [
          { action: 'a', from: ['open'], to: 'closed' },
          { action: 'a', from: ['closed'], to: 'open' },
        ]),
    ).toThrow(/duplicate/);
  });
});

describe('errors', () => {
  it('collects all violations', () => {
    const errors = new ErrorCollector();
    errors.add('code', 'bad', 'INVALID_CODE');
    errors.add('name', 'required', 'REQUIRED');
    expect(() => errors.throwIfAny()).toThrow(ValidationFailed);
    try {
      errors.throwIfAny('Invalid thing');
    } catch (e) {
      const err = e as ValidationFailed;
      expect(err.message).toBe('Invalid thing');
      expect(err.violations.map((v) => v.field)).toEqual(['code', 'name']);
    }
  });

  it('keeps subclass codes and allows overrides', () => {
    expect(new VersionConflict('x').code).toBe('VERSION_CONFLICT');
    expect(new Conflict('x', { code: 'SITE_CODE_EXISTS' }).code).toBe('SITE_CODE_EXISTS');
    expect(new Conflict('x').name).toBe('Conflict');
  });
});

const COUNTER_META: AggregateMeta = {
  aggregateType: 'Counter',
  eventPrefix: 'mom.test.counter',
  publishesState: false,
};

class Counter extends AggregateRoot {
  readonly meta = COUNTER_META;
  value = 0;

  static create(): Counter {
    const c = new Counter(uuid7(), uuid7(), 1);
    c.markNew();
    c.recordEvent('created', new Date(), { value: 0 });
    return c;
  }

  increment(): void {
    this.value += 1;
    this.recordEvent('incremented', new Date(), { value: this.value });
  }
}

describe('AggregateRoot', () => {
  it('bumps the version once per unit of work', () => {
    const c = Counter.create();
    expect(c.version).toBe(1);
    c.markPersisted();
    expect(c.pullEvents().map((e) => e.type)).toEqual(['mom.test.counter.created.v1']);

    c.increment();
    c.increment();
    expect(c.version).toBe(2);
    expect(c.persistedVersion).toBe(1);
    const events = c.pullEvents();
    expect(events.map((e) => e.aggregateVersion)).toEqual([2, 2]);
    c.markPersisted();
    expect(c.persistedVersion).toBe(2);
  });
});
