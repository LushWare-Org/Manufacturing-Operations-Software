/**
 * Shared parts of the cost & performance screens (docs/DEV_SECTIONS/K §3): permissions, the plant
 * and period filter, formatting of decimal strings, completeness badges, a command runner, and two
 * chart forms built to the platform chart palette (components/viz.css):
 *
 *   - CostComponentBar: one stacked bar of material / labor / machine / overhead (categorical slots
 *     1–4, validated adjacent-pair CVD ΔE ≥ 11 light and dark). Light-mode contrast is below 3:1 for
 *     slots 2–4, so the bar always ships with a legend that carries the amounts (relief rule).
 *   - RankedBars: horizontal bars for one measure (single hue), value labels at the bar end, hover
 *     tooltip per bar — used for losses, downtime categories and cost rankings.
 *
 * Amounts are decimal strings from the service; they are formatted here, never added in floats.
 */
import { useState, type ReactNode } from 'react';
import { Badge, Group, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import type { Completeness } from '@mom/contracts';
import { describeError } from '../api/client';
import { useCpCommand, type CpCommand, type Range } from '../api/costPerformance';
import { useSession } from '../api/session';
import { getDisplayLocale } from '../lib/preferences';
import { notifyError, notifySuccess } from '../lib/forms';
import { PlantPicker } from './Pickers';
import { isoDay } from './WorkforceParts';

export {
  Empty,
  Facts,
  FieldsModal,
  Kpi,
  label,
  LoadMore,
  opts,
  PlantName,
  ReasonModal,
  toLocalInput,
  type FieldSpec,
  type FieldValues,
} from './ProcurementParts';
export { dateTime } from './WorkforceParts';
export { day } from './InventoryParts';

/** Permission codes of cost-performance-service (plan §9). */
export const CP = {
  COST_READ: 'cost_performance.cost.read',
  BREAKDOWN_READ: 'cost_performance.cost_breakdown.read',
  LABOR_READ: 'cost_performance.labor_cost.read',
  COMPENSATION_VIEW: 'cost_performance.compensation.view',
  PERFORMANCE_READ: 'cost_performance.performance.read',
  DOWNTIME_RECORD: 'cost_performance.downtime.record',
  DOWNTIME_VERIFY: 'cost_performance.downtime.verify',
  RATE_READ: 'cost_performance.rate.read',
  RATE_MANAGE: 'cost_performance.rate.manage',
  RATE_APPROVE: 'cost_performance.rate.approve',
  CALCULATION_RUN: 'cost_performance.calculation.run',
  ADJUSTMENT_CREATE: 'cost_performance.adjustment.create',
  ADJUSTMENT_APPROVE: 'cost_performance.adjustment.approve',
  ALLOCATION_MANAGE: 'cost_performance.allocation.manage',
  PERIOD_MANAGE: 'cost_performance.period.manage',
  CONFIG_MANAGE: 'cost_performance.config.manage',
  REPORT_READ: 'cost_performance.report.read',
  REPORT_EXPORT: 'cost_performance.report.export',
} as const;

// -- filter ----------------------------------------------------------------------------------------
/** Plant + period filter; defaults to the header plant and the last 30 days. */
export function useRange(days = 30): [Range, (r: Range) => void] {
  const session = useSession();
  const [range, setRange] = useState<Range>({
    site_id: session.siteId || null,
    from: isoDay(-days + 1),
    to: isoDay(0),
  });
  return [range, setRange];
}

export function RangeFilter({
  value,
  onChange,
  children,
}: {
  value: Range;
  onChange: (r: Range) => void;
  children?: ReactNode;
}) {
  return (
    <Group gap="xs" align="flex-end" wrap="wrap">
      <PlantPicker
        label="Plant"
        placeholder="All plants"
        clearable
        value={value.site_id ?? null}
        onChange={(v) => onChange({ ...value, site_id: v })}
        w={220}
      />
      <TextInput
        label="From"
        type="date"
        value={value.from ?? ''}
        onChange={(e) => onChange({ ...value, from: e.currentTarget.value || null })}
        w={150}
      />
      <TextInput
        label="To"
        type="date"
        value={value.to ?? ''}
        onChange={(e) => onChange({ ...value, to: e.currentTarget.value || null })}
        w={150}
      />
      {children}
    </Group>
  );
}

// -- formatting ------------------------------------------------------------------------------------
/** Decimal string → currency text; unknown stays "–" (never shown as 0). */
export function money(value: string | null | undefined, currency = 'USD', digits = 2): string {
  if (value === null || value === undefined) return '–';
  try {
    return Number(value).toLocaleString(getDisplayLocale(), {
      style: 'currency',
      currency,
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
  } catch {
    return `${value} ${currency}`;
  }
}

export function num(value: string | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return '–';
  return Number(value).toLocaleString(getDisplayLocale(), { maximumFractionDigits: digits });
}

/** A ratio (0–1 decimal string) as percent. */
export const ratioPct = (value: string | null | undefined, digits = 1) =>
  value === null || value === undefined ? '–' : `${(Number(value) * 100).toFixed(digits)} %`;

/** A percent decimal string (already ×100). */
export const pct = (value: string | null | undefined, digits = 1) =>
  value === null || value === undefined ? '–' : `${Number(value).toFixed(digits)} %`;

/** Seconds (decimal string) → hours text. */
export const hoursOf = (seconds: string | number | null | undefined, digits = 1) =>
  seconds === null || seconds === undefined ? '–' : `${(Number(seconds) / 3600).toFixed(digits)} h`;

const COMPLETENESS: Record<Completeness, { color: string; text: string; hint: string }> = {
  complete: { color: 'teal', text: 'complete', hint: 'All source data and rates were found' },
  partial: {
    color: 'yellow',
    text: 'partial',
    hint: 'Some inputs are missing: the figure is a lower bound',
  },
  incomplete: {
    color: 'red',
    text: 'incomplete',
    hint: 'Key inputs are missing: do not use the figure for decisions',
  },
};

export function CompletenessBadge({ value }: { value: Completeness | null | undefined }) {
  if (!value) return null;
  const c = COMPLETENESS[value];
  return (
    <Tooltip label={c.hint} withArrow>
      <Badge color={c.color} variant="light" size="sm">
        {c.text}
      </Badge>
    </Tooltip>
  );
}

const STATUS: Record<string, string> = {
  draft: 'gray',
  pending_approval: 'yellow',
  active: 'teal',
  approved: 'teal',
  rejected: 'red',
  retired: 'gray',
  cancelled: 'gray',
  reversed: 'gray',
  open: 'blue',
  closed: 'gray',
  verified: 'teal',
  allocated: 'teal',
  completed: 'teal',
  superseded: 'gray',
  failed: 'red',
  running: 'blue',
  pending: 'gray',
  resolved: 'teal',
  acknowledged: 'yellow',
  dismissed: 'gray',
  error: 'red',
  warning: 'yellow',
  info: 'blue',
  inactive: 'gray',
};

export function CpBadge({ status }: { status: string }) {
  return (
    <Badge color={STATUS[status] ?? 'gray'} variant="light" size="sm">
      {status.replaceAll('_', ' ')}
    </Badge>
  );
}

/** Records posted by finance (§8.4) are finance's: changed by a new posting, not here. */
export function SourceBadge({ source }: { source?: string | null }) {
  if (source !== 'finance') return null;
  return (
    <Tooltip label="Posted by finance: changed by a new posting from finance, not here">
      <Badge color="violet" variant="outline" size="sm">
        finance
      </Badge>
    </Tooltip>
  );
}

// -- commands --------------------------------------------------------------------------------------
/** Runs a command with success / error notifications; resolves to the response. */
export function useCpRun() {
  const command = useCpCommand();
  const run = async (c: CpCommand, success?: string) => {
    try {
      const result = await command.mutateAsync(c);
      if (success) notifySuccess(success);
      return result;
    } catch (error) {
      notifyError(describeError(error));
      throw error;
    }
  };
  return { run, busy: command.isPending };
}

// -- charts ----------------------------------------------------------------------------------------
export const COMPONENTS = ['material', 'labor', 'machine', 'overhead'] as const;
const COMPONENT_COLOR: Record<(typeof COMPONENTS)[number], string> = {
  material: 'var(--viz-series)',
  labor: 'var(--viz-cat-2)',
  machine: 'var(--viz-cat-3)',
  overhead: 'var(--viz-cat-4)',
};

/**
 * One stacked bar of the cost components with a legend carrying amounts and shares. Components
 * whose amount is unknown are listed as "not available" and leave no segment (never a zero).
 */
export function CostComponentBar({
  values,
  currency,
}: {
  values: Partial<Record<(typeof COMPONENTS)[number], string | null>>;
  currency: string;
}) {
  const parts = COMPONENTS.map((c) => ({ c, v: values[c] ?? null }));
  const total = parts.reduce((s, p) => s + Math.max(0, Number(p.v ?? 0)), 0);
  return (
    <Stack gap={6}>
      {total > 0 ? (
        <div className="viz-bar" role="img" aria-label="Cost by component">
          {parts
            .filter((p) => p.v !== null && Number(p.v) > 0)
            .map((p) => (
              <Tooltip
                key={p.c}
                withArrow
                label={`${p.c}: ${money(p.v, currency)} (${((Number(p.v) / total) * 100).toFixed(1)} %)`}
              >
                <span style={{ flex: Number(p.v), background: COMPONENT_COLOR[p.c] }} />
              </Tooltip>
            ))}
        </div>
      ) : (
        <Text size="sm" c="dimmed">
          No cost recorded yet.
        </Text>
      )}
      <Group gap="md">
        {parts.map((p) => (
          <Group key={p.c} gap={6} wrap="nowrap">
            <span
              aria-hidden
              style={{
                width: 10,
                height: 10,
                borderRadius: 2,
                background: COMPONENT_COLOR[p.c],
                display: 'inline-block',
              }}
            />
            <Text size="xs" tt="capitalize">
              {p.c}
            </Text>
            <Text size="xs" fw={600} style={{ fontVariantNumeric: 'tabular-nums' }}>
              {p.v === null ? 'not available' : money(p.v, currency)}
              {p.v !== null && total > 0 ? ` · ${((Number(p.v) / total) * 100).toFixed(1)} %` : ''}
            </Text>
          </Group>
        ))}
      </Group>
    </Stack>
  );
}

/**
 * Ranked horizontal bars of one measure (largest first). Single hue, 4px rounded data end, value
 * label at the end of each bar, tooltip per bar with the full figure.
 */
export function RankedBars({
  rows,
  format,
  max: limit = 10,
  emptyText = 'Nothing in this period.',
}: {
  rows: { key: string; label: string; value: number; hint?: string }[];
  format: (v: number) => string;
  max?: number;
  emptyText?: string;
}) {
  const list = [...rows].filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
  if (list.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        {emptyText}
      </Text>
    );
  }
  const shown = list.slice(0, limit);
  const rest = list.slice(limit).reduce((s, r) => s + r.value, 0);
  if (rest > 0)
    shown.push({ key: '__other', label: `Other (${list.length - limit})`, value: rest });
  const top = shown[0]!.value;
  return (
    <Stack gap={4} role="list">
      {shown.map((r) => (
        <Tooltip
          key={r.key}
          withArrow
          label={`${r.label}: ${format(r.value)}${r.hint ? ` · ${r.hint}` : ''}`}
        >
          <Group gap="xs" wrap="nowrap" role="listitem">
            <Text size="xs" w={180} truncate title={r.label}>
              {r.label.replaceAll('_', ' ')}
            </Text>
            <div style={{ flex: 1, height: 12 }}>
              <div
                style={{
                  width: `${Math.max(1, (r.value / top) * 100)}%`,
                  height: '100%',
                  background: r.key === '__other' ? 'var(--viz-idle)' : 'var(--viz-series)',
                  borderRadius: '0 4px 4px 0',
                }}
              />
            </div>
            <Text size="xs" w={96} ta="right" style={{ fontVariantNumeric: 'tabular-nums' }}>
              {format(r.value)}
            </Text>
          </Group>
        </Tooltip>
      ))}
    </Stack>
  );
}

/** "2026-12-07", "W 2026-11-30" or "2026-12" period labels → the period's first day. */
export function periodStart(period: string): Date {
  const text = period.startsWith('W ') ? period.slice(2) : period;
  return new Date(text.length === 7 ? `${text}-01T00:00:00` : `${text}T00:00:00`);
}
