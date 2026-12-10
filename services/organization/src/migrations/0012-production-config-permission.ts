/**
 * Production configuration permission (docs/DEV_SECTIONS/J-workflow-approval-management.md
 * §13.1): the production policy says whether releasing an order needs an approval, and who
 * decides it (Production or Workflow & Approval). Granted to the administrator and the factory
 * manager; organizations created later get the same grant from SYSTEM_ROLES (domain/rbac.ts).
 */
import type { Migration } from '@mom/service-kit';

type Scope = 'org' | 'site';

/** [code, description, scope] */
export const PRODUCTION_CONFIG_PERMISSIONS: [string, string, Scope][] = [
  [
    'production.config.manage',
    'Maintain the production policy (whether releasing an order needs approval, and who decides it)',
    'org',
  ],
];

export const PRODUCTION_CONFIG_ROLE_GRANTS: Record<string, readonly string[]> = {
  admin: ['production.config.manage'],
  factory_manager: ['production.config.manage'],
};

export const productionConfigPermission: Migration = {
  id: '0012_production_config_permission',
  async up(m) {
    for (const [code, description, scope] of PRODUCTION_CONFIG_PERMISSIONS) {
      const [module, resource, action] = code.split('.');
      await m.exec(
        `INSERT INTO organization.permission (code, module, resource, action, description, scope)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [code, module, resource, action, description, scope],
      );
    }
    for (const [role, permissions] of Object.entries(PRODUCTION_CONFIG_ROLE_GRANTS)) {
      await m.exec(
        `INSERT INTO organization.role_permission (tenant_id, role_id, permission_code)
         SELECT r.tenant_id, r.id, p.code
           FROM organization.role r
          CROSS JOIN unnest($2::text[]) AS p(code)
          WHERE r.is_system AND r.code = $1
         ON CONFLICT DO NOTHING`,
        [role, permissions],
      );
    }
  },
};
