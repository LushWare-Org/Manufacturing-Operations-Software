/**
 * Production order screen in the browser: production's own planned dates beside the dates of
 * the published planning schedule (order window and per operation), and the link to the schedule.
 */
import { expect, test } from '@playwright/test';
import { StubApi, planning, production } from './api';

const fmt = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(iso));

test('shows the published schedule beside the planned dates and links to it', async ({ page }) => {
  const p = production();
  const plan = planning();
  // The order sits in the captured planning schedule, so the link lands on a real page.
  const order = { ...p.order, schedule: { ...p.order.schedule!, schedule_id: plan.schedule.id } };
  const api = new StubApi([p.plantA, plan.plantA]);
  const base = `/api/v1/production-orders/${order.id}`;
  api
    .on('GET', base, () => order)
    .on('GET', `${base}/progress`, () => p.progress)
    .on('GET', `${base}/operations`, () => p.operations)
    .on('GET', `/api/v1/planning/schedules/${plan.schedule.id}`, () => plan.schedule)
    .on('GET', `/api/v1/planning/schedule-versions/${plan.version.id}`, () => plan.version)
    .on('GET', `/api/v1/planning/schedules/${plan.schedule.id}/gantt`, () => plan.gantt);
  await api.install(page);
  await page.goto(`/production-orders/${order.id}`);

  // The first load waits for the dev server to compile the app.
  await expect(page.getByRole('heading', { name: order.order_number })).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByText(`Planned: ${fmt(order.planned_start_at!)} → ${fmt(order.planned_end_at!)}`),
  ).toBeVisible();
  const scheduled = page.getByText(/^Scheduled:/);
  await expect(scheduled).toContainText(
    `Scheduled: ${fmt(order.schedule.start_at!)} → ${fmt(order.schedule.end_at!)}`,
  );

  // Each operation shows its scheduled slot.
  await expect(page.getByRole('columnheader', { name: 'Scheduled' })).toBeVisible();
  for (const op of p.operations) {
    const cells = page.getByRole('row', { name: new RegExp(`^${op.operation_code} `) });
    await expect(cells).toContainText(fmt(op.schedule!.start_at));
    await expect(cells).toContainText(fmt(op.schedule!.end_at));
  }

  await scheduled.getByText(`(${order.schedule.schedule_number} v1)`).click();
  await expect(page).toHaveURL(new RegExp(`/planning/schedules/${plan.schedule.id}$`));
  await expect(
    page.getByRole('heading', { name: new RegExp(plan.schedule.schedule_number) }),
  ).toBeVisible();
});

test('an order without a published schedule shows no scheduled dates', async ({ page }) => {
  const p = production();
  const order = { ...p.order, schedule: null };
  const operations = p.operations.map((op) => ({ ...op, schedule: null }));
  const api = new StubApi([p.plantA]);
  const base = `/api/v1/production-orders/${order.id}`;
  api
    .on('GET', base, () => order)
    .on('GET', `${base}/progress`, () => p.progress)
    .on('GET', `${base}/operations`, () => operations);
  await api.install(page);
  await page.goto(`/production-orders/${order.id}`);
  await expect(page.getByText(/^Planned:/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/^Scheduled:/)).toHaveCount(0);
});

test('marks an order behind its schedule and work orders that follow it', async ({ page }) => {
  const p = production();
  // The schedule ended before the browser's clock: production reports the order behind it.
  const order = { ...p.order, is_behind_schedule: true };
  const operations = p.operations.map((op, i) => ({ ...op, is_behind_schedule: i === 0 }));
  const workOrders = p.workOrders.map((wo, i) =>
    i === 0 ? wo : { ...wo, planned_dates_source: 'user' as const },
  );
  const api = new StubApi([p.plantA]);
  const base = `/api/v1/production-orders/${order.id}`;
  api
    .on('GET', base, () => order)
    .on('GET', `${base}/progress`, () => p.progress)
    .on('GET', `${base}/operations`, () => operations)
    .on('GET', `${base}/work-orders`, () => workOrders);
  await api.install(page);
  await page.goto(`/production-orders/${order.id}`);

  await expect(page.getByText('behind schedule', { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
  const late = page.getByRole('row', { name: new RegExp(`^${operations[0]!.operation_code} `) });
  await expect(late).toContainText('· behind');
  const onTime = page.getByRole('row', { name: new RegExp(`^${operations[1]!.operation_code} `) });
  await expect(onTime).not.toContainText('· behind');

  await page.getByRole('tab', { name: 'Work orders' }).click();
  const followed = page.getByRole('row', { name: new RegExp(workOrders[0]!.work_order_number) });
  await expect(followed).toContainText('dates from schedule');
  const userDated = page.getByRole('row', { name: new RegExp(workOrders[1]!.work_order_number) });
  await expect(userDated).toBeVisible();
  await expect(userDated).not.toContainText('dates from schedule');
});

test('hands a work order dated by hand back to planning', async ({ page }) => {
  const p = production();
  const [first, second] = p.workOrders;
  // The second work order's dates were set by hand.
  const own = {
    ...second!,
    planned_start_at: '2026-12-20T06:00:00.000Z',
    planned_end_at: '2026-12-20T07:00:00.000Z',
    planned_dates_source: 'user' as const,
  };
  const followed = {
    ...second!,
    version: own.version + 1,
    planned_dates_source: 'schedule' as const,
  };
  let workOrders = [first!, own];
  const api = new StubApi([p.plantA]);
  const base = `/api/v1/production-orders/${p.order.id}`;
  api
    .on('GET', base, () => p.order)
    .on('GET', `${base}/progress`, () => p.progress)
    .on('GET', `${base}/operations`, () => p.operations)
    .on('GET', `${base}/work-orders`, () => workOrders)
    // released without an approval: no release request, so no approver names are needed
    .on('GET', `${base}/release-request`, () => ({ release_request: null }))
    .on('GET', '/api/v1/members', () => [])
    .on('POST', `/api/v1/work-orders/${own.id}/follow-planning`, () => {
      workOrders = [first!, followed];
      return followed;
    });
  await api.install(page);
  await page.goto(`/production-orders/${p.order.id}`);
  await page.getByRole('tab', { name: 'Work orders' }).click({ timeout: 60_000 });

  const row = page.getByRole('row', { name: new RegExp(own.work_order_number) });
  await expect(row).toContainText('dates set by hand');
  // The one already following the schedule offers nothing to hand back.
  const other = page.getByRole('row', { name: new RegExp(first!.work_order_number) });
  await expect(other.getByRole('button', { name: /follow planning/ })).toHaveCount(0);

  await row.getByRole('button', { name: /follow planning/ }).click();
  await expect(page.getByText(`${own.work_order_number} follows the schedule`)).toBeVisible();
  const [call] = api.find('POST', `/api/v1/work-orders/${own.id}/follow-planning`);
  expect(call!.headers['if-match']).toBe(`"${own.version}"`);
  await expect(row).toContainText('dates from schedule');
  await expect(row).not.toContainText('dates set by hand');
  expect(api.unmatched).toEqual([]);
});
