/**
 * Every planning screen in the browser, against the recorded planning world (real service
 * responses, fixtures/planning-world.json): what each screen shows, navigation between them,
 * and the request each main action sends (path, If-Match version, body).
 */
import { expect, test, type Page } from '@playwright/test';
import { StubApi, planningWorld, type PlanningWorld } from './api';

/** The first load waits for the dev server to compile the app. */
const FIRST_LOAD = 60_000;

const ROUTES = [
  '/planning',
  '/planning/plans',
  '/planning/plans/{planId}',
  '/planning/plans/{draftPlanId}',
  '/planning/runs',
  '/planning/runs/{runId}',
  '/planning/schedules',
  '/planning/schedules/{scheduleId}',
  '/planning/revisions',
  '/planning/revisions/{revisionId}',
  '/planning/exceptions',
  '/planning/exceptions/{exceptionId}',
  '/planning/capacity',
  '/planning/capacity/{capacityPlanId}',
  '/planning/resources',
  '/planning/materials',
  '/planning/priorities',
  '/planning/reports',
  '/planning/settings',
];

interface Opened {
  world: PlanningWorld;
  api: StubApi;
  /** Recorded body of a planning GET template. */
  body: (template: string) => any;
  /** The commands sent so far (method, path relative to /api/v1/planning, body, If-Match). */
  commands: () => { method: string; path: string; body: unknown; ifMatch: string | undefined }[];
}

const fill = (world: PlanningWorld, route: string) =>
  route.replace(/\{(\w+)\}/g, (_, k: string) => world.ids[k]!);

async function open(page: Page, route: string, site = true): Promise<Opened> {
  const world = planningWorld();
  const api = new StubApi([world.ids.siteId!])
    .replay(world)
    .on('POST', /^\/api\/v1\/planning\//, () => ({}))
    .on('PUT', /^\/api\/v1\/planning\//, () => ({}));
  await api.install(page, { siteId: site ? world.ids.siteId : undefined });
  await page.goto(fill(world, route));
  await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible({
    timeout: FIRST_LOAD,
  });
  return {
    world,
    api,
    body: (template) => world.responses[template]!.body,
    commands: () =>
      api.calls
        .filter((c) => c.method !== 'GET' && c.path.startsWith('/api/v1/planning/'))
        .map((c) => ({
          method: c.method,
          path: c.path.slice('/api/v1/planning'.length),
          body: c.body,
          ifMatch: c.headers['if-match'],
        })),
  };
}

/** Nothing the screen asked for was missing from the recording, and no error is shown. */
async function complete(page: Page, o: Opened) {
  await page.waitForLoadState('networkidle');
  expect(o.api.missing, 'requests without a recorded response').toEqual([]);
  expect(o.api.unmatched, 'requests to other services without a stub').toEqual([]);
  await expect(page.getByText(/Not recorded|Not stubbed|Something went wrong/)).toHaveCount(0);
}

test('every planning screen and tab renders from the recorded world, with and without a plant', async ({
  page,
}) => {
  test.setTimeout(300_000);
  for (const site of [true, false]) {
    const o = await open(page, ROUTES[0]!, site);
    for (const route of ROUTES) {
      await page.goto(fill(o.world, route));
      await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
      await complete(page, o);
      // Every tab of the screen loads from the recording too.
      for (const tab of await page.getByRole('tab').all()) {
        await tab.click();
        await complete(page, o);
      }
    }
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  }
});

test('dashboard: figures, exceptions by type and upcoming operations', async ({ page }) => {
  const o = await open(page, '/planning');
  await expect(page.getByText('Published schedules', { exact: true })).toBeVisible();
  await expect(page.getByText('Open exceptions by type')).toBeVisible();
  const upcoming = page.getByRole('row').filter({ hasText: 'PO-1' }).first();
  await expect(upcoming).toContainText('M1');
  await complete(page, o);
});

test('plans: open a draft plan from the list and submit it', async ({ page }) => {
  const o = await open(page, '/planning/plans');
  await expect(page.getByRole('row').filter({ hasText: 'PP-000001' })).toContainText('Week 50');
  await page.getByText('PP-000002', { exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/planning/plans/${o.world.ids.draftPlanId}$`));
  await expect(page.getByRole('heading', { name: 'PP-000002 · Week 51' })).toBeVisible();
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Submit done')).toBeVisible();
  expect(o.commands()).toEqual([
    {
      method: 'POST',
      path: `/production-plans/${o.world.ids.draftPlanId}/submit`,
      body: {},
      ifMatch: `"${o.body('/production-plans/{draftPlanId}').version}"`,
    },
  ]);
  await complete(page, o);
});

test('plans: an approved plan lists its orders with their scheduled end', async ({ page }) => {
  const o = await open(page, '/planning/plans/{planId}');
  await expect(page.getByRole('button', { name: 'Release', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'PO-2' })).toContainText('BRACKET');
  await complete(page, o);
});

test('runs: a run shows its result and opens its schedule', async ({ page }) => {
  const o = await open(page, '/planning/runs');
  await page.getByText('SR-000001', { exact: true }).click();
  await expect(page.getByText('4 of 4 scheduled')).toBeVisible();
  await page.getByText('Open schedule').click();
  await expect(page).toHaveURL(new RegExp(`/planning/schedules/${o.world.ids.scheduleId}$`));
  await complete(page, o);
});

test('revisions: impact of a breakdown revision, then submit', async ({ page }) => {
  const o = await open(page, '/planning/revisions/{revisionId}');
  await expect(page.getByText('M1 spindle failure')).toBeVisible();
  await expect(page.getByText('Changed operations', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(page.getByText('Submit done')).toBeVisible();
  expect(o.commands()).toEqual([
    {
      method: 'POST',
      path: `/schedule-revisions/${o.world.ids.revisionId}/submit`,
      body: {},
      ifMatch: `"${o.body('/schedule-revisions/{revisionId}').version}"`,
    },
  ]);
  await complete(page, o);
});

test('exceptions: resolving needs a reason', async ({ page }) => {
  const o = await open(page, '/planning/exceptions/{exceptionId}');
  await expect(page.getByText('Machine M1 is down (faulted): Spindle')).toBeVisible();
  await page.getByRole('button', { name: 'Resolve', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Resolve' });
  await expect(dialog.getByRole('button', { name: 'Resolve' })).toBeDisabled();
  await dialog.getByRole('textbox').fill('Spindle replaced');
  await dialog.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByText('Resolve done')).toBeVisible();
  expect(o.commands()).toEqual([
    {
      method: 'POST',
      path: `/exceptions/${o.world.ids.exceptionId}/resolve`,
      body: { reason: 'Spindle replaced' },
      ifMatch: `"${o.body('/exceptions/{exceptionId}').version}"`,
    },
  ]);
  await complete(page, o);
});

test('capacity: load of a calculated plan, and recalculate', async ({ page }) => {
  const o = await open(page, '/planning/capacity');
  await page.getByText('CP-000001', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'CP-000001 · Week 50 load' })).toBeVisible();
  await expect(page.getByText('Load by resource and day')).toBeVisible();
  await page.getByRole('button', { name: 'Recalculate' }).click();
  await expect(page.getByText('Capacity recalculated')).toBeVisible();
  expect(o.commands().map((c) => [c.method, c.path])).toEqual([
    ['POST', `/capacity-plans/${o.world.ids.capacityPlanId}/calculate`],
  ]);
  await complete(page, o);
});

test('resources: machines with live status and downtime', async ({ page }) => {
  const o = await open(page, '/planning/resources');
  const m1 = page.getByRole('row').filter({ hasText: 'M1 M1' });
  await expect(m1).toContainText(/faulted/i);
  await expect(page.getByRole('row').filter({ hasText: 'M2 M2' })).toContainText(/active/i);
  await complete(page, o);
});

test('materials: a short item is requested from procurement', async ({ page }) => {
  const o = await open(page, '/planning/materials');
  await expect(page.getByRole('row').filter({ hasText: 'STEEL' }).first()).toContainText('30');
  await page.getByRole('button', { name: /^STEEL: 30/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Request procurement of STEEL' });
  await dialog.getByRole('button', { name: 'Send request' }).click();
  await expect.poll(() => o.commands().length).toBe(1);
  const [request] = o.commands();
  expect(request).toMatchObject({
    method: 'POST',
    path: '/material-planning/procurement-requests',
    body: { site_id: o.world.ids.siteId, item_id: o.world.ids.steelId },
  });
  expect(Number((request!.body as { quantity: unknown }).quantity)).toBe(30);
  await complete(page, o);
});

test('resources: checking a window shows why a resource is busy', async ({ page }) => {
  const o = await open(page, '/planning/resources');
  const recorded = o.body('POST /resource-availability/check');
  o.api.on('POST', '/api/v1/planning/resource-availability/check', () => recorded);
  await page.getByRole('button', { name: 'Check a window' }).click();
  const dialog = page.getByRole('dialog', { name: 'Check availability for a window' });
  await dialog
    .getByRole('combobox', { name: 'Machine, workstation, work center or employee' })
    .click();
  await page.getByRole('option', { name: /^M1 · M1 \(machine\)/ }).click();
  await dialog.getByLabel('From').fill('2026-12-09T10:00');
  await dialog.getByLabel('To').fill('2026-12-09T12:00');
  await dialog.getByRole('button', { name: 'Check' }).click();
  await expect(dialog.getByText('Not available')).toBeVisible();
  for (const r of recorded.reasons) await expect(dialog).toContainText(r.message);
  const [check] = o.commands();
  expect(check).toMatchObject({
    method: 'POST',
    path: '/resource-availability/check',
    body: { site_id: o.world.ids.siteId, resource_type: 'machine', resource_id: o.world.ids.m1 },
  });
  const body = check!.body as { start_at: string; end_at: string };
  // The browser runs in UTC: the local times entered are the instants sent.
  expect([body.start_at, body.end_at]).toEqual([
    '2026-12-09T10:00:00.000Z',
    '2026-12-09T12:00:00.000Z',
  ]);
  await complete(page, o);
});

test('materials: checking chosen orders shows their readiness and shortages', async ({ page }) => {
  const o = await open(page, '/planning/materials');
  const recorded = o.body('POST /material-planning/check');
  o.api.on('POST', '/api/v1/planning/material-planning/check', () => recorded);
  await page.getByRole('button', { name: 'Check orders' }).click();
  const dialog = page.getByRole('dialog', { name: 'Check material for orders' });
  await dialog.getByRole('combobox', { name: 'Production orders' }).click();
  await page.getByRole('option', { name: /^PO-1 / }).click();
  await page.getByRole('option', { name: /^PO-2 / }).click();
  await dialog.getByRole('button', { name: 'Check' }).click();
  for (const r of recorded.readiness)
    await expect(dialog.getByRole('row').filter({ hasText: r.order_number })).toContainText(
      r.status,
    );
  await expect(dialog.getByRole('row').filter({ hasText: 'STEEL' }).first()).toBeVisible();
  expect(o.commands()).toEqual([
    {
      method: 'POST',
      path: '/material-planning/check',
      body: {
        site_id: o.world.ids.siteId,
        production_order_ids: [o.world.ids.orderA, o.world.ids.orderB],
      },
      ifMatch: undefined,
    },
  ]);
  await complete(page, o);
});

test('priorities: scores per order, and recalculate', async ({ page }) => {
  const o = await open(page, '/planning/priorities');
  await expect(page.getByRole('row').filter({ hasText: 'PO-1' })).toContainText('49.1');
  await page.getByRole('button', { name: 'Recalculate' }).click();
  await expect(page.getByText('Priorities recalculated')).toBeVisible();
  expect(o.commands().map((c) => [c.method, c.path])).toEqual([
    ['POST', '/production-priorities/recalculate'],
  ]);
  await complete(page, o);
});

test('reports: KPI figures and weekly table', async ({ page }) => {
  const o = await open(page, '/planning/reports');
  await expect(page.getByText('Schedule revisions', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('By week')).toBeVisible();
  await complete(page, o);
});

test('settings: the policy is saved with its version', async ({ page }) => {
  const o = await open(page, '/planning/settings');
  await expect(page.getByText('Default horizon')).toBeVisible();
  await page.getByRole('button', { name: 'Edit policy' }).click();
  const dialog = page.getByRole('dialog', { name: 'Planning policy' });
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Policy saved')).toBeVisible();
  const [save] = o.commands();
  expect(save).toMatchObject({
    method: 'PUT',
    path: '/policy',
    ifMatch: `"${o.body('/policy').version}"`,
    body: { default_horizon_days: 14, require_version_approval: true },
  });
  await complete(page, o);
});
