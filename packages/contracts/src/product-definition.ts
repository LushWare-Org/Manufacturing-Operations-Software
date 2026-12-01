/** product-definition-service public contract: REST resources and published state. */
import { z } from 'zod';
import { Uuid } from './common';

export const ItemType = z.enum([
  'raw',
  'component',
  'semi_finished',
  'finished',
  'spare',
  'consumable',
  'packaging',
  'tool',
]);
export type ItemType = z.infer<typeof ItemType>;

export const TrackingMode = z.enum(['none', 'lot', 'serial']);
export type TrackingMode = z.infer<typeof TrackingMode>;

export const ProcurementType = z.enum(['make', 'buy', 'both']);
export type ProcurementType = z.infer<typeof ProcurementType>;

export const ItemStatus = z.enum(['active', 'blocked', 'obsolete']);
export type ItemStatus = z.infer<typeof ItemStatus>;

export const ITEM_ACTIONS = ['block', 'unblock', 'obsolete'] as const;
export type ItemAction = (typeof ITEM_ACTIONS)[number];

const Attributes = z.record(z.string(), z.unknown());

export const CreateItemBody = z.strictObject({
  code: z
    .string()
    .min(1)
    .max(40)
    .meta({ examples: ['BRK-100'] }),
  name: z
    .string()
    .min(1)
    .max(200)
    .meta({ examples: ['Steel bracket, powder coated'] }),
  item_type: ItemType,
  base_uom: z
    .string()
    .min(1)
    .max(10)
    .meta({ examples: ['EA'] }),
  tracking: TrackingMode.default('none'),
  procurement: ProcurementType.nullish(),
  description: z.string().max(4000).nullish(),
  shelf_life_days: z.number().int().nullish(),
  attributes: Attributes.default({}),
});
export type CreateItemBody = z.input<typeof CreateItemBody>;

export const CLEARABLE_ITEM_FIELDS = ['description', 'shelf_life_days'] as const;

/** Partial update. Omitted fields are unchanged; list fields in `clear` to null them. */
export const UpdateItemBody = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(4000).optional(),
  procurement: ProcurementType.optional(),
  shelf_life_days: z.number().int().optional(),
  attributes: Attributes.optional(),
  clear: z.array(z.enum(CLEARABLE_ITEM_FIELDS)).default([]),
});
export type UpdateItemBody = z.input<typeof UpdateItemBody>;

export const Item = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  item_type: ItemType,
  base_uom: z.string(),
  tracking: TrackingMode,
  procurement: ProcurementType,
  status: ItemStatus,
  shelf_life_days: z.number().int().nullable(),
  attributes: Attributes,
  allowed_actions: z.array(z.enum(ITEM_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Item = z.infer<typeof Item>;

export const ItemListQuery = z.object({
  item_type: ItemType.optional(),
  status: ItemStatus.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type ItemListQuery = z.input<typeof ItemListQuery>;

/** Read-only projection of organization's sites, kept from mom.organization.site.state.v1. */
export const SiteRef = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  time_zone: z.string(),
  status: z.string(),
  version: z.number().int(),
  synced_at: z.string(),
});
export type SiteRef = z.infer<typeof SiteRef>;

// -- async contract (docs/09 §9.8) ------------------------------------------------------------
export const PRODUCT_DEFINITION_EVENTS = {
  ITEM_CREATED: 'mom.product_definition.item.created.v1',
  ITEM_UPDATED: 'mom.product_definition.item.updated.v1',
  ITEM_STATUS_CHANGED: 'mom.product_definition.item.status_changed.v1',
  ITEM_STATE: 'mom.product_definition.item.state.v1',
} as const;

export const PRODUCT_DEFINITION_TOPICS = {
  ITEM_EVENTS: 'mom.product_definition.item.events.v1',
  ITEM_STATE: 'mom.product_definition.item.state.v1',
} as const;
