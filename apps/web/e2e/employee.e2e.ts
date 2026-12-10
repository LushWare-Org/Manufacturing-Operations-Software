/**
 * The employee screen in the browser (module D): every tab renders the recorded workforce world
 * (an employee with skills, a certification, a shift, a training period, a workstation, a task
 * and planning bookings, recorded from the workforce integration test), and adding an
 * availability period sends the form.
 */
import { expect, test, type Page } from '@playwright/test';
import { Employee, EmployeePlanningLoad, WorkforceAvailabilityPeriod } from '@mom/contracts';
import { StubApi, status, workforceWorld } from './api';

const TABS = [
  'Overview',
  'Employment',
  'Skills',
  'Certifications',
  'Shifts',
  'Working hours',
  'Availability',
  'Workstations',
  'Tasks',
  'Attendance',
  'Documents',
  'History',
];

function world() {
  const w = workforceWorld();
  const body = (template: string) => w.responses[template]!.body;
  const employee = Employee.parse(body('/employees/{employeeId}'));
  return { w, employee, body, siteId: w.ids.siteId! };
}

async function open(page: Page) {
  const f = world();
  const api = new StubApi([f.siteId]);
  api
    .replay(f.w, '/api/v1/workforce')
    // Documents live in the organization service: none attached.
    .on('GET', '/api/v1/documents', () => ({ items: [], next_cursor: null }));
  await api.install(page, { siteId: f.siteId });
  await page.goto(`/workforce/employees/${f.employee.id}`);
  await expect(
    page.getByRole('heading', { name: new RegExp(f.employee.display_name) }),
  ).toBeVisible({
    timeout: 60_000,
  });
  return { ...f, api };
}

async function clean(page: Page, api: StubApi) {
  await page.waitForLoadState('networkidle');
  expect(api.missing, 'requests without a recorded response').toEqual([]);
  expect(api.unmatched, 'requests without a stub').toEqual([]);
  await expect(page.getByText(/Not recorded|Not stubbed|Something went wrong/)).toHaveCount(0);
}

test('every tab of the employee renders the recorded data', async ({ page }) => {
  test.setTimeout(180_000);
  const { api, employee, body } = await open(page);
  await expect(page.getByRole('tab')).toHaveText(TABS);
  await expect(page.getByText(employee.employee_number).first()).toBeVisible();
  const shows: Record<string, (string | RegExp)[]> = {
    Overview: ['Machine operator'],
    Skills: ['CNC turning', 'Independent'],
    Certifications: ['Machine safety'],
    Shifts: ['DAY'],
    Availability: [/training/i],
    Workstations: ['CNC-1'],
    Tasks: ['Toolroom tidy-up', 'Booked by planning', 'PO-1', 'PO-2'],
  };
  for (const tab of TABS) {
    await page.getByRole('tab', { name: tab }).click();
    for (const text of shows[tab] ?? []) {
      await expect(page.getByText(text).filter({ visible: true }).first()).toBeVisible();
    }
    await clean(page, api);
  }
  // The booking over the training period is flagged.
  const load = EmployeePlanningLoad.parse(body('/employees/{employeeId}/planning-load'));
  expect(load.has_clashes).toBe(true);
  await page.getByRole('tab', { name: 'Tasks' }).click();
  await expect(page.getByText('clashes', { exact: true })).toBeVisible();
  const clashing = load.bookings.find((b) => b.clashes.length > 0)!;
  await expect(page.getByRole('row', { name: new RegExp(clashing.order_number) })).toContainText(
    /training/i,
  );
});

test('adds an availability period through the form', async ({ page }) => {
  const { api, employee, body } = await open(page);
  const [recorded] = body('/employees/{employeeId}/availability-periods') as unknown[];
  const period = WorkforceAvailabilityPeriod.parse(recorded);
  api.on('POST', `/api/v1/workforce/employees/${employee.id}/availability-periods`, (call) =>
    status(201, { ...period, ...(call.body as object) }),
  );
  await page.getByRole('tab', { name: 'Availability' }).click();
  await page.getByRole('button', { name: 'Add period' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add availability period' });
  await dialog.getByLabel('Reason').fill('Dentist');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Period recorded')).toBeVisible();
  const [call] = api.find(
    'POST',
    `/api/v1/workforce/employees/${employee.id}/availability-periods`,
  );
  // The browser clock is 2026-12-09: the form proposes tomorrow until the day after.
  expect(call!.body).toMatchObject({
    availability_type: 'leave',
    reason: 'Dentist',
    is_planned: true,
  });
  expect(String((call!.body as { start_at: string }).start_at)).toMatch(/^2026-12-10/);
  expect(call!.headers['idempotency-key']).toBeTruthy();
});
