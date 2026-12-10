/**
 * The published schedule seen from every screen it reaches, against the live services
 * (playwright.live.config.ts): no stubs, no recordings, the real clock. The stack seeded one
 * released order (0010 on workstation CNC-1 with an operator, 0020 on assembly) and published
 * its schedule through planning; its outbox events reached production, resources and workforce.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

interface Stack {
  tenant: string;
  email: string;
  plantId: string;
  workstationId: string;
  orderId: string;
  orderNumber: string;
  employeeId: string;
  employeeName: string;
  scheduleId: string;
  scheduleNumber: string;
}

// Written by the live stack once it is seeded, so read it when the tests run, not when loaded.
const stack = (): Stack =>
  JSON.parse(readFileSync(new URL('./.stack.json', import.meta.url), 'utf8')) as Stack;

async function signIn(page: Page, s: Stack) {
  await page.addInitScript(
    ({ email, org, site }) => {
      localStorage.setItem(
        'mom.session',
        JSON.stringify({
          mode: 'dev',
          user: { id: null, name: 'Pat Planner', email },
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
          organizationId: org,
          siteId: site,
        }),
      );
    },
    { email: s.email, org: s.tenant, site: s.plantId },
  );
}

const visible = (page: Page, text: string | RegExp) =>
  page.getByText(text).filter({ visible: true }).first();

test('the production order shows its published schedule and links to the Gantt', async ({
  page,
}) => {
  const s = stack();
  await signIn(page, s);
  await page.goto(`/production-orders/${s.orderId}`);
  // The first load waits for the dev server to compile the app.
  await expect(page.getByRole('heading', { name: s.orderNumber })).toBeVisible({
    timeout: 60_000,
  });
  const scheduled = page.getByText(/^Scheduled:/);
  await expect(scheduled).toContainText(`(${s.scheduleNumber} v1)`);
  for (const code of ['0010', '0020']) {
    await expect(page.getByRole('row', { name: new RegExp(`^${code} `) })).toBeVisible();
  }

  await page.getByRole('tab', { name: 'Work orders' }).click();
  await expect(visible(page, 'dates from schedule')).toBeVisible();

  await page.goto(`/production-orders/${s.orderId}`);
  await scheduled.getByText(`(${s.scheduleNumber} v1)`).click();
  await expect(page).toHaveURL(new RegExp(`/planning/schedules/${s.scheduleId}$`));
  await expect(page.getByRole('heading', { name: new RegExp(s.scheduleNumber) })).toBeVisible();
  for (const code of ['0010', '0020']) {
    await expect(page.getByText(`${s.orderNumber} · ${code}`, { exact: true })).toBeVisible();
  }
});

test('the workstation shows what planning booked on it', async ({ page }) => {
  const s = stack();
  await signIn(page, s);
  await page.goto('/resources');
  await page.getByRole('tab', { name: 'Workstations' }).click({ timeout: 60_000 });
  await page
    .getByRole('row', { name: /CNC-1/ })
    .getByRole('button', { name: 'Planned load' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Planned load · CNC-1' });
  await expect(dialog).toContainText('booked by planning in the next 14 days');
  const row = dialog.getByRole('row', { name: new RegExp(s.orderNumber) });
  await expect(row).toContainText(`${s.scheduleNumber} v1`);
  await expect(row).toContainText('1 / 1');
});

test('the operator sees the crew booking among their tasks', async ({ page }) => {
  const s = stack();
  await signIn(page, s);
  await page.goto(`/workforce/employees/${s.employeeId}`);
  await expect(visible(page, s.employeeName)).toBeVisible({ timeout: 60_000 });
  await page.getByRole('tab', { name: 'Tasks' }).click();
  await expect(visible(page, 'Booked by planning')).toBeVisible();
  await expect(visible(page, `${s.orderNumber} · 0010`)).toBeVisible();
  // On shift, with nothing else planned: no clash badge.
  await expect(page.getByText('clashes', { exact: true })).toHaveCount(0);
});

// Last: it changes the world the other tests read.
test('a workstation taken out of use raises a planning exception', async ({ page }) => {
  const s = stack();
  await signIn(page, s);
  await page.goto('/resources');
  await page.getByRole('tab', { name: 'Workstations' }).click({ timeout: 60_000 });
  const row = page.getByRole('row', { name: /CNC-1/ });
  await row.getByRole('button', { name: 'Set availability' }).click();
  await page.getByRole('menuitem', { name: 'maintenance' }).click();
  await expect(row).toContainText('maintenance');

  // resources → Kafka → planning: poll the list until the exception arrives.
  await expect(async () => {
    await page.goto('/planning/exceptions');
    await expect(visible(page, 'Workstation CNC-1 is maintenance')).toBeVisible({
      timeout: 3_000,
    });
  }).toPass({ timeout: 45_000 });
  const exception = page.getByRole('row', { name: /Workstation CNC-1 is maintenance/ });
  await expect(exception).toContainText(s.orderNumber);
});
