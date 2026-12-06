/**
 * Event sinks and the execution environment shared by commands, consumers and jobs. Commands
 * hand event-carrying records to the bus (`ctx.track`); jobs and consumers write them to the
 * outbox themselves in their own transaction.
 */
import { uuid7 } from '@mom/kernel';
import {
  appendToOutbox,
  wrapEvent,
  type Actor,
  type CommandContext,
  type Database,
  type Queryable,
} from '@mom/service-kit';
import type { InventoryRecord } from '../domain/rules';

export type Sink = (record: InventoryRecord) => void;

export const SYSTEM_USER = '00000000-0000-0000-0000-000000000000';

export const SYSTEM_ACTOR: Actor = {
  type: 'system',
  id: SYSTEM_USER,
  name: 'inventory-service',
  onbehalfof: null,
};

/** What the posting engine and the shared writers need: transaction, tenant, actor, clock. */
export interface Env {
  tx: Queryable;
  tenantId: string;
  userId: string;
  now: Date;
  sink: Sink;
}

export const commandEnv = (ctx: CommandContext): Env => ({
  tx: ctx.tx,
  tenantId: ctx.tenantId,
  userId: ctx.principal.id,
  now: ctx.now,
  sink: (r) => ctx.track(r),
});

/** Collects records and writes their events to the outbox (no command pipeline). */
export class OutboxSink {
  private readonly records: InventoryRecord[] = [];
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
    this.records.length = 0;
    await appendToOutbox(tx, db.platform, envelopes, now);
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
