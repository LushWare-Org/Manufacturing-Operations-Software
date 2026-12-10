/**
 * Phase 2b (docs/DEV_SECTIONS/J-workflow-approval-management.md §13):
 *
 * - `planning` becomes a request / definition category (plan and schedule revision approvals).
 * - `role_mapping`: a role code used in definitions (a template's `factory_manager`) resolved to
 *   the organization's own roles. Organization-wide, tenant RLS.
 */
import type { Migration } from '@mom/service-kit';

const S = 'workflow';
const CATEGORIES = [
  'production',
  'procurement',
  'maintenance',
  'quality',
  'planning',
  'production_change',
  'exception',
  'general',
];
const inList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

export const roleMappingPlanning: Migration = {
  id: '0002_role_mapping_planning',
  async up(m) {
    for (const [table, constraint] of [
      ['workflow_definition', 'ck_workflow_definition_category'],
      ['approval_request', 'ck_approval_request_category'],
    ] as const) {
      await m.exec(`
        ALTER TABLE ${S}.${table} DROP CONSTRAINT ${constraint},
          ADD CONSTRAINT ${constraint} CHECK (category IN (${inList(CATEGORIES)}))`);
    }
    await m.exec(`
      CREATE TABLE ${S}.role_mapping (
        id uuid NOT NULL, tenant_id uuid NOT NULL, role_code varchar(50) NOT NULL,
        maps_to text[] NOT NULL, description varchar(500),
        version integer NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
        created_by uuid, updated_by uuid,
        CONSTRAINT pk_role_mapping PRIMARY KEY (id),
        CONSTRAINT uq_role_mapping UNIQUE (tenant_id, role_code),
        CONSTRAINT ck_role_mapping_targets CHECK (cardinality(maps_to) BETWEEN 1 AND 20
          AND NOT (role_code = ANY (maps_to)))
      )`);
    await m.enableTenantRls(`${S}.role_mapping`);
    await m.grantServiceRoles({ schemas: [S], mutable: [`${S}.role_mapping`], appendOnly: [] });
    await m.exec(`GRANT DELETE ON ${S}.role_mapping TO ${m.appRole}`);
  },
};
