import type { Migration } from '@mom/service-kit';

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.exec('CREATE SCHEMA IF NOT EXISTS organization');
    await m.exec(`
      CREATE TABLE organization.tenant (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        CONSTRAINT pk_tenant PRIMARY KEY (id),
        CONSTRAINT uq_tenant_code UNIQUE (code)
      )`);
    await m.exec(`
      CREATE TABLE organization.site (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL,
        address jsonb NOT NULL DEFAULT '{}',
        version integer NOT NULL,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT pk_site PRIMARY KEY (id),
        CONSTRAINT uq_site_tenant_id_code UNIQUE (tenant_id, code)
      )`);
    await m.enableTenantRls('organization.tenant');
    await m.enableTenantRls('organization.site');
    await m.grantServiceRoles({
      schemas: ['organization'],
      mutable: ['organization.site'],
      // Tenants are provisioned by operators (organization-admin), not the API.
      readOnly: ['organization.tenant'],
    });
  },
};
