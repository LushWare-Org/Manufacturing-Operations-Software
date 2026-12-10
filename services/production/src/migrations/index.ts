/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { planningSchedule } from './0002-planning-schedule';
import { workOrderDatesSource } from './0003-work-order-dates-source';
import { releaseApproval } from './0004-release-approval';

export const MIGRATIONS: Migration[] = [
  initial,
  planningSchedule,
  workOrderDatesSource,
  releaseApproval,
];
