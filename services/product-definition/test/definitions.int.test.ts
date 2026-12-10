/**
 * BOMs and routings against a real PostgreSQL (docs/DEV_SECTIONS/B §4.1–4.3):
 * lifecycle and supersession, multi-level explosion (the pump example), where-used,
 * cycle prevention (also under concurrency), units, immutability enforced by the
 * database, routings with work-center projections and dependency graphs, permissions.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { INVENTORY_EVENTS, RESOURCES_EVENTS } from '@mom/contracts';
import { uuid7 } from '@mom/kernel';
import { verifySchema } from '@mom/service-kit';
import { auth, cmdHeaders, ownerQuery, stateEvent } from '@mom/service-kit/testing';
import {
  uomConversionRefHandler,
  uomRefHandler,
  workCenterRefHandler,
  workstationRefHandler,
} from '../src/consumers';
import { PRODUCT_DEFINITION_TABLES } from '../src/infrastructure/tables';
import { GRANTS, URLS, useService } from './setup';

const ctx = useService();
const h = (extra: Record<string, string> = {}) => cmdHeaders(ctx.tenantA, extra);
const ifMatch = (version: number) => h({ 'if-match': `"${version}"` });

async function item(code: string, itemType: string, baseUom = 'EA', procurement?: string) {
  const res = await ctx.client.post(
    '/api/v1/items',
    {
      code,
      name: code,
      item_type: itemType,
      base_uom: baseUom,
      ...(procurement ? { procurement } : {}),
    },
    h(),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function bom(body: object) {
  const res = await ctx.client.post('/api/v1/boms', body, h());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

/** submit → approve → activate. */
async function release(path: 'boms' | 'routings', resource: { id: string; version: number }) {
  let current = resource;
  for (const action of ['submit', 'approve', 'activate']) {
    const res = await ctx.client.post(
      `/api/v1/${path}/${current.id}/${action}`,
      {},
      ifMatch(current.version),
    );
    expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
    current = res.body;
  }
  return current as any;
}

async function pumpStructure() {
  const ids = {
    pump: await item('PUMP', 'finished'),
    casing: await item('CASING-ASM', 'semi_finished'),
    motor: await item('MOTOR', 'component', 'EA', 'buy'),
    bolt: await item('BOLT-M8', 'raw'),
    casting: await item('CASTING', 'raw'),
    bearing: await item('BEARING', 'component', 'EA', 'buy'),
  };
  const casing = await bom({
    item_id: ids.casing,
    bom_number: 'bom-casing',
    name: 'Casing assembly',
    lines: [
      { component_item_id: ids.casting, quantity: 1 },
      { component_item_id: ids.bearing, quantity: 2 },
      { component_item_id: ids.bolt, quantity: 8 },
    ],
  });
  const pump = await bom({
    item_id: ids.pump,
    bom_number: 'BOM-PUMP',
    name: 'Pump',
    lines: [
      { component_item_id: ids.casing, quantity: 1 },
      { component_item_id: ids.motor, quantity: '1' },
      { component_item_id: ids.bolt, quantity: 4, scrap_percentage: 5 },
    ],
  });
  return { ids, casing: await release('boms', casing), pump: await release('boms', pump) };
}

describe('BOMs', () => {
  it('creates, validates and activates revisions; the previous active one is superseded', async () => {
    const { ids, pump } = await pumpStructure();
    expect(pump).toMatchObject({
      bom_number: 'BOM-PUMP',
      revision: 1,
      status: 'active',
      line_count: 3,
    });
    expect(pump.lines.map((l: any) => [l.line_no, l.component.code, l.uom, l.has_bom])).toEqual([
      [10, 'CASING-ASM', 'EA', true],
      [20, 'MOTOR', 'EA', false],
      [30, 'BOLT-M8', 'EA', false],
    ]);

    // Approved/active revisions are immutable: a change needs a new revision.
    const edit = await ctx.client.post(
      `/api/v1/boms/${pump.id}/lines`,
      { component_item_id: ids.bearing, quantity: 1 },
      ifMatch(pump.version),
    );
    expect([edit.status, edit.body.code]).toEqual([409, 'BOM_NOT_EDITABLE']);

    const rev2 = await ctx.client.post(`/api/v1/boms/${pump.id}/revisions`, {}, h());
    expect(rev2.status).toBe(201);
    expect(rev2.body).toMatchObject({ revision: 2, status: 'draft', line_count: 3 });
    const motorLine = rev2.body.lines.find((l: any) => l.component.code === 'MOTOR');
    const changed = await ctx.client.patch(
      `/api/v1/boms/${rev2.body.id}/lines/${motorLine.id}`,
      { quantity: '2', issue_method: 'backflush' },
      ifMatch(rev2.body.version),
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const active2 = await release('boms', changed.body);
    expect(active2).toMatchObject({ revision: 2, status: 'active' });

    const revisions = await ctx.client.get(`/api/v1/boms/${pump.id}/revisions`, auth(ctx.tenantA));
    expect(revisions.body.map((r: any) => [r.revision, r.status])).toEqual([
      [2, 'active'],
      [1, 'superseded'],
    ]);
    const history = await ctx.client.get(`/api/v1/boms/${pump.id}/history`, auth(ctx.tenantA));
    expect(history.body.map((t: any) => t.action)).toEqual([
      'create',
      'submit',
      'approve',
      'activate',
      'supersede',
    ]);

    // Full content on the state topic, for production's projection.
    const [state] = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event
        WHERE kind = 'state' AND aggregate_id = $1 ORDER BY seq DESC LIMIT 1`,
      [active2.id],
    );
    expect(state!.data).toMatchObject({ status: 'active', revision: 2, base_quantity: '1' });
    expect(state!.data.lines).toHaveLength(3);
    const events = await ownerQuery<{ type: string }>(
      URLS.owner,
      `SELECT type FROM platform.outbox_event WHERE kind = 'event' AND type LIKE '%bom.activated%'`,
    );
    expect(events).toHaveLength(3);
  });

  it('explodes multiple levels with scrap (10 pumps → 122 bolts) and answers where-used', async () => {
    const { ids, pump } = await pumpStructure();
    const res = await ctx.client.get(
      `/api/v1/boms/${pump.id}/explode?quantity=10`,
      auth(ctx.tenantA),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(
      res.body.lines.map((l: any) => [l.level, l.item.code, l.required_quantity, l.make]),
    ).toEqual([
      [1, 'CASING-ASM', '10', true],
      [2, 'CASTING', '10', false],
      [2, 'BEARING', '20', false],
      [2, 'BOLT-M8', '80', false],
      [1, 'MOTOR', '10', false],
      [1, 'BOLT-M8', '42', false],
    ]);
    const totals = Object.fromEntries(
      res.body.totals.map((t: any) => [t.item.code, t.required_quantity]),
    );
    expect(totals).toEqual({
      'CASING-ASM': '10',
      CASTING: '10',
      BEARING: '20',
      'BOLT-M8': '122',
      MOTOR: '10',
    });
    expect(res.body.lines[1].path).toEqual(['PUMP', 'CASING-ASM']);

    const used = await ctx.client.get(`/api/v1/items/${ids.bolt}/where-used`, auth(ctx.tenantA));
    expect(used.body.map((u: any) => [u.level, u.parent.code, u.quantity])).toEqual([
      [1, 'CASING-ASM', '8'],
      [1, 'PUMP', '4'],
      [2, 'PUMP', '1'],
    ]);
  });

  it('prevents circular BOMs, directly, through alternatives and across levels', async () => {
    const { ids, casing } = await pumpStructure();
    // Pump contains casing; casing (new revision) must not contain pump.
    const rev = (await ctx.client.post(`/api/v1/boms/${casing.id}/revisions`, {}, h())).body;
    const cycle = await ctx.client.post(
      `/api/v1/boms/${rev.id}/lines`,
      { component_item_id: ids.pump, quantity: 1 },
      ifMatch(rev.version),
    );
    expect([cycle.status, cycle.body.code]).toEqual([422, 'BOM_CYCLE']);
    expect(cycle.body.violations[0].message).toContain('CASING-ASM → PUMP → CASING-ASM');

    const viaAlternative = await ctx.client.post(
      `/api/v1/boms/${rev.id}/lines`,
      {
        component_item_id: ids.motor,
        quantity: 1,
        alternatives: [{ item_id: ids.pump, quantity: 1 }],
      },
      ifMatch(rev.version),
    );
    expect([viaAlternative.status, viaAlternative.body.code]).toEqual([422, 'BOM_CYCLE']);

    const self = await ctx.client.post(
      '/api/v1/boms',
      {
        item_id: ids.pump,
        bom_number: 'SELF',
        name: 'x',
        lines: [{ component_item_id: ids.pump, quantity: 1 }],
      },
      h(),
    );
    expect([self.status, self.body.code]).toEqual([422, 'BOM_CYCLE']);

    // The database refuses a self-referencing line even if the application did not.
    await expect(
      ownerQuery(
        URLS.owner,
        `INSERT INTO product_definition.bom_item (id, tenant_id, bom_id, parent_item_id, line_no,
           component_item_id, quantity, uom, scrap_percentage, is_optional, issue_method)
         VALUES ($1, $2, $3, $4, 99, $4, 1, 'EA', 0, false, 'manual')`,
        [uuid7(), ctx.tenantA, rev.id, ids.casing],
      ),
    ).rejects.toThrow(/ck_bom_item_not_self/);
  });

  it('serialises concurrent structure edits: A→B and B→A cannot both pass', async () => {
    const a = await item('ASM-A', 'semi_finished');
    const b = await item('ASM-B', 'semi_finished');
    const bomA = await bom({ item_id: a, bom_number: 'BA', name: 'A' });
    const bomB = await bom({ item_id: b, bom_number: 'BB', name: 'B' });
    const results = await Promise.all([
      ctx.client.post(
        `/api/v1/boms/${bomA.id}/lines`,
        { component_item_id: b, quantity: 1 },
        ifMatch(1),
      ),
      ctx.client.post(
        `/api/v1/boms/${bomB.id}/lines`,
        { component_item_id: a, quantity: 1 },
        ifMatch(1),
      ),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 422]);
    expect(results.find((r) => r.status === 422)!.body.code).toBe('BOM_CYCLE');
  });

  it('checks units, purchased items and the lifecycle', async () => {
    const steel = await item('STEEL', 'raw', 'KG');
    const bought = await item('BOUGHT', 'component', 'EA', 'buy');
    const frame = await item('FRAME', 'semi_finished');

    const purchased = await ctx.client.post(
      '/api/v1/boms',
      { item_id: bought, bom_number: 'X', name: 'x' },
      h(),
    );
    expect([purchased.status, purchased.body.code]).toEqual([422, 'ITEM_NOT_MANUFACTURABLE']);

    const wrongUnit = await ctx.client.post(
      '/api/v1/boms',
      {
        item_id: frame,
        bom_number: 'F',
        name: 'Frame',
        lines: [{ component_item_id: steel, quantity: 3, uom: 'EA' }],
      },
      h(),
    );
    expect([wrongUnit.status, wrongUnit.body.code]).toEqual([422, 'COMPONENT_UOM_MISMATCH']);

    const empty = await bom({ item_id: frame, bom_number: 'F', name: 'Frame' });
    const submit = await ctx.client.post(
      `/api/v1/boms/${empty.id}/submit`,
      {},
      ifMatch(empty.version),
    );
    expect([submit.status, submit.body.code]).toEqual([422, 'BOM_INVALID']);
    expect(submit.body.violations.map((v: any) => v.code)).toEqual(['BOM_EMPTY']);
    const report = await ctx.client.get(`/api/v1/boms/${empty.id}/validate`, auth(ctx.tenantA));
    expect(report.body).toMatchObject({ valid: false, problems: [{ code: 'BOM_EMPTY' }] });

    const duplicate = await ctx.client.post(
      '/api/v1/boms',
      { item_id: frame, bom_number: 'f', name: 'again' },
      h(),
    );
    expect([duplicate.status, duplicate.body.code]).toEqual([409, 'BOM_NUMBER_EXISTS']);

    const skip = await ctx.client.post(
      `/api/v1/boms/${empty.id}/activate`,
      {},
      ifMatch(empty.version),
    );
    expect([skip.status, skip.body.code]).toEqual([409, 'INVALID_STATE_TRANSITION']);
    const stale = await ctx.client.post(`/api/v1/boms/${empty.id}/archive`, {}, ifMatch(99));
    expect(stale.status).toBe(409);
  });

  it('enforces revision immutability and one active revision in the database', async () => {
    const { ids, pump } = await pumpStructure();
    await expect(
      ownerQuery(
        URLS.owner,
        `UPDATE product_definition.bom_item SET quantity = 7 WHERE bom_id = $1`,
        [pump.id],
      ),
    ).rejects.toThrow(/BOM_NOT_EDITABLE/);
    await expect(
      ownerQuery(URLS.owner, `DELETE FROM product_definition.bom_item WHERE bom_id = $1`, [
        pump.id,
      ]),
    ).rejects.toThrow(/BOM_NOT_EDITABLE/);
    await expect(
      ownerQuery(URLS.owner, `UPDATE product_definition.bom SET base_quantity = 2 WHERE id = $1`, [
        pump.id,
      ]),
    ).rejects.toThrow(/BOM_NOT_EDITABLE/);
    // Status and name may still change (lifecycle, cosmetic).
    await ownerQuery(
      URLS.owner,
      `UPDATE product_definition.bom SET name = 'Pump 2' WHERE id = $1`,
      [pump.id],
    );
    await expect(
      ownerQuery(
        URLS.owner,
        `INSERT INTO product_definition.bom (id, tenant_id, item_id, bom_number, revision, name, bom_type,
           base_quantity, status, version, created_at, updated_at)
         VALUES ($1, $2, $3, 'BOM-PUMP', 9, 'x', 'production', 1, 'active', 1, now(), now())`,
        [uuid7(), ctx.tenantA, ids.pump],
      ),
    ).rejects.toThrow(/uq_bom_one_active/);
  });

  it('keeps organizations apart and checks permissions', async () => {
    const { pump } = await pumpStructure();
    const foreign = await ctx.client.get(`/api/v1/boms/${pump.id}`, auth(ctx.tenantB));
    expect(foreign.status).toBe(404);

    GRANTS.viewer = {
      permissions: ['product_definition.bom.read', 'product_definition.item.read'],
    };
    GRANTS.engineer = {
      permissions: [
        'product_definition.bom.read',
        'product_definition.bom.create',
        'product_definition.bom.update',
      ],
    };
    const asViewer = { user: 'viewer' };
    expect(
      (await ctx.client.get(`/api/v1/boms/${pump.id}`, auth(ctx.tenantA, asViewer))).status,
    ).toBe(200);
    const rev = await ctx.client.post(
      `/api/v1/boms/${pump.id}/revisions`,
      {},
      cmdHeaders(ctx.tenantA, {}, asViewer),
    );
    expect(rev.status).toBe(403);

    const asEngineer = { user: 'engineer' };
    const draft = await ctx.client.post(
      `/api/v1/boms/${pump.id}/revisions`,
      {},
      cmdHeaders(ctx.tenantA, {}, asEngineer),
    );
    expect(draft.status).toBe(201);
    const submitted = await ctx.client.post(
      `/api/v1/boms/${draft.body.id}/submit`,
      {},
      cmdHeaders(ctx.tenantA, { 'if-match': `"${draft.body.version}"` }, asEngineer),
    );
    expect(submitted.status).toBe(200);
    const approve = await ctx.client.post(
      `/api/v1/boms/${draft.body.id}/approve`,
      {},
      cmdHeaders(ctx.tenantA, { 'if-match': `"${submitted.body.version}"` }, asEngineer),
    );
    expect([approve.status, approve.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});

describe('BOM editing (the edit screens)', () => {
  it('edits the header, line alternatives, then duplicates and shows history', async () => {
    const kit = await item('KIT', 'finished');
    const base = await item('SEAL-A', 'raw');
    const altB = await item('SEAL-B', 'raw');
    const altC = await item('SEAL-C', 'raw');
    const other = await item('KIT-2', 'finished');
    const created = await bom({
      item_id: kit,
      bom_number: 'BOM-KIT',
      name: 'Kit',
      lines: [{ component_item_id: base, quantity: 1 }],
    });

    const header = await ctx.client.patch(
      `/api/v1/boms/${created.id}`,
      {
        name: 'Seal kit',
        description: 'Service kit',
        base_quantity: '2',
        bom_type: 'phantom',
        effective_from: '2026-01-01',
        effective_to: '2026-12-31',
      },
      ifMatch(created.version),
    );
    expect(header.status, JSON.stringify(header.body)).toBe(200);
    expect(header.body).toMatchObject({
      name: 'Seal kit',
      description: 'Service kit',
      base_quantity: '2',
      bom_type: 'phantom',
    });
    expect(header.body.effective_from).toMatch(/^2026-01-01/);
    expect(header.body.effective_to).toMatch(/^2026-12-31/);

    const lineId = header.body.lines[0].id;
    const withAlts = await ctx.client.patch(
      `/api/v1/boms/${created.id}/lines/${lineId}`,
      {
        line_no: 20,
        notes: 'Either seal fits',
        alternatives: [
          { item_id: altB, quantity: '1.5', priority: 1 },
          { item_id: altC, quantity: '1', priority: 2 },
        ],
      },
      ifMatch(header.body.version),
    );
    expect(withAlts.status, JSON.stringify(withAlts.body)).toBe(200);
    const line = withAlts.body.lines[0];
    expect(line).toMatchObject({ line_no: 20, notes: 'Either seal fits' });
    expect(line.alternatives.map((x: any) => [x.item.code, x.quantity, x.priority])).toEqual([
      ['SEAL-B', '1.5', 1],
      ['SEAL-C', '1', 2],
    ]);

    // An alternative may not be the line's own component or the product itself.
    const self = await ctx.client.patch(
      `/api/v1/boms/${created.id}/lines/${lineId}`,
      { alternatives: [{ item_id: kit, quantity: '1' }] },
      ifMatch(withAlts.body.version),
    );
    expect(self.status).toBeGreaterThanOrEqual(400);
    expect(self.status).toBeLessThan(500);

    const cleared = await ctx.client.patch(
      `/api/v1/boms/${created.id}/lines/${lineId}`,
      { alternatives: [] },
      ifMatch(withAlts.body.version),
    );
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.lines[0].alternatives).toEqual([]);

    const active = await release('boms', cleared.body);
    const frozen = await ctx.client.patch(
      `/api/v1/boms/${created.id}`,
      { name: 'Too late' },
      ifMatch(active.version),
    );
    expect(frozen.status).toBe(409);

    const history = await ctx.client.get(`/api/v1/boms/${created.id}/history`, auth(ctx.tenantA));
    expect(history.status).toBe(200);
    expect(history.body.map((t: any) => t.action)).toEqual(
      expect.arrayContaining(['submit', 'approve', 'activate']),
    );

    const copy = await ctx.client.post(
      `/api/v1/boms/${created.id}/duplicate`,
      { bom_number: 'BOM-KIT-2', item_id: other, name: 'Kit 2' },
      h(),
    );
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect(copy.body).toMatchObject({
      bom_number: 'BOM-KIT-2',
      revision: 1,
      status: 'draft',
      name: 'Kit 2',
      line_count: 1,
    });
    expect(copy.body.item.id).toBe(other);
  });
});

describe('BOM lines in another unit (inventory conversions)', () => {
  /** Inventory's unit catalog, as its state topic delivers it. */
  async function conversion(
    id: string,
    itemId: string | null,
    from: string,
    to: string,
    factor: string,
    version = 1,
  ) {
    await ctx.db.tenantTx(ctx.tenantA, (tx) =>
      uomConversionRefHandler(
        stateEvent(
          INVENTORY_EVENTS.UOM_CONVERSION_STATE,
          ctx.tenantA,
          id,
          {
            conversion_id: id,
            item_id: itemId,
            from_uom: from,
            to_uom: to,
            factor,
            status: 'active',
          },
          version,
        ),
        tx,
      ),
    );
  }

  it('stores the entered unit with its factor and works in the base unit downstream', async () => {
    const gram = uuid7();
    await ctx.db.tenantTx(ctx.tenantA, (tx) =>
      uomRefHandler(
        stateEvent(INVENTORY_EVENTS.UOM_STATE, ctx.tenantA, gram, {
          uom_id: gram,
          code: 'G',
          name: 'Gram',
          dimension: 'mass',
          decimals: 3,
          status: 'active',
        }),
        tx,
      ),
    );
    const steel = await item('SHEET', 'raw', 'KG');
    const bolt = await item('BOLT-C', 'raw');
    const rivet = await item('RIVET-C', 'raw');
    const frame = await item('FRAME-C', 'semi_finished');
    const wire = await item('WIRE-C', 'raw', 'KG');
    const gToKg = uuid7();
    await conversion(gToKg, null, 'G', 'KG', '0.001');
    await conversion(uuid7(), bolt, 'BOX', 'EA', '24');
    // Inverse lookup: 1 EA = 0.01 BOX of rivets, so 1 BOX = 100 EA.
    await conversion(uuid7(), rivet, 'EA', 'BOX', '0.01');
    await conversion(uuid7(), null, 'LB', 'KG', '0.45359237');

    const created = await bom({
      item_id: frame,
      bom_number: 'FRAME-C',
      name: 'Frame',
      lines: [
        { component_item_id: steel, quantity: 2500, uom: 'G' },
        {
          component_item_id: bolt,
          quantity: 2,
          uom: 'BOX',
          alternatives: [{ item_id: rivet, quantity: 1, uom: 'BOX' }],
        },
      ],
    });
    expect(created.lines).toMatchObject([
      {
        quantity: '2500',
        uom: 'G',
        base_quantity: '2.5',
        base_uom: 'KG',
        conversion_factor: '0.001',
      },
      {
        quantity: '2',
        uom: 'BOX',
        base_quantity: '48',
        base_uom: 'EA',
        conversion_factor: '24',
        alternatives: [{ quantity: '1', uom: 'BOX', base_quantity: '100', base_uom: 'EA' }],
      },
    ]);
    const reread = await ctx.client.get(`/api/v1/boms/${created.id}`, auth(ctx.tenantA));
    expect(reread.body.lines[0]).toMatchObject({
      base_quantity: '2.5',
      conversion_factor: '0.001',
    });

    const exploded = await ctx.client.get(
      `/api/v1/boms/${created.id}/explode?quantity=2`,
      auth(ctx.tenantA),
    );
    expect(
      exploded.body.lines.map((l: any) => [
        l.item.code,
        l.quantity_per,
        l.required_quantity,
        l.uom,
      ]),
    ).toEqual([
      ['SHEET', '2.5', '5', 'KG'],
      ['BOLT-C', '48', '96', 'EA'],
    ]);

    // No conversion, or one the stored six decimals cannot hold: refused.
    const noConversion = await ctx.client.post(
      `/api/v1/boms/${created.id}/lines`,
      { component_item_id: wire, quantity: 3, uom: 'L' },
      ifMatch(created.version),
    );
    expect([noConversion.status, noConversion.body.code]).toEqual([422, 'COMPONENT_UOM_MISMATCH']);
    expect(JSON.stringify(noConversion.body)).toContain('Inventory → Settings → Conversions');
    const tooFine = await ctx.client.post(
      `/api/v1/boms/${created.id}/lines`,
      { component_item_id: wire, quantity: 0.5, uom: 'LB' },
      ifMatch(created.version),
    );
    expect([tooFine.status, tooFine.body.code]).toEqual([422, 'QUANTITY_PRECISION']);

    // Inventory changes the factor: the saved line no longer matches until saved again.
    await conversion(gToKg, null, 'G', 'KG', '0.002', 2);
    const stale = await ctx.client.get(`/api/v1/boms/${created.id}/validate`, auth(ctx.tenantA));
    expect(stale.body.problems.map((p: any) => p.code)).toEqual(['CONVERSION_CHANGED']);
    const submit = await ctx.client.post(
      `/api/v1/boms/${created.id}/submit`,
      {},
      ifMatch(created.version),
    );
    expect([submit.status, submit.body.code]).toEqual([422, 'BOM_INVALID']);
    const resaved = await ctx.client.patch(
      `/api/v1/boms/${created.id}/lines/${created.lines[0].id}`,
      { quantity: 2500 },
      ifMatch(created.version),
    );
    expect(resaved.status, JSON.stringify(resaved.body)).toBe(200);
    expect(resaved.body.lines[0]).toMatchObject({ base_quantity: '5', conversion_factor: '0.002' });
    const active = await release('boms', resaved.body);

    // Production and planning read base quantities; the entered ones ride along.
    const [state] = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event
        WHERE kind = 'state' AND aggregate_id = $1 ORDER BY seq DESC LIMIT 1`,
      [active.id],
    );
    expect(state!.data.lines).toMatchObject([
      { quantity: '5', uom: 'KG', entered_quantity: '2500', entered_uom: 'G' },
      {
        quantity: '48',
        uom: 'EA',
        entered_quantity: '2',
        entered_uom: 'BOX',
        alternatives: [{ quantity: '100', uom: 'EA', entered_quantity: '1', entered_uom: 'BOX' }],
      },
    ]);
  });
});

describe('routings', () => {
  async function resources(siteId = uuid7()) {
    const wc = uuid7();
    const other = uuid7();
    const ws = uuid7();
    await ctx.db.tenantTx(ctx.tenantA, async (tx) => {
      for (const [id, code, site] of [
        [wc, 'MACH', siteId],
        [other, 'ASSY', siteId],
      ] as const) {
        await workCenterRefHandler(
          stateEvent(RESOURCES_EVENTS.WORK_CENTER_STATE, ctx.tenantA, id, {
            work_center_id: id,
            site_id: site,
            code,
            name: code,
            status: 'active',
          }),
          tx,
        );
      }
      await workstationRefHandler(
        stateEvent(RESOURCES_EVENTS.WORKSTATION_STATE, ctx.tenantA, ws, {
          workstation_id: ws,
          site_id: siteId,
          work_center_id: wc,
          production_line_id: null,
          code: 'CNC-1',
          name: 'CNC 1',
          workstation_type: 'machining',
          status: 'active',
          availability: 'available',
        }),
        tx,
      );
    });
    return { wc, other, ws };
  }

  it('builds a sequential routing, checks workstations and activates it', async () => {
    const shaft = await item('SHAFT', 'semi_finished');
    const { wc, other, ws } = await resources();
    const res = await ctx.client.post(
      '/api/v1/routings',
      {
        item_id: shaft,
        routing_number: 'rt-shaft',
        name: 'Shaft',
        operations: [
          {
            operation_code: '0010',
            sequence: 10,
            name: 'Turn',
            work_center_id: wc,
            workstation_id: ws,
            setup_minutes: 30,
            run_minutes_per_unit: '2.5',
          },
          { operation_code: '0020', sequence: 20, name: 'Assemble', work_center_id: other },
        ],
      },
      h(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(
      res.body.operations.map((o: any) => [
        o.operation_code,
        o.work_center.code,
        o.workstation?.code ?? null,
        o.predecessor_ids.length,
      ]),
    ).toEqual([
      ['0010', 'MACH', 'CNC-1', 0],
      ['0020', 'ASSY', null, 1],
    ]);

    const wrong = await ctx.client.post(
      `/api/v1/routings/${res.body.id}/operations`,
      {
        operation_code: '0030',
        sequence: 30,
        name: 'Pack',
        work_center_id: other,
        workstation_id: ws,
      },
      ifMatch(res.body.version),
    );
    expect([wrong.status, wrong.body.code]).toEqual([422, 'WORKSTATION_WRONG_WORK_CENTER']);

    const deps = await ctx.client.put(
      `/api/v1/routings/${res.body.id}/dependencies`,
      {
        dependencies: [
          { predecessor_id: res.body.operations[0].id, successor_id: res.body.operations[1].id },
        ],
      },
      ifMatch(res.body.version),
    );
    expect([deps.status, deps.body.code]).toEqual([422, 'ROUTING_INVALID']);

    const active = await release('routings', res.body);
    expect(active.status).toBe('active');
    const [state] = await ownerQuery<{ data: any }>(
      URLS.owner,
      `SELECT data FROM platform.outbox_event
        WHERE kind = 'state' AND aggregate_id = $1 ORDER BY seq DESC LIMIT 1`,
      [active.id],
    );
    expect(state!.data.operations.map((o: any) => o.setup_minutes)).toEqual(['30', '0']);
    expect(state!.data.dependencies).toEqual([
      { predecessor_id: res.body.operations[0].id, successor_id: res.body.operations[1].id },
    ]);
  });

  it('accepts a network graph with parallel branches and rejects cycles', async () => {
    const body = await item('BODY', 'finished');
    const { wc, other } = await resources();
    const created = await ctx.client.post(
      '/api/v1/routings',
      {
        item_id: body,
        routing_number: 'RT-BODY',
        name: 'Body',
        sequencing: 'network',
        operations: [
          { operation_code: 'CUT', sequence: 10, name: 'Cut', work_center_id: wc },
          { operation_code: 'WELD', sequence: 20, name: 'Weld', work_center_id: wc },
          { operation_code: 'PAINT', sequence: 30, name: 'Paint', work_center_id: other },
          { operation_code: 'FINAL', sequence: 40, name: 'Final', work_center_id: other },
        ],
      },
      h(),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const [cut, weld, paint, final] = created.body.operations.map((o: any) => o.id);
    const edge = (p: string, s: string) => ({ predecessor_id: p, successor_id: s });

    const cyclic = await ctx.client.put(
      `/api/v1/routings/${created.body.id}/dependencies`,
      { dependencies: [edge(cut, weld), edge(weld, paint), edge(paint, cut)] },
      ifMatch(created.body.version),
    );
    expect([cyclic.status, cyclic.body.code]).toEqual([422, 'ROUTING_CYCLE']);

    // CUT → WELD → FINAL and CUT → PAINT → FINAL (WELD and PAINT in parallel).
    const graph = await ctx.client.put(
      `/api/v1/routings/${created.body.id}/dependencies`,
      { dependencies: [edge(cut, weld), edge(cut, paint), edge(weld, final), edge(paint, final)] },
      ifMatch(created.body.version),
    );
    expect(graph.status, JSON.stringify(graph.body)).toBe(200);
    expect(
      graph.body.operations.find((o: any) => o.operation_code === 'FINAL').predecessor_ids.sort(),
    ).toEqual([weld, paint].sort());

    // Removing an operation drops its edges; the database keeps edges inside the routing.
    const removed = await ctx.client.delete(
      `/api/v1/routings/${created.body.id}/operations/${paint}`,
      ifMatch(graph.body.version),
    );
    expect(removed.status).toBe(200);
    expect(removed.body.operations).toHaveLength(3);

    const copy = await ctx.client.post(
      `/api/v1/routings/${created.body.id}/duplicate`,
      { routing_number: 'RT-BODY-2' },
      h(),
    );
    expect(copy.status).toBe(201);
    expect(
      copy.body.operations.find((o: any) => o.operation_code === 'FINAL').predecessor_ids,
    ).toHaveLength(1);
    expect(copy.body.operations.map((o: any) => o.id)).not.toContain(cut);
  });

  it('edits the header and operations (the edit screens)', async () => {
    const gear = await item('GEAR', 'semi_finished');
    const { wc, other, ws } = await resources();
    const created = await ctx.client.post(
      '/api/v1/routings',
      {
        item_id: gear,
        routing_number: 'RT-GEAR',
        name: 'Gear',
        operations: [
          { operation_code: '0010', sequence: 10, name: 'Turn', work_center_id: other },
          { operation_code: '0020', sequence: 20, name: 'Hob', work_center_id: wc },
        ],
      },
      h(),
    );
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const [turn, hob] = created.body.operations.map((o: any) => o.id);

    const header = await ctx.client.patch(
      `/api/v1/routings/${created.body.id}`,
      { name: 'Spur gear', description: 'Module 2', sequencing: 'network' },
      ifMatch(created.body.version),
    );
    expect(header.status, JSON.stringify(header.body)).toBe(200);
    expect(header.body).toMatchObject({
      name: 'Spur gear',
      description: 'Module 2',
      sequencing: 'network',
    });

    const op = await ctx.client.patch(
      `/api/v1/routings/${created.body.id}/operations/${turn}`,
      {
        name: 'Turn blank',
        work_center_id: wc,
        workstation_id: ws,
        setup_minutes: '15',
        run_minutes_per_unit: '2.5',
        instructions: 'Hold ±0.02',
        is_mandatory: false,
      },
      ifMatch(header.body.version),
    );
    expect(op.status, JSON.stringify(op.body)).toBe(200);
    expect(op.body.operations.find((o: any) => o.id === turn)).toMatchObject({
      name: 'Turn blank',
      work_center: { id: wc },
      workstation: { id: ws },
      setup_minutes: '15',
      run_minutes_per_unit: '2.5',
      instructions: 'Hold ±0.02',
      is_mandatory: false,
    });

    const deps = await ctx.client.put(
      `/api/v1/routings/${created.body.id}/dependencies`,
      { dependencies: [{ predecessor_id: turn, successor_id: hob }] },
      ifMatch(op.body.version),
    );
    expect(deps.status, JSON.stringify(deps.body)).toBe(200);

    // Back to sequential drops the declared graph: the sequence numbers order the operations.
    const back = await ctx.client.patch(
      `/api/v1/routings/${created.body.id}`,
      { sequencing: 'sequential' },
      ifMatch(deps.body.version),
    );
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.sequencing).toBe('sequential');
    // Effective chain by sequence: HOB (20) after TURN (10).
    expect(back.body.operations.find((o: any) => o.id === hob).predecessor_ids).toEqual([turn]);
    const reNetwork = await ctx.client.patch(
      `/api/v1/routings/${created.body.id}`,
      { sequencing: 'network' },
      ifMatch(back.body.version),
    );
    expect(reNetwork.body.operations.every((o: any) => o.predecessor_ids.length === 0)).toBe(true);

    const history = await ctx.client.get(
      `/api/v1/routings/${created.body.id}/history`,
      auth(ctx.tenantA),
    );
    expect(history.status).toBe(200);
  });

  it('rejects inactive work centers and plant mismatches at submit', async () => {
    const part = await item('PART', 'semi_finished');
    const { wc } = await resources();
    const r = await ctx.client.post(
      '/api/v1/routings',
      {
        item_id: part,
        routing_number: 'RT-P',
        name: 'P',
        operations: [{ operation_code: '10', sequence: 10, name: 'Op', work_center_id: wc }],
      },
      h(),
    );
    await ctx.db.tenantTx(ctx.tenantA, (tx) =>
      workCenterRefHandler(
        stateEvent(
          RESOURCES_EVENTS.WORK_CENTER_STATE,
          ctx.tenantA,
          wc,
          {
            work_center_id: wc,
            site_id: uuid7(),
            code: 'MACH',
            name: 'MACH',
            status: 'inactive',
          },
          2,
        ),
        tx,
      ),
    );
    const submit = await ctx.client.post(
      `/api/v1/routings/${r.body.id}/submit`,
      {},
      ifMatch(r.body.version),
    );
    expect([submit.status, submit.body.code]).toEqual([422, 'ROUTING_INVALID']);
    expect(submit.body.violations.map((v: any) => v.code)).toContain('WORK_CENTER_INACTIVE');
  });

  /**
   * Browser fixtures (apps/web/e2e): opt-in, run with CAPTURE_BROWSER_FIXTURES=<output file>.
   * A draft network routing with parallel branches and a draft BOM whose line has an
   * alternative; records the response of each URL template in definition-urls.json.
   */
  describe.runIf(Boolean(process.env.CAPTURE_BROWSER_FIXTURES))('browser fixtures', () => {
    it('captures the routing and BOM screens', async () => {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const out = process.env.CAPTURE_BROWSER_FIXTURES!;
      const templates: string[] = JSON.parse(
        fs.readFileSync(path.join(path.dirname(out), 'definition-urls.json'), 'utf8'),
      );
      const body = await item('BODY', 'finished');
      const plate = await item('PLATE', 'raw');
      const plateB = await item('PLATE-B', 'raw');
      const { wc, other } = await resources();
      const routing = await ctx.client.post(
        '/api/v1/routings',
        {
          item_id: body,
          routing_number: 'RT-BODY',
          name: 'Body',
          sequencing: 'network',
          operations: [
            { operation_code: 'CUT', sequence: 10, name: 'Cut', work_center_id: wc },
            { operation_code: 'WELD', sequence: 20, name: 'Weld', work_center_id: wc },
            { operation_code: 'PAINT', sequence: 30, name: 'Paint', work_center_id: other },
            { operation_code: 'FINAL', sequence: 40, name: 'Final', work_center_id: other },
          ],
        },
        h(),
      );
      expect(routing.status, JSON.stringify(routing.body)).toBe(201);
      const [cut, weld, paint, final] = routing.body.operations.map((o: any) => o.id);
      const edge = (p: string, s: string) => ({ predecessor_id: p, successor_id: s });
      // CUT → WELD → FINAL and CUT → PAINT → FINAL.
      const graph = await ctx.client.put(
        `/api/v1/routings/${routing.body.id}/dependencies`,
        {
          dependencies: [edge(cut, weld), edge(cut, paint), edge(weld, final), edge(paint, final)],
        },
        ifMatch(routing.body.version),
      );
      expect(graph.status, JSON.stringify(graph.body)).toBe(200);
      const frame = await bom({
        item_id: body,
        bom_number: 'BOM-BODY',
        name: 'Body',
        lines: [
          {
            component_item_id: plate,
            quantity: 2,
            alternatives: [
              { item_id: plateB, quantity: 2, priority: 1, notes: 'Only when PLATE is short' },
            ],
          },
        ],
      });
      const ids: Record<string, string> = {
        routingId: routing.body.id,
        bomId: frame.id,
        bodyId: body,
        plateId: plate,
        plateBId: plateB,
        lineId: frame.lines[0].id,
        cut,
        weld,
        paint,
        final,
      };
      const responses: Record<string, { status: number; body: unknown }> = {};
      for (const template of templates) {
        const concrete = template.replace(/\{(\w+)\}/g, (_, k: string) => ids[k] ?? `{${k}}`);
        const res = await ctx.client.get(`/api/v1${concrete}`, auth(ctx.tenantA));
        expect(res.status, `${template}: ${JSON.stringify(res.body)}`).toBe(200);
        responses[template] = { status: res.status, body: res.body };
      }
      fs.writeFileSync(out, `${JSON.stringify({ ids, responses }, null, 2)}\n`);
    });
  });
});

describe('schema', () => {
  it('migrations match the Drizzle model', async () => {
    expect(await verifySchema(URLS.owner, PRODUCT_DEFINITION_TABLES)).toEqual([]);
  });

  it('isolates organizations in the database (RLS)', async () => {
    await pumpStructure();
    const count = (tenant: string) =>
      ctx.db.tenantTx(tenant, async (tx) => {
        const r = await tx.execute<{ n: number }>(
          sql`SELECT (SELECT count(*) FROM product_definition.bom)::int + (SELECT count(*) FROM product_definition.bom_item)::int AS n`,
        );
        return r.rows[0]!.n;
      });
    expect(await count(ctx.tenantA)).toBe(8);
    expect(await count(ctx.tenantB)).toBe(0);
  });
});
