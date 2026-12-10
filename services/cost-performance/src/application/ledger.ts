/**
 * Loaders of the machine time ledger inputs shared by the order-cost and machine-performance
 * calculators: status points (with the point in force at the window start), energy readings (with
 * the previous reading of each meter as the interval start), manual stops, machines of workstations.
 */
import { sql } from 'drizzle-orm';
import type { CpDowntimeCategory } from '@mom/contracts';
import type { Queryable } from '@mom/service-kit';
import { D } from '../domain/money';
import type { EnergyReading } from '../domain/costing';
import type { ManualStop, StatusPoint } from '../domain/time-ledger';
import { rows, toDate, uuidArray } from '../infrastructure/sql';

export interface MachineInfo {
  id: string;
  site_id: string;
  machine_code: string;
  name: string;
  work_center_id: string | null;
  production_line_id: string | null;
  workstations: { workstation_id: string; assignment_type: string }[];
}

export const MACHINE_COLUMNS = sql`id, site_id, machine_code, name, work_center_id, production_line_id, workstations`;

export async function machinesOfWorkstations(
  db: Queryable,
  workstationIds: readonly string[],
): Promise<MachineInfo[]> {
  if (workstationIds.length === 0) return [];
  const list = await rows<MachineInfo>(
    db,
    sql`SELECT ${MACHINE_COLUMNS} FROM cost_performance.machine_ref
         WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(workstations) w
                        WHERE (w->>'workstation_id')::uuid = ANY(${uuidArray([...workstationIds])}))`,
  );
  return list;
}

/** The machine that receives a workstation's counts: its primary machine, else the first by code. */
export function primaryMachineOf(
  workstationId: string,
  machines: readonly MachineInfo[],
): string | null {
  const at = machines
    .filter((m) => m.workstations.some((w) => w.workstation_id === workstationId))
    .sort((a, b) => a.machine_code.localeCompare(b.machine_code));
  const primary = at.find((m) =>
    m.workstations.some(
      (w) => w.workstation_id === workstationId && w.assignment_type === 'primary',
    ),
  );
  return (primary ?? at[0])?.id ?? null;
}

/** Status points of machines in [from, to), plus the latest point at or before `from` per machine. */
export async function statusPoints(
  db: Queryable,
  machineIds: readonly string[],
  from: number,
  to: number,
): Promise<Map<string, StatusPoint[]>> {
  const out = new Map<string, StatusPoint[]>(machineIds.map((id) => [id, []]));
  if (machineIds.length === 0) return out;
  const list = await rows<{ machine_id: string; at: unknown; status: string }>(
    db,
    sql`(SELECT machine_id, at, status FROM cost_performance.machine_status_point
          WHERE machine_id = ANY(${uuidArray([...machineIds])}) AND at >= ${new Date(from)} AND at < ${new Date(to)})
        UNION ALL
        (SELECT DISTINCT ON (machine_id) machine_id, at, status FROM cost_performance.machine_status_point
          WHERE machine_id = ANY(${uuidArray([...machineIds])}) AND at < ${new Date(from)}
          ORDER BY machine_id, at DESC)`,
  );
  for (const r of list)
    out.get(r.machine_id)?.push({ at: toDate(r.at).getTime(), status: r.status });
  for (const points of out.values()) points.sort((a, b) => a.at - b.at);
  return out;
}

/** Whether a machine has any status data at all (else it is accounted from manual downtime). */
export async function machinesWithStatus(
  db: Queryable,
  machineIds: readonly string[],
): Promise<Set<string>> {
  if (machineIds.length === 0) return new Set();
  const list = await rows<{ machine_id: string }>(
    db,
    sql`SELECT DISTINCT machine_id FROM cost_performance.machine_status_point
         WHERE machine_id = ANY(${uuidArray([...machineIds])})`,
  );
  return new Set(list.map((r) => r.machine_id));
}

/** Energy consumption intervals of machines overlapping [from, to). */
export async function energyReadings(
  db: Queryable,
  machineIds: readonly string[],
  from: number,
  to: number,
): Promise<Map<string, EnergyReading[]>> {
  const out = new Map<string, EnergyReading[]>(machineIds.map((id) => [id, []]));
  if (machineIds.length === 0) return out;
  const list = await rows<{ machine_id: string; at: unknown; prev_at: unknown; delta: string }>(
    db,
    sql`SELECT machine_id, at, delta::text, prev_at FROM (
          SELECT machine_id, at, delta,
                 lag(at) OVER (PARTITION BY machine_id, meter_id ORDER BY at) AS prev_at
            FROM cost_performance.energy_reading_fact
           WHERE machine_id = ANY(${uuidArray([...machineIds])})
             AND at >= ${new Date(from - 7 * 86_400_000)} AND at < ${new Date(to + 7 * 86_400_000)}
        ) r
        WHERE at > ${new Date(from)} AND COALESCE(prev_at, at) < ${new Date(to)}`,
  );
  for (const r of list) {
    const at = toDate(r.at).getTime();
    out.get(r.machine_id)?.push({
      from: r.prev_at ? toDate(r.prev_at).getTime() : at,
      to: at,
      kwh: D(r.delta),
    });
  }
  return out;
}

/** Downtime registry incidents of machines as manual stops (machines without status data). */
export async function manualStops(
  db: Queryable,
  machineIds: readonly string[],
  from: number,
  to: number,
  now: number,
): Promise<Map<string, ManualStop[]>> {
  const out = new Map<string, ManualStop[]>(machineIds.map((id) => [id, []]));
  if (machineIds.length === 0) return out;
  const list = await rows<{
    machine_id: string;
    started_at: unknown;
    ended_at: unknown;
    category: CpDowntimeCategory;
    is_planned: boolean;
  }>(
    db,
    sql`SELECT machine_id, started_at, ended_at, category, is_planned FROM cost_performance.downtime_event
         WHERE machine_id = ANY(${uuidArray([...machineIds])}) AND started_at < ${new Date(to)}
           AND (ended_at IS NULL OR ended_at > ${new Date(from)})`,
  );
  for (const r of list) {
    out.get(r.machine_id)?.push({
      start: toDate(r.started_at).getTime(),
      end: r.ended_at ? toDate(r.ended_at).getTime() : Math.min(now, to),
      category: r.category,
      planned: r.is_planned,
    });
  }
  return out;
}
