/**
 * Approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §13.1): `engine` records where an approval request is decided. `workflow` requests are
 * published to the workflow service and completed by its outcome events; the decision commands
 * here refuse them.
 */
import type { Migration } from '@mom/service-kit';

export const workflowApprovals: Migration = {
  id: '0004_workflow_approvals',
  async up(m) {
    await m.exec(`
      ALTER TABLE procurement.approval_request
        ADD COLUMN engine varchar(20) NOT NULL DEFAULT 'module',
        ADD CONSTRAINT ck_approval_request_engine CHECK (engine IN ('module', 'workflow'))`);
  },
};
