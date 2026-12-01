import { describe, expect, it } from 'vitest';
import { InvalidStateTransition, ValidationFailed, uuid7 } from '@mom/kernel';
import { Item } from '../src/domain/item';

const now = new Date('2026-03-01T08:00:00Z');
const later = new Date('2026-03-02T08:00:00Z');

function bracket(overrides: Partial<Parameters<typeof Item.create>[0]> = {}) {
  return Item.create({
    tenantId: uuid7(),
    code: ' brk-100 ',
    name: ' Steel bracket ',
    itemType: 'finished',
    baseUom: 'ea',
    now,
    ...overrides,
  });
}

function violationsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ValidationFailed) return e.violations.map((v) => v.code).sort();
    throw e;
  }
  throw new Error('expected ValidationFailed');
}

describe('Item.create', () => {
  it('normalises and defaults', () => {
    const item = bracket();
    expect([item.code, item.name, item.baseUom]).toEqual(['BRK-100', 'Steel bracket', 'EA']);
    expect([item.status, item.tracking, item.procurement]).toEqual(['active', 'none', 'make']);
    expect(bracket({ itemType: 'raw' }).procurement).toBe('buy');
  });

  it('records the created event, transition and version 1', () => {
    const item = bracket();
    const [event] = item.pullEvents();
    expect(event?.type).toBe('mom.product_definition.item.created.v1');
    expect(event?.aggregateVersion).toBe(1);
    expect(event?.data).toMatchObject({ code: 'BRK-100', item_type: 'finished' });
    expect(item.pullTransitions()).toMatchObject([
      { action: 'create', fromState: null, toState: 'active' },
    ]);
  });

  it('collects all violations', () => {
    expect(
      violationsOf(() =>
        bracket({ code: 'bad code', name: '', baseUom: 'kilograms!', shelfLifeDays: -1 }),
      ),
    ).toEqual([
      'INVALID_CODE',
      'INVALID_UOM',
      'OUT_OF_RANGE',
      'REQUIRED',
      'SHELF_LIFE_REQUIRES_TRACKING',
    ]);
  });

  it('rejects make-only raw material', () => {
    expect(violationsOf(() => bracket({ itemType: 'raw', procurement: 'make' }))).toEqual([
      'PROCUREMENT_TYPE_MISMATCH',
    ]);
  });

  it('requires tracking for shelf life', () => {
    expect(violationsOf(() => bracket({ shelfLifeDays: 30 }))).toEqual([
      'SHELF_LIFE_REQUIRES_TRACKING',
    ]);
    expect(bracket({ shelfLifeDays: 30, tracking: 'lot' }).shelfLifeDays).toBe(30);
  });
});

describe('Item behaviour', () => {
  it('records only real changes, bumping the version once', () => {
    const item = bracket();
    item.pullEvents();
    item.markPersisted();
    item.updateDetails({ now: later, name: 'Steel bracket', description: 'Powder coated' });
    const [event] = item.pullEvents();
    expect(event?.data).toMatchObject({
      changes: { description: { from: null, to: 'Powder coated' } },
    });
    expect(Object.keys(event?.data.changes as object)).toEqual(['description']);
    expect(item.version).toBe(2);

    item.markPersisted();
    item.updateDetails({ now: later, name: 'Steel bracket' });
    expect(item.pullEvents()).toEqual([]);
    expect(item.version).toBe(2);
  });

  it('can clear optional fields', () => {
    const item = bracket({ description: 'x', tracking: 'lot', shelfLifeDays: 10 });
    item.updateDetails({ now: later, clear: ['description', 'shelf_life_days'] });
    expect([item.description, item.shelfLifeDays]).toEqual([null, null]);
  });

  it('follows its lifecycle: block, unblock, obsolete', () => {
    const item = bracket();
    expect(item.allowedActions).toEqual(['block', 'obsolete']);
    item.apply('block', later, 'quality hold');
    expect(item.status).toBe('blocked');
    item.apply('unblock', later);
    item.apply('obsolete', later);
    expect(item.allowedActions).toEqual([]);
    expect(() => item.apply('unblock', later)).toThrow(InvalidStateTransition);
  });

  it('freezes obsolete items', () => {
    const item = bracket();
    item.apply('obsolete', later);
    expect(() => item.updateDetails({ now: later, name: 'x' })).toThrow(/Obsolete/);
  });
});
