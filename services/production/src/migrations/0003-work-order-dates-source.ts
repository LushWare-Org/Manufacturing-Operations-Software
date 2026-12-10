/**
 * Where a work order's planned dates come from (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2):
 * `order` (copied from the order when the work order was created), `schedule` (the slot of its
 * operation in the published planning schedule) or `user` (set by hand). Work orders that have
 * not started follow each published schedule unless a user set their dates.
 */
import type { Migration } from '@mom/service-kit';

export const workOrderDatesSource: Migration = {
  id: '0003_work_order_dates_source',
  async up(m) {
    await m.exec(`
      ALTER TABLE production.work_order
        ADD COLUMN planned_dates_source varchar(10) NOT NULL DEFAULT 'order',
        ADD CONSTRAINT ck_work_order_planned_dates_source
          CHECK (planned_dates_source IN ('order', 'schedule', 'user'))`);
  },
};
