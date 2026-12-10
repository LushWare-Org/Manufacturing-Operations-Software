import { describe, expect, it } from 'vitest';
import { flowPredecessors, layoutFlow } from '../src/components/RoutingFlow';

const op = (id: string, sequence: number) => ({
  id,
  operation_code: id.toUpperCase(),
  name: id,
  sequence,
  is_mandatory: true,
  work_center: { code: 'WC' },
});
const ops = [op('cut', 10), op('weld', 20), op('paint', 30), op('final', 40)];

describe('routing flow layout', () => {
  it('puts parallel branches in one column, after their predecessor', () => {
    const l = layoutFlow(ops, { weld: ['cut'], paint: ['cut'], final: ['weld', 'paint'] });
    const x = (id: string) => l.pos.get(id)!.x;
    expect(x('weld')).toBeGreaterThan(x('cut'));
    expect(x('paint')).toBe(x('weld'));
    expect(l.pos.get('paint')!.y).toBeGreaterThan(l.pos.get('weld')!.y);
    expect(x('final')).toBeGreaterThan(x('paint'));
    expect(l.edges).toHaveLength(4);
    expect(l.cyclic.size).toBe(0);
  });

  it('flags only the operations on a cycle, not those after it', () => {
    const l = layoutFlow(ops, { weld: ['cut', 'paint'], paint: ['weld'], final: ['paint'] });
    expect([...l.cyclic].sort()).toEqual(['paint', 'weld']);
  });

  it('ignores unknown and self predecessors', () => {
    const l = layoutFlow(ops, { weld: ['weld', 'gone'] });
    expect(l.edges).toEqual([]);
  });

  it('draws a sequential routing as the chain of its sequence', () => {
    const preds = flowPredecessors(
      [
        { id: 'b', sequence: 20, predecessor_ids: [] },
        { id: 'a', sequence: 10, predecessor_ids: [] },
        { id: 'c', sequence: 30, predecessor_ids: ['a'] },
      ],
      'sequential',
    );
    expect(preds).toEqual({ a: [], b: ['a'], c: ['b'] });
  });
});
