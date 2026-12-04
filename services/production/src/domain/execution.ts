/**
 * Execution of one production order: the quantity model (docs/DEV_SECTIONS/B §4.5–4.8).
 *
 * Per operation, as sums of its records: processed = Σ(g+s+r), good = Σg, scrap = Σs,
 * rework = Σr. Input: first operations get the released quantity; every other operation
 * gets the minimum over its predecessors of what they passed on (good units; the whole
 * input when skipped) — a unit must pass every predecessor. Queue = input − processed.
 *
 * Everything here runs on aggregates loaded under the order's row lock, so concurrent
 * commands on one order serialise and these checks see the latest counters.
 */
import Decimal from 'decimal.js';
import type { OrderProgress } from '@mom/contracts';
import { ValidationFailed, type Violation } from '@mom/kernel';
import { type Operation, type Quantities } from './operation';
import type { ProductionOrder } from './order';
import { ACTIVE_WORK_ORDER, TERMINAL_WORK_ORDER, type WorkOrder } from './work-order';

export interface Dependency {
  predecessorId: string;
  successorId: string;
}

const ZERO = new Decimal(0);
const sum = (values: Decimal[]) => values.reduce((a, b) => a.plus(b), ZERO);

/** Topological order (Kahn), ties by sequence; null when the graph has a cycle. */
export function topologicalOrder<T extends { id: string }>(
  nodes: T[],
  edges: Dependency[],
): T[] | null {
  const incoming = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) incoming.set(e.successorId, (incoming.get(e.successorId) ?? 0) + 1);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const ready = nodes.filter((n) => incoming.get(n.id) === 0);
  const order: T[] = [];
  while (ready.length > 0) {
    const node = ready.shift()!;
    order.push(node);
    for (const e of edges) {
      if (e.predecessorId !== node.id) continue;
      const left = incoming.get(e.successorId)! - 1;
      incoming.set(e.successorId, left);
      if (left === 0) ready.push(byId.get(e.successorId)!);
    }
  }
  return order.length === nodes.length ? order : null;
}

export class Execution {
  readonly operations: Operation[];

  constructor(
    readonly order: ProductionOrder,
    operations: Operation[],
    readonly dependencies: Dependency[],
    readonly workOrders: WorkOrder[],
  ) {
    const sorted = [...operations].sort((a, b) => a.def.sequence - b.def.sequence);
    this.operations = topologicalOrder(sorted, dependencies) ?? sorted;
  }

  operation(id: string): Operation {
    const op = this.operations.find((o) => o.id === id);
    if (!op) throw new Error(`operation ${id} not in order ${this.order.id}`);
    return op;
  }

  workOrder(id: string): WorkOrder {
    const wo = this.workOrders.find((w) => w.id === id);
    if (!wo) throw new Error(`work order ${id} not in order ${this.order.id}`);
    return wo;
  }

  predecessors(op: Operation): Operation[] {
    return this.dependencies
      .filter((d) => d.successorId === op.id)
      .map((d) => this.operation(d.predecessorId));
  }

  successors(op: Operation): Operation[] {
    return this.dependencies
      .filter((d) => d.predecessorId === op.id)
      .map((d) => this.operation(d.successorId));
  }

  isFirst(op: Operation): boolean {
    return !this.dependencies.some((d) => d.successorId === op.id);
  }

  isEnd(op: Operation): boolean {
    return !this.dependencies.some((d) => d.predecessorId === op.id);
  }

  workOrdersOf(op: Operation): WorkOrder[] {
    return this.workOrders.filter((w) => w.operationId === op.id);
  }

  /** Apply a record's quantities to its operation and work order. */
  addQuantities(wo: WorkOrder, q: Quantities, now: Date): void {
    this.operation(wo.operationId).addQuantities(q, now);
    wo.addQuantities(q, now);
  }

  /**
   * Re-derive inputs, order totals and operation statuses, then complete every operation
   * whose work is done (cascading: completing one may complete its successors).
   */
  recalculate(now: Date): void {
    const released = this.order.releasedQuantity ?? ZERO;
    for (const op of this.operations) {
      const preds = this.predecessors(op);
      const input = preds.length === 0 ? released : Decimal.min(...preds.map((p) => p.output));
      op.setInput(input, now);
    }
    for (const op of this.operations) {
      op.refreshStatus(
        this.workOrdersOf(op).some((w) => w.status === 'in_progress'),
        now,
      );
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const op of this.operations) {
        if (op.isTerminal) continue;
        const wos = this.workOrdersOf(op);
        const done =
          wos.length > 0 &&
          wos.every((w) => TERMINAL_WORK_ORDER.includes(w.status)) &&
          wos.some((w) => w.status === 'completed');
        if (done && this.completionProblems(op, false).length === 0) {
          op.finish('complete', now, 'All work orders completed');
          changed = true;
        }
      }
    }
    const ends = this.operations.filter((o) => this.isEnd(o));
    this.order.setTotals(
      {
        finishedGood:
          ends.length > 0 && this.order.releasedQuantity
            ? Decimal.min(...ends.map((o) => o.output))
            : ZERO,
        scrap: sum(this.operations.map((o) => o.scrapQuantity)),
        reworkPending: sum(this.operations.map((o) => o.reworkQuantity)),
      },
      now,
    );
  }

  /** Consistency after a change: nothing processed that was not available, no negative bucket. */
  invariantProblems(): Violation[] {
    const problems: Violation[] = [];
    for (const op of this.operations) {
      const at = `operations[${op.code}]`;
      if (op.processedQuantity.gt(op.inputQuantity)) {
        problems.push({
          field: at,
          message: `Operation ${op.code} would have processed ${op.processedQuantity.toFixed()} of ${op.inputQuantity.toFixed()} available`,
          code: 'QUANTITY_EXCEEDS_AVAILABLE',
        });
      }
      if (op.reworkQuantity.isNegative()) {
        problems.push({
          field: at,
          message: `Operation ${op.code}: more rework resolved than pending`,
          code: 'REWORK_EXCEEDS_PENDING',
        });
      }
      if (op.goodQuantity.isNegative() || op.scrapQuantity.isNegative()) {
        problems.push({
          field: at,
          message: `Operation ${op.code}: negative quantity`,
          code: 'NEGATIVE_QUANTITY',
        });
      }
    }
    for (const wo of this.workOrders) {
      if (
        wo.goodQuantity.isNegative() ||
        wo.scrapQuantity.isNegative() ||
        wo.processedQuantity.isNegative()
      ) {
        problems.push({
          field: `work_orders[${wo.workOrderNumber}]`,
          message: `Work order ${wo.workOrderNumber}: negative quantity`,
          code: 'NEGATIVE_QUANTITY',
        });
      }
    }
    return problems;
  }

  /**
   * Why `op` cannot be completed (§4.8). `allowQueue`: a first operation may be closed
   * short with units still waiting (they are simply not made).
   */
  completionProblems(op: Operation, allowQueue: boolean): Violation[] {
    const problems: Violation[] = [];
    const at = `operations[${op.code}]`;
    for (const pred of this.predecessors(op)) {
      if (pred.status !== 'completed' && pred.status !== 'skipped') {
        problems.push({
          field: at,
          message: `Predecessor ${pred.code} is not completed`,
          code: 'PREDECESSOR_OPEN',
        });
      }
    }
    const active = this.workOrdersOf(op).filter((w) => ACTIVE_WORK_ORDER.includes(w.status));
    if (active.length > 0) {
      problems.push({
        field: at,
        message: `Work order ${active.map((w) => w.workOrderNumber).join(', ')} is still ${active[0]!.status}`,
        code: 'WORK_ORDER_OPEN',
      });
    }
    if (op.reworkQuantity.gt(0)) {
      problems.push({
        field: at,
        message: `${op.reworkQuantity.toFixed()} units are still in rework`,
        code: 'REWORK_PENDING',
      });
    }
    if (op.queue.gt(0) && !(allowQueue && this.isFirst(op))) {
      problems.push({
        field: at,
        message: `${op.queue.toFixed()} units are waiting at ${op.code}: process or scrap them`,
        code: 'QUEUE_NOT_EMPTY',
      });
    }
    return problems;
  }

  /** Why the order cannot be completed (§4.8). */
  orderCompletionProblems(): Violation[] {
    const problems: Violation[] = [];
    for (const op of this.operations) {
      if (op.status === 'completed' || op.status === 'skipped') continue;
      const untouchedOptional =
        !op.def.isMandatory &&
        op.processedQuantity.isZero() &&
        !this.workOrdersOf(op).some((w) => ACTIVE_WORK_ORDER.includes(w.status));
      if (!untouchedOptional) {
        problems.push({
          field: `operations[${op.code}]`,
          message: `Operation ${op.code} is ${op.status}`,
          code: 'OPERATION_OPEN',
        });
      }
    }
    return problems;
  }

  static fail(code: string, message: string, violations: Violation[]): never {
    throw new ValidationFailed(message, { code, violations });
  }

  progress(now: Date): OrderProgress {
    const order = this.order;
    const notStarted = sum(this.operations.filter((o) => this.isFirst(o)).map((o) => o.queue));
    const inProcess = sum(
      this.operations.map((o) => (this.isFirst(o) ? ZERO : o.queue).plus(o.reworkQuantity)),
    );
    const mandatory = this.operations.filter((o) => o.def.isMandatory);
    const doneMandatory = mandatory.filter(
      (o) => o.status === 'completed' || o.status === 'skipped',
    );
    const byStatus: Record<string, number> = {};
    for (const o of this.operations) byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    const pct = (a: number, b: number) =>
      b === 0 ? '0' : new Decimal(a).div(b).times(100).toDecimalPlaces(2).toFixed();
    return {
      planned_quantity: order.plannedQuantity.toFixed(),
      released_quantity: order.releasedQuantity?.toFixed() ?? null,
      finished_good_quantity: order.finishedGoodQuantity.toFixed(),
      scrap_quantity: order.scrapQuantity.toFixed(),
      rework_pending_quantity: order.reworkPendingQuantity.toFixed(),
      not_started_quantity: notStarted.toFixed(),
      in_process_quantity: inProcess.toFixed(),
      remaining_quantity: Decimal.max(
        0,
        order.plannedQuantity.minus(order.finishedGoodQuantity),
      ).toFixed(),
      quantity_progress_pct: order.quantityProgressPct,
      mandatory_operations: mandatory.length,
      completed_mandatory_operations: doneMandatory.length,
      operation_progress_pct: pct(doneMandatory.length, mandatory.length),
      operations_by_status: byStatus,
      is_delayed: order.isDelayed(now),
    };
  }
}
