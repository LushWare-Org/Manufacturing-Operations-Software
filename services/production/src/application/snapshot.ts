/**
 * The confirm snapshot (docs/DEV_SECTIONS/B §3.5, §4.2–4.3): validates the order's BOM
 * and routing revisions against the local projections and copies them into the order.
 *
 * - Operations: in sequence order, planned duration = setup + run per unit × quantity.
 * - Dependencies: the routing's graph in force (sequential routings arrive as a chain).
 * - Materials: single level; phantom BOMs are expanded in place (with their path).
 *   quantity_per = line quantity ÷ base quantity (× the phantom parent's factor);
 *   required = quantity_per × planned quantity × (1 + scrap % / 100).
 */
import Decimal from 'decimal.js';
import type { BomStateLine } from '@mom/contracts';
import { uuid7, type Violation } from '@mom/kernel';
import { topologicalOrder } from '../domain/execution';
import { Operation } from '../domain/operation';
import type { ProductionOrder } from '../domain/order';
import {
  type ReferenceRepository,
  type BomRef,
  type MaterialRow,
  type RoutingRef,
} from '../infrastructure/repositories';

const RELEASED = ['approved', 'active'];
const MAX_PHANTOM_DEPTH = 10;

export const dayOf = (order: ProductionOrder, now: Date) =>
  (order.plannedStartAt ?? now).toISOString().slice(0, 10);

function effectiveOn(
  ref: { effectiveFrom: string | null; effectiveTo: string | null },
  day: string,
): boolean {
  return (
    (!ref.effectiveFrom || ref.effectiveFrom <= day) && (!ref.effectiveTo || ref.effectiveTo >= day)
  );
}

/** Problems of a chosen revision for this order (also used at create/update). */
export function definitionProblems(
  kind: 'bom' | 'routing',
  ref: BomRef | RoutingRef | null,
  order: { itemId: string; siteId: string },
  day: string | null,
): Violation[] {
  const field = `${kind}_id`;
  if (!ref) {
    return [
      {
        field,
        message: `The ${kind.toUpperCase()} revision is not available here yet`,
        code: 'DEFINITION_NOT_AVAILABLE',
      },
    ];
  }
  const problems: Violation[] = [];
  if (!RELEASED.includes(ref.status)) {
    problems.push({
      field,
      message: `The ${kind} revision is ${ref.status}, not approved/active`,
      code: 'DEFINITION_NOT_AVAILABLE',
    });
  }
  if (ref.itemId !== order.itemId) {
    problems.push({
      field,
      message: `The ${kind} is for another item`,
      code: 'DEFINITION_MISMATCH',
    });
  }
  if (ref.siteId && ref.siteId !== order.siteId) {
    problems.push({
      field,
      message: `The ${kind} is for another plant`,
      code: 'DEFINITION_MISMATCH',
    });
  }
  if (day && !effectiveOn(ref, day)) {
    problems.push({
      field,
      message: `The ${kind} revision is not effective on ${day}`,
      code: 'DEFINITION_NOT_AVAILABLE',
    });
  }
  return problems;
}

export interface Snapshot {
  operations: Operation[];
  dependencies: { predecessorId: string; successorId: string }[];
  materials: Omit<MaterialRow, 'tenantId' | 'siteId' | 'orderId'>[];
}

export async function buildSnapshot(
  refs: ReferenceRepository,
  order: ProductionOrder,
  now: Date,
): Promise<{ snapshot: Snapshot; problems: Violation[] }> {
  const day = dayOf(order, now);
  const bom = order.bomId ? await refs.bom(order.bomId) : null;
  const routing = order.routingId ? await refs.routing(order.routingId) : null;
  const problems: Violation[] = [
    ...(order.bomId
      ? definitionProblems('bom', bom, order, day)
      : [
          {
            field: 'bom_id',
            message: 'A BOM revision is required to confirm',
            code: 'DEFINITION_NOT_AVAILABLE',
          },
        ]),
    ...(order.routingId
      ? definitionProblems('routing', routing, order, day)
      : [
          {
            field: 'routing_id',
            message: 'A routing revision is required to confirm',
            code: 'DEFINITION_NOT_AVAILABLE',
          },
        ]),
  ];
  const empty: Snapshot = { operations: [], dependencies: [], materials: [] };
  if (!bom || !routing || problems.length > 0) return { snapshot: empty, problems };

  // -- operations ----------------------------------------------------------------------------
  if (routing.operations.length === 0) {
    problems.push({
      field: 'routing_id',
      message: 'The routing has no operations',
      code: 'ROUTING_INVALID',
    });
  }
  const centers = await refs.workCenters(routing.operations.map((o) => o.work_center_id));
  const stations = await refs.workstations(
    routing.operations.flatMap((o) => (o.workstation_id ? [o.workstation_id] : [])),
  );
  const ids = new Map<string, string>();
  const operations = routing.operations.map((o) => {
    const wc = centers.get(o.work_center_id);
    const at = `operations[${o.operation_code}]`;
    if (!wc)
      problems.push({
        field: at,
        message: 'Work center not available here yet',
        code: 'WORK_CENTER_NOT_FOUND',
      });
    else if (wc.siteId !== order.siteId) {
      problems.push({
        field: at,
        message: `Work center ${wc.code} is in another plant`,
        code: 'WRONG_PLANT',
      });
    } else if (wc.status !== 'active') {
      problems.push({
        field: at,
        message: `Work center ${wc.code} is inactive`,
        code: 'WORK_CENTER_INACTIVE',
      });
    }
    // A default workstation that is no longer usable is dropped; one is assigned at planning.
    const ws = o.workstation_id ? stations.get(o.workstation_id) : undefined;
    const workstationId =
      ws && ws.status === 'active' && ws.workCenterId === o.work_center_id ? ws.id : null;
    const op = Operation.snapshot({
      tenantId: order.tenantId,
      siteId: order.siteId,
      orderId: order.id,
      now,
      definition: {
        sourceOperationId: o.id,
        operationCode: o.operation_code,
        sequence: o.sequence,
        name: o.name,
        description: o.description,
        instructions: o.instructions,
        documentId: o.document_id,
        workCenterId: o.work_center_id,
        workstationId,
        setupMinutes: new Decimal(o.setup_minutes).toFixed(),
        runMinutesPerUnit: new Decimal(o.run_minutes_per_unit).toFixed(),
        plannedDurationMinutes: new Decimal(o.setup_minutes)
          .plus(new Decimal(o.run_minutes_per_unit).times(order.plannedQuantity))
          .toDecimalPlaces(4)
          .toFixed(),
        isMandatory: o.is_mandatory,
      },
    });
    ids.set(o.id, op.id);
    return op;
  });
  const dependencies = routing.dependencies
    .filter((e) => ids.has(e.predecessor_id) && ids.has(e.successor_id))
    .map((e) => ({
      predecessorId: ids.get(e.predecessor_id)!,
      successorId: ids.get(e.successor_id)!,
    }));
  if (operations.length > 0 && !topologicalOrder(operations, dependencies)) {
    problems.push({
      field: 'routing_id',
      message: 'The routing dependencies form a cycle',
      code: 'ROUTING_INVALID',
    });
  }
  const byCode = new Map(operations.map((o) => [o.code, o.id]));

  // -- materials -----------------------------------------------------------------------------
  const materials: Snapshot['materials'] = [];
  const expand = async (source: BomRef, factor: Decimal, path: string[], depth: number) => {
    const lines: BomStateLine[] = [...source.lines].sort((a, b) => a.line_no - b.line_no);
    const items = await refs.items(
      lines.flatMap((l) => [l.component_item_id, ...l.alternatives.map((a) => a.item_id)]),
    );
    for (const line of lines) {
      const item = items.get(line.component_item_id);
      const at = `materials[${source.bomNumber}/${line.line_no}]`;
      if (!item) {
        problems.push({
          field: at,
          message: 'Component not available here yet',
          code: 'DEFINITION_NOT_AVAILABLE',
        });
        continue;
      }
      if (item.status === 'obsolete') {
        problems.push({
          field: at,
          message: `Component ${item.code} is obsolete`,
          code: 'COMPONENT_OBSOLETE',
        });
      }
      const quantityPer = new Decimal(line.quantity).div(source.baseQuantity).times(factor);
      const phantom = await refs.effectiveBom(item.id, order.siteId, day, 'phantom');
      if (phantom && !path.includes(item.code)) {
        if (depth >= MAX_PHANTOM_DEPTH) {
          problems.push({ field: at, message: 'Phantom BOMs nested too deep', code: 'BOM_CYCLE' });
          continue;
        }
        const scrapFactor = new Decimal(1).plus(new Decimal(line.scrap_percentage).div(100));
        await expand(phantom, quantityPer.times(scrapFactor), [...path, item.code], depth + 1);
        continue;
      }
      const scrap = new Decimal(line.scrap_percentage);
      materials.push({
        id: uuid7(),
        lineNo: (materials.length + 1) * 10,
        itemId: item.id,
        itemCode: item.code,
        itemName: item.name,
        uom: line.uom,
        quantityPer: quantityPer.toDecimalPlaces(6, Decimal.ROUND_UP).toFixed(),
        scrapPercentage: scrap.toFixed(),
        requiredQuantity: quantityPer
          .times(order.plannedQuantity)
          .times(new Decimal(1).plus(scrap.div(100)))
          .toDecimalPlaces(6, Decimal.ROUND_UP)
          .toFixed(),
        isOptional: line.is_optional,
        consumeAtOperationId: line.consume_at_operation
          ? (byCode.get(line.consume_at_operation) ?? null)
          : null,
        consumeAtOperationCode: line.consume_at_operation,
        issueMethod: line.issue_method,
        procurement: item.procurement === 'buy' ? 'buy' : 'make',
        phantomPath: path,
        alternatives: line.alternatives.map((a) => ({
          item_id: a.item_id,
          quantity_per: new Decimal(a.quantity)
            .div(source.baseQuantity)
            .times(factor)
            .toDecimalPlaces(6, Decimal.ROUND_UP)
            .toFixed(),
          uom: a.uom,
          priority: a.priority,
        })),
        sourceBomId: source.id,
        sourceBomItemId: line.id,
      });
    }
  };
  await expand(bom, new Decimal(1), [], 0);
  if (materials.length === 0) {
    problems.push({
      field: 'bom_id',
      message: 'The BOM has no material lines',
      code: 'BOM_INVALID',
    });
  }
  return { snapshot: { operations, dependencies, materials }, problems };
}
