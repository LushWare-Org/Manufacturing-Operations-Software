/**
 * Approvals decided in Workflow & Approval (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §13.1): where a submitted plan / revision waits for its decision. NULL until submitted for
 * approval; `workflow` refuses the local approve / return / reject.
 */
import type { Migration } from '@mom/service-kit';

export const workflowApprovals: Migration = {
  id: '0003_workflow_approvals',
  async up(m) {
    for (const table of ['production_plan', 'schedule_revision']) {
      await m.exec(`
        ALTER TABLE planning.${table}
          ADD COLUMN approval_engine varchar(20),
          ADD CONSTRAINT ck_${table}_approval_engine CHECK (approval_engine IN ('module', 'workflow'))`);
    }
  },
};
