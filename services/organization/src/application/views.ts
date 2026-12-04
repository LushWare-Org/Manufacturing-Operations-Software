/** Domain → public resource (contracts). */
import type {
  Department as DepartmentResource,
  Document as DocumentResource,
  DocumentVersion as DocumentVersionResource,
  Invitation as InvitationResource,
  Member as MemberResource,
  Notification as NotificationResource,
  Organization as OrganizationResource,
  Profile as ProfileResource,
  Role as RoleResource,
  Site as SiteResource,
} from '@mom/contracts';
import { PermissionDenied, type Clock } from '@mom/kernel';
import type { CommandContext, Principal } from '@mom/service-kit';
import type { Department } from '../domain/department';
import type { Document, DocumentVersionData } from '../domain/document';
import type { Invitation } from '../domain/invitation';
import type { Organization } from '../domain/organization';
import type { Role } from '../domain/role';
import type { Site } from '../domain/site';
import type {
  MemberWithProfile,
  NotificationRow,
  ProfileRow,
} from '../infrastructure/access.repository';

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function organizationView(
  org: Organization,
  logoUrl: string | null = null,
): OrganizationResource {
  const p = org.profile;
  return {
    id: org.id,
    code: org.code,
    name: p.name,
    legal_name: p.legalName,
    industry: p.industry,
    company_size: p.companySize,
    email: p.email,
    phone: p.phone,
    website: p.website,
    tax_registration_number: p.taxRegistrationNumber,
    logo_path: p.logoPath,
    logo_url: logoUrl,
    address: p.address,
    time_zone: p.timeZone,
    default_currency: p.defaultCurrency,
    status: org.status,
    settings: p.settings,
    version: org.version,
    created_at: org.createdAt.toISOString(),
    updated_at: org.updatedAt.toISOString(),
  };
}

export function siteView(site: Site): SiteResource {
  const d = site.details;
  return {
    id: site.id,
    code: site.code,
    name: d.name,
    site_type: d.siteType,
    time_zone: d.timeZone,
    status: site.status,
    description: d.description,
    email: d.email,
    phone: d.phone,
    address: d.address,
    allowed_actions: site.allowedActions,
    version: site.version,
    created_at: site.createdAt.toISOString(),
    updated_at: site.updatedAt.toISOString(),
  };
}

export function departmentView(d: Department): DepartmentResource {
  return {
    id: d.id,
    code: d.code,
    name: d.name,
    description: d.description,
    site_id: d.siteId,
    parent_id: d.parentId,
    status: d.status,
    allowed_actions: d.allowedActions,
    version: d.version,
    created_at: d.createdAt.toISOString(),
    updated_at: d.updatedAt.toISOString(),
  };
}

export function roleView(role: Role, memberCount = 0): RoleResource {
  return {
    id: role.id,
    code: role.code,
    name: role.name,
    description: role.description,
    is_system: role.isSystem,
    all_permissions: role.allPermissions,
    permissions: role.permissions,
    member_count: memberCount,
    version: role.version,
    created_at: role.createdAt.toISOString(),
    updated_at: role.updatedAt.toISOString(),
  };
}

export function memberView(m: MemberWithProfile): MemberResource {
  return {
    id: m.member.id,
    user_id: m.member.userId,
    email: m.email,
    full_name: m.fullName,
    status: m.member.status,
    joined_at: m.member.joinedAt.toISOString(),
    roles: m.roles,
    allowed_actions: m.member.allowedActions,
    version: m.member.version,
    updated_at: m.member.updatedAt.toISOString(),
  };
}

export function invitationView(
  inv: Invitation,
  names: {
    organizationName?: string | null;
    roleName?: string | null;
    invitedByName?: string | null;
  },
  clock?: Clock,
): InvitationResource {
  const expired = clock ? inv.isExpired(clock.now()) : false;
  return {
    id: inv.id,
    organization_id: inv.tenantId,
    organization_name: names.organizationName ?? null,
    email: inv.email,
    role_id: inv.roleId,
    role_name: names.roleName ?? null,
    site_id: inv.siteId,
    status: expired ? 'expired' : inv.status,
    message: inv.message,
    expires_at: inv.expiresAt.toISOString(),
    invited_by: inv.invitedBy,
    invited_by_name: names.invitedByName ?? null,
    created_at: inv.createdAt.toISOString(),
    version: inv.version,
  };
}

export function versionView(v: DocumentVersionData): DocumentVersionResource {
  return {
    id: v.id,
    version_no: v.versionNo,
    file_name: v.fileName,
    original_file_name: v.originalFileName,
    mime_type: v.mimeType,
    size_bytes: v.sizeBytes,
    status: v.status,
    uploaded_by: v.uploadedBy,
    created_at: v.createdAt.toISOString(),
    uploaded_at: iso(v.uploadedAt),
  };
}

export function documentView(doc: Document, versions?: DocumentVersionData[]): DocumentResource {
  const s = doc.state;
  const current = versions?.find((v) => v.id === s.currentVersionId) ?? null;
  return {
    id: doc.id,
    title: s.title,
    description: s.description,
    document_type: s.documentType,
    status: s.status,
    site_id: s.siteId,
    entity_type: s.entityType,
    entity_id: s.entityId,
    metadata: s.metadata,
    current_version: current ? versionView(current) : null,
    ...(versions ? { versions: versions.map(versionView) } : {}),
    allowed_actions: doc.allowedActions,
    created_by: s.createdBy,
    version: doc.version,
    created_at: s.createdAt.toISOString(),
    updated_at: s.updatedAt.toISOString(),
    archived_at: iso(s.archivedAt),
  };
}

export function profileView(p: ProfileRow, avatarUrl: string | null = null): ProfileResource {
  return {
    id: p.id,
    email: p.email,
    full_name: p.fullName,
    phone: p.phone,
    avatar_path: p.avatarPath,
    avatar_url: avatarUrl,
    locale: p.locale,
    time_zone: p.timeZone,
    preferences: p.preferences,
    status: p.status,
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
  };
}

export function notificationView(n: NotificationRow): NotificationResource {
  return {
    id: n.id,
    organization_id: n.tenantId,
    notification_type: n.notificationType,
    title: n.title,
    body: n.body,
    resource_type: n.resourceType,
    resource_id: n.resourceId,
    read_at: iso(n.readAt),
    created_at: n.createdAt.toISOString(),
  };
}

/** Plant-aware permission check inside command handlers and queries. */
export function authorize(
  principal: Principal | CommandContext,
  permission: string,
  siteId: string | null = null,
): void {
  const p = 'principal' in principal ? principal.principal : principal;
  if (!p.can(permission, siteId)) {
    throw new PermissionDenied(`Missing permission ${permission}`, {
      details: { permission, site_id: siteId },
    });
  }
}
