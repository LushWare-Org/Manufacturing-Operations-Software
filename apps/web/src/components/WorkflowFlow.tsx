/**
 * Read-only diagram of a workflow graph (designer preview, request progress).
 *
 * Nodes are laid out in columns by their distance from the start node (breadth-first, so loops
 * back to an earlier step do not push nodes right); a node with a stored position keeps it.
 * Edges show their outcome (approved / rejected / returned) or "if" for conditional branches.
 * `states` colours nodes by what happened to them in a running request.
 */
import { useMemo } from 'react';
import { Box, Text } from '@mantine/core';
import type { WfNode, WfTransition } from '@mom/contracts';

const W = 150;
const H = 46;
const GAP_X = 70;
const GAP_Y = 26;

const FILL: Record<string, string> = {
  start: '#e6fcf5',
  end: '#f1f3f5',
  approval: '#e7f5ff',
  review: '#e7f5ff',
  condition: '#fff9db',
  parallel_split: '#f3f0ff',
  parallel_join: '#f3f0ff',
  action: '#fff4e6',
  notification: '#f8f9fa',
  wait: '#f8f9fa',
  escalation: '#fff5f5',
  exception: '#fff5f5',
};
const STATE_STROKE: Record<string, string> = {
  active: '#1c7ed6',
  approved: '#0ca678',
  completed: '#0ca678',
  rejected: '#e03131',
  returned: '#f76707',
  cancelled: '#868e96',
};

type GraphNode = Pick<WfNode, 'key' | 'type' | 'name'> & {
  position?: { x: number; y: number } | null;
};
type GraphEdge = Pick<WfTransition, 'from' | 'to'> & { on?: string | null; condition?: unknown };

export function FlowDiagram({
  nodes,
  transitions,
  states = {},
  selected,
  onSelect,
}: {
  nodes: GraphNode[];
  transitions: GraphEdge[];
  states?: Record<string, string>;
  selected?: string | null;
  onSelect?: (key: string) => void;
}) {
  const layout = useMemo(() => place(nodes, transitions), [nodes, transitions]);
  const width = Math.max(...[...layout.values()].map((p) => p.x + W), W) + 20;
  const height = Math.max(...[...layout.values()].map((p) => p.y + H), H) + 20;
  if (nodes.length === 0)
    return (
      <Text size="sm" c="dimmed">
        The workflow has no steps.
      </Text>
    );
  return (
    <Box style={{ overflowX: 'auto' }}>
      <svg width={width} height={height} role="img" aria-label="Workflow diagram">
        <defs>
          <marker
            id="wf-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path d="M0,0 L10,5 L0,10 z" fill="#868e96" />
          </marker>
        </defs>
        {transitions.map((t, i) => {
          const a = layout.get(t.from);
          const b = layout.get(t.to);
          if (!a || !b) return null;
          const back = b.x <= a.x;
          const x1 = a.x + W;
          const y1 = a.y + H / 2;
          const x2 = b.x;
          const y2 = b.y + H / 2;
          const path = back
            ? `M${a.x + W / 2},${a.y + H} C${a.x + W / 2},${a.y + H + 40} ${b.x + W / 2},${b.y + H + 40} ${b.x + W / 2},${b.y + H}`
            : `M${x1},${y1} C${x1 + GAP_X / 2},${y1} ${x2 - GAP_X / 2},${y2} ${x2},${y2}`;
          const tag = t.on && t.on !== 'default' ? t.on : t.condition ? 'if' : null;
          return (
            <g key={`${t.from}-${t.to}-${i}`}>
              <path
                d={path}
                fill="none"
                stroke={back ? '#f76707' : '#adb5bd'}
                strokeWidth={1.4}
                strokeDasharray={back ? '4 3' : undefined}
                markerEnd="url(#wf-arrow)"
              />
              {tag && (
                <text
                  x={back ? (a.x + b.x + W) / 2 : (x1 + x2) / 2}
                  y={back ? Math.max(a.y, b.y) + H + 34 : (y1 + y2) / 2 - 4}
                  fontSize={10}
                  textAnchor="middle"
                  fill="#495057"
                >
                  {tag}
                </text>
              )}
            </g>
          );
        })}
        {nodes.map((n) => {
          const p = layout.get(n.key)!;
          const state = states[n.key];
          return (
            <g
              key={n.key}
              transform={`translate(${p.x},${p.y})`}
              style={{ cursor: onSelect ? 'pointer' : undefined }}
              onClick={() => onSelect?.(n.key)}
            >
              <rect
                width={W}
                height={H}
                rx={n.type === 'start' || n.type === 'end' ? 23 : n.type === 'condition' ? 2 : 8}
                fill={FILL[n.type] ?? '#fff'}
                stroke={
                  selected === n.key
                    ? '#212529'
                    : state
                      ? (STATE_STROKE[state] ?? '#868e96')
                      : '#ced4da'
                }
                strokeWidth={selected === n.key || state ? 2.4 : 1}
              />
              <text
                x={W / 2}
                y={19}
                fontSize={12}
                fontWeight={600}
                textAnchor="middle"
                fill="#212529"
              >
                {truncate(n.name || n.key, 20)}
              </text>
              <text x={W / 2} y={34} fontSize={10} textAnchor="middle" fill="#868e96">
                {n.type.replaceAll('_', ' ')}
                {state ? ` · ${state}` : ''}
              </text>
            </g>
          );
        })}
      </svg>
    </Box>
  );
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function place(nodes: GraphNode[], transitions: GraphEdge[]) {
  const depth = new Map<string, number>();
  const start = nodes.find((n) => n.type === 'start') ?? nodes[0];
  if (start) {
    depth.set(start.key, 0);
    const queue = [start.key];
    while (queue.length > 0) {
      const k = queue.shift()!;
      for (const t of transitions) {
        if (t.from !== k || depth.has(t.to)) continue;
        depth.set(t.to, depth.get(k)! + 1);
        queue.push(t.to);
      }
    }
  }
  let orphan = Math.max(0, ...depth.values()) + 1;
  for (const n of nodes) if (!depth.has(n.key)) depth.set(n.key, orphan++);
  const rows = new Map<number, number>();
  const out = new Map<string, { x: number; y: number }>();
  for (const n of nodes) {
    if (n.position) {
      out.set(n.key, { x: n.position.x, y: n.position.y });
      continue;
    }
    const col = depth.get(n.key)!;
    const row = rows.get(col) ?? 0;
    rows.set(col, row + 1);
    out.set(n.key, { x: 10 + col * (W + GAP_X), y: 10 + row * (H + GAP_Y) });
  }
  return out;
}
