import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { uuid7 } from '@mom/kernel';
import { InMemoryBroker, OutboxRelay, type OutboundMessage } from '@mom/service-kit';
import { ownerQuery } from '@mom/service-kit/testing';
import { REFERENCE_DATA_CONSUMER, buildConsumers } from '../src/consumers';
import { siteRefTable } from '../src/infrastructure/tables';
import { URLS, createItem, useService } from './setup';

const ctx = useService();
const SITE_STATE_TOPIC = 'mom.organization.site.state.v1';

function siteState(
  tenantId: string,
  siteId: string,
  version: number,
  data: Partial<{ code: string; name: string; status: string }> = {},
): OutboundMessage {
  const event = {
    specversion: '1.0',
    id: uuid7(),
    source: `mom://tenant/${tenantId}/organization`,
    type: 'mom.organization.site.state.v1',
    subject: `Site/${siteId}`,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    siteid: siteId,
    correlationid: uuid7(),
    causationid: uuid7(),
    actor: { type: 'user' },
    aggregatetype: 'Site',
    aggregateid: siteId,
    aggregateversion: version,
    sequence: version,
    data: {
      site_id: siteId,
      code: data.code ?? 'PLANT-01',
      name: data.name ?? 'Plant 1',
      time_zone: 'Asia/Colombo',
      status: data.status ?? 'active',
    },
  };
  return { topic: SITE_STATE_TOPIC, key: siteId, value: JSON.stringify(event) };
}

function consumerWith(broker: InMemoryBroker) {
  const [consumer] = buildConsumers(ctx.db, {
    dlqPublisher: broker.publisher(),
    maxAttempts: 2,
    backoffMs: 1,
    log: { warn: () => undefined, error: () => undefined, info: () => undefined },
  });
  return consumer!;
}

async function drain(broker: InMemoryBroker) {
  const consumer = consumerWith(broker);
  const outcomes: string[] = [];
  await broker.source(REFERENCE_DATA_CONSUMER).drain(consumer.topics, async (m) => {
    outcomes.push(await consumer.handle(m));
  });
  return outcomes;
}

async function siteRefs(tenantId: string) {
  return ctx.db.tenantTx(tenantId, (tx) =>
    tx.select().from(siteRefTable).where(eq(siteRefTable.tenantId, tenantId)),
  );
}

describe('outbox relay', () => {
  it('publishes events and state with aggregate keys and marks rows dispatched', async () => {
    const item = await createItem(ctx, ctx.tenantA);
    const broker = new InMemoryBroker();
    expect(await new OutboxRelay(ctx.db, broker.publisher()).runOnce()).toBe(2);

    const [event] = broker.messages('mom.product_definition.item.events.v1');
    const [state] = broker.messages('mom.product_definition.item.state.v1');
    expect(event?.key).toBe(item.id);
    expect(state?.key).toBe(item.id);
    const cloudEvent = JSON.parse(event!.value);
    expect(cloudEvent).toMatchObject({
      specversion: '1.0',
      type: 'mom.product_definition.item.created.v1',
      tenantid: ctx.tenantA,
      aggregateid: item.id,
    });
    expect(event?.headers).toContainEqual({
      key: 'ce_type',
      value: 'mom.product_definition.item.created.v1',
    });
    expect(await new OutboxRelay(ctx.db, broker.publisher()).runOnce()).toBe(0);
    const pending = await ownerQuery(
      URLS.owner,
      'SELECT 1 FROM platform.outbox_event WHERE dispatched_at IS NULL',
    );
    expect(pending).toEqual([]);
  });

  it('retries the whole batch after a broker outage', async () => {
    await createItem(ctx, ctx.tenantA);
    const broker = new InMemoryBroker();
    broker.failNextPublish = true;
    const relay = new OutboxRelay(ctx.db, broker.publisher(), undefined, { warn: () => undefined });
    expect(await relay.runOnce()).toBe(0);
    const failed = await ownerQuery<{ attempts: number; last_error: string }>(
      URLS.owner,
      'SELECT attempts, last_error FROM platform.outbox_event',
    );
    expect(failed.every((r) => r.attempts === 1 && r.last_error.includes('outage'))).toBe(true);
    expect(await relay.runOnce()).toBe(2);
    expect(broker.messages('mom.product_definition.item.events.v1')).toHaveLength(1);
  });
});

describe('site reference projection', () => {
  it('builds the projection and ignores duplicates', async () => {
    const broker = new InMemoryBroker();
    const site = uuid7();
    const message = siteState(ctx.tenantA, site, 1);
    await broker.publisher().publish([message, message]);
    expect(await drain(broker)).toEqual(['processed', 'duplicate']);
    const [ref] = await siteRefs(ctx.tenantA);
    expect(ref).toMatchObject({ id: site, code: 'PLANT-01', timeZone: 'Asia/Colombo', version: 1 });
  });

  it('never goes backwards on out-of-order delivery', async () => {
    const broker = new InMemoryBroker();
    const site = uuid7();
    await broker
      .publisher()
      .publish([
        siteState(ctx.tenantA, site, 2, { status: 'inactive' }),
        siteState(ctx.tenantA, site, 1, { status: 'active' }),
      ]);
    expect(await drain(broker)).toEqual(['processed', 'processed']);
    const [ref] = await siteRefs(ctx.tenantA);
    expect([ref?.version, ref?.status]).toEqual([2, 'inactive']);
  });

  it('is tenant isolated', async () => {
    const broker = new InMemoryBroker();
    await broker.publisher().publish([siteState(ctx.tenantA, uuid7(), 1)]);
    await drain(broker);
    expect(await siteRefs(ctx.tenantB)).toEqual([]);
    expect(await siteRefs(ctx.tenantA)).toHaveLength(1);
  });

  it('dead-letters poison messages and keeps consuming', async () => {
    const broker = new InMemoryBroker();
    const site = uuid7();
    const invalid = JSON.parse(siteState(ctx.tenantA, uuid7(), 1).value);
    delete invalid.data.code; // fails contract validation in the handler
    await broker
      .publisher()
      .publish([
        { topic: SITE_STATE_TOPIC, key: 'x', value: 'not json' },
        { topic: SITE_STATE_TOPIC, key: 'y', value: JSON.stringify(invalid) },
        siteState(ctx.tenantA, site, 1),
      ]);
    expect(await drain(broker)).toEqual(['dead_lettered', 'dead_lettered', 'processed']);
    const dlq = broker.messages(`${REFERENCE_DATA_CONSUMER}.dlq`);
    expect(dlq).toHaveLength(2);
    expect(dlq[0]?.headers).toContainEqual({ key: 'dlq_source', value: `${SITE_STATE_TOPIC}@0` });
    expect((await siteRefs(ctx.tenantA)).map((r) => r.id)).toEqual([site]);
  });
});
