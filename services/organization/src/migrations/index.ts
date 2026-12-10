/** Ordered, forward-only migrations. Append new ones; never edit an applied one. */
import type { Migration } from '@mom/service-kit';
import { initial } from './0001-initial';
import { platformCore } from './0002-platform-core';
import { productionPermissions } from './0003-production-permissions';
import { machinePermissions } from './0004-machine-permissions';
import { workforcePermissions } from './0005-workforce-permissions';
import { inventoryPermissions } from './0006-inventory-permissions';
import { maintenancePermissions } from './0007-maintenance-permissions';
import { qualityPermissions } from './0008-quality-permissions';
import { procurementPermissions } from './0009-procurement-permissions';
import { planningPermissions } from './0010-planning-permissions';
import { workflowPermissions } from './0011-workflow-permissions';
import { productionConfigPermission } from './0012-production-config-permission';
import { costPerformancePermissions } from './0013-cost-performance-permissions';

export const MIGRATIONS: Migration[] = [
  initial,
  platformCore,
  productionPermissions,
  machinePermissions,
  workforcePermissions,
  inventoryPermissions,
  maintenancePermissions,
  qualityPermissions,
  procurementPermissions,
  planningPermissions,
  workflowPermissions,
  productionConfigPermission,
  costPerformancePermissions,
];
