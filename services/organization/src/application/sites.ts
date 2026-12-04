/** Plant (site) commands. Plant-scoped permissions are checked per site. */
import { z } from 'zod';
import { CreateSiteBody, SITE_ACTIONS, UpdateSiteBody } from '@mom/contracts';
import { Conflict } from '@mom/kernel';
import { defineCommand, diffSnapshots } from '@mom/service-kit';
import { Site } from '../domain/site';
import { SiteRepository } from '../infrastructure/repositories';
import { authorize, siteView } from './views';

export { siteView } from './views';

export const CreateSite = defineCommand({
  type: 'organization.CreateSite.v1',
  permission: 'organization.site.create',
  schema: CreateSiteBody,
  successStatus: 201,
  async handle(cmd, ctx) {
    const repo = new SiteRepository(ctx.tx);
    const site = Site.create({
      tenantId: ctx.tenantId,
      code: cmd.code,
      name: cmd.name,
      timeZone: cmd.time_zone,
      siteType: cmd.site_type,
      description: cmd.description,
      email: cmd.email,
      phone: cmd.phone,
      address: cmd.address,
      now: ctx.now,
      actorId: ctx.principal.id,
    });
    if (await repo.codeExists(site.code)) {
      throw new Conflict(`Site code ${site.code} already exists`, { code: 'SITE_CODE_EXISTS' });
    }
    await repo.save(site);
    ctx.track(site);
    return siteView(site);
  },
});

export const UpdateSite = defineCommand({
  type: 'organization.UpdateSite.v1',
  // Plant-scoped: checked against the loaded site below.
  permission: null,
  schema: z.object({ site_id: z.uuid(), changes: UpdateSiteBody }),
  siteId: (cmd) => cmd.site_id,
  async handle(cmd, ctx) {
    authorize(ctx, 'organization.site.update', cmd.site_id);
    const repo = new SiteRepository(ctx.tx);
    const site = await repo.get(cmd.site_id, { forUpdate: true });
    ctx.requireVersion(site);
    const before = site.snapshot();
    if (site.update(cmd.changes, ctx.now, ctx.principal.id)) {
      await repo.save(site);
      ctx.track(site);
    }
    ctx.audit({
      resourceType: 'Site',
      resourceId: site.id,
      changes: diffSnapshots(before, site.snapshot()),
    });
    return siteView(site);
  },
});

export const ChangeSiteStatus = defineCommand({
  type: 'organization.ChangeSiteStatus.v1',
  permission: null,
  schema: z.strictObject({
    site_id: z.uuid(),
    action: z.enum(SITE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    authorize(ctx, 'organization.site.change_status', cmd.site_id);
    const repo = new SiteRepository(ctx.tx);
    const site = await repo.get(cmd.site_id, { forUpdate: true });
    ctx.requireVersion(site);
    const before = site.status;
    site.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason, ctx.principal.id);
    await repo.save(site);
    ctx.track(site);
    ctx.audit({
      resourceType: 'Site',
      resourceId: site.id,
      changes: { status: { from: before, to: site.status } },
    });
    return siteView(site);
  },
});

export const SITE_COMMANDS = [CreateSite, UpdateSite, ChangeSiteStatus];
