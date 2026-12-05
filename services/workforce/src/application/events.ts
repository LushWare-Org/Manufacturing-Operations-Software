/**
 * Event sinks: commands hand event-carrying records to the bus (`ctx.track`); jobs and
 * consumers write them to the outbox themselves in their own transaction.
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
import type { WorkforceRecord } from '../domain/lifecycle';

export type Sink = (record: WorkforceRecord) => void;

export const commandSink =
  (ctx: CommandContext): Sink =>
  (r) =>
    ctx.track(r);

export const SYSTEM_ACTOR: Actor = {
  type: 'system',
  id: '00000000-0000-0000-0000-000000000000',
  name: 'workforce-service',
  onbehalfof: null,
};

/** Collects records and writes their events to the outbox (no command pipeline). */
export class OutboxSink {
  private readonly records: WorkforceRecord[] = [];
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
