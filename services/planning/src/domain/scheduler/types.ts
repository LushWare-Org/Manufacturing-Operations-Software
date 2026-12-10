/**
 * The scheduler port (docs/09 §9.3, plan §6.3): a serialisable `SchedulingProblem` in, a
 * `ScheduleProposal` out. Times are epoch milliseconds. The problem is stored with every run so a
 * result can be reproduced from its inputs; nothing here touches the database.
 */
import type { Explanation, SchedulingStrategy } from '@mom/contracts';
import type { Span } from '../time';

export interface ProblemResource {
  /** `${resource_type}:${resource_id}:${slot_no}` */
  key: string;
  resource_type: 'machine' | 'workstation' | 'work_center';
  resource_id: string;
  slot_no: number;
  code: string;
  name: string;
  work_center_id: string | null;
  /** 1 = 100 %. */
  efficiency: number;
  schedulable: boolean;
  /** Working calendar spans. */
  working: Span[];
  /** Always respected: maintenance windows, open downtime, workstation unavailability. */
  blocks: { start: number; end: number; label: string }[];
  /** Respected in finite mode: reservations of other published schedules. */
  busy: { start: number; end: number; label: string }[];
}

export interface Candidate {
  resource: string;
  rate_factor: number;
  setup_minutes: number | null;
  preferred: boolean;
}

export interface LaborNeed {
  skill_code: string | null;
  min_level: number;
  certification_code: string | null;
  headcount: number;
  mandatory: boolean;
}

export interface ProblemOperation {
  key: string;
  code: string | null;
  name: string;
  sequence: number;
  work_center_id: string | null;
  setup_minutes: number;
  run_minutes_per_unit: number;
  quantity: number;
  predecessors: string[];
  candidates: Candidate[];
  /** Resources of the work center left out, with the reason (for explanations). */
  rejected: {
    resource: string;
    code: string;
    outcome: 'excluded' | 'not_schedulable';
    note: string;
  }[];
  labor: LaborNeed[];
  /** Fixed placement (pinned by a planner, started in production, inside the frozen window). */
  pinned: { resource: string | null; start: number; end: number; reason: string } | null;
  in_progress: boolean;
}

export interface ProblemJob {
  order_id: string;
  order_number: string;
  item_id: string | null;
  quantity: number;
  release_at: number | null;
  due_at: number | null;
  priority_level: 'critical' | 'high' | 'normal' | 'low';
  priority_rank: number;
  priority_score: number;
  created_at: number;
  material: { ready_at: number | null; short: boolean; status: string };
  operations: ProblemOperation[];
  /** Problems found while building (missing routing, cycle): the job is reported unscheduled. */
  build_error: { code: string; message: string } | null;
}

export interface ProblemEmployee {
  id: string;
  name: string;
  skills: { code: string; level: number }[];
  certifications: string[];
  available: Span[];
  busy: Span[];
}

export interface ChangeoverDef {
  work_center_id: string | null;
  from_item_id: string | null;
  to_item_id: string | null;
  minutes: number;
}

export interface SchedulingProblem {
  horizon_start: number;
  horizon_end: number;
  now: number;
  strategy: SchedulingStrategy;
  resources: ProblemResource[];
  jobs: ProblemJob[];
  employees: ProblemEmployee[];
  changeovers: ChangeoverDef[];
  warnings: string[];
}

export interface Assignment {
  order_id: string;
  op_key: string;
  resource: string | null;
  start: number;
  end: number;
  setup_minutes: number;
  run_minutes: number;
  changeover_minutes: number;
  /** Working minutes the operation needs (for the validator). */
  work_minutes: number;
  labor: { employee_id: string; skill_code: string | null }[];
  flags: string[];
  late_minutes: number;
  pinned: boolean;
  explanation: Explanation;
}

export interface Unscheduled {
  order_id: string;
  op_key: string;
  reason_code: string;
  reason: string;
}

export interface ScheduleProposal {
  assignments: Assignment[];
  unscheduled: Unscheduled[];
  decisions: string[];
}

export interface Scheduler {
  readonly name: string;
  solve(problem: SchedulingProblem): ScheduleProposal;
}
