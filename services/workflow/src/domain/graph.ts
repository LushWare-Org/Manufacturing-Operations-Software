/**
 * Workflow graphs (plan §6.2–6.3): normalisation of a definition version's nodes and transitions,
 * validation (a version with any error cannot be published) and transition selection.
 */
import {
  WF_NODE_CONFIG,
  type WfApprovalConfig,
  type WfCondition,
  type WfNodeType,
  type WfTransitionOn,
  type WfValidationIssue,
} from '@mom/contracts';
import { evaluate, type Facts } from './conditions';

export interface GraphNode {
  key: string;
  type: WfNodeType;
  name: string | null;
  config: Record<string, unknown>;
  position: { x: number; y: number } | null;
}
export interface GraphTransition {
  from: string;
  to: string;
  on: WfTransitionOn | null;
  condition: WfCondition | null;
  priority: number;
}
export interface Graph {
  nodes: GraphNode[];
  transitions: GraphTransition[];
}

/** Types that complete immediately and have exactly one way out. */
const SINGLE_OUT: readonly WfNodeType[] = [
  'start',
  'action',
  'notification',
  'wait',
  'escalation',
  'exception',
  'parallel_join',
];
const APPROVING: readonly WfNodeType[] = ['approval', 'review'];
/** Nodes that stop and wait for a person or a timer: a cycle through one of them is controlled. */
const WAITING: readonly WfNodeType[] = ['approval', 'review', 'wait'];

const issue = (
  severity: 'error' | 'warning',
  code: string,
  message: string,
  node: string | null = null,
): WfValidationIssue => ({ severity, code, message, node_key: node });

/** Parse node configs with their schema (defaults applied); invalid configs are reported. */
export function normalizeConfig(
  type: WfNodeType,
  config: Record<string, unknown>,
): { config: Record<string, unknown>; error: string | null } {
  const parsed = WF_NODE_CONFIG[type].safeParse(config ?? {});
  if (parsed.success) return { config: parsed.data as Record<string, unknown>, error: null };
  return {
    config: config ?? {},
    error: parsed.error.issues
      .map((i) => `${i.path.map(String).join('.') || 'config'}: ${i.message}`)
      .join('; '),
  };
}

export const approvalConfig = (node: GraphNode) => node.config as unknown as WfApprovalConfig;

export function outgoing(graph: Graph, key: string): GraphTransition[] {
  return graph.transitions
    .filter((t) => t.from === key)
    .sort((a, b) => a.priority - b.priority || a.to.localeCompare(b.to));
}
export const incoming = (graph: Graph, key: string) =>
  graph.transitions.filter((t) => t.to === key);
export const nodeOf = (graph: Graph, key: string) => graph.nodes.find((n) => n.key === key) ?? null;

export interface ValidationContext {
  /** Escalation policy codes that exist (unknown codes are errors). */
  policies?: ReadonlySet<string>;
  /** Role codes known from the directory (unknown codes are warnings: roles may come later). */
  roles?: ReadonlySet<string>;
}

export function validateGraph(graph: Graph, ctx: ValidationContext = {}): WfValidationIssue[] {
  const out: WfValidationIssue[] = [];
  const keys = new Map<string, GraphNode>();
  for (const n of graph.nodes) {
    if (keys.has(n.key))
      out.push(issue('error', 'DUPLICATE_NODE', `Node key ${n.key} is used twice`, n.key));
    keys.set(n.key, n);
    const { error } = normalizeConfig(n.type, n.config);
    if (error) out.push(issue('error', 'INVALID_CONFIG', `${n.name ?? n.key}: ${error}`, n.key));
  }
  const starts = graph.nodes.filter((n) => n.type === 'start');
  if (starts.length === 0)
    out.push(issue('error', 'START_MISSING', 'The workflow needs a start node'));
  if (starts.length > 1)
    out.push(
      issue('error', 'START_MULTIPLE', 'The workflow has more than one start node', starts[1]!.key),
    );
  if (!graph.nodes.some((n) => n.type === 'end'))
    out.push(issue('error', 'END_MISSING', 'The workflow needs at least one end node'));

  const seen = new Set<string>();
  for (const t of graph.transitions) {
    for (const k of [t.from, t.to]) {
      if (!keys.has(k))
        out.push(issue('error', 'UNKNOWN_NODE', `A transition refers to unknown node ${k}`, k));
    }
    const id = `${t.from}>${t.to}|${t.on ?? ''}`;
    if (seen.has(id))
      out.push(
        issue(
          'error',
          'DUPLICATE_TRANSITION',
          `Transition ${t.from} → ${t.to} is defined twice`,
          t.from,
        ),
      );
    seen.add(id);
  }
  if (out.some((i) => i.code === 'UNKNOWN_NODE' || i.code === 'DUPLICATE_NODE')) return out;

  for (const n of graph.nodes) {
    const outs = outgoing(graph, n.key);
    const ins = incoming(graph, n.key);
    const label = n.name ?? n.key;
    if (n.type === 'start' && ins.length > 0)
      out.push(issue('error', 'START_INCOMING', 'Nothing may lead back to the start node', n.key));
    if (n.type === 'end' && outs.length > 0)
      out.push(
        issue('error', 'END_OUTGOING', `End node ${label} cannot have outgoing transitions`, n.key),
      );
    if (SINGLE_OUT.includes(n.type) && outs.length !== 1)
      out.push(
        issue(
          'error',
          outs.length === 0 ? 'UNDEFINED_TRANSITION' : 'OUTGOING_COUNT',
          `${label} (${n.type}) needs exactly one outgoing transition`,
          n.key,
        ),
      );
    if (APPROVING.includes(n.type)) {
      const cfg = normalizeConfig(n.type, n.config).config as unknown as WfApprovalConfig;
      if (!outs.some((t) => t.on === 'approved'))
        out.push(
          issue(
            'error',
            'APPROVED_PATH_MISSING',
            `${label} has no transition for "approved"`,
            n.key,
          ),
        );
      for (const t of outs) {
        if (!t.on || t.on === 'default')
          out.push(
            issue(
              'error',
              'OUTCOME_REQUIRED',
              `Transitions out of ${label} need an outcome (approved, rejected or returned)`,
              n.key,
            ),
          );
        if (t.condition)
          out.push(
            issue(
              'error',
              'CONDITION_NOT_ALLOWED',
              `Use a condition node after ${label} to branch on facts`,
              n.key,
            ),
          );
      }
      const byOutcome = new Map<string, number>();
      for (const t of outs) byOutcome.set(t.on ?? '', (byOutcome.get(t.on ?? '') ?? 0) + 1);
      for (const [o, c] of byOutcome)
        if (c > 1)
          out.push(
            issue('error', 'AMBIGUOUS_OUTCOME', `${label} has ${c} transitions for "${o}"`, n.key),
          );
      if (Array.isArray(cfg.assignees) && cfg.assignees.length === 0)
        out.push(issue('error', 'NO_APPROVERS', `${label} has no approval recipients`, n.key));
      if (cfg.mode === 'threshold' && !cfg.min_approvals)
        out.push(
          issue(
            'error',
            'MIN_APPROVALS_REQUIRED',
            `${label}: a threshold stage needs min_approvals`,
            n.key,
          ),
        );
      if (n.type === 'approval' && cfg.assignees?.some((a) => a.type === 'requester'))
        out.push(
          issue(
            'error',
            'REQUESTER_APPROVER',
            `${label}: the requester cannot be an approver (use a review node)`,
            n.key,
          ),
        );
      if (
        cfg.min_approvals &&
        cfg.assignees?.every((a) => a.type === 'user') &&
        cfg.min_approvals > cfg.assignees.length
      )
        out.push(
          issue(
            'error',
            'UNREACHABLE_THRESHOLD',
            `${label}: min_approvals is higher than the number of approvers`,
            n.key,
          ),
        );
      if (cfg.mode === 'sequential' && cfg.assignees?.some((a) => a.type === 'role'))
        out.push(
          issue(
            'warning',
            'SEQUENTIAL_ROLE',
            `${label}: in a sequential stage each role is one step; anyone in the role may act`,
            n.key,
          ),
        );
      if (ctx.roles)
        for (const a of cfg.assignees ?? [])
          if (a.type === 'role' && !ctx.roles.has(a.role_code))
            out.push(
              issue(
                'warning',
                'UNKNOWN_ROLE',
                `${label}: nobody holds role ${a.role_code} yet`,
                n.key,
              ),
            );
      if (ctx.policies && cfg.escalation_policy && !ctx.policies.has(cfg.escalation_policy))
        out.push(
          issue(
            'error',
            'UNKNOWN_POLICY',
            `${label}: escalation policy ${cfg.escalation_policy} does not exist`,
            n.key,
          ),
        );
    }
    if (n.type === 'condition') {
      const defaults = outs.filter((t) => t.on === 'default');
      const conditional = outs.filter((t) => t.on !== 'default');
      if (defaults.length !== 1)
        out.push(
          issue(
            'error',
            'CONDITION_DEFAULT_MISSING',
            `${label} needs exactly one default transition`,
            n.key,
          ),
        );
      if (conditional.length === 0)
        out.push(
          issue(
            'error',
            'CONDITION_BRANCH_MISSING',
            `${label} needs at least one conditional transition`,
            n.key,
          ),
        );
      for (const t of conditional)
        if (!t.condition)
          out.push(
            issue('error', 'UNRESOLVABLE_CONDITION', `${label} → ${t.to} has no condition`, n.key),
          );
    } else if (!APPROVING.includes(n.type)) {
      for (const t of outs)
        if (t.condition)
          out.push(
            issue(
              'error',
              'CONDITION_NOT_ALLOWED',
              `Only condition nodes branch on conditions (${label})`,
              n.key,
            ),
          );
    }
    if (n.type === 'parallel_split' && outs.length < 2)
      out.push(issue('error', 'SPLIT_BRANCHES', `${label} needs at least two branches`, n.key));
    if (n.type === 'parallel_join' && ins.length < 2)
      out.push(
        issue('error', 'JOIN_INCOMING', `${label} needs at least two incoming branches`, n.key),
      );
  }

  // Reachability from the start and completion paths to an end.
  const start = starts[0];
  if (start) {
    const reach = walk(graph, start.key, (k) => outgoing(graph, k).map((t) => t.to));
    for (const n of graph.nodes)
      if (!reach.has(n.key))
        out.push(
          issue(
            'error',
            'UNREACHABLE_NODE',
            `${n.name ?? n.key} cannot be reached from the start`,
            n.key,
          ),
        );
  }
  const ends = graph.nodes.filter((n) => n.type === 'end').map((n) => n.key);
  const canEnd = new Set<string>();
  for (const e of ends)
    for (const k of walk(graph, e, (x) => incoming(graph, x).map((t) => t.from))) canEnd.add(k);
  for (const n of graph.nodes)
    if (!canEnd.has(n.key))
      out.push(
        issue(
          'error',
          'NO_COMPLETION_PATH',
          `${n.name ?? n.key} has no path to an end node`,
          n.key,
        ),
      );

  // Cycles must pass through a node that waits for a person or a timer.
  for (const scc of stronglyConnected(graph)) {
    const looped =
      scc.length > 1 || graph.transitions.some((t) => t.from === scc[0] && t.to === scc[0]);
    if (looped && !scc.some((k) => WAITING.includes(keys.get(k)!.type)))
      out.push(
        issue(
          'error',
          'UNCONTROLLED_CYCLE',
          `Circular transitions without an approval or wait step: ${scc.join(' → ')}`,
          scc[0],
        ),
      );
  }

  // Parallel structure: every branch of a split walks (on its approved path) to the same join.
  for (const split of graph.nodes.filter((n) => n.type === 'parallel_split')) {
    const joins = new Set<string>();
    let broken = false;
    for (const t of outgoing(graph, split.key)) {
      const r = branchJoin(graph, t.to);
      if (!r.join) {
        broken = true;
        out.push(
          issue(
            'error',
            'INVALID_PARALLEL_BRANCH',
            `${split.name ?? split.key}: branch via ${t.to} ${r.problem}`,
            split.key,
          ),
        );
      } else joins.add(r.join);
    }
    if (!broken && joins.size !== 1)
      out.push(
        issue(
          'error',
          'INVALID_JOIN',
          `${split.name ?? split.key}: branches must meet at one join`,
          split.key,
        ),
      );
    if (!broken && joins.size === 1) {
      const join = [...joins][0]!;
      if (incoming(graph, join).length !== outgoing(graph, split.key).length)
        out.push(
          issue(
            'error',
            'INVALID_JOIN',
            `${join} must have one incoming transition per branch of ${split.key}`,
            join,
          ),
        );
    }
  }
  return dedupe(out);
}

function dedupe(list: WfValidationIssue[]): WfValidationIssue[] {
  const seen = new Set<string>();
  return list.filter((i) => {
    const k = `${i.code}|${i.node_key}|${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function walk(graph: Graph, from: string, next: (k: string) => string[]): Set<string> {
  const seen = new Set<string>([from]);
  const stack = [from];
  while (stack.length) {
    const k = stack.pop()!;
    for (const n of next(k)) {
      if (seen.has(n)) continue;
      seen.add(n);
      stack.push(n);
    }
  }
  return seen;
}

/** The join a parallel branch reaches on its main (approved / only) path. */
function branchJoin(graph: Graph, first: string): { join: string | null; problem: string } {
  let key = first;
  for (let steps = 0; steps < 100; steps++) {
    const node = nodeOf(graph, key);
    if (!node) return { join: null, problem: 'leads to an unknown node' };
    if (node.type === 'parallel_join') return { join: key, problem: '' };
    if (
      node.type === 'condition' ||
      node.type === 'parallel_split' ||
      node.type === 'end' ||
      node.type === 'start'
    )
      return {
        join: null,
        problem: `reaches a ${node.type} node before its join (not allowed inside parallel branches)`,
      };
    const outs = outgoing(graph, key);
    const next = APPROVING.includes(node.type) ? outs.find((t) => t.on === 'approved') : outs[0];
    if (!next) return { join: null, problem: 'stops before reaching a join' };
    key = next.to;
  }
  return { join: null, problem: 'is too long or loops' };
}

/** Tarjan's strongly connected components (returned as node key lists). */
function stronglyConnected(graph: Graph): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const on = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  const visit = (v: string) => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    on.add(v);
    for (const t of outgoing(graph, v)) {
      if (!idx.has(t.to)) {
        visit(t.to);
        low.set(v, Math.min(low.get(v)!, low.get(t.to)!));
      } else if (on.has(t.to)) low.set(v, Math.min(low.get(v)!, idx.get(t.to)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      out.push(comp.reverse());
    }
  };
  for (const n of graph.nodes) if (!idx.has(n.key)) visit(n.key);
  return out;
}

/**
 * Transitions to follow out of a completed node. Approval / review: the one for its outcome
 * (none = the engine applies the default behaviour). Condition: the first matching condition by
 * priority, else the default. Split: all. Others: the single transition.
 */
export function selectTransitions(
  graph: Graph,
  node: GraphNode,
  outcome: string | null,
  facts: Facts,
): GraphTransition[] {
  const outs = outgoing(graph, node.key);
  switch (node.type) {
    case 'approval':
    case 'review':
      return outs.filter((t) => t.on === outcome).slice(0, 1);
    case 'condition': {
      const hit = outs.find(
        (t) => t.on !== 'default' && t.condition && evaluate(t.condition, facts),
      );
      return hit ? [hit] : outs.filter((t) => t.on === 'default').slice(0, 1);
    }
    case 'parallel_split':
      return outs;
    case 'end':
      return [];
    default:
      return outs.slice(0, 1);
  }
}
