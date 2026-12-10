/**
 * Shared pieces of the machine screens: status badges, pickers, the status-mix bar,
 * the status timeline and the sensor line chart. Charts follow the data-viz rules:
 * thin marks, 2px gaps, legend for every multi-class chart, hover tooltips, and a
 * table view next to every chart (the screens render one).
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Badge, Card, Group, Select, Text, Tooltip, type SelectProps } from '@mantine/core';
import {
  STATUS_CLASSES,
  type LifecycleStatus,
  type OperationalStatus,
  type StateInterval,
  type StatusClass,
} from '@mom/contracts';
import {
  useAssetLocations,
  useDowntimeReasons,
  useMachineCategories,
  useMachines,
  useManufacturers,
} from '../api/machines';
import {
  LIFECYCLE_COLORS,
  LIFECYCLE_LABELS,
  OPERATIONAL_COLORS,
  OPERATIONAL_LABELS,
  STATUS_CLASS_FILL,
  STATUS_CLASS_LABELS,
  duration,
} from '../lib/machine-labels';
import { formatDateTime } from '../lib/labels';

export function OperationalBadge({ status }: { status: OperationalStatus }) {
  return (
    <Badge color={OPERATIONAL_COLORS[status]} variant="light" radius="sm">
      {OPERATIONAL_LABELS[status]}
    </Badge>
  );
}

export function LifecycleBadge({ status }: { status: LifecycleStatus }) {
  return (
    <Badge color={LIFECYCLE_COLORS[status]} variant="outline" radius="sm">
      {LIFECYCLE_LABELS[status]}
    </Badge>
  );
}

export function Stat({
  label,
  value,
  hint,
  color,
}: {
  label: string;
  value: ReactNode;
  hint?: string;
  color?: string;
}) {
  return (
    <Card withBorder padding="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={600}>
        {label}
      </Text>
      <Text size="xl" fw={700} c={color}>
        {value}
      </Text>
      {hint && (
        <Text size="xs" c="dimmed">
          {hint}
        </Text>
      )}
    </Card>
  );
}

// -- pickers -------------------------------------------------------------------------------------
type PickerProps = Omit<SelectProps, 'data' | 'value' | 'onChange'> & {
  value: string | null;
  onChange: (value: string | null) => void;
};

export function CategoryPicker(props: PickerProps) {
  const categories = useMachineCategories('active');
  return (
    <Select
      placeholder="Choose category"
      searchable
      {...props}
      data={(categories.data ?? []).map((c) => ({ value: c.id, label: `${c.code} · ${c.name}` }))}
    />
  );
}

export function ManufacturerPicker(props: PickerProps) {
  const makers = useManufacturers('active');
  return (
    <Select
      placeholder="No manufacturer"
      searchable
      clearable
      {...props}
      data={(makers.data ?? []).map((m) => ({ value: m.id, label: m.name }))}
    />
  );
}

/** Locations of one plant, shown as indented paths. */
export function LocationPicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const locations = useAssetLocations(siteId);
  const data = useMemo(() => {
    const rows = (locations.data ?? []).filter((l) => l.status === 'active');
    const byParent = new Map<string | null, typeof rows>();
    for (const l of rows) {
      const key = rows.some((p) => p.id === l.parent_location_id) ? l.parent_location_id : null;
      byParent.set(key, [...(byParent.get(key) ?? []), l]);
    }
    const out: { value: string; label: string }[] = [];
    const walk = (parent: string | null, depth: number) => {
      for (const l of (byParent.get(parent) ?? []).sort((a, b) => a.code.localeCompare(b.code))) {
        out.push({
          value: l.id,
          label: `${'  '.repeat(depth)}${depth ? '└ ' : ''}${l.code} · ${l.name}`,
        });
        walk(l.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [locations.data]);
  return (
    <Select
      placeholder={siteId ? 'No location' : 'Choose a plant first'}
      searchable
      clearable
      disabled={!siteId}
      {...props}
      data={data}
    />
  );
}

export function DowntimeReasonPicker(props: PickerProps) {
  const reasons = useDowntimeReasons('active');
  return (
    <Select
      placeholder="No reason code"
      searchable
      clearable
      {...props}
      data={(reasons.data ?? []).map((r) => ({
        value: r.id,
        label: `${r.code} · ${r.name} (${r.reason_category})`,
      }))}
    />
  );
}

export function MachinePicker({ siteId, ...props }: PickerProps & { siteId?: string | null }) {
  const machines = useMachines({ siteId });
  return (
    <Select
      placeholder="Choose machine"
      searchable
      clearable
      {...props}
      data={(machines.data ?? []).map((m) => ({
        value: m.id,
        label: `${m.machine_code} · ${m.name}`,
      }))}
    />
  );
}

// -- status mix (one stacked bar of time per status class) ---------------------------------------
export function StatusLegend({ classes }: { classes: readonly StatusClass[] }) {
  return (
    <Group gap="md">
      {classes.map((c) => (
        <Text key={c} size="xs" c="dimmed">
          <span
            className={`viz-swatch${c === 'unknown' ? ' viz-unknown' : ''}`}
            style={{ background: c === 'unknown' ? undefined : STATUS_CLASS_FILL[c] }}
          />
          {STATUS_CLASS_LABELS[c]}
        </Text>
      ))}
    </Group>
  );
}

/** Share of time per status class; hover shows hours and percent. */
export function StatusMixBar({
  seconds,
  legend = true,
}: {
  seconds: Partial<Record<StatusClass, number>>;
  legend?: boolean;
}) {
  const total = STATUS_CLASSES.reduce((sum, c) => sum + (seconds[c] ?? 0), 0);
  const present = STATUS_CLASSES.filter((c) => (seconds[c] ?? 0) > 0);
  if (total <= 0) {
    return (
      <Text size="sm" c="dimmed">
        No recorded time in this window.
      </Text>
    );
  }
  return (
    <div>
      <div className="viz-bar" role="img" aria-label="Time by status">
        {present.map((c) => {
          const s = seconds[c] ?? 0;
          const share = (s / total) * 100;
          return (
            <Tooltip
              key={c}
              label={`${STATUS_CLASS_LABELS[c]}: ${duration(s)} (${share.toFixed(1)}%)`}
              withArrow
            >
              <span
                className={c === 'unknown' ? 'viz-unknown' : undefined}
                style={{
                  flexGrow: s,
                  flexBasis: 0,
                  background: c === 'unknown' ? undefined : STATUS_CLASS_FILL[c],
                }}
              />
            </Tooltip>
          );
        })}
      </div>
      {legend && (
        <div style={{ marginTop: 6 }}>
          <StatusLegend classes={present} />
        </div>
      )}
    </div>
  );
}

// -- status timeline (intervals on a time axis) --------------------------------------------------
export function StatusTimeline({
  intervals,
  from,
  to,
}: {
  intervals: StateInterval[];
  from: Date;
  to: Date;
}) {
  const span = to.getTime() - from.getTime();
  const sorted = [...intervals].sort((a, b) => a.started_at.localeCompare(b.started_at));
  const present = STATUS_CLASSES.filter((c) => sorted.some((i) => i.status_class === c));
  if (span <= 0 || sorted.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        No status recorded in this window.
      </Text>
    );
  }
  const ticks = 5;
  return (
    <div>
      <div
        role="img"
        aria-label="Status timeline"
        style={{
          position: 'relative',
          height: 22,
          background: 'var(--viz-unknown)',
          borderRadius: 4,
        }}
      >
        {sorted.map((i) => {
          const start = Math.max(new Date(i.started_at).getTime(), from.getTime());
          const end = Math.min(
            i.ended_at ? new Date(i.ended_at).getTime() : to.getTime(),
            to.getTime(),
          );
          if (end <= start) return null;
          const left = ((start - from.getTime()) / span) * 100;
          const width = ((end - start) / span) * 100;
          return (
            <Tooltip
              key={i.id}
              withArrow
              label={
                <div>
                  <div>
                    <b>{OPERATIONAL_LABELS[i.status]}</b> · {duration(i.duration_seconds)}
                  </div>
                  <div>
                    {formatDateTime(i.started_at)} →{' '}
                    {i.ended_at ? formatDateTime(i.ended_at) : 'now'}
                  </div>
                  {(i.reason_name || i.reason) && <div>{i.reason_name ?? i.reason}</div>}
                </div>
              }
            >
              <span
                className={i.status_class === 'unknown' ? 'viz-unknown' : undefined}
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${left}%`,
                  width: `calc(${width}% - 2px)`,
                  minWidth: 2,
                  borderRadius: 2,
                  background:
                    i.status_class === 'unknown' ? undefined : STATUS_CLASS_FILL[i.status_class],
                }}
              />
            </Tooltip>
          );
        })}
      </div>
      <Group justify="space-between" mt={4}>
        {Array.from({ length: ticks }, (_, k) => {
          const t = new Date(from.getTime() + (span * k) / (ticks - 1));
          return (
            <Text key={k} size="xs" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {formatDateTime(t.toISOString())}
            </Text>
          );
        })}
      </Group>
      <div style={{ marginTop: 6 }}>
        <StatusLegend classes={present} />
      </div>
    </div>
  );
}

// -- line chart (one series; thresholds as dashed reference lines) -------------------------------
export interface Point {
  at: Date;
  value: number;
  /** Optional band (hourly min/max). */
  min?: number;
  max?: number;
}

export function LineChart({
  points,
  unit,
  references = [],
  height = 220,
}: {
  points: Point[];
  unit: string | null;
  references?: { value: number; label: string; critical?: boolean }[];
  height?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 760;
  const pad = { l: 48, r: 12, t: 12, b: 24 };
  if (points.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        No numeric readings in this window.
      </Text>
    );
  }
  const xs = points.map((p) => p.at.getTime());
  const values = points.flatMap((p) => [p.value, p.min ?? p.value, p.max ?? p.value]);
  const all = [...values, ...references.map((r) => r.value)];
  let lo = Math.min(...all);
  let hi = Math.max(...all);
  if (lo === hi) {
    lo -= 1;
    hi += 1;
  }
  const margin = (hi - lo) * 0.08;
  lo -= margin;
  hi += margin;
  const x0 = Math.min(...xs);
  const x1 = Math.max(...xs) === x0 ? x0 + 1 : Math.max(...xs);
  const sx = (t: number) => pad.l + ((t - x0) / (x1 - x0)) * (width - pad.l - pad.r);
  const sy = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * (height - pad.t - pad.b);
  const path = points
    .map((p, k) => `${k ? 'L' : 'M'}${sx(p.at.getTime())},${sy(p.value)}`)
    .join('');
  const band = points.some((p) => p.min !== undefined)
    ? `${points.map((p, k) => `${k ? 'L' : 'M'}${sx(p.at.getTime())},${sy(p.max ?? p.value)}`).join('')}${[
        ...points,
      ]
        .reverse()
        .map((p) => `L${sx(p.at.getTime())},${sy(p.min ?? p.value)}`)
        .join('')}Z`
    : null;
  const yTicks = Array.from({ length: 4 }, (_, k) => lo + ((hi - lo) * k) / 3);
  const fmt = (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  const h = hover !== null ? points[hover] : null;
  return (
    <div style={{ position: 'relative' }}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        role="img"
        aria-label="Sensor readings over time"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = ((e.clientX - rect.left) / rect.width) * width;
          let best = 0;
          for (let k = 1; k < points.length; k++) {
            if (Math.abs(sx(xs[k]!) - x) < Math.abs(sx(xs[best]!) - x)) best = k;
          }
          setHover(best);
        }}
      >
        {yTicks.map((v) => (
          <g key={v}>
            <line
              x1={pad.l}
              x2={width - pad.r}
              y1={sy(v)}
              y2={sy(v)}
              stroke="var(--viz-grid)"
              strokeWidth={1}
            />
            <text
              x={pad.l - 6}
              y={sy(v) + 4}
              fontSize={11}
              textAnchor="end"
              fill="var(--viz-ink-2)"
            >
              {fmt(v)}
            </text>
          </g>
        ))}
        {references.map((r) => (
          <g key={`${r.label}-${r.value}`}>
            <line
              x1={pad.l}
              x2={width - pad.r}
              y1={sy(r.value)}
              y2={sy(r.value)}
              stroke={r.critical ? 'var(--viz-critical)' : 'var(--viz-ink-2)'}
              strokeDasharray="4 4"
              strokeWidth={1}
            />
            <text
              x={width - pad.r}
              y={sy(r.value) - 4}
              fontSize={11}
              textAnchor="end"
              fill="var(--viz-ink-2)"
            >
              {r.label}
            </text>
          </g>
        ))}
        {band && <path d={band} fill="var(--viz-series)" opacity={0.15} />}
        <path
          d={path}
          fill="none"
          stroke="var(--viz-series)"
          strokeWidth={2}
          strokeLinejoin="round"
        />
        {points.length === 1 && (
          // a single reading has no line to draw: mark it (≥ 8 px marker)
          <circle
            cx={sx(xs[0]!)}
            cy={sy(points[0]!.value)}
            r={4}
            fill="var(--viz-series)"
            stroke="var(--viz-surface)"
            strokeWidth={2}
          />
        )}
        {h && (
          <g>
            <line
              x1={sx(h.at.getTime())}
              x2={sx(h.at.getTime())}
              y1={pad.t}
              y2={height - pad.b}
              stroke="var(--viz-axis)"
              strokeWidth={1}
            />
            <circle
              cx={sx(h.at.getTime())}
              cy={sy(h.value)}
              r={4}
              fill="var(--viz-series)"
              stroke="var(--viz-surface)"
              strokeWidth={2}
            />
          </g>
        )}
        <line
          x1={pad.l}
          x2={width - pad.r}
          y1={height - pad.b}
          y2={height - pad.b}
          stroke="var(--viz-axis)"
        />
        <text x={pad.l} y={height - 6} fontSize={11} fill="var(--viz-ink-2)">
          {formatDateTime(new Date(x0).toISOString())}
        </text>
        {Math.max(...xs) !== x0 && (
          <text
            x={width - pad.r}
            y={height - 6}
            fontSize={11}
            textAnchor="end"
            fill="var(--viz-ink-2)"
          >
            {formatDateTime(new Date(x1).toISOString())}
          </text>
        )}
      </svg>
      {h && (
        <Card
          withBorder
          shadow="sm"
          padding={6}
          style={{
            position: 'absolute',
            top: 4,
            left: `${Math.min(70, (sx(h.at.getTime()) / width) * 100)}%`,
            pointerEvents: 'none',
          }}
        >
          <Text size="xs" c="dimmed">
            {formatDateTime(h.at.toISOString())}
          </Text>
          <Text size="sm" fw={600}>
            {fmt(h.value)} {unit ?? ''}
          </Text>
          {h.min !== undefined && (
            <Text size="xs" c="dimmed">
              min {fmt(h.min)} · max {fmt(h.max ?? h.value)}
            </Text>
          )}
        </Card>
      )}
    </div>
  );
}

/** A single-series horizontal bar with the value written next to it (utilization). */
export function PercentBar({ value, label }: { value: number | null; label?: string }) {
  if (value === null) {
    return (
      <Text size="xs" c="dimmed">
        no data
      </Text>
    );
  }
  return (
    <Tooltip label={label ?? `${value}%`} withArrow>
      <Group gap={6} wrap="nowrap">
        <div style={{ flex: 1, height: 10, background: 'var(--viz-grid)', borderRadius: 4 }}>
          <div
            style={{
              width: `${Math.max(0, Math.min(100, value))}%`,
              height: '100%',
              background: 'var(--viz-series)',
              borderRadius: 4,
            }}
          />
        </div>
        <Text size="xs" w={44} ta="right" style={{ fontVariantNumeric: 'tabular-nums' }}>
          {value}%
        </Text>
      </Group>
    </Tooltip>
  );
}

/**
 * One series of columns over days (e.g. running hours per day). 4px rounded tops anchored to
 * the baseline, 2px gaps, hover tooltip per column, value label only on the maximum.
 */
export function ColumnChart({
  data,
  unit,
  max: fixedMax,
  height = 160,
}: {
  data: { label: string; value: number }[];
  unit: string;
  max?: number;
  height?: number;
}) {
  if (data.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        No data in this window.
      </Text>
    );
  }
  const max = Math.max(fixedMax ?? 0, ...data.map((d) => d.value), 1);
  const peak = data.reduce((best, d, k) => (d.value > data[best]!.value ? k : best), 0);
  return (
    <div>
      <div
        role="img"
        aria-label={`Columns in ${unit}`}
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          gap: 2,
          height,
          borderBottom: '1px solid var(--viz-axis)',
        }}
      >
        {data.map((d, k) => (
          <Tooltip key={d.label} label={`${d.label}: ${d.value.toFixed(1)} ${unit}`} withArrow>
            <div
              style={{
                flex: 1,
                height: '100%',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'flex-end',
              }}
            >
              {k === peak && d.value > 0 && (
                <Text
                  size="xs"
                  ta="center"
                  c="dimmed"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {d.value.toFixed(1)}
                </Text>
              )}
              <div
                style={{
                  height: `${(d.value / max) * 100}%`,
                  minHeight: d.value > 0 ? 2 : 0,
                  background: 'var(--viz-series)',
                  borderRadius: '4px 4px 0 0',
                }}
              />
            </div>
          </Tooltip>
        ))}
      </div>
      <Group justify="space-between" mt={2}>
        <Text size="xs" c="dimmed">
          {data[0]!.label}
        </Text>
        <Text size="xs" c="dimmed">
          {data.at(-1)!.label}
        </Text>
      </Group>
    </div>
  );
}
