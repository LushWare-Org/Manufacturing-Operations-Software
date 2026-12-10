/**
 * Planning's bookings outside planning (I §12.2): a workstation's planned load against its
 * capacity units, recorded from the resources integration test. An employee's crew bookings are
 * covered with the employee screen (employee.e2e.ts).
 */
import { expect, test } from '@playwright/test';
import { StubApi, resourcesFixture } from './api';

const hours = (minutes: number) => `${Math.round(minutes / 6) / 10} h`;

test('a workstation shows the planned load and where it exceeds its capacity', async ({ page }) => {
  const f = resourcesFixture();
  const ws = f.workstation;
  const load = f.planningLoad;
  const empty = { items: [], next_cursor: null };
  const api = new StubApi([f.plantA]);
  api
    .on('GET', '/api/v1/production-lines', () => empty)
    .on('GET', '/api/v1/work-centers', () => empty)
    .on('GET', '/api/v1/workstations', () => ({ items: [ws], next_cursor: null }))
    .on('GET', `/api/v1/workstations/${ws.id}/planning-load`, () => load);
  await api.install(page, { siteId: f.plantA });
  await page.goto('/resources');
  await page.getByRole('tab', { name: 'Workstations' }).click({ timeout: 60_000 });
  await page
    .getByRole('row', { name: new RegExp(ws.code) })
    .getByRole('button', { name: 'Planned load' })
    .click();

  const dialog = page.getByRole('dialog', { name: `Planned load · ${ws.code}` });
  await expect(dialog).toContainText(
    `${hours(load.booked_minutes)} booked by planning in the next 14 days`,
  );
  await expect(dialog).toContainText(`capacity ${ws.capacity_units} at a time`);
  expect(load.over_capacity).toBe(true);
  await expect(dialog.getByText('over capacity')).toBeVisible();
  for (const b of load.bookings) {
    const row = dialog.getByRole('row', { name: new RegExp(b.order_number) });
    await expect(row).toContainText(`${b.concurrent} / ${ws.capacity_units}`);
    await expect(row).toContainText(`${b.schedule_number} v${b.version_no}`);
  }
  expect(api.unmatched).toEqual([]);
});
