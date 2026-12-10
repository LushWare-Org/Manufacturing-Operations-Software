/**
 * production-service public contract: production orders, operations, work orders,
 * production records, progress and WIP (docs/DEV_SECTIONS/B-production-management.md).
 */
import { z } from 'zod';
import { ApprovalEngine, Decimal, DecimalString, IsoDateTime, Uuid } from './common';
import { IssueMethod, ItemSummary, ResourceSummary } from './manufacturing-definition';

// -- statuses and actions ------------------------------------------------------------------------
export const OrderStatus = z.enum([
  'draft',
  'confirmed',
  'planned',
  'released',
  'in_progress',
  'on_hold',
  'completed',
  'closed',
  'cancelled',
  'rejected',
]);
export type OrderStatus = z.infer<typeof OrderStatus>;
export const ORDER_ACTIONS = [
  'confirm',
  'reopen',
  'reject',
  'plan',
  'release',
  'unrelease',
  'start',
  'hold',
  'resume',
  'complete',
  'close',
  'cancel',
] as const;
export type OrderAction = (typeof ORDER_ACTIONS)[number];

export const OperationStatus = z.enum([
  'pending',
  'ready',
  'in_progress',
  'partially_completed',
  'completed',
  'skipped',
  'cancelled',
]);
export type OperationStatus = z.infer<typeof OperationStatus>;
export const OPERATION_ACTIONS = ['complete', 'skip'] as const;
export type OperationAction = (typeof OPERATION_ACTIONS)[number];

export const WorkOrderStatus = z.enum([
  'pending',
  'ready',
  'in_progress',
  'partially_completed',
  'on_hold',
  'completed',
  'cancelled',
  'rejected',
]);
export type WorkOrderStatus = z.infer<typeof WorkOrderStatus>;
export const WORK_ORDER_ACTIONS = [
  'start',
  'pause',
  'resume',
  'complete',
  'hold',
  'release_hold',
  'cancel',
  'reject',
] as const;
export type WorkOrderAction = (typeof WORK_ORDER_ACTIONS)[number];

export const RecordType = z.enum(['output', 'rework_resolution', 'reversal']);
export type RecordType = z.infer<typeof RecordType>;

const Priority = z.number().int().min(1).max(5);

// -- production orders ---------------------------------------------------------------------------
export const CreateProductionOrderBody = z.strictObject({
  site_id: Uuid,
  item_id: Uuid,
  planned_quantity: Decimal,
  /** BOM / routing revisions; default: the item's active revisions for the plant. */
  bom_id: Uuid.nullish(),
  routing_id: Uuid.nullish(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  priority: Priority.default(3),
  notes: z.string().max(4000).nullish(),
});
export type CreateProductionOrderBody = z.input<typeof CreateProductionOrderBody>;

export const UpdateProductionOrderBody = z.strictObject({
  planned_quantity: Decimal.optional(),
  bom_id: Uuid.nullable().optional(),
  routing_id: Uuid.nullable().optional(),
  planned_start_at: IsoDateTime.nullable().optional(),
  planned_end_at: IsoDateTime.nullable().optional(),
  priority: Priority.optional(),
  notes: z.string().max(4000).nullable().optional(),
});
export type UpdateProductionOrderBody = z.input<typeof UpdateProductionOrderBody>;

export const DefinitionRef = z.object({
  id: Uuid,
  number: z.string(),
  revision: z.number().int(),
});

export const OrderProgress = z.object({
  planned_quantity: DecimalString,
  released_quantity: DecimalString.nullable(),
  finished_good_quantity: DecimalString,
  scrap_quantity: DecimalString,
  rework_pending_quantity: DecimalString,
  not_started_quantity: DecimalString,
  in_process_quantity: DecimalString,
  remaining_quantity: DecimalString,
  /** Finished good ÷ planned × 100. */
  quantity_progress_pct: DecimalString,
  mandatory_operations: z.number().int(),
  completed_mandatory_operations: z.number().int(),
  /** Completed (or skipped) mandatory operations ÷ mandatory operations × 100. */
  operation_progress_pct: DecimalString,
  operations_by_status: z.record(z.string(), z.number().int()),
  is_delayed: z.boolean(),
});
export type OrderProgress = z.infer<typeof OrderProgress>;

/** Where a work order's planned dates come from (order at creation, published schedule, user). */
export const PLANNED_DATES_SOURCES = ['order', 'schedule', 'user'] as const;
export type PlannedDatesSource = (typeof PLANNED_DATES_SOURCES)[number];

/**
 * The order's place in the schedule planning published last (read-only here: production keeps
 * its own planned dates; these follow `mom.planning.schedule.published.v1`).
 */
export const OrderScheduleRef = z.object({
  schedule_id: Uuid,
  schedule_number: z.string(),
  version_id: Uuid,
  version_no: z.number().int(),
  start_at: z.string().nullable(),
  end_at: z.string().nullable(),
  published_at: z.string(),
});
export type OrderScheduleRef = z.infer<typeof OrderScheduleRef>;

/** An operation's slot in the published schedule (see OrderScheduleRef). */
export const OperationScheduleRef = z.object({
  start_at: z.string(),
  end_at: z.string(),
  resource_type: z.string().nullable(),
  resource_id: Uuid.nullable(),
  quantity: DecimalString.nullable(),
});
export type OperationScheduleRef = z.infer<typeof OperationScheduleRef>;

export const ProductionOrder = z.object({
  id: Uuid,
  site_id: Uuid,
  order_number: z.string(),
  item: ItemSummary,
  uom: z.string(),
  bom: DefinitionRef.nullable(),
  routing: DefinitionRef.nullable(),
  planned_quantity: DecimalString,
  released_quantity: DecimalString.nullable(),
  finished_good_quantity: DecimalString,
  scrap_quantity: DecimalString,
  rework_pending_quantity: DecimalString,
  priority: z.number().int(),
  status: OrderStatus,
  held_from_status: OrderStatus.nullable(),
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  snapshot_at: z.string().nullable(),
  notes: z.string().nullable(),
  schedule: OrderScheduleRef.nullable(),
  is_delayed: z.boolean(),
  /** Still open after the end of its window in the published schedule. */
  is_behind_schedule: z.boolean(),
  quantity_progress_pct: DecimalString,
  allowed_actions: z.array(z.enum(ORDER_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: Uuid.nullable(),
});
export type ProductionOrder = z.infer<typeof ProductionOrder>;

export const ProductionOrderListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional().describe('One status or a comma-separated list'),
  item_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  delayed: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ProductionOrderListQuery = z.input<typeof ProductionOrderListQuery>;

export const OrderMaterial = z.object({
  id: Uuid,
  line_no: z.number().int(),
  item: ItemSummary,
  uom: z.string(),
  quantity_per: DecimalString,
  scrap_percentage: DecimalString,
  required_quantity: DecimalString,
  is_optional: z.boolean(),
  consume_at_operation_id: Uuid.nullable(),
  consume_at_operation_code: z.string().nullable(),
  issue_method: IssueMethod,
  procurement: z.enum(['make', 'buy']),
  phantom_path: z.array(z.string()),
  alternatives: z.array(
    z.object({
      item_id: Uuid,
      quantity_per: DecimalString,
      uom: z.string(),
      priority: z.number().int(),
    }),
  ),
});
export type OrderMaterial = z.infer<typeof OrderMaterial>;

export const OrderOperation = z.object({
  id: Uuid,
  order_id: Uuid,
  operation_code: z.string(),
  sequence: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  instructions: z.string().nullable(),
  document_id: Uuid.nullable(),
  work_center: ResourceSummary,
  workstation: ResourceSummary.nullable(),
  setup_minutes: DecimalString,
  run_minutes_per_unit: DecimalString,
  planned_duration_minutes: DecimalString,
  is_mandatory: z.boolean(),
  predecessor_ids: z.array(Uuid),
  status: OperationStatus,
  input_quantity: DecimalString,
  processed_quantity: DecimalString,
  good_quantity: DecimalString,
  scrap_quantity: DecimalString,
  rework_quantity: DecimalString,
  /** Units available at this operation and not yet processed (input − processed). */
  queue_quantity: DecimalString,
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  schedule: OperationScheduleRef.nullable(),
  /** Not finished after the end of its slot in the published schedule. */
  is_behind_schedule: z.boolean(),
  allowed_actions: z.array(z.enum(OPERATION_ACTIONS)),
  version: z.number().int(),
});
export type OrderOperation = z.infer<typeof OrderOperation>;

// -- work orders ---------------------------------------------------------------------------------
export const CreateWorkOrderBody = z.strictObject({
  operation_id: Uuid,
  planned_quantity: Decimal,
  workstation_id: Uuid.nullish(),
  planned_start_at: IsoDateTime.nullish(),
  planned_end_at: IsoDateTime.nullish(),
  notes: z.string().max(4000).nullish(),
});
export type CreateWorkOrderBody = z.input<typeof CreateWorkOrderBody>;

export const UpdateWorkOrderBody = z.strictObject({
  workstation_id: Uuid.nullable().optional(),
  planned_quantity: Decimal.optional(),
  planned_start_at: IsoDateTime.nullable().optional(),
  planned_end_at: IsoDateTime.nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
});
export type UpdateWorkOrderBody = z.input<typeof UpdateWorkOrderBody>;

export const WorkOrder = z.object({
  id: Uuid,
  site_id: Uuid,
  order_id: Uuid,
  order_number: z.string(),
  order_status: OrderStatus,
  item: ItemSummary,
  uom: z.string(),
  operation_id: Uuid,
  operation_code: z.string(),
  operation_name: z.string(),
  operation_status: OperationStatus,
  work_order_number: z.string(),
  work_center: ResourceSummary,
  workstation: ResourceSummary.nullable(),
  planned_quantity: DecimalString,
  processed_quantity: DecimalString,
  good_quantity: DecimalString,
  scrap_quantity: DecimalString,
  rework_quantity: DecimalString,
  /** planned − processed (never negative). */
  remaining_quantity: DecimalString,
  /** Units waiting at the operation that any of its work orders may process now. */
  available_quantity: DecimalString,
  /** Units in rework at the operation (can be resolved through this work order). */
  operation_rework_quantity: DecimalString,
  status: WorkOrderStatus,
  held_from_status: WorkOrderStatus.nullable(),
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
  /** Where the planned dates come from; `schedule` dates follow each published schedule. */
  planned_dates_source: z.enum(PLANNED_DATES_SOURCES),
  is_delayed: z.boolean(),
  priority: z.number().int(),
  notes: z.string().nullable(),
  instructions: z.string().nullable(),
  allowed_actions: z.array(z.enum(WORK_ORDER_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type WorkOrder = z.infer<typeof WorkOrder>;

export const WorkOrderListQuery = z.object({
  site_id: Uuid.optional(),
  order_id: Uuid.optional(),
  work_center_id: Uuid.optional(),
  workstation_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  /** Only work orders an operator can act on (ready, in progress, partially completed, on hold). */
  queue: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type WorkOrderListQuery = z.input<typeof WorkOrderListQuery>;

// -- production records --------------------------------------------------------------------------
export const RecordProductionBody = z.strictObject({
  record_type: z.enum(['output', 'rework_resolution']).default('output'),
  good_quantity: Decimal.default('0'),
  scrap_quantity: Decimal.default('0'),
  /** Output only: units sent to rework at this operation. */
  rework_quantity: Decimal.default('0'),
  scrap_reason: z.string().trim().max(100).nullish(),
  /** When it happened (defaults to now; at most 72 hours back, never in the future). */
  occurred_at: IsoDateTime.nullish(),
  notes: z.string().max(4000).nullish(),
});
export type RecordProductionBody = z.input<typeof RecordProductionBody>;

export const ReverseRecordBody = z.strictObject({
  reason: z.string().trim().min(1, 'A reason is required').max(1000),
});
export type ReverseRecordBody = z.input<typeof ReverseRecordBody>;

export const ProductionRecord = z.object({
  id: Uuid,
  site_id: Uuid,
  record_type: RecordType,
  order_id: Uuid,
  order_number: z.string(),
  operation_id: Uuid,
  operation_code: z.string(),
  work_order_id: Uuid,
  work_order_number: z.string(),
  workstation: ResourceSummary.nullable(),
  good_quantity: DecimalString,
  scrap_quantity: DecimalString,
  rework_quantity: DecimalString,
  scrap_reason: z.string().nullable(),
  occurred_at: z.string(),
  recorded_at: z.string(),
  recorded_by: Uuid,
  notes: z.string().nullable(),
  reverses_record_id: Uuid.nullable(),
  reversed_by_record_id: Uuid.nullable(),
});
export type ProductionRecord = z.infer<typeof ProductionRecord>;

/** Result of a recording command: the record plus the refreshed work order. */
export const RecordResult = z.object({
  record: ProductionRecord,
  work_order: WorkOrder,
});
export type RecordResult = z.infer<typeof RecordResult>;

export const ProductionRecordListQuery = z.object({
  site_id: Uuid.optional(),
  order_id: Uuid.optional(),
  work_order_id: Uuid.optional(),
  workstation_id: Uuid.optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

// -- WIP and dashboard ---------------------------------------------------------------------------
export const WipGroupBy = z.enum(['order', 'operation', 'workstation', 'product', 'plant']);
export type WipGroupBy = z.infer<typeof WipGroupBy>;

export const WipQuery = z.object({
  site_id: Uuid.optional(),
  order_id: Uuid.optional(),
  group_by: WipGroupBy.default('operation'),
});

export const WipRow = z.object({
  key: Uuid,
  code: z.string(),
  name: z.string(),
  site_id: Uuid.nullable(),
  /** Context for operation rows (the order) and workstation rows (the work center). */
  context: z.string().nullable(),
  /** Passed upstream operations, waiting to be processed here. */
  awaiting_quantity: DecimalString,
  /** Sent to rework and not yet resolved. */
  rework_quantity: DecimalString,
  /** awaiting + rework: units inside the process. */
  in_process_quantity: DecimalString,
  /** Released but not yet processed by a first operation (not yet WIP). */
  not_started_quantity: DecimalString,
  /** Workstation rows: planned − processed of open work orders. */
  assigned_open_quantity: DecimalString,
  running_work_orders: z.number().int(),
  open_work_orders: z.number().int(),
  orders: z.number().int(),
  uom: z.string().nullable(),
});
export type WipRow = z.infer<typeof WipRow>;

export const ProductionDashboard = z.object({
  orders_by_status: z.record(z.string(), z.number().int()),
  active_orders: z.number().int(),
  delayed_orders: z.array(ProductionOrder),
  active_order_quantities: z.array(
    z.object({
      id: Uuid,
      order_number: z.string(),
      item: ItemSummary,
      status: OrderStatus,
      planned_quantity: DecimalString,
      finished_good_quantity: DecimalString,
      quantity_progress_pct: DecimalString,
      is_delayed: z.boolean(),
    }),
  ),
  work_orders_by_status: z.record(z.string(), z.number().int()),
  wip_by_work_center: z.array(WipRow),
});
export type ProductionDashboard = z.infer<typeof ProductionDashboard>;

// -- async contract ------------------------------------------------------------------------------
export const ProductionOrderStateData = z.object({
  order_id: Uuid,
  site_id: Uuid,
  order_number: z.string(),
  item_id: Uuid,
  uom: z.string(),
  status: OrderStatus,
  planned_quantity: z.string(),
  released_quantity: z.string().nullable(),
  finished_good_quantity: z.string(),
  scrap_quantity: z.string(),
  bom_id: Uuid.nullable(),
  routing_id: Uuid.nullable(),
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
});
export type ProductionOrderStateData = z.infer<typeof ProductionOrderStateData>;

/** `data` of mom.production.work_order.state.v1 (compacted; key = work order id). */
export const WorkOrderStateData = z.object({
  work_order_id: Uuid,
  site_id: Uuid,
  order_id: Uuid,
  order_number: z.string().nullable().optional(),
  operation_id: Uuid,
  work_order_number: z.string(),
  work_center_id: Uuid,
  workstation_id: Uuid.nullable(),
  status: WorkOrderStatus,
  planned_quantity: z.string(),
  planned_start_at: z.string().nullable(),
  planned_end_at: z.string().nullable(),
  actual_start_at: z.string().nullable(),
  actual_end_at: z.string().nullable(),
});
export type WorkOrderStateData = z.infer<typeof WorkOrderStateData>;

export const PRODUCTION_EVENTS = {
  ORDER_CREATED: 'mom.production.production_order.created.v1',
  ORDER_CONFIRMED: 'mom.production.production_order.confirmed.v1',
  ORDER_RELEASED: 'mom.production.production_order.released.v1',
  ORDER_STARTED: 'mom.production.production_order.started.v1',
  ORDER_COMPLETED: 'mom.production.production_order.completed.v1',
  ORDER_CLOSED: 'mom.production.production_order.closed.v1',
  ORDER_STATE: 'mom.production.production_order.state.v1',
  /** Answers to workflow's change execution requests (docs/DEV_SECTIONS/J §8.2). */
  ORDER_CHANGE_EXECUTED: 'mom.production.production_order.change_executed.v1',
  ORDER_CHANGE_EXECUTION_FAILED: 'mom.production.production_order.change_execution_failed.v1',
  /** Release approval (J §13.1, Saga 4): requested, then released / rejected / cancelled / failed. */
  ORDER_RELEASE_REQUESTED: 'mom.production.production_order.release_requested.v1',
  ORDER_RELEASE_REQUEST_CLOSED: 'mom.production.production_order.release_request_closed.v1',
  OPERATION_STARTED: 'mom.production.operation.started.v1',
  OPERATION_COMPLETED: 'mom.production.operation.completed.v1',
  OPERATION_WIP_CHANGED: 'mom.production.operation.wip_changed.v1',
  WORK_ORDER_CREATED: 'mom.production.work_order.created.v1',
  WORK_ORDER_STARTED: 'mom.production.work_order.started.v1',
  WORK_ORDER_COMPLETED: 'mom.production.work_order.completed.v1',
  WORK_ORDER_STATE: 'mom.production.work_order.state.v1',
  RECORD_RECORDED: 'mom.production.production_record.recorded.v1',
  RECORD_REVERSED: 'mom.production.production_record.reversed.v1',
} as const;

export const PRODUCTION_TOPICS = {
  ORDER_EVENTS: 'mom.production.production_order.events.v1',
  ORDER_STATE: 'mom.production.production_order.state.v1',
  OPERATION_EVENTS: 'mom.production.operation.events.v1',
  WORK_ORDER_EVENTS: 'mom.production.work_order.events.v1',
  WORK_ORDER_STATE: 'mom.production.work_order.state.v1',
  RECORD_EVENTS: 'mom.production.production_record.events.v1',
} as const;

/** `data` of mom.production.production_order.change_executed.v1 / change_execution_failed.v1. */
export const ProductionChangeResultData = z.object({
  change_request_id: Uuid,
  order_id: Uuid,
  order_number: z.string().nullable(),
  site_id: Uuid,
  change_category: z.string(),
  attempt: z.number().int(),
  applied: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })).nullable(),
  error_code: z.string().nullable(),
  error_message: z.string().nullable(),
});
export type ProductionChangeResultData = z.infer<typeof ProductionChangeResultData>;

// -- policy and release approval (docs/DEV_SECTIONS/J §13.1, docs/09 Saga 4) ---------------------
export const ProductionPolicy = z.object({
  /** Releasing an order needs an approval; `release` then stores a pending release request. */
  release_requires_approval: z.boolean(),
  /** Who decides release requests: a Production approver (`module`) or Workflow & Approval. */
  approval_engine: ApprovalEngine,
  version: z.number().int(),
  updated_at: z.string().nullable(),
});
export type ProductionPolicy = z.infer<typeof ProductionPolicy>;
export const UpdateProductionPolicyBody = z.strictObject({
  release_requires_approval: z.boolean().optional(),
  approval_engine: ApprovalEngine.optional(),
});
export type UpdateProductionPolicyBody = z.input<typeof UpdateProductionPolicyBody>;

export const ReleaseRequestStatus = z.enum([
  'awaiting_approval',
  'released',
  'rejected',
  'cancelled',
  'failed',
]);
export type ReleaseRequestStatus = z.infer<typeof ReleaseRequestStatus>;
export const ReleaseRequest = z.object({
  id: Uuid,
  site_id: Uuid,
  order_id: Uuid,
  order_number: z.string(),
  request_number: z.string(),
  status: ReleaseRequestStatus,
  engine: ApprovalEngine,
  reason: z.string().nullable(),
  requested_by: Uuid,
  requested_at: z.string(),
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  outcome_reason: z.string().nullable(),
  /** Whether the caller may approve / reject it here (module engine only). */
  can_decide: z.boolean(),
  blocked_reason: z.string().nullable(),
  version: z.number().int(),
});
export type ReleaseRequest = z.infer<typeof ReleaseRequest>;
export const ReleaseDecisionBody = z.strictObject({
  comments: z.string().trim().max(1000).nullish(),
});
export type ReleaseDecisionBody = z.input<typeof ReleaseDecisionBody>;
