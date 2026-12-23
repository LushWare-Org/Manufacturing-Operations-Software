/**
 * Dev server proxies the public API paths to the services, mirroring the Kong
 * gateway routes (deploy/gateway/kong.yml), so the app always calls same-origin
 * /api/v1/... in development and in production.
 *
 * Proxy targets come from the shell or from apps/web/.env, .env.local (git-ignored),
 * .env.[mode] and .env.[mode].local; the shell wins. E.g. .env.local with
 *   MOM_API_URL=http://localhost:8000
 * sends every path to the monolith (server/).
 */
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  // Every variable (no VITE_ prefix filter): these are read here only, never sent to the browser.
  const env = loadEnv(mode, process.cwd(), '');
  // MOM_API_URL: one address for every service, e.g. the monolith (server/, :8000).
  const api = env.MOM_API_URL;
  const organization = env.MOM_ORGANIZATION_URL ?? api ?? 'http://localhost:8101';
  const productDefinition = env.MOM_PRODUCT_DEFINITION_URL ?? api ?? 'http://localhost:8102';
  const resources = env.MOM_RESOURCES_URL ?? api ?? 'http://localhost:8103';
  const production = env.MOM_PRODUCTION_URL ?? api ?? 'http://localhost:8104';
  const workforce = env.MOM_WORKFORCE_URL ?? api ?? 'http://localhost:8105';
  const inventory = env.MOM_INVENTORY_URL ?? api ?? 'http://localhost:8106';
  const maintenance = env.MOM_MAINTENANCE_URL ?? api ?? 'http://localhost:8107';
  const quality = env.MOM_QUALITY_URL ?? api ?? 'http://localhost:8108';
  const procurement = env.MOM_PROCUREMENT_URL ?? api ?? 'http://localhost:8109';
  const planning = env.MOM_PLANNING_URL ?? api ?? 'http://localhost:8110';
  const workflow = env.MOM_WORKFLOW_URL ?? api ?? 'http://localhost:8111';
  const costPerformance = env.MOM_COST_PERFORMANCE_URL ?? api ?? 'http://localhost:8112';

  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api/v1/me': organization,
        '/api/v1/organizations': organization,
        '/api/v1/organization': organization,
        '/api/v1/sites': organization,
        '/api/v1/departments': organization,
        '/api/v1/members': organization,
        '/api/v1/invitations': organization,
        '/api/v1/roles': organization,
        '/api/v1/permissions': organization,
        '/api/v1/documents': organization,
        '/api/v1/items': productDefinition,
        '/api/v1/boms': productDefinition,
        '/api/v1/routings': productDefinition,
        '/api/v1/product-definition': productDefinition,
        '/api/v1/work-centers': resources,
        '/api/v1/production-lines': resources,
        '/api/v1/workstations': resources,
        '/api/v1/resources': resources,
        // Machine & Asset Management (Module C).
        '/api/v1/machines': resources,
        '/api/v1/machine-categories': resources,
        '/api/v1/machine-manufacturers': resources,
        '/api/v1/downtime-reasons': resources,
        '/api/v1/capability-definitions': resources,
        '/api/v1/specification-definitions': resources,
        '/api/v1/asset-locations': resources,
        '/api/v1/sensors': resources,
        '/api/v1/sensor-integrations': resources,
        '/api/v1/integrations/telemetry': resources,
        // Prefix: also /api/v1/production-orders and /api/v1/production-records.
        '/api/v1/production': production,
        '/api/v1/work-orders': production,
        '/api/v1/wip': production,
        // Workforce Management (Module D): every route lives under /api/v1/workforce.
        '/api/v1/workforce': workforce,
        // Inventory & Materials Management (Module E): every route lives under /api/v1/inventory.
        '/api/v1/inventory': inventory,
        // Maintenance Management (Module F): every route lives under /api/v1/maintenance.
        '/api/v1/maintenance': maintenance,
        // Quality Management (Module G): every route lives under /api/v1/quality.
        '/api/v1/quality': quality,
        // Procurement Management (Module H): every route lives under /api/v1/procurement.
        '/api/v1/procurement': procurement,
        // Planning & Scheduling (Module I): every route lives under /api/v1/planning.
        '/api/v1/planning': planning,
        // Workflow & Approval Management (Module J): every route lives under /api/v1/workflow.
        '/api/v1/workflow': workflow,
        // Cost & Performance Management (Module K): every route lives under /api/v1/cost-performance.
        '/api/v1/cost-performance': costPerformance,
      },
    },
    // Back-office app: ~250 KB gzipped, mostly Mantine. Split routes when modules grow.
    build: { sourcemap: true, chunkSizeWarningLimit: 1000 },
  };
});
