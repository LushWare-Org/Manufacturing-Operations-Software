/**
 * Item: the single master for everything stocked or made (docs/02 Module 1).
 *
 * Raw materials, components, semi-finished and finished goods, spares,
 * consumables, packaging and tools are all Items, distinguished by `itemType`.
 * Variants (template + attributes) arrive with BOMs in Phase 2.
 *
 * Framework-free: no NestJS, Drizzle or database imports here.
 */
import type {
  ItemAction,
  ItemStatus,
  ItemType,
  ProcurementType,
  TrackingMode,
} from '@mom/contracts';
import {
  AggregateRoot,
  ErrorCollector,
  InvalidStateTransition,
  StateMachine,
  uuid7,
  type AggregateMeta,
  type JsonObject,
} from '@mom/kernel';

export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9._/-]{0,39}$/;
export const UOM_PATTERN = /^[A-Z0-9]{1,10}$/;
export const MAX_ATTRIBUTES = 50;

export const ITEM_LIFECYCLE = new StateMachine<ItemStatus, ItemAction>('Item', [
  { action: 'block', from: ['active'], to: 'blocked' },
  { action: 'unblock', from: ['blocked'], to: 'active' },
  { action: 'obsolete', from: ['active', 'blocked'], to: 'obsolete' },
]);

// Item types normally manufactured in-house versus purchased; used to default
// procurement and to reject contradictory combinations.
const MAKE_TYPES: ItemType[] = ['semi_finished', 'finished'];
const BUY_ONLY_TYPES: ItemType[] = ['raw', 'spare', 'consumable'];

const META: AggregateMeta = {
  aggregateType: 'Item',
  eventPrefix: 'mom.product_definition.item',
  // Items are reference data for inventory, production, procurement, ...
  publishesState: true,
};

export interface ItemState {
  id: string;
  tenantId: string;
  code: string;
  name: string;
  description: string | null;
  itemType: ItemType;
  baseUom: string;
  tracking: TrackingMode;
  procurement: ProcurementType;
  status: ItemStatus;
  shelfLifeDays: number | null;
  attributes: Record<string, unknown>;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export type ClearableField = 'description' | 'shelf_life_days';

function validateCommon(
  errors: ErrorCollector,
  input: {
    name: string;
    procurement: ProcurementType;
    itemType: ItemType;
    shelfLifeDays: number | null;
    attributes: Record<string, unknown>;
  },
): void {
  const name = input.name.trim();
  if (!name) errors.add('name', 'Name is required', 'REQUIRED');
  else if (name.length > 200) errors.add('name', 'Name must be at most 200 characters', 'TOO_LONG');
  if (BUY_ONLY_TYPES.includes(input.itemType) && input.procurement === 'make') {
    errors.add(
      'procurement',
      `Item type ${input.itemType} cannot be make-only`,
      'PROCUREMENT_TYPE_MISMATCH',
    );
  }
  if (input.shelfLifeDays !== null && input.shelfLifeDays <= 0) {
    errors.add('shelf_life_days', 'Shelf life must be positive', 'OUT_OF_RANGE');
  }
  if (Object.keys(input.attributes).length > MAX_ATTRIBUTES) {
    errors.add('attributes', `At most ${MAX_ATTRIBUTES} custom attributes`, 'TOO_MANY');
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export class Item extends AggregateRoot {
  readonly meta = META;
  code: string;
  name: string;
  description: string | null;
  itemType: ItemType;
  baseUom: string;
  tracking: TrackingMode;
  procurement: ProcurementType;
  status: ItemStatus;
  shelfLifeDays: number | null;
  attributes: Record<string, unknown>;
  readonly createdAt: Date;
  updatedAt: Date;

  private constructor(s: ItemState) {
    super(s.id, s.tenantId, s.version);
    this.code = s.code;
    this.name = s.name;
    this.description = s.description;
    this.itemType = s.itemType;
    this.baseUom = s.baseUom;
    this.tracking = s.tracking;
    this.procurement = s.procurement;
    this.status = s.status;
    this.shelfLifeDays = s.shelfLifeDays;
    this.attributes = s.attributes;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
  }

  static rehydrate(state: ItemState): Item {
    return new Item(state);
  }

  // -- creation ----------------------------------------------------------------------------

  static create(input: {
    tenantId: string;
    code: string;
    name: string;
    itemType: ItemType;
    baseUom: string;
    now: Date;
    tracking?: TrackingMode;
    procurement?: ProcurementType | null;
    description?: string | null;
    shelfLifeDays?: number | null;
    attributes?: Record<string, unknown>;
  }): Item {
    const code = input.code.trim().toUpperCase();
    const baseUom = input.baseUom.trim().toUpperCase();
    const tracking = input.tracking ?? 'none';
    const procurement = input.procurement ?? (MAKE_TYPES.includes(input.itemType) ? 'make' : 'buy');
    const shelfLifeDays = input.shelfLifeDays ?? null;
    const attributes = { ...(input.attributes ?? {}) };

    const errors = new ErrorCollector();
    if (!CODE_PATTERN.test(code))
      errors.add('code', "1-40 chars: A-Z, 0-9, '.', '_', '/', '-'", 'INVALID_CODE');
    validateCommon(errors, {
      name: input.name,
      procurement,
      itemType: input.itemType,
      shelfLifeDays,
      attributes,
    });
    if (!UOM_PATTERN.test(baseUom))
      errors.add('base_uom', 'Unit of measure code: 1-10 chars A-Z/0-9', 'INVALID_UOM');
    if (shelfLifeDays !== null && tracking === 'none') {
      errors.add(
        'shelf_life_days',
        'Shelf life requires lot or serial tracking (expiry is tracked per lot)',
        'SHELF_LIFE_REQUIRES_TRACKING',
      );
    }
    errors.throwIfAny('Invalid item');

    const item = new Item({
      id: uuid7(),
      tenantId: input.tenantId,
      code,
      name: input.name.trim(),
      description: input.description ?? null,
      itemType: input.itemType,
      baseUom,
      tracking,
      procurement,
      status: 'active',
      shelfLifeDays,
      attributes,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
    });
    item.markNew();
    item.recordTransition('create', null, item.status, input.now);
    item.recordEvent('created', input.now, item.snapshot());
    return item;
  }

  // -- behaviour ---------------------------------------------------------------------------

  /**
   * Change descriptive/planning attributes.
   *
   * `code`, `baseUom`, `itemType` and `tracking` are deliberately immutable here:
   * once stock or BOMs reference an item, changing them would corrupt history.
   * Those changes will go through a dedicated, guarded command when inventory exists.
   */
  updateDetails(input: {
    now: Date;
    name?: string;
    description?: string;
    procurement?: ProcurementType;
    shelfLifeDays?: number;
    attributes?: Record<string, unknown>;
    clear?: ClearableField[];
  }): void {
    if (this.status === 'obsolete') {
      throw new InvalidStateTransition('Obsolete items cannot be modified', {
        code: 'ITEM_OBSOLETE',
      });
    }
    const clear = new Set(input.clear ?? []);
    const next = {
      name: input.name !== undefined ? input.name.trim() : this.name,
      description: clear.has('description') ? null : (input.description ?? this.description),
      procurement: input.procurement ?? this.procurement,
      shelfLifeDays: clear.has('shelf_life_days')
        ? null
        : (input.shelfLifeDays ?? this.shelfLifeDays),
      attributes: input.attributes !== undefined ? { ...input.attributes } : this.attributes,
    };

    const errors = new ErrorCollector();
    validateCommon(errors, { ...next, itemType: this.itemType });
    if (next.shelfLifeDays !== null && this.tracking === 'none') {
      errors.add(
        'shelf_life_days',
        'Shelf life requires lot or serial tracking',
        'SHELF_LIFE_REQUIRES_TRACKING',
      );
    }
    errors.throwIfAny('Invalid item');

    const fields: [keyof typeof next, string][] = [
      ['name', 'name'],
      ['description', 'description'],
      ['procurement', 'procurement'],
      ['shelfLifeDays', 'shelf_life_days'],
      ['attributes', 'attributes'],
    ];
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, wireName] of fields) {
      if (!same(this[field], next[field])) {
        changes[wireName] = { from: this[field], to: next[field] };
        (this as Record<string, unknown>)[field] = next[field];
      }
    }
    if (Object.keys(changes).length > 0) {
      this.updatedAt = input.now;
      this.recordEvent('updated', input.now, { item_id: this.id, code: this.code, changes });
    }
  }

  /** Lifecycle action: block | unblock | obsolete. */
  apply(action: string, now: Date, reason: string | null = null): void {
    const previous = this.status;
    this.status = ITEM_LIFECYCLE.target(previous, action);
    this.updatedAt = now;
    this.recordTransition(action, previous, this.status, now, reason);
    this.recordEvent('status_changed', now, {
      item_id: this.id,
      code: this.code,
      action,
      from: previous,
      to: this.status,
      reason,
    });
  }

  get allowedActions(): ItemAction[] {
    return ITEM_LIFECYCLE.allowedActions(this.status);
  }

  override stateSnapshot(): JsonObject {
    return this.snapshot();
  }

  snapshot(): JsonObject {
    return {
      item_id: this.id,
      code: this.code,
      name: this.name,
      item_type: this.itemType,
      base_uom: this.baseUom,
      tracking: this.tracking,
      procurement: this.procurement,
      status: this.status,
      shelf_life_days: this.shelfLifeDays,
      attributes: this.attributes as JsonObject,
    };
  }
}
