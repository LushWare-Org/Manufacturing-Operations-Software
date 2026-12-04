/** Department commands (hierarchy rules in domain/department.ts + DB trigger). */
import { z } from 'zod';
import { CreateDepartmentBody, DEPARTMENT_ACTIONS, UpdateDepartmentBody } from '@mom/contracts';
import { Conflict, NotFound } from '@mom/kernel';
import { defineCommand, diffSnapshots } from '@mom/service-kit';
import { Department } from '../domain/department';
import { DepartmentRepository, SiteRepository } from '../infrastructure/repositories';
import { authorize, departmentView } from './views';

export const CreateDepartment = defineCommand({
  type: 'organization.CreateDepartment.v1',
  permission: 'organization.department.create',
  schema: CreateDepartmentBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const siteId = cmd.site_id ?? null;
    if (siteId && !(await new SiteRepository(ctx.tx).exists(siteId))) {
      throw new NotFound('Plant not found', { code: 'SITE_NOT_FOUND' });
    }
    const repo = new DepartmentRepository(ctx.tx);
    const parent = cmd.parent_id ? await repo.parentFacts(cmd.parent_id) : null;
    const department = Department.create({
      tenantId: ctx.tenantId,
      code: cmd.code,
      name: cmd.name,
      description: cmd.description,
      siteId,
      parent,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.codeExists(department.code)) {
      throw new Conflict(`Department code ${department.code} already exists`, {
        code: 'DEPARTMENT_CODE_EXISTS',
      });
    }
    await repo.save(department);
    ctx.track(department);
    return departmentView(department);
  },
});

export const UpdateDepartment = defineCommand({
  type: 'organization.UpdateDepartment.v1',
  permission: null,
  schema: z.object({ department_id: z.uuid(), changes: UpdateDepartmentBody }),
  async handle(cmd, ctx) {
    const repo = new DepartmentRepository(ctx.tx);
    const department = await repo.get(cmd.department_id, { forUpdate: true });
    authorize(ctx, 'organization.department.update', department.siteId);
    ctx.requireVersion(department);
    const before = department.snapshot();
    const parentId = cmd.changes.parent_id;
    const changed = department.update(
      {
        name: cmd.changes.name,
        description: cmd.changes.description,
        parent:
          parentId === undefined
            ? undefined
            : parentId === null
              ? null
              : await repo.parentFacts(parentId),
      },
      ctx.now,
      ctx.principal.id,
    );
    if (changed) {
      await repo.save(department);
      ctx.track(department);
    }
    ctx.audit({
      resourceType: 'Department',
      resourceId: department.id,
      changes: diffSnapshots(before, department.snapshot()),
    });
    return departmentView(department);
  },
});

export const ChangeDepartmentStatus = defineCommand({
  type: 'organization.ChangeDepartmentStatus.v1',
  permission: null,
  schema: z.strictObject({
    department_id: z.uuid(),
    action: z.enum(DEPARTMENT_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new DepartmentRepository(ctx.tx);
    const department = await repo.get(cmd.department_id, { forUpdate: true });
    authorize(ctx, 'organization.department.change_status', department.siteId);
    ctx.requireVersion(department);
    if (cmd.action === 'deactivate') {
      const children = (await repo.list({ status: 'active' })).filter(
        (d) => d.parentId === department.id,
      );
      if (children.length > 0) {
        throw new Conflict('Deactivate its active sub-departments first', {
          code: 'DEPARTMENT_HAS_ACTIVE_CHILDREN',
          details: { children: children.map((c) => c.code) },
        });
      }
    }
    const before = department.status;
    department.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason, ctx.principal.id);
    await repo.save(department);
    ctx.track(department);
    ctx.audit({
      resourceType: 'Department',
      resourceId: department.id,
      changes: { status: { from: before, to: department.status } },
    });
    return departmentView(department);
  },
});

export const DEPARTMENT_COMMANDS = [CreateDepartment, UpdateDepartment, ChangeDepartmentStatus];
