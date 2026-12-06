import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
const { qs, toCsv } = await import('../src/api/inventory');

describe('inventory api helpers', () => {
  it('builds query strings without empty values', () => {
    expect(qs({ site_id: 'a', q: '', item_type: null, limit: 50, x: undefined })).toBe(
      '?site_id=a&limit=50',
    );
    expect(qs({})).toBe('');
  });

  it('exports report rows as CSV, flattening nested refs and quoting', () => {
    const csv = toCsv([
      {
        item: { code: 'STEEL', name: 'Steel, cold rolled' },
        on_hand: '150',
        value: null,
        by_warehouse: [],
      },
      { item: { code: 'BOLT', name: 'Bolt "M8"' }, on_hand: '10', value: '20' },
    ]);
    expect(csv.split('\n')).toEqual([
      'item.code,item.name,on_hand,value',
      'STEEL,"Steel, cold rolled",150,',
      'BOLT,"Bolt ""M8""",10,20',
    ]);
  });
});
