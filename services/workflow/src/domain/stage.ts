/**
 * Approval stage rules (plan §4.3). A stage is one activation of an approval / review node; its
 * tasks are the live assignments (replaced tasks — delegated, reassigned — and cancelled ones do
 * not count). Pure: the engine loads the tasks and applies the result.
 *
 * - sequential: every task in order must approve; any reject rejects.
 * - all: parallel, unanimous; any reject rejects.
 * - any: parallel, the first approval approves; rejected once every task decided without one.
 * - threshold: parallel, `min_approvals` approvals; rejected once they can no longer be reached.
 * Any "return" returns the stage. Abstentions count as neither approval nor rejection; a stage
 * where everybody abstained is rejected (nobody approved).
 */
import type { WfFinalDecision, WfStageMode, WfTaskStatus } from '@mom/contracts';

export interface StageTask {
  status: WfTaskStatus;
  decision: WfFinalDecision | null;
  sequence: number;
}
export type StageResult = 'approved' | 'rejected' | 'returned' | null;

const LIVE: readonly WfTaskStatus[] = ['waiting', 'pending', 'completed', 'expired'];
const OPEN: readonly WfTaskStatus[] = ['waiting', 'pending'];

export function stageOutcome(
  mode: WfStageMode,
  minApprovals: number | null,
  all: readonly StageTask[],
): StageResult {
  const tasks = all.filter((t) => LIVE.includes(t.status));
  if (tasks.length === 0) return null;
  const approvals = tasks.filter((t) => t.decision === 'approve').length;
  const rejections = tasks.filter((t) => t.decision === 'reject').length;
  const open = tasks.filter((t) => OPEN.includes(t.status)).length;
  if (tasks.some((t) => t.decision === 'return')) return 'returned';
  switch (mode) {
    case 'sequential':
    case 'all':
      if (rejections > 0) return 'rejected';
      if (open > 0) return null;
      if (tasks.some((t) => t.status === 'expired')) return 'rejected';
      return approvals > 0 ? 'approved' : 'rejected';
    case 'any':
      if (approvals > 0) return 'approved';
      return open > 0 ? null : 'rejected';
    case 'threshold': {
      const needed = Math.max(1, minApprovals ?? 1);
      if (approvals >= needed) return 'approved';
      return approvals + open < needed ? 'rejected' : null;
    }
  }
}

/** The next waiting task of a sequential stage to make pending, if no task is pending. */
export function nextSequential<T extends StageTask>(tasks: readonly T[]): T | null {
  if (tasks.some((t) => t.status === 'pending')) return null;
  return (
    [...tasks].filter((t) => t.status === 'waiting').sort((a, b) => a.sequence - b.sequence)[0] ??
    null
  );
}

/** Counters stored on the stage row (for lists and reports). */
export function stageCounters(all: readonly StageTask[]) {
  const live = all.filter((t) => LIVE.includes(t.status));
  return {
    approvals: live.filter((t) => t.decision === 'approve').length,
    rejections: live.filter((t) => t.decision === 'reject').length,
  };
}
