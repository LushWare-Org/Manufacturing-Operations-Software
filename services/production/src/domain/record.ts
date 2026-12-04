/**
 * Production record: one entry of the append-only execution ledger
 * (docs/DEV_SECTIONS/B §4.5, §4.7). Never updated or deleted; a correction is a
 * reversal record carrying the exact negation of the original.
 */
import type Decimal from 'decimal.js';
import type { RecordType } from '@mom/contracts';
import { AggregateRoot, uuid7, type AggregateMeta } from '@mom/kernel';
import type { Quantities } from './operation';

const META: AggregateMeta = {
  aggregateType: 'ProductionRecord',
  eventPrefix: 'mom.production.production_record',
  publishesState: false,
};

export interface RecordState {
  id: string;
  tenantId: string;
  siteId: string;
  recordType: RecordType;
  orderId: string;
  operationId: string;
  workOrderId: string;
  workstationId: string | null;
  goodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkQuantity: Decimal;
  scrapReason: string | null;
  occurredAt: Date;
  recordedAt: Date;
  recordedBy: string;
  notes: string | null;
  reversesRecordId: string | null;
}

export class ProductionRecord extends AggregateRoot {
  readonly meta = META;
  readonly s: RecordState;

  private constructor(s: RecordState) {
    super(s.id, s.tenantId, 1);
    this.s = s;
  }

  static rehydrate(state: RecordState): ProductionRecord {
    return new ProductionRecord(state);
  }

  static record(
    input: Omit<RecordState, 'id' | 'recordedAt'> & { now: Date; context: Record<string, unknown> },
  ): ProductionRecord {
    const { now, context, ...state } = input;
    const record = new ProductionRecord({ ...state, id: uuid7(), recordedAt: now });
    record.markNew();
    record.recordEvent(
      state.recordType === 'reversal' ? 'reversed' : 'recorded',
      now,
      {
        record_id: record.id,
        record_type: state.recordType,
        order_id: state.orderId,
        operation_id: state.operationId,
        work_order_id: state.workOrderId,
        workstation_id: state.workstationId,
        good_quantity: state.goodQuantity.toFixed(),
        scrap_quantity: state.scrapQuantity.toFixed(),
        rework_quantity: state.reworkQuantity.toFixed(),
        scrap_reason: state.scrapReason,
        occurred_at: state.occurredAt.toISOString(),
        reverses_record_id: state.reversesRecordId,
        ...context,
      },
      { siteId: state.siteId },
    );
    return record;
  }

  get quantities(): Quantities {
    return {
      good: this.s.goodQuantity,
      scrap: this.s.scrapQuantity,
      rework: this.s.reworkQuantity,
    };
  }

  /** The quantities a reversal of this record carries. */
  get negated(): Quantities {
    return {
      good: this.s.goodQuantity.neg(),
      scrap: this.s.scrapQuantity.neg(),
      rework: this.s.reworkQuantity.neg(),
    };
  }
}
