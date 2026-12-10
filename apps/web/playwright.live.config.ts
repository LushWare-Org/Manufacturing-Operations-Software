/**
 * Live browser tests: the app against running services, nothing stubbed. The first web server
 * starts organization, product definition, resources, production, workforce and planning
 * (tests/e2e/src/live-stack.ts) on the Docker Postgres test databases and Redpanda, seeds a
 * released order with a published schedule through their APIs and writes what it made to
 * e2e/live/.stack.json. The second is the Vite dev server, which proxies /api/v1 to them.
 *
 *   docker compose up -d postgres redpanda
 *   pnpm --filter @mom/web test:live
 *
 * MOM_TEST_DB_HOST / TEST_KAFKA point the stack elsewhere (as for the integration tests).
 */
import { defineConfig } from '@playwright/test';

const PORT = 5180;
const channel = process.env.PW_CHANNEL ?? 'chrome';

export default defineConfig({
  testDir: 'e2e/live',
  testMatch: '**/*.live.ts',
  // One seeded world, changed by some tests: run them in order.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? 'github' : 'list',
  timeout: 90_000,
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: channel || undefined,
    viewport: { width: 1600, height: 1000 },
    timezoneId: 'UTC',
    locale: 'en-GB',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'pnpm --filter @mom/e2e-tests live-stack',
      url: 'http://localhost:8199/ready',
      // Migrating six databases and waiting for the events takes a while.
      timeout: 300_000,
      reuseExistingServer: false,
      stdout: 'pipe',
      env: Object.fromEntries(
        ['MOM_TEST_DB_HOST', 'TEST_KAFKA'].flatMap((k) =>
          process.env[k] ? [[k, process.env[k]!]] : [],
        ),
      ),
    },
    {
      command: `pnpm exec vite --port ${PORT} --strictPort`,
      url: `http://localhost:${PORT}`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: { VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '' },
    },
  ],
});
