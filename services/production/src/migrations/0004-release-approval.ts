/**
 * Release approval (docs/DEV_SECTIONS/J-workflow-approval-management.md §13.1, docs/09 Saga 4).
 *
 * - `production_policy`: one row per organization; whether releasing needs an approval and who
 *   decides it (a Production approver, or Workflow & Approval).
 * - `release_request`: the pending command. `release` on a planned order that needs approval
 *   stores one (awaiting_approval) after every release check passed; the approval re-checks and
 *   releases in the approver's name. At most one awaiting request per order.
 */
import type { Migration } from '@mom/service-kit';

const S = 'production';

export const releaseApproval: Migration = {
  id: '0004_release_approval',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.production_policy (
        tenant_id uuid NOT NULL,
        release_requires_approval boolean NOT NULL DEFAULT false,
        approval_engine varchar(20) NOT NULL DEFAULT 'module',
        version integer NOT NULL,
        updated_at timestamptz NOT NULL,
        updated_by uuid,
        CONSTRAINT pk_production_policy PRIMARY KEY (tenant_id),
        CONSTRAINT ck_production_policy_engine CHECK (approval_engine IN ('module', 'workflow'))
      )`);
    await m.exec(`
      CREATE TABLE ${S}.release_request (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        order_id uuid NOT NULL,
        request_number varchar(30) NOT NULL,
        status varchar(30) NOT NULL,
        engine varchar(20) NOT NULL,
        reason text,
        requested_by uuid NOT NULL,
        requested_at timestamptz NOT NULL,
        decided_by uuid,
        decided_at timestamptz,
        outcome_reason text,
        version integer NOT NULL,
        CONSTRAINT pk_release_request PRIMARY KEY (id),
        CONSTRAINT uq_release_request_number UNIQUE (tenant_id, request_number),
        CONSTRAINT fk_release_request_order FOREIGN KEY (order_id) REFERENCES ${S}.production_order (id),
        CONSTRAINT ck_release_request_status CHECK (status IN ('awaiting_approval', 'released', 'rejected',
          'cancelled', 'failed')),
        CONSTRAINT ck_release_request_engine CHECK (engine IN ('module', 'workflow'))
      )`);
    await m.exec(
      `CREATE UNIQUE INDEX uq_release_request_awaiting ON ${S}.release_request (order_id)
         WHERE status = 'awaiting_approval'`,
    );
    await m.exec(
      `CREATE INDEX ix_release_request_order ON ${S}.release_request (tenant_id, order_id, requested_at DESC)`,
    );
    await m.enableTenantRls(`${S}.production_policy`);
    await m.enableTenantRls(`${S}.release_request`);
    await m.enableSiteRls(`${S}.release_request`);
    await m.grantServiceRoles({
      schemas: [S],
      mutable: [`${S}.production_policy`, `${S}.release_request`],
      appendOnly: [],
    });
  },
};
