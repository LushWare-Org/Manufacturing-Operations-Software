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
    'workforce.*.read',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'inventory.*.read',
    'inventory.reservation.create',
    'inventory.reservation.release',
    'maintenance.*.read',
  ],
  maintenance_planner: [
    'organization.site.read',
    'product_definition.*.read',
    'resources.*.read',
    'workforce.*.read',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'workforce.task_assignment.cancel',
    'inventory.*.read',
    'inventory.reservation.create',
    'inventory.reservation.release',
    'maintenance.*',
  ],
  maintenance_technician: [
    'organization.site.read',
    'product_definition.*.read',
    'resources.*.read',
    'resources.machine.record_reading',
    'workforce.employee.read',
    'workforce.skill.read',
    'workforce.task_assignment.read',
    'workforce.task_assignment.update',
    'inventory.item.read',
    'inventory.stock.read',
    'inventory.reservation.read',
    'maintenance.*.read',
    'maintenance.work_order.create',
    'maintenance.work_order.execute',
    'maintenance.breakdown.report',
    'maintenance.breakdown.manage',
    'maintenance.downtime.record',
    'maintenance.labor.record',
    'maintenance.material.plan',
  ],
  shift_supervisor: [
    'organization.site.read',
    'resources.*.read',
    'production.*.read',
    'workforce.*.read',
    'workforce.skill.assess',
    'workforce.certification.manage',
    'workforce.shift.assign',
    'workforce.working_time.adjust',
    'workforce.availability.manage',
    'workforce.assignment.manage',
    'workforce.task_assignment.create',
    'workforce.task_assignment.update',
    'workforce.task_assignment.cancel',
    'workforce.attendance.record',
    'workforce.attendance.correct',
    'inventory.*.read',
    'inventory.movement.create',
    'inventory.movement.post',
    'inventory.reservation.issue',
    'inventory.consumption.record',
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
    'workforce.employee.read',
    'workforce.shift.read',
    'workforce.skill.read',
    'workforce.certification.read',
    'workforce.task_assignment.read',
    'inventory.item.read',
    'inventory.stock.read',
    'inventory.warehouse.read',
    'maintenance.work_order.read',
    'maintenance.breakdown.read',
    'maintenance.breakdown.report',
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
