/**
 * Planning profile feed (docs/DEV_SECTIONS/I-planning-scheduling.md §1.3).
 *
 * `planning_feed_state` remembers, per employee, the digest of the last published planning
 * profile (skills, certifications, roster of the next days, approved unavailability) so the
 * maintenance job publishes `mom.workforce.employee.planning_profile.v1` only when it changes.
 */
import type { Migration } from '@mom/service-kit';

const S = 'workforce';

export const planningFeed: Migration = {
  id: '0002_planning_feed',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.planning_feed_state (
        tenant_id uuid NOT NULL,
        employee_id uuid NOT NULL,
        digest varchar(64) NOT NULL,
        version integer NOT NULL,
        published_at timestamptz NOT NULL,
        CONSTRAINT pk_planning_feed_state PRIMARY KEY (employee_id)
      )`);
    await m.enableTenantRls(`${S}.planning_feed_state`);
    await m.grantServiceRoles({ schemas: [S], mutable: [`${S}.planning_feed_state`] });
  },
};
