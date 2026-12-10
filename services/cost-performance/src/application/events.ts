/**
 * Event sinks and the execution environment shared by commands, consumers and jobs. Commands hand
 * event-carrying records to the bus (`ctx.track`); jobs and consumers write their events to the
 * outbox and their transitions to the transition log themselves, in their own transaction.
 */
import { uuid7 } from '@mom/kernel';
import {
  appendToOutbox,
  wrapEvent,
  type Actor,
  type CommandContext,
  type Database,
  type Principal,
  type Queryable,
} from '@mom/service-kit';
import type { CostRecord } from '../domain/rules';

export type Sink = (record: CostRecord) => void;

export const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';

export const SYSTEM_ACTOR: Actor = {
  type: 'system',
  id: SYSTEM_USER,
  name: 'cost-performance-service',
  onbehalfof: null,
};

/** What the shared writers need: transaction, tenant, acting user, clock and an event sink. */
export interface Env {
  tx: Queryable;
  tenantId: string;
  userId: string;
  now: Date;
  sink: Sink;
  /** The acting principal (commands only): used to mask compensation and authorize per plant. */
  principal?: Principal;
}

export const commandEnv = (ctx: CommandContext): Env => ({
  tx: ctx.tx,
  tenantId: ctx.tenantId,
  userId: ctx.principal.id,
  now: ctx.now,
  sink: (r) => ctx.track(r),
  principal: ctx.principal,
});

/** Collects records and writes their events to the outbox (no command pipeline). */
export class OutboxSink {
  private readonly records: CostRecord[] = [];
  readonly sink: Sink = (r) => {
    if (!this.records.includes(r)) this.records.push(r);
  };

  async flush(
    tx: Queryable,
    db: Database,
    options: { tenantId: string; actor?: Actor; correlationId?: string },
    now: Date,
  ): Promise<number> {
    const commandId = uuid7();
    const envelopes = this.records.flatMap((r) =>
      r.pullEvents().map((e) =>
        wrapEvent(e, {
          tenantId: options.tenantId,
          commandId,
          correlationId: options.correlationId ?? commandId,
          actor: options.actor ?? SYSTEM_ACTOR,
        }),
      ),
    );
    const transitions = this.records.flatMap((r) => r.pullTransitions());
    this.records.length = 0;
    await appendToOutbox(tx, db.platform, envelopes, now);
    if (transitions.length > 0) {
      await tx.insert(db.platform.stateTransitionLog).values(
        transitions.map((t) => ({
          id: uuid7(),
          tenantId: options.tenantId,
          entityType: t.entityType,
          entityId: t.entityId,
          action: t.action,
          fromState: t.fromState,
          toState: t.toState,
          reason: t.reason,
          commandId,
          actorId: options.actor?.id ?? SYSTEM_USER,
          occurredAt: t.occurredAt,
        })),
      );
    }
    return envelopes.length;
  }
}

export const systemEnv = (tx: Queryable, tenantId: string, now: Date, sink: Sink): Env => ({
  tx,
  tenantId,
  userId: SYSTEM_USER,
  now,
  sink,
});
