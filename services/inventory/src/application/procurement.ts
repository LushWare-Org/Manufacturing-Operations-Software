/**
 * Procurement goods receipts (procurement plan §8.3): procurement-service records what arrived and
 * decides acceptance; inventory owns stock. A posting instruction
 * (`mom.procurement.goods_receipt.posting_requested.v1`) becomes a `purchase_receipt` movement
 * posted through the normal posting engine (lots, serials, valuation, inspection-on-receipt), keyed
 * by external_source = 'procurement' and external_id = goods receipt id so a redelivered or re-sent
 * instruction can never post twice. A reversal instruction reverses that movement. Each instruction
 * is answered with `mom.inventory.stock.procurement_receipt_processed.v1`:
 *   posted / reversed                  done now (movement attached)
 *   already_posted / already_reversed  done before (redelivery, resend)
 *   rejected                           refused (e.g. LOT_REQUIRED, CURRENCY_MISMATCH); nothing changed
 * The posting runs in a savepoint so a refusal rolls back partial work but still answers.
 */
import { sql } from 'drizzle-orm';
import type {
  GoodsReceiptPostingData,
  GoodsReceiptReversalData,
  ProcurementReceiptProcessedData,
} from '@mom/contracts';
import { DomainError } from '@mom/kernel';
import type { Tx } from '@mom/service-kit';
import { fmt } from '../domain/quantities';
import { InventoryRecord } from '../domain/rules';
import { one } from '../infrastructure/sql';
import { getItem, invalid, loadPolicy, toBaseQuantity } from './common';
import { systemEnv, type Env, type Sink } from './events';
import {
  insertMovement,
  movementLines,
  postMovement,
  reverseMovement,
  type MovementRow,
  type NewLine,
} from './ledger';

export const PROCUREMENT_SOURCE = 'procurement';

type Answer = Omit<ProcurementReceiptProcessedData, 'goods_receipt_id' | 'kind'>;

const receiptMovement = (tx: Tx, receiptId: string) =>
  one<MovementRow>(
    tx,
    sql`SELECT * FROM inventory.stock_movement WHERE external_source = ${PROCUREMENT_SOURCE}
          AND external_id = ${receiptId} AND status = 'posted'`,
  );
const reversalOf = (tx: Tx, movementId: string) =>
  one<MovementRow>(
    tx,
    sql`SELECT * FROM inventory.stock_movement WHERE reversal_of_id = ${movementId} AND status = 'posted'`,
  );

/** Lines of a posted receipt movement as the answer reports them (reference = goods receipt line). */
async function answerLines(env: Env, mv: MovementRow, references: (string | null)[]) {
  const lines = await movementLines(env, [mv.id]);
  return lines.map((l) => ({
    reference: references[l.line_no - 1] ?? null,
    lot_id: l.lot_id,
    lot_number: l.lot_number,
    to_status: l.to_status,
  }));
}

async function prepare(env: Env, data: GoodsReceiptPostingData): Promise<NewLine[]> {
  const policy = await loadPolicy(env.tx);
  const priced = data.lines.some((l) => l.unit_cost !== null && l.unit_cost !== undefined);
  if (priced && data.currency_code.toUpperCase() !== policy.currency_code.toUpperCase()) {
    throw invalid(
      'CURRENCY_MISMATCH',
      `Receipt costs are in ${data.currency_code}; inventory values stock in ${policy.currency_code}`,
      'currency_code',
    );
  }
  const out: NewLine[] = [];
  for (const [i, l] of data.lines.entries()) {
    const f = `lines.${i}`;
    const item = await getItem(env.tx, l.item_id, `${f}.item_id`);
    const qty = await toBaseQuantity(env.tx, item, l.quantity, l.uom, `${f}.quantity`);
    if (item.tracking === 'lot' && !l.lot_number) {
      throw invalid('LOT_REQUIRED', `Item ${item.code} needs a lot number`, `${f}.lot_number`);
    }
    if (item.tracking !== 'lot' && l.lot_number) {
      throw invalid('LOT_NOT_ALLOWED', `Item ${item.code} is not lot-tracked`, `${f}.lot_number`);
    }
    const serials = l.serial_numbers ?? [];
    if (item.tracking === 'serial' && !qty.base.equals(serials.length)) {
      throw invalid(
        'SERIAL_COUNT_MISMATCH',
        `Quantity ${fmt(qty.base)} ${item.base_uom} does not match ${serials.length} serial numbers`,
        `${f}.serial_numbers`,
      );
    }
    out.push({
      item_id: item.id,
      quantity: fmt(qty.quantity),
      uom: qty.uom,
      conversion_factor: qty.factor.toFixed(),
      base_quantity: fmt(qty.base),
      base_uom: item.base_uom,
      to_location_id: l.to_location_id,
      to_status: l.to_status ?? null,
      lot_number: l.lot_number ?? null,
      lot_details: l.lot
        ? {
            supplier_lot_number: l.lot.supplier_lot_number ?? null,
            manufacturer_lot_number: null,
            manufactured_on: l.lot.manufactured_on ?? null,
            expires_on: l.lot.expires_on ?? null,
          }
        : null,
      serial_numbers: serials,
      // Unit cost per receipt unit in the base currency → per base unit for valuation.
      unit_cost:
        l.unit_cost === null || l.unit_cost === undefined
          ? null
          : qty.factor.isZero()
            ? null
            : fmt(qty.quantity.times(l.unit_cost).dividedBy(qty.base)),
      notes: `Goods receipt ${data.receipt_number}`,
    });
  }
  return out;
}

/** Applies a posting instruction (idempotent) and returns the answer to publish. */
export async function applyReceiptPosting(
  env: Env & { tx: Tx },
  data: GoodsReceiptPostingData,
): Promise<Answer> {
  const references = data.lines.map((l) => l.reference);
  const done = await receiptMovement(env.tx, data.goods_receipt_id);
  if (done) {
    return {
      outcome: 'already_posted',
      movement_id: done.id,
      movement_number: done.movement_number,
      lines: await answerLines(env, done, references),
    };
  }
  const pending: InventoryRecord[] = [];
  try {
    const posted = await env.tx.transaction(async (sp) => {
      const spEnv = systemEnv(sp, env.tenantId, env.now, (r) => pending.push(r));
      const lines = await prepare(spEnv, data);
      const id = await insertMovement(
        spEnv,
        {
          site_id: data.site_id,
          movement_type: 'purchase_receipt',
          reference_type: 'purchase_order',
          reference_id: data.purchase_order_id,
          reference_number: data.po_number,
          supplier_code: data.supplier_code,
          supplier_name: data.supplier_name,
          occurred_at: new Date(data.occurred_at),
          reason: `Goods receipt ${data.receipt_number}`,
          notes: data.notes ?? null,
          external_source: PROCUREMENT_SOURCE,
          external_id: data.goods_receipt_id,
        },
        lines,
      );
      const result = await postMovement(spEnv, id, { created: true });
      return {
        movement: result.movement,
        lines: await answerLines(spEnv, result.movement, references),
      };
    });
    pending.forEach((r) => env.sink(r));
    return {
      outcome: 'posted',
      movement_id: posted.movement.id,
      movement_number: posted.movement.movement_number,
      lines: posted.lines,
    };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { outcome: 'rejected', lines: [], error_code: error.code, error_message: error.message };
  }
}

/** Applies a reversal instruction (idempotent) and returns the answer to publish. */
export async function applyReceiptReversal(
  env: Env & { tx: Tx },
  data: GoodsReceiptReversalData,
): Promise<Answer> {
  const original = await one<MovementRow>(
    env.tx,
    sql`SELECT * FROM inventory.stock_movement WHERE id = ${data.movement_id}
          AND external_source = ${PROCUREMENT_SOURCE} AND external_id = ${data.goods_receipt_id}`,
  );
  if (!original) {
    return {
      outcome: 'rejected',
      lines: [],
      error_code: 'MOVEMENT_NOT_FOUND',
      error_message: 'The receipt movement was not found',
    };
  }
  const existing = await reversalOf(env.tx, original.id);
  if (existing) {
    return {
      outcome: 'already_reversed',
      movement_id: existing.id,
      movement_number: existing.movement_number,
      lines: [],
    };
  }
  const pending: InventoryRecord[] = [];
  try {
    const result = await env.tx.transaction((sp) =>
      reverseMovement(
        systemEnv(sp, env.tenantId, env.now, (r) => pending.push(r)),
        original.id,
        `Goods receipt ${data.receipt_number} reversed: ${data.reason}`.slice(0, 500),
        env.now,
      ),
    );
    pending.forEach((r) => env.sink(r));
    return {
      outcome: 'reversed',
      movement_id: result.movement.id,
      movement_number: result.movement.movement_number,
      lines: [],
    };
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    return { outcome: 'rejected', lines: [], error_code: error.code, error_message: error.message };
  }
}

/** Publishes the answer as an event of the receipt (aggregate id = goods receipt id). */
export function answer(
  sink: Sink,
  tenantId: string,
  now: Date,
  siteId: string,
  receiptId: string,
  kind: 'receipt' | 'reversal',
  a: Answer,
  attempt: number,
) {
  // Inventory keeps no receipt aggregate: the answer's version follows the instruction's attempt.
  const record = InventoryRecord.of('ProcurementReceipt', 'stock', {
    id: receiptId,
    tenant_id: tenantId,
    version: attempt * 2 + (kind === 'reversal' ? 1 : 0),
  });
  record.event(
    'procurement_receipt_processed',
    now,
    { goods_receipt_id: receiptId, kind, ...a },
    siteId,
  );
  sink(record);
}
