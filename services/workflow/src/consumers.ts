/**
 * Event consumers of workflow-service (plan §8.2).
 *
 * Consumed:
 *   organization site.state                     → site_ref (and the organization's defaults)
 *   organization member.access_changed          → member directory and role assignments
 *   production production_order.state           → production_order_ref (change requests)
 *   production production_order.change_*        → change request execution results
 *   <module> workflow_request.submitted/…       → approval requests from modules (integration)
 *   maintenance / quality / planning / inventory / procurement events → operational exceptions
 *
 * Handlers are idempotent: projections are version-guarded upserts, requests dedupe by source
 * key, exceptions by dedupe key, execution results by attempt.
 */
import {
  INVENTORY_EVENTS,
  INVENTORY_TOPICS,
  MAINTENANCE_EVENTS,
  MAINTENANCE_TOPICS,
  ORGANIZATION_EVENTS,
  ORGANIZATION_TOPICS,
  PLANNING_EVENTS,
  PLANNING_TOPICS,
  PROCUREMENT_EVENTS,
  PROCUREMENT_TOPICS,
  PRODUCTION_EVENTS,
  PRODUCTION_TOPICS,
  ProductionOrderStateData,
  QUALITY_EVENTS,
  QUALITY_TOPICS,
  SiteStateData,
  WORKFLOW_SUBMISSION_MODULES,
  workflowSubmissionEvent,
  workflowSubmissionTopic,
  type CloudEvent,
} from '@mom/contracts';
import {
  EventConsumer,
  referenceHandler,
  upsertReference,
  type Database,
  type EventConsumerOptions,
  type EventHandler,
  type Tx,
} from '@mom/service-kit';
import { onProductionResult } from './application/changes';
import { ensureDefaults } from './application/defaults';
import { onAccessChanged } from './application/directory';
import { OutboxSink, systemEnv, type Env } from './application/events';
import { onModuleException } from './application/exception-sources';
import { onExecutionReport, onSubmission, onWithdrawal } from './application/integration';
import { productionOrderRefTable, siteRefTable } from './infrastructure/tables';

export const REFERENCE_DATA_CONSUMER = 'workflow.reference-data';
export const EXECUTION_CONSUMER = 'workflow.executions';
export const INTEGRATION_CONSUMER = 'workflow.integration';
export const EXCEPTION_CONSUMER = 'workflow.exceptions';

const dateOrNull = (v: string | null | undefined) => (v ? new Date(v) : null);

/** Runs `fn` with a system environment and flushes the events it records through the outbox. */
export function withOutbox(
  db: Database,
  fn: (env: Env, event: CloudEvent) => Promise<unknown>,
): EventHandler {
  return async (event: CloudEvent, tx: Tx) => {
    const now = new Date();
    const outbox = new OutboxSink();
    await fn(systemEnv(tx, event.tenantid, now, outbox.sink), event);
    await outbox.flush(
      tx,
      db,
      { tenantId: event.tenantid, correlationId: event.correlationid },
      now,
    );
  };
}

const siteProjection = referenceHandler(siteRefTable, (data) => {
  const s = SiteStateData.parse(data);
  return { code: s.code, name: s.name, timeZone: s.time_zone, status: s.status };
});

export const siteRefHandler: EventHandler = async (event, tx) => {
  await siteProjection(event, tx);
  await ensureDefaults(tx, event.tenantid, new Date());
};

export const memberAccessHandler: EventHandler = (event, tx) => onAccessChanged(tx, event);

export const orderRefHandler: EventHandler = (event, tx) =>
  upsertReference(tx, productionOrderRefTable, event, (data) => {
    const o = ProductionOrderStateData.parse(data);
    return {
      siteId: o.site_id,
      orderNumber: o.order_number,
      itemId: o.item_id,
      uom: o.uom,
      status: o.status,
      plannedQuantity: o.planned_quantity,
      plannedStartAt: dateOrNull(o.planned_start_at),
      plannedEndAt: dateOrNull(o.planned_end_at),
    };
  });

export const changeResultHandler = (db: Database) => withOutbox(db, onProductionResult);
export const submissionHandler = (db: Database) => withOutbox(db, onSubmission);
export const withdrawalHandler = (db: Database) => withOutbox(db, onWithdrawal);
export const executionReportHandler = (db: Database) => withOutbox(db, onExecutionReport);
export const moduleExceptionHandler = (db: Database) => withOutbox(db, onModuleException);

export function buildConsumers(db: Database, options: EventConsumerOptions): EventConsumer[] {
  const integration = new EventConsumer(db, INTEGRATION_CONSUMER, options);
  for (const module of WORKFLOW_SUBMISSION_MODULES) {
    const topic = workflowSubmissionTopic(module);
    integration
      .on(topic, workflowSubmissionEvent(module, 'submitted'), submissionHandler(db))
      .on(topic, workflowSubmissionEvent(module, 'withdrawn'), withdrawalHandler(db))
      .on(topic, workflowSubmissionEvent(module, 'executed'), executionReportHandler(db));
  }
  const exceptions = moduleExceptionHandler(db);
  return [
    new EventConsumer(db, REFERENCE_DATA_CONSUMER, options)
      .on(ORGANIZATION_TOPICS.SITE_STATE, ORGANIZATION_EVENTS.SITE_STATE, siteRefHandler)
      .on(
        ORGANIZATION_TOPICS.MEMBER_EVENTS,
        ORGANIZATION_EVENTS.MEMBER_ACCESS_CHANGED,
        memberAccessHandler,
      )
      .on(PRODUCTION_TOPICS.ORDER_STATE, PRODUCTION_EVENTS.ORDER_STATE, orderRefHandler),
    new EventConsumer(db, EXECUTION_CONSUMER, options)
      .on(
        PRODUCTION_TOPICS.ORDER_EVENTS,
        PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTED,
        changeResultHandler(db),
      )
      .on(
        PRODUCTION_TOPICS.ORDER_EVENTS,
        PRODUCTION_EVENTS.ORDER_CHANGE_EXECUTION_FAILED,
        changeResultHandler(db),
      ),
    integration,
    new EventConsumer(db, EXCEPTION_CONSUMER, options)
      .on(MAINTENANCE_TOPICS.BREAKDOWN_EVENTS, MAINTENANCE_EVENTS.BREAKDOWN_REPORTED, exceptions)
      .on(MAINTENANCE_TOPICS.BREAKDOWN_EVENTS, MAINTENANCE_EVENTS.BREAKDOWN_RESOLVED, exceptions)
      .on(QUALITY_TOPICS.NCR_EVENTS, QUALITY_EVENTS.NCR_CREATED, exceptions)
      .on(QUALITY_TOPICS.INSPECTION_EVENTS, QUALITY_EVENTS.INSPECTION_FAILED, exceptions)
      .on(QUALITY_TOPICS.BATCH_EVENTS, QUALITY_EVENTS.BATCH_REJECTED, exceptions)
      .on(PLANNING_TOPICS.EXCEPTION_EVENTS, PLANNING_EVENTS.EXCEPTION_RAISED, exceptions)
      .on(
        INVENTORY_TOPICS.RESERVATION_EVENTS,
        INVENTORY_EVENTS.RESERVATION_SHORTAGE_DETECTED,
        exceptions,
      )
      .on(INVENTORY_TOPICS.STOCK_EVENTS, INVENTORY_EVENTS.STOCK_DISCREPANCY_DETECTED, exceptions)
      .on(PROCUREMENT_TOPICS.DELIVERY_EVENTS, PROCUREMENT_EVENTS.DELIVERY_DELAYED, exceptions)
      .on(
        PROCUREMENT_TOPICS.GOODS_RECEIPT_EVENTS,
        PROCUREMENT_EVENTS.GOODS_RECEIPT_DISCREPANCY,
        exceptions,
      ),
  ];
}
