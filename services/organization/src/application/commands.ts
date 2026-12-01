/** Site commands. Every state change goes through the command bus (ADR-004). */
import { z } from 'zod';
import { CreateSiteBody, SITE_ACTIONS, type Site as SiteResource } from '@mom/contracts';
import { Conflict } from '@mom/kernel';
import { defineCommand } from '@mom/service-kit';
import { Site } from '../domain/site';
import { SiteRepository } from '../infrastructure/repositories';

export function siteView(site: Site): SiteResource {
  return {
    id: site.id,
    code: site.code,
    name: site.name,
    time_zone: site.timeZone,
    status: site.status,
    address: site.address,
    allowed_actions: site.allowedActions,
    version: site.version,
    created_at: site.createdAt.toISOString(),
    updated_at: site.updatedAt.toISOString(),
  };
}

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
      address: cmd.address,
      now: ctx.now,
    });
    if (await repo.codeExists(site.code)) {
      throw new Conflict(`Site code ${site.code} already exists`, { code: 'SITE_CODE_EXISTS' });
    }
    await repo.save(site);
    ctx.track(site);
    return siteView(site);
  },
});

export const ChangeSiteStatus = defineCommand({
  type: 'organization.ChangeSiteStatus.v1',
  permission: 'organization.site.change_status',
  schema: z.strictObject({
    site_id: z.uuid(),
    action: z.enum(SITE_ACTIONS),
    reason: z.string().max(1000).nullish(),
  }),
  async handle(cmd, ctx) {
    const repo = new SiteRepository(ctx.tx);
    const site = await repo.get(cmd.site_id, { forUpdate: true });
    ctx.requireVersion(site);
    site.apply(cmd.action, ctx.now, cmd.reason ?? ctx.meta.reason);
    await repo.save(site);
    ctx.track(site);
    return siteView(site);
  },
});

export const ORGANIZATION_COMMANDS = [CreateSite, ChangeSiteStatus];
