import type { Migration } from '@mom/service-kit';

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.exec('CREATE SCHEMA IF NOT EXISTS product_definition');
    await m.exec(`
      CREATE TABLE product_definition.item (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        item_type varchar(20) NOT NULL,
        base_uom varchar(10) NOT NULL,
        tracking varchar(20) NOT NULL,
        procurement varchar(20) NOT NULL,
        status varchar(20) NOT NULL,
        shelf_life_days integer,
        attributes jsonb NOT NULL DEFAULT '{}',
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_item PRIMARY KEY (id),
        CONSTRAINT uq_item_tenant_id_code UNIQUE (tenant_id, code)
      )`);
    await m.exec(
      'CREATE INDEX ix_item_tenant_type_status ON product_definition.item (tenant_id, item_type, status)',
    );
    await m.exec(`
      CREATE TABLE product_definition.site_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_site_ref PRIMARY KEY (id)
      )`);
    await m.enableTenantRls('product_definition.item');
    await m.enableTenantRls('product_definition.site_ref');
    await m.grantServiceRoles({
      schemas: ['product_definition'],
      // site_ref is written only by the projection consumer (app role, tenant-scoped).
      mutable: ['product_definition.item', 'product_definition.site_ref'],
    });
  },
};
