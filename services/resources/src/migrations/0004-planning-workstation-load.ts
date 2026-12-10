/**
 * Planning's workstation bookings (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2): the
 * operations of a published schedule that run on a workstation, kept beside the workstation so
 * its screen shows the planned load and whether it exceeds the workstation's capacity units.
 * Planning owns the booking; this is a read model, replaced with each published version.
 */
import type { Migration } from '@mom/service-kit';

export const planningWorkstationLoad: Migration = {
  id: '0004_planning_workstation_load',
  async up(m) {
    await m.exec(`
      CREATE TABLE resources.planning_workstation_reservation (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        workstation_id uuid NOT NULL,
        schedule_id uuid NOT NULL,
        schedule_number varchar(40) NOT NULL,
        version_id uuid NOT NULL,
        version_no integer NOT NULL,
        scheduled_operation_id uuid NOT NULL,
        production_order_id uuid NOT NULL,
        order_number varchar(40) NOT NULL,
        operation_code varchar(40),
        quantity numeric(18, 6) NOT NULL,
        start_at timestamptz NOT NULL,
        end_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT ck_planning_workstation_reservation_window CHECK (end_at > start_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_planning_workstation_reservation_ws ON resources.planning_workstation_reservation
         (workstation_id, start_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_planning_workstation_reservation_schedule ON resources.planning_workstation_reservation
         (tenant_id, schedule_id)`,
    );
    await m.enableTenantRls('resources.planning_workstation_reservation');
    await m.enableSiteRls('resources.planning_workstation_reservation');
    await m.grantServiceRoles({
      schemas: ['resources'],
      mutable: ['resources.planning_workstation_reservation'],
    });
    // Each published version replaces the schedule's rows; a release removes them.
    await m.exec(`GRANT DELETE ON resources.planning_workstation_reservation TO ${m.appRole}`);
  },
};
