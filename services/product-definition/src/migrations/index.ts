/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { auditResources } from './0002-audit-resources';
import { manufacturingDefinitions } from './0003-manufacturing-definitions';
import { unitConversions } from './0004-unit-conversions';

export const MIGRATIONS: Migration[] = [
  initial,
  auditResources,
  manufacturingDefinitions,
  unitConversions,
];
