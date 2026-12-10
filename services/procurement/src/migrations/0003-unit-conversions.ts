/**
 * Purchase units (docs/DEV_SECTIONS/H §unit conversions): a projection of inventory's
 * conversions (mom.inventory.uom_conversion.state.v1), and on requisition and order lines the
 * factor to the item's base unit, fixed when the line is saved. Planning's supply feed sends
 * base quantities; inventory converts receipts itself.
 *
 * Existing lines were entered in the base unit: `base_uom` NULL means "the line's own unit"
 * and the factor defaults to 1.
 */
import type { Migration } from '@mom/service-kit';

const S = 'procurement';

export const unitConversions: Migration = {
  id: '0003_unit_conversions',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.uom_conversion_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        item_id uuid,
        from_uom varchar(10) NOT NULL,
        to_uom varchar(10) NOT NULL,
        factor numeric(24,12) NOT NULL,
        status varchar(10) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_uom_conversion_ref PRIMARY KEY (id)
      )`);
    await m.exec(
      `CREATE INDEX ix_uom_conversion_ref_item ON ${S}.uom_conversion_ref (tenant_id, item_id)`,
    );
    await m.enableTenantRls(`${S}.uom_conversion_ref`);
    await m.grantServiceRoles({ schemas: [S], mutable: [`${S}.uom_conversion_ref`] });
    for (const table of ['requisition_line', 'purchase_order_line']) {
      await m.exec(`
        ALTER TABLE ${S}.${table}
          ADD COLUMN base_uom varchar(10),
          ADD COLUMN conversion_factor numeric(24,12) NOT NULL DEFAULT 1,
          ADD CONSTRAINT ck_${table}_conversion_factor CHECK (conversion_factor > 0)`);
    }
  },
};
