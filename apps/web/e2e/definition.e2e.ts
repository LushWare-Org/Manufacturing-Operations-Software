/**
 * Routing flow diagram and BOM alternatives (docs/DEV_SECTIONS/B §8.5), against responses
 * recorded from the product definition integration test (fixtures/definition-world.json): a
 * draft network routing CUT → (WELD ∥ PAINT) → FINAL and a draft BOM line with an alternative.
 */
import { expect, test, type Page } from '@playwright/test';
import { StubApi, definitionWorld, type PlanningWorld } from './api';

const FIRST_LOAD = 60_000;
/** The product definition paths the two pages read (replayed from the recording). */
const PATHS = ['routings', 'boms', 'items', 'work-centers', 'workstations', 'product-definition'];

async function open(page: Page, route: (w: PlanningWorld) => string) {
  const world = definitionWorld();
  const api = new StubApi([])
    .replay(world, '/api/v1', PATHS)
    .on('GET', '/api/v1/documents', () => ({ items: [], next_cursor: null }))
    // Commands answer with the recorded record (the screens then refetch it).
    .on('PUT', /^\/api\/v1\/routings\//, () => world.responses['/routings/{routingId}']!.body)
    .on('PATCH', /^\/api\/v1\/boms\//, () => world.responses['/boms/{bomId}']!.body);
  await api.install(page);
  await page.goto(route(world));
  await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible({
    timeout: FIRST_LOAD,
  });
  return { world, api };
}

async function complete(page: Page, api: StubApi) {
  await page.waitForLoadState('networkidle');
  expect(api.missing, 'requests without a recorded response').toEqual([]);
  expect(api.unmatched, 'requests without a stub').toEqual([]);
  await expect(page.getByText(/Not recorded|Not stubbed|Something went wrong/)).toHaveCount(0);
}

/** Centre of an operation's box in the diagram. */
async function box(page: Page, code: string) {
  const b = await page
    .getByRole('img', { name: 'Routing flow diagram' })
    .locator('g', { hasText: code })
    .first()
    .boundingBox();
  expect(b, code).not.toBeNull();
  return b!;
}

test('the flow tab draws the network: parallel branches side by side', async ({ page }) => {
  const { world, api } = await open(page, (w) => `/routings/${w.ids.routingId}`);
  await page.getByRole('tab', { name: 'Flow' }).click();
  const diagram = page.getByRole('img', { name: 'Routing flow diagram' });
  await expect(diagram).toBeVisible();
  const cut = await box(page, 'CUT');
  const weld = await box(page, 'WELD');
  const paint = await box(page, 'PAINT');
  const final = await box(page, 'FINAL');
  // Columns by depth: CUT, then WELD and PAINT together, then FINAL.
  expect(weld.x).toBeGreaterThan(cut.x);
  expect(paint.x).toBe(weld.x);
  expect(paint.y).not.toBe(weld.y);
  expect(final.x).toBeGreaterThan(weld.x);
  // One arrow per dependency.
  const { cut: c, weld: w, paint: p, final: f } = world.ids;
  const edges = await diagram
    .locator('path[data-edge]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-edge')).sort());
  expect(edges).toEqual([`${c}>${p}`, `${c}>${w}`, `${p}>${f}`, `${w}>${f}`].sort());
  await complete(page, api);
});

test('dependencies are edited by clicking in the diagram', async ({ page }) => {
  const { world, api } = await open(page, (w) => `/routings/${w.ids.routingId}`);
  await page.getByRole('button', { name: 'Edit dependencies' }).click();
  const dialog = page.getByRole('dialog', { name: 'Operation dependencies' });
  const op = (code: string) => dialog.getByRole('button', { name: new RegExp(`^${code} `) });

  // WELD → PAINT: PAINT now waits for WELD too and moves a column right.
  await op('WELD').click();
  await expect(op('WELD')).toHaveAttribute('aria-pressed', 'true');
  await op('PAINT').click();
  await expect(dialog.locator('path[data-edge]')).toHaveCount(5);
  // PAINT → CUT would close a circle: flagged before saving.
  await op('PAINT').click();
  await op('CUT').click();
  await expect(dialog.getByText(/depend on each other in a circle/)).toBeVisible();
  // Clicking the same pair again removes the arrow.
  await op('PAINT').click();
  await op('CUT').click();
  await expect(dialog.getByText(/depend on each other in a circle/)).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  const [put] = api.find('PUT', `/api/v1/routings/${world.ids.routingId}/dependencies`);
  const { cut, weld, paint, final } = world.ids;
  const key = (d: { predecessor_id: string; successor_id: string }) =>
    `${d.predecessor_id}>${d.successor_id}`;
  expect(
    (put!.body as { dependencies: { predecessor_id: string; successor_id: string }[] }).dependencies
      .map(key)
      .sort(),
  ).toEqual(
    [
      `${cut}>${weld}`,
      `${cut}>${paint}`,
      `${weld}>${paint}`,
      `${weld}>${final}`,
      `${paint}>${final}`,
    ].sort(),
  );
  expect(put!.headers['if-match']).toBe('"2"');
  await complete(page, api);
});

test("a BOM alternative's unit and notes are shown and edited", async ({ page }) => {
  const { world, api } = await open(page, (w) => `/boms/${w.ids.bomId}`);
  const row = page.getByRole('row', { name: /PLATE-B/ });
  await expect(row).toContainText('PLATE-B × 2 EA');
  await expect(row).toContainText('Only when PLATE is short');

  await row.getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit line 1' });
  const unit = dialog.getByRole('textbox', { name: 'Alternative unit' });
  const notes = dialog.getByRole('textbox', { name: 'Alternative notes' });
  await expect(unit).toHaveValue('EA');
  await expect(notes).toHaveValue('Only when PLATE is short');
  await unit.fill('ea');
  await notes.fill('Prototypes only');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  const [patch] = api.find('PATCH', `/api/v1/boms/${world.ids.bomId}/lines/${world.ids.lineId}`);
  expect(patch!.body).toEqual({
    alternatives: [
      {
        item_id: world.ids.plateBId,
        quantity: '2',
        priority: 1,
        uom: 'EA',
        notes: 'Prototypes only',
      },
    ],
  });
  await complete(page, api);
});
