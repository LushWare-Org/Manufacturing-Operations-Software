/**
 * A routing drawn as a flow diagram: operations in columns by how many steps precede them,
 * arrows from each predecessor to its successor. Sequential routings are drawn as the chain
 * their sequence implies. Given `onToggle`, it also edits a network: click an operation, then
 * another, to add or remove the arrow between them.
 */
import { useMemo, useState } from 'react';
import { Group, Text } from '@mantine/core';
import type { RoutingOperation } from '@mom/contracts';

const W = 190;
const H = 62;
const GAP_X = 70;
const GAP_Y = 22;
const PAD = 12;

type Op = Pick<RoutingOperation, 'id' | 'operation_code' | 'name' | 'sequence' | 'is_mandatory'> & {
  work_center: { code: string };
};

export interface FlowLayout {
  pos: Map<string, { x: number; y: number }>;
  edges: [string, string][];
  /** Operations on a cycle (cannot be laid out by depth; the server refuses them). */
  cyclic: Set<string>;
  width: number;
  height: number;
}

/** Columns by longest path from a starting operation; rows by sequence within a column. */
export function layoutFlow(
  operations: readonly Op[],
  predecessors: Record<string, readonly string[]>,
): FlowLayout {
  const ids = new Set(operations.map((o) => o.id));
  const edges: [string, string][] = [];
  for (const o of operations)
    for (const p of predecessors[o.id] ?? []) if (ids.has(p) && p !== o.id) edges.push([p, o.id]);
  // Kahn's algorithm: what is left over sits on a cycle.
  const incoming = new Map(operations.map((o) => [o.id, 0]));
  for (const [, to] of edges) incoming.set(to, (incoming.get(to) ?? 0) + 1);
  const depth = new Map<string, number>();
  const queue = operations.filter((o) => incoming.get(o.id) === 0).map((o) => o.id);
  for (const id of queue) depth.set(id, 0);
  while (queue.length) {
    const id = queue.shift()!;
    for (const [from, to] of edges) {
      if (from !== id) continue;
      depth.set(to, Math.max(depth.get(to) ?? 0, depth.get(id)! + 1));
      incoming.set(to, incoming.get(to)! - 1);
      if (incoming.get(to) === 0) queue.push(to);
    }
  }
  // Left over: on a cycle, or after one. Only those that reach themselves are on it.
  const leftover = operations.filter((o) => (incoming.get(o.id) ?? 0) > 0).map((o) => o.id);
  const reaches = (start: string) => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length) {
      const id = stack.pop()!;
      for (const [from, to] of edges) {
        if (from !== id) continue;
        if (to === start) return true;
        if (!seen.has(to)) {
          seen.add(to);
          stack.push(to);
        }
      }
    }
    return false;
  };
  const cyclic = new Set(leftover.filter(reaches));
  const maxDepth = Math.max(0, ...depth.values());
  // They get a column of their own after the rest.
  for (const id of leftover) depth.set(id, maxDepth + 1);
  const columns = new Map<number, Op[]>();
  for (const o of [...operations].sort((a, b) => a.sequence - b.sequence)) {
    const d = depth.get(o.id) ?? 0;
    columns.set(d, [...(columns.get(d) ?? []), o]);
  }
  const pos = new Map<string, { x: number; y: number }>();
  let rows = 1;
  for (const [d, col] of columns) {
    rows = Math.max(rows, col.length);
    col.forEach((o, i) => pos.set(o.id, { x: PAD + d * (W + GAP_X), y: PAD + i * (H + GAP_Y) }));
  }
  const cols = Math.max(1, ...[...columns.keys()].map((d) => d + 1));
  return {
    pos,
    edges,
    cyclic,
    width: PAD * 2 + cols * W + (cols - 1) * GAP_X,
    height: PAD * 2 + rows * H + (rows - 1) * GAP_Y,
  };
}

/** Predecessors as the diagram draws them: explicit for a network, the chain for sequential. */
export function flowPredecessors(
  operations: readonly Pick<RoutingOperation, 'id' | 'sequence' | 'predecessor_ids'>[],
  sequencing: string,
): Record<string, string[]> {
  if (sequencing === 'network')
    return Object.fromEntries(operations.map((o) => [o.id, [...o.predecessor_ids]]));
  const sorted = [...operations].sort((a, b) => a.sequence - b.sequence);
  return Object.fromEntries(sorted.map((o, i) => [o.id, i > 0 ? [sorted[i - 1]!.id] : []]));
}

export function RoutingFlow({
  operations,
  predecessors,
  onToggle,
}: {
  operations: readonly Op[];
  predecessors: Record<string, readonly string[]>;
  /** Edit mode: add or remove the dependency `from` → `to`. */
  onToggle?: (from: string, to: string) => void;
}) {
  const layout = useMemo(() => layoutFlow(operations, predecessors), [operations, predecessors]);
  const [picked, setPicked] = useState<string | null>(null);
  if (operations.length === 0)
    return (
      <Text size="sm" c="dimmed">
        No operations yet.
      </Text>
    );
  const click = (id: string) => {
    if (!onToggle) return;
    if (picked === null) setPicked(id);
    else if (picked === id) setPicked(null);
    else {
      onToggle(picked, id);
      setPicked(null);
    }
  };
  const pickedOp = operations.find((o) => o.id === picked);
  return (
    <div>
      {onToggle && (
        <Text size="xs" c="dimmed" mb={4}>
          {pickedOp
            ? `${pickedOp.operation_code} chosen: click the operation that follows it (an existing arrow is removed), or click it again to cancel.`
            : 'Click an operation, then the operation that follows it, to add or remove an arrow.'}
        </Text>
      )}
      <div style={{ overflowX: 'auto' }}>
        <svg
          role="img"
          aria-label="Routing flow diagram"
          width={layout.width}
          height={layout.height}
          style={{ display: 'block', fontFamily: 'var(--mantine-font-family)' }}
        >
          <defs>
            <marker
              id="flow-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--mantine-color-dimmed)" />
            </marker>
          </defs>
          {layout.edges.map(([from, to]) => {
            const a = layout.pos.get(from)!;
            const b = layout.pos.get(to)!;
            const x1 = a.x + W;
            const y1 = a.y + H / 2;
            const x2 = b.x;
            const y2 = b.y + H / 2;
            // Backward arrows (only on a cycle) loop round below the boxes.
            const d =
              x2 > x1
                ? `M ${x1} ${y1} C ${x1 + GAP_X / 2} ${y1}, ${x2 - GAP_X / 2} ${y2}, ${x2} ${y2}`
                : `M ${x1} ${y1} C ${x1 + GAP_X} ${y1 + H}, ${x2 - GAP_X} ${y2 + H}, ${x2} ${y2}`;
            const bad = layout.cyclic.has(from) && layout.cyclic.has(to);
            return (
              <path
                key={`${from}-${to}`}
                data-edge={`${from}>${to}`}
                d={d}
                fill="none"
                stroke={bad ? 'var(--mantine-color-red-6)' : 'var(--mantine-color-dimmed)'}
                strokeWidth={1.5}
                markerEnd="url(#flow-arrow)"
              />
            );
          })}
          {operations.map((o) => {
            const p = layout.pos.get(o.id)!;
            const bad = layout.cyclic.has(o.id);
            const isPicked = picked === o.id;
            return (
              <g
                key={o.id}
                transform={`translate(${p.x}, ${p.y})`}
                onClick={() => click(o.id)}
                style={{ cursor: onToggle ? 'pointer' : 'default' }}
                role={onToggle ? 'button' : undefined}
                aria-label={`${o.operation_code} ${o.name}`}
                aria-pressed={onToggle ? isPicked : undefined}
              >
                <rect
                  width={W}
                  height={H}
                  rx={6}
                  fill="var(--mantine-color-body)"
                  stroke={
                    bad
                      ? 'var(--mantine-color-red-6)'
                      : isPicked
                        ? 'var(--mantine-color-blue-6)'
                        : 'var(--mantine-color-default-border)'
                  }
                  strokeWidth={isPicked || bad ? 2.5 : 1}
                  strokeDasharray={o.is_mandatory ? undefined : '5 3'}
                />
                <text x={10} y={20} fontSize={13} fontWeight={600} fill="var(--mantine-color-text)">
                  {o.operation_code}
                </text>
                <text x={10} y={37} fontSize={12} fill="var(--mantine-color-text)">
                  {o.name.length > 26 ? `${o.name.slice(0, 25)}…` : o.name}
                </text>
                <text x={10} y={53} fontSize={11} fill="var(--mantine-color-dimmed)">
                  {o.work_center.code}
                  {o.is_mandatory ? '' : ' · optional'}
                </text>
                <title>{`${o.operation_code} · ${o.name} (${o.work_center.code})`}</title>
              </g>
            );
          })}
        </svg>
      </div>
      {layout.cyclic.size > 0 && (
        <Group gap={6} mt={4}>
          <Text size="xs" c="red">
            The operations outlined in red depend on each other in a circle; remove one of their
            arrows.
          </Text>
        </Group>
      )}
    </div>
  );
}
