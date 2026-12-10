/**
 * Order operation: a step of the order's routing snapshot plus its execution state
 * (docs/DEV_SECTIONS/B §3.4, §4.4–4.5). Definition fields never change (database
 * trigger); counters are the sums of the operation's production records; the status
 * is derived from counters and work orders in the same transaction.
 */
import Decimal from 'decimal.js';
import type { OperationAction, OperationStatus } from '@mom/contracts';
import { AggregateRoot, uuid7, type AggregateMeta } from '@mom/kernel';

const META: AggregateMeta = {
  aggregateType: 'ProductionOperation',
  eventPrefix: 'mom.production.operation',
  publishesState: false,
};

export const TERMINAL_OPERATION: OperationStatus[] = ['completed', 'skipped', 'cancelled'];

export interface OperationDefinition {
  sourceOperationId: string;
  operationCode: string;
  sequence: number;
  name: string;
  description: string | null;
  instructions: string | null;
  documentId: string | null;
  workCenterId: string;
  workstationId: string | null;
  setupMinutes: string;
  runMinutesPerUnit: string;
  plannedDurationMinutes: string;
  isMandatory: boolean;
}

/** The operation's slot in the last published planning schedule (a projection; never saved here). */
export interface OperationSchedule {
  startAt: Date;
  endAt: Date;
  resourceType: string | null;
  resourceId: string | null;
  quantity: Decimal | null;
}

export interface OperationState extends OperationDefinition {
  id: string;
  tenantId: string;
  siteId: string;
  orderId: string;
  status: OperationStatus;
  inputQuantity: Decimal;
  processedQuantity: Decimal;
  goodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkQuantity: Decimal;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  /** Read-only projection of the published schedule; repositories never write it back. */
  schedule?: OperationSchedule | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface Quantities {
  good: Decimal;
  scrap: Decimal;
  rework: Decimal;
}

export class Operation extends AggregateRoot {
  readonly meta = META;
  readonly siteId: string;
  readonly orderId: string;
  readonly def: OperationDefinition;
  status: OperationStatus;
  inputQuantity: Decimal;
  processedQuantity: Decimal;
  goodQuantity: Decimal;
  scrapQuantity: Decimal;
  reworkQuantity: Decimal;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  readonly schedule: OperationSchedule | null;
  readonly createdAt: Date;
  updatedAt: Date;

  private constructor(s: OperationState) {
    super(s.id, s.tenantId, s.version);
    this.siteId = s.siteId;
    this.orderId = s.orderId;
    this.def = {
      sourceOperationId: s.sourceOperationId,
      operationCode: s.operationCode,
      sequence: s.sequence,
      name: s.name,
      description: s.description,
      instructions: s.instructions,
      documentId: s.documentId,
      workCenterId: s.workCenterId,
      workstationId: s.workstationId,
      setupMinutes: s.setupMinutes,
      runMinutesPerUnit: s.runMinutesPerUnit,
      plannedDurationMinutes: s.plannedDurationMinutes,
      isMandatory: s.isMandatory,
    };
    this.status = s.status;
    this.inputQuantity = s.inputQuantity;
    this.processedQuantity = s.processedQuantity;
    this.goodQuantity = s.goodQuantity;
    this.scrapQuantity = s.scrapQuantity;
    this.reworkQuantity = s.reworkQuantity;
    this.actualStartAt = s.actualStartAt;
    this.actualEndAt = s.actualEndAt;
    this.schedule = s.schedule ?? null;
    this.createdAt = s.createdAt;
    this.updatedAt = s.updatedAt;
  }

  static rehydrate(state: OperationState): Operation {
    return new Operation(state);
  }

  /** Snapshot of a routing operation, taken when the order is confirmed. */
  static snapshot(input: {
    tenantId: string;
    siteId: string;
    orderId: string;
    definition: OperationDefinition;
    now: Date;
  }): Operation {
    const zero = new Decimal(0);
    const op = new Operation({
      ...input.definition,
      id: uuid7(),
      tenantId: input.tenantId,
      siteId: input.siteId,
      orderId: input.orderId,
      status: 'pending',
      inputQuantity: zero,
      processedQuantity: zero,
      goodQuantity: zero,
      scrapQuantity: zero,
      reworkQuantity: zero,
      actualStartAt: null,
      actualEndAt: null,
      version: 1,
      createdAt: input.now,
      updatedAt: input.now,
    });
    op.markNew();
    return op;
  }

  get code(): string {
    return this.def.operationCode;
  }

  get isTerminal(): boolean {
    return TERMINAL_OPERATION.includes(this.status);
  }

  /** Not finished after the end of its slot in the published planning schedule. */
  isBehindSchedule(now: Date): boolean {
    return !this.isTerminal && this.schedule !== null && now > this.schedule.endAt;
  }

  /** Units available here and not yet processed; nothing once the operation is finished. */
  get queue(): Decimal {
    return this.isTerminal ? new Decimal(0) : this.inputQuantity.minus(this.processedQuantity);
  }

  /** What successors receive: good units, or the whole input when skipped. */
  get output(): Decimal {
    return this.status === 'skipped' ? this.inputQuantity : this.goodQuantity;
  }

  private reference() {
    return { operation_id: this.id, order_id: this.orderId, operation_code: this.code };
  }

  private wip() {
    return {
      input_quantity: this.inputQuantity.toFixed(),
      processed_quantity: this.processedQuantity.toFixed(),
      good_quantity: this.goodQuantity.toFixed(),
      scrap_quantity: this.scrapQuantity.toFixed(),
      rework_quantity: this.reworkQuantity.toFixed(),
      queue_quantity: this.queue.toFixed(),
    };
  }

  private event(name: string, now: Date, data: Record<string, unknown> = {}): void {
    this.updatedAt = now;
    this.recordEvent(name, now, { ...this.reference(), ...data }, { siteId: this.siteId });
  }

  /** Add a record's signed quantities (output, rework resolution or reversal). */
  addQuantities(q: Quantities, now: Date): void {
    this.goodQuantity = this.goodQuantity.plus(q.good);
    this.scrapQuantity = this.scrapQuantity.plus(q.scrap);
    this.reworkQuantity = this.reworkQuantity.plus(q.rework);
    this.processedQuantity = this.goodQuantity.plus(this.scrapQuantity).plus(this.reworkQuantity);
    this.event('wip_changed', now, this.wip());
  }

  setInput(input: Decimal, now: Date): void {
    if (input.equals(this.inputQuantity)) return;
    this.inputQuantity = input;
    this.event('wip_changed', now, this.wip());
  }

  /** Derived (non-terminal) status: pending → ready → in_progress ⇄ partially_completed. */
  refreshStatus(running: boolean, now: Date): void {
    if (this.isTerminal) return;
    const next: OperationStatus = running
      ? 'in_progress'
      : this.processedQuantity.gt(0)
        ? 'partially_completed'
        : this.inputQuantity.gt(0) || this.reworkQuantity.gt(0)
          ? 'ready'
          : 'pending';
    if (next === this.status) return;
    const previous = this.status;
    this.status = next;
    this.recordTransition('progress', previous, next, now);
    if (next === 'in_progress' && !this.actualStartAt) {
      this.actualStartAt = now;
      this.event('started', now);
    } else {
      this.event('status_changed', now, { from: previous, to: next });
    }
  }

  /** complete | skip | cancel (checks that need the order run in execution.ts). */
  finish(action: OperationAction | 'cancel', now: Date, reason: string | null): void {
    const previous = this.status;
    this.status = action === 'complete' ? 'completed' : action === 'skip' ? 'skipped' : 'cancelled';
    if (action === 'complete') this.actualEndAt = now;
    this.recordTransition(action, previous, this.status, now, reason);
    this.event(this.status, now, { ...this.wip(), from: previous, reason });
  }
}
