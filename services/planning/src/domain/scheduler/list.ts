/**
 * ListScheduler: serial, order-by-order schedule generation (plan §6.3).
 *
 * 1. Pinned operations are placed first, exactly where they are.
 * 2. Orders are sorted by the dispatch rule.
 * 3. Each order's operations are taken in routing precedence order; every operation goes to the
 *    capable resource that finishes it earliest (forward) or latest before its successor / due date
 *    (backward, falling back to forward when the order cannot fit), respecting calendars, blocks,
 *    other schedules' reservations (finite mode), labor (hard / warn) and materials (hard / warn).
 * 4. Every decision is recorded as an explanation on the assignment.
 */
import type { Explanation } from '@mom/contracts';
import { DAY, MINUTE, clip, subtract, totalMinutes, type Span } from '../time';
import { fitBackward, fitForward, occupy, type Occupied } from './fit';
import type {
  Assignment,
  ChangeoverDef,
  ProblemJob,
  ProblemOperation,
  ProblemResource,
  ScheduleProposal,
  Scheduler,
  SchedulingProblem,
  Unscheduled,
} from './types';

interface Load extends Occupied {
  order_id: string | null;
  item_id: string | null;
}

const LABOR_STEP = 30 * MINUTE;
const LABOR_TRIES = 96;

const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

/** Topological order of a job's operations (sequence as tie-break); null on a cycle. */
export function topoOrder(ops: readonly ProblemOperation[]): ProblemOperation[] | null {
  const byKey = new Map(ops.map((o) => [o.key, o]));
  const indeg = new Map(ops.map((o) => [o.key, 0]));
  const succ = new Map<string, string[]>();
  for (const o of ops) {
    for (const p of o.predecessors) {
      if (!byKey.has(p)) continue;
      indeg.set(o.key, (indeg.get(o.key) ?? 0) + 1);
      succ.set(p, [...(succ.get(p) ?? []), o.key]);
    }
  }
  const ready = ops.filter((o) => indeg.get(o.key) === 0);
  const out: ProblemOperation[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key));
    const o = ready.shift()!;
    out.push(o);
    for (const s of succ.get(o.key) ?? []) {
      indeg.set(s, indeg.get(s)! - 1);
      if (indeg.get(s) === 0) ready.push(byKey.get(s)!);
    }
  }
  return out.length === ops.length ? out : null;
}

/** Nominal processing minutes of an operation (first candidate's rate, resource efficiency 1). */
export function nominalMinutes(op: ProblemOperation): number {
  const rate = op.candidates[0]?.rate_factor ?? 1;
  return op.setup_minutes + (op.run_minutes_per_unit * op.quantity) / rate;
}

export function changeoverMinutes(
  rules: readonly ChangeoverDef[],
  workCenterId: string | null,
  from: string | null,
  to: string | null,
): number {
  if (!from || !to || from === to) return 0;
  let best: { score: number; minutes: number } | null = null;
  for (const r of rules) {
    if (r.work_center_id && r.work_center_id !== workCenterId) continue;
    if (r.from_item_id && r.from_item_id !== from) continue;
    if (r.to_item_id && r.to_item_id !== to) continue;
    const score = (r.work_center_id ? 4 : 0) + (r.from_item_id ? 2 : 0) + (r.to_item_id ? 1 : 0);
    if (!best || score > best.score) best = { score, minutes: r.minutes };
  }
  return best?.minutes ?? 0;
}

/** Sort key of a job for the dispatch rule (lower sorts first). */
function jobKeys(p: SchedulingProblem, bottleneckWc: string | null) {
  const work = (j: ProblemJob) => j.operations.reduce((s, o) => s + nominalMinutes(o), 0);
  const due = (j: ProblemJob) => j.due_at ?? Number.MAX_SAFE_INTEGER;
  return (j: ProblemJob): number[] => {
    switch (p.strategy.dispatch_rule) {
      case 'edd':
        return [due(j), j.priority_rank, j.created_at];
      case 'fcfs':
        return [j.release_at ?? j.created_at, j.created_at];
      case 'spt':
        return [work(j), due(j)];
      case 'lpt':
        return [-work(j), due(j)];
      case 'critical_ratio': {
        const remaining = Math.max(work(j), 1) * MINUTE;
        const cr = j.due_at === null ? Number.MAX_SAFE_INTEGER : (j.due_at - p.now) / remaining;
        return [cr, j.priority_rank];
      }
      case 'bottleneck': {
        const onBn = j.operations
          .filter((o) => o.work_center_id === bottleneckWc)
          .reduce((s, o) => s + nominalMinutes(o), 0);
        return [-onBn, due(j), j.priority_rank];
      }
      default:
        return [j.priority_rank, -j.priority_score, due(j), j.created_at];
    }
  };
}

const compareKeys = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

/** Work center with the highest nominal load per resource (for the bottleneck rule). */
export function bottleneckWorkCenter(p: SchedulingProblem): string | null {
  const load = new Map<string, number>();
  for (const j of p.jobs) {
    for (const o of j.operations) {
      if (o.work_center_id)
        load.set(o.work_center_id, (load.get(o.work_center_id) ?? 0) + nominalMinutes(o));
    }
  }
  let best: string | null = null;
  let bestLoad = -1;
  for (const [wc, minutes] of load) {
    const count = Math.max(1, p.resources.filter((r) => r.work_center_id === wc).length);
    if (minutes / count > bestLoad) {
      bestLoad = minutes / count;
      best = wc;
    }
  }
  return best;
}

interface Option {
  r: ProblemResource;
  span: Span;
  setup: number;
  changeover: number;
  run: number;
  work: number;
  crew: { employee_id: string; skill_code: string | null }[];
  laborMissing: number;
  sameItem: boolean;
  preferred: boolean;
  laborDelayed: boolean;
}

export class ListScheduler implements Scheduler {
  readonly name = 'list';

  solve(p: SchedulingProblem): ScheduleProposal {
    return new Run(p).solve();
  }
}

class Run {
  private readonly resources: Map<string, ProblemResource>;
  private readonly load = new Map<string, Load[]>();
  private readonly blocks = new Map<string, Occupied[]>();
  private readonly empBusy = new Map<string, Occupied[]>();
  private readonly empMinutes = new Map<string, number>();
  private readonly resMinutes = new Map<string, number>();
  private readonly placed = new Map<string, Assignment>();
  private readonly failed = new Set<string>();
  private readonly assignments: Assignment[] = [];
  private readonly unscheduled: Unscheduled[] = [];
  private readonly decisions: string[] = [];
  private readonly finite: boolean;
  private readonly floor: number;

  constructor(private readonly p: SchedulingProblem) {
    this.resources = new Map(p.resources.map((r) => [r.key, r]));
    this.finite = p.strategy.capacity_mode === 'finite';
    this.floor = Math.max(p.horizon_start, p.now);
    for (const r of p.resources) {
      this.blocks.set(
        r.key,
        r.blocks.map((b) => ({ start: b.start, end: b.end })),
      );
      this.load.set(
        r.key,
        r.busy
          .map((b) => ({ start: b.start, end: b.end, order_id: null, item_id: null }))
          .sort((a, b) => a.start - b.start),
      );
    }
    for (const e of p.employees) {
      this.empBusy.set(
        e.id,
        e.busy.map(([s, en]) => ({ start: s, end: en })),
      );
    }
  }

  private k = (orderId: string, opKey: string) => `${orderId}|${opKey}`;

  solve(): ScheduleProposal {
    const p = this.p;
    const orders = new Map<string, ProblemOperation[]>();
    for (const j of p.jobs) {
      if (j.build_error) {
        for (const o of j.operations) this.skip(j, o, j.build_error.code, j.build_error.message);
        if (j.operations.length === 0) {
          this.unscheduled.push({
            order_id: j.order_id,
            op_key: '-',
            reason_code: j.build_error.code,
            reason: j.build_error.message,
          });
        }
        continue;
      }
      const order = topoOrder(j.operations);
      if (!order) {
        for (const o of j.operations) {
          this.skip(
            j,
            o,
            'ROUTING_CYCLE',
            `The routing of ${j.order_number} has a dependency cycle`,
          );
        }
        continue;
      }
      orders.set(j.order_id, order);
    }
    // 1. pinned operations
    for (const j of p.jobs) {
      for (const o of orders.get(j.order_id) ?? []) if (o.pinned) this.placePinned(j, o);
    }
    // 2. dispatch order
    const bn = p.strategy.dispatch_rule === 'bottleneck' ? bottleneckWorkCenter(p) : null;
    if (bn) this.decisions.push(`Bottleneck work center for sequencing: ${bn}`);
    const keyOf = jobKeys(p, bn);
    const jobs = p.jobs.filter((j) => orders.has(j.order_id));
    jobs.sort(
      (a, b) => compareKeys(keyOf(a), keyOf(b)) || a.order_number.localeCompare(b.order_number),
    );
    this.decisions.push(
      `Order sequence (${p.strategy.dispatch_rule}): ${jobs.map((j) => j.order_number).join(', ')}`,
    );
    // 3. orders
    for (const j of jobs) {
      const ops = orders.get(j.order_id)!.filter((o) => !o.pinned);
      if (ops.length === 0) continue;
      if (p.strategy.material_mode === 'hard' && j.material.short) {
        for (const o of ops) {
          this.skip(
            j,
            o,
            'MATERIAL_UNAVAILABLE',
            `Materials of ${j.order_number} are short with no incoming supply in time`,
          );
        }
        continue;
      }
      if (p.strategy.direction === 'backward' && j.due_at !== null) {
        if (this.backward(j, ops)) continue;
        this.decisions.push(
          `${j.order_number}: does not fit before its due date; scheduled forward`,
        );
      }
      for (const o of ops)
        this.forward(j, o, p.strategy.direction === 'backward' && j.due_at !== null);
    }
    return {
      assignments: this.assignments,
      unscheduled: this.unscheduled,
      decisions: this.decisions,
    };
  }

  private skip(j: ProblemJob, o: ProblemOperation, code: string, reason: string) {
    this.failed.add(this.k(j.order_id, o.key));
    this.unscheduled.push({ order_id: j.order_id, op_key: o.key, reason_code: code, reason });
  }

  private placePinned(j: ProblemJob, o: ProblemOperation) {
    const pin = o.pinned!;
    const r = pin.resource ? this.resources.get(pin.resource) : undefined;
    const work = (pin.end - pin.start) / MINUTE;
    const a: Assignment = {
      order_id: j.order_id,
      op_key: o.key,
      resource: pin.resource,
      start: pin.start,
      end: pin.end,
      setup_minutes: o.setup_minutes,
      run_minutes: Math.max(0, work - o.setup_minutes),
      changeover_minutes: 0,
      work_minutes: r ? totalMinutes(clip(r.working, pin.start, pin.end)) : work,
      labor: [],
      flags: ['PINNED'],
      late_minutes: lateMinutes(j, pin.end),
      pinned: true,
      explanation: {
        start_reason: 'pinned',
        start_detail: pin.reason,
        chosen: r?.code ?? null,
        chosen_reason: pin.reason,
        candidates: [],
        constraints: [pin.reason],
      },
    };
    if (r) {
      occupy(this.load.get(r.key)!, {
        start: a.start,
        end: a.end,
        order_id: j.order_id,
        item_id: j.item_id,
      });
      this.resMinutes.set(r.key, (this.resMinutes.get(r.key) ?? 0) + a.work_minutes);
    }
    this.commit(a);
  }

  private commit(a: Assignment) {
    this.placed.set(this.k(a.order_id, a.op_key), a);
    this.assignments.push(a);
  }

  /** Earliest start from horizon, release, predecessors and materials, with the binding reason. */
  private earliest(
    j: ProblemJob,
    o: ProblemOperation,
  ):
    | { est: number; reason: Explanation['start_reason']; detail: string; constraints: string[] }
    | { blocked: string } {
    const constraints: string[] = [];
    let est = this.floor;
    let reason: Explanation['start_reason'] = 'horizon';
    let detail = `Horizon / now ${fmt(est)}`;
    if (j.release_at !== null && j.release_at > est) {
      est = j.release_at;
      reason = 'release';
      detail = `Order released for production from ${fmt(est)}`;
    }
    const overlap = this.p.strategy.overlap_pct / 100;
    for (const pk of o.predecessors) {
      if (!j.operations.some((x) => x.key === pk)) continue;
      const a = this.placed.get(this.k(j.order_id, pk));
      if (!a) {
        if (this.failed.has(this.k(j.order_id, pk))) return { blocked: pk };
        continue;
      }
      const t = a.end - overlap * (a.end - a.start);
      constraints.push(
        `After ${pk === a.op_key ? (j.operations.find((x) => x.key === pk)?.code ?? pk) : pk} (${fmt(a.end)})`,
      );
      if (t > est) {
        est = t;
        reason = 'predecessor';
        detail = `Predecessor ${j.operations.find((x) => x.key === pk)?.code ?? pk} ends ${fmt(a.end)}`;
      }
    }
    const m = j.material;
    if (m.ready_at !== null) constraints.push(`Materials ready ${fmt(m.ready_at)}`);
    if (this.p.strategy.material_mode === 'hard' && m.ready_at !== null && m.ready_at > est) {
      est = m.ready_at;
      reason = 'material';
      detail = `Materials ready ${fmt(m.ready_at)}`;
    }
    return { est, reason, detail, constraints };
  }

  private options(j: ProblemJob, o: ProblemOperation, est: number, lct: number | null) {
    const p = this.p;
    const options: Option[] = [];
    const notes: Explanation['candidates'] = o.rejected.map((x) => ({
      resource_id: x.resource,
      resource_code: x.code,
      outcome: x.outcome,
      earliest_finish: null,
      note: x.note,
    }));
    for (const c of o.candidates) {
      const r = this.resources.get(c.resource);
      if (!r) continue;
      if (!r.schedulable) {
        notes.push({
          resource_id: r.resource_id,
          resource_code: r.code,
          outcome: 'not_schedulable',
          earliest_finish: null,
          note: 'Not schedulable',
        });
        continue;
      }
      if (r.working.length === 0) {
        notes.push({
          resource_id: r.resource_id,
          resource_code: r.code,
          outcome: 'no_working_time',
          earliest_finish: null,
          note: 'No working time in the horizon',
        });
        continue;
      }
      const loads = this.load.get(r.key)!;
      const prev = [...loads].reverse().find((l) => l.end <= (lct ?? est) && l.item_id);
      const changeover = changeoverMinutes(
        p.changeovers,
        r.work_center_id,
        prev?.item_id ?? null,
        j.item_id,
      );
      const setup = c.setup_minutes ?? o.setup_minutes;
      const run = (o.run_minutes_per_unit * o.quantity) / (r.efficiency * c.rate_factor);
      const work = Math.max(1, setup + changeover + run);
      const occ: Occupied[] = this.finite
        ? [...this.blocks.get(r.key)!, ...loads]
        : [...this.blocks.get(r.key)!];
      let laborDelayed = false;
      let crew: Option['crew'] = [];
      let missing = 0;
      let span: Span | null = null;
      let t = lct ?? est;
      for (let attempt = 0; attempt < LABOR_TRIES; attempt += 1) {
        span =
          lct === null
            ? fitForward(r.working, occ, t, work * MINUTE, p.horizon_end)
            : fitBackward(r.working, occ, t, work * MINUTE, Math.max(est, this.floor));
        if (!span) break;
        if (o.labor.length === 0 || p.strategy.labor_mode === 'ignore') break;
        const found = this.crew(o, r, span);
        crew = found.crew;
        missing = found.missing;
        if (missing === 0 || p.strategy.labor_mode === 'warn') break;
        laborDelayed = true;
        t = lct === null ? span[0] + LABOR_STEP : span[1] - LABOR_STEP;
        span = null;
      }
      if (!span) {
        notes.push({
          resource_id: r.resource_id,
          resource_code: r.code,
          outcome: laborDelayed ? 'no_labor' : 'later_finish',
          earliest_finish: null,
          note: laborDelayed
            ? 'No qualified operators available in the horizon'
            : 'No free slot in the horizon',
        });
        continue;
      }
      options.push({
        r,
        span,
        setup,
        changeover,
        run,
        work,
        crew,
        laborMissing: missing,
        sameItem: Boolean(prev && prev.item_id === j.item_id),
        preferred: c.preferred,
        laborDelayed,
      });
    }
    return { options, notes };
  }

  private crew(o: ProblemOperation, r: ProblemResource, span: Span) {
    const needSpans = clip(r.working, span[0], span[1]);
    const chosen: { employee_id: string; skill_code: string | null }[] = [];
    let missing = 0;
    const used = new Set<string>();
    for (const need of o.labor) {
      const pool = this.p.employees
        .filter((e) => !used.has(e.id))
        .filter(
          (e) =>
            !need.skill_code ||
            e.skills.some((s) => s.code === need.skill_code && s.level >= need.min_level),
        )
        .filter(
          (e) => !need.certification_code || e.certifications.includes(need.certification_code),
        )
        .filter((e) => totalMinutes(subtract(needSpans, e.available)) < 0.01)
        .filter(
          (e) => !(this.empBusy.get(e.id) ?? []).some((b) => b.start < span[1] && b.end > span[0]),
        )
        .sort(
          (a, b) =>
            (this.empMinutes.get(a.id) ?? 0) - (this.empMinutes.get(b.id) ?? 0) ||
            a.name.localeCompare(b.name),
        );
      const take = pool.slice(0, need.headcount);
      for (const e of take) {
        used.add(e.id);
        chosen.push({ employee_id: e.id, skill_code: need.skill_code });
      }
      if (need.mandatory) missing += need.headcount - take.length;
    }
    return { crew: chosen, missing };
  }

  private choose(options: Option[], backward: boolean): Option | null {
    if (options.length === 0) return null;
    const minimize = this.p.strategy.minimize_changeovers;
    return [...options].sort((a, b) => {
      const t = backward ? b.span[1] - a.span[1] : a.span[1] - b.span[1];
      if (t !== 0) return t;
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      if (minimize && a.sameItem !== b.sameItem) return a.sameItem ? -1 : 1;
      return (
        (this.resMinutes.get(a.r.key) ?? 0) - (this.resMinutes.get(b.r.key) ?? 0) ||
        a.r.code.localeCompare(b.r.code)
      );
    })[0]!;
  }

  private place(
    j: ProblemJob,
    o: ProblemOperation,
    best: Option,
    explanation: Explanation,
    flags: string[],
  ) {
    const a: Assignment = {
      order_id: j.order_id,
      op_key: o.key,
      resource: best.r.key,
      start: best.span[0],
      end: best.span[1],
      setup_minutes: best.setup,
      run_minutes: best.run,
      changeover_minutes: best.changeover,
      work_minutes: best.work,
      labor: best.crew,
      flags,
      late_minutes: lateMinutes(j, best.span[1]),
      pinned: false,
      explanation,
    };
    occupy(this.load.get(best.r.key)!, {
      start: a.start,
      end: a.end,
      order_id: j.order_id,
      item_id: j.item_id,
    });
    this.resMinutes.set(best.r.key, (this.resMinutes.get(best.r.key) ?? 0) + best.work);
    for (const c of best.crew) {
      const list = this.empBusy.get(c.employee_id) ?? [];
      occupy(list, { start: a.start, end: a.end });
      this.empBusy.set(c.employee_id, list);
      this.empMinutes.set(
        c.employee_id,
        (this.empMinutes.get(c.employee_id) ?? 0) + (a.end - a.start) / MINUTE,
      );
    }
    this.commit(a);
    return a;
  }

  private flagsFor(j: ProblemJob, a: { start: number; end: number }, best: Option): string[] {
    const flags: string[] = [];
    const m = j.material;
    if (this.p.strategy.material_mode !== 'ignore') {
      if (m.short) flags.push('MATERIAL_SHORT');
      else if (m.ready_at !== null && m.ready_at > a.start) flags.push('MATERIAL_NOT_READY');
    }
    if (best.laborMissing > 0) flags.push('LABOR_SHORTAGE');
    if (j.due_at !== null && a.end > j.due_at) flags.push('LATE');
    if (best.changeover > 0) flags.push('CHANGEOVER');
    if (!this.finite) flags.push('INFINITE_CAPACITY');
    return flags;
  }

  private forward(j: ProblemJob, o: ProblemOperation, fallback: boolean) {
    const e = this.earliest(j, o);
    if ('blocked' in e) {
      this.skip(
        j,
        o,
        'PREDECESSOR_UNSCHEDULED',
        `A predecessor of ${o.code ?? o.key} could not be scheduled`,
      );
      return;
    }
    if (o.candidates.length === 0) {
      this.skip(
        j,
        o,
        'NO_CAPABLE_RESOURCE',
        `No resource of the work center can perform ${o.code ?? o.key}`,
      );
      return;
    }
    const { options, notes } = this.options(j, o, e.est, null);
    const best = this.choose(options, false);
    if (!best) {
      const labor = notes.some((n) => n.outcome === 'no_labor');
      const none = notes.every((n) => n.outcome !== 'later_finish' && n.outcome !== 'no_labor');
      this.skip(
        j,
        o,
        none ? 'NO_CAPABLE_RESOURCE' : labor ? 'LABOR_UNAVAILABLE' : 'NO_CAPACITY_IN_HORIZON',
        none
          ? `No schedulable resource with working time for ${o.code ?? o.key}`
          : labor
            ? `No qualified operators for ${o.code ?? o.key} in the horizon`
            : `${o.code ?? o.key} does not fit on any capable resource before the horizon ends`,
      );
      return;
    }
    let reason = e.reason;
    let detail = e.detail;
    if (best.span[0] > e.est) {
      const firstWorking = best.r.working.find(([, b]) => b > e.est);
      if (best.laborDelayed) {
        reason = 'labor';
        detail = 'Waiting for qualified operators';
      } else if (firstWorking && firstWorking[0] >= best.span[0]) {
        reason = 'calendar';
        detail = `Next working time of ${best.r.code} starts ${fmt(best.span[0])}`;
      } else {
        reason = 'resource_busy';
        detail = `${best.r.code} is occupied until ${fmt(best.span[0])}`;
      }
    }
    const explanation = this.explain(o, options, notes, best, reason, detail, e.constraints, false);
    const flags = this.flagsFor(j, { start: best.span[0], end: best.span[1] }, best);
    if (fallback) flags.push('BACKWARD_FALLBACK');
    this.place(j, o, best, explanation, flags);
  }

  /** Backward pass for one order; rolls back and returns false when it does not fit. */
  private backward(j: ProblemJob, ops: ProblemOperation[]): boolean {
    const placedHere: Assignment[] = [];
    const lctOf = new Map<string, number>();
    const succ = new Map<string, string[]>();
    for (const o of ops)
      for (const pk of o.predecessors) succ.set(pk, [...(succ.get(pk) ?? []), o.key]);
    const e0 = this.floorFor(j);
    for (const o of [...ops].reverse()) {
      const succStarts = (succ.get(o.key) ?? [])
        .map((s) => this.placed.get(this.k(j.order_id, s))?.start)
        .filter((x): x is number => x !== undefined);
      const lct = Math.min(j.due_at ?? this.p.horizon_end, this.p.horizon_end, ...succStarts);
      lctOf.set(o.key, lct);
      if (o.candidates.length === 0) return this.rollback(placedHere);
      const { options, notes } = this.options(j, o, e0, lct);
      const best = this.choose(options, true);
      if (!best) return this.rollback(placedHere);
      const explanation = this.explain(
        o,
        options,
        notes,
        best,
        'due_date',
        succStarts.length > 0
          ? `Latest start before its successor (${fmt(lct)})`
          : `Latest finish before the due date ${fmt(lct)}`,
        [`Due ${j.due_at !== null ? fmt(j.due_at) : '-'}`],
        true,
      );
      placedHere.push(
        this.place(
          j,
          o,
          best,
          explanation,
          this.flagsFor(j, { start: best.span[0], end: best.span[1] }, best),
        ),
      );
    }
    return true;
  }

  private floorFor(j: ProblemJob): number {
    let f = this.floor;
    if (j.release_at !== null) f = Math.max(f, j.release_at);
    if (this.p.strategy.material_mode === 'hard' && j.material.ready_at !== null)
      f = Math.max(f, j.material.ready_at);
    return f;
  }

  private rollback(placed: Assignment[]): false {
    for (const a of placed) {
      this.placed.delete(this.k(a.order_id, a.op_key));
      this.assignments.splice(this.assignments.indexOf(a), 1);
      if (a.resource) {
        const list = this.load.get(a.resource)!;
        const i = list.findIndex(
          (l) => l.start === a.start && l.end === a.end && l.order_id === a.order_id,
        );
        if (i >= 0) list.splice(i, 1);
        this.resMinutes.set(a.resource, (this.resMinutes.get(a.resource) ?? 0) - a.work_minutes);
      }
      for (const c of a.labor) {
        const list = this.empBusy.get(c.employee_id) ?? [];
        const i = list.findIndex((l) => l.start === a.start && l.end === a.end);
        if (i >= 0) list.splice(i, 1);
        this.empMinutes.set(
          c.employee_id,
          (this.empMinutes.get(c.employee_id) ?? 0) - (a.end - a.start) / MINUTE,
        );
      }
    }
    return false;
  }

  private explain(
    o: ProblemOperation,
    options: Option[],
    notes: Explanation['candidates'],
    best: Option,
    reason: Explanation['start_reason'],
    detail: string,
    constraints: string[],
    backward: boolean,
  ): Explanation {
    const others = options.filter((x) => x !== best);
    let chosenReason = backward
      ? 'Latest finish that meets the successor / due date'
      : 'Earliest finish among capable resources';
    if (others.length === 0) chosenReason = 'Only capable resource with a free slot';
    else if (others.some((x) => x.span[1] === best.span[1])) {
      chosenReason = best.preferred
        ? 'Preferred resource (same finish time)'
        : best.sameItem
          ? 'Same product already on this resource (fewer changeovers)'
          : 'Least loaded resource (same finish time)';
    }
    const c = [...constraints];
    if (o.labor.length > 0) {
      c.push(
        ...o.labor.map(
          (l) =>
            `Labor: ${l.headcount}× ${l.skill_code ?? ''}${l.skill_code ? ` ≥ L${l.min_level}` : ''}${l.certification_code ? ` cert ${l.certification_code}` : ''}`,
        ),
      );
    }
    if (best.changeover > 0) c.push(`Changeover ${round(best.changeover)} min`);
    return {
      start_reason: reason,
      start_detail: detail,
      chosen: best.r.code,
      chosen_reason: chosenReason,
      candidates: [
        ...options.map((x) => ({
          resource_id: x.r.resource_id,
          resource_code: x.r.code,
          outcome: (x === best ? 'chosen' : 'later_finish') as 'chosen' | 'later_finish',
          earliest_finish: new Date(x.span[1]).toISOString(),
          note: x === best ? null : `Finishes ${fmt(x.span[1])}`,
        })),
        ...notes,
      ],
      constraints: c,
    };
  }
}

const round = (n: number) => Math.round(n * 100) / 100;

function lateMinutes(j: ProblemJob, end: number): number {
  return j.due_at !== null && end > j.due_at ? Math.round((end - j.due_at) / MINUTE) : 0;
}

/** Registered schedulers (a CP / MIP solver plugs in here). */
export const SCHEDULERS: Record<string, Scheduler> = { list: new ListScheduler() };

export function schedulerFor(algorithm: string): Scheduler {
  return SCHEDULERS[algorithm] ?? SCHEDULERS.list!;
}

export const HORIZON_GUARD_DAYS = 400;
export const MAX_HORIZON = HORIZON_GUARD_DAYS * DAY;
