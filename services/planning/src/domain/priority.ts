/**
 * Dynamic production priority (plan §6.5). Every factor is normalised to 0–100 and weighted by the
 * policy; the weighted mean is the calculated score. The level is the manual override when one is
 * set, otherwise the assigned level (possibly escalated); scores order orders within a level.
 */
import type { PriorityLevel, PriorityWeights } from '@mom/contracts';

export const LEVEL_SCORE: Record<PriorityLevel, number> = {
  critical: 100,
  high: 75,
  normal: 50,
  low: 25,
};
export const LEVELS: PriorityLevel[] = ['critical', 'high', 'normal', 'low'];
export const rankOf = (l: PriorityLevel) => LEVELS.indexOf(l) + 1;

/** Production orders carry a numeric priority 1 (highest) – 5. */
export const levelFromOrderPriority = (n: number | null | undefined): PriorityLevel =>
  n === 1 ? 'critical' : n === 2 ? 'high' : n === 4 || n === 5 ? 'low' : 'normal';

export interface PriorityInput {
  level: PriorityLevel;
  now: number;
  due_at: number | null;
  /** Remaining processing minutes. */
  remaining_minutes: number;
  /** 0–1. */
  progress: number;
  created_at: number;
  /** 0–1 (1 = all materials ready). */
  material_readiness: number;
  /** 1–5. */
  customer_importance: number;
  horizon_days: number;
}

const clamp = (x: number) => Math.max(0, Math.min(100, x));
const DAY = 86_400_000;

export function factors(i: PriorityInput): Record<keyof PriorityWeights, number> {
  const daysToDue = i.due_at === null ? null : (i.due_at - i.now) / DAY;
  const dueUrgency =
    daysToDue === null
      ? 0
      : daysToDue <= 0
        ? 100
        : clamp(100 * (1 - daysToDue / Math.max(i.horizon_days, 1)));
  let cr = 0;
  if (i.due_at !== null) {
    const ratio = (i.due_at - i.now) / Math.max(i.remaining_minutes * 60_000, 60_000);
    cr = ratio <= 0.5 ? 100 : ratio >= 2 ? 0 : clamp(100 * ((2 - ratio) / 1.5));
  }
  return {
    level: LEVEL_SCORE[i.level],
    due_date: dueUrgency,
    critical_ratio: cr,
    progress: clamp(100 * (1 - i.progress)),
    age: clamp((100 * (i.now - i.created_at)) / (30 * DAY)),
    material: clamp(100 * i.material_readiness),
    customer: clamp(((i.customer_importance - 1) / 4) * 100),
  };
}

export function score(
  i: PriorityInput,
  w: PriorityWeights,
): { score: number; factors: Record<string, number> } {
  const f = factors(i);
  const total = Object.values(w).reduce((s, x) => s + x, 0);
  if (total <= 0) return { score: f.level, factors: f };
  let s = 0;
  for (const k of Object.keys(w) as (keyof PriorityWeights)[]) s += f[k] * w[k];
  return { score: Math.round((s / total) * 100) / 100, factors: f };
}

/** One level up (critical stays critical). */
export const escalate = (l: PriorityLevel): PriorityLevel =>
  LEVELS[Math.max(0, LEVELS.indexOf(l) - 1)]!;
