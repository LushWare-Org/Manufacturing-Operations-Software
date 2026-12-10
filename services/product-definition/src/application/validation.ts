/**
 * BOM and routing validation that needs other data (docs/DEV_SECTIONS/B §4.1, W2):
 * items (manufacturable, not obsolete, units), cycles across BOMs, plants, work
 * centers and workstations. Run on every line change (failing fast) and in full on
 * submit / approve / activate and `GET …/validate`.
 */
import type { BomLineInput, RoutingOperationInput } from '@mom/contracts';
import Decimal from 'decimal.js';
import {
  NotFound,
  ValidationFailed,
  resolveFactor,
  toBase,
  type UomConversionRow,
  type Violation,
} from '@mom/kernel';
import type { z } from 'zod';
import type { Bom, BomLineData, BomLineState, Converted } from '../domain/bom';
import type { Routing, RoutingOperationData, RoutingOperationState } from '../domain/routing';
import { type ReferenceRepository, type ItemFacts } from '../infrastructure/reference.repository';

type LineInput = z.output<typeof BomLineInput>;
type OperationInput = z.output<typeof RoutingOperationInput>;

export function fail(code: string, message: string, violations: Violation[]): never {
  throw new ValidationFailed(message, { code, violations });
}

/** A BOM/routing can only be defined for an item made in-house that is still in use. */
export function manufacturableProblems(
  item: ItemFacts | undefined,
  field = 'item_id',
): Violation[] {
  if (!item) return [{ field, message: 'Item not found', code: 'ITEM_NOT_FOUND' }];
  const problems: Violation[] = [];
  if (item.procurement === 'buy') {
    problems.push({
      field,
      message: `Item ${item.code} is purchased (procurement = buy), not manufactured`,
      code: 'ITEM_NOT_MANUFACTURABLE',
    });
  }
  if (item.status === 'obsolete') {
    problems.push({ field, message: `Item ${item.code} is obsolete`, code: 'ITEM_OBSOLETE' });
  }
  return problems;
}

export async function requireManufacturable(
  ref: ReferenceRepository,
  itemId: string,
): Promise<ItemFacts> {
  const item = (await ref.items([itemId])).get(itemId);
  if (!item) throw new NotFound(`Item ${itemId} not found`, { code: 'ITEM_NOT_FOUND' });
  const problems = manufacturableProblems(item);
  if (problems.length > 0) fail(problems[0]!.code, problems[0]!.message, problems);
  return item;
}

export async function requireSite(
  ref: ReferenceRepository,
  siteId: string | null | undefined,
): Promise<void> {
  if (!siteId) return;
  const site = await ref.site(siteId);
  if (!site) throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
  if (site.status !== 'active') {
    fail('SITE_INACTIVE', 'The plant is inactive', [
      { field: 'site_id', message: 'The plant is inactive', code: 'INACTIVE' },
    ]);
  }
}

// -- BOM ---------------------------------------------------------------------------------------

/** Contract line → domain line, defaulting units to the component's base unit. */
export async function resolveLines(
  ref: ReferenceRepository,
  inputs: LineInput[],
): Promise<BomLineData[]> {
  const ids = inputs.flatMap((l) => [l.component_item_id, ...l.alternatives.map((a) => a.item_id)]);
  const items = await ref.items(ids);
  const unitOf = (id: string) => items.get(id)?.baseUom ?? '?';
  return inputs.map((l) => ({
    componentItemId: l.component_item_id,
    quantity: l.quantity,
    uom: l.uom ?? unitOf(l.component_item_id),
    scrapPercentage: l.scrap_percentage,
    isOptional: l.is_optional,
    consumeAtOperation: l.consume_at_operation ?? null,
    issueMethod: l.issue_method,
    notes: l.notes ?? null,
    lineNo: l.line_no ?? null,
    alternatives: l.alternatives.map((a) => ({
      itemId: a.item_id,
      quantity: a.quantity,
      uom: a.uom ?? unitOf(a.item_id),
      priority: a.priority,
      notes: a.notes ?? null,
    })),
  }));
}

export async function resolveAlternatives(
  ref: ReferenceRepository,
  alternatives: AlternativeInputs,
): Promise<BomLineData['alternatives']> {
  const items = await ref.items(alternatives.map((a) => a.item_id));
  return alternatives.map((a) => ({
    itemId: a.item_id,
    quantity: a.quantity,
    uom: a.uom ?? items.get(a.item_id)?.baseUom ?? '?',
    priority: a.priority,
    notes: a.notes ?? null,
  }));
}
type AlternativeInputs = LineInput['alternatives'];

/** The component and each alternative of a line, with the quantity entered for it. */
const usesOf = (line: BomLineState): [string, Converted][] => [
  [line.componentItemId, line],
  ...line.alternatives.map((a): [string, Converted] => [a.itemId, a]),
];

/** 12 decimals, as numeric(24,12) stores a factor. */
const factorText = (factor: Decimal) => factor.toDecimalPlaces(12).toFixed();

/**
 * Fix the factor of each changed line and alternative to its item's base unit, from inventory's
 * unit catalog (projected). A unit without a conversion keeps factor 1 and is reported by
 * `bomLineProblems`; a converted quantity the six stored decimals cannot hold is refused.
 */
export async function applyConversions(
  ref: ReferenceRepository,
  lines: BomLineState[],
): Promise<Violation[]> {
  const ids = lines.flatMap((l) => usesOf(l).map(([id]) => id));
  const items = await ref.items(ids);
  const conversions = await ref.conversions(ids);
  const problems: Violation[] = [];
  for (const line of lines) {
    for (const [itemId, use] of usesOf(line)) {
      const base = items.get(itemId)?.baseUom;
      if (!base) continue;
      const factor = resolveFactor(conversions, itemId, use.uom, base);
      use.baseUom = factor ? base : use.uom;
      use.conversionFactor = factor ? factorText(factor) : '1';
      if (!factor) continue;
      try {
        toBase(use.quantity, use.conversionFactor);
      } catch (error) {
        if (!(error instanceof ValidationFailed)) throw error;
        problems.push({
          field: `lines[${line.lineNo}]`,
          message: error.message,
          code: 'QUANTITY_PRECISION',
        });
      }
    }
  }
  return problems;
}

/** A unit the item cannot be converted from, or a conversion changed since the line was saved. */
function unitProblem(
  item: { code: string; baseUom: string },
  use: Converted,
  conversions: UomConversionRow[],
  itemId: string,
  at: string,
): Violation | null {
  if (use.uom === item.baseUom) return null;
  const factor = resolveFactor(conversions, itemId, use.uom, item.baseUom);
  if (!factor) {
    return {
      field: at,
      message: `No conversion from ${use.uom} to ${item.code}'s base unit ${item.baseUom}: define one in Inventory → Settings → Conversions`,
      code: 'COMPONENT_UOM_MISMATCH',
    };
  }
  if (use.baseUom !== item.baseUom || !new Decimal(use.conversionFactor).eq(factorText(factor))) {
    return {
      field: at,
      message: `The conversion ${use.uom} → ${item.baseUom} for ${item.code} is now ${factorText(factor)}, not ${use.conversionFactor} as when the line was saved: save the line again`,
      code: 'CONVERSION_CHANGED',
    };
  }
  return null;
}

/** Item, unit and cycle problems of the given lines (default: all lines of the BOM). */
export async function bomLineProblems(
  ref: ReferenceRepository,
  bom: Bom,
  lines: BomLineState[] = bom.lines,
): Promise<Violation[]> {
  const items = await ref.items(bom.referencedItemIds());
  const conversions = await ref.conversions(bom.referencedItemIds());
  const problems: Violation[] = [];
  for (const line of lines) {
    const at = `lines[${line.lineNo}]`;
    for (const [itemId, use] of usesOf(line)) {
      const item = items.get(itemId);
      if (!item) {
        problems.push({ field: at, message: `Item ${itemId} not found`, code: 'ITEM_NOT_FOUND' });
        continue;
      }
      if (item.status === 'obsolete') {
        problems.push({
          field: at,
          message: `Component ${item.code} is obsolete`,
          code: 'COMPONENT_OBSOLETE',
        });
      }
      const unit = unitProblem(item, use, conversions, itemId, at);
      if (unit) problems.push(unit);
      const path = await ref.pathToParent(itemId, bom.itemId, bom.id);
      if (path) {
        const codes = [bom.itemId, ...path].map((id) => items.get(id)?.code ?? id);
        problems.push({
          field: at,
          message: `Circular BOM: ${codes.join(' → ')}`,
          code: 'BOM_CYCLE',
        });
      }
    }
  }
  return problems;
}

/** Everything that must hold before review / approval / activation. */
export async function bomProblems(ref: ReferenceRepository, bom: Bom): Promise<Violation[]> {
  const parent = (await ref.items([bom.itemId])).get(bom.itemId);
  return [
    ...manufacturableProblems(parent),
    ...bom.structureProblems(),
    ...(await bomLineProblems(ref, bom)),
  ];
}

/** Line changes: lock the organization's BOM structure, then check the changed lines. */
export async function checkBomLines(
  ref: ReferenceRepository,
  bom: Bom,
  lines: BomLineState[],
): Promise<void> {
  await ref.lockBomStructure(bom.tenantId);
  const problems = [
    ...(await applyConversions(ref, lines)),
    ...(await bomLineProblems(ref, bom, lines)),
  ];
  if (problems.length > 0) {
    const code = problems.some((p) => p.code === 'BOM_CYCLE') ? 'BOM_CYCLE' : problems[0]!.code;
    fail(code, problems[0]!.message, problems);
  }
}

// -- routing -----------------------------------------------------------------------------------

export function operationData(input: OperationInput): RoutingOperationData {
  return {
    operationCode: input.operation_code,
    sequence: input.sequence,
    name: input.name,
    description: input.description ?? null,
    instructions: input.instructions ?? null,
    workCenterId: input.work_center_id,
    workstationId: input.workstation_id ?? null,
    setupMinutes: input.setup_minutes,
    runMinutesPerUnit: input.run_minutes_per_unit,
    isMandatory: input.is_mandatory,
    documentId: input.document_id ?? null,
  };
}

/** Work center / workstation problems of the given operations. */
export async function operationProblems(
  ref: ReferenceRepository,
  routing: Routing,
  operations: RoutingOperationState[] = routing.operations,
): Promise<Violation[]> {
  const centers = await ref.workCenters(operations.map((o) => o.workCenterId));
  const stations = await ref.workstations(
    operations.flatMap((o) => (o.workstationId ? [o.workstationId] : [])),
  );
  const problems: Violation[] = [];
  for (const op of operations) {
    const at = `operations[${op.operationCode}]`;
    const wc = centers.get(op.workCenterId);
    if (!wc) {
      problems.push({ field: at, message: 'Work center not found', code: 'WORK_CENTER_NOT_FOUND' });
      continue;
    }
    if (wc.status !== 'active') {
      problems.push({
        field: at,
        message: `Work center ${wc.code} is inactive`,
        code: 'WORK_CENTER_INACTIVE',
      });
    }
    if (routing.siteId && wc.siteId !== routing.siteId) {
      problems.push({
        field: at,
        message: `Work center ${wc.code} is in another plant`,
        code: 'WRONG_PLANT',
      });
    }
    if (op.workstationId) {
      const ws = stations.get(op.workstationId);
      if (!ws) {
        problems.push({
          field: at,
          message: 'Workstation not found',
          code: 'WORKSTATION_NOT_FOUND',
        });
      } else {
        if (ws.workCenterId !== op.workCenterId) {
          problems.push({
            field: at,
            message: `Workstation ${ws.code} does not belong to work center ${wc.code}`,
            code: 'WORKSTATION_WRONG_WORK_CENTER',
          });
        }
        if (ws.status !== 'active') {
          problems.push({
            field: at,
            message: `Workstation ${ws.code} is ${ws.status}`,
            code: 'WORKSTATION_INACTIVE',
          });
        }
      }
    }
  }
  return problems;
}

export async function checkOperations(
  ref: ReferenceRepository,
  routing: Routing,
  operations: RoutingOperationState[],
): Promise<void> {
  const problems = await operationProblems(ref, routing, operations);
  if (problems.length > 0) {
    const notFound = problems.find((p) => p.code.endsWith('_NOT_FOUND'));
    if (notFound) throw new NotFound(notFound.message, { code: notFound.code });
    fail(problems[0]!.code, problems[0]!.message, problems);
  }
}

export async function routingProblems(
  ref: ReferenceRepository,
  routing: Routing,
): Promise<Violation[]> {
  const parent = (await ref.items([routing.itemId])).get(routing.itemId);
  return [
    ...manufacturableProblems(parent),
    ...routing.structureProblems(),
    ...(await operationProblems(ref, routing)),
  ];
}
