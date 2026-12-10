/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { planningFeed } from './0002-planning-feed';
import { unitConversions } from './0003-unit-conversions';
import { workflowApprovals } from './0004-workflow-approvals';

export const MIGRATIONS: Migration[] = [initial, planningFeed, unitConversions, workflowApprovals];
