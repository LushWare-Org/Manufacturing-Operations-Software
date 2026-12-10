import type { ApprovalEngine } from '@mom/contracts';

/**
 * Where a module's approvals are decided (docs/DEV_SECTIONS/J §13.1): in the module itself or in
 * Workflow & Approval. The choice applies to documents submitted after it changes; pending ones
 * finish where they started.
 */
export const engineOptions = (module: string): { value: ApprovalEngine; label: string }[] => [
  { value: 'module', label: `${module} (built-in approval levels)` },
  { value: 'workflow', label: 'Workflow & Approval (configurable workflows)' },
];

export const engineLabel = (engine: ApprovalEngine | null | undefined, module: string): string =>
  engine === 'workflow' ? 'Workflow & Approval' : `${module} (built-in)`;

export const ENGINE_HINT =
  'Applies to documents submitted from now on; pending approvals finish where they started.';

export const IN_WORKFLOW_NOTE =
  'This approval is decided in Workflow & Approval: approvers act on their task there, and the outcome is applied here automatically.';
