/**
 * Independent validation of a placement against the hard constraints (plan §6.4). It runs on every
 * engine proposal and on every manual edit, so a schedule is never presented as feasible while it
 * violates a hard constraint, whoever produced it. It also computes the version metrics.
 */
import type { SchedulingSummary } from '@mom/contracts';
import { MINUTE, clip, merge, subtract, totalMinutes } from '../time';
import type { Assignment, ProblemJob, SchedulingProblem, Unscheduled } from './types';

export interface Conflict {
  order_id: string | null;
  op_key: string | null;
  conflict_type: string;
  severity: 'hard' | 'soft';
  resource: string | null;
  message: string;
  details: Record<string, unknown>;
}

const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const TOL = 0.5; // minutes

export function validate(
  p: SchedulingProblem,
  assignments: readonly Assignment[],
  unscheduled: readonly Unscheduled[] = [],
): Conflict[] {
  const out: Conflict[] = [];
  const resources = new Map(p.resources.map((r) => [r.key, r]));
  const jobs = new Map(p.jobs.map((j) => [j.order_id, j]));
  const byKey = new Map(assignments.map((a) => [`${a.order_id}|${a.op_key}`, a]));
  const opOf = (a: Assignment) => jobs.get(a.order_id)?.operations.find((o) => o.key === a.op_key);
  const label = (a: Assignment) => {
    const j = jobs.get(a.order_id);
    return `${j?.order_number ?? a.order_id} / ${opOf(a)?.code ?? a.op_key}`;
  };
  const add = (a: Assignment | null, c: Omit<Conflict, 'order_id' | 'op_key'>) =>
    out.push({ order_id: a?.order_id ?? null, op_key: a?.op_key ?? null, ...c });

  // Overlaps on the same resource (finite capacity).
  const byResource = new Map<string, Assignment[]>();
  for (const a of assignments) {
    if (!a.resource) continue;
    byResource.set(a.resource, [...(byResource.get(a.resource) ?? []), a]);
  }
  for (const [key, list] of byResource) {
    const r = resources.get(key);
    list.sort((x, y) => x.start - y.start);
    for (let i = 1; i < list.length; i += 1) {
      for (let k = i - 1; k >= 0; k -= 1) {
        if (list[k]!.end > list[i]!.start) {
          add(list[i]!, {
            conflict_type: 'RESOURCE_OVERLAP',
            severity: 'hard',
            resource: key,
            message: `${r?.code ?? key}: ${label(list[i]!)} overlaps ${label(list[k]!)}`,
            details: { other_order_id: list[k]!.order_id, other_op_key: list[k]!.op_key },
          });
          break;
        }
      }
    }
    if (!r) continue;
    for (const a of list) {
      for (const b of r.blocks) {
        if (b.start < a.end && b.end > a.start) {
          add(a, {
            conflict_type: 'RESOURCE_BLOCKED',
            severity: 'hard',
            resource: key,
            message: `${r.code}: ${label(a)} overlaps ${b.label} (${fmt(b.start)}–${fmt(b.end)})`,
            details: {
              block: b.label,
              start: new Date(b.start).toISOString(),
              end: new Date(b.end).toISOString(),
            },
          });
          break;
        }
      }
      for (const b of r.busy) {
        if (b.start < a.end && b.end > a.start) {
          add(a, {
            conflict_type: 'RESERVATION_CLASH',
            severity: 'hard',
            resource: key,
            message: `${r.code}: ${label(a)} overlaps a reservation of another schedule (${b.label})`,
            details: { reservation: b.label },
          });
          break;
        }
      }
      if (!a.pinned && a.work_minutes > 0) {
        const working = totalMinutes(clip(r.working, a.start, a.end));
        if (working + TOL < a.work_minutes) {
          add(a, {
            conflict_type: 'OUTSIDE_WORKING_TIME',
            severity: 'hard',
            resource: key,
            message: `${r.code}: ${label(a)} needs ${Math.round(a.work_minutes)} working minutes but only ${Math.round(working)} are available between ${fmt(a.start)} and ${fmt(a.end)}`,
            details: {
              needed_minutes: Math.round(a.work_minutes),
              working_minutes: Math.round(working),
            },
          });
        }
      }
      if (!r.schedulable) {
        add(a, {
          conflict_type: 'RESOURCE_NOT_SCHEDULABLE',
          severity: 'hard',
          resource: key,
          message: `${r.code} is not schedulable`,
          details: {},
        });
      }
    }
  }

  for (const a of assignments) {
    const j = jobs.get(a.order_id);
    const op = opOf(a);
    if (!j || !op) continue;
    // Capability.
    if (a.resource && !a.pinned && !op.candidates.some((c) => c.resource === a.resource)) {
      add(a, {
        conflict_type: 'INCOMPATIBLE_RESOURCE',
        severity: 'hard',
        resource: a.resource,
        message: `${label(a)} cannot run on ${resources.get(a.resource)?.code ?? a.resource}`,
        details: {
          allowed: op.candidates.map((c) => resources.get(c.resource)?.code ?? c.resource),
        },
      });
    }
    // Precedence.
    const overlap = p.strategy.overlap_pct / 100;
    for (const pk of op.predecessors) {
      const pa = byKey.get(`${a.order_id}|${pk}`);
      if (!pa) continue;
      const earliest = pa.end - overlap * (pa.end - pa.start);
      if (a.start + TOL * MINUTE < earliest) {
        add(a, {
          conflict_type: 'PRECEDENCE',
          severity: 'hard',
          resource: a.resource,
          message: `${label(a)} starts ${fmt(a.start)} before its predecessor ${label(pa)} allows (${fmt(earliest)})`,
          details: { predecessor_op_key: pk },
        });
      }
    }
    // Materials.
    if (p.strategy.material_mode !== 'ignore' && !a.pinned) {
      const sev = p.strategy.material_mode === 'hard' ? 'hard' : 'soft';
      if (j.material.short) {
        add(a, {
          conflict_type: 'MATERIAL_SHORT',
          severity: sev,
          resource: a.resource,
          message: `${label(a)}: materials are short`,
          details: { status: j.material.status },
        });
      } else if (j.material.ready_at !== null && a.start < j.material.ready_at) {
        add(a, {
          conflict_type: 'MATERIAL_NOT_READY',
          severity: sev,
          resource: a.resource,
          message: `${label(a)} starts ${fmt(a.start)}, materials ready ${fmt(j.material.ready_at)}`,
          details: { material_ready_at: new Date(j.material.ready_at).toISOString() },
        });
      }
    }
    // Labor headcount.
    if (p.strategy.labor_mode !== 'ignore' && !a.pinned) {
      const need = op.labor.filter((l) => l.mandatory).reduce((s, l) => s + l.headcount, 0);
      if (need > a.labor.length) {
        add(a, {
          conflict_type: 'LABOR_SHORTAGE',
          severity: p.strategy.labor_mode === 'hard' ? 'hard' : 'soft',
          resource: a.resource,
          message: `${label(a)}: ${a.labor.length} of ${need} qualified operators`,
          details: { required: need, assigned: a.labor.length },
        });
      }
    }
    // Soft: due date and horizon.
    if (j.due_at !== null && a.end > j.due_at) {
      add(a, {
        conflict_type: 'LATE',
        severity: 'soft',
        resource: a.resource,
        message: `${label(a)} ends ${fmt(a.end)}, after the due date ${fmt(j.due_at)}`,
        details: { late_minutes: Math.round((a.end - j.due_at) / MINUTE) },
      });
    }
    if (a.start < p.horizon_start || a.end > p.horizon_end) {
      add(a, {
        conflict_type: 'OUTSIDE_HORIZON',
        severity: 'soft',
        resource: a.resource,
        message: `${label(a)} lies outside the schedule horizon`,
        details: {},
      });
    }
  }

  // Employees: no double booking, within their roster.
  const emp = new Map(p.employees.map((e) => [e.id, e]));
  const byEmployee = new Map<string, Assignment[]>();
  for (const a of assignments) {
    for (const l of a.labor)
      byEmployee.set(l.employee_id, [...(byEmployee.get(l.employee_id) ?? []), a]);
  }
  for (const [id, list] of byEmployee) {
    const e = emp.get(id);
    list.sort((x, y) => x.start - y.start);
    for (let i = 1; i < list.length; i += 1) {
      if (list[i - 1]!.end > list[i]!.start) {
        add(list[i]!, {
          conflict_type: 'EMPLOYEE_OVERLAP',
          severity: 'hard',
          resource: null,
          message: `${e?.name ?? id} is assigned to ${label(list[i]!)} and ${label(list[i - 1]!)} at the same time`,
          details: { employee_id: id },
        });
      }
    }
    if (!e) continue;
    for (const a of list) {
      const r = a.resource ? resources.get(a.resource) : undefined;
      const needSpans = r ? clip(r.working, a.start, a.end) : [[a.start, a.end] as const];
      const outside = totalMinutes(subtract(needSpans, e.available));
      if (outside > TOL) {
        add(a, {
          conflict_type: 'EMPLOYEE_UNAVAILABLE',
          severity: 'hard',
          resource: null,
          message: `${e.name} is not rostered or is absent during ${label(a)}`,
          details: { employee_id: id, minutes_outside: Math.round(outside) },
        });
      }
      if (e.busy.some(([s, en]) => s < a.end && en > a.start)) {
        add(a, {
          conflict_type: 'EMPLOYEE_OVERLAP',
          severity: 'hard',
          resource: null,
          message: `${e.name} is already assigned in another schedule during ${label(a)}`,
          details: { employee_id: id },
        });
      }
    }
  }

  for (const u of unscheduled) {
    out.push({
      order_id: u.order_id,
      op_key: u.op_key,
      conflict_type: 'UNSCHEDULED',
      severity: 'soft',
      resource: null,
      message: u.reason,
      details: { reason_code: u.reason_code },
    });
  }
  if (p.strategy.capacity_mode === 'infinite') {
    out.push({
      order_id: null,
      op_key: null,
      conflict_type: 'ANALYSIS_ONLY',
      severity: 'soft',
      resource: null,
      message:
        'Infinite-capacity analysis: resources may be overloaded; this version cannot be published',
      details: {},
    });
  }
  return out;
}

const pct = (a: number, b: number) => (b > 0 ? ((a * 100) / b).toFixed(1) : '0.0');

/** Version metrics (plan §6.3). */
export function summarize(
  p: SchedulingProblem,
  assignments: readonly Assignment[],
  unscheduled: readonly Unscheduled[],
  conflicts: readonly Conflict[],
): SchedulingSummary {
  const jobs = new Map(p.jobs.map((j) => [j.order_id, j]));
  const ends = new Map<string, number>();
  for (const a of assignments) ends.set(a.order_id, Math.max(ends.get(a.order_id) ?? 0, a.end));
  let late = 0;
  let tardiness = 0;
  for (const [orderId, end] of ends) {
    const due = jobs.get(orderId)?.due_at;
    if (due !== null && due !== undefined && end > due) {
      late += 1;
      tardiness += Math.round((end - due) / MINUTE);
    }
  }
  const util: Record<string, string> = {};
  let bottleneck: string | null = null;
  let best = -1;
  for (const r of p.resources) {
    const mine = assignments.filter((a) => a.resource === r.key);
    if (mine.length === 0) continue;
    const working = totalMinutes(
      clip(
        subtract(
          r.working,
          r.blocks.map((b) => [b.start, b.end] as const),
        ),
        p.horizon_start,
        p.horizon_end,
      ),
    );
    const used = mine.reduce((s, a) => s + a.work_minutes, 0);
    const u = working > 0 ? (used * 100) / working : 0;
    util[r.resource_id + (r.slot_no > 1 ? `#${r.slot_no}` : '')] = pct(used, working);
    if (u > best) {
      best = u;
      bottleneck = r.resource_id;
    }
  }
  const starts = assignments.map((a) => a.start);
  const endsAll = assignments.map((a) => a.end);
  const total = p.jobs.reduce((s, j) => s + j.operations.length, 0);
  return {
    operations: total,
    scheduled: assignments.length,
    unscheduled: unscheduled.length,
    makespan_minutes:
      assignments.length > 0
        ? Math.round((Math.max(...endsAll) - Math.min(...starts)) / MINUTE)
        : 0,
    late_orders: late,
    total_tardiness_minutes: tardiness,
    changeovers: assignments.filter((a) => a.changeover_minutes > 0).length,
    setup_minutes: Math.round(
      assignments.reduce((s, a) => s + a.setup_minutes + a.changeover_minutes, 0),
    ),
    utilization_pct: util,
    bottleneck_resource_id: bottleneck,
    hard_conflicts: conflicts.filter((c) => c.severity === 'hard').length,
    soft_conflicts: conflicts.filter((c) => c.severity === 'soft').length,
  };
}

/** Working spans of a resource net of its blocks (for availability views). */
export const netWorking = (r: SchedulingProblem['resources'][number]) =>
  merge(
    subtract(
      r.working,
      r.blocks.map((b) => [b.start, b.end] as const),
    ),
  );

export type { ProblemJob };
