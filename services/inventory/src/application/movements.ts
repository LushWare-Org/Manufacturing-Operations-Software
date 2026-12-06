/**
 * Stock movements (plan §5.2–5.4): create (draft or posted), post, cancel, reverse. Every
 * movement type has the same shape; convenience endpoints only restrict and default the type.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  CreateTypedMovementBody,
  MOVEMENT_ENDPOINT_TYPES,
  ReverseMovementBody,
  type MovementLineInput,
  type MovementType,
  type StockStatus,
} from '@mom/contracts';
import { VersionConflict } from '@mom/kernel';
import { defineCommand, type CommandContext, type Queryable } from '@mom/service-kit';
import { fmt } from '../domain/quantities';
import { checkReference, direction, InventoryRecord } from '../domain/rules';
import { one } from '../infrastructure/sql';
import {
  authorize,
  canSeeValue,
  conflict,
  findLots,
  getItem,
  guardedUpdate,
  invalid,
  PERMISSIONS as P,
  requireActiveSite,
  toBaseQuantity,
  type ItemRow,
} from './common';
import { commandEnv } from './events';
import {
  getMovementRow,
  insertMovement,
  postMovement,
  reverseMovement,
  type NewLine,
} from './ledger';
import { movementDetail } from './queries';

export const ENDPOINTS = Object.keys(
  MOVEMENT_ENDPOINT_TYPES,
) as (keyof typeof MOVEMENT_ENDPOINT_TYPES)[];

/** Expected version from If-Match, checked against a row (lifecycle actions). */
export function checkVersion(ctx: CommandContext, version: number, label: string): void {
  const expected = ctx.meta.expectedVersion;
  if (expected !== null && expected !== version) {
    throw new VersionConflict(
      `${label} was modified (expected version ${expected}, current ${version})`,
      {
        details: { expected_version: expected, current_version: version },
      },
    );
  }
}

export async function requireOrder(
  db: Queryable,
  orderId: string,
  siteId: string,
  field = 'production_order_id',
) {
  const order = await one<{
    id: string;
    site_id: string;
    order_number: string;
    status: string;
    item_id: string;
  }>(
    db,
    sql`SELECT id, site_id, order_number, status, item_id FROM inventory.production_order_ref WHERE id = ${orderId}`,
  );
  if (!order) throw invalid('ORDER_NOT_FOUND', 'Production order not found', field);
  if (order.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The production order belongs to another plant', field);
  return order;
}

export async function requireMachine(
  db: Queryable,
  machineId: string,
  siteId: string,
  field = 'machine_id',
) {
  const machine = await one<{
    id: string;
    site_id: string;
    machine_code: string;
    name: string;
    category_id: string;
  }>(
    db,
    sql`SELECT id, site_id, machine_code, name, category_id FROM inventory.machine_ref WHERE id = ${machineId}`,
  );
  if (!machine) throw invalid('MACHINE_NOT_FOUND', 'Machine not found', field);
  if (machine.site_id !== siteId)
    throw invalid('WRONG_PLANT', 'The machine belongs to another plant', field);
  return machine;
}

/** Validate the line shape for the movement type and convert to base units. */
export async function prepareLines(
  ctx: CommandContext,
  type: MovementType,
  siteId: string,
  input: MovementLineInput[],
): Promise<NewLine[]> {
  const dir = direction(type);
  const lots = await findLots(
    ctx.tx,
    input.map((l) => l.lot_id ?? null),
  );
  const out: NewLine[] = [];
  for (const [i, l] of input.entries()) {
    const f = `lines.${i}`;
    const item: ItemRow = await getItem(ctx.tx, l.item_id, `${f}.item_id`);
    const qty = await toBaseQuantity(ctx.tx, item, String(l.quantity), l.uom, `${f}.quantity`);
    const needsFrom = dir === 'out' || dir === 'transfer' || dir === 'status';
    const needsTo = dir === 'in' || dir === 'transfer';
    if (needsFrom && !l.from_location_id)
      throw invalid('LOCATION_REQUIRED', 'A source location is required', `${f}.from_location_id`);
    if (needsTo && !l.to_location_id)
      throw invalid(
        'LOCATION_REQUIRED',
        'A destination location is required',
        `${f}.to_location_id`,
      );
    if (dir === 'status' && !l.to_status)
      throw invalid('INVALID_MOVEMENT', 'The new status is required', `${f}.to_status`);
    if (item.tracking !== 'lot' && (l.lot_id || l.lot_number)) {
      throw invalid('LOT_NOT_ALLOWED', `Item ${item.code} is not lot-tracked`, `${f}.lot_id`);
    }
    if (l.lot_id) {
      const lot = lots.get(l.lot_id);
      if (!lot) throw invalid('LOT_NOT_FOUND', 'Lot not found', `${f}.lot_id`);
      if (lot.item_id !== item.id)
        throw invalid('LOT_ITEM_MISMATCH', 'The lot belongs to another item', `${f}.lot_id`);
    }
    if (dir === 'in' && item.tracking === 'lot' && !l.lot_id && !l.lot_number) {
      throw invalid('LOT_REQUIRED', `Item ${item.code} needs a lot number`, `${f}.lot_number`);
    }
    if (item.tracking === 'serial') {
      const serials = l.serial_numbers ?? [];
      if (serials.length === 0)
        throw invalid(
          'SERIALS_REQUIRED',
          `Item ${item.code} needs serial numbers`,
          `${f}.serial_numbers`,
        );
      if (!qty.base.equals(serials.length)) {
        throw invalid(
          'SERIAL_COUNT_MISMATCH',
          `Quantity ${fmt(qty.base)} ${item.base_uom} does not match ${serials.length} serial numbers`,
          `${f}.serial_numbers`,
        );
      }
    } else if ((l.serial_numbers ?? []).length > 0) {
      throw invalid(
        'SERIALS_NOT_ALLOWED',
        `Item ${item.code} is not serial-tracked`,
        `${f}.serial_numbers`,
      );
    }
    // Choosing the quality status of stock is a quality decision.
    const explicitStatus = (dir === 'in' && l.to_status) || dir === 'status';
    if (explicitStatus && !ctx.principal.can(P.QUALITY_MANAGE, siteId)) {
      throw invalid(
        'STATUS_PERMISSION',
        `Setting a stock status needs ${P.QUALITY_MANAGE}`,
        `${f}.to_status`,
      );
    }
    out.push({
      item_id: item.id,
      quantity: fmt(qty.quantity),
      uom: qty.uom,
      conversion_factor: qty.factor.toFixed(),
      base_quantity: fmt(qty.base),
      base_uom: item.base_uom,
      from_location_id: needsFrom ? l.from_location_id : null,
      to_location_id: needsTo ? l.to_location_id : null,
      from_status: needsFrom ? ((l.from_status ?? 'available') as StockStatus) : null,
      to_status: dir === 'in' || dir === 'status' ? (l.to_status ?? null) : null,
      lot_id: l.lot_id ?? null,
      lot_number: l.lot_number ?? (l.lot_id ? (lots.get(l.lot_id)?.lot_number ?? null) : null),
      lot_details: l.lot
        ? {
            supplier_lot_number: l.lot.supplier_lot_number ?? null,
            manufacturer_lot_number: l.lot.manufacturer_lot_number ?? null,
            manufactured_on: l.lot.manufactured_on ?? null,
            expires_on: l.lot.expires_on ?? null,
          }
        : null,
      serial_numbers: l.serial_numbers ?? [],
      unit_cost:
        dir === 'in' && l.unit_cost !== undefined && l.unit_cost !== null
          ? String(l.unit_cost)
          : null,
      reason_code: l.reason_code ?? null,
      notes: l.notes ?? null,
    });
  }
  return out;
}

const CreatePayload = CreateTypedMovementBody.extend({
  endpoint: z.enum(ENDPOINTS as [string, ...string[]]).optional(),
});

export const CreateMovement = defineCommand({
  type: 'inventory.CreateMovement.v1',
  permission: P.MOVEMENT_CREATE,
  schema: CreatePayload,
  successStatus: 201,
  async handle(body, ctx) {
    const endpoint = body.endpoint as keyof typeof MOVEMENT_ENDPOINT_TYPES | undefined;
    const allowed: readonly MovementType[] | null = endpoint
      ? MOVEMENT_ENDPOINT_TYPES[endpoint]
      : null;
    const type = (body.movement_type ?? allowed?.[0]) as MovementType | undefined;
    if (!type) throw invalid('INVALID_MOVEMENT', 'movement_type is required', 'movement_type');
    if (allowed && !allowed.includes(type)) {
      throw invalid(
        'INVALID_MOVEMENT',
        `This endpoint accepts ${allowed.join(', ')}`,
        'movement_type',
      );
    }
    if (type === 'adjustment') {
      throw invalid(
        'INVALID_MOVEMENT',
        'Adjustments are posted through stock adjustments',
        'movement_type',
      );
    }
    if (body.post) authorize(ctx.principal, P.MOVEMENT_POST, body.site_id);
    if (type === 'status_change') authorize(ctx.principal, P.QUALITY_MANAGE, body.site_id);
    if (((body.external_source ?? null) === null) !== ((body.external_id ?? null) === null)) {
      throw invalid(
        'INVALID_EXTERNAL_ID',
        'external_source and external_id go together',
        'external_id',
      );
    }
    await requireActiveSite(ctx.tx, body.site_id);
    checkReference(type, body.reference_type, body.production_order_id);
    let referenceNumber = body.reference_number ?? null;
    if (body.production_order_id) {
      const order = await requireOrder(ctx.tx, body.production_order_id, body.site_id);
      referenceNumber ??= order.order_number;
    }
    if (body.machine_id) await requireMachine(ctx.tx, body.machine_id, body.site_id);
    const lines = await prepareLines(ctx, type, body.site_id, body.lines);
    const env = commandEnv(ctx);
    const id = await insertMovement(
      env,
      {
        site_id: body.site_id,
        movement_type: type,
        reference_type:
          body.reference_type ?? (body.production_order_id ? 'production_order' : null),
        reference_id: body.reference_id ?? body.production_order_id ?? null,
        reference_number: referenceNumber,
        production_order_id: body.production_order_id ?? null,
        machine_id: body.machine_id ?? null,
        supplier_code: body.supplier_code ?? null,
        supplier_name: body.supplier_name ?? null,
        occurred_at: body.occurred_at ? new Date(body.occurred_at) : ctx.now,
        reason: body.reason ?? null,
        notes: body.notes ?? null,
        external_source: body.external_source ?? null,
        external_id: body.external_id ?? null,
      },
      lines,
    );
    if (body.post) {
      await postMovement(env, id, { created: true });
    } else {
      const mv = await getMovementRow(env, id);
      ctx.track(
        InventoryRecord.of('StockMovement', 'stock', mv, { created: true }).transition(
          'create',
          null,
          'draft',
          ctx.now,
        ),
      );
    }
    ctx.audit({ resourceType: 'stock_movement', resourceId: id });
    return movementDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const PostMovement = defineCommand({
  type: 'inventory.PostMovement.v1',
  permission: null,
  schema: z.object({ id: z.uuid() }),
  async handle({ id }, ctx) {
    const mv = await getMovementRow({ tx: ctx.tx }, id);
    authorize(ctx.principal, P.MOVEMENT_POST, mv.site_id);
    if (mv.movement_type === 'status_change')
      authorize(ctx.principal, P.QUALITY_MANAGE, mv.site_id);
    checkVersion(ctx, mv.version, `Movement ${mv.movement_number}`);
    await postMovement(commandEnv(ctx), id);
    ctx.audit({ resourceType: 'stock_movement', resourceId: id });
    return movementDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const CancelMovement = defineCommand({
  type: 'inventory.CancelMovement.v1',
  permission: null,
  schema: z.object({ id: z.uuid(), reason: z.string().max(1000).nullish() }),
  async handle({ id, reason }, ctx) {
    const mv = await getMovementRow({ tx: ctx.tx }, id, true);
    authorize(ctx.principal, P.MOVEMENT_CREATE, mv.site_id);
    checkVersion(ctx, mv.version, `Movement ${mv.movement_number}`);
    if (mv.status !== 'draft')
      throw conflict('MOVEMENT_NOT_DRAFT', `Movement ${mv.movement_number} is ${mv.status}`);
    const record = InventoryRecord.of('StockMovement', 'stock', mv).transition(
      'cancel',
      'draft',
      'cancelled',
      ctx.now,
      reason ?? null,
    );
    record.event(
      'cancelled',
      ctx.now,
      { movement_id: id, movement_number: mv.movement_number, reason: reason ?? null },
      mv.site_id,
    );
    await guardedUpdate(
      ctx.tx,
      'stock_movement',
      id,
      mv.version,
      sql`status = 'cancelled', reason = COALESCE(${reason ?? null}, reason), version = ${record.version},
          updated_at = ${ctx.now}, updated_by = ${ctx.principal.id}`,
    );
    ctx.track(record);
    return movementDetail(ctx.tx, id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const ReverseMovement = defineCommand({
  type: 'inventory.ReverseMovement.v1',
  permission: null,
  schema: ReverseMovementBody.extend({ id: z.uuid() }),
  async handle({ id, reason, occurred_at }, ctx) {
    const mv = await getMovementRow({ tx: ctx.tx }, id);
    authorize(ctx.principal, P.MOVEMENT_REVERSE, mv.site_id);
    checkVersion(ctx, mv.version, `Movement ${mv.movement_number}`);
    if (mv.adjustment_id) {
      throw conflict('CANNOT_REVERSE', 'Adjustment postings are corrected with a new adjustment');
    }
    const result = await reverseMovement(
      commandEnv(ctx),
      id,
      reason,
      occurred_at ? new Date(occurred_at) : ctx.now,
    );
    ctx.audit({ resourceType: 'stock_movement', resourceId: result.movement.id });
    return movementDetail(ctx.tx, result.movement.id, (s) => canSeeValue(ctx.principal, s));
  },
});

export const MOVEMENT_COMMANDS = [CreateMovement, PostMovement, CancelMovement, ReverseMovement];
