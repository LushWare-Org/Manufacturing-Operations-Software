/**
 * Planning reservations on the machine calendar (docs/DEV_SECTIONS/I-planning-scheduling.md
 * §12.2): the operations of a published planning schedule appear as `reserved` availability
 * periods with `source_type = planning` and `source_reference = <schedule id>`.
 *
 * `planning_schedule_mirror` remembers, per schedule, the latest version mirrored and whether
 * the schedule was released, so a late or repeated event never brings back an older version.
 */
import type { Migration } from '@mom/service-kit';

export const planningReservations: Migration = {
  id: '0003_planning_reservations',
  async up(m) {
    await m.exec(`
      CREATE TABLE resources.planning_schedule_mirror (
        tenant_id uuid NOT NULL,
        schedule_id uuid NOT NULL,
        schedule_number varchar(40) NOT NULL,
        version_no integer NOT NULL,
        published_at timestamptz,
        released_at timestamptz,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_planning_schedule_mirror PRIMARY KEY (tenant_id, schedule_id)
      )`);
    await m.exec(
      `CREATE INDEX ix_machine_availability_period_source ON resources.machine_availability_period
         (tenant_id, source_type, source_reference) WHERE status = 'active'`,
    );
    await m.enableTenantRls('resources.planning_schedule_mirror');
    await m.grantServiceRoles({
      schemas: ['resources'],
      mutable: ['resources.planning_schedule_mirror'],
    });
  },
};
