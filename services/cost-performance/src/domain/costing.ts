/**
 * Cost formulas (plan §4.2): labor, machine operating cost, machine time attribution to concurrent
 * work orders, energy apportionment, material variances and quality loss. Pure decimals.
 */
import { D, Decimal, div, ZERO } from './money';
import { intersect, merge, type Span } from './time';

// -- labor -------------------------------------------------------------------------------------------
export interface LaborRateInput {
  regularHourly: Decimal;
  overtimeMultiplier: Decimal;
  shiftAllowanceHourly: Decimal;
  /** Employer burden in percent (e.g. 20 = 20 %). */
  employerBurdenPct: Decimal;
}
export interface LaborCost {
  base: Decimal;
  burden: Decimal;
  shiftAllowance: Decimal;
  overtimePremium: Decimal;
  total: Decimal;
}

/**
 * hours × regular × (1 + burden) + hours × shift allowance
 * + hours × overtime share × regular × (multiplier − 1).
 * `overtimeShare` is overtime minutes / worked minutes of the employee's day (0 when unknown).
 */
export function laborCost(hours: Decimal, rate: LaborRateInput, overtimeShare: Decimal): LaborCost {
  const base = hours.times(rate.regularHourly);
  const burden = base.times(rate.employerBurdenPct).dividedBy(100);
  const shiftAllowance = hours.times(rate.shiftAllowanceHourly);
  const share = Decimal.min(Decimal.max(overtimeShare, 0), 1);
  const overtimePremium = hours
    .times(share)
    .times(rate.regularHourly)
    .times(Decimal.max(rate.overtimeMultiplier.minus(1), 0));
  return {
    base,
    burden,
    shiftAllowance,
    overtimePremium,
    total: base.plus(burden).plus(shiftAllowance).plus(overtimePremium),
  };
}

// -- machine -----------------------------------------------------------------------------------------
export interface MachineRateInput {
  method: 'hourly' | 'metered' | 'hybrid';
  operatingHourly: Decimal;
  consumablesHourly: Decimal;
  energyRatePerKwh: Decimal | null;
  energyIncluded: boolean;
  toolingPerUnit: Decimal;
}
export interface MachineCost {
  operating: Decimal;
  consumables: Decimal;
  energy: Decimal | null;
  tooling: Decimal;
  total: Decimal;
  /** Why energy was not added (included in the hourly rate, or no meter data). */
  energyNote: 'included' | 'metered' | 'no_meter_data' | 'no_energy_rate';
}

/**
 * Machine operating cost of `hours` of machine time, `kwh` metered energy (null = no meter) and
 * `units` produced. Energy is added only when the rate does not already include it (rule 7).
 */
export function machineCost(
  hours: Decimal,
  kwh: Decimal | null,
  units: Decimal,
  rate: MachineRateInput,
): MachineCost {
  const operating = rate.method === 'metered' ? ZERO : hours.times(rate.operatingHourly);
  const consumables = hours.times(rate.consumablesHourly);
  const tooling = units.times(rate.toolingPerUnit);
  let energy: Decimal | null = null;
  let energyNote: MachineCost['energyNote'];
  if (rate.method === 'hourly' && rate.energyIncluded) energyNote = 'included';
  else if (rate.energyRatePerKwh === null) energyNote = 'no_energy_rate';
  else if (kwh === null) energyNote = 'no_meter_data';
  else {
    energy = kwh.times(rate.energyRatePerKwh);
    energyNote = 'metered';
  }
  return {
    operating,
    consumables,
    energy,
    tooling,
    total: operating
      .plus(consumables)
      .plus(tooling)
      .plus(energy ?? ZERO),
    energyNote,
  };
}

/**
 * Machine time attributed to each work order (rule 6): the machine's chargeable spans inside the
 * work order's active window, split equally among the work orders active at the same instant.
 * Returns milliseconds per work order id.
 */
export function attributeTime(
  chargeable: readonly Span[],
  windows: readonly { id: string; start: number; end: number }[],
): Map<string, number> {
  const out = new Map<string, number>(windows.map((w) => [w.id, 0]));
  const spans = merge(chargeable);
  const cuts = new Set<number>();
  for (const [a, b] of spans) {
    cuts.add(a);
    cuts.add(b);
  }
  for (const w of windows) {
    cuts.add(w.start);
    cuts.add(w.end);
  }
  const points = [...cuts].sort((x, y) => x - y);
  for (let k = 0; k + 1 < points.length; k += 1) {
    const a = points[k]!;
    const b = points[k + 1]!;
    if (b <= a) continue;
    const mid = a + (b - a) / 2;
    if (!spans.some(([s, e]) => s <= mid && mid < e)) continue;
    const active = windows.filter((w) => w.start <= mid && mid < w.end);
    if (active.length === 0) continue;
    const share = (b - a) / active.length;
    for (const w of active) out.set(w.id, out.get(w.id)! + share);
  }
  return out;
}

export interface EnergyReading {
  /** Previous reading of the same meter (start of the consumption interval). */
  from: number;
  to: number;
  kwh: Decimal;
}

/** Energy inside `spans`, assuming uniform consumption between two readings. Null without readings. */
export function energyWithin(
  readings: readonly EnergyReading[],
  spans: readonly Span[],
): Decimal | null {
  if (readings.length === 0) return null;
  let kwh = ZERO;
  for (const r of readings) {
    if (r.to <= r.from) {
      if (spans.some(([a, b]) => a <= r.to && r.to < b)) kwh = kwh.plus(r.kwh);
      continue;
    }
    const inside = intersect([[r.from, r.to]], spans).reduce((s, [a, b]) => s + (b - a), 0);
    if (inside > 0) kwh = kwh.plus(r.kwh.times(inside).dividedBy(r.to - r.from));
  }
  return kwh;
}

// -- material ----------------------------------------------------------------------------------------
export interface BomLineInput {
  itemId: string;
  /** Quantity per base quantity of the parent, scrap % included by the caller. */
  quantityPerUnit: Decimal;
}
export interface MaterialActual {
  itemId: string;
  quantity: Decimal;
  /** Null when part of the consumption has no ledger value. */
  cost: Decimal | null;
}
export interface MaterialVarianceRow {
  itemId: string;
  substitute: boolean;
  actualQuantity: Decimal;
  standardQuantity: Decimal | null;
  actualCost: Decimal | null;
  actualUnitCost: Decimal | null;
  standardPrice: Decimal | null;
  priceVariance: Decimal | null;
  usageVariance: Decimal | null;
}

/**
 * Price variance = (actual unit cost − standard price) × actual qty;
 * usage variance = (actual qty − standard qty for the actual output) × standard price.
 * Items consumed but not on the BOM are substitutes (their whole usage is variance).
 */
export function materialVariances(
  actuals: readonly MaterialActual[],
  bom: readonly BomLineInput[],
  goodQuantity: Decimal,
  standardPrice: (itemId: string) => Decimal | null,
): MaterialVarianceRow[] {
  const bomByItem = new Map(bom.map((l) => [l.itemId, l]));
  const ids = [...new Set([...actuals.map((a) => a.itemId), ...bom.map((b) => b.itemId)])];
  return ids.map((itemId) => {
    const a = actuals.find((x) => x.itemId === itemId);
    const line = bomByItem.get(itemId);
    const actualQuantity = a?.quantity ?? ZERO;
    const actualCost = a ? a.cost : ZERO;
    const standardQuantity = line
      ? line.quantityPerUnit.times(goodQuantity)
      : bom.length
        ? ZERO
        : null;
    const price = standardPrice(itemId);
    const actualUnitCost = div(actualCost, actualQuantity);
    return {
      itemId,
      substitute: !line && bom.length > 0,
      actualQuantity,
      standardQuantity,
      actualCost,
      actualUnitCost,
      standardPrice: price,
      priceVariance:
        actualUnitCost !== null && price !== null
          ? actualUnitCost.minus(price).times(actualQuantity)
          : null,
      usageVariance:
        standardQuantity !== null && price !== null
          ? actualQuantity.minus(standardQuantity).times(price)
          : null,
    };
  });
}

// -- quality loss --------------------------------------------------------------------------------------
/**
 * Scrap loss: the share of the order's actual cost consumed by scrapped units. It is already part
 * of the actual total (rule 9), so it is reported, never added.
 */
export function scrapLoss(
  actualTotal: Decimal | null,
  good: Decimal,
  scrap: Decimal,
): Decimal | null {
  if (actualTotal === null) return null;
  const units = good.plus(scrap);
  if (units.lte(0) || scrap.lte(0)) return ZERO;
  return actualTotal.times(scrap).dividedBy(units);
}

/** Rework estimate: rework units × standard run hours × (labor + machine hourly rate). */
export function reworkEstimate(
  reworkUnits: Decimal,
  runMinutesPerUnit: Decimal,
  hourlyRate: Decimal | null,
): Decimal | null {
  if (reworkUnits.lte(0)) return ZERO;
  if (hourlyRate === null) return null;
  return reworkUnits.times(runMinutesPerUnit).dividedBy(60).times(hourlyRate);
}

export const hours = (ms: number) => D(ms).dividedBy(3_600_000);
