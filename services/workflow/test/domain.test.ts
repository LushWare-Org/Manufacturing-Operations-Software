/**
 * Pure workflow rules (docs/DEV_SECTIONS/J §12): structured conditions, graph validation and
 * transition selection, approval stage modes, business-hour SLA clocks, lifecycle guards and the
 * built-in templates.
 */
import { describe, expect, it } from 'vitest';
import type { WfCondition, WfGraphBody } from '@mom/contracts';
import { addMinutes } from '../src/domain/calendar';
import { evaluate, type Facts } from '../src/domain/conditions';
import { selectTransitions, validateGraph, type Graph, type GraphNode } from '../src/domain/graph';
import { exceptionActions, guard, requestActions } from '../src/domain/record';
import { nextSequential, stageOutcome, type StageTask } from '../src/domain/stage';
import { TEMPLATES } from '../src/domain/templates';

const facts = (over: Partial<Facts> = {}): Facts => ({
  amount: '12500.00',
  currency: 'USD',
  priority: 'normal',
  category: 'procurement',
  request_type: 'purchase_requisition',
  emergency: false,
  site_id: '00000000-0000-0000-0000-0000000000a1',
  source_module: 'procurement',
  source_type: 'requisition',
  department_id: null,
  requester_kind: 'user',
  context: { supplier: { risk: 'high' }, lines: 3 },
  ...over,
});

const toGraph = (body: WfGraphBody): Graph => ({
  nodes: body.nodes.map((n) => ({
    key: n.key,
    type: n.type,
    name: n.name ?? null,
    config: n.config ?? {},
    position: null,
  })),
  transitions: body.transitions.map((t) => ({
    from: t.from,
    to: t.to,
    on: t.on ?? null,
    condition: t.condition ?? null,
    priority: t.priority ?? 100,
  })),
});

const role = (role_code: string) => ({ type: 'role', role_code, scope: 'site' });
const node = (
  key: string,
  type: GraphNode['type'],
  config: Record<string, unknown> = {},
): GraphNode => ({
  key,
  type,
  name: key,
  config,
  position: null,
});
const edge = (
  from: string,
  to: string,
  on: Graph['transitions'][number]['on'] = null,
  condition: WfCondition | null = null,
) => ({
  from,
  to,
  on,
  condition,
  priority: 100,
});

/** start → manager (approval) → approved / rejected ends. */
const simple = (): Graph => ({
  nodes: [
    node('start', 'start'),
    node('manager', 'approval', { mode: 'any', assignees: [role('supervisor')] }),
    node('ok', 'end', { outcome: 'approved' }),
    node('no', 'end', { outcome: 'rejected' }),
  ],
  transitions: [
    edge('start', 'manager'),
    edge('manager', 'ok', 'approved'),
    edge('manager', 'no', 'rejected'),
  ],
});
const codes = (g: Graph) => validateGraph(g).map((i) => i.code);
const errors = (g: Graph) =>
  validateGraph(g)
    .filter((i) => i.severity === 'error')
    .map((i) => i.code);

describe('conditions', () => {
  it('compares amounts numerically, not as text', () => {
    expect(evaluate({ field: 'amount', op: 'gt', value: 9000 }, facts())).toBe(true);
    expect(evaluate({ field: 'amount', op: 'lt', value: 9000 }, facts())).toBe(false);
    expect(evaluate({ field: 'amount', op: 'gte', value: '12500' }, facts())).toBe(true);
  });

  it('reads nested context facts and combines with all / any / not', () => {
    const risky: WfCondition = {
      all: [
        { field: 'category', op: 'eq', value: 'procurement' },
        {
          any: [
            { field: 'context.supplier.risk', op: 'in', value: ['high', 'critical'] },
            { field: 'emergency', op: 'eq', value: true },
          ],
        },
        { not: { field: 'priority', op: 'eq', value: 'low' } },
      ],
    };
    expect(evaluate(risky, facts())).toBe(true);
    expect(evaluate(risky, facts({ context: { supplier: { risk: 'low' } } }))).toBe(false);
  });

  it('treats a missing field as absent', () => {
    expect(evaluate({ field: 'context.unknown', op: 'exists' }, facts())).toBe(false);
    expect(evaluate({ field: 'context.unknown', op: 'eq', value: 'x' }, facts())).toBe(false);
    expect(evaluate({ field: 'context.unknown', op: 'neq', value: 'x' }, facts())).toBe(true);
    expect(evaluate({ field: 'amount', op: 'gt', value: 1 }, facts({ amount: null }))).toBe(false);
  });
});

describe('graph validation', () => {
  it('accepts a minimal approval flow', () => {
    expect(errors(simple())).toEqual([]);
  });

  it('requires start and end nodes', () => {
    const g = simple();
    g.nodes = g.nodes.filter((n) => n.type !== 'start' && n.type !== 'end');
    g.transitions = [];
    expect(errors(g)).toEqual(expect.arrayContaining(['START_MISSING', 'END_MISSING']));
  });

  it('rejects transitions to unknown steps', () => {
    const g = simple();
    g.transitions.push(edge('manager', 'ghost', 'returned'));
    expect(errors(g)).toContain('UNKNOWN_NODE');
  });

  it('needs an approved path and outcome-labelled transitions out of approvals', () => {
    const g = simple();
    g.transitions = [edge('start', 'manager'), edge('manager', 'ok')];
    expect(errors(g)).toEqual(
      expect.arrayContaining(['APPROVED_PATH_MISSING', 'OUTCOME_REQUIRED']),
    );
  });

  it('reports invalid step configuration', () => {
    const g = simple();
    g.nodes[1]!.config = { mode: 'threshold', assignees: [] };
    expect(errors(g)).toContain('INVALID_CONFIG');
  });

  it('finds unreachable steps', () => {
    const g = simple();
    g.nodes.push(node('orphan', 'end', { outcome: 'approved' }));
    expect(codes(g)).toContain('UNREACHABLE_NODE');
  });

  it('rejects a loop that never waits for a person or a timer', () => {
    const g: Graph = {
      nodes: [
        node('start', 'start'),
        node('a', 'notification', { recipients: [{ type: 'requester' }], message: 'hi' }),
        node('b', 'notification', { recipients: [{ type: 'requester' }], message: 'again' }),
        node('done', 'end', { outcome: 'approved' }),
      ],
      transitions: [edge('start', 'a'), edge('a', 'b'), edge('b', 'a')],
    };
    expect(errors(g)).toContain('UNCONTROLLED_CYCLE');
  });

  it('accepts a return loop through an approval (a controlled cycle)', () => {
    const g = simple();
    g.nodes.push(node('fix', 'wait', { minutes: 60 }));
    g.transitions.push(edge('manager', 'fix', 'returned'), edge('fix', 'manager'));
    expect(errors(g)).not.toContain('UNCONTROLLED_CYCLE');
  });

  it('requires a default branch on condition steps', () => {
    const g: Graph = {
      nodes: [
        node('start', 'start'),
        node('big', 'condition'),
        node('ok', 'end', { outcome: 'approved' }),
        node('no', 'end', { outcome: 'rejected' }),
      ],
      transitions: [
        edge('start', 'big'),
        edge('big', 'ok', null, { field: 'amount', op: 'gt', value: 1000 }),
        edge('big', 'no', null, { field: 'amount', op: 'lte', value: 1000 }),
      ],
    };
    expect(errors(g)).toContain('CONDITION_DEFAULT_MISSING');
  });

  it('reports unknown escalation policies', () => {
    const g = simple();
    g.nodes[1]!.config = {
      mode: 'any',
      assignees: [role('supervisor')],
      escalation_policy: 'NOPE',
    };
    expect(
      validateGraph(g, { policies: new Set(['STANDARD_APPROVAL']) }).map((i) => i.code),
    ).toContain('UNKNOWN_POLICY');
  });

  it('flags a threshold that more approvers than assignees would need', () => {
    const g = simple();
    g.nodes[1]!.config = {
      mode: 'threshold',
      min_approvals: 3,
      assignees: [
        { type: 'user', user_id: '00000000-0000-0000-0000-0000000000b1' },
        { type: 'user', user_id: '00000000-0000-0000-0000-0000000000b2' },
      ],
    };
    expect(codes(g)).toEqual(expect.arrayContaining(['UNREACHABLE_THRESHOLD']));
  });
});

describe('transition selection', () => {
  it('follows the outcome of an approval', () => {
    const g = simple();
    const manager = g.nodes[1]!;
    expect(selectTransitions(g, manager, 'approved', facts()).map((t) => t.to)).toEqual(['ok']);
    expect(selectTransitions(g, manager, 'rejected', facts()).map((t) => t.to)).toEqual(['no']);
    expect(selectTransitions(g, manager, 'returned', facts())).toEqual([]);
  });

  it('takes the first matching condition by priority, else the default', () => {
    const g: Graph = {
      nodes: [node('c', 'condition'), node('x', 'end'), node('y', 'end'), node('z', 'end')],
      transitions: [
        { ...edge('c', 'x', null, { field: 'amount', op: 'gt', value: 10000 }), priority: 20 },
        { ...edge('c', 'y', null, { field: 'amount', op: 'gt', value: 1000 }), priority: 10 },
        edge('c', 'z', 'default'),
      ],
    };
    const c = g.nodes[0]!;
    expect(selectTransitions(g, c, null, facts()).map((t) => t.to)).toEqual(['y']);
    expect(selectTransitions(g, c, null, facts({ amount: '50' })).map((t) => t.to)).toEqual(['z']);
  });

  it('follows every branch of a parallel split', () => {
    const g: Graph = {
      nodes: [node('s', 'parallel_split'), node('a', 'end'), node('b', 'end')],
      transitions: [edge('s', 'a'), edge('s', 'b')],
    };
    expect(selectTransitions(g, g.nodes[0]!, null, facts())).toHaveLength(2);
  });
});

describe('approval stage modes', () => {
  const t = (
    decision: StageTask['decision'],
    status: StageTask['status'] = decision ? 'completed' : 'pending',
    sequence = 0,
  ): StageTask => ({
    decision,
    status,
    sequence,
  });

  it('any: first approval wins; rejected once everyone rejected', () => {
    expect(stageOutcome('any', null, [t('approve'), t(null)])).toBe('approved');
    expect(stageOutcome('any', null, [t('reject'), t(null)])).toBeNull();
    expect(stageOutcome('any', null, [t('reject'), t('reject')])).toBe('rejected');
  });

  it('all: unanimous; one rejection rejects at once', () => {
    expect(stageOutcome('all', null, [t('approve'), t(null)])).toBeNull();
    expect(stageOutcome('all', null, [t('approve'), t('approve')])).toBe('approved');
    expect(stageOutcome('all', null, [t('reject'), t(null)])).toBe('rejected');
  });

  it('sequential: in order, any rejection rejects', () => {
    const tasks = [t('approve', 'completed', 1), t(null, 'waiting', 3), t(null, 'waiting', 2)];
    expect(stageOutcome('sequential', null, tasks)).toBeNull();
    expect(nextSequential(tasks)?.sequence).toBe(2);
    expect(
      stageOutcome('sequential', null, [
        t('approve', 'completed', 1),
        t('reject', 'completed', 2),
        t(null, 'waiting', 3),
      ]),
    ).toBe('rejected');
  });

  it('threshold: approves at N; rejects when N can no longer be reached', () => {
    expect(stageOutcome('threshold', 2, [t('approve'), t('approve'), t(null)])).toBe('approved');
    expect(stageOutcome('threshold', 2, [t('approve'), t('reject'), t(null)])).toBeNull();
    expect(stageOutcome('threshold', 2, [t('reject'), t('reject'), t(null)])).toBe('rejected');
  });

  it('return wins over everything; abstentions approve nothing; replaced tasks do not count', () => {
    expect(stageOutcome('any', null, [t('approve'), t('return')])).toBe('returned');
    expect(stageOutcome('all', null, [t('abstain'), t('abstain')])).toBe('rejected');
    expect(stageOutcome('all', null, [t('approve'), t(null, 'delegated')])).toBe('approved');
  });

  it('an expired task in an all stage rejects (escalation never approves)', () => {
    expect(stageOutcome('all', null, [t('approve'), t(null, 'expired')])).toBe('rejected');
    expect(stageOutcome('any', null, [t(null, 'expired')])).toBe('rejected');
  });
});

describe('SLA clock', () => {
  const clock = {
    use_business_hours: true,
    calendar: { days: [1, 2, 3, 4, 5], start: '08:00', end: '17:00', holidays: ['2026-12-25'] },
  };

  it('counts wall-clock minutes without business hours', () => {
    expect(addMinutes(new Date('2026-12-11T16:00:00Z'), 120, null).toISOString()).toBe(
      '2026-12-11T18:00:00.000Z',
    );
  });

  it('skips nights and weekends', () => {
    // Friday 16:00 + 2 working hours → Monday 09:00.
    expect(addMinutes(new Date('2026-12-11T16:00:00Z'), 120, clock).toISOString()).toBe(
      '2026-12-14T09:00:00.000Z',
    );
  });

  it('starts counting at opening time and skips holidays', () => {
    // Thursday 24 Dec 20:00 → 25 Dec is a holiday → Monday 28 Dec 08:00 + 1 h.
    expect(addMinutes(new Date('2026-12-24T20:00:00Z'), 60, clock).toISOString()).toBe(
      '2026-12-28T09:00:00.000Z',
    );
  });

  it('works in the plant time zone', () => {
    // 08:00 in Colombo (UTC+05:30) is 02:30 UTC.
    expect(
      addMinutes(new Date('2026-12-14T00:00:00Z'), 30, clock, 'Asia/Colombo').toISOString(),
    ).toBe('2026-12-14T03:00:00.000Z');
  });
});

describe('lifecycle guards', () => {
  it('offers request actions by state', () => {
    expect(requestActions('draft')).toEqual(
      expect.arrayContaining(['submit', 'withdraw', 'cancel']),
    );
    expect(requestActions('pending')).not.toContain('submit');
    expect(requestActions('approved')).toEqual([]);
  });

  it('offers exception actions by state', () => {
    expect(exceptionActions('open')).toContain('acknowledge');
    expect(exceptionActions('closed')).toEqual(['reopen']);
  });

  it('refuses an action from the wrong state', () => {
    expect(() => guard('approval_request', 'submit', 'approved', ['draft', 'returned'])).toThrow(
      /Cannot submit/,
    );
  });
});

describe('templates', () => {
  it.each(TEMPLATES.map((t) => [t.code, t] as const))(
    '%s is a valid workflow',
    (_code, template) => {
      const issues = validateGraph(toGraph(template.graph), {
        policies: new Set([
          'STANDARD_APPROVAL',
          'CRITICAL_APPROVAL',
          'STANDARD_EXCEPTION',
          'CRITICAL_EXCEPTION',
        ]),
      });
      expect(issues.filter((i) => i.severity === 'error')).toEqual([]);
    },
  );

  it('covers the required business flows', () => {
    const categories = new Set(TEMPLATES.map((t) => t.category));
    for (const c of [
      'production',
      'procurement',
      'maintenance',
      'quality',
      'planning',
      'production_change',
      'exception',
    ])
      expect(categories).toContain(c);
  });
});
