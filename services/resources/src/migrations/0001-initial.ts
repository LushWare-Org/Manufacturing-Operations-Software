/**
 * resources-service schema (docs/DEV_SECTIONS/B-production-management.md §3.1).
 *
 * Composite foreign keys carry (tenant_id, site_id): a workstation can only belong to
 * a work center and a production line of its own organization and plant. Plant-owned
 * tables get the restrictive site_scope policy on top of tenant isolation.
 */
import type { Migration } from '@mom/service-kit';

const AUDIT_COLUMNS = `
  version integer NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  created_by uuid,
  updated_by uuid`;

const CODE_CHECK = (table: string) =>
  `CONSTRAINT ck_${table}_code CHECK (code ~ '^[A-Z0-9][A-Z0-9._/-]{0,39}$')`;

export const initial: Migration = {
  id: '0001_initial',
  async up(m) {
    await m.ensureRoles();
    await m.createPlatformTables();
    await m.extendAuditRecord();
    await m.exec('CREATE SCHEMA IF NOT EXISTS resources');

    // Read-only projection of organization's plants (mom.organization.site.state.v1).
    await m.exec(`
      CREATE TABLE resources.site_ref (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        time_zone varchar(64) NOT NULL,
        status varchar(20) NOT NULL,
        version integer NOT NULL,
        synced_at timestamptz NOT NULL,
        CONSTRAINT pk_site_ref PRIMARY KEY (id),
        CONSTRAINT uq_site_ref_tenant_id_id UNIQUE (tenant_id, id)
      )`);

    await m.exec(`
      CREATE TABLE resources.production_line (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        status varchar(20) NOT NULL,
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_production_line PRIMARY KEY (id),
        CONSTRAINT uq_production_line_tenant_id_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_production_line_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_production_line_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT ck_production_line_status CHECK (status IN ('active', 'inactive')),
        ${CODE_CHECK('production_line')}
      )`);

    await m.exec(`
      CREATE TABLE resources.work_center (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        work_center_type varchar(40) NOT NULL,
        capacity_units integer NOT NULL,
        efficiency_pct numeric(7,4) NOT NULL,
        status varchar(20) NOT NULL,
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_work_center PRIMARY KEY (id),
        CONSTRAINT uq_work_center_tenant_id_code UNIQUE (tenant_id, code),
        CONSTRAINT uq_work_center_tenant_site_id UNIQUE (tenant_id, site_id, id),
        CONSTRAINT fk_work_center_site FOREIGN KEY (tenant_id, site_id)
          REFERENCES resources.site_ref (tenant_id, id),
        CONSTRAINT ck_work_center_status CHECK (status IN ('active', 'inactive')),
        CONSTRAINT ck_work_center_capacity CHECK (capacity_units >= 1),
        CONSTRAINT ck_work_center_efficiency CHECK (efficiency_pct > 0 AND efficiency_pct <= 200),
        ${CODE_CHECK('work_center')}
      )`);

    await m.exec(`
      CREATE TABLE resources.workstation (
        id uuid NOT NULL,
        tenant_id uuid NOT NULL,
        site_id uuid NOT NULL,
        work_center_id uuid NOT NULL,
        production_line_id uuid,
        code varchar(40) NOT NULL,
        name varchar(200) NOT NULL,
        description text,
        workstation_type varchar(20) NOT NULL,
        capacity_units integer NOT NULL,
        status varchar(20) NOT NULL,
        availability varchar(20) NOT NULL,
        availability_reason text,
        ${AUDIT_COLUMNS},
        CONSTRAINT pk_workstation PRIMARY KEY (id),
        CONSTRAINT uq_workstation_tenant_id_code UNIQUE (tenant_id, code),
        CONSTRAINT fk_workstation_work_center FOREIGN KEY (tenant_id, site_id, work_center_id)
          REFERENCES resources.work_center (tenant_id, site_id, id),
        CONSTRAINT fk_workstation_production_line FOREIGN KEY (tenant_id, site_id, production_line_id)
          REFERENCES resources.production_line (tenant_id, site_id, id),
        CONSTRAINT ck_workstation_status CHECK (status IN ('active', 'inactive', 'retired')),
        CONSTRAINT ck_workstation_availability
          CHECK (availability IN ('available', 'unavailable', 'maintenance')),
        CONSTRAINT ck_workstation_type CHECK (workstation_type IN ('machining', 'welding', 'assembly',
          'painting', 'testing', 'inspection', 'packaging', 'manual', 'other')),
        CONSTRAINT ck_workstation_capacity CHECK (capacity_units >= 1),
        ${CODE_CHECK('workstation')}
      )`);
    await m.exec(
      'CREATE INDEX ix_workstation_work_center ON resources.workstation (tenant_id, work_center_id)',
    );
    await m.exec(
      'CREATE INDEX ix_workstation_production_line ON resources.workstation (production_line_id) WHERE production_line_id IS NOT NULL',
    );

    for (const table of ['site_ref', 'production_line', 'work_center', 'workstation']) {
      await m.enableTenantRls(`resources.${table}`);
    }
    for (const table of ['production_line', 'work_center', 'workstation']) {
      await m.enableSiteRls(`resources.${table}`);
    }
    await m.grantServiceRoles({
      schemas: ['resources'],
      // site_ref is written only by the projection consumer (app role, tenant-scoped).
      mutable: [
        'resources.site_ref',
        'resources.production_line',
        'resources.work_center',
        'resources.workstation',
      ],
    });
  },
};
