/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { workstationException } from './0002-workstation-exception';
import { workflowApprovals } from './0003-workflow-approvals';

export const MIGRATIONS: Migration[] = [initial, workstationException, workflowApprovals];
