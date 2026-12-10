/**
 * Units of measure on BOM lines (docs/DEV_SECTIONS/B §8.7): projections of inventory's unit
 * catalog (mom.inventory.uom.state.v1, mom.inventory.uom_conversion.state.v1), and on each line
 * and alternative the factor to the item's base unit, fixed when the line is saved, so a
 * released BOM keeps meaning what it meant when approved.
 *
 * Existing lines were entered in the base unit: `base_uom` NULL means "the line's own unit" and
 * the factor defaults to 1, so no released line is rewritten (lines of non-draft BOMs are
 * immutable).
 */
import type { Migration } from '@mom/service-kit';

const S = 'product_definition';

export const unitConversions: Migration = {
  id: '0004_unit_conversions',
  async up(m) {
    await m.exec(`
      CREATE TABLE ${S}.uom_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(10) NOT NULL,
        name varchar(200) NOT NULL,
        dimension varchar(10) NOT NULL,
        decimals smallint NOT NULL,
        status varchar(10) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_uom_ref PRIMARY KEY (id)
      )`);
    await m.exec(`CREATE INDEX ix_uom_ref_code ON ${S}.uom_ref (tenant_id, code)`);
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
    for (const table of ['uom_ref', 'uom_conversion_ref']) {
      await m.enableTenantRls(`${S}.${table}`);
    }
    await m.grantServiceRoles({
      schemas: [S],
      mutable: [`${S}.uom_ref`, `${S}.uom_conversion_ref`],
    });
    for (const table of ['bom_item', 'bom_item_alternative']) {
      await m.exec(`
        ALTER TABLE ${S}.${table}
          ADD COLUMN base_uom varchar(10),
          ADD COLUMN conversion_factor numeric(24,12) NOT NULL DEFAULT 1,
          ADD CONSTRAINT ck_${table}_conversion_factor CHECK (conversion_factor > 0)`);
    }
  },
};
