/**
 * Dev server proxies the public API paths to the services, mirroring the Kong
 * gateway routes (deploy/gateway/kong.yml), so the app always calls same-origin
 * /api/v1/... in development and in production.
 */
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const organization = process.env.MOM_ORGANIZATION_URL ?? 'http://localhost:8101';
const productDefinition = process.env.MOM_PRODUCT_DEFINITION_URL ?? 'http://localhost:8102';

export default defineConfig({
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
      '/api/v1/product-definition': productDefinition,
    },
  },
  // Back-office app: ~250 KB gzipped, mostly Mantine. Split routes when modules grow.
  build: { sourcemap: true, chunkSizeWarningLimit: 1000 },
});
