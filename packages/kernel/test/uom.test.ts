import { describe, expect, it } from 'vitest';
import { ValidationFailed, resolveFactor, toBase, type UomConversionRow } from '../src';

const ITEM = 'item-1';
const rows: UomConversionRow[] = [
  { item_id: null, from_uom: 'BOX', to_uom: 'EA', factor: '10' },
  { item_id: ITEM, from_uom: 'BOX', to_uom: 'EA', factor: '24' },
  { item_id: null, from_uom: 'KG', to_uom: 'G', factor: '1000' },
];

describe('unit conversion', () => {
  it('prefers the item-specific row, then the global one, both ways', () => {
    expect(resolveFactor(rows, ITEM, 'BOX', 'EA')!.toFixed()).toBe('24');
    expect(resolveFactor(rows, 'other', 'BOX', 'EA')!.toFixed()).toBe('10');
    expect(resolveFactor(rows, ITEM, 'G', 'KG')!.toFixed()).toBe('0.001');
    expect(resolveFactor(rows, ITEM, 'EA', 'EA')!.toFixed()).toBe('1');
  });

  it('never chains conversions', () => {
    expect(resolveFactor(rows, ITEM, 'BOX', 'G')).toBeNull();
  });

  it('converts exactly and refuses what the base unit cannot hold', () => {
    expect(toBase('2', '24', 0).toFixed()).toBe('48');
    expect(toBase('12', '0.083333333333', 0).toFixed()).toBe('1');
    expect(() => toBase('0.1', '24', 0)).toThrow(ValidationFailed);
    expect(() => toBase('1', '0.0000001')).toThrow(/more than 6 decimals/);
  });
});
