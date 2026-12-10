/**
 * Published schedule from planning (docs/DEV_SECTIONS/I-planning-scheduling.md §11 M12).
 *
 * Planning owns the schedule; production keeps its own planned dates. The dates of the
 * published schedule are stored beside them, in their own columns, so production can
 * show and compare both without planning ever overwriting what production users set.
 * Only the planning consumer writes these columns, and it does not bump `version`:
 * they are a projection, not part of the order's own state.
 */
import type { Migration } from '@mom/service-kit';

const S = 'production';

export const planningSchedule: Migration = {
  id: '0002_planning_schedule',
  async up(m) {
    await m.exec(`
      ALTER TABLE ${S}.production_order
        ADD COLUMN schedule_id uuid,
        ADD COLUMN schedule_number varchar(40),
        ADD COLUMN schedule_version_id uuid,
        ADD COLUMN schedule_version_no integer,
        ADD COLUMN scheduled_start_at timestamptz,
        ADD COLUMN scheduled_end_at timestamptz,
        ADD COLUMN schedule_published_at timestamptz,
        ADD CONSTRAINT ck_production_order_scheduled_dates CHECK (scheduled_end_at IS NULL
          OR scheduled_start_at IS NULL OR scheduled_end_at >= scheduled_start_at),
        ADD CONSTRAINT ck_production_order_schedule CHECK ((schedule_id IS NULL)
          = (schedule_version_id IS NULL))`);
    await m.exec(
      `CREATE INDEX ix_production_order_schedule ON ${S}.production_order (tenant_id, schedule_id)
         WHERE schedule_id IS NOT NULL`,
    );
    await m.exec(`
      ALTER TABLE ${S}.production_order_operation
        ADD COLUMN scheduled_start_at timestamptz,
        ADD COLUMN scheduled_end_at timestamptz,
        ADD COLUMN scheduled_resource_type varchar(20),
        ADD COLUMN scheduled_resource_id uuid,
        ADD COLUMN scheduled_quantity numeric(18,6),
        ADD CONSTRAINT ck_production_order_operation_scheduled_dates CHECK (scheduled_end_at IS NULL
          OR scheduled_start_at IS NULL OR scheduled_end_at >= scheduled_start_at)`);
  },
};
