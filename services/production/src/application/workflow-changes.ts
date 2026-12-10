/**
 * Execution of approved production change requests (docs/DEV_SECTIONS/J §8.2, §13.2).
 *
 * Workflow approves a change; production executes it. Workflow publishes
 * `mom.workflow.production_change.execution_requested.v1` for the automatic categories
 * (quantity, schedule, dates, priority, cancellation, and since §13.2 bom, routing — draft
 * orders, revision checked like an order edit — and machine: work orders moved to another
 * workstation of their operation's work center). This handler applies the change
 * through the order's own domain rules and answers with
 * `mom.production.production_order.change_executed.v1`, or `…change_execution_failed.v1`
 * with the rule's error code. Production never trusts the request blindly: a quantity
 * change on a confirmed order, a cancellation of an order with recorded production and the
 * like fail here exactly as they would through the API.
 *
 * The change is applied inside a savepoint: when a rule refuses it, nothing of it stays and
 * only the failure event is written. Proposed values are absolute, so a retried attempt of
 * a change that already went through applies nothing new and reports success again.
 */
import {
  ChangeExecutionRequestedData,
  PRODUCTION_EVENTS,
  type CloudEvent,
  type ProductionChangeResultData,
} from '@mom/contracts';
import { DomainError, toJson, uuid7 } from '@mom/kernel';
import {
  appendAggregates,
  appendToOutbox,
  wrapEvent,
  type Actor,
  type Database,
  type Tx,
} from '@mom/service-kit';
import { ORDER_LIFECYCLE, type ChangeSet } from '../domain/order';
import {
  OrderRepository,
  RecordRepository,
  ReferenceRepository,
  SnapshotRepository,
  WorkOrderRepository,
} from '../infrastructure/repositories';
import { loadExecution } from './common';
import { chosen } from './orders';

const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';
const WORKFLOW_ACTOR: Actor = {
  type: 'system',
  id: SYSTEM_USER,
  name: 'workflow-change',
  onbehalfof: null,
};

class ChangeRefused extends DomainError {
  static override readonly code = 'CHANGE_REFUSED';
}

export async function executeWorkflowChange(
  event: CloudEvent,
  tx: Tx,
  db: Database,
): Promise<void> {
  const parsed = ChangeExecutionRequestedData.safeParse(event.data);
  if (!parsed.success) return; // Not a request this version understands.
  const request = parsed.data;
  const now = new Date();
  const actor: Actor = { ...WORKFLOW_ACTOR, onbehalfof: request.requested_by };
  const options = {
    tenantId: event.tenantid,
    actor,
    actorId: request.requested_by,
    correlationId: event.correlationid ?? undefined,
  };

  let orderNumber = request.order_number;
  let applied: ChangeSet | null = null;
  let error: { code: string; message: string } | null = null;
  try {
    await tx.transaction(async (sp) => {
      const exec = await loadExecution(sp, request.production_order_id);
      orderNumber = exec.order.orderNumber;
      if (exec.order.siteId !== request.site_id) {
        throw new ChangeRefused('The order belongs to another plant', { code: 'SITE_MISMATCH' });
      }
      const changes = await applyChange(sp, exec, request, now);
      applied = changes;
      if (Object.keys(changes).length === 0) return; // Already in the proposed state.
      await new OrderRepository(sp).save(exec.order);
      const snapshots = new SnapshotRepository(sp);
      for (const op of exec.operations) await snapshots.saveOperation(op);
      const workOrders = new WorkOrderRepository(sp);
      for (const wo of exec.workOrders) await workOrders.save(wo);
      const changed = [exec.order, ...exec.operations, ...exec.workOrders];
      await appendAggregates(sp, db.platform, changed, options, now);
    });
  } catch (err) {
    if (!(err instanceof DomainError)) throw err; // Infrastructure failure: the consumer retries.
    error = { code: err.code, message: err.message };
    applied = null;
  }

  const data: ProductionChangeResultData = {
    change_request_id: request.change_request_id,
    order_id: request.production_order_id,
    order_number: orderNumber,
    site_id: request.site_id,
    change_category: request.change_category,
    attempt: request.attempt,
    applied,
    error_code: error?.code ?? null,
    error_message: error?.message ?? null,
  };
  const commandId = uuid7();
  const envelope = wrapEvent(
    {
      type: error
        ? PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED
        : PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
      aggregateType: 'ProductionOrder',
      aggregateId: request.production_order_id,
      aggregateVersion: 0,
      occurredAt: now,
      data: toJson(data),
      siteId: request.site_id,
    },
    {
      tenantId: event.tenantid,
      commandId,
      correlationId: event.correlationid ?? commandId,
      actor,
    },
  );
  await appendToOutbox(tx, db.platform, [envelope], now);
}

type Execution = Awaited<ReturnType<typeof loadExecution>>;

async function applyChange(
  tx: Tx,
  exec: Execution,
  request: ChangeExecutionRequestedData,
  now: Date,
): Promise<ChangeSet> {
  const { order } = exec;
  const values = request.proposed_values;
  const actorId = request.requested_by;
  const reason = `${request.change_number}: ${request.reason}`;
  switch (request.change_category) {
    case 'cancellation': {
      if (order.status === 'cancelled') return {};
      ORDER_LIFECYCLE.target(order.status, 'cancel');
      if ((await new RecordRepository(tx).countForOrder(order.id)) > 0) {
        throw new ChangeRefused('Production was recorded on this order; complete it instead', {
          code: 'ORDER_HAS_RECORDS',
        });
      }
      const from = order.status;
      order.apply('cancel', now, actorId, reason);
      for (const wo of exec.workOrders) if (wo.isOpen) wo.apply('cancel', now, actorId, reason);
      for (const op of exec.operations) if (!op.isTerminal) op.finish('cancel', now, reason);
      return { status: { from, to: order.status } };
    }
    case 'quantity':
    case 'schedule':
    case 'dates':
    case 'priority': {
      const input: Parameters<typeof order.update>[0] = {};
      if (values.planned_quantity !== undefined) input.plannedQuantity = values.planned_quantity;
      if (values.planned_start_at !== undefined)
        input.plannedStartAt = values.planned_start_at ? new Date(values.planned_start_at) : null;
      if (values.planned_end_at !== undefined)
        input.plannedEndAt = values.planned_end_at ? new Date(values.planned_end_at) : null;
      if (values.priority !== undefined) input.priority = values.priority;
      if (Object.keys(input).length === 0) {
        throw new ChangeRefused('The change proposes no values production can apply', {
          code: 'NO_CHANGE',
        });
      }
      return order.update(input, now, actorId);
    }
    case 'bom':
    case 'routing': {
      const kind = request.change_category;
      const id = kind === 'bom' ? values.bom_id : values.routing_id;
      if (!id) {
        throw new ChangeRefused(`The change names no ${kind} revision`, { code: 'NO_CHANGE' });
      }
      const pick = await chosen(new ReferenceRepository(tx), kind, id, order);
      return order.update(kind === 'bom' ? { bom: pick } : { routing: pick }, now, actorId);
    }
    case 'machine': {
      const list = values.assignments ?? [];
      if (list.length === 0) {
        throw new ChangeRefused('The change moves no work order', { code: 'NO_CHANGE' });
      }
      const stations = await new ReferenceRepository(tx).workstations(
        list.map((a) => a.workstation_id),
      );
      const changes: ChangeSet = {};
      for (const a of list) {
        const wo = exec.workOrders.find((w) => w.id === a.work_order_id);
        if (!wo) {
          throw new ChangeRefused('A work order of the change does not belong to this order', {
            code: 'WORK_ORDER_NOT_FOUND',
            details: { work_order_id: a.work_order_id },
          });
        }
        const op = exec.operations.find((o) => o.id === wo.operationId);
        const ws = stations.get(a.workstation_id);
        if (!ws) {
          throw new ChangeRefused('Workstation not found', { code: 'WORKSTATION_NOT_FOUND' });
        }
        if (op && ws.workCenterId !== op.def.workCenterId) {
          throw new ChangeRefused(
            `Workstation ${ws.code} does not belong to the work center of ${op.code}`,
            { code: 'WORKSTATION_WRONG_WORK_CENTER' },
          );
        }
        if (ws.status !== 'active') {
          throw new ChangeRefused(`Workstation ${ws.code} is ${ws.status}`, {
            code: 'WORKSTATION_UNAVAILABLE',
          });
        }
        const c = wo.update({ workstationId: a.workstation_id }, now, actorId);
        if (c.workstation_id)
          changes[`work_orders.${wo.workOrderNumber}.workstation_id`] = c.workstation_id;
      }
      return changes;
    }
    default:
      throw new ChangeRefused(
        `Production does not execute ${request.change_category} changes automatically`,
        { code: 'MANUAL_EXECUTION_REQUIRED' },
      );
  }
}
