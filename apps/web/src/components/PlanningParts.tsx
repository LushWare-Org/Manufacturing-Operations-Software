/**
 * Shared parts of the planning screens (docs/DEV_SECTIONS/I §3): status badges, a command runner,
 * lifecycle action bars, links between planning documents and the Gantt chart.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Anchor, Badge, Box, Button, Group, Select, Stack, Text, Tooltip } from '@mantine/core';
import { useNavigate } from '@tanstack/react-router';
import type { Gantt, GanttBar, PlanningResource } from '@mom/contracts';
import { useAccess } from '../api/access';
import { describeError } from '../api/client';
import { usePlanCommand, usePlanningResources, type PlanCommand } from '../api/planning';
import { notifyError, notifySuccess } from '../lib/forms';
import { ReasonModal } from './ProcurementParts';
import { dateTime, label } from './WorkforceParts';

export {
  CodeText,
  day,
  Empty,
  Facts,
  FieldsModal,
  Kpi,
  label,
  LoadMore,
  opts,
  PlantName,
  q,
  ReasonModal,
  toLocalInput,
  usePlantFilter,
  type FieldSpec,
  type FieldValues,
} from './ProcurementParts';
export { dateTime };

/** Permission codes of the planning service (plan §9). */
export const PP = {
  PLAN_READ: 'planning.plan.read',
  PLAN_MANAGE: 'planning.plan.manage',
  PLAN_APPROVE: 'planning.plan.approve',
  CAPACITY_READ: 'planning.capacity.read',
  CAPACITY_CALCULATE: 'planning.capacity.calculate',
  RESOURCE_READ: 'planning.resource.read',
  MATERIAL_READ: 'planning.material.read',
  MATERIAL_REQUEST: 'planning.material.request_procurement',
  SCHEDULE_READ: 'planning.schedule.read',
  SCHEDULE_CREATE: 'planning.schedule.create',
  SCHEDULE_APPROVE: 'planning.schedule.approve',
  SCHEDULE_PUBLISH: 'planning.schedule.publish',
  SCHEDULE_LOCK: 'planning.schedule.lock',
  REVISION_CREATE: 'planning.revision.create',
  REVISION_APPROVE: 'planning.revision.approve',
  PRIORITY_CHANGE: 'planning.priority.change',
  PRIORITY_OVERRIDE: 'planning.priority.override',
  EXCEPTION_MANAGE: 'planning.exception.manage',
  REPORT_READ: 'planning.report.read',
  CONFIG_MANAGE: 'planning.config.manage',
} as const;

// -- badges --------------------------------------------------------------------------------------
const COLORS: Record<string, string> = {
  draft: 'gray',
  submitted: 'yellow',
  pending_approval: 'yellow',
  approved: 'blue',
  released: 'cyan',
  active: 'teal',
  published: 'teal',
  completed: 'teal',
  calculated: 'teal',
  suspended: 'orange',
  cancelled: 'gray',
  archived: 'gray',
  superseded: 'gray',
  discarded: 'gray',
  rejected: 'red',
  queued: 'gray',
  running: 'blue',
  failed: 'red',
  open: 'red',
  acknowledged: 'orange',
  revision_created: 'blue',
  resolved: 'teal',
  dismissed: 'gray',
  scheduled: 'blue',
  unscheduled: 'red',
  in_progress: 'cyan',
  critical: 'red',
  high: 'orange',
  medium: 'yellow',
  normal: 'gray',
  low: 'teal',
  ready: 'teal',
  partial: 'yellow',
  covered_by_incoming: 'blue',
  short: 'red',
  at_risk: 'orange',
  no_bom: 'gray',
  covered: 'teal',
  thin: 'yellow',
  gap: 'red',
  hard: 'red',
  soft: 'yellow',
  inactive: 'gray',
  requested: 'blue',
};

export function PlanBadge({
  value,
  size = 'sm',
}: {
  value: string | null | undefined;
  size?: 'xs' | 'sm' | 'md';
}) {
  if (!value) return <Text size="sm">–</Text>;
  return (
    <Badge color={COLORS[value] ?? 'gray'} variant="light" radius="sm" size={size}>
      {label(value)}
    </Badge>
  );
}

/** "87.5" (already a percentage) → "87.5 %". */
export const pctOf = (value: string | number | null | undefined) =>
  value === null || value === undefined || value === '' ? '–' : `${Number(value).toFixed(1)} %`;

/** Minutes → "3 h 20 min". */
export function minutes(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '–';
  const m = Math.round(Number(value));
  const sign = m < 0 ? '−' : '';
  const abs = Math.abs(m);
  if (abs < 60) return `${sign}${abs} min`;
  const h = Math.floor(abs / 60);
  const rest = abs % 60;
  return `${sign}${h} h${rest ? ` ${rest} min` : ''}`;
}

// -- commands ------------------------------------------------------------------------------------
/** Runs a planning command with uniform success / error notifications. */
export function usePlanRun() {
  const command = usePlanCommand();
  const run = async (c: PlanCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  /** For modals: the caller shows the error inline. */
  const submit = async (c: PlanCommand, success?: string) => {
    const result = await command.mutateAsync(c);
    if (success) notifySuccess(success);
    return result;
  };
  return { run, submit, isPending: command.isPending };
}

export interface PlanActionSpec {
  label: string;
  permission: string;
  reason?: 'required' | 'optional';
  color?: string;
  confirm?: string;
}

/**
 * Buttons for the lifecycle actions the server allows now and the user may perform in the
 * document's plant. Actions with a reason open a prompt; destructive ones confirm.
 */
export function PlanActionBar({
  base,
  actions,
  allowed,
  siteId,
  version,
  extra,
}: {
  base: string;
  actions: Record<string, PlanActionSpec>;
  allowed: readonly string[];
  siteId: string | null;
  version: number;
  extra?: ReactNode;
}) {
  const access = useAccess();
  const { run, submit, isPending } = usePlanRun();
  const [pending, setPending] = useState<string | null>(null);
  const visible = allowed.filter(
    (a) => actions[a] && access.can(actions[a].permission, siteId ?? undefined),
  );
  if (visible.length === 0 && !extra) return null;
  const spec = pending ? actions[pending] : null;
  return (
    <Group gap="xs">
      {visible.map((a) => {
        const s = actions[a]!;
        return (
          <Button
            key={a}
            size="xs"
            variant={s.color === 'red' ? 'light' : 'filled'}
            color={s.color}
            loading={isPending && pending === a}
            onClick={() => {
              if (s.reason || s.confirm) setPending(a);
              else void run({ path: `${base}/${a}`, version }, `${s.label} done`);
            }}
          >
            {s.label}
          </Button>
        );
      })}
      {extra}
      {spec && pending && (
        <ReasonModal
          title={spec.label}
          message={spec.confirm}
          reason={spec.reason}
          onClose={() => setPending(null)}
          onSubmit={(reason) =>
            submit(
              { path: `${base}/${pending}`, version, body: { reason: reason || null } },
              `${spec.label} done`,
            )
          }
        />
      )}
    </Group>
  );
}

// -- links ---------------------------------------------------------------------------------------
export type PlanDoc = 'plan' | 'schedule' | 'run' | 'revision' | 'exception' | 'capacity';

export function useOpenPlanDoc() {
  const navigate = useNavigate();
  return (type: PlanDoc, id: string) => {
    switch (type) {
      case 'plan':
        return void navigate({ to: '/planning/plans/$planId', params: { planId: id } });
      case 'schedule':
        return void navigate({
          to: '/planning/schedules/$scheduleId',
          params: { scheduleId: id },
        });
      case 'run':
        return void navigate({ to: '/planning/runs/$runId', params: { runId: id } });
      case 'revision':
        return void navigate({
          to: '/planning/revisions/$revisionId',
          params: { revisionId: id },
        });
      case 'exception':
        return void navigate({
          to: '/planning/exceptions/$exceptionId',
          params: { exceptionId: id },
        });
      case 'capacity':
        return void navigate({
          to: '/planning/capacity/$capacityPlanId',
          params: { capacityPlanId: id },
        });
    }
  };
}

/** A planning document number that opens the document. */
export function PlanLink({
  type,
  id,
  children,
}: {
  type: PlanDoc;
  id: string;
  children: ReactNode;
}) {
  const open = useOpenPlanDoc();
  return (
    <Anchor
      size="sm"
      ff="monospace"
      onClick={(e) => {
        e.stopPropagation();
        open(type, id);
      }}
    >
      {children}
    </Anchor>
  );
}

// -- pickers -------------------------------------------------------------------------------------
/** Machines, workstations and work centers of a plant as planning sees them. */
export function ResourcePicker({
  siteId,
  value,
  onChange,
  types,
  label: title = 'Resource',
  required,
}: {
  siteId: string | null;
  value: string | null;
  onChange: (id: string | null, resource: PlanningResource | null) => void;
  types?: readonly string[];
  label?: string;
  required?: boolean;
}) {
  const resources = usePlanningResources(siteId);
  const list = (resources.data ?? []).filter((r) => !types || types.includes(r.resource_type));
  return (
    <Select
      label={title}
      required={required}
      searchable
      clearable
      disabled={!siteId}
      placeholder={siteId ? 'Choose' : 'Choose a plant first'}
      data={list.map((r) => ({
        value: r.id,
        label: `${r.code} · ${r.name} (${label(r.resource_type)})`,
      }))}
      value={value}
      onChange={(id) => onChange(id, list.find((r) => r.id === id) ?? null)}
    />
  );
}

// -- Gantt chart ---------------------------------------------------------------------------------
const BAR_COLORS: Record<string, string> = {
  scheduled: 'var(--mantine-color-blue-5)',
  in_progress: 'var(--mantine-color-cyan-6)',
  completed: 'var(--mantine-color-teal-6)',
  unscheduled: 'var(--mantine-color-gray-5)',
};
const BLOCK_COLORS: Record<string, string> = {
  maintenance: 'rgba(250, 176, 5, 0.35)',
  downtime: 'rgba(250, 82, 82, 0.35)',
  reserved_elsewhere: 'rgba(134, 142, 150, 0.3)',
};
const ROW_HEIGHT = 30;

function barColor(b: GanttBar) {
  if (b.conflict === 'hard') return 'var(--mantine-color-red-6)';
  if (b.late_minutes > 0 && b.status !== 'completed') return 'var(--mantine-color-orange-6)';
  return BAR_COLORS[b.status] ?? 'var(--mantine-color-blue-5)';
}

/**
 * A time-scaled Gantt chart: one row per resource (or order / employee), bars for scheduled
 * operations, shaded blocks for maintenance, downtime and capacity used by other schedules, and
 * non-working time from the resource calendar. Clicking a bar selects the operation.
 */
/** Snap of a dragged bar (minutes). */
const DRAG_SNAP = 15 * 60_000;

export function GanttChart({
  gantt,
  selected,
  onSelect,
  onMove,
}: {
  gantt: Gantt;
  selected?: string | null;
  onSelect?: (barId: string) => void;
  /**
   * Drag-and-drop: called with the bar, its new start and the row it was dropped on (the same
   * row when only the time changed). Without it bars cannot be dragged.
   */
  onMove?: (barId: string, startIso: string, rowKey: string) => void;
}) {
  const [drag, setDrag] = useState<{
    id: string;
    x0: number;
    y0: number;
    dx: number;
    dy: number;
    width: number;
  } | null>(null);
  const start = new Date(gantt.window.start).getTime();
  const end = Math.max(new Date(gantt.window.end).getTime(), start + 3_600_000);
  const span = end - start;
  const x = (iso: string) =>
    Math.min(100, Math.max(0, ((new Date(iso).getTime() - start) / span) * 100));
  const w = (a: string, b: string) => Math.max(0.3, x(b) - x(a));
  const ticks = useMemo(() => {
    const days: number[] = [];
    const first = new Date(start);
    first.setHours(0, 0, 0, 0);
    for (let t = first.getTime(); t <= end; t += 86_400_000) if (t >= start) days.push(t);
    return days;
  }, [start, end]);
  const now = Date.now();
  const barsByRow = useMemo(() => {
    const map = new Map<string, GanttBar[]>();
    for (const b of gantt.bars) map.set(b.row_key, [...(map.get(b.row_key) ?? []), b]);
    return map;
  }, [gantt.bars]);
  if (gantt.rows.length === 0) return <Text c="dimmed">Nothing scheduled in this version.</Text>;
  const nonWorking = (key: string) => {
    const working = gantt.working[key];
    if (!working) return [];
    const gaps: { start: string; end: string }[] = [];
    let cursor = gantt.window.start;
    for (const iv of [...working].sort((a, b) => a.start.localeCompare(b.start))) {
      if (iv.start > cursor) gaps.push({ start: cursor, end: iv.start });
      if (iv.end > cursor) cursor = iv.end;
    }
    if (cursor < gantt.window.end) gaps.push({ start: cursor, end: gantt.window.end });
    return gaps;
  };
  return (
    <Stack gap={4}>
      <Group gap="md">
        <Legend color={BAR_COLORS.scheduled!} text="Scheduled" />
        <Legend color={BAR_COLORS.in_progress!} text="In progress" />
        <Legend color={BAR_COLORS.completed!} text="Completed" />
        <Legend color="var(--mantine-color-orange-6)" text="Late" />
        <Legend color="var(--mantine-color-red-6)" text="Hard conflict" />
        <Legend color={BLOCK_COLORS.maintenance!} text="Maintenance" />
        <Legend color={BLOCK_COLORS.downtime!} text="Downtime" />
        <Legend color={BLOCK_COLORS.reserved_elsewhere!} text="Other schedules" />
        <Legend color="var(--mantine-color-gray-1)" text="Non-working" />
      </Group>
      <Box style={{ overflowX: 'auto' }}>
        <Box style={{ minWidth: 900 }}>
          <Group gap={0} wrap="nowrap" align="stretch">
            <Box w={200} style={{ flexShrink: 0 }} />
            <Box style={{ position: 'relative', flex: 1, height: 22 }}>
              {ticks.map((t) => (
                <Text
                  key={t}
                  size="xs"
                  c="dimmed"
                  style={{ position: 'absolute', left: `${((t - start) / span) * 100}%` }}
                >
                  {new Date(t).toLocaleDateString(undefined, {
                    weekday: 'short',
                    day: 'numeric',
                    month: 'short',
                  })}
                </Text>
              ))}
            </Box>
          </Group>
          {gantt.rows.map((row) => (
            <Group
              key={row.key}
              gap={0}
              wrap="nowrap"
              align="stretch"
              style={{ borderTop: '1px solid var(--mantine-color-gray-3)' }}
            >
              <Box w={200} px={6} py={4} style={{ flexShrink: 0 }}>
                <Text size="xs" fw={600} truncate>
                  {row.label}
                </Text>
                {row.sublabel && (
                  <Text size="xs" c="dimmed" truncate>
                    {row.sublabel}
                  </Text>
                )}
              </Box>
              <Box
                data-row-key={row.key}
                style={{ position: 'relative', flex: 1, minHeight: ROW_HEIGHT + 8 }}
              >
                {nonWorking(row.key).map((g) => (
                  <Box
                    key={`nw-${g.start}`}
                    style={{
                      position: 'absolute',
                      left: `${x(g.start)}%`,
                      width: `${w(g.start, g.end)}%`,
                      top: 0,
                      bottom: 0,
                      background: 'var(--mantine-color-gray-1)',
                    }}
                  />
                ))}
                {ticks.map((t) => (
                  <Box
                    key={`t-${t}`}
                    style={{
                      position: 'absolute',
                      left: `${((t - start) / span) * 100}%`,
                      top: 0,
                      bottom: 0,
                      borderLeft: '1px dashed var(--mantine-color-gray-3)',
                    }}
                  />
                ))}
                {row.blocks.map((b) => (
                  <Tooltip
                    key={`${b.kind}-${b.start}`}
                    label={`${label(b.kind)}: ${b.label} (${dateTime(b.start)} – ${dateTime(b.end)})`}
                  >
                    <Box
                      style={{
                        position: 'absolute',
                        left: `${x(b.start)}%`,
                        width: `${w(b.start, b.end)}%`,
                        top: 0,
                        bottom: 0,
                        background: BLOCK_COLORS[b.kind],
                      }}
                    />
                  </Tooltip>
                ))}
                {now > start && now < end && (
                  <Box
                    style={{
                      position: 'absolute',
                      left: `${((now - start) / span) * 100}%`,
                      top: 0,
                      bottom: 0,
                      borderLeft: '2px solid var(--mantine-color-red-5)',
                      zIndex: 2,
                    }}
                  />
                )}
                {(barsByRow.get(row.key) ?? []).map((b) => (
                  <Tooltip
                    key={b.id}
                    disabled={drag?.id === b.id}
                    multiline
                    w={280}
                    label={
                      <Stack gap={0}>
                        <Text size="xs" fw={600}>
                          {b.label}
                        </Text>
                        <Text size="xs">
                          {dateTime(b.start)} – {dateTime(b.end)}
                        </Text>
                        <Text size="xs">Status: {label(b.status)}</Text>
                        {b.late_minutes > 0 && (
                          <Text size="xs">Late by {minutes(b.late_minutes)}</Text>
                        )}
                        {b.conflict && <Text size="xs">Conflict: {b.conflict}</Text>}
                        {b.is_pinned && <Text size="xs">Pinned</Text>}
                      </Stack>
                    }
                  >
                    <Box
                      onClick={() => !onMove && onSelect?.(b.id)}
                      onPointerDown={(e) => {
                        if (!onMove || b.status !== 'scheduled' || e.button !== 0) return;
                        e.currentTarget.setPointerCapture(e.pointerId);
                        const track = e.currentTarget.parentElement!.getBoundingClientRect();
                        setDrag({
                          id: b.id,
                          x0: e.clientX,
                          y0: e.clientY,
                          dx: 0,
                          dy: 0,
                          width: track.width,
                        });
                      }}
                      onPointerMove={(e) => {
                        if (drag?.id !== b.id) return;
                        setDrag({ ...drag, dx: e.clientX - drag.x0, dy: e.clientY - drag.y0 });
                      }}
                      onPointerUp={(e) => {
                        if (drag?.id !== b.id) {
                          if (onMove) onSelect?.(b.id);
                          return;
                        }
                        setDrag(null);
                        if (Math.abs(drag.dx) < 4 && Math.abs(drag.dy) < 4) {
                          onSelect?.(b.id);
                          return;
                        }
                        const shift =
                          Math.round(((drag.dx / drag.width) * span) / DRAG_SNAP) * DRAG_SNAP;
                        const target = document
                          .elementsFromPoint(e.clientX, e.clientY)
                          .map((el) => (el as HTMLElement).dataset?.rowKey)
                          .find(Boolean);
                        onMove?.(
                          b.id,
                          new Date(new Date(b.start).getTime() + shift).toISOString(),
                          target ?? b.row_key,
                        );
                      }}
                      onPointerCancel={() => setDrag(null)}
                      style={{
                        position: 'absolute',
                        left: `${x(b.start)}%`,
                        width: `${w(b.start, b.end)}%`,
                        top: 4,
                        height: ROW_HEIGHT,
                        background: barColor(b),
                        borderRadius: 4,
                        cursor:
                          onMove && b.status === 'scheduled'
                            ? drag?.id === b.id
                              ? 'grabbing'
                              : 'grab'
                            : onSelect
                              ? 'pointer'
                              : 'default',
                        transform:
                          drag?.id === b.id ? `translate(${drag.dx}px, ${drag.dy}px)` : undefined,
                        opacity: drag?.id === b.id ? 0.8 : undefined,
                        touchAction: onMove ? 'none' : undefined,
                        userSelect: 'none',
                        outline:
                          selected === b.id ? '2px solid var(--mantine-color-dark-6)' : undefined,
                        border: b.is_pinned ? '2px dashed var(--mantine-color-dark-4)' : undefined,
                        overflow: 'hidden',
                        zIndex: drag?.id === b.id ? 5 : 3,
                      }}
                    >
                      <Text size="xs" c="white" px={4} truncate style={{ lineHeight: '30px' }}>
                        {b.order_number}
                        {b.operation_code ? ` · ${b.operation_code}` : ''}
                      </Text>
                    </Box>
                  </Tooltip>
                ))}
              </Box>
            </Group>
          ))}
        </Box>
      </Box>
    </Stack>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <Group gap={4}>
      <Box w={12} h={12} style={{ background: color, borderRadius: 2 }} />
      <Text size="xs" c="dimmed">
        {text}
      </Text>
    </Group>
  );
}

/** A horizontal load bar (utilization %), red past 100 %. */
export function LoadBar({ value }: { value: string | null }) {
  const v = value === null ? 0 : Number(value);
  const color = v > 100 ? 'red' : v > 85 ? 'orange' : 'teal';
  return (
    <Group gap={6} wrap="nowrap">
      <Box w={90} h={8} bg="var(--app-surface-3)" style={{ borderRadius: 4, overflow: 'hidden' }}>
        <Box h={8} bg={`${color}.6`} style={{ width: `${Math.min(100, v)}%`, borderRadius: 4 }} />
      </Box>
      <Text size="xs">{pctOf(value)}</Text>
    </Group>
  );
}
