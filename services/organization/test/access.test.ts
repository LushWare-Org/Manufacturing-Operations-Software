/** RBAC guard rails, invitations, members, departments, documents (pure domain). */
import { describe, expect, it } from 'vitest';
import { Conflict, PermissionDenied, ValidationFailed, uuid7 } from '@mom/kernel';
import { Department } from '../src/domain/department';
import { Document } from '../src/domain/document';
import { paths, sanitizeFileName } from '../src/domain/files';
import { Invitation } from '../src/domain/invitation';
import { Member } from '../src/domain/member';
import {
  assertCanAddPermissions,
  assertCanGrant,
  assertNotSelf,
  assertOwnersRemain,
  SYSTEM_ROLES,
  type ActorAccess,
} from '../src/domain/rbac';
import { Role } from '../src/domain/role';
import {
  MACHINE_PERMISSIONS,
  MACHINE_ROLE_GRANTS,
} from '../src/migrations/0004-machine-permissions';
import {
  WORKFORCE_PERMISSIONS,
  WORKFORCE_ROLE_GRANTS,
} from '../src/migrations/0005-workforce-permissions';
import {
  INVENTORY_PERMISSIONS,
  INVENTORY_ROLE_GRANTS,
} from '../src/migrations/0006-inventory-permissions';
import {
  MAINTENANCE_PERMISSIONS,
  MAINTENANCE_ROLE_GRANTS,
} from '../src/migrations/0007-maintenance-permissions';
import {
  QUALITY_PERMISSIONS,
  QUALITY_ROLE_GRANTS,
} from '../src/migrations/0008-quality-permissions';
import {
  PROCUREMENT_PERMISSIONS,
  PROCUREMENT_ROLE_GRANTS,
} from '../src/migrations/0009-procurement-permissions';
import {
  PLANNING_PERMISSIONS,
  PLANNING_ROLE_GRANTS,
} from '../src/migrations/0010-planning-permissions';
import {
  WORKFLOW_PERMISSIONS,
  WORKFLOW_ROLE_GRANTS,
} from '../src/migrations/0011-workflow-permissions';
import {
  COST_PERFORMANCE_PERMISSIONS,
  COST_PERFORMANCE_ROLE_GRANTS,
} from '../src/migrations/0013-cost-performance-permissions';
import { foldAccess } from '../src/infrastructure/access';

const now = new Date('2026-03-01T08:00:00Z');
const tenantId = uuid7();

const role = (code: string, permissions: string[], allPermissions = false) => ({
  id: uuid7(),
  code,
  isSystem: false,
  allPermissions,
  permissions,
});

describe('RBAC guard rails', () => {
  const admin: ActorAccess = {
    memberId: uuid7(),
    isOwner: false,
    permissions: new Set(['organization.member.invite', 'organization.site.read']),
  };
  const owner: ActorAccess = { memberId: uuid7(), isOwner: true, permissions: new Set() };

  it('lets you grant only what you hold', () => {
    expect(() => assertCanGrant(admin, role('viewer', ['organization.site.read']))).not.toThrow();
    expect(() => assertCanGrant(admin, role('editor', ['organization.site.update']))).toThrow(
      PermissionDenied,
    );
    expect(() => assertCanGrant(owner, role('editor', ['organization.site.update']))).not.toThrow();
  });

  it('reserves the Owner role and all-permission roles for owners', () => {
    const ownerRole = role('owner', [], true);
    try {
      assertCanGrant(admin, ownerRole);
      expect.unreachable();
    } catch (e) {
      expect((e as PermissionDenied).code).toBe('ESCALATION_DENIED');
    }
    expect(() => assertCanGrant(owner, ownerRole)).not.toThrow();
  });

  it('blocks adding permissions you lack to a role', () => {
    expect(() => assertCanAddPermissions(admin, ['organization.role.manage'])).toThrow(
      PermissionDenied,
    );
    expect(() => assertCanAddPermissions(admin, ['organization.site.read'])).not.toThrow();
  });

  it('blocks self-modification and losing the last owner', () => {
    expect(() => assertNotSelf(admin, admin.memberId, 'roles')).toThrow(PermissionDenied);
    expect(() => assertOwnersRemain(0)).toThrow(Conflict);
    expect(() => assertOwnersRemain(1)).not.toThrow();
  });

  it('ships system roles whose permissions exist in the admin set', () => {
    const codes = SYSTEM_ROLES.map((r) => r.code);
    expect(codes).toEqual([
      'owner',
      'admin',
      'factory_manager',
      'department_manager',
      'supervisor',
      'employee',
      'read_only',
      'inventory_manager',
      'inventory_controller',
      'warehouse_operator',
      'maintenance_manager',
      'maintenance_planner',
      'maintenance_technician',
      'quality_manager',
      'quality_engineer',
      'quality_inspector',
      'procurement_manager',
      'buyer',
      'receiving_officer',
      'planner',
      'scheduling_supervisor',
      'planning_administrator',
      'workflow_administrator',
      'cost_performance_administrator',
      'cost_manager',
      'finance_manager',
      'cost_analyst',
    ]);
    const owner = SYSTEM_ROLES.find((r) => r.code === 'owner')!;
    expect(owner.allPermissions).toBe(true);
    const admin = SYSTEM_ROLES.find((r) => r.code === 'admin')!;
    for (const r of SYSTEM_ROLES) {
      for (const p of r.permissions) expect(admin.permissions).toContain(p);
    }
  });

  it('grants machine permissions that exist, and ingestion to no human role', () => {
    const catalog = new Set(MACHINE_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(MACHINE_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      for (const p of grants) {
        expect(catalog.has(p)).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    expect(SYSTEM_ROLES.some((r) => r.permissions.includes('resources.telemetry.ingest'))).toBe(
      false,
    );
    expect(SYSTEM_ROLES.find((r) => r.code === 'admin')!.permissions).toContain(
      'resources.machine.lifecycle',
    );
  });
});

describe('workforce permissions', () => {
  it('grants workforce permissions that exist, and attendance ingestion to no human role', () => {
    const catalog = new Set(WORKFORCE_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(WORKFORCE_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      for (const p of grants) {
        expect(catalog.has(p)).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    expect(SYSTEM_ROLES.some((r) => r.permissions.includes('workforce.attendance.ingest'))).toBe(
      false,
    );
    const employee = SYSTEM_ROLES.find((r) => r.code === 'employee')!;
    expect(employee.permissions).toContain('workforce.task_assignment.read');
    expect(employee.permissions).not.toContain('workforce.employee.read_private');
    const supervisor = SYSTEM_ROLES.find((r) => r.code === 'supervisor')!;
    expect(supervisor.permissions).toContain('workforce.attendance.correct');
    expect(supervisor.permissions).not.toContain('workforce.task_assignment.override');
  });
  it('grants inventory permissions that exist, with separation of duties', () => {
    const catalog = new Set(INVENTORY_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(INVENTORY_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    // The controller counts and posts, but cannot approve their own counts.
    expect(role('inventory_controller')).toContain('inventory.adjustment.create');
    expect(role('inventory_controller')).not.toContain('inventory.adjustment.approve');
    // Operators move stock but never reverse, approve or see values.
    expect(role('warehouse_operator')).toContain('inventory.movement.post');
    expect(role('warehouse_operator')).not.toContain('inventory.movement.reverse');
    expect(role('warehouse_operator')).not.toContain('inventory.valuation.read');
    expect(role('employee')).not.toContain('inventory.movement.create');
    expect(role('factory_manager')).not.toContain('inventory.movement.reverse');
    expect(role('inventory_manager')).toContain('inventory.movement.reverse');
  });
  it('grants maintenance permissions that exist, with separation of duties', () => {
    const catalog = new Set(MAINTENANCE_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(MAINTENANCE_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    // Technicians execute work but never approve, inspect, close or see costs.
    expect(role('maintenance_technician')).toContain('maintenance.work_order.execute');
    expect(role('maintenance_technician')).not.toContain('maintenance.work_order.approve');
    expect(role('maintenance_technician')).not.toContain('maintenance.work_order.inspect');
    expect(role('maintenance_technician')).not.toContain('maintenance.cost.read');
    // Planners plan and reserve parts but cannot approve or reopen.
    expect(role('maintenance_planner')).toContain('maintenance.preventive.manage');
    expect(role('maintenance_planner')).toContain('inventory.reservation.create');
    expect(role('maintenance_planner')).not.toContain('maintenance.work_order.approve');
    // Operators (employees) only report breakdowns and defects.
    expect(role('employee')).toContain('maintenance.breakdown.report');
    expect(role('employee')).not.toContain('maintenance.work_order.create');
    expect(role('maintenance_manager')).toContain('maintenance.work_order.reopen');
    expect(role('factory_manager')).not.toContain('maintenance.work_order.reopen');
  });
  it('grants quality permissions that exist, with separation of duties', () => {
    const catalog = new Set(QUALITY_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(QUALITY_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    // Inspectors execute and hold but never release, approve or verify.
    expect(role('quality_inspector')).toContain('quality.inspection.execute');
    expect(role('quality_inspector')).toContain('quality.batch.hold');
    for (const p of [
      'quality.batch.release',
      'quality.approval.decide',
      'quality.capa.verify',
      'quality.ncr.close',
    ]) {
      expect(role('quality_inspector'), p).not.toContain(p);
    }
    // Engineers investigate and reject but cannot release or approve plans.
    expect(role('quality_engineer')).toContain('quality.batch.reject');
    expect(role('quality_engineer')).not.toContain('quality.batch.release');
    expect(role('quality_engineer')).not.toContain('quality.plan.approve');
    // Releasing needs both permissions: only quality managers (and admins) hold them.
    expect(role('quality_manager')).toContain('quality.batch.release');
    expect(role('quality_manager')).toContain('quality.approval.decide');
    expect(role('factory_manager')).not.toContain('quality.batch.release');
    expect(role('employee')).toContain('quality.defect.report');
    expect(role('employee')).not.toContain('quality.inspection.execute');
  });

  it('grants procurement permissions that exist, with separation of duties', () => {
    const catalog = new Set(PROCUREMENT_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(PROCUREMENT_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    // Buyers source and order but never approve, approve suppliers or reverse receipts.
    expect(role('buyer')).toContain('procurement.po.issue');
    expect(role('buyer')).toContain('procurement.rfq.award');
    for (const p of [
      'procurement.po.approve',
      'procurement.supplier.approve',
      'procurement.approval.decide',
      'procurement.requisition.approve',
      'procurement.receipt.reverse',
      'procurement.receipt.post',
    ]) {
      expect(role('buyer'), p).not.toContain(p);
    }
    // Receiving officers receive and post, but cannot over-receive, reverse or order.
    expect(role('receiving_officer')).toContain('procurement.receipt.post');
    for (const p of [
      'procurement.receipt.over_receive',
      'procurement.receipt.reverse',
      'procurement.po.create',
      'procurement.approval.decide',
    ]) {
      expect(role('receiving_officer'), p).not.toContain(p);
    }
    expect(role('procurement_manager')).toContain('procurement.receipt.reverse');
    expect(role('procurement_manager')).toContain('procurement.config.manage');
    expect(role('employee')).toContain('procurement.requisition.create');
    expect(role('employee')).not.toContain('procurement.po.read');
    expect(role('read_only')).not.toContain('procurement.requisition.create');
  });

  it('grants planning permissions that exist, with separation of duties', () => {
    const catalog = new Set(PLANNING_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(PLANNING_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    // Planners build and simulate but never approve, publish or override.
    expect(role('planner')).toContain('planning.schedule.create');
    expect(role('planner')).toContain('planning.revision.create');
    for (const p of [
      'planning.plan.approve',
      'planning.schedule.approve',
      'planning.schedule.publish',
      'planning.revision.approve',
      'planning.priority.override',
      'planning.config.manage',
    ]) {
      expect(role('planner'), p).not.toContain(p);
    }
    expect(role('scheduling_supervisor')).toContain('planning.schedule.publish');
    expect(role('scheduling_supervisor')).not.toContain('planning.config.manage');
    expect(role('planning_administrator')).toContain('planning.config.manage');
    expect(role('planning_administrator')).not.toContain('planning.schedule.create');
    expect(role('factory_manager')).toContain('planning.schedule.approve');
    expect(role('factory_manager')).not.toContain('planning.schedule.create');
    expect(role('read_only')).toContain('planning.schedule.read');
    expect(role('read_only')).not.toContain('planning.exception.manage');
  });
  it('grants workflow permissions that exist; deciding needs task.decide, design needs the admin', () => {
    const catalog = new Set(WORKFLOW_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(WORKFLOW_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    expect(role('workflow_administrator')).toContain('workflow.definition.publish');
    expect(role('workflow_administrator')).not.toContain('workflow.task.decide');
    expect(role('factory_manager')).toContain('workflow.task.decide');
    expect(role('factory_manager')).not.toContain('workflow.definition.publish');
    expect(role('employee')).toContain('workflow.request.create');
    expect(role('employee')).not.toContain('workflow.task.decide');
    expect(role('read_only')).not.toContain('workflow.request.create');
  });
});

describe('Role', () => {
  const catalog = new Set(['organization.site.read', 'organization.site.update']);

  it('validates permissions against the catalog and keeps system roles read-only', () => {
    expect(() =>
      Role.create({
        tenantId,
        code: 'Planner',
        name: 'Planner',
        permissions: ['nope.x.y'],
        catalog,
        now,
        actorId: uuid7(),
      }),
    ).toThrow(ValidationFailed);
    const custom = Role.create({
      tenantId,
      code: 'planner',
      name: 'Planner',
      permissions: ['organization.site.read'],
      catalog,
      now,
      actorId: uuid7(),
    });
    expect(custom.setPermissions(['organization.site.update'], catalog, now, uuid7())).toEqual({
      added: ['organization.site.update'],
      removed: ['organization.site.read'],
    });
    const system = Role.seedSystem(tenantId, SYSTEM_ROLES[1]!, now, null);
    expect(() => system.setPermissions([], catalog, now, uuid7())).toThrow(PermissionDenied);
    expect(() => system.markDeleted(now)).toThrow(PermissionDenied);
  });
});

describe('Invitation', () => {
  const invite = () =>
    Invitation.create({
      tenantId,
      email: ' Worker@Example.com ',
      roleId: uuid7(),
      siteId: null,
      invitedBy: uuid7(),
      now,
    });

  it('binds acceptance to the invited email and carries no email in events', () => {
    const inv = invite();
    expect(inv.email).toBe('worker@example.com');
    expect(JSON.stringify(inv.pullEvents())).not.toContain('example.com');
    expect(() =>
      inv.respond('accept', { userId: uuid7(), email: 'other@example.com' }, now),
    ).toThrow(PermissionDenied);
    expect(() => inv.respond('accept', { userId: uuid7(), email: null }, now)).toThrow(
      PermissionDenied,
    );
    inv.respond('accept', { userId: uuid7(), email: 'WORKER@example.com' }, now);
    expect(inv.status).toBe('accepted');
    expect(() =>
      inv.respond('decline', { userId: uuid7(), email: 'worker@example.com' }, now),
    ).toThrow(Conflict);
  });

  it('expires after seven days', () => {
    const inv = invite();
    const later = new Date(now.getTime() + 8 * 24 * 3600 * 1000);
    expect(inv.isExpired(later)).toBe(true);
    try {
      inv.respond('accept', { userId: uuid7(), email: 'worker@example.com' }, later);
      expect.unreachable();
    } catch (e) {
      expect((e as Conflict).code).toBe('INVITATION_EXPIRED');
    }
    inv.expire(later);
    expect(inv.status).toBe('expired');
  });
});

describe('Member', () => {
  it('suspends, reactivates, is removed and can rejoin', () => {
    const m = Member.join({ tenantId, userId: uuid7(), invitedBy: null, now, via: 'creation' });
    expect([...m.allowedActions].sort()).toEqual(['remove', 'suspend']);
    m.apply('suspend', now, null, uuid7());
    expect([...m.allowedActions].sort()).toEqual(['reactivate', 'remove']);
    m.apply('remove', now, null, uuid7());
    expect(m.allowedActions).toEqual([]);
    m.rejoin(uuid7(), now);
    expect(m.status).toBe('active');
  });
});

describe('Department hierarchy', () => {
  const site = uuid7();
  const make = (
    parent: Parameters<typeof Department.create>[0]['parent'],
    siteId: string | null = site,
  ) =>
    Department.create({
      tenantId,
      code: `D${Math.random().toString(36).slice(2, 7)}`,
      name: 'D',
      siteId,
      parent,
      now,
      actorId: uuid7(),
    });

  it('rejects cycles, cross-plant parents, inactive parents and deep nesting', () => {
    const root = make(null);
    const facts = { id: root.id, siteId: site, status: 'active' as const, ancestorIds: [] };
    const child = make(facts);
    expect(() =>
      root.update(
        { parent: { id: child.id, siteId: site, status: 'active', ancestorIds: [root.id] } },
        now,
        uuid7(),
      ),
    ).toThrow(ValidationFailed);
    expect(() => make({ ...facts, siteId: uuid7() })).toThrow(ValidationFailed);
    expect(() => make({ ...facts, status: 'inactive' })).toThrow(ValidationFailed);
    expect(() =>
      make({ ...facts, ancestorIds: [uuid7(), uuid7(), uuid7(), uuid7(), uuid7()] }),
    ).toThrow(ValidationFailed);
    // An organization-wide parent can hold plant departments.
    expect(() => make({ ...facts, siteId: null })).not.toThrow();
  });
});

describe('Document', () => {
  const file = {
    name: '../../Drawing A (rev 2).PDF',
    mime_type: 'application/pdf',
    size_bytes: 1000,
  };

  it('builds server-side storage paths and activates on upload completion', () => {
    const { document, version } = Document.create({
      tenantId,
      siteId: null,
      title: 'Drawing A',
      documentType: 'drawing',
      metadata: {},
      file,
      bucket: 'mom-documents',
      now,
      actorId: uuid7(),
    });
    expect(version.fileName).not.toContain('/');
    expect(version.storagePath).toBe(`${tenantId}/documents/${document.id}/v1/${version.fileName}`);
    expect(document.status).toBe('pending');
    document.completeUpload(version, now, uuid7());
    expect(document.status).toBe('active');
    expect(document.state.currentVersionNo).toBe(1);
    document.apply('archive', now, null, uuid7());
    expect(() => document.addVersion(file, 'mom-documents', now, uuid7())).toThrow(Conflict);
  });

  it('rejects unsupported and oversized files', () => {
    const create = (f: typeof file) =>
      Document.create({
        tenantId,
        siteId: null,
        title: 'x',
        documentType: 'general',
        metadata: {},
        file: f,
        bucket: 'b',
        now,
        actorId: uuid7(),
      });
    expect(() => create({ ...file, mime_type: 'application/x-msdownload' })).toThrow(
      ValidationFailed,
    );
    expect(() => create({ ...file, size_bytes: 51 * 1024 * 1024 })).toThrow(ValidationFailed);
  });

  it('sanitizes names and recognises only its own image paths', () => {
    expect(sanitizeFileName('..\\..\\evil<>name.txt')).not.toMatch(/[\\/<>]/);
    const user = uuid7();
    const avatar = paths.avatar(user, 'image/png');
    expect(paths.isAvatar(user, avatar)).toBe(true);
    expect(paths.isAvatar(uuid7(), avatar)).toBe(false);
    const logo = paths.organizationLogo(tenantId, 'image/webp');
    expect(paths.isOrganizationLogo(tenantId, logo)).toBe(true);
    expect(paths.isOrganizationLogo(tenantId, `${uuid7()}/org/logo-x.png`)).toBe(false);
  });
});

describe('foldAccess', () => {
  it('separates organization-wide and plant permissions; Owner becomes "*"', () => {
    const member = uuid7();
    const plant = uuid7();
    const base = { member_id: member, member_status: 'active', tenant_status: 'active' };
    const access = foldAccess([
      { ...base, role_code: 'owner', all_permissions: true, site_id: null, permission_code: null },
      {
        ...base,
        role_code: 'supervisor',
        all_permissions: false,
        site_id: plant,
        permission_code: 'organization.site.read',
      },
      {
        ...base,
        role_code: 'supervisor',
        all_permissions: false,
        site_id: plant,
        permission_code: 'organization.document.upload',
      },
    ]);
    expect(access).toEqual({
      memberId: member,
      roles: ['owner', 'supervisor'],
      permissions: ['*'],
      sitePermissions: { [plant]: ['organization.document.upload', 'organization.site.read'] },
    });
  });
  it('grants cost & performance permissions that exist; approvals and compensation stay with finance', () => {
    const catalog = new Set(COST_PERFORMANCE_PERMISSIONS.map(([code]) => code));
    for (const [code, grants] of Object.entries(COST_PERFORMANCE_ROLE_GRANTS)) {
      const role = SYSTEM_ROLES.find((r) => r.code === code)!;
      expect(role, code).toBeDefined();
      for (const p of grants) {
        expect(catalog.has(p), p).toBe(true);
        expect(role.permissions).toContain(p);
      }
    }
    const role = (code: string) => SYSTEM_ROLES.find((r) => r.code === code)!.permissions;
    expect(role('cost_manager')).toContain('cost_performance.rate.approve');
    expect(role('finance_manager')).toContain('cost_performance.compensation.view');
    expect(role('cost_performance_administrator')).toContain('cost_performance.config.manage');
    expect(role('cost_performance_administrator')).not.toContain('cost_performance.rate.approve');
    expect(role('cost_performance_administrator')).not.toContain(
      'cost_performance.compensation.view',
    );
    expect(role('cost_analyst')).not.toContain('cost_performance.adjustment.approve');
    expect(role('factory_manager')).not.toContain('cost_performance.compensation.view');
    expect(role('supervisor')).toContain('cost_performance.downtime.record');
    expect(role('read_only')).not.toContain('cost_performance.cost_breakdown.read');
  });
});
