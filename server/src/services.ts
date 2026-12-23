/**
 * The twelve services the monolith runs, exactly as each one's own `src/all.ts` defines it:
 * migrations, API, consumers and maintenance job, plus the public path prefixes the gateway
 * sends to it (deploy/gateway/kong.yml, apps/web/vite.config.ts).
 *
 * Keep this list in step with the services: a new service, route prefix or maintenance job
 * there must be added here too (server/test/services.test.ts checks the routes against Kong).
 */
import type {
  Database,
  EventConsumer,
  KafkaPublisher,
  MaintenanceJob,
  Migration,
  ServiceApp,
  ServiceSettings,
  ServiceSettingsInput,
} from '@mom/service-kit';

import { createOrganizationApp } from '@mom/organization-service/app';
import { buildConsumers as organizationConsumers } from '@mom/organization-service/consumers';
import { MIGRATIONS as organizationMigrations } from '@mom/organization-service/migrations';
import * as organization from '@mom/organization-service/settings';

import { createProductDefinitionApp } from '@mom/product-definition-service/app';
import { buildConsumers as productDefinitionConsumers } from '@mom/product-definition-service/consumers';
import { MIGRATIONS as productDefinitionMigrations } from '@mom/product-definition-service/migrations';
import * as productDefinition from '@mom/product-definition-service/settings';

import { createResourcesApp } from '@mom/resources-service/app';
import { buildConsumers as resourcesConsumers } from '@mom/resources-service/consumers';
import { MIGRATIONS as resourcesMigrations } from '@mom/resources-service/migrations';
import * as resources from '@mom/resources-service/settings';

import { createProductionApp } from '@mom/production-service/app';
import { buildConsumers as productionConsumers } from '@mom/production-service/consumers';
import { MIGRATIONS as productionMigrations } from '@mom/production-service/migrations';
import * as production from '@mom/production-service/settings';

import { createWorkforceApp } from '@mom/workforce-service/app';
import { buildConsumers as workforceConsumers } from '@mom/workforce-service/consumers';
import { MIGRATIONS as workforceMigrations } from '@mom/workforce-service/migrations';
import * as workforce from '@mom/workforce-service/settings';

import { createInventoryApp } from '@mom/inventory-service/app';
import { buildConsumers as inventoryConsumers } from '@mom/inventory-service/consumers';
import { MIGRATIONS as inventoryMigrations } from '@mom/inventory-service/migrations';
import * as inventory from '@mom/inventory-service/settings';

import { createMaintenanceApp } from '@mom/maintenance-service/app';
import { buildConsumers as maintenanceConsumers } from '@mom/maintenance-service/consumers';
import { MIGRATIONS as maintenanceMigrations } from '@mom/maintenance-service/migrations';
import * as maintenance from '@mom/maintenance-service/settings';

import { createQualityApp } from '@mom/quality-service/app';
import { buildConsumers as qualityConsumers } from '@mom/quality-service/consumers';
import { MIGRATIONS as qualityMigrations } from '@mom/quality-service/migrations';
import * as quality from '@mom/quality-service/settings';

import { createProcurementApp } from '@mom/procurement-service/app';
import { buildConsumers as procurementConsumers } from '@mom/procurement-service/consumers';
import { MIGRATIONS as procurementMigrations } from '@mom/procurement-service/migrations';
import * as procurement from '@mom/procurement-service/settings';

import { createPlanningApp } from '@mom/planning-service/app';
import { buildConsumers as planningConsumers } from '@mom/planning-service/consumers';
import { MIGRATIONS as planningMigrations } from '@mom/planning-service/migrations';
import * as planning from '@mom/planning-service/settings';

import { createWorkflowApp } from '@mom/workflow-service/app';
import { buildConsumers as workflowConsumers } from '@mom/workflow-service/consumers';
import { MIGRATIONS as workflowMigrations } from '@mom/workflow-service/migrations';
import * as workflow from '@mom/workflow-service/settings';

import { createCostPerformanceApp } from '@mom/cost-performance-service/app';
import { buildConsumers as costPerformanceConsumers } from '@mom/cost-performance-service/consumers';
import { MIGRATIONS as costPerformanceMigrations } from '@mom/cost-performance-service/migrations';
import * as costPerformance from '@mom/cost-performance-service/settings';

// The services do not export their maintenance jobs (src/jobs.ts) as a package entry point,
// so they are imported from source; the bundle includes them like any other service code.
import { MAINTENANCE_JOB as resourcesJob } from '../../services/resources/src/jobs';
import { MAINTENANCE_JOB as workforceJob } from '../../services/workforce/src/jobs';
import { MAINTENANCE_JOB as inventoryJob } from '../../services/inventory/src/jobs';
import { MAINTENANCE_JOB as maintenanceJob } from '../../services/maintenance/src/jobs';
import { MAINTENANCE_JOB as qualityJob } from '../../services/quality/src/jobs';
import { MAINTENANCE_JOB as procurementJob } from '../../services/procurement/src/jobs';
import { MAINTENANCE_JOB as planningJob } from '../../services/planning/src/jobs';
import { MAINTENANCE_JOB as workflowJob } from '../../services/workflow/src/jobs';
import { MAINTENANCE_JOB as costPerformanceJob } from '../../services/cost-performance/src/jobs';

type Consumers = (db: Database, dlq: KafkaPublisher) => EventConsumer[];

export interface ServiceModule {
  /** Service name, e.g. "product-definition" (also its settings' serviceName). */
  name: string;
  /** Local database name, e.g. "mom_product_definition". */
  database: string;
  /** Role prefix, e.g. "product_definition" (roles <prefix>_app and <prefix>_system). */
  rolePrefix: string;
  /** Public path prefixes routed to this service (prefix match, as Kong does). */
  routes: string[];
  settings: (overrides: Partial<ServiceSettingsInput>) => ServiceSettings;
  migrations: Migration[];
  createApp: (settings: ServiceSettings) => Promise<ServiceApp>;
  consumers?: Consumers;
  maintenance?: MaintenanceJob;
}

const consumersOf =
  (
    build: (db: Database, options: { dlqPublisher: KafkaPublisher }) => EventConsumer[],
  ): Consumers =>
  (db, dlq) =>
    build(db, { dlqPublisher: dlq });

/** In start order: organization first (it migrates first and answers permission lookups). */
export const SERVICES: ServiceModule[] = [
  {
    name: organization.SERVICE,
    database: organization.DATABASE,
    rolePrefix: organization.ROLE_PREFIX,
    routes: [
      '/api/v1/me',
      '/api/v1/organizations',
      '/api/v1/organization',
      '/api/v1/sites',
      '/api/v1/departments',
      '/api/v1/members',
      '/api/v1/invitations',
      '/api/v1/roles',
      '/api/v1/permissions',
      '/api/v1/documents',
    ],
    settings: organization.organizationSettings,
    migrations: organizationMigrations,
    createApp: (s) => createOrganizationApp(s),
    consumers: consumersOf(organizationConsumers),
  },
  {
    name: productDefinition.SERVICE,
    database: productDefinition.DATABASE,
    rolePrefix: productDefinition.ROLE_PREFIX,
    routes: ['/api/v1/items', '/api/v1/boms', '/api/v1/routings', '/api/v1/product-definition'],
    settings: productDefinition.productDefinitionSettings,
    migrations: productDefinitionMigrations,
    createApp: (s) => createProductDefinitionApp(s),
    consumers: consumersOf(productDefinitionConsumers),
  },
  {
    name: resources.SERVICE,
    database: resources.DATABASE,
    rolePrefix: resources.ROLE_PREFIX,
    routes: [
      '/api/v1/work-centers',
      '/api/v1/production-lines',
      '/api/v1/workstations',
      '/api/v1/resources',
      '/api/v1/machines',
      '/api/v1/machine-categories',
      '/api/v1/machine-manufacturers',
      '/api/v1/downtime-reasons',
      '/api/v1/capability-definitions',
      '/api/v1/specification-definitions',
      '/api/v1/asset-locations',
      '/api/v1/sensors',
      '/api/v1/sensor-integrations',
      '/api/v1/integrations/telemetry',
    ],
    settings: resources.resourcesSettings,
    migrations: resourcesMigrations,
    createApp: (s) => createResourcesApp(s),
    consumers: consumersOf(resourcesConsumers),
    maintenance: resourcesJob,
  },
  {
    name: production.SERVICE,
    database: production.DATABASE,
    rolePrefix: production.ROLE_PREFIX,
    // Prefix: also /api/v1/production-orders and /api/v1/production-records.
    routes: ['/api/v1/production', '/api/v1/work-orders', '/api/v1/wip'],
    settings: production.productionSettings,
    migrations: productionMigrations,
    createApp: (s) => createProductionApp(s),
    consumers: consumersOf(productionConsumers),
  },
  {
    name: workforce.SERVICE,
    database: workforce.DATABASE,
    rolePrefix: workforce.ROLE_PREFIX,
    routes: ['/api/v1/workforce'],
    settings: workforce.workforceSettings,
    migrations: workforceMigrations,
    createApp: (s) => createWorkforceApp(s),
    consumers: consumersOf(workforceConsumers),
    maintenance: workforceJob,
  },
  {
    name: inventory.SERVICE,
    database: inventory.DATABASE,
    rolePrefix: inventory.ROLE_PREFIX,
    routes: ['/api/v1/inventory'],
    settings: inventory.inventorySettings,
    migrations: inventoryMigrations,
    createApp: (s) => createInventoryApp(s),
    consumers: consumersOf(inventoryConsumers),
    maintenance: inventoryJob,
  },
  {
    name: maintenance.SERVICE,
    database: maintenance.DATABASE,
    rolePrefix: maintenance.ROLE_PREFIX,
    routes: ['/api/v1/maintenance'],
    settings: maintenance.maintenanceSettings,
    migrations: maintenanceMigrations,
    createApp: (s) => createMaintenanceApp(s),
    consumers: consumersOf(maintenanceConsumers),
    maintenance: maintenanceJob,
  },
  {
    name: quality.SERVICE,
    database: quality.DATABASE,
    rolePrefix: quality.ROLE_PREFIX,
    routes: ['/api/v1/quality'],
    settings: quality.qualitySettings,
    migrations: qualityMigrations,
    createApp: (s) => createQualityApp(s),
    consumers: consumersOf(qualityConsumers),
    maintenance: qualityJob,
  },
  {
    name: procurement.SERVICE,
    database: procurement.DATABASE,
    rolePrefix: procurement.ROLE_PREFIX,
    routes: ['/api/v1/procurement'],
    settings: procurement.procurementSettings,
    migrations: procurementMigrations,
    createApp: (s) => createProcurementApp(s),
    consumers: consumersOf(procurementConsumers),
    maintenance: procurementJob,
  },
  {
    name: planning.SERVICE,
    database: planning.DATABASE,
    rolePrefix: planning.ROLE_PREFIX,
    routes: ['/api/v1/planning'],
    settings: planning.planningSettings,
    migrations: planningMigrations,
    createApp: (s) => createPlanningApp(s),
    consumers: consumersOf(planningConsumers),
    maintenance: planningJob,
  },
  {
    name: workflow.SERVICE,
    database: workflow.DATABASE,
    rolePrefix: workflow.ROLE_PREFIX,
    routes: ['/api/v1/workflow'],
    settings: workflow.workflowSettings,
    migrations: workflowMigrations,
    createApp: (s) => createWorkflowApp(s),
    consumers: consumersOf(workflowConsumers),
    maintenance: workflowJob,
  },
  {
    name: costPerformance.SERVICE,
    database: costPerformance.DATABASE,
    rolePrefix: costPerformance.ROLE_PREFIX,
    routes: ['/api/v1/cost-performance'],
    settings: costPerformance.costPerformanceSettings,
    migrations: costPerformanceMigrations,
    createApp: (s) => createCostPerformanceApp(s),
    consumers: consumersOf(costPerformanceConsumers),
    maintenance: costPerformanceJob,
  },
];
