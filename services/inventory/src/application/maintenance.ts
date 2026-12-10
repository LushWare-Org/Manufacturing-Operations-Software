/**
 * Inventory maintenance (plan §5.7, §5.11): idempotent, run every few minutes. Per organization,
 * in tenant transactions so events go through the outbox exactly as a command's would:
 *  1. expire reservations whose `expires_at` passed (allocations go back to free stock);
 *  2. publish `lot.expiring` once per lot inside the warning window;
 *  3. publish `lot.expired` once per expired lot and, with `auto_block_expired`, move its
 *     available stock to `blocked` with a system status-change movement;
 *  4. reconcile: balances = Σ ledger, reserved = Σ open allocations (reported, never "fixed");
 *  5. publish the state of units and conversions whose current version was never published
 *     (rows from before the unit catalog was published, or a missed publication).
 */
import { sql } from 'drizzle-orm';
import { appendAggregates, type Database } from '@mom/service-kit';
import type { JsonObject } from '@mom/kernel';
import { fmt } from '../domain/quantities';
import { InventoryRecord } from '../domain/rules';
import { dayOrNull, rows, uuidArray } from '../infrastructure/sql';
import {
  catalogRecord,
  conversionState,
  uomState,
  type ConversionRow,
  type UomRow,
} from './catalog';
import { getItem, loadPolicy, type LotRow } from './common';
import { OutboxSink, SYSTEM_ACTOR, SYSTEM_USER, systemEnv } from './events';
import { insertMovement, postMovement } from './ledger';
import { expireReservations } from './reservations';
import { integrity } from './reports';

export interface InventoryMaintenanceResult {
  tenants: number;
  reservationsExpired: number;
  lotsExpiring: number;
  lotsExpired: number;
  lotsBlocked: number;
  ledgerDrift: number;
  reservationDrift: number;
  unitStatesPublished: number;
  failures: number;
}

export async function runInventoryMaintenance(
  db: Database,
  now: Date,
): Promise<InventoryMaintenanceResult> {
  const result: InventoryMaintenanceResult = {
    tenants: 0,
    reservationsExpired: 0,
    lotsExpiring: 0,
    lotsExpired: 0,
    lotsBlocked: 0,
    ledgerDrift: 0,
    reservationDrift: 0,
    unitStatesPublished: 0,
    failures: 0,
  };
  const tenants = await db.systemTx((tx) =>
    rows<{ tenant_id: string }>(
      tx,
      sql`SELECT tenant_id FROM inventory.site_ref UNION SELECT tenant_id FROM inventory.inventory_lot
          UNION SELECT tenant_id FROM inventory.uom UNION SELECT tenant_id FROM inventory.uom_conversion
          ORDER BY 1`,
    ),
  );
  for (const { tenant_id: tenantId } of tenants) {
    result.tenants += 1;
    try {
      await maintainTenant(db, tenantId, now, result);
    } catch (error) {
      // One organization's failure must not block the others; the next run retries.
      result.failures += 1;
      console.error(`inventory maintenance failed for tenant ${tenantId}`, error);
    }
  }
  return result;
}

async function maintainTenant(
  db: Database,
  tenantId: string,
  now: Date,
  result: InventoryMaintenanceResult,
) {
  // 5. first: a unit catalog not yet published blocks other services' conversions.
  result.unitStatesPublished += await publishUnitCatalog(db, tenantId, now);

  // 1. reservations
  await db.tenantTx(tenantId, async (tx) => {
    const outbox = new OutboxSink();
    result.reservationsExpired += await expireReservations(
      systemEnv(tx, tenantId, now, outbox.sink),
    );
    await outbox.flush(tx, db, { tenantId }, now);
  });

  // 2. + 3. lots
  const policy = await db.tenantTx(tenantId, (tx) => loadPolicy(tx));
  const today = now.toISOString().slice(0, 10);
  const warnUntil = new Date(now.getTime() + policy.expiry_warning_days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  await db.tenantTx(tenantId, async (tx) => {
    const outbox = new OutboxSink();
    const expiring = await rows<LotRow>(
      tx,
      sql`SELECT * FROM inventory.inventory_lot WHERE expiry_warned_at IS NULL AND expires_on IS NOT NULL
            AND expires_on >= ${today}::date AND expires_on <= ${warnUntil}::date
            AND EXISTS (SELECT 1 FROM inventory.inventory_balance b WHERE b.lot_id = inventory_lot.id AND b.on_hand > 0)
          ORDER BY id FOR UPDATE SKIP LOCKED`,
    );
    for (const lot of expiring) {
      await tx.execute(
        sql`UPDATE inventory.inventory_lot SET expiry_warned_at = ${now} WHERE id = ${lot.id}`,
      );
      outbox.sink(
        InventoryRecord.of('InventoryLot', 'lot', lot).event('expiring', now, {
          lot_id: lot.id,
          item_id: lot.item_id,
          lot_number: lot.lot_number,
          expires_on: dayOrNull(lot.expires_on),
          warning_days: policy.expiry_warning_days,
        }),
      );
      result.lotsExpiring += 1;
    }
    await outbox.flush(tx, db, { tenantId }, now);
  });

  const expired = await db.tenantTx(tenantId, (tx) =>
    rows<{ id: string }>(
      tx,
      sql`SELECT id FROM inventory.inventory_lot WHERE expired_at IS NULL AND expires_on IS NOT NULL
            AND expires_on < ${today}::date ORDER BY id`,
    ),
  );
  for (const { id } of expired) {
    // One transaction per lot: a lot whose stock is reserved must not block the others.
    try {
      await db.tenantTx(tenantId, async (tx) => {
        const outbox = new OutboxSink();
        const env = systemEnv(tx, tenantId, now, outbox.sink);
        const [lot] = await rows<LotRow>(
          tx,
          sql`SELECT * FROM inventory.inventory_lot WHERE id = ${id} AND expired_at IS NULL FOR UPDATE SKIP LOCKED`,
        );
        if (!lot) return;
        const blocked: string[] = [];
        if (policy.auto_block_expired) {
          const balances = await rows<{ site_id: string; location_id: string; on_hand: string }>(
            tx,
            sql`SELECT site_id, location_id, on_hand::text FROM inventory.inventory_balance
                WHERE lot_id = ${lot.id} AND stock_status = 'available' AND on_hand > 0 AND reserved = 0
                ORDER BY site_id, id`,
          );
          const item = balances.length ? await getItem(tx, lot.item_id) : null;
          const sites = [...new Set(balances.map((b) => b.site_id))];
          for (const siteId of sites) {
            const movementId = await insertMovement(
              env,
              {
                site_id: siteId,
                movement_type: 'status_change',
                reference_type: 'internal',
                reference_number: lot.lot_number,
                occurred_at: now,
                reason: `Lot ${lot.lot_number} expired on ${dayOrNull(lot.expires_on)}`,
              },
              balances
                .filter((b) => b.site_id === siteId)
                .map((b) => ({
                  item_id: item!.id,
                  quantity: fmt(b.on_hand),
                  uom: item!.base_uom,
                  conversion_factor: '1',
                  base_quantity: fmt(b.on_hand),
                  base_uom: item!.base_uom,
                  from_location_id: b.location_id,
                  to_location_id: b.location_id,
                  from_status: 'available' as const,
                  to_status: 'blocked' as const,
                  lot_id: lot.id,
                  lot_number: lot.lot_number,
                  reason_code: 'expired',
                })),
            );
            await postMovement(env, movementId, { created: true });
            blocked.push(movementId);
          }
          if (blocked.length > 0) {
            await tx.execute(sql`
              UPDATE inventory.inventory_lot SET quality_status = 'blocked', status_reason = 'expired',
                version = version + 1, updated_at = ${now} WHERE id = ${lot.id}`);
            result.lotsBlocked += 1;
          }
        }
        await tx.execute(
          sql`UPDATE inventory.inventory_lot SET expired_at = ${now} WHERE id = ${lot.id}`,
        );
        outbox.sink(
          InventoryRecord.of('InventoryLot', 'lot', lot).event('expired', now, {
            lot_id: lot.id,
            item_id: lot.item_id,
            lot_number: lot.lot_number,
            expires_on: dayOrNull(lot.expires_on),
            blocked: blocked.length > 0,
            movement_ids: blocked,
          }),
        );
        result.lotsExpired += 1;
        await outbox.flush(tx, db, { tenantId }, now);
      });
    } catch (error) {
      result.failures += 1;
      console.error(`inventory maintenance: expiring lot ${id} failed`, error);
    }
  }

  // 4. reconciliation
  const report = await db.tenantTx(tenantId, (tx) => integrity(tx));
  result.ledgerDrift += report.ledger_drift.length;
  result.reservationDrift += report.reservation_drift.length;
  if (report.ledger_drift.length > 0 || report.reservation_drift.length > 0) {
    console.error(`inventory reconciliation drift for tenant ${tenantId}`, JSON.stringify(report));
  }
}

/** Units and conversions whose current version was never published as state. */
export async function publishUnitCatalog(db: Database, tenantId: string, now: Date) {
  return db.tenantTx(tenantId, async (tx) => {
    const units = await rows<UomRow>(
      tx,
      sql`SELECT * FROM inventory.uom WHERE state_published_version IS DISTINCT FROM version
          ORDER BY id FOR UPDATE SKIP LOCKED`,
    );
    const conversions = await rows<ConversionRow>(
      tx,
      sql`SELECT * FROM inventory.uom_conversion WHERE state_published_version IS DISTINCT FROM version
          ORDER BY id FOR UPDATE SKIP LOCKED`,
    );
    const records = [
      ...units.map((u) =>
        catalogRecord('uom', u, 'published', uomState(u) as unknown as JsonObject, now),
      ),
      ...conversions.map((c) =>
        catalogRecord(
          'uom_conversion',
          c,
          'published',
          conversionState(c) as unknown as JsonObject,
          now,
        ),
      ),
    ];
    if (records.length === 0) return 0;
    await appendAggregates(
      tx,
      db.platform,
      records,
      { tenantId, actor: SYSTEM_ACTOR, actorId: SYSTEM_USER },
      now,
    );
    await tx.execute(
      sql`UPDATE inventory.uom SET state_published_version = version WHERE id = ANY(${uuidArray(units.map((u) => u.id))})`,
    );
    await tx.execute(
      sql`UPDATE inventory.uom_conversion SET state_published_version = version
          WHERE id = ANY(${uuidArray(conversions.map((c) => c.id))})`,
    );
    return records.length;
  });
}
