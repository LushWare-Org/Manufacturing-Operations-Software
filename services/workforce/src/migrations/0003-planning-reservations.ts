/**
 * Planning's employee bookings (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2).
 *
 * The crew of each operation in a published planning schedule, kept beside the employee so
 * supervisors see planned work next to rosters, absences and task assignments. Planning owns
 * the booking; this is a read model, replaced with each published version and removed when the
 * schedule is released. `planning_schedule_mirror` keeps the latest version per schedule, so a
 * late or repeated event never brings back an older one.
 */
import type { Migration } from '@mom/service-kit';

const S = 'workforce';

export const planningReservations: Migration = {
  id: '0003_planning_reservations',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.planning_schedule_mirror (
        tenant_id uuid NOT NULL,
        schedule_id uuid NOT NULL,
        schedule_number varchar(40) NOT NULL,
        version_no integer NOT NULL,
        published_at timestamptz,
        released_at timestamptz,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_planning_schedule_mirror PRIMARY KEY (tenant_id, schedule_id)
      )`);
    await m.exec(`
      CREATE TABLE ${S}.planning_employee_reservation (
        id uuid PRIMARY KEY,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        schedule_id uuid NOT NULL,
        schedule_number varchar(40) NOT NULL,
        version_id uuid NOT NULL,
        version_no integer NOT NULL,
        scheduled_operation_id uuid NOT NULL,
        production_order_id uuid NOT NULL,
        order_number varchar(40) NOT NULL,
        operation_code varchar(40),
        skill_code varchar(40),
        resource_type varchar(20),
        resource_id uuid,
        start_at timestamptz NOT NULL,
        end_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT ck_planning_employee_reservation_window CHECK (end_at > start_at)
      )`);
    await m.exec(
      `CREATE INDEX ix_planning_employee_reservation_employee ON ${S}.planning_employee_reservation
         (employee_id, start_at)`,
    );
    await m.exec(
      `CREATE INDEX ix_planning_employee_reservation_schedule ON ${S}.planning_employee_reservation
         (tenant_id, schedule_id)`,
    );
    await m.enableTenantRls(`${S}.planning_schedule_mirror`);
    await m.enableTenantRls(`${S}.planning_employee_reservation`);
    await m.enableSiteRls(`${S}.planning_employee_reservation`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: [`${S}.planning_schedule_mirror`, `${S}.planning_employee_reservation`],
    });
    // Each published version replaces the schedule's rows; a release removes them.
    await m.exec(`GRANT DELETE ON ${S}.planning_employee_reservation TO ${m.appRole}`);
  },
};
