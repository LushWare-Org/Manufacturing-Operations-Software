/**
 * resources-service public contract: production lines, work centers and workstations
 * (docs/DEV_SECTIONS/B-production-management.md §3.1). Machines arrive here later with
 * the Machine & Asset module.
 */
import { z } from 'zod';
import { Decimal, DecimalString, IsoDateTime, Uuid } from './common';

const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().min(1).max(200);
const Description = z.string().max(4000);

export const ResourceStatus = z.enum(['active', 'inactive']);
export type ResourceStatus = z.infer<typeof ResourceStatus>;
export const RESOURCE_ACTIONS = ['activate', 'deactivate'] as const;
export type ResourceAction = (typeof RESOURCE_ACTIONS)[number];

export const WorkstationStatus = z.enum(['active', 'inactive', 'retired']);
export type WorkstationStatus = z.infer<typeof WorkstationStatus>;
export const WORKSTATION_ACTIONS = ['activate', 'deactivate', 'retire'] as const;
export type WorkstationAction = (typeof WORKSTATION_ACTIONS)[number];

export const WorkstationAvailability = z.enum(['available', 'unavailable', 'maintenance']);
export type WorkstationAvailability = z.infer<typeof WorkstationAvailability>;

export const WorkstationType = z.enum([
  'machining',
  'welding',
  'assembly',
  'painting',
  'testing',
  'inspection',
  'packaging',
  'manual',
  'other',
]);
export type WorkstationType = z.infer<typeof WorkstationType>;

// -- production lines ----------------------------------------------------------------------------
export const CreateProductionLineBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  description: Description.nullish(),
});
export type CreateProductionLineBody = z.input<typeof CreateProductionLineBody>;

export const UpdateProductionLineBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
});
export type UpdateProductionLineBody = z.input<typeof UpdateProductionLineBody>;

export const ProductionLine = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: ResourceStatus,
  allowed_actions: z.array(z.enum(RESOURCE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ProductionLine = z.infer<typeof ProductionLine>;

// -- work centers --------------------------------------------------------------------------------
export const CreateWorkCenterBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  description: Description.nullish(),
  work_center_type: z.string().trim().min(1).max(40).default('general'),
  capacity_units: z.number().int().min(1).max(10000).default(1),
  efficiency_pct: Decimal.default('100'),
});
export type CreateWorkCenterBody = z.input<typeof CreateWorkCenterBody>;

export const UpdateWorkCenterBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  work_center_type: z.string().trim().min(1).max(40).optional(),
  capacity_units: z.number().int().min(1).max(10000).optional(),
  efficiency_pct: Decimal.optional(),
});
export type UpdateWorkCenterBody = z.input<typeof UpdateWorkCenterBody>;

export const WorkCenter = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  work_center_type: z.string(),
  capacity_units: z.number().int(),
  efficiency_pct: DecimalString,
  status: ResourceStatus,
  workstation_count: z.number().int().optional(),
  allowed_actions: z.array(z.enum(RESOURCE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type WorkCenter = z.infer<typeof WorkCenter>;

// -- workstations --------------------------------------------------------------------------------
export const CreateWorkstationBody = z.strictObject({
  site_id: Uuid,
  work_center_id: Uuid,
  production_line_id: Uuid.nullish(),
  code: Code,
  name: Name,
  description: Description.nullish(),
  workstation_type: WorkstationType.default('other'),
  capacity_units: z.number().int().min(1).max(1000).default(1),
});
export type CreateWorkstationBody = z.input<typeof CreateWorkstationBody>;

export const UpdateWorkstationBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  workstation_type: WorkstationType.optional(),
  capacity_units: z.number().int().min(1).max(1000).optional(),
  work_center_id: Uuid.optional(),
  production_line_id: Uuid.nullable().optional(),
});
export type UpdateWorkstationBody = z.input<typeof UpdateWorkstationBody>;

export const SetAvailabilityBody = z.strictObject({
  availability: WorkstationAvailability,
  reason: z.string().max(1000).nullish(),
});
export type SetAvailabilityBody = z.input<typeof SetAvailabilityBody>;

export const Workstation = z.object({
  id: Uuid,
  site_id: Uuid,
  work_center_id: Uuid,
  production_line_id: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  workstation_type: WorkstationType,
  capacity_units: z.number().int(),
  status: WorkstationStatus,
  availability: WorkstationAvailability,
  availability_reason: z.string().nullable(),
  allowed_actions: z.array(z.enum(WORKSTATION_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Workstation = z.infer<typeof Workstation>;

export const ResourceListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(20).optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export type ResourceListQuery = z.input<typeof ResourceListQuery>;

export const WorkstationListQuery = ResourceListQuery.extend({
  work_center_id: Uuid.optional(),
  production_line_id: Uuid.optional(),
  availability: WorkstationAvailability.optional(),
});
export type WorkstationListQuery = z.input<typeof WorkstationListQuery>;

/** GET /workstations/{id}/planning-load: window to read (default: now to 14 days ahead). */
export const PlanningLoadQuery = z.object({
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});
export type PlanningLoadQuery = z.input<typeof PlanningLoadQuery>;

/** One operation of a published planning schedule booked on the workstation. */
export const WorkstationPlanningBooking = z.object({
  id: Uuid,
  schedule_id: Uuid,
  schedule_number: z.string(),
  version_no: z.number().int(),
  scheduled_operation_id: Uuid,
  production_order_id: Uuid,
  order_number: z.string(),
  operation_code: z.string().nullable(),
  quantity: z.string(),
  start_at: z.string(),
  end_at: z.string(),
  /** Most bookings (this one included) running at the same time during this one. */
  concurrent: z.number().int(),
  /** `concurrent` exceeds the workstation's capacity units. */
  over_capacity: z.boolean(),
});
export type WorkstationPlanningBooking = z.infer<typeof WorkstationPlanningBooking>;

/** Planning's bookings on a workstation (read model of the published schedules). */
export const WorkstationPlanningLoad = z.object({
  workstation_id: Uuid,
  capacity_units: z.number().int(),
  from: z.string(),
  to: z.string(),
  booked_minutes: z.number().int(),
  over_capacity: z.boolean(),
  bookings: z.array(WorkstationPlanningBooking),
});
export type WorkstationPlanningLoad = z.infer<typeof WorkstationPlanningLoad>;

/** Transition-log entry (status/availability history). */
export const StateTransition = z.object({
  id: Uuid,
  entity_type: z.string(),
  entity_id: Uuid,
  action: z.string(),
  from_state: z.string().nullable(),
  to_state: z.string(),
  reason: z.string().nullable(),
  actor_id: Uuid,
  command_id: Uuid,
  occurred_at: z.string(),
});
export type StateTransition = z.infer<typeof StateTransition>;

// -- async contract ------------------------------------------------------------------------------
export const WorkCenterStateData = z.object({
  work_center_id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  status: ResourceStatus,
});
export type WorkCenterStateData = z.infer<typeof WorkCenterStateData>;

export const WorkstationStateData = z.object({
  workstation_id: Uuid,
  site_id: Uuid,
  work_center_id: Uuid,
  production_line_id: Uuid.nullable(),
  code: z.string(),
  name: z.string(),
  workstation_type: WorkstationType,
  status: WorkstationStatus,
  availability: WorkstationAvailability,
});
export type WorkstationStateData = z.infer<typeof WorkstationStateData>;

export const RESOURCES_EVENTS = {
  WORK_CENTER_STATE: 'mom.resources.work_center.state.v1',
  WORKSTATION_STATE: 'mom.resources.workstation.state.v1',
  WORKSTATION_AVAILABILITY_CHANGED: 'mom.resources.workstation.availability_changed.v1',
} as const;

export const RESOURCES_TOPICS = {
  WORK_CENTER_EVENTS: 'mom.resources.work_center.events.v1',
  WORK_CENTER_STATE: 'mom.resources.work_center.state.v1',
  WORKSTATION_EVENTS: 'mom.resources.workstation.events.v1',
  WORKSTATION_STATE: 'mom.resources.workstation.state.v1',
  PRODUCTION_LINE_EVENTS: 'mom.resources.production_line.events.v1',
} as const;
