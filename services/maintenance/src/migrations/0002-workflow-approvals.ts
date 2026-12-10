/**
 * Approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §13.1): the policy switch, and where a submitted work order / a cost adjustment waits for its
 * decision (NULL until it needs one).
 */
import type { Migration } from '@mom/service-kit';

const CHECK = (c: string) => `CHECK (${c} IN ('module', 'workflow'))`;

export const workflowApprovals: Migration = {
  id: '0002_workflow_approvals',
  async up(m) {
    await m.exec(`
      ALTER TABLE maintenance.maintenance_policy
        ADD COLUMN approval_engine varchar(20) NOT NULL DEFAULT 'module',
        ADD CONSTRAINT ck_maintenance_policy_approval_engine ${CHECK('approval_engine')}`);
    for (const table of ['work_order', 'cost_entry']) {
      await m.exec(`
        ALTER TABLE maintenance.${table}
          ADD COLUMN approval_engine varchar(20),
          ADD CONSTRAINT ck_${table}_approval_engine ${CHECK('approval_engine')}`);
    }
  },
};
