/**
 * Quality instructions (quality plan §8.3): quality-service decides, inventory applies. An
 * instruction (`mom.quality.batch.disposition_instructed.v1`) carries the lot's target status; it
 * is applied as a system status change of the lot (status_change movements through the posting
 * engine) and answered with `mom.inventory.lot.quality_instruction_processed.v1`:
 *   applied          the lot moved to the target status (movement ids attached)
 *   already_applied  the lot already had the target status (redelivery, resend, manual change)
 *   rejected         the change was refused (e.g. LOT_RESERVED, LOT_NOT_FOUND); nothing changed
 * The change runs in a savepoint so a refusal rolls back partial movements but still answers.
 */
import { sql } from 'drizzle-orm';
import type { BatchInstructionData, StockStatus } from '@mom/contracts';
import { DomainError } from '@mom/kernel';
import type { Tx } from '@mom/service-kit';
import { InventoryRecord } from '../domain/rules';
import { one } from '../infrastructure/sql';
import { guardedUpdate, type LotRow } from './common';
import { systemEnv, type Env } from './events';
import { setLotStatus } from './lots';

export interface InstructionOutcome {
  outcome: 'applied' | 'already_applied' | 'rejected';
  quality_status: StockStatus | null;
  movement_ids: string[];
  error_code: string | null;
  error_message: string | null;
}

const lockLot = (tx: Tx, id: string) =>
  one<LotRow>(tx, sql`SELECT * FROM inventory.inventory_lot WHERE id = ${id} FOR UPDATE`);

export async function applyQualityInstruction(
  env: Env & { tx: Tx },
  data: BatchInstructionData,
): Promise<InstructionOutcome> {
  const lot = await lockLot(env.tx, data.lot_id);
  if (!lot) {
    return {
      outcome: 'rejected',
      quality_status: null,
      movement_ids: [],
      error_code: 'LOT_NOT_FOUND',
      error_message: `Lot ${data.lot_number} not found`,
    };
  }
  const target = data.target_status;
  const reference = data.ncr_number ?? data.inspection_number;
  const reason =
    `Quality ${data.decision.replace(/_/g, ' ')}${reference ? ` (${reference})` : ''}: ${data.reason}`.slice(
      0,
      500,
    );
  let result: InstructionOutcome;
  let record: InventoryRecord;
  if (lot.quality_status === target) {
    record = InventoryRecord.of('InventoryLot', 'lot', lot);
    result = {
      outcome: 'already_applied',
      quality_status: target,
      movement_ids: [],
      error_code: null,
      error_message: null,
    };
  } else {
    // Records of the savepoint reach the outbox only when it commits.
    const pending: InventoryRecord[] = [];
    try {
      const changed = await env.tx.transaction(async (sp) =>
        setLotStatus(
          systemEnv(sp, env.tenantId, env.now, (r) => pending.push(r)),
          lot,
          target,
          reason,
          () => true,
          { qualityInstructionId: data.instruction_id },
        ),
      );
      pending.forEach((r) => env.sink(r));
      record = changed.record;
      result = {
        outcome: 'applied',
        quality_status: target,
        movement_ids: changed.movements,
        error_code: null,
        error_message: null,
      };
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      record = InventoryRecord.of('InventoryLot', 'lot', lot);
      result = {
        outcome: 'rejected',
        quality_status: lot.quality_status as StockStatus,
        movement_ids: [],
        error_code: error.code,
        error_message: error.message,
      };
    }
  }
  const before = record.version;
  record.event(
    'quality_instruction_processed',
    env.now,
    {
      instruction_id: data.instruction_id,
      lot_id: lot.id,
      lot_number: lot.lot_number,
      attempt: data.attempt,
      ...result,
    },
    data.site_id,
  );
  // The answer is an event of the lot: its version moves with it.
  await guardedUpdate(env.tx, 'inventory_lot', lot.id, before, sql`version = ${record.version}`);
  env.sink(record);
  return result;
}
