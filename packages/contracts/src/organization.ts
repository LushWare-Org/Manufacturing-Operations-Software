/** organization-service public contract: REST resources and published state. */
import { z } from 'zod';
import { Uuid } from './common';

export const SiteStatus = z.enum(['active', 'inactive']);
export type SiteStatus = z.infer<typeof SiteStatus>;
export const SITE_ACTIONS = ['activate', 'deactivate'] as const;
export type SiteAction = (typeof SITE_ACTIONS)[number];

export const TenantStatus = z.enum(['active', 'suspended']);
export type TenantStatus = z.infer<typeof TenantStatus>;

export const CreateSiteBody = z.strictObject({
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(200),
  time_zone: z
    .string()
    .min(1)
    .max(64)
    .meta({ examples: ['Asia/Colombo'] }),
  address: z.record(z.string(), z.string()).default({}),
});
export type CreateSiteBody = z.input<typeof CreateSiteBody>;

export const Site = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  time_zone: z.string(),
  status: SiteStatus,
  address: z.record(z.string(), z.string()),
  allowed_actions: z.array(z.enum(SITE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Site = z.infer<typeof Site>;

// -- async contract (docs/09 §9.8) ------------------------------------------------------------
export const ORGANIZATION_EVENTS = {
  TENANT_CREATED: 'mom.organization.tenant.created.v1',
  TENANT_STATE: 'mom.organization.tenant.state.v1',
  SITE_CREATED: 'mom.organization.site.created.v1',
  SITE_STATUS_CHANGED: 'mom.organization.site.status_changed.v1',
  SITE_STATE: 'mom.organization.site.state.v1',
} as const;

export const ORGANIZATION_TOPICS = {
  TENANT_EVENTS: 'mom.organization.tenant.events.v1',
  TENANT_STATE: 'mom.organization.tenant.state.v1',
  SITE_EVENTS: 'mom.organization.site.events.v1',
  SITE_STATE: 'mom.organization.site.state.v1',
} as const;

/** `data` of mom.organization.site.state.v1 (compacted; key = site id). */
export const SiteStateData = z.object({
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  time_zone: z.string(),
  status: SiteStatus,
});
export type SiteStateData = z.infer<typeof SiteStateData>;
