/**
 * Browser tests (Playwright): the real app in a real browser, served by the Vite dev server,
 * with the service API stubbed per test (e2e/api.ts). They cover what unit tests cannot:
 * layout, pointer interaction (Gantt drag-and-drop) and navigation between modules.
 *
 * Runs in the installed Google Chrome (`PW_CHANNEL` to change it; empty = Playwright's own
 * Chromium after `pnpm exec playwright install chromium`). The app runs in dev sign-in mode.
 */
import { defineConfig } from '@playwright/test';

const PORT = 5179;
const channel = process.env.PW_CHANNEL ?? 'chrome';

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: channel || undefined,
    viewport: { width: 1600, height: 1000 },
    timezoneId: 'UTC',
    locale: 'en-GB',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `pnpm exec vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // Dev sign-in: no Supabase project.
    env: { VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '' },
  },
});
