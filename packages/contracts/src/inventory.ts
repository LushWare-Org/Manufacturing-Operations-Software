/**
 * Inventory & Materials Management contract (docs/DEV_SECTIONS/E-inventory-materials-management.md):
 * units and conversions, inventory item settings, warehouses and locations, the stock ledger and
 * balances, movements, lots and serials, reservations, consumption, adjustments, reports.
 * Served by inventory-service under /api/v1/inventory.
 *
 * Quantities and money are exact decimals: accepted as JSON numbers or strings (`Decimal`),
 * always returned as strings. Stock quantities are in the item's base unit unless a field says
 * otherwise.
 */
import { z } from 'zod';
import { Decimal, DecimalString, IsoDate, IsoDateTime, Uuid } from './common';
import { ItemStatus, ItemType, TrackingMode } from './product-definition';

const Code = z.string().trim().min(1).max(40);
const Name = z.string().trim().min(1).max(200);
const Text = z.string().max(4000);
const Reason = z.string().trim().max(1000);
const RequiredReason = z.string().trim().min(1, 'A reason is required').max(1000);
const UomCode = z
  .string()
  .trim()
  .min(1)
  .max(10)
  .regex(/^[A-Za-z0-9_]+$/, 'Letters, digits and underscore');
/** Strictly positive decimal. */
const Positive = Decimal.refine((v) => Number(v) > 0, 'Must be greater than zero');
const NonNegative = Decimal.refine((v) => Number(v) >= 0, 'Must not be negative');
const Limit = (max = 200, def = 50) => z.coerce.number().int().min(1).max(max).default(def);

// -- enums ---------------------------------------------------------------------------------------
export const UomDimension = z.enum(['count', 'mass', 'volume', 'length', 'area', 'time', 'other']);
export type UomDimension = z.infer<typeof UomDimension>;

export const InventoryCatalogStatus = z.enum(['active', 'inactive']);
export type InventoryCatalogStatus = z.infer<typeof InventoryCatalogStatus>;

export const AllocationStrategy = z.enum(['fifo', 'fefo']);
export type AllocationStrategy = z.infer<typeof AllocationStrategy>;

export const AdjustmentApprovalMode = z.enum(['always', 'threshold', 'never']);
export type AdjustmentApprovalMode = z.infer<typeof AdjustmentApprovalMode>;

export const ItemIdentifierType = z.enum([
  'barcode',
  'qr_code',
  'gtin',
  'manufacturer_part_number',
  'supplier_part_number',
  'internal_reference',
  'other',
]);
export type ItemIdentifierType = z.infer<typeof ItemIdentifierType>;

export const CompatibilityTarget = z.enum(['machine', 'machine_category']);
export type CompatibilityTarget = z.infer<typeof CompatibilityTarget>;

export const WarehouseType = z.enum([
  'raw_material',
  'component',
  'finished_goods',
  'spare_parts',
  'production_floor',
  'quarantine',
  'scrap',
  'general',
]);
export type WarehouseType = z.infer<typeof WarehouseType>;

export const StorageLocationType = z.enum(['zone', 'aisle', 'rack', 'shelf', 'bin']);
export type StorageLocationType = z.infer<typeof StorageLocationType>;
export const LocationStatus = z.enum(['active', 'inactive', 'blocked']);
export type LocationStatus = z.infer<typeof LocationStatus>;

/** Quality / usability status of stock. Only `available` can be reserved or issued to production. */
export const StockStatus = z.enum(['available', 'quarantine', 'inspection', 'blocked', 'rejected']);
export type StockStatus = z.infer<typeof StockStatus>;

export const MovementType = z.enum([
  'purchase_receipt',
  'production_receipt',
  'customer_return',
  'material_return',
  'production_issue',
  'material_issue',
  'sales_dispatch',
  'supplier_return',
  'scrap',
  'write_off',
  'bin_transfer',
  'warehouse_transfer',
  'status_change',
  'adjustment',
]);
export type MovementType = z.infer<typeof MovementType>;

/** How a movement type moves stock. */
export const MOVEMENT_DIRECTION: Record<
  MovementType,
  'in' | 'out' | 'transfer' | 'status' | 'both'
> = {
  purchase_receipt: 'in',
  production_receipt: 'in',
  customer_return: 'in',
  material_return: 'in',
  production_issue: 'out',
  material_issue: 'out',
  sales_dispatch: 'out',
  supplier_return: 'out',
  scrap: 'out',
  write_off: 'out',
  bin_transfer: 'transfer',
  warehouse_transfer: 'transfer',
  status_change: 'status',
  adjustment: 'both',
};

/** Movement types each convenience endpoint accepts (the first is its default). */
export const MOVEMENT_ENDPOINT_TYPES = {
  receipts: ['purchase_receipt', 'customer_return'],
  'production-receipts': ['production_receipt'],
  issues: ['material_issue', 'production_issue', 'sales_dispatch', 'supplier_return'],
  transfers: ['bin_transfer', 'warehouse_transfer'],
  returns: ['material_return', 'customer_return'],
  scrap: ['scrap', 'write_off'],
  'status-changes': ['status_change'],
} as const satisfies Record<string, readonly MovementType[]>;
export type MovementEndpoint = keyof typeof MOVEMENT_ENDPOINT_TYPES;

export const MovementStatus = z.enum(['draft', 'posted', 'cancelled']);
export type MovementStatus = z.infer<typeof MovementStatus>;
export const MOVEMENT_ACTIONS = ['post', 'cancel', 'reverse'] as const;
export type MovementAction = (typeof MOVEMENT_ACTIONS)[number];

export const InventoryReferenceType = z.enum([
  'purchase_order',
  'production_order',
  'maintenance_work_order',
  'sales_order',
  'customer',
  'supplier',
  'internal',
  'project',
  'adjustment',
  'other',
]);
export type InventoryReferenceType = z.infer<typeof InventoryReferenceType>;

export const LotOrigin = z.enum(['purchase', 'production', 'return', 'adjustment', 'manual']);
export type LotOrigin = z.infer<typeof LotOrigin>;

export const SerialStatus = z.enum([
  'in_stock',
  'issued',
  'dispatched',
  'scrapped',
  'returned_to_supplier',
  'written_off',
]);
export type SerialStatus = z.infer<typeof SerialStatus>;

export const ExpiryState = z.enum(['none', 'ok', 'expiring', 'expired']);
export type ExpiryState = z.infer<typeof ExpiryState>;

export const ReservationReferenceType = z.enum([
  'production_order',
  'maintenance_work_order',
  'internal',
  'project',
  'other',
]);
export type ReservationReferenceType = z.infer<typeof ReservationReferenceType>;

export const ReservationStatus = z.enum([
  'draft',
  'pending_approval',
  'reserved',
  'partially_issued',
  'fully_issued',
  'released',
  'cancelled',
  'expired',
]);
export type ReservationStatus = z.infer<typeof ReservationStatus>;
export const RESERVATION_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'allocate',
  'release',
  'cancel',
  'issue',
] as const;
export type ReservationAction = (typeof RESERVATION_ACTIONS)[number];
export const AllocationStatus = z.enum(['full', 'partial', 'none']);
export type AllocationStatus = z.infer<typeof AllocationStatus>;

export const ConsumptionReferenceType = z.enum([
  'production_order',
  'maintenance_work_order',
  'other',
]);
export type ConsumptionReferenceType = z.infer<typeof ConsumptionReferenceType>;
export const ConsumptionStatus = z.enum(['open', 'closed']);
export type ConsumptionStatus = z.infer<typeof ConsumptionStatus>;
export const WastageReason = z.enum([
  'process_loss',
  'spillage',
  'setup',
  'quality_defect',
  'damage',
  'other',
]);
export type WastageReason = z.infer<typeof WastageReason>;

export const AdjustmentType = z.enum(['count', 'delta']);
export type AdjustmentType = z.infer<typeof AdjustmentType>;
export const AdjustmentReason = z.enum([
  'physical_count',
  'damaged',
  'lost',
  'expired',
  'discrepancy',
  'data_correction',
  'scrap',
  'found',
  'other',
]);
export type AdjustmentReason = z.infer<typeof AdjustmentReason>;
export const AdjustmentStatus = z.enum([
  'draft',
  'pending_approval',
  'approved',
  'rejected',
  'posted',
  'cancelled',
]);
export type AdjustmentStatus = z.infer<typeof AdjustmentStatus>;
export const ADJUSTMENT_ACTIONS = ['submit', 'approve', 'reject', 'post', 'cancel'] as const;
export type AdjustmentAction = (typeof ADJUSTMENT_ACTIONS)[number];

// -- shared summaries ----------------------------------------------------------------------------
export const InventoryItemRef = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  item_type: z.string(),
  base_uom: z.string(),
  tracking: z.string(),
});
export type InventoryItemRef = z.infer<typeof InventoryItemRef>;

export const LocationRefSummary = z.object({
  id: Uuid,
  code: z.string(),
  full_code: z.string(),
  name: z.string(),
  warehouse_id: Uuid,
  warehouse_code: z.string(),
});
export type LocationRefSummary = z.infer<typeof LocationRefSummary>;
export const LotRefSummary = z.object({
  id: Uuid,
  lot_number: z.string(),
  expires_on: z.string().nullable(),
  quality_status: StockStatus,
});
export type LotRefSummary = z.infer<typeof LotRefSummary>;

// -- units and conversions -----------------------------------------------------------------------
export const CreateUomBody = z.strictObject({
  code: UomCode,
  name: Name,
  dimension: UomDimension,
  decimals: z.number().int().min(0).max(6).default(3),
});
export type CreateUomBody = z.input<typeof CreateUomBody>;
export const UpdateUomBody = z.strictObject({
  name: Name.optional(),
  dimension: UomDimension.optional(),
  decimals: z.number().int().min(0).max(6).optional(),
});
export type UpdateUomBody = z.input<typeof UpdateUomBody>;
export const Uom = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  dimension: UomDimension,
  decimals: z.number().int(),
  status: InventoryCatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Uom = z.infer<typeof Uom>;

export const CreateUomConversionBody = z.strictObject({
  item_id: Uuid.nullish(),
  from_uom: UomCode,
  to_uom: UomCode,
  /** 1 from_uom = factor × to_uom. */
  factor: Positive,
});
export type CreateUomConversionBody = z.input<typeof CreateUomConversionBody>;
export const UpdateUomConversionBody = z.strictObject({ factor: Positive });
export type UpdateUomConversionBody = z.input<typeof UpdateUomConversionBody>;
export const UomConversion = z.object({
  id: Uuid,
  item: InventoryItemRef.nullable(),
  from_uom: z.string(),
  to_uom: z.string(),
  factor: DecimalString,
  status: InventoryCatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type UomConversion = z.infer<typeof UomConversion>;
export const UomConversionQuery = z.object({
  item_id: Uuid.optional(),
  scope: z.enum(['global', 'item', 'all']).default('all'),
});
export const ConvertQuery = z.object({
  item_id: Uuid,
  quantity: Decimal,
  from: UomCode,
  to: UomCode.optional(),
});
export const ConversionResult = z.object({
  item_id: Uuid,
  quantity: DecimalString,
  from: z.string(),
  to: z.string(),
  factor: DecimalString,
  result: DecimalString,
});
export type ConversionResult = z.infer<typeof ConversionResult>;

// -- policy --------------------------------------------------------------------------------------
export const InventoryPolicyBody = z.strictObject({
  default_allocation_strategy: AllocationStrategy,
  expiry_warning_days: z.number().int().min(0).max(365),
  auto_block_expired: z.boolean(),
  reservation_approval_types: z.array(ReservationReferenceType).max(5),
  adjustment_approval_mode: AdjustmentApprovalMode,
  adjustment_value_threshold: NonNegative.nullable(),
  adjustment_quantity_threshold: NonNegative.nullable(),
  adjustment_approval_item_types: z.array(ItemType).max(10),
  currency_code: z
    .string()
    .regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. USD')
    .default('USD'),
});
export type InventoryPolicyBody = z.input<typeof InventoryPolicyBody>;
export const InventoryPolicy = z.object({
  default_allocation_strategy: AllocationStrategy,
  expiry_warning_days: z.number().int(),
  auto_block_expired: z.boolean(),
  reservation_approval_types: z.array(z.string()),
  adjustment_approval_mode: AdjustmentApprovalMode,
  adjustment_value_threshold: DecimalString.nullable(),
  adjustment_quantity_threshold: DecimalString.nullable(),
  adjustment_approval_item_types: z.array(z.string()),
  currency_code: z.string(),
  version: z.number().int(),
  updated_at: z.string().nullable(),
});
export type InventoryPolicy = z.infer<typeof InventoryPolicy>;

// -- items ---------------------------------------------------------------------------------------
export const ItemSettingBody = z.strictObject({
  material_group: z.string().trim().max(100).nullish(),
  product_family: z.string().trim().max(100).nullish(),
  storage_requirements: z.string().max(1000).nullish(),
  handling_requirements: z.string().max(1000).nullish(),
  hazard_class: z.string().trim().max(50).nullish(),
  allocation_strategy: AllocationStrategy.nullish(),
  inspection_on_receipt: z.boolean().default(false),
  shelf_life_days: z.number().int().min(1).max(36500).nullish(),
  purchase_uom: UomCode.nullish(),
  storage_uom: UomCode.nullish(),
  consumption_uom: UomCode.nullish(),
  manufacturer: z.string().trim().max(200).nullish(),
  brand: z.string().trim().max(200).nullish(),
  standard_cost: NonNegative.nullish(),
  image_document_id: Uuid.nullish(),
  notes: Text.nullish(),
});
export type ItemSettingBody = z.input<typeof ItemSettingBody>;
export const ItemSetting = z.object({
  item_id: Uuid,
  material_group: z.string().nullable(),
  product_family: z.string().nullable(),
  storage_requirements: z.string().nullable(),
  handling_requirements: z.string().nullable(),
  hazard_class: z.string().nullable(),
  allocation_strategy: AllocationStrategy.nullable(),
  effective_allocation_strategy: AllocationStrategy,
  inspection_on_receipt: z.boolean(),
  shelf_life_days: z.number().int().nullable(),
  purchase_uom: z.string().nullable(),
  storage_uom: z.string().nullable(),
  consumption_uom: z.string().nullable(),
  manufacturer: z.string().nullable(),
  brand: z.string().nullable(),
  standard_cost: DecimalString.nullable(),
  image_document_id: Uuid.nullable(),
  notes: z.string().nullable(),
  version: z.number().int(),
  updated_at: z.string(),
});
export type ItemSetting = z.infer<typeof ItemSetting>;

export const StockTotals = z.object({
  on_hand: DecimalString,
  reserved: DecimalString,
  /** Available-status stock not reserved. */
  available: DecimalString,
  /** On hand in quarantine, inspection, blocked or rejected status. */
  restricted: DecimalString,
  /** Null when the caller lacks inventory.valuation.read. */
  value: DecimalString.nullable(),
});
export type StockTotals = z.infer<typeof StockTotals>;
export const StockState = z.enum(['out', 'low', 'in_stock', 'no_policy']);
export type StockState = z.infer<typeof StockState>;

export const InventoryItem = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  item_type: ItemType,
  base_uom: z.string(),
  tracking: TrackingMode,
  status: ItemStatus,
  shelf_life_days: z.number().int().nullable(),
  has_settings: z.boolean(),
  material_group: z.string().nullable(),
  product_family: z.string().nullable(),
  manufacturer: z.string().nullable(),
  totals: StockTotals,
  reorder_point: DecimalString.nullable(),
  stock_state: StockState,
});
export type InventoryItem = z.infer<typeof InventoryItem>;
export const InventoryItemListQuery = z.object({
  q: z.string().max(100).optional(),
  item_type: z.string().max(200).optional().describe('One type or a comma-separated list'),
  status: ItemStatus.optional(),
  site_id: Uuid.optional(),
  stock_state: StockState.optional(),
  material_group: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type InventoryItemListQuery = z.input<typeof InventoryItemListQuery>;

export const AddItemIdentifierBody = z.strictObject({
  identifier_type: ItemIdentifierType,
  value: z.string().trim().min(1).max(200),
});
export type AddItemIdentifierBody = z.input<typeof AddItemIdentifierBody>;
export const ItemIdentifier = z.object({
  id: Uuid,
  item_id: Uuid,
  identifier_type: ItemIdentifierType,
  value: z.string(),
  created_at: z.string(),
});
export type ItemIdentifier = z.infer<typeof ItemIdentifier>;

export const CreateItemSupplierBody = z.strictObject({
  supplier_code: Code,
  supplier_name: Name,
  supplier_item_code: z.string().trim().max(100).nullish(),
  lead_time_days: z.number().int().min(0).max(3650).nullish(),
  minimum_order_quantity: NonNegative.nullish(),
  purchase_uom: UomCode.nullish(),
  last_unit_price: NonNegative.nullish(),
  currency_code: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
  is_preferred: z.boolean().default(false),
});
export type CreateItemSupplierBody = z.input<typeof CreateItemSupplierBody>;
export const UpdateItemSupplierBody = CreateItemSupplierBody.omit({ supplier_code: true })
  .partial()
  .strict();
export type UpdateItemSupplierBody = z.input<typeof UpdateItemSupplierBody>;
export const ItemSupplier = z.object({
  id: Uuid,
  item_id: Uuid,
  supplier_code: z.string(),
  supplier_name: z.string(),
  supplier_item_code: z.string().nullable(),
  lead_time_days: z.number().int().nullable(),
  minimum_order_quantity: DecimalString.nullable(),
  purchase_uom: z.string().nullable(),
  last_unit_price: DecimalString.nullable(),
  currency_code: z.string().nullable(),
  is_preferred: z.boolean(),
  status: InventoryCatalogStatus,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ItemSupplier = z.infer<typeof ItemSupplier>;

export const AddCompatibilityBody = z.strictObject({
  target_type: CompatibilityTarget,
  target_id: Uuid,
  notes: z.string().max(1000).nullish(),
});
export type AddCompatibilityBody = z.input<typeof AddCompatibilityBody>;
export const ItemCompatibility = z.object({
  id: Uuid,
  item_id: Uuid,
  target_type: CompatibilityTarget,
  target_id: Uuid,
  /** Machine code · name, or the machine category id when categories are not projected. */
  target_label: z.string(),
  notes: z.string().nullable(),
  created_at: z.string(),
});
export type ItemCompatibility = z.infer<typeof ItemCompatibility>;

export const StockPolicyBody = z.strictObject({
  min_quantity: NonNegative.nullish(),
  max_quantity: NonNegative.nullish(),
  reorder_point: NonNegative.nullish(),
  reorder_quantity: NonNegative.nullish(),
  safety_stock: NonNegative.nullish(),
  lead_time_days: z.number().int().min(0).max(3650).nullish(),
  default_warehouse_id: Uuid.nullish(),
});
export type StockPolicyBody = z.input<typeof StockPolicyBody>;
export const ItemStockPolicy = z.object({
  id: Uuid,
  site_id: Uuid,
  item_id: Uuid,
  min_quantity: DecimalString.nullable(),
  max_quantity: DecimalString.nullable(),
  reorder_point: DecimalString.nullable(),
  reorder_quantity: DecimalString.nullable(),
  safety_stock: DecimalString.nullable(),
  lead_time_days: z.number().int().nullable(),
  default_warehouse_id: Uuid.nullable(),
  below_reorder_since: z.string().nullable(),
  version: z.number().int(),
  updated_at: z.string(),
});
export type ItemStockPolicy = z.infer<typeof ItemStockPolicy>;

export const InventoryItemDetail = InventoryItem.extend({
  procurement: z.string(),
  settings: ItemSetting.nullable(),
  identifiers: z.array(ItemIdentifier),
  stock_policies: z.array(ItemStockPolicy),
  by_site: z.array(z.object({ site_id: Uuid, totals: StockTotals })),
});
export type InventoryItemDetail = z.infer<typeof InventoryItemDetail>;

export const LookupResult = z.object({
  code: z.string(),
  matches: z.array(
    z.object({
      kind: z.enum(['item', 'identifier', 'lot', 'serial']),
      item: InventoryItemRef,
      lot_id: Uuid.nullable(),
      serial_id: Uuid.nullable(),
      label: z.string(),
    }),
  ),
});
export type LookupResult = z.infer<typeof LookupResult>;

export const CompatiblePart = z.object({
  item: InventoryItemRef,
  matched_by: CompatibilityTarget,
  available: DecimalString,
});
export type CompatiblePart = z.infer<typeof CompatiblePart>;

// -- warehouses and locations --------------------------------------------------------------------
export const CreateWarehouseBody = z.strictObject({
  site_id: Uuid,
  code: Code,
  name: Name,
  warehouse_type: WarehouseType,
  address: z.string().max(1000).nullish(),
  description: Text.nullish(),
});
export type CreateWarehouseBody = z.input<typeof CreateWarehouseBody>;
export const UpdateWarehouseBody = z.strictObject({
  name: Name.optional(),
  warehouse_type: WarehouseType.optional(),
  address: z.string().max(1000).nullable().optional(),
  description: Text.nullable().optional(),
});
export type UpdateWarehouseBody = z.input<typeof UpdateWarehouseBody>;
export const Warehouse = z.object({
  id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  warehouse_type: WarehouseType,
  address: z.string().nullable(),
  description: z.string().nullable(),
  status: InventoryCatalogStatus,
  location_count: z.number().int(),
  stock_lines: z.number().int(),
  value: DecimalString.nullable(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Warehouse = z.infer<typeof Warehouse>;
export const WarehouseListQuery = z.object({
  site_id: Uuid.optional(),
  warehouse_type: WarehouseType.optional(),
  status: InventoryCatalogStatus.optional(),
  q: z.string().max(100).optional(),
});

export const CreateLocationBody = z.strictObject({
  parent_id: Uuid.nullish(),
  location_type: StorageLocationType,
  code: z
    .string()
    .trim()
    .min(1)
    .max(30)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Letters, digits, dot, dash, underscore'),
  name: z.string().trim().max(200).nullish(),
  is_storable: z.boolean().optional(),
  capacity_quantity: NonNegative.nullish(),
  capacity_uom: UomCode.nullish(),
  max_weight_kg: NonNegative.nullish(),
  storage_conditions: z.string().max(1000).nullish(),
  allowed_item_types: z.array(ItemType).max(10).default([]),
});
export type CreateLocationBody = z.input<typeof CreateLocationBody>;
export const UpdateLocationBody = z.strictObject({
  name: z.string().trim().max(200).nullable().optional(),
  is_storable: z.boolean().optional(),
  capacity_quantity: NonNegative.nullable().optional(),
  capacity_uom: UomCode.nullable().optional(),
  max_weight_kg: NonNegative.nullable().optional(),
  storage_conditions: z.string().max(1000).nullable().optional(),
  allowed_item_types: z.array(ItemType).max(10).optional(),
});
export type UpdateLocationBody = z.input<typeof UpdateLocationBody>;
export const StorageLocation = z.object({
  id: Uuid,
  site_id: Uuid,
  warehouse_id: Uuid,
  parent_id: Uuid.nullable(),
  location_type: StorageLocationType,
  code: z.string(),
  full_code: z.string(),
  name: z.string(),
  is_storable: z.boolean(),
  capacity_quantity: DecimalString.nullable(),
  capacity_uom: z.string().nullable(),
  max_weight_kg: DecimalString.nullable(),
  storage_conditions: z.string().nullable(),
  allowed_item_types: z.array(z.string()),
  status: LocationStatus,
  stock_lines: z.number().int(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type StorageLocation = z.infer<typeof StorageLocation>;

// -- balances and availability -------------------------------------------------------------------
export const StockBalance = z.object({
  id: Uuid,
  site_id: Uuid,
  item: InventoryItemRef,
  location: LocationRefSummary,
  lot: LotRefSummary.nullable(),
  stock_status: StockStatus,
  on_hand: DecimalString,
  reserved: DecimalString,
  free: DecimalString,
  last_receipt_at: z.string().nullable(),
  last_movement_at: z.string(),
});
export type StockBalance = z.infer<typeof StockBalance>;
export const StockQuery = z.object({
  site_id: Uuid.optional(),
  warehouse_id: Uuid.optional(),
  location_id: Uuid.optional(),
  item_id: Uuid.optional(),
  lot_id: Uuid.optional(),
  stock_status: StockStatus.optional(),
  item_type: z.string().max(200).optional(),
  q: z.string().max(100).optional(),
  positive_only: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  cursor: z.string().optional(),
  limit: Limit(500, 100),
});
export type StockQuery = z.input<typeof StockQuery>;

export const ItemAvailability = z.object({
  item: InventoryItemRef,
  site_id: Uuid,
  on_hand: DecimalString,
  reserved: DecimalString,
  available: DecimalString,
  by_status: z.record(z.string(), DecimalString),
});
export type ItemAvailability = z.infer<typeof ItemAvailability>;
export const StockAvailabilityQuery = z.object({
  site_id: Uuid,
  item_ids: z.string().max(4000).describe('Comma-separated item ids'),
  warehouse_id: Uuid.optional(),
});

export const AvailabilityCheckBody = z.strictObject({
  site_id: Uuid,
  warehouse_id: Uuid.nullish(),
  required_date: IsoDate.nullish(),
  lines: z
    .array(z.strictObject({ item_id: Uuid, quantity: Positive, uom: UomCode.nullish() }))
    .min(1)
    .max(200),
});
export type AvailabilityCheckBody = z.input<typeof AvailabilityCheckBody>;
export const AvailabilityCheckResult = z.object({
  site_id: Uuid,
  sufficient: z.boolean(),
  lines: z.array(
    z.object({
      item: InventoryItemRef,
      requested_quantity: DecimalString,
      uom: z.string(),
      base_quantity: DecimalString,
      available: DecimalString,
      shortage: DecimalString,
      sufficient: z.boolean(),
    }),
  ),
});
export type AvailabilityCheckResult = z.infer<typeof AvailabilityCheckResult>;

// -- movements and ledger ------------------------------------------------------------------------
export const NewLotDetails = z.strictObject({
  supplier_lot_number: z.string().trim().max(100).nullish(),
  manufacturer_lot_number: z.string().trim().max(100).nullish(),
  manufactured_on: IsoDate.nullish(),
  expires_on: IsoDate.nullish(),
});
export type NewLotDetails = z.input<typeof NewLotDetails>;

export const MovementLineInput = z.strictObject({
  item_id: Uuid,
  quantity: Positive,
  /** Defaults to the item's base unit. */
  uom: UomCode.nullish(),
  from_location_id: Uuid.nullish(),
  to_location_id: Uuid.nullish(),
  /** Status taken from (outbound, status change). Default `available`. */
  from_status: StockStatus.nullish(),
  /** Status put into (inbound, status change). Default by rule; explicit needs quality permission. */
  to_status: StockStatus.nullish(),
  lot_id: Uuid.nullish(),
  /** Lot number for inbound stock: an existing lot of the item or a new one. */
  lot_number: z.string().trim().min(1).max(60).nullish(),
  lot: NewLotDetails.nullish(),
  serial_numbers: z.array(z.string().trim().min(1).max(100)).max(1000).nullish(),
  unit_cost: NonNegative.nullish(),
  reason_code: z.string().trim().max(50).nullish(),
  notes: z.string().max(1000).nullish(),
});
export type MovementLineInput = z.input<typeof MovementLineInput>;

export const CreateMovementBody = z.strictObject({
  site_id: Uuid,
  movement_type: MovementType,
  reference_type: InventoryReferenceType.nullish(),
  reference_id: Uuid.nullish(),
  reference_number: z.string().trim().max(100).nullish(),
  production_order_id: Uuid.nullish(),
  machine_id: Uuid.nullish(),
  supplier_code: z.string().trim().max(40).nullish(),
  supplier_name: z.string().trim().max(200).nullish(),
  occurred_at: IsoDateTime.nullish(),
  reason: Reason.nullish(),
  notes: Text.nullish(),
  /** Post immediately (needs inventory.movement.post); false saves a draft. */
  post: z.boolean().default(true),
  /** Integration idempotency: one movement per (source, id). */
  external_source: z.string().trim().max(50).nullish(),
  external_id: z.string().trim().max(200).nullish(),
  lines: z.array(MovementLineInput).min(1).max(200),
});
export type CreateMovementBody = z.input<typeof CreateMovementBody>;
/** Convenience endpoints: the movement type is optional (endpoint default). */
export const CreateTypedMovementBody = CreateMovementBody.extend({
  movement_type: MovementType.optional(),
});
export type CreateTypedMovementBody = z.input<typeof CreateTypedMovementBody>;

export const ReverseMovementBody = z.strictObject({
  reason: RequiredReason,
  occurred_at: IsoDateTime.nullish(),
});
export type ReverseMovementBody = z.input<typeof ReverseMovementBody>;

export const StockMovementLine = z.object({
  id: Uuid,
  line_no: z.number().int(),
  item: InventoryItemRef,
  quantity: DecimalString,
  uom: z.string(),
  conversion_factor: DecimalString,
  base_quantity: DecimalString,
  base_uom: z.string(),
  from_location: LocationRefSummary.nullable(),
  to_location: LocationRefSummary.nullable(),
  from_status: StockStatus.nullable(),
  to_status: StockStatus.nullable(),
  lot: LotRefSummary.nullable(),
  lot_number: z.string().nullable(),
  serial_numbers: z.array(z.string()),
  unit_cost: DecimalString.nullable(),
  reservation_line_id: Uuid.nullable(),
  reason_code: z.string().nullable(),
  notes: z.string().nullable(),
});
export type StockMovementLine = z.infer<typeof StockMovementLine>;

export const LedgerEntry = z.object({
  id: Uuid,
  seq: z.number().int(),
  site_id: Uuid,
  movement_id: Uuid,
  movement_number: z.string(),
  movement_type: MovementType,
  is_reversal: z.boolean(),
  reference_number: z.string().nullable(),
  item: InventoryItemRef,
  location: LocationRefSummary,
  lot: LotRefSummary.nullable(),
  stock_status: StockStatus,
  quantity: DecimalString,
  unit_cost: DecimalString.nullable(),
  value: DecimalString.nullable(),
  balance_after: DecimalString,
  posted_at: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntry>;
export const LedgerQuery = z.object({
  site_id: Uuid.optional(),
  item_id: Uuid.optional(),
  lot_id: Uuid.optional(),
  location_id: Uuid.optional(),
  warehouse_id: Uuid.optional(),
  movement_type: MovementType.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  cursor: z.string().optional(),
  limit: Limit(500, 100),
});
export type LedgerQuery = z.input<typeof LedgerQuery>;

export const StockMovement = z.object({
  id: Uuid,
  site_id: Uuid,
  movement_number: z.string(),
  movement_type: MovementType,
  status: MovementStatus,
  reference_type: z.string().nullable(),
  reference_id: Uuid.nullable(),
  reference_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  reservation_id: Uuid.nullable(),
  adjustment_id: Uuid.nullable(),
  machine_id: Uuid.nullable(),
  is_reversal: z.boolean(),
  reversal_of_id: Uuid.nullable(),
  reversed_by_id: Uuid.nullable(),
  external_source: z.string().nullable(),
  external_id: z.string().nullable(),
  occurred_at: z.string(),
  posted_at: z.string().nullable(),
  posted_by: Uuid.nullable(),
  reason: z.string().nullable(),
  notes: z.string().nullable(),
  line_count: z.number().int(),
  /** Σ base quantity of the lines (mixed units are summed per line's base unit). */
  total_quantity: DecimalString,
  allowed_actions: z.array(z.enum(MOVEMENT_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  created_by: Uuid.nullable(),
});
export type StockMovement = z.infer<typeof StockMovement>;
export const StockMovementDetail = StockMovement.extend({
  lines: z.array(StockMovementLine),
  entries: z.array(LedgerEntry),
});
export type StockMovementDetail = z.infer<typeof StockMovementDetail>;
export const MovementListQuery = z.object({
  site_id: Uuid.optional(),
  movement_type: z.string().max(300).optional().describe('One type or a comma-separated list'),
  status: MovementStatus.optional(),
  item_id: Uuid.optional(),
  reference: z.string().max(100).optional(),
  production_order_id: Uuid.optional(),
  reservation_id: Uuid.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type MovementListQuery = z.input<typeof MovementListQuery>;

// -- lots, serials, traceability -----------------------------------------------------------------
export const CreateLotBody = z.strictObject({
  item_id: Uuid,
  lot_number: z.string().trim().min(1).max(60).nullish(),
  origin: LotOrigin.default('manual'),
  supplier_code: z.string().trim().max(40).nullish(),
  supplier_name: z.string().trim().max(200).nullish(),
  supplier_lot_number: z.string().trim().max(100).nullish(),
  manufacturer_lot_number: z.string().trim().max(100).nullish(),
  manufactured_on: IsoDate.nullish(),
  expires_on: IsoDate.nullish(),
  purchase_order_reference: z.string().trim().max(100).nullish(),
  production_order_id: Uuid.nullish(),
  notes: Text.nullish(),
});
export type CreateLotBody = z.input<typeof CreateLotBody>;
export const UpdateLotBody = z.strictObject({
  supplier_code: z.string().trim().max(40).nullable().optional(),
  supplier_name: z.string().trim().max(200).nullable().optional(),
  supplier_lot_number: z.string().trim().max(100).nullable().optional(),
  manufacturer_lot_number: z.string().trim().max(100).nullable().optional(),
  manufactured_on: IsoDate.nullable().optional(),
  expires_on: IsoDate.nullable().optional(),
  purchase_order_reference: z.string().trim().max(100).nullable().optional(),
  notes: Text.nullable().optional(),
});
export type UpdateLotBody = z.input<typeof UpdateLotBody>;
export const ChangeLotStatusBody = z.strictObject({
  quality_status: StockStatus,
  reason: RequiredReason,
});
export type ChangeLotStatusBody = z.input<typeof ChangeLotStatusBody>;

export const InventoryLot = z.object({
  id: Uuid,
  item: InventoryItemRef,
  lot_number: z.string(),
  origin: LotOrigin,
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  supplier_lot_number: z.string().nullable(),
  manufacturer_lot_number: z.string().nullable(),
  manufactured_on: z.string().nullable(),
  expires_on: z.string().nullable(),
  received_on: z.string().nullable(),
  quality_status: StockStatus,
  status_reason: z.string().nullable(),
  purchase_order_reference: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  notes: z.string().nullable(),
  on_hand: DecimalString,
  reserved: DecimalString,
  expiry_state: ExpiryState,
  days_to_expiry: z.number().int().nullable(),
  version: z.number().int(),
  created_at: z.string(),
});
export type InventoryLot = z.infer<typeof InventoryLot>;
export const LotListQuery = z.object({
  item_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  quality_status: StockStatus.optional(),
  expiry_state: ExpiryState.optional(),
  in_stock: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type LotListQuery = z.input<typeof LotListQuery>;

export const SerialNumber = z.object({
  id: Uuid,
  item: InventoryItemRef,
  serial_number: z.string(),
  lot_id: Uuid.nullable(),
  status: SerialStatus,
  site_id: Uuid.nullable(),
  location: LocationRefSummary.nullable(),
  stock_status: StockStatus.nullable(),
  last_movement_id: Uuid.nullable(),
  updated_at: z.string(),
});
export type SerialNumber = z.infer<typeof SerialNumber>;
export const SerialHistoryEntry = z.object({
  id: Uuid,
  movement_id: Uuid,
  movement_number: z.string(),
  movement_type: MovementType,
  from_location: LocationRefSummary.nullable(),
  to_location: LocationRefSummary.nullable(),
  from_status: z.string().nullable(),
  to_status: z.string(),
  occurred_at: z.string(),
});
export const SerialNumberDetail = SerialNumber.extend({ history: z.array(SerialHistoryEntry) });
export type SerialNumberDetail = z.infer<typeof SerialNumberDetail>;
export const SerialListQuery = z.object({
  item_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  status: SerialStatus.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

export const TraceNode = z.object({
  lot: LotRefSummary,
  item: InventoryItemRef,
  depth: z.number().int(),
  /** The lot this node was reached from (parent for forward, child for backward). */
  via_lot_id: Uuid.nullable(),
  production_order_id: Uuid.nullable(),
  production_order_number: z.string().nullable(),
  quantity: DecimalString.nullable(),
  supplier_code: z.string().nullable(),
  supplier_name: z.string().nullable(),
  supplier_lot_number: z.string().nullable(),
});
export type TraceNode = z.infer<typeof TraceNode>;
export const TraceUsage = z.object({
  lot_id: Uuid,
  lot_number: z.string(),
  movement_id: Uuid,
  movement_number: z.string(),
  movement_type: MovementType,
  reference_type: z.string().nullable(),
  reference_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  quantity: DecimalString,
  posted_at: z.string(),
});
export type TraceUsage = z.infer<typeof TraceUsage>;
export const LotTraceability = z.object({
  lot: InventoryLot,
  backward: z.array(TraceNode),
  forward: z.array(TraceNode),
  /** Outbound movements of the lot and of every forward lot (issues, dispatches, scrap). */
  usages: z.array(TraceUsage),
  /** Receipts of the lot and of every backward lot. */
  receipts: z.array(TraceUsage),
});
export type LotTraceability = z.infer<typeof LotTraceability>;

// -- reservations --------------------------------------------------------------------------------
export const ReservationLineInput = z.strictObject({
  item_id: Uuid,
  quantity: Positive,
  uom: UomCode.nullish(),
  location_id: Uuid.nullish(),
  lot_id: Uuid.nullish(),
  /** Lots expiring before this date are not allocated. */
  expiry_not_before: IsoDate.nullish(),
  /** Reserve a spare part that is not listed as compatible with the machine. */
  compatibility_override_reason: z.string().trim().max(500).nullish(),
});
export type ReservationLineInput = z.input<typeof ReservationLineInput>;
export const CreateReservationBody = z.strictObject({
  site_id: Uuid,
  reference_type: ReservationReferenceType,
  reference_id: Uuid.nullish(),
  reference_number: z.string().trim().max(100).nullish(),
  production_order_id: Uuid.nullish(),
  machine_id: Uuid.nullish(),
  warehouse_id: Uuid.nullish(),
  priority: z.number().int().min(1).max(5).default(3),
  required_date: IsoDate.nullish(),
  expires_at: IsoDateTime.nullish(),
  notes: Text.nullish(),
  /** false keeps a draft; true submits (and allocates when no approval is needed). */
  submit: z.boolean().default(true),
  lines: z.array(ReservationLineInput).min(1).max(200),
});
export type CreateReservationBody = z.input<typeof CreateReservationBody>;
export const ReservationActionBody = z.strictObject({ reason: Reason.nullish() });
export const IssueReservationBody = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        reservation_line_id: Uuid,
        quantity: Positive,
        uom: UomCode.nullish(),
        serial_numbers: z.array(z.string().trim().min(1).max(100)).max(1000).nullish(),
      }),
    )
    .min(1)
    .max(200),
  occurred_at: IsoDateTime.nullish(),
  notes: Text.nullish(),
});
export type IssueReservationBody = z.input<typeof IssueReservationBody>;

export const ReservationAllocation = z.object({
  id: Uuid,
  balance_id: Uuid,
  location: LocationRefSummary,
  lot: LotRefSummary.nullable(),
  allocated_quantity: DecimalString,
  open_quantity: DecimalString,
  issued_quantity: DecimalString,
  status: z.enum(['open', 'closed']),
  allocated_at: z.string(),
});
export type ReservationAllocation = z.infer<typeof ReservationAllocation>;
export const ReservationLine = z.object({
  id: Uuid,
  line_no: z.number().int(),
  item: InventoryItemRef,
  uom: z.string(),
  required_quantity: DecimalString,
  reserved_quantity: DecimalString,
  issued_quantity: DecimalString,
  remaining_quantity: DecimalString,
  shortage_quantity: DecimalString,
  location_id: Uuid.nullable(),
  lot_id: Uuid.nullable(),
  expiry_not_before: z.string().nullable(),
  compatibility_override_reason: z.string().nullable(),
  allocations: z.array(ReservationAllocation),
});
export type ReservationLine = z.infer<typeof ReservationLine>;
export const MaterialReservation = z.object({
  id: Uuid,
  site_id: Uuid,
  reservation_number: z.string(),
  reference_type: ReservationReferenceType,
  reference_id: Uuid.nullable(),
  reference_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  machine_id: Uuid.nullable(),
  warehouse_id: Uuid.nullable(),
  priority: z.number().int(),
  required_date: z.string().nullable(),
  expires_at: z.string().nullable(),
  status: ReservationStatus,
  allocation_status: AllocationStatus,
  requested_by: Uuid.nullable(),
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  release_reason: z.string().nullable(),
  notes: z.string().nullable(),
  line_count: z.number().int(),
  allowed_actions: z.array(z.enum(RESERVATION_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type MaterialReservation = z.infer<typeof MaterialReservation>;
export const MaterialReservationDetail = MaterialReservation.extend({
  lines: z.array(ReservationLine),
});
export type MaterialReservationDetail = z.infer<typeof MaterialReservationDetail>;
export const ReservationListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional().describe('One status or a comma-separated list'),
  reference_type: ReservationReferenceType.optional(),
  production_order_id: Uuid.optional(),
  /** The referenced document (e.g. a maintenance work order id). */
  reference_id: Uuid.optional(),
  item_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});
export type ReservationListQuery = z.input<typeof ReservationListQuery>;
export const IssueReservationResult = z.object({
  reservation: MaterialReservationDetail,
  movement: StockMovement,
});
export type IssueReservationResult = z.infer<typeof IssueReservationResult>;

// -- consumption ---------------------------------------------------------------------------------
const PlanLine = z.strictObject({
  item_id: Uuid,
  planned_quantity: NonNegative,
  uom: UomCode.nullish(),
});
export const CreateConsumptionBody = z.strictObject({
  site_id: Uuid,
  reference_type: ConsumptionReferenceType,
  reference_id: Uuid.nullish(),
  reference_number: z.string().trim().max(100).nullish(),
  production_order_id: Uuid.nullish(),
  notes: Text.nullish(),
  plan: z.array(PlanLine).max(200).default([]),
});
export type CreateConsumptionBody = z.input<typeof CreateConsumptionBody>;
export const SetConsumptionPlanBody = z.strictObject({
  lines: z.array(PlanLine).max(200),
  source: z.enum(['production_order', 'manual']).default('manual'),
});
export type SetConsumptionPlanBody = z.input<typeof SetConsumptionPlanBody>;
export const RecordWastageBody = z.strictObject({
  item_id: Uuid,
  quantity: Positive,
  uom: UomCode.nullish(),
  reason_code: WastageReason,
  notes: z.string().max(1000).nullish(),
});
export type RecordWastageBody = z.input<typeof RecordWastageBody>;
export const ConsumptionReturnBody = z.strictObject({
  lines: z
    .array(
      z.strictObject({
        item_id: Uuid,
        quantity: Positive,
        uom: UomCode.nullish(),
        to_location_id: Uuid,
        lot_id: Uuid.nullish(),
        serial_numbers: z.array(z.string().trim().min(1).max(100)).max(1000).nullish(),
      }),
    )
    .min(1)
    .max(200),
  occurred_at: IsoDateTime.nullish(),
  notes: Text.nullish(),
});
export type ConsumptionReturnBody = z.input<typeof ConsumptionReturnBody>;

export const ConsumptionLine = z.object({
  item: InventoryItemRef,
  uom: z.string(),
  planned_quantity: DecimalString,
  issued_quantity: DecimalString,
  returned_quantity: DecimalString,
  net_quantity: DecimalString,
  wasted_quantity: DecimalString,
  variance_quantity: DecimalString,
  variance_pct: DecimalString.nullable(),
  issued_value: DecimalString.nullable(),
});
export type ConsumptionLine = z.infer<typeof ConsumptionLine>;
export const ConsumptionRecord = z.object({
  id: Uuid,
  site_id: Uuid,
  record_number: z.string(),
  reference_type: ConsumptionReferenceType,
  reference_id: Uuid.nullable(),
  reference_number: z.string().nullable(),
  production_order_id: Uuid.nullable(),
  status: ConsumptionStatus,
  closed_at: z.string().nullable(),
  notes: z.string().nullable(),
  planned_lines: z.number().int(),
  /** Lines whose |variance %| is above 5 or with no plan but consumption. */
  lines_with_variance: z.number().int(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type ConsumptionRecord = z.infer<typeof ConsumptionRecord>;
export const ConsumptionWastage = z.object({
  id: Uuid,
  item: InventoryItemRef,
  quantity: DecimalString,
  reason_code: WastageReason,
  notes: z.string().nullable(),
  recorded_by: Uuid,
  recorded_at: z.string(),
});
export type ConsumptionWastage = z.infer<typeof ConsumptionWastage>;
export const ConsumptionRecordDetail = ConsumptionRecord.extend({
  lines: z.array(ConsumptionLine),
  wastage: z.array(ConsumptionWastage),
  movements: z.array(StockMovement),
});
export type ConsumptionRecordDetail = z.infer<typeof ConsumptionRecordDetail>;
export const ConsumptionListQuery = z.object({
  site_id: Uuid.optional(),
  status: ConsumptionStatus.optional(),
  reference_type: ConsumptionReferenceType.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

// -- adjustments ---------------------------------------------------------------------------------
export const AdjustmentLineInput = z.strictObject({
  item_id: Uuid,
  location_id: Uuid,
  lot_id: Uuid.nullish(),
  /** Positive delta of a lot item may name a new lot. */
  lot_number: z.string().trim().min(1).max(60).nullish(),
  stock_status: StockStatus.default('available'),
  /** Count adjustments: the counted quantity. */
  counted_quantity: NonNegative.nullish(),
  /** Delta adjustments: signed change. */
  quantity_delta: Decimal.nullish(),
  uom: UomCode.nullish(),
  unit_cost: NonNegative.nullish(),
  serial_numbers: z.array(z.string().trim().min(1).max(100)).max(1000).nullish(),
  notes: z.string().max(1000).nullish(),
});
export type AdjustmentLineInput = z.input<typeof AdjustmentLineInput>;
export const CreateAdjustmentBody = z.strictObject({
  site_id: Uuid,
  adjustment_type: AdjustmentType,
  reason_code: AdjustmentReason,
  warehouse_id: Uuid.nullish(),
  notes: Text.nullish(),
  lines: z.array(AdjustmentLineInput).max(500).default([]),
  /** Count sheet: add a line per balance in this scope with its expected quantity. */
  populate: z
    .strictObject({
      warehouse_id: Uuid,
      location_id: Uuid.nullish(),
      item_type: ItemType.nullish(),
      item_id: Uuid.nullish(),
    })
    .nullish(),
});
export type CreateAdjustmentBody = z.input<typeof CreateAdjustmentBody>;
export const UpdateAdjustmentBody = z.strictObject({
  reason_code: AdjustmentReason.optional(),
  notes: Text.nullable().optional(),
  lines: z.array(AdjustmentLineInput).max(500).optional(),
});
export type UpdateAdjustmentBody = z.input<typeof UpdateAdjustmentBody>;
export const AdjustmentDecisionBody = z.strictObject({ note: Reason.nullish() });

export const StockAdjustmentLine = z.object({
  id: Uuid,
  line_no: z.number().int(),
  item: InventoryItemRef,
  location: LocationRefSummary,
  lot: LotRefSummary.nullable(),
  lot_number: z.string().nullable(),
  stock_status: StockStatus,
  expected_quantity: DecimalString.nullable(),
  counted_quantity: DecimalString.nullable(),
  quantity_delta: DecimalString.nullable(),
  posted_delta: DecimalString.nullable(),
  unit_cost: DecimalString.nullable(),
  value: DecimalString.nullable(),
  serial_numbers: z.array(z.string()),
  notes: z.string().nullable(),
});
export type StockAdjustmentLine = z.infer<typeof StockAdjustmentLine>;
export const StockAdjustment = z.object({
  id: Uuid,
  site_id: Uuid,
  adjustment_number: z.string(),
  adjustment_type: AdjustmentType,
  reason_code: AdjustmentReason,
  warehouse_id: Uuid.nullable(),
  status: AdjustmentStatus,
  requires_approval: z.boolean(),
  approval_rule: z.string().nullable(),
  total_quantity_delta: DecimalString.nullable(),
  total_value: DecimalString.nullable(),
  submitted_by: Uuid.nullable(),
  submitted_at: z.string().nullable(),
  decided_by: Uuid.nullable(),
  decided_at: z.string().nullable(),
  decision_note: z.string().nullable(),
  posted_by: Uuid.nullable(),
  posted_at: z.string().nullable(),
  movement_id: Uuid.nullable(),
  notes: z.string().nullable(),
  line_count: z.number().int(),
  allowed_actions: z.array(z.enum(ADJUSTMENT_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  created_by: Uuid.nullable(),
  updated_at: z.string(),
});
export type StockAdjustment = z.infer<typeof StockAdjustment>;
export const StockAdjustmentDetail = StockAdjustment.extend({
  lines: z.array(StockAdjustmentLine),
});
export type StockAdjustmentDetail = z.infer<typeof StockAdjustmentDetail>;
export const StockAdjustmentListQuery = z.object({
  site_id: Uuid.optional(),
  status: z.string().max(200).optional(),
  reason_code: AdjustmentReason.optional(),
  cursor: z.string().optional(),
  limit: Limit(),
});

// -- reports and dashboard -----------------------------------------------------------------------
export const InventoryReportQuery = z.object({
  site_id: Uuid.optional(),
  warehouse_id: Uuid.optional(),
  item_type: z.string().max(200).optional(),
  item_id: Uuid.optional(),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  limit: Limit(2000, 500),
});
export type InventoryReportQuery = z.input<typeof InventoryReportQuery>;

export const StockSummaryRow = z.object({
  item: InventoryItemRef,
  site_id: Uuid,
  on_hand: DecimalString,
  reserved: DecimalString,
  available: DecimalString,
  quarantine: DecimalString,
  inspection: DecimalString,
  blocked: DecimalString,
  rejected: DecimalString,
  average_unit_cost: DecimalString.nullable(),
  value: DecimalString.nullable(),
  reorder_point: DecimalString.nullable(),
  stock_state: StockState,
});
export type StockSummaryRow = z.infer<typeof StockSummaryRow>;
export const ValuationRow = z.object({
  site_id: Uuid,
  item: InventoryItemRef,
  quantity: DecimalString,
  average_unit_cost: DecimalString,
  value: DecimalString,
  by_warehouse: z.array(
    z.object({
      warehouse_id: Uuid,
      warehouse_code: z.string(),
      quantity: DecimalString,
      value: DecimalString,
    }),
  ),
});
export type ValuationRow = z.infer<typeof ValuationRow>;
export const MovementReportRow = z.object({
  day: z.string(),
  movement_type: MovementType,
  movements: z.number().int(),
  entries: z.number().int(),
  quantity_in: DecimalString,
  quantity_out: DecimalString,
  value_in: DecimalString.nullable(),
  value_out: DecimalString.nullable(),
});
export type MovementReportRow = z.infer<typeof MovementReportRow>;
export const ConsumptionReportRow = z.object({
  record_id: Uuid,
  record_number: z.string(),
  reference_type: z.string(),
  reference_number: z.string().nullable(),
  site_id: Uuid,
  status: ConsumptionStatus,
  line: ConsumptionLine,
});
export type ConsumptionReportRow = z.infer<typeof ConsumptionReportRow>;
export const ExpiryReportRow = z.object({
  lot: InventoryLot,
  site_id: Uuid.nullable(),
  on_hand: DecimalString,
  value: DecimalString.nullable(),
});
export type ExpiryReportRow = z.infer<typeof ExpiryReportRow>;
export const AGING_BUCKETS = ['0-30', '31-60', '61-90', '91-180', '181-365', '>365'] as const;
export const AgingRow = z.object({
  item: InventoryItemRef,
  site_id: Uuid,
  buckets: z.record(z.string(), DecimalString),
  on_hand: DecimalString,
  oldest_days: z.number().int().nullable(),
});
export type AgingRow = z.infer<typeof AgingRow>;
export const TurnoverRow = z.object({
  item: InventoryItemRef,
  site_id: Uuid,
  opening_value: DecimalString,
  closing_value: DecimalString,
  average_value: DecimalString,
  consumed_value: DecimalString,
  consumed_quantity: DecimalString,
  turnover: DecimalString.nullable(),
  days_of_supply: DecimalString.nullable(),
});
export type TurnoverRow = z.infer<typeof TurnoverRow>;
export const ReorderRow = z.object({
  item: InventoryItemRef,
  site_id: Uuid,
  available: DecimalString,
  on_hand: DecimalString,
  reserved: DecimalString,
  reorder_point: DecimalString,
  safety_stock: DecimalString.nullable(),
  max_quantity: DecimalString.nullable(),
  suggested_quantity: DecimalString,
  below_since: z.string().nullable(),
  lead_time_days: z.number().int().nullable(),
  preferred_supplier: z
    .object({
      supplier_code: z.string(),
      supplier_name: z.string(),
      lead_time_days: z.number().int().nullable(),
    })
    .nullable(),
});
export type ReorderRow = z.infer<typeof ReorderRow>;
export const VarianceRow = z.object({
  source: z.enum(['adjustment', 'consumption']),
  document_id: Uuid,
  document_number: z.string(),
  site_id: Uuid,
  item: InventoryItemRef,
  reason: z.string().nullable(),
  quantity: DecimalString,
  value: DecimalString.nullable(),
  occurred_at: z.string(),
});
export type VarianceRow = z.infer<typeof VarianceRow>;
export const ReportResult = <T extends z.ZodType>(row: T) =>
  z.object({ rows: z.array(row), generated_at: z.string(), truncated: z.boolean() });

export const InventoryDashboardQuery = z.object({ site_id: Uuid.optional() });
export const InventoryDashboard = z.object({
  items: z.number().int(),
  items_in_stock: z.number().int(),
  stock_value: DecimalString.nullable(),
  currency_code: z.string(),
  by_item_type: z.array(
    z.object({
      item_type: z.string(),
      items: z.number().int(),
      on_hand_lines: z.number().int(),
      value: DecimalString.nullable(),
    }),
  ),
  low_stock: z.number().int(),
  out_of_stock: z.number().int(),
  reserved_lines: z.number().int(),
  reserved_value: DecimalString.nullable(),
  restricted_lines: z.number().int(),
  restricted_value: DecimalString.nullable(),
  expiring_lots: z.number().int(),
  expired_lots: z.number().int(),
  open_reservations: z.number().int(),
  pending_adjustments: z.number().int(),
  draft_movements: z.number().int(),
  movements_by_day: z.array(
    z.object({
      day: z.string(),
      inbound: z.number().int(),
      outbound: z.number().int(),
      internal: z.number().int(),
    }),
  ),
  value_by_warehouse: z.array(
    z.object({
      warehouse_id: Uuid,
      code: z.string(),
      name: z.string(),
      value: DecimalString.nullable(),
    }),
  ),
  recent_movements: z.array(StockMovement),
});
export type InventoryDashboard = z.infer<typeof InventoryDashboard>;

export const IntegrityReport = z.object({
  checked_balances: z.number().int(),
  ledger_drift: z.array(
    z.object({ balance_id: Uuid, on_hand: DecimalString, ledger: DecimalString }),
  ),
  reservation_drift: z.array(
    z.object({ balance_id: Uuid, reserved: DecimalString, allocations: DecimalString }),
  ),
});
export type IntegrityReport = z.infer<typeof IntegrityReport>;

// -- async contract ------------------------------------------------------------------------------
export const WarehouseStateData = z.object({
  warehouse_id: Uuid,
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  warehouse_type: WarehouseType,
  status: InventoryCatalogStatus,
});
export type WarehouseStateData = z.infer<typeof WarehouseStateData>;

/**
 * The unit catalog, published (compacted) so services that accept quantities in other units
 * (product definition, procurement) convert exactly as inventory does (@mom/kernel `uom`).
 */
export const UomStateData = z.object({
  uom_id: Uuid,
  code: z.string(),
  name: z.string(),
  dimension: UomDimension,
  decimals: z.number().int(),
  status: InventoryCatalogStatus,
});
export type UomStateData = z.infer<typeof UomStateData>;
/** `1 from_uom = factor × to_uom`, for one item or (item_id null) every item. */
export const UomConversionStateData = z.object({
  conversion_id: Uuid,
  item_id: Uuid.nullable(),
  from_uom: z.string(),
  to_uom: z.string(),
  factor: z.string(),
  status: InventoryCatalogStatus,
});
export type UomConversionStateData = z.infer<typeof UomConversionStateData>;

export const INVENTORY_EVENTS = {
  WAREHOUSE_STATE: 'mom.inventory.warehouse.state.v1',
  UOM_STATE: 'mom.inventory.uom.state.v1',
  UOM_CONVERSION_STATE: 'mom.inventory.uom_conversion.state.v1',
  ITEM_SETTINGS_UPDATED: 'mom.inventory.item.settings_updated.v1',
  STOCK_RECEIVED: 'mom.inventory.stock.received.v1',
  STOCK_ISSUED: 'mom.inventory.stock.issued.v1',
  STOCK_TRANSFERRED: 'mom.inventory.stock.transferred.v1',
  STOCK_ADJUSTED: 'mom.inventory.stock.adjusted.v1',
  STOCK_SCRAPPED: 'mom.inventory.stock.scrapped.v1',
  STOCK_STATUS_CHANGED: 'mom.inventory.stock.status_changed.v1',
  STOCK_MOVEMENT_REVERSED: 'mom.inventory.stock.movement_reversed.v1',
  STOCK_AVAILABILITY_CHANGED: 'mom.inventory.stock.availability_changed.v1',
  STOCK_BELOW_REORDER_LEVEL: 'mom.inventory.stock.below_reorder_level.v1',
  STOCK_DISCREPANCY_DETECTED: 'mom.inventory.stock.discrepancy_detected.v1',
  RESERVATION_CREATED: 'mom.inventory.reservation.created.v1',
  RESERVATION_ALLOCATED: 'mom.inventory.reservation.allocated.v1',
  RESERVATION_SHORTAGE_DETECTED: 'mom.inventory.reservation.shortage_detected.v1',
  RESERVATION_ISSUED: 'mom.inventory.reservation.issued.v1',
  RESERVATION_RELEASED: 'mom.inventory.reservation.released.v1',
  RESERVATION_CANCELLED: 'mom.inventory.reservation.cancelled.v1',
  RESERVATION_EXPIRED: 'mom.inventory.reservation.expired.v1',
  MATERIAL_CONSUMED: 'mom.inventory.consumption.material_consumed.v1',
  MATERIAL_RETURNED: 'mom.inventory.consumption.material_returned.v1',
  WASTAGE_RECORDED: 'mom.inventory.consumption.wastage_recorded.v1',
  CONSUMPTION_CLOSED: 'mom.inventory.consumption.closed.v1',
  LOT_CREATED: 'mom.inventory.lot.created.v1',
  LOT_STATUS_CHANGED: 'mom.inventory.lot.status_changed.v1',
  LOT_EXPIRING: 'mom.inventory.lot.expiring.v1',
  LOT_EXPIRED: 'mom.inventory.lot.expired.v1',
  LOT_QUALITY_INSTRUCTION_PROCESSED: 'mom.inventory.lot.quality_instruction_processed.v1',
  STOCK_PROCUREMENT_RECEIPT_PROCESSED: 'mom.inventory.stock.procurement_receipt_processed.v1',
  ADJUSTMENT_POSTED: 'mom.inventory.adjustment.posted.v1',
} as const;

export const INVENTORY_TOPICS = {
  WAREHOUSE_EVENTS: 'mom.inventory.warehouse.events.v1',
  WAREHOUSE_STATE: 'mom.inventory.warehouse.state.v1',
  UOM_STATE: 'mom.inventory.uom.state.v1',
  UOM_CONVERSION_STATE: 'mom.inventory.uom_conversion.state.v1',
  ITEM_EVENTS: 'mom.inventory.item.events.v1',
  STOCK_EVENTS: 'mom.inventory.stock.events.v1',
  RESERVATION_EVENTS: 'mom.inventory.reservation.events.v1',
  CONSUMPTION_EVENTS: 'mom.inventory.consumption.events.v1',
  LOT_EVENTS: 'mom.inventory.lot.events.v1',
  ADJUSTMENT_EVENTS: 'mom.inventory.adjustment.events.v1',
} as const;
