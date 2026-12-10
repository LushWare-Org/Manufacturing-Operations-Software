/**
 * product-definition-service: bills of materials and routings
 * (docs/DEV_SECTIONS/B-production-management.md §2.3 W1–W2, §3.2).
 */
import { z } from 'zod';
import { Decimal, DecimalString, IsoDate, Uuid } from './common';
import { ItemStatus, ItemType, ProcurementType, TrackingMode } from './product-definition';

const Name = z.string().trim().min(1).max(200);
const Description = z.string().max(4000);
const DefinitionNumber = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .meta({ examples: ['BOM-PUMP-100'] });

/** Lifecycle shared by BOM and routing revisions. */
export const DefinitionStatus = z.enum([
  'draft',
  'under_review',
  'approved',
  'active',
  'superseded',
  'archived',
]);
export type DefinitionStatus = z.infer<typeof DefinitionStatus>;
export const DEFINITION_ACTIONS = ['submit', 'return', 'approve', 'activate', 'archive'] as const;
export type DefinitionAction = (typeof DEFINITION_ACTIONS)[number];

export const BomType = z.enum(['production', 'phantom']);
export type BomType = z.infer<typeof BomType>;
export const IssueMethod = z.enum(['manual', 'backflush']);
export type IssueMethod = z.infer<typeof IssueMethod>;
export const Sequencing = z.enum(['sequential', 'network']);
export type Sequencing = z.infer<typeof Sequencing>;

export const ItemSummary = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  base_uom: z.string(),
  item_type: ItemType.optional(),
});
export type ItemSummary = z.infer<typeof ItemSummary>;

// -- BOM -----------------------------------------------------------------------------------------
export const BomAlternativeInput = z.strictObject({
  item_id: Uuid,
  quantity: Decimal,
  uom: z.string().trim().min(1).max(10).nullish(),
  priority: z.number().int().min(1).max(99).default(1),
  notes: z.string().max(1000).nullish(),
});

export const BomLineInput = z.strictObject({
  component_item_id: Uuid,
  quantity: Decimal,
  /** Defaults to the component's base unit (the only unit accepted until UoM conversions exist). */
  uom: z.string().trim().min(1).max(10).nullish(),
  scrap_percentage: Decimal.default('0'),
  is_optional: z.boolean().default(false),
  consume_at_operation: z.string().trim().min(1).max(20).nullish(),
  issue_method: IssueMethod.default('manual'),
  notes: z.string().max(1000).nullish(),
  line_no: z.number().int().min(1).max(9999).nullish(),
  alternatives: z.array(BomAlternativeInput).max(10).default([]),
});
export type BomLineInput = z.input<typeof BomLineInput>;

export const UpdateBomLineBody = z.strictObject({
  quantity: Decimal.optional(),
  uom: z.string().trim().min(1).max(10).optional(),
  scrap_percentage: Decimal.optional(),
  is_optional: z.boolean().optional(),
  consume_at_operation: z.string().trim().min(1).max(20).nullable().optional(),
  issue_method: IssueMethod.optional(),
  notes: z.string().max(1000).nullable().optional(),
  line_no: z.number().int().min(1).max(9999).optional(),
  alternatives: z.array(BomAlternativeInput).max(10).optional(),
});
export type UpdateBomLineBody = z.input<typeof UpdateBomLineBody>;

export const CreateBomBody = z.strictObject({
  item_id: Uuid,
  bom_number: DefinitionNumber,
  name: Name,
  description: Description.nullish(),
  site_id: Uuid.nullish(),
  bom_type: BomType.default('production'),
  base_quantity: Decimal.default('1'),
  effective_from: IsoDate.nullish(),
  effective_to: IsoDate.nullish(),
  lines: z.array(BomLineInput).max(500).default([]),
});
export type CreateBomBody = z.input<typeof CreateBomBody>;

export const UpdateBomBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  site_id: Uuid.nullable().optional(),
  bom_type: BomType.optional(),
  base_quantity: Decimal.optional(),
  effective_from: IsoDate.nullable().optional(),
  effective_to: IsoDate.nullable().optional(),
});
export type UpdateBomBody = z.input<typeof UpdateBomBody>;

export const DuplicateBomBody = z.strictObject({
  bom_number: DefinitionNumber,
  item_id: Uuid.nullish(),
  name: Name.nullish(),
});
export type DuplicateBomBody = z.input<typeof DuplicateBomBody>;

/** As entered, and in the item's base unit (`quantity × conversion_factor`). */
const ConvertedQuantity = {
  quantity: DecimalString,
  uom: z.string(),
  base_quantity: DecimalString,
  base_uom: z.string(),
  /** 1 `uom` = factor × `base_uom`, fixed when the line was saved (1 in the base unit). */
  conversion_factor: DecimalString,
};

export const BomAlternative = z.object({
  id: Uuid,
  item: ItemSummary,
  ...ConvertedQuantity,
  priority: z.number().int(),
  notes: z.string().nullable(),
});

export const BomLine = z.object({
  id: Uuid,
  line_no: z.number().int(),
  component: ItemSummary,
  ...ConvertedQuantity,
  scrap_percentage: DecimalString,
  is_optional: z.boolean(),
  consume_at_operation: z.string().nullable(),
  issue_method: IssueMethod,
  notes: z.string().nullable(),
  /** The component has a BOM of its own (subassembly). */
  has_bom: z.boolean(),
  alternatives: z.array(BomAlternative),
});
export type BomLine = z.infer<typeof BomLine>;

export const Bom = z.object({
  id: Uuid,
  item: ItemSummary,
  site_id: Uuid.nullable(),
  bom_number: z.string(),
  revision: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  bom_type: BomType,
  base_quantity: DecimalString,
  status: DefinitionStatus,
  effective_from: z.string().nullable(),
  effective_to: z.string().nullable(),
  approved_at: z.string().nullable(),
  approved_by: Uuid.nullable(),
  activated_at: z.string().nullable(),
  line_count: z.number().int(),
  lines: z.array(BomLine).optional(),
  allowed_actions: z.array(z.enum(DEFINITION_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: Uuid.nullable(),
});
export type Bom = z.infer<typeof Bom>;

export const DefinitionListQuery = z.object({
  item_id: Uuid.optional(),
  status: DefinitionStatus.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type DefinitionListQuery = z.input<typeof DefinitionListQuery>;

export const ValidationProblem = z.object({
  field: z.string(),
  message: z.string(),
  code: z.string(),
});
export const ValidationReport = z.object({
  valid: z.boolean(),
  problems: z.array(ValidationProblem),
});
export type ValidationReport = z.infer<typeof ValidationReport>;

export const ExplodeQuery = z.object({
  quantity: Decimal.default('1'),
  date: IsoDate.optional(),
});

export const ExplosionLine = z.object({
  level: z.number().int(),
  path: z.array(z.string()),
  parent_item_id: Uuid,
  item: ItemSummary,
  quantity_per: DecimalString,
  scrap_percentage: DecimalString,
  required_quantity: DecimalString,
  uom: z.string(),
  is_optional: z.boolean(),
  make: z.boolean(),
  bom_id: Uuid.nullable(),
  bom_revision: z.number().int().nullable(),
});
export type ExplosionLine = z.infer<typeof ExplosionLine>;

export const ExplosionTotal = z.object({
  item: ItemSummary,
  uom: z.string(),
  required_quantity: DecimalString,
  make: z.boolean(),
});

export const BomExplosion = z.object({
  bom_id: Uuid,
  item: ItemSummary,
  quantity: DecimalString,
  date: z.string(),
  lines: z.array(ExplosionLine),
  totals: z.array(ExplosionTotal),
});
export type BomExplosion = z.infer<typeof BomExplosion>;

export const WhereUsedEntry = z.object({
  level: z.number().int(),
  bom_id: Uuid,
  bom_number: z.string(),
  revision: z.number().int(),
  status: DefinitionStatus,
  parent: ItemSummary,
  component: ItemSummary,
  quantity: DecimalString,
  uom: z.string(),
});
export type WhereUsedEntry = z.infer<typeof WhereUsedEntry>;

// -- routing -------------------------------------------------------------------------------------
export const RoutingOperationInput = z.strictObject({
  operation_code: z
    .string()
    .trim()
    .min(1)
    .max(20)
    .meta({ examples: ['0010'] }),
  sequence: z.number().int().min(1).max(99999),
  name: Name,
  description: Description.nullish(),
  instructions: z.string().max(20000).nullish(),
  work_center_id: Uuid,
  workstation_id: Uuid.nullish(),
  setup_minutes: Decimal.default('0'),
  run_minutes_per_unit: Decimal.default('0'),
  is_mandatory: z.boolean().default(true),
  document_id: Uuid.nullish(),
});
export type RoutingOperationInput = z.input<typeof RoutingOperationInput>;

export const UpdateRoutingOperationBody = z.strictObject({
  operation_code: z.string().trim().min(1).max(20).optional(),
  sequence: z.number().int().min(1).max(99999).optional(),
  name: Name.optional(),
  description: Description.nullable().optional(),
  instructions: z.string().max(20000).nullable().optional(),
  work_center_id: Uuid.optional(),
  workstation_id: Uuid.nullable().optional(),
  setup_minutes: Decimal.optional(),
  run_minutes_per_unit: Decimal.optional(),
  is_mandatory: z.boolean().optional(),
  document_id: Uuid.nullable().optional(),
});
export type UpdateRoutingOperationBody = z.input<typeof UpdateRoutingOperationBody>;

export const DependencyInput = z.strictObject({
  predecessor_id: Uuid,
  successor_id: Uuid,
});
export const SetDependenciesBody = z.strictObject({
  dependencies: z.array(DependencyInput).max(1000),
});
export type SetDependenciesBody = z.input<typeof SetDependenciesBody>;

export const CreateRoutingBody = z.strictObject({
  item_id: Uuid,
  routing_number: DefinitionNumber,
  name: Name,
  description: Description.nullish(),
  site_id: Uuid.nullish(),
  sequencing: Sequencing.default('sequential'),
  effective_from: IsoDate.nullish(),
  effective_to: IsoDate.nullish(),
  operations: z.array(RoutingOperationInput).max(200).default([]),
});
export type CreateRoutingBody = z.input<typeof CreateRoutingBody>;

export const UpdateRoutingBody = z.strictObject({
  name: Name.optional(),
  description: Description.nullable().optional(),
  site_id: Uuid.nullable().optional(),
  sequencing: Sequencing.optional(),
  effective_from: IsoDate.nullable().optional(),
  effective_to: IsoDate.nullable().optional(),
});
export type UpdateRoutingBody = z.input<typeof UpdateRoutingBody>;

export const DuplicateRoutingBody = z.strictObject({
  routing_number: DefinitionNumber,
  item_id: Uuid.nullish(),
  name: Name.nullish(),
});
export type DuplicateRoutingBody = z.input<typeof DuplicateRoutingBody>;

export const ResourceSummary = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  status: z.string(),
});

export const RoutingOperation = z.object({
  id: Uuid,
  operation_code: z.string(),
  sequence: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  instructions: z.string().nullable(),
  work_center: ResourceSummary,
  workstation: ResourceSummary.nullable(),
  setup_minutes: DecimalString,
  run_minutes_per_unit: DecimalString,
  is_mandatory: z.boolean(),
  document_id: Uuid.nullable(),
  predecessor_ids: z.array(Uuid),
});
export type RoutingOperation = z.infer<typeof RoutingOperation>;

export const Routing = z.object({
  id: Uuid,
  item: ItemSummary,
  site_id: Uuid.nullable(),
  routing_number: z.string(),
  revision: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  sequencing: Sequencing,
  status: DefinitionStatus,
  effective_from: z.string().nullable(),
  effective_to: z.string().nullable(),
  approved_at: z.string().nullable(),
  approved_by: Uuid.nullable(),
  activated_at: z.string().nullable(),
  operation_count: z.number().int(),
  operations: z.array(RoutingOperation).optional(),
  allowed_actions: z.array(z.enum(DEFINITION_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: Uuid.nullable(),
});
export type Routing = z.infer<typeof Routing>;

// -- async contract (state topics carry the full revision content) ------------------------------
export const ItemStateData = z.object({
  item_id: Uuid,
  code: z.string(),
  name: z.string(),
  item_type: ItemType,
  base_uom: z.string(),
  tracking: TrackingMode,
  procurement: ProcurementType,
  status: ItemStatus,
  /** Published since Module A; optional for older snapshots. */
  shelf_life_days: z.number().int().nullable().optional(),
});
export type ItemStateData = z.infer<typeof ItemStateData>;

/**
 * BOM content for downstream services. `quantity` / `uom` are in the component's base unit;
 * `entered_*` keep what the engineer typed (absent in snapshots from before unit conversions).
 */
export const BomStateLine = z.object({
  id: Uuid,
  line_no: z.number().int(),
  component_item_id: Uuid,
  quantity: z.string(),
  uom: z.string(),
  entered_quantity: z.string().optional(),
  entered_uom: z.string().optional(),
  scrap_percentage: z.string(),
  is_optional: z.boolean(),
  consume_at_operation: z.string().nullable(),
  issue_method: IssueMethod,
  alternatives: z.array(
    z.object({
      item_id: Uuid,
      quantity: z.string(),
      uom: z.string(),
      entered_quantity: z.string().optional(),
      entered_uom: z.string().optional(),
      priority: z.number().int(),
    }),
  ),
});
export type BomStateLine = z.infer<typeof BomStateLine>;

export const BomStateData = z.object({
  bom_id: Uuid,
  item_id: Uuid,
  site_id: Uuid.nullable(),
  bom_number: z.string(),
  revision: z.number().int(),
  name: z.string(),
  bom_type: BomType,
  base_quantity: z.string(),
  status: DefinitionStatus,
  effective_from: z.string().nullable(),
  effective_to: z.string().nullable(),
  lines: z.array(BomStateLine),
});
export type BomStateData = z.infer<typeof BomStateData>;

export const RoutingStateOperation = z.object({
  id: Uuid,
  operation_code: z.string(),
  sequence: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  instructions: z.string().nullable(),
  work_center_id: Uuid,
  workstation_id: Uuid.nullable(),
  setup_minutes: z.string(),
  run_minutes_per_unit: z.string(),
  is_mandatory: z.boolean(),
  document_id: Uuid.nullable(),
});
export type RoutingStateOperation = z.infer<typeof RoutingStateOperation>;

export const RoutingStateData = z.object({
  routing_id: Uuid,
  item_id: Uuid,
  site_id: Uuid.nullable(),
  routing_number: z.string(),
  revision: z.number().int(),
  name: z.string(),
  sequencing: Sequencing,
  status: DefinitionStatus,
  effective_from: z.string().nullable(),
  effective_to: z.string().nullable(),
  operations: z.array(RoutingStateOperation),
  dependencies: z.array(z.object({ predecessor_id: Uuid, successor_id: Uuid })),
});
export type RoutingStateData = z.infer<typeof RoutingStateData>;

export const MANUFACTURING_DEFINITION_EVENTS = {
  BOM_STATE: 'mom.product_definition.bom.state.v1',
  BOM_ACTIVATED: 'mom.product_definition.bom.activated.v1',
  ROUTING_STATE: 'mom.product_definition.routing.state.v1',
  ROUTING_ACTIVATED: 'mom.product_definition.routing.activated.v1',
} as const;

export const MANUFACTURING_DEFINITION_TOPICS = {
  BOM_EVENTS: 'mom.product_definition.bom.events.v1',
  BOM_STATE: 'mom.product_definition.bom.state.v1',
  ROUTING_EVENTS: 'mom.product_definition.routing.events.v1',
  ROUTING_STATE: 'mom.product_definition.routing.state.v1',
} as const;
