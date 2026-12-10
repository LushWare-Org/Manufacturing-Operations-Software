/**
 * Every cost & performance screen in the browser, against the recorded world (real service
 * responses, fixtures/cost-performance-world.json): what each screen shows, and the request the
 * main actions send (path, If-Match version, body). CP_SCREENSHOTS=<folder> also saves a full-page
 * screenshot of every screen for visual review.
 */
import { expect, test, type Page } from '@playwright/test';
import { costPerformanceWorld, status, StubApi, type PlanningWorld } from './api';

const FIRST_LOAD = 60_000;
const BASE = '/api/v1/cost-performance';

const ROUTES = [
  '/cost-performance',
  '/cost-performance/production-costs',
  '/cost-performance/production-costs/{orderId}',
  '/cost-performance/materials',
  '/cost-performance/labor',
  '/cost-performance/maintenance-costs',
  '/cost-performance/quality-costs',
  '/cost-performance/machines',
  '/cost-performance/machines/{machineId}',
  '/cost-performance/oee',
  '/cost-performance/downtime',
  '/cost-performance/allocation',
  '/cost-performance/adjustments',
  '/cost-performance/runs',
  '/cost-performance/insights',
  '/cost-performance/settings',
];

interface Opened {
  world: PlanningWorld;
  api: StubApi;
  body: (template: string) => any;
  commands: () => { method: string; path: string; body: unknown; ifMatch: string | undefined }[];
}

const fill = (world: PlanningWorld, route: string) =>
  route.replace(/\{(\w+)\}/g, (_, k: string) => world.ids[k]!);

async function open(page: Page, route: string): Promise<Opened> {
  const world = costPerformanceWorld();
  const api = new StubApi([world.ids.siteId!])
    .replay(world, BASE)
    .on('POST', /^\/api\/v1\/cost-performance\//, () => ({}))
    .on('PUT', /^\/api\/v1\/cost-performance\//, () => ({}))
    .on('PATCH', /^\/api\/v1\/cost-performance\//, () => ({}))
    // the machine filter of the OEE screen lists the plant's machines (resources)
    .on('GET', '/api/v1/machines', () => ({ items: [], next_cursor: null }));
  await api.install(page, { siteId: world.ids.siteId });
  await page.goto(fill(world, route));
  try {
    await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible({
      timeout: FIRST_LOAD,
    });
  } finally {
    await discover(api);
  }
  return {
    world,
    api,
    body: (template) => world.responses[template]!.body,
    commands: () =>
      api.calls
        .filter((c) => c.method !== 'GET' && c.path.startsWith(`${BASE}/`))
        .map((c) => ({
          method: c.method,
          path: c.path.slice(BASE.length),
          body: c.body,
          ifMatch: c.headers['if-match'],
        })),
  };
}

/** CP_DISCOVER=<file>: append the requests the recording lacks (to extend cost-performance-urls.json). */
async function discover(api: StubApi) {
  if (!process.env.CP_DISCOVER) return;
  const { appendFileSync } = await import('node:fs');
  for (const m of api.missing) appendFileSync(process.env.CP_DISCOVER, `${m}\n`);
}

/** Nothing the screen asked for was missing from the recording, and no error is shown. */
async function complete(page: Page, o: Opened) {
  await page.waitForLoadState('networkidle');
  await discover(o.api);
  expect(o.api.missing, 'requests without a recorded response').toEqual([]);
  expect(o.api.unmatched, 'requests to other services without a stub').toEqual([]);
  await expect(page.getByText(/Not recorded|Not stubbed|Something went wrong/)).toHaveCount(0);
}

async function shot(page: Page, name: string) {
  const dir = process.env.CP_SCREENSHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: true });
}

test.describe('cost & performance screens', () => {
  test.setTimeout(120_000);
  for (const route of ROUTES) {
    test(`renders ${route}`, async ({ page }) => {
      const o = await open(page, route);
      await complete(page, o);
      await shot(page, route.replace(/^\//, '').replace(/[/{}]+/g, '_') || 'overview');
    });
  }
});

const SETTINGS_TABS = [
  'Policy',
  'Labor rates',
  'Machine rates',
  'Standard costs',
  'Exchange rates',
  'Periods',
  'Calendars',
  'Ideal cycle times',
  'Downtime reasons',
  'Status classification',
  'KPI definitions',
];

test.describe('cost & performance actions', () => {
  test.setTimeout(120_000);

  test('shows every settings tab from the recording', async ({ page }) => {
    const o = await open(page, '/cost-performance/settings');
    for (const tab of SETTINGS_TABS) {
      await page.getByRole('tab', { name: tab }).click();
      await page.waitForLoadState('networkidle');
      await shot(page, `settings_${tab.replace(/\s+/g, '-').toLowerCase()}`);
    }
    await complete(page, o);
    // finance-owned records are marked (exchange rate source, closed period)
    await page.getByRole('tab', { name: 'Exchange rates' }).click();
    await expect(page.getByText('finance:FX-2026-12-01')).toBeVisible();
  });

  test('edits the status classification and saves every row', async ({ page }) => {
    const o = await open(page, '/cost-performance/settings');
    await page.getByRole('tab', { name: 'Status classification' }).click();
    const recorded = o.body('/status-classifications') as { operational_status: string }[];
    await page.getByRole('button', { name: 'Edit classification' }).click();
    await page.getByRole('combobox', { name: 'Time class of idle' }).click();
    await page.getByRole('option', { name: 'unplanned stop', exact: true }).click();
    await page.getByLabel('idle is planned').check();
    // a status resources reports that the defaults do not list
    await page.getByLabel('Another status').fill('cleaning');
    await page.getByRole('button', { name: 'Add status' }).click();
    await page.getByRole('combobox', { name: 'Time class of cleaning' }).click();
    await page.getByRole('option', { name: 'planned stop', exact: true }).click();
    await page.getByRole('button', { name: 'Save classification' }).click();
    await expect.poll(() => o.commands().length).toBe(1);
    const [put] = o.commands();
    expect(put!.method).toBe('PUT');
    expect(put!.path).toBe('/status-classifications');
    const rows = (put!.body as { rows: Record<string, unknown>[] }).rows;
    expect(rows).toHaveLength(recorded.length + 1);
    expect(rows.find((r) => r.operational_status === 'idle')).toMatchObject({
      time_class: 'unplanned_stop',
      is_planned: true,
    });
    expect(rows.find((r) => r.operational_status === 'cleaning')).toMatchObject({
      time_class: 'planned_stop',
      oee_treatment: 'availability_loss',
      downtime_category: null,
    });
    // the operating class keeps the operating treatment (server rule)
    expect(rows.find((r) => r.operational_status === 'running')).toMatchObject({
      time_class: 'operating',
      oee_treatment: 'operating',
    });
  });

  test('offers the published schedule as the planned time basis', async ({ page }) => {
    const o = await open(page, '/cost-performance/settings');
    await page.getByRole('button', { name: 'Edit policy' }).click();
    await page.getByRole('dialog').getByLabel('Planned time basis').click();
    await page.getByRole('option', { name: 'Schedule (published operations)' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => o.commands().length).toBe(1);
    const [put] = o.commands();
    expect(put).toMatchObject({ method: 'PUT', path: '/policy' });
    expect((put!.body as Record<string, unknown>).planned_time_basis).toBe('schedule');
  });

  test('shows insights with their evidence and sends the decisions', async ({ page }) => {
    const o = await open(page, '/cost-performance/insights');
    await complete(page, o);
    const items = o.body('/insights?site_id={siteId}&status=open%2Cacknowledged').items as {
      id: string;
      kind: string;
      version: number;
      title: string;
    }[];
    const outlier = items.find((i) => i.kind === 'unit_cost_outlier')!;
    const card = page.getByTestId('insight').filter({ hasText: outlier.title });
    await expect(card.getByText('Median of earlier orders')).toBeVisible();
    await expect(card.getByText('Robust z-score', { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Open the cost breakdown' })).toBeVisible();
    await expect(
      page.getByTestId('insight').filter({ hasText: 'Steel supplier' }).getByText(/Agent/),
    ).toBeVisible();

    await card.getByRole('button', { name: 'Acknowledge' }).click();
    await expect.poll(() => o.commands().length).toBe(1);
    expect(o.commands()[0]).toMatchObject({
      method: 'POST',
      path: `/insights/${outlier.id}/acknowledge`,
      ifMatch: `"${outlier.version}"`,
    });

    // dismissing needs a reason
    await card.getByRole('button', { name: 'Dismiss' }).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', { name: /^Dismiss IN-/ });
    await expect(confirm).toBeDisabled();
    await dialog.getByRole('textbox').fill('Expected: first run after the die change');
    await confirm.click();
    await expect.poll(() => o.commands().length).toBe(2);
    expect(o.commands()[1]).toMatchObject({
      path: `/insights/${outlier.id}/dismiss`,
      body: { reason: 'Expected: first run after the die change' },
    });

    // the detectors can be run on demand for the plant
    await page.getByRole('button', { name: 'Run detectors' }).click();
    await expect.poll(() => o.commands().length).toBe(3);
    expect(o.commands()[2]).toMatchObject({
      path: '/insights/detect',
      body: { site_id: o.world.ids.siteId },
    });
  });

  test('leads from the overview to what needs attention', async ({ page }) => {
    const o = await open(page, '/cost-performance');
    await complete(page, o);
    const card = page
      .getByText('Needs attention')
      .locator('xpath=ancestor::div[contains(@class,"Card")][1]');
    await expect(card.getByText(/cost per unit far above/)).toBeVisible();
    await card.getByText('All insights').click();
    await expect(page).toHaveURL(/\/cost-performance\/insights$/);
    await expect(page.getByRole('heading', { name: 'Insights', level: 2 })).toBeVisible();
  });

  test('marks finance-posted adjustments and offers no local actions on them', async ({ page }) => {
    const o = await open(page, '/cost-performance/adjustments');
    await complete(page, o);
    const financeRow = page.getByRole('row').filter({ hasText: 'Freight invoice' });
    await expect(financeRow.getByText('finance', { exact: true })).toBeVisible();
    await expect(financeRow.getByRole('button')).toHaveCount(0);
    const pending = page.getByRole('row').filter({ hasText: 'Late scrap invoice' });
    await expect(pending.getByRole('button', { name: 'approve' })).toBeVisible();
  });

  test('opens a calculation run from the runs list with what it was calculated from', async ({
    page,
  }) => {
    const o = await open(page, '/cost-performance/runs');
    await page.getByRole('tab', { name: 'Calculation runs' }).click();
    const id = o.world.ids.firstRunId!;
    const run = o.body('/calculation-runs/{firstRunId}') as { run_type: string };
    await page.getByRole('button', { name: `Details of run ${id}` }).click();
    const drawer = page.getByRole('dialog', { name: 'Calculation run' });
    await expect(drawer.getByText('What it was calculated from')).toBeVisible();
    await expect(drawer.getByText(`run ${id}`)).toBeVisible();
    await expect(
      drawer.getByText(
        run.run_type === 'machine_performance' ? 'Planned time basis' : 'Policy version',
      ),
    ).toBeVisible();
    await drawer.getByRole('button', { name: 'Show raw inputs' }).click();
    await expect(drawer.locator('pre')).toContainText('"policy_version"');
    await shot(page, 'runs_drawer');
    await complete(page, o);
  });

  test('shows the planned time basis a machine-day used', async ({ page }) => {
    const o = await open(page, '/cost-performance/machines/{machineId}');
    const run = o.body('/calculation-runs/{machineRunId}') as {
      inputs: { planned_time_basis: string };
    };
    const label = {
      schedule: 'Published schedule',
      calendar: 'Plant calendar',
      status: 'Machine status (no calendar)',
    }[run.inputs.planned_time_basis]!;
    await page
      .getByRole('button', { name: /^Calculation of / })
      .first()
      .click();
    const drawer = page.getByRole('dialog', { name: 'Calculation run' });
    await expect(drawer.getByTestId('run-basis')).toHaveText(label);
    await expect(drawer.getByText('Machine-day')).toBeVisible();
    await shot(page, 'machine_run_drawer');
    await complete(page, o);
  });

  test('traces an order cost to its run and back to the production order', async ({ page }) => {
    const o = await open(page, '/cost-performance/production-costs/{orderId}');
    await page.getByText('How it was calculated').click();
    const drawer = page.getByRole('dialog', { name: 'Calculation run' });
    await expect(drawer.getByText('Rates applied')).toBeVisible();
    await expect(drawer.getByText('Material facts')).toBeVisible();
    await complete(page, o);
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await page.getByText('Production order', { exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/production-orders/${o.world.ids.orderId}$`));
  });

  test('records an observation about the order being looked at', async ({ page }) => {
    const o = await open(page, '/cost-performance/production-costs/{orderId}');
    await page.getByText('Record an observation').click();
    const dialog = page.getByRole('dialog', { name: 'Record an observation' });
    const save = dialog.getByRole('button', { name: 'Record observation' });
    await expect(save).toBeDisabled();
    await dialog.getByLabel('Title').fill('Setup scrap higher than usual');
    await dialog
      .getByLabel('What you noticed and why it matters')
      .fill('The first 20 parts after the die change were scrapped.');
    await dialog.getByLabel('Fact 1 label').fill('Scrapped at setup');
    await dialog.getByLabel('Fact 1 value').fill('20 units');
    await dialog.getByRole('button', { name: 'Add a fact' }).click();
    // a fact without a label is refused before sending
    await dialog.getByLabel('Fact 2 value').fill('twice the usual');
    await expect(dialog.getByText('Each fact needs a label')).toBeVisible();
    await expect(save).toBeDisabled();
    await dialog.getByRole('button', { name: 'Remove fact 2' }).click();
    await dialog.getByLabel('Confidence (%)').fill('35');
    await dialog.getByLabel('Suggested next step').fill('Review the setup instruction');
    await save.click();
    await expect.poll(() => o.commands().length).toBe(1);
    expect(o.commands()[0]).toMatchObject({
      method: 'POST',
      path: '/insights',
      body: {
        site_id: o.world.ids.siteId,
        subject_type: 'production_order',
        subject_id: o.world.ids.orderId,
        severity: 'info',
        title: 'Setup scrap higher than usual',
        evidence: [{ label: 'Scrapped at setup', value: '20 units' }],
        confidence: '0.35',
        suggested_action: { label: 'Review the setup instruction', href: null },
      },
    });
    await expect(dialog).toHaveCount(0);
  });

  test('records a plant-wide observation from the insights screen', async ({ page }) => {
    const o = await open(page, '/cost-performance/insights');
    await page.getByRole('button', { name: 'Record an observation' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record an observation' });
    await dialog.getByLabel('Title').fill('Energy tariff changes in January');
    await dialog
      .getByLabel('What you noticed and why it matters')
      .fill('Night shifts become cheaper; machine energy cost per hour will drop.');
    await dialog.getByRole('combobox', { name: 'Severity' }).click();
    await page.getByRole('option', { name: 'Warning' }).click();
    await shot(page, 'insights_record');
    await dialog.getByRole('button', { name: 'Record observation' }).click();
    await expect.poll(() => o.commands().length).toBe(1);
    expect(o.commands()[0]!.body).toEqual({
      site_id: o.world.ids.siteId,
      subject_type: 'site',
      subject_id: null,
      severity: 'warning',
      title: 'Energy tariff changes in January',
      rationale: 'Night shifts become cheaper; machine energy cost per hour will drop.',
      evidence: [],
      confidence: null,
      suggested_action: null,
    });
  });

  test('explains an order that has no cost yet and calculates it on request', async ({ page }) => {
    const world = costPerformanceWorld();
    const fresh = '01900000-0000-7000-8000-000000000001';
    const api = new StubApi([world.ids.siteId!])
      .replay(world, BASE)
      .on('GET', `${BASE}/production-costs/orders/${fresh}`, () =>
        status(404, {
          type: 'about:blank',
          title: 'The order has no cost calculation yet',
          status: 404,
          code: 'COST_NOT_CALCULATED',
        }),
      )
      .on('GET', `${BASE}/production-costs/orders/${fresh}/history`, () => [])
      .on('POST', `${BASE}/production-costs/calculate`, () => ({ runs: [] }));
    await api.install(page, { siteId: world.ids.siteId });
    await page.goto(`/cost-performance/production-costs/${fresh}`);
    await expect(page.getByText('Not calculated yet')).toBeVisible({ timeout: FIRST_LOAD });
    await page.getByRole('button', { name: 'Calculate now' }).click();
    await expect.poll(() => api.find('POST', `${BASE}/production-costs/calculate`).length).toBe(1);
    expect(api.find('POST', `${BASE}/production-costs/calculate`)[0]!.body).toEqual({
      order_ids: [fresh],
      reason: 'manual calculation',
    });
  });
});
