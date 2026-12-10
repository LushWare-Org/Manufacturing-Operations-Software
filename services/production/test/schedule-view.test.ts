/**
 * The published planning schedule on production orders (unit): a projection carried beside
 * production's own planned dates, never set by production commands, mapped into the API view.
 */
import { describe, expect, it } from 'vitest';
import { ProductionOrder as ProductionOrderView } from '@mom/contracts';
import { orderView } from '../src/application/common';
import { ProductionOrder, type OrderSchedule } from '../src/domain/order';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const PLANNED_START = new Date('2026-12-14T06:00:00.000Z');
const PLANNED_END = new Date('2026-12-15T18:00:00.000Z');

function created() {
  return ProductionOrder.create({
    tenantId: '01a25800-0000-7000-8000-0000000000a1',
    siteId: '01a25800-0000-7000-8000-0000000000a2',
    orderNumber: 'MO-2026-00001',
    item: { id: '01a25800-0000-7000-8000-0000000000a3', code: 'PUMP', name: 'Pump', uom: 'EA' },
    bom: null,
    routing: null,
    plannedQuantity: '10',
    plannedStartAt: PLANNED_START,
    plannedEndAt: PLANNED_END,
    priority: 3,
    notes: null,
    now: NOW,
    actorId: null,
  });
}

const SCHEDULE: OrderSchedule = {
  scheduleId: '01a25800-0000-7000-8000-0000000000b1',
  scheduleNumber: 'SCH-2026-00001',
  versionId: '01a25800-0000-7000-8000-0000000000b2',
  versionNo: 2,
  startAt: new Date('2026-12-14T08:00:00.000Z'),
  endAt: new Date('2026-12-14T10:00:00.000Z'),
  publishedAt: new Date('2026-12-10T10:00:00.000Z'),
};

/** The same order as loaded from the database with a schedule projected onto it. */
function scheduled() {
  const o = created();
  return ProductionOrder.rehydrate({
    ...o,
    id: o.id,
    tenantId: o.tenantId,
    version: o.version,
    schedule: SCHEDULE,
  });
}

describe('published schedule on a production order', () => {
  it('starts without a schedule', () => {
    const order = created();
    expect(order.schedule).toBeNull();
    expect(orderView(order, NOW).schedule).toBeNull();
  });

  it('keeps the schedule beside the planned dates through an edit', () => {
    const order = scheduled();
    order.update({ priority: 1, plannedStartAt: new Date('2026-12-14T07:00:00.000Z') }, NOW, null);
    expect(order.schedule).toEqual(SCHEDULE);
    expect(order.plannedStartAt?.toISOString()).toBe('2026-12-14T07:00:00.000Z');
  });

  it('maps the schedule into the API view and satisfies the contract', () => {
    const view = orderView(scheduled(), NOW);
    expect(view.schedule).toEqual({
      schedule_id: SCHEDULE.scheduleId,
      schedule_number: 'SCH-2026-00001',
      version_id: SCHEDULE.versionId,
      version_no: 2,
      start_at: '2026-12-14T08:00:00.000Z',
      end_at: '2026-12-14T10:00:00.000Z',
      published_at: '2026-12-10T10:00:00.000Z',
    });
    expect(view.planned_start_at).toBe(PLANNED_START.toISOString());
    expect(() => ProductionOrderView.parse(view)).not.toThrow();
  });
});
