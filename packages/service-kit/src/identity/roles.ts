/**
 * Role templates (docs/02 §2.6, docs/07 §7.3).
 *
 * Permissions are named `<module>.<resource>.<action>`. Templates are code
 * defaults for now. Tenant-customisable roles stored in the database arrive with
 * the admin console (Phase 1, sprint 3).
 */

export const ROLE_TEMPLATES: Readonly<Record<string, readonly string[]>> = {
  tenant_admin: ['*'],
  plant_manager: ['*.read', '*.approve'],
  process_engineer: ['product_definition.*', 'resources.*', 'organization.site.read'],
  production_planner: [
    'product_definition.*.read',
    'resources.*.read',
    'organization.site.read',
    'production.*',
  ],
  storekeeper: ['product_definition.*.read', 'organization.site.read', 'inventory.*'],
  operator: [
    'product_definition.*.read',
    'resources.*.read',
    'organization.site.read',
    'production.order.read',
    'production.work_order.*',
    'resources.machine.set_status',
    'resources.machine.record_reading',
  ],
  viewer: ['*.read'],
  // Integration principals get explicit grants; no wildcard by default.
  integration: ['product_definition.*', '*.event.read'],
};

export function resolvePermissions(roles: Iterable<string>): Set<string> {
  const permissions = new Set<string>();
  for (const role of roles) for (const p of ROLE_TEMPLATES[role] ?? []) permissions.add(p);
  return permissions;
}
