#!/usr/bin/env node
/**
 * Demo data for a food manufacturer (local development only).
 *
 *   node scripts/seed/hmfm-demo.mjs                 # organization code HMFM
 *   MOM_SEED_ORG_CODE=XYZ node scripts/seed/hmfm-demo.mjs
 *
 * Goes through the public API (gateway, dev auth) so domain rules apply and events
 * reach the other services. It acts as the organization's first active owner, looked
 * up in the local Docker Postgres. Re-runnable: records whose code already exists
 * are reused, not duplicated.
 *
 * Env: MOM_SEED_API (default http://localhost:8010), MOM_SEED_ORG_CODE (HMFM),
 *      MOM_SEED_PG_CONTAINER (mom-postgres-1).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const API = process.env.MOM_SEED_API ?? 'http://localhost:8010';
const ORG_CODE = process.env.MOM_SEED_ORG_CODE ?? 'HMFM';
const PG = process.env.MOM_SEED_PG_CONTAINER ?? 'mom-postgres-1';

// -- who we act as --------------------------------------------------------------------------
function psql(sql) {
  return execFileSync('docker', ['exec', PG, 'psql', '-U', 'postgres', '-d', 'mom_organization', '-tAc', sql], {
    encoding: 'utf8',
  }).trim();
}
const code = ORG_CODE.replace(/'/g, "''");
const row = psql(`SELECT t.id, m.user_id FROM organization.tenant t
  JOIN organization.member m ON m.tenant_id = t.id AND m.status = 'active'
  JOIN organization.member_role mr ON mr.member_id = m.id
  JOIN organization.role r ON r.id = mr.role_id AND r.all_permissions
  WHERE t.code = '${code}' ORDER BY m.created_at LIMIT 1`);
if (!row) throw new Error(`No organization ${ORG_CODE} with an active owner`);
const [ORG_ID, USER_ID] = row.split('|');
console.log(`Seeding ${ORG_CODE} (${ORG_ID}) as user ${USER_ID}`);

// -- HTTP -----------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body, version) {
  const headers = {
    authorization: 'Bearer dev',
    // A UUID dev user is used as the user id as is: the owner's own identity.
    'x-dev-user': USER_ID,
    'x-organization-id': ORG_ID,
    accept: 'application/json',
  };
  if (method !== 'GET') headers['idempotency-key'] = randomUUID();
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (version !== undefined) headers['if-match'] = `"${version}"`;
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(`${method} ${path} → ${res.status} ${data?.code ?? ''} ${data?.title ?? text}`);
    err.status = res.status;
    err.problem = data;
    throw err;
  }
  return data;
}

/**
 * Commands that reference records owned by another service wait for its projection
 * (Kafka → consumer) to catch up: retry while the reference is not known yet.
 */
async function eventually(fn, what) {
  let last;
  for (let i = 0; i < 30; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (![404, 409, 422].includes(e.status) || e.status === 409 && e.problem?.code === 'CONFLICT') throw e;
      const v = JSON.stringify(e.problem?.violations ?? '');
      if (i === 0) console.log(`  … waiting for ${what} (${e.problem?.code ?? e.status} ${v.slice(0, 160)})`);
      await sleep(1000);
    }
  }
  throw last;
}

async function list(path) {
  const sep = path.includes('?') ? '&' : '?';
  const data = await call('GET', `${path}${sep}limit=200`);
  return Array.isArray(data) ? data : data.items;
}

/** Find by code (or another key) or create. */
async function ensure(kind, path, key, body, { listPath = path, field = 'code', wait = false } = {}) {
  const existing = (await list(listPath)).find((r) => r[field] === key);
  if (existing) {
    console.log(`  = ${kind} ${key}`);
    return existing;
  }
  const create = () => call('POST', path, body);
  const created = wait ? await eventually(create, `${kind} ${key} references`) : await create();
  console.log(`  + ${kind} ${key}`);
  return created;
}

/** Run lifecycle actions in order, skipping ones the resource has already passed. */
async function advance(path, resource, actions) {
  let current = resource;
  for (const action of actions) {
    if (!current.allowed_actions?.includes(action)) continue;
    current = await eventually(() => call('POST', `${path}/${current.id}/${action}`, {}, current.version), `${action}`);
  }
  return current;
}

// -- 1. organization: sites, departments ------------------------------------------------------
console.log('\nSites & departments');
const plant = await ensure('site', '/api/v1/sites', 'CMB-PLT', {
  code: 'CMB-PLT',
  name: 'Colombo Food Plant',
  site_type: 'plant',
  time_zone: 'Asia/Colombo',
  description: 'Main production plant: bakery and sauce lines',
  phone: '+94 11 234 5678',
  address: {
    address_line_1: 'No. 45, Industrial Zone',
    city: 'Ekala, Ja-Ela',
    state_or_province: 'Western Province',
    postal_code: '11350',
    country_code: 'LK',
  },
});
await ensure('site', '/api/v1/sites', 'BYG-WH', {
  code: 'BYG-WH',
  name: 'Biyagama Distribution Warehouse',
  site_type: 'warehouse',
  time_zone: 'Asia/Colombo',
  description: 'Finished goods and packaging material store',
  address: { city: 'Biyagama', state_or_province: 'Western Province', postal_code: '11650', country_code: 'LK' },
});

for (const [c, name, description] of [
  ['PROD', 'Production', 'Mixing, baking, cooking, filling and packing'],
  ['QA', 'Quality Assurance', 'Food safety, HACCP and lab testing'],
  ['STORES', 'Stores & Logistics', 'Raw material receiving and finished goods dispatch'],
  ['MAINT', 'Engineering & Maintenance', 'Plant equipment and utilities'],
  ['PLAN', 'Production Planning', 'Scheduling and material planning'],
]) {
  await ensure('department', '/api/v1/departments', c, { code: c, name, description, site_id: plant.id });
}

// -- 2. resources: lines, work centers, workstations -----------------------------------------
console.log('\nProduction lines, work centers & workstations');
const lines = {};
for (const [c, name, description] of [
  ['L1-BAKERY', 'Line 1 - Biscuits', 'Mixing → baking → packing of biscuits'],
  ['L2-SAUCE', 'Line 2 - Sauces', 'Cooking → filling → packing of bottled sauces'],
]) {
  lines[c] = await ensure('production line', '/api/v1/production-lines', c, { site_id: plant.id, code: c, name, description }, { wait: true });
}

const wcs = {};
for (const [c, name, type, capacity, efficiency, description] of [
  ['MIX', 'Dough Mixing', 'mixing', 2, '95', 'Spiral and planetary mixers'],
  ['BAKE', 'Tunnel Oven Baking', 'baking', 1, '90', 'Gas-fired tunnel oven, 40 m'],
  ['COOK', 'Sauce Cooking', 'cooking', 2, '92', 'Steam-jacketed cooking kettles, 1000 L'],
  ['FILL', 'Bottle Filling & Capping', 'filling', 1, '88', 'Piston filler with inline capper'],
  ['PACK', 'Packing', 'packaging', 2, '93', 'Flow wrapping and cartoning'],
  ['QC', 'Quality Control', 'inspection', 1, '100', 'In-process and final inspection'],
]) {
  wcs[c] = await ensure('work center', '/api/v1/work-centers', c, {
    site_id: plant.id,
    code: c,
    name,
    description,
    work_center_type: type,
    capacity_units: capacity,
    efficiency_pct: efficiency,
  }, { wait: true });
}

const workstations = {};
for (const [c, name, wc, line, type] of [
  ['MIX-01', 'Spiral Mixer 1', 'MIX', 'L1-BAKERY', 'manual'],
  ['MIX-02', 'Spiral Mixer 2', 'MIX', 'L1-BAKERY', 'manual'],
  ['OVN-01', 'Tunnel Oven 1', 'BAKE', 'L1-BAKERY', 'other'],
  ['KET-01', 'Cooking Kettle 1', 'COOK', 'L2-SAUCE', 'other'],
  ['KET-02', 'Cooking Kettle 2', 'COOK', 'L2-SAUCE', 'other'],
  ['FIL-01', 'Piston Filler & Capper', 'FILL', 'L2-SAUCE', 'packaging'],
  ['PCK-01', 'Flow Wrapper (Biscuits)', 'PACK', 'L1-BAKERY', 'packaging'],
  ['PCK-02', 'Labeller & Cartoner (Sauces)', 'PACK', 'L2-SAUCE', 'packaging'],
  ['QC-01', 'QC Lab Bench', 'QC', null, 'inspection'],
]) {
  workstations[c] = await ensure('workstation', '/api/v1/workstations', c, {
    site_id: plant.id,
    work_center_id: wcs[wc].id,
    production_line_id: line ? lines[line].id : null,
    code: c,
    name,
    workstation_type: type,
  }, { wait: true });
}

// -- 3. product definition: items, BOMs, routings ---------------------------------------------
console.log('\nItems');
const items = {};
for (const [c, name, type, uom, tracking, procurement, shelfLife, description] of [
  ['RM-FLOUR', 'Wheat Flour (Type 550)', 'raw', 'KG', 'lot', 'buy', 180, '50 kg bags'],
  ['RM-SUGAR', 'White Sugar', 'raw', 'KG', 'lot', 'buy', 730, '50 kg bags'],
  ['RM-BUTTER', 'Butter, unsalted', 'raw', 'KG', 'lot', 'buy', 90, 'Chilled, 25 kg blocks'],
  ['RM-MILKPWD', 'Full Cream Milk Powder', 'raw', 'KG', 'lot', 'buy', 365, '25 kg bags'],
  ['RM-SALT', 'Iodised Salt', 'raw', 'KG', 'lot', 'buy', 1095, null],
  ['RM-TOMPASTE', 'Tomato Paste 28-30 Brix', 'raw', 'KG', 'lot', 'buy', 540, '220 kg aseptic drums'],
  ['RM-VINEGAR', 'Distilled Vinegar 5%', 'raw', 'L', 'lot', 'buy', 730, null],
  ['RM-CHILI', 'Red Chili Puree', 'raw', 'KG', 'lot', 'buy', 270, null],
  ['RM-SPICE', 'Sauce Spice Mix', 'raw', 'KG', 'lot', 'buy', 365, 'Garlic, onion, clove blend'],
  ['PK-BISC-WRAP', 'Biscuit Flow Wrap 200 g (printed)', 'packaging', 'EA', 'none', 'buy', null, null],
  ['PK-CARTON-24', 'Shipper Carton, 24 units', 'packaging', 'EA', 'none', 'buy', null, null],
  ['PK-BOTTLE-400', 'PET Bottle 400 g', 'packaging', 'EA', 'none', 'buy', null, null],
  ['PK-CAP-38', 'Flip Cap 38 mm', 'packaging', 'EA', 'none', 'buy', null, null],
  ['PK-LBL-TS400', 'Label - Tomato Sauce 400 g', 'packaging', 'EA', 'none', 'buy', null, null],
  ['PK-LBL-CS400', 'Label - Chili Sauce 400 g', 'packaging', 'EA', 'none', 'buy', null, null],
  ['SF-DOUGH', 'Butter Biscuit Dough', 'semi_finished', 'KG', 'lot', 'make', 1, 'Used within the shift'],
  ['SF-SAUCE-BASE', 'Tomato Sauce Base', 'semi_finished', 'KG', 'lot', 'make', 3, 'Cooked base before filling'],
  ['FG-BISC-200', 'Butter Biscuits 200 g', 'finished', 'EA', 'lot', 'make', 270, null],
  ['FG-TSAUCE-400', 'Tomato Sauce 400 g Bottle', 'finished', 'EA', 'lot', 'make', 365, null],
  ['FG-CSAUCE-400', 'Hot Chili Sauce 400 g Bottle', 'finished', 'EA', 'lot', 'make', 365, null],
]) {
  items[c] = await ensure('item', `/api/v1/items`, c, {
    code: c,
    name,
    item_type: type,
    base_uom: uom,
    tracking,
    procurement,
    shelf_life_days: shelfLife,
    description,
  }, { listPath: `/api/v1/items?q=${encodeURIComponent(c)}` });
}

console.log('\nBills of materials');
const bomLines = (rows) =>
  rows.map(([item, qty, scrap = '0'], i) => ({
    component_item_id: items[item].id,
    quantity: qty,
    scrap_percentage: scrap,
    line_no: (i + 1) * 10,
  }));
const boms = {};
for (const [num, item, name, base, rows] of [
  ['BOM-SF-DOUGH', 'SF-DOUGH', 'Butter biscuit dough, 100 kg batch', '100', [
    ['RM-FLOUR', '58', '1'], ['RM-SUGAR', '18'], ['RM-BUTTER', '20'], ['RM-MILKPWD', '3'], ['RM-SALT', '1'],
  ]],
  ['BOM-FG-BISC-200', 'FG-BISC-200', 'Butter biscuits 200 g, 240 packs', '240', [
    ['SF-DOUGH', '50', '2'], ['PK-BISC-WRAP', '240', '1'], ['PK-CARTON-24', '10'],
  ]],
  ['BOM-SF-SAUCE', 'SF-SAUCE-BASE', 'Tomato sauce base, 1000 kg batch', '1000', [
    ['RM-TOMPASTE', '420'], ['RM-SUGAR', '220'], ['RM-VINEGAR', '120'], ['RM-SALT', '25'], ['RM-SPICE', '15'],
  ]],
  ['BOM-FG-TS400', 'FG-TSAUCE-400', 'Tomato sauce 400 g, 240 bottles', '240', [
    ['SF-SAUCE-BASE', '96', '1.5'], ['PK-BOTTLE-400', '240', '0.5'], ['PK-CAP-38', '240', '0.5'], ['PK-LBL-TS400', '240', '1'], ['PK-CARTON-24', '10'],
  ]],
  ['BOM-FG-CS400', 'FG-CSAUCE-400', 'Hot chili sauce 400 g, 240 bottles', '240', [
    ['SF-SAUCE-BASE', '86', '1.5'], ['RM-CHILI', '10'], ['PK-BOTTLE-400', '240', '0.5'], ['PK-CAP-38', '240', '0.5'], ['PK-LBL-CS400', '240', '1'], ['PK-CARTON-24', '10'],
  ]],
]) {
  const bom = await ensure('BOM', '/api/v1/boms', num, {
    item_id: items[item].id,
    bom_number: num,
    name,
    base_quantity: base,
    lines: bomLines(rows),
  }, { field: 'bom_number' });
  boms[item] = await advance('/api/v1/boms', bom, ['submit', 'approve', 'activate']);
  console.log(`    ${num}: ${boms[item].status}`);
}

console.log('\nRoutings');
const op = (code, name, wc, ws, setup, run, instructions) => ({
  operation_code: code,
  sequence: Number(code),
  name,
  work_center_id: wcs[wc].id,
  workstation_id: ws ? workstations[ws].id : null,
  setup_minutes: setup,
  run_minutes_per_unit: run,
  instructions,
});
const routings = {};
for (const [num, item, name, ops] of [
  ['RTG-SF-DOUGH', 'SF-DOUGH', 'Dough mixing', [
    op('10', 'Weigh & mix dough', 'MIX', null, '15', '0.12', 'Cream butter and sugar 4 min, add dry ingredients, mix 6 min. Dough temp ≤ 24 °C.'),
    op('20', 'Dough check', 'QC', 'QC-01', '0', '0.01', 'Check consistency and temperature; record on batch sheet.'),
  ]],
  ['RTG-FG-BISC-200', 'FG-BISC-200', 'Biscuit sheeting, baking & packing', [
    op('10', 'Sheet, cut & bake', 'BAKE', 'OVN-01', '30', '0.05', 'Oven profile B2: 190/210/180 °C, belt 6.5 min.'),
    op('20', 'Cool & flow wrap', 'PACK', 'PCK-01', '10', '0.02', 'Cool to ≤ 30 °C before wrapping. Metal detector check every 30 min.'),
    op('30', 'Final inspection', 'QC', 'QC-01', '0', '0.005', 'Weight, seal integrity and lot code check (AQL 1.0).'),
  ]],
  ['RTG-SF-SAUCE', 'SF-SAUCE-BASE', 'Sauce cooking', [
    op('10', 'Cook sauce base', 'COOK', null, '20', '0.06', 'Heat to 90 °C, hold 10 min. Target 32 Brix.'),
    op('20', 'Brix & pH check', 'QC', 'QC-01', '0', '0.005', 'pH ≤ 4.0; Brix 31-33.'),
  ]],
  ['RTG-FG-TS400', 'FG-TSAUCE-400', 'Tomato sauce filling & packing', [
    op('10', 'Hot fill & cap', 'FILL', 'FIL-01', '15', '0.03', 'Fill at ≥ 85 °C, 400 g ± 4 g. Invert 3 min.'),
    op('20', 'Label & carton', 'PACK', 'PCK-02', '10', '0.015', null),
    op('30', 'Final inspection', 'QC', 'QC-01', '0', '0.005', 'Fill weight, cap torque and label check.'),
  ]],
  ['RTG-FG-CS400', 'FG-CSAUCE-400', 'Chili sauce filling & packing', [
    op('10', 'Blend chili, hot fill & cap', 'FILL', 'FIL-01', '20', '0.035', 'Blend chili puree into base 5 min before filling. Fill at ≥ 85 °C.'),
    op('20', 'Label & carton', 'PACK', 'PCK-02', '10', '0.015', null),
    op('30', 'Final inspection', 'QC', 'QC-01', '0', '0.005', 'Fill weight, cap torque and label check.'),
  ]],
]) {
  const routing = await ensure('routing', '/api/v1/routings', num, {
    item_id: items[item].id,
    routing_number: num,
    name,
    site_id: plant.id,
    operations: ops,
  }, { field: 'routing_number', wait: true });
  routings[item] = await advance('/api/v1/routings', routing, ['submit', 'approve', 'activate']);
  console.log(`    ${num}: ${routings[item].status}`);
}

// -- 4. production orders ------------------------------------------------------------------
console.log('\nProduction orders');
const existingOrders = await list('/api/v1/production-orders');
if (existingOrders.length > 0) {
  console.log(`  = ${existingOrders.length} production orders exist; not adding more`);
} else {
  const day = (d, h) => {
    const t = new Date();
    t.setUTCDate(t.getUTCDate() + d);
    t.setUTCHours(h - 5, 30, 0, 0); // Colombo is UTC+5:30
    return t.toISOString();
  };
  for (const [item, qty, start, end, priority, actions, notes] of [
    ['SF-DOUGH', '1000', day(1, 6), day(1, 14), 2, ['confirm', 'plan', 'release'], 'Dough for biscuit run'],
    ['FG-BISC-200', '4800', day(1, 8), day(2, 16), 2, ['confirm', 'plan', 'release'], 'Keells & Cargills weekly order'],
    ['SF-SAUCE-BASE', '2000', day(2, 6), day(2, 14), 3, ['confirm', 'plan'], null],
    ['FG-TSAUCE-400', '4800', day(3, 6), day(3, 18), 3, ['confirm'], 'Export lot - Maldives'],
    ['FG-CSAUCE-400', '2400', day(5, 6), day(5, 14), 4, [], 'Draft: awaiting sales confirmation'],
  ]) {
    const order = await eventually(
      () =>
        call('POST', '/api/v1/production-orders', {
          site_id: plant.id,
          item_id: items[item].id,
          planned_quantity: qty,
          planned_start_at: start,
          planned_end_at: end,
          priority,
          notes,
        }),
      `${item} BOM/routing in production`,
    );
    const done = await advance('/api/v1/production-orders', order, actions);
    console.log(`  + ${done.order_number ?? done.id} ${item} × ${qty}: ${done.status}`);
  }
}

console.log('\nDone.');
