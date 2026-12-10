/**
 * Planning schedule screen in the browser (I §12): the Gantt chart of a draft version, moving
 * operations by drag-and-drop (time and machine), selecting by click, and read-only versions.
 */
import { expect, test, type Page } from '@playwright/test';
import { StubApi, planning, status } from './api';

type World = ReturnType<typeof planning>;

const HOUR = 3_600_000;
/** The first load waits for the dev server to compile the app. */
const FIRST_LOAD = 60_000;

function stub(change?: (f: World) => void) {
  const f = planning();
  change?.(f);
  const api = new StubApi([f.plantA]);
  const base = '/api/v1/planning';
  api
    .on('GET', `${base}/schedules/${f.schedule.id}`, () => f.schedule)
    .on('GET', `${base}/schedule-versions/${f.version.id}`, () => f.version)
    .on('GET', `${base}/schedules/${f.schedule.id}/gantt`, () => f.gantt)
    .on('PATCH', new RegExp(`^${base}/scheduled-operations/`), (call) => {
      const op = f.version.operations.find((o) => call.path.endsWith(o.id));
      return { ...op, ...(call.body as object) };
    });
  return { f, api };
}

async function open(page: Page, api: StubApi, f: World) {
  await api.install(page);
  await page.goto(`/planning/schedules/${f.schedule.id}`);
  await expect(
    page.getByRole('heading', { name: new RegExp(f.schedule.schedule_number) }),
  ).toBeVisible({ timeout: FIRST_LOAD });
  await expect(page.getByText('PO-1 · 10', { exact: true })).toBeVisible();
}

const row = (page: Page, key: string) => page.locator(`[data-row-key="${key}"]`);

/** Drag the bar labelled `label` by `shiftMs` on the time axis, dropping it on row `toRow`. */
async function drag(page: Page, f: World, label: string, shiftMs: number, toRow: string) {
  const bar = await page.getByText(label, { exact: true }).boundingBox();
  const from = f.gantt.bars.find((b) => b.label === label)!;
  const track = await row(page, from.row_key).boundingBox();
  const target = await row(page, toRow).boundingBox();
  const span = new Date(f.gantt.window.end).getTime() - new Date(f.gantt.window.start).getTime();
  const dx = (track!.width * shiftMs) / span;
  const x = bar!.x + Math.min(12, bar!.width / 2);
  const y = bar!.y + bar!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, target!.y + target!.height / 2, { steps: 12 });
  await page.mouse.up();
  return from;
}

test('drags an operation to another machine and a later time', async ({ page }) => {
  const { f, api } = stub();
  await open(page, api, f);
  await expect(page.getByText(/Drag a bar to move the operation/)).toBeVisible();
  const [m1Row, m2Row] = f.gantt.rows.map((r) => r.key) as [string, string];

  const bar = await drag(page, f, 'PO-1 · 10', 2 * HOUR, m2Row);
  expect(bar.row_key).toBe(m1Row);

  await expect.poll(() => api.find('PATCH', /scheduled-operations/).length).toBe(1);
  const [call] = api.find('PATCH', /scheduled-operations/);
  expect(call!.path).toBe(`/api/v1/planning/scheduled-operations/${bar.id}`);
  expect(call!.body).toEqual({
    start_at: new Date(new Date(bar.start).getTime() + 2 * HOUR).toISOString(),
    resource_type: 'machine',
    resource_id: f.machines.m2,
    slot_no: 1,
  });
  expect(call!.headers['if-match']).toBe(`"${f.version.version}"`);
  expect(call!.headers['idempotency-key']).toBeTruthy();
  await expect(page.getByText('Operation moved; the version was validated again')).toBeVisible();
  // The moved operation is selected and its panel opens.
  await expect(page.getByRole('heading', { name: /^PO-1 · 10/ })).toBeVisible();
});

test('a drag within the row changes only the start, snapped to 15 minutes', async ({ page }) => {
  const { f, api } = stub();
  await open(page, api, f);
  const m1Row = f.gantt.rows[0]!.key;
  // 3 h 05 min snaps to 3 h.
  const bar = await drag(page, f, 'PO-1 · 10', 3 * HOUR + 5 * 60_000, m1Row);
  await expect.poll(() => api.find('PATCH', /scheduled-operations/).length).toBe(1);
  expect(api.find('PATCH', /scheduled-operations/)[0]!.body).toEqual({
    start_at: new Date(new Date(bar.start).getTime() + 3 * HOUR).toISOString(),
  });
});

test('a click selects the operation without moving it', async ({ page }) => {
  const { f, api } = stub();
  await open(page, api, f);
  await page.getByText('PO-1 · 10', { exact: true }).click();
  await expect(page.getByRole('heading', { name: /^PO-1 · 10/ })).toBeVisible();
  expect(api.find('PATCH', /scheduled-operations/)).toHaveLength(0);
});

test('a refused move shows the reason', async ({ page }) => {
  const { f, api } = stub();
  api.on('PATCH', /scheduled-operations/, () =>
    status(409, {
      type: 'about:blank',
      title: 'The operation is pinned and cannot be moved',
      status: 409,
      code: 'OPERATION_PINNED',
    }),
  );
  await open(page, api, f);
  await drag(page, f, 'PO-1 · 10', HOUR, f.gantt.rows[0]!.key);
  await expect(page.getByText('The operation is pinned and cannot be moved')).toBeVisible();
});

test('a published version cannot be dragged', async ({ page }) => {
  const { f, api } = stub((w) => {
    w.version.status = 'published';
    w.version.allowed_actions = [];
    w.gantt.version_status = 'published';
  });
  await open(page, api, f);
  await expect(page.getByText(/Drag a bar to move the operation/)).toHaveCount(0);
  await drag(page, f, 'PO-1 · 10', 2 * HOUR, f.gantt.rows[1]!.key);
  // Without drag-and-drop a press-and-release is a plain click: it selects, nothing is sent.
  await page.waitForTimeout(300);
  expect(api.find('PATCH', /scheduled-operations/)).toHaveLength(0);
});
