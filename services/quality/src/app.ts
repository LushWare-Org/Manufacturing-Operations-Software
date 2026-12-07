import { createServiceApp, type ServiceAppOptions, type ServiceSettings } from '@mom/service-kit';
import { BatchesController } from './api/batches.controller';
import { ConfigController } from './api/config.controller';
import { InspectionsController } from './api/inspections.controller';
import { NonConformanceController } from './api/nonconformance.controller';
import { PlansController } from './api/plans.controller';
import { APPROVAL_COMMANDS } from './application/approvals';
import { BATCH_COMMANDS } from './application/batches';
import { CAPA_COMMANDS } from './application/capa';
import { CATALOG_COMMANDS } from './application/catalog';
import { PERMISSIONS } from './application/common';
import { DEFECT_COMMANDS } from './application/defects';
import { INSPECTION_COMMANDS } from './application/inspections';
import { NCR_COMMANDS } from './application/ncrs';
import { PLAN_COMMANDS } from './application/plans';
import { RCA_COMMANDS } from './application/rca';

export const QUALITY_COMMANDS = [
  ...CATALOG_COMMANDS,
  ...PLAN_COMMANDS,
  ...INSPECTION_COMMANDS,
  ...DEFECT_COMMANDS,
  ...NCR_COMMANDS,
  ...CAPA_COMMANDS,
  ...RCA_COMMANDS,
  ...BATCH_COMMANDS,
  ...APPROVAL_COMMANDS,
];

export function createQualityApp(
  settings: ServiceSettings,
  overrides: Partial<Omit<ServiceAppOptions, 'settings'>> = {},
) {
  return createServiceApp({
    settings,
    title: 'quality-service',
    slug: 'quality',
    permissionPrefix: 'quality',
    controllers: [
      ConfigController,
      PlansController,
      InspectionsController,
      NonConformanceController,
      BatchesController,
    ],
    commands: QUALITY_COMMANDS,
    // Plant-owned tables: commands run in the plants where the caller can read inspections.
    sitePermission: PERMISSIONS.INSPECTION_READ,
    ...overrides,
  });
}
