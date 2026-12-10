/**
 * Exception type `workstation_unavailable` (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2): a
 * workstation that published operations use is taken out of service or made unavailable.
 */
import type { Migration } from '@mom/service-kit';

export const workstationException: Migration = {
  id: '0002_workstation_exception',
  async up(m) {
    await m.exec(`
      ALTER TABLE planning.planning_exception DROP CONSTRAINT ck_planning_exception_type,
        ADD CONSTRAINT ck_planning_exception_type CHECK (exception_type IN ('machine_breakdown',
          'machine_downtime', 'maintenance_conflict', 'material_shortage', 'workforce_shortage',
          'workstation_unavailable', 'order_changed', 'order_cancelled', 'quality_hold', 'schedule_delay'))`);
  },
};
