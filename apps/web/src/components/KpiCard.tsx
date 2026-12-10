/**
 * The KPI tile used across dashboards: label and icon chip on top, a large value,
 * an optional hint, and an accent (hairline + corner glow) taken from `color`.
 */
import type { ComponentType, CSSProperties, ReactNode } from 'react';
import { Card, Group, Text } from '@mantine/core';
import {
  IconAlert,
  IconChart,
  IconCheck,
  IconClock,
  IconGauge,
  IconTrend,
  type IconProps,
} from './Icons';

/** Mantine colour ('red', 'teal.7', '#hex', CSS var) → CSS colour. */
function cssColor(color: string | undefined): string {
  if (!color) return 'var(--app-accent)';
  if (color.startsWith('#') || color.startsWith('var(') || color.startsWith('rgb')) return color;
  if (color === 'dimmed') return 'var(--app-ink-3)';
  const [name, shade] = color.split('.');
  return shade ? `var(--mantine-color-${name}-${shade})` : `var(--mantine-color-${name}-filled)`;
}

const RULES: [RegExp, ComponentType<IconProps>][] = [
  [/overdue|late|alert|defect|breakdown|fail|reject|short|exception|risk|scrap|block/i, IconAlert],
  [/cost|spend|value|price|amount|budget|variance|\$/i, IconChart],
  [/hour|time|downtime|mttr|mtbf|lead|age|wait|duration/i, IconClock],
  [/pass|complete|approved|done|closed|released|on.time|ok\b/i, IconCheck],
  [/utili|oee|rate|yield|availability|efficien|load|%/i, IconGauge],
];

function iconFor(label: string): ComponentType<IconProps> {
  return RULES.find(([re]) => re.test(label))?.[1] ?? IconTrend;
}

export function KpiCard({
  label,
  value,
  hint,
  color,
  icon,
  onClick,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  color?: string;
  icon?: ComponentType<IconProps>;
  onClick?: () => void;
}) {
  const Icon = icon ?? iconFor(label);
  return (
    <Card
      withBorder
      padding="md"
      className={onClick ? 'kpi is-clickable' : 'kpi'}
      style={
        {
          '--kpi-accent': cssColor(color),
          cursor: onClick ? 'pointer' : undefined,
        } as CSSProperties
      }
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            }
          : undefined
      }
    >
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
        <span className="kpi-label">{label}</span>
        <span className="kpi-icon">
          <Icon size={16} />
        </span>
      </Group>
      <Text className="kpi-value" c={color}>
        {value}
      </Text>
      {hint && <div className="kpi-hint">{hint}</div>}
    </Card>
  );
}
