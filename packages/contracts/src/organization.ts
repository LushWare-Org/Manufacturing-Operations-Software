/**
 * organization-service public contract (Platform Core): REST resources, request
 * bodies, enums and published events. Tenant ≡ organization; site ≡ plant.
 */
import { z } from 'zod';
import { Uuid, page } from './common';

// -- shared value types ------------------------------------------------------------------------

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) => text(max).nullish();

export const CODE_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const Code = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(CODE_REGEX, "1-40 chars: letters, digits, '.', '_', '-'");

export const Email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const Address = z.strictObject({
  address_line_1: optionalText(200),
  address_line_2: optionalText(200),
  city: optionalText(100),
  state_or_province: optionalText(100),
  postal_code: optionalText(20),
  country_code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'ISO 3166-1 alpha-2 code, e.g. LK')
    .nullish(),
});
export type Address = z.infer<typeof Address>;

export const AddressView = z.object({
  address_line_1: z.string().nullable(),
  address_line_2: z.string().nullable(),
  city: z.string().nullable(),
  state_or_province: z.string().nullable(),
  postal_code: z.string().nullable(),
  country_code: z.string().nullable(),
});
export type AddressView = z.infer<typeof AddressView>;

const Settings = z.record(z.string(), z.unknown());

// -- organizations -----------------------------------------------------------------------------

export const TenantStatus = z.enum(['active', 'suspended']);
export type TenantStatus = z.infer<typeof TenantStatus>;
export const OrganizationStatus = TenantStatus;
export type OrganizationStatus = TenantStatus;

export const INDUSTRIES = {
  hvac_mep: 'HVAC / MEP',
  metal_fabrication: 'Metal fabrication',
  machinery_equipment: 'Machinery & equipment',
  electrical_electronics: 'Electrical & electronics',
  automotive: 'Automotive',
  plastics_rubber: 'Plastics & rubber',
  food_beverage: 'Food & beverage',
  chemicals: 'Chemicals',
  pharmaceuticals: 'Pharmaceuticals',
  textiles_apparel: 'Textiles & apparel',
  furniture_wood: 'Furniture & wood',
  construction_materials: 'Construction materials',
  other: 'Other',
} as const;
export const Industry = z.enum(Object.keys(INDUSTRIES) as [keyof typeof INDUSTRIES]);
export type Industry = z.infer<typeof Industry>;

export const COMPANY_SIZES = ['1-10', '11-50', '51-200', '201-500', '501-1000', '1000+'] as const;
export const CompanySize = z.enum(COMPANY_SIZES);
export type CompanySize = z.infer<typeof CompanySize>;

const Currency = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. LKR');

const OrganizationFields = {
  name: text(200).min(1),
  legal_name: optionalText(200),
  industry: Industry.nullish(),
  company_size: CompanySize.nullish(),
  email: Email.nullish(),
  phone: optionalText(40),
  website: z.url().max(300).nullish(),
  tax_registration_number: optionalText(50),
  address: Address.nullish(),
  time_zone: z
    .string()
    .min(1)
    .max(64)
    .meta({ examples: ['Asia/Colombo'] }),
  default_currency: Currency,
};

export const CreateOrganizationBody = z.strictObject({
  code: Code,
  ...OrganizationFields,
  time_zone: OrganizationFields.time_zone.default('UTC'),
  default_currency: Currency.default('USD'),
});
export type CreateOrganizationBody = z.input<typeof CreateOrganizationBody>;

export const UpdateOrganizationBody = z.strictObject({
  name: OrganizationFields.name.optional(),
  legal_name: OrganizationFields.legal_name,
  industry: OrganizationFields.industry,
  company_size: OrganizationFields.company_size,
  email: OrganizationFields.email,
  phone: OrganizationFields.phone,
  website: OrganizationFields.website,
  tax_registration_number: OrganizationFields.tax_registration_number,
  address: Address.optional(),
  time_zone: OrganizationFields.time_zone.optional(),
  default_currency: Currency.optional(),
  settings: Settings.optional(),
  /** A path returned by POST /organizations/{id}/logo/upload-url, or null to remove. */
  logo_path: z.string().max(500).nullish(),
});
export type UpdateOrganizationBody = z.input<typeof UpdateOrganizationBody>;

export const Organization = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  legal_name: z.string().nullable(),
  industry: Industry.nullable(),
  company_size: CompanySize.nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  tax_registration_number: z.string().nullable(),
  logo_path: z.string().nullable(),
  logo_url: z.string().nullable(),
  address: AddressView,
  time_zone: z.string(),
  default_currency: z.string(),
  status: TenantStatus,
  settings: Settings,
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Organization = z.infer<typeof Organization>;

/** An organization in the signed-in user's organization list. */
export const MyOrganization = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  status: TenantStatus,
  membership_status: z.enum(['active', 'suspended']),
  roles: z.array(z.string()),
});
export type MyOrganization = z.infer<typeof MyOrganization>;

/** `GET /me/access`: what the caller may do in the active organization. */
export const AccessGrant = z.object({
  organization_id: Uuid,
  user_id: Uuid,
  member_id: Uuid,
  roles: z.array(z.string()),
  /** Organization-wide permissions ("*" = every permission, current and future). */
  permissions: z.array(z.string()),
  /** Plant-scoped permissions by site id. */
  site_permissions: z.record(z.string(), z.array(z.string())),
});
export type AccessGrant = z.infer<typeof AccessGrant>;

export const UploadTicket = z.object({
  /** Pre-signed URL: PUT the file body here. */
  url: z.string(),
  path: z.string(),
  method: z.literal('PUT'),
  expires_at: z.string(),
});
export type UploadTicket = z.infer<typeof UploadTicket>;

export const ImageUploadBody = z.strictObject({
  mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  size_bytes: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024),
});
export type ImageUploadBody = z.input<typeof ImageUploadBody>;

export const SignedUrl = z.object({ url: z.string(), expires_at: z.string() });
export type SignedUrl = z.infer<typeof SignedUrl>;

// -- profiles ----------------------------------------------------------------------------------

export const ProfileStatus = z.enum(['active', 'deactivated']);
export type ProfileStatus = z.infer<typeof ProfileStatus>;

export const Profile = z.object({
  id: Uuid,
  email: z.string(),
  full_name: z.string(),
  phone: z.string().nullable(),
  avatar_path: z.string().nullable(),
  avatar_url: z.string().nullable(),
  locale: z.string(),
  time_zone: z.string().nullable(),
  preferences: Settings,
  status: ProfileStatus,
  created_at: z.string(),
  updated_at: z.string(),
});
export type Profile = z.infer<typeof Profile>;

export const UpdateProfileBody = z.strictObject({
  full_name: text(200).min(1).optional(),
  phone: optionalText(40),
  locale: z
    .string()
    .regex(/^[a-z]{2}(-[A-Z]{2})?$/, 'e.g. en or en-GB')
    .optional(),
  time_zone: z.string().max(64).nullish(),
  preferences: Settings.optional(),
  avatar_path: z.string().max(500).nullish(),
});
export type UpdateProfileBody = z.input<typeof UpdateProfileBody>;

// -- sites (plants) ----------------------------------------------------------------------------

export const SiteStatus = z.enum(['active', 'inactive']);
export type SiteStatus = z.infer<typeof SiteStatus>;
export const SITE_ACTIONS = ['activate', 'deactivate'] as const;
export type SiteAction = (typeof SITE_ACTIONS)[number];

export const SITE_TYPES = {
  plant: 'Plant / factory',
  warehouse: 'Warehouse',
  office: 'Office',
  other: 'Other',
} as const;
export const SiteType = z.enum(Object.keys(SITE_TYPES) as [keyof typeof SITE_TYPES]);
export type SiteType = z.infer<typeof SiteType>;

export const CreateSiteBody = z.strictObject({
  code: z.string().min(1).max(40),
  name: z.string().min(1).max(200),
  site_type: SiteType.default('plant'),
  time_zone: z
    .string()
    .min(1)
    .max(64)
    .meta({ examples: ['Asia/Colombo'] }),
  description: optionalText(2000),
  email: Email.nullish(),
  phone: optionalText(40),
  address: Address.nullish(),
});
export type CreateSiteBody = z.input<typeof CreateSiteBody>;

export const UpdateSiteBody = z.strictObject({
  name: z.string().min(1).max(200).optional(),
  site_type: SiteType.optional(),
  time_zone: z.string().min(1).max(64).optional(),
  description: optionalText(2000),
  email: Email.nullish(),
  phone: optionalText(40),
  address: Address.optional(),
});
export type UpdateSiteBody = z.input<typeof UpdateSiteBody>;

export const Site = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  site_type: SiteType,
  time_zone: z.string(),
  status: SiteStatus,
  description: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  address: AddressView,
  allowed_actions: z.array(z.enum(SITE_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Site = z.infer<typeof Site>;

// -- departments -------------------------------------------------------------------------------

export const DepartmentStatus = z.enum(['active', 'inactive']);
export type DepartmentStatus = z.infer<typeof DepartmentStatus>;
export const DEPARTMENT_ACTIONS = ['activate', 'deactivate'] as const;
export type DepartmentAction = (typeof DEPARTMENT_ACTIONS)[number];

export const CreateDepartmentBody = z.strictObject({
  code: Code,
  name: text(200).min(1),
  description: optionalText(2000),
  site_id: Uuid.nullish(),
  parent_id: Uuid.nullish(),
});
export type CreateDepartmentBody = z.input<typeof CreateDepartmentBody>;

export const UpdateDepartmentBody = z.strictObject({
  name: text(200).min(1).optional(),
  description: optionalText(2000),
  parent_id: Uuid.nullish(),
});
export type UpdateDepartmentBody = z.input<typeof UpdateDepartmentBody>;

export const Department = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  site_id: Uuid.nullable(),
  parent_id: Uuid.nullable(),
  status: DepartmentStatus,
  allowed_actions: z.array(z.enum(DEPARTMENT_ACTIONS)),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Department = z.infer<typeof Department>;

// -- RBAC --------------------------------------------------------------------------------------

export const Permission = z.object({
  code: z.string(),
  module: z.string(),
  resource: z.string(),
  action: z.string(),
  description: z.string(),
  /** "site" permissions can be granted for one plant. */
  scope: z.enum(['org', 'site']),
});
export type Permission = z.infer<typeof Permission>;

export const ROLE_CODE_REGEX = /^[a-z][a-z0-9_]{1,49}$/;

export const CreateRoleBody = z.strictObject({
  code: z
    .string()
    .trim()
    .toLowerCase()
    .regex(ROLE_CODE_REGEX, '2-50 chars: a-z, 0-9, _ (starts with a letter)'),
  name: text(100).min(1),
  description: optionalText(1000),
  permissions: z.array(z.string().max(100)).max(500).default([]),
});
export type CreateRoleBody = z.input<typeof CreateRoleBody>;

export const UpdateRoleBody = z.strictObject({
  name: text(100).min(1).optional(),
  description: optionalText(1000),
});
export type UpdateRoleBody = z.input<typeof UpdateRoleBody>;

export const SetRolePermissionsBody = z.strictObject({
  permissions: z.array(z.string().max(100)).max(500),
});
export type SetRolePermissionsBody = z.input<typeof SetRolePermissionsBody>;

export const Role = z.object({
  id: Uuid,
  code: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  is_system: z.boolean(),
  all_permissions: z.boolean(),
  permissions: z.array(z.string()),
  member_count: z.number().int(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type Role = z.infer<typeof Role>;

// -- members and invitations -------------------------------------------------------------------

export const MemberStatus = z.enum(['active', 'suspended', 'removed']);
export type MemberStatus = z.infer<typeof MemberStatus>;
export const MEMBER_ACTIONS = ['suspend', 'reactivate', 'remove'] as const;
export type MemberAction = (typeof MEMBER_ACTIONS)[number];

export const RoleAssignment = z.object({
  role_id: Uuid,
  role_code: z.string(),
  role_name: z.string(),
  /** null = organization-wide. */
  site_id: Uuid.nullable(),
});
export type RoleAssignment = z.infer<typeof RoleAssignment>;

export const Member = z.object({
  id: Uuid,
  user_id: Uuid,
  email: z.string(),
  full_name: z.string(),
  status: MemberStatus,
  joined_at: z.string(),
  roles: z.array(RoleAssignment),
  allowed_actions: z.array(z.enum(MEMBER_ACTIONS)),
  version: z.number().int(),
  updated_at: z.string(),
});
export type Member = z.infer<typeof Member>;

export const SetMemberRolesBody = z.strictObject({
  assignments: z.array(z.strictObject({ role_id: Uuid, site_id: Uuid.nullish() })).max(50),
});
export type SetMemberRolesBody = z.input<typeof SetMemberRolesBody>;

export const InvitationStatus = z.enum(['pending', 'accepted', 'declined', 'revoked', 'expired']);
export type InvitationStatus = z.infer<typeof InvitationStatus>;

export const CreateInvitationBody = z.strictObject({
  email: Email,
  role_id: Uuid,
  site_id: Uuid.nullish(),
  message: optionalText(1000),
});
export type CreateInvitationBody = z.input<typeof CreateInvitationBody>;

export const Invitation = z.object({
  id: Uuid,
  organization_id: Uuid,
  organization_name: z.string().nullable(),
  email: z.string(),
  role_id: Uuid,
  role_name: z.string().nullable(),
  site_id: Uuid.nullable(),
  status: InvitationStatus,
  message: z.string().nullable(),
  expires_at: z.string(),
  invited_by: Uuid,
  invited_by_name: z.string().nullable(),
  created_at: z.string(),
  version: z.number().int(),
});
export type Invitation = z.infer<typeof Invitation>;

// -- documents ---------------------------------------------------------------------------------

export const DOCUMENT_TYPES = {
  general: 'General',
  drawing: 'Drawing',
  specification: 'Specification',
  procedure: 'Procedure / SOP',
  manual: 'Manual',
  certificate: 'Certificate',
  report: 'Report',
  contract: 'Contract',
  image: 'Image',
  other: 'Other',
} as const;
export const DocumentType = z.enum(Object.keys(DOCUMENT_TYPES) as [keyof typeof DOCUMENT_TYPES]);
export type DocumentType = z.infer<typeof DocumentType>;

export const DocumentStatus = z.enum(['pending', 'active', 'archived']);
export type DocumentStatus = z.infer<typeof DocumentStatus>;
export const DOCUMENT_ACTIONS = ['archive', 'restore'] as const;
export type DocumentAction = (typeof DOCUMENT_ACTIONS)[number];

export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

/** Upload allow-list (also enforced by the storage bucket). */
export const DOCUMENT_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'text/plain',
  'text/csv',
  'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/dxf',
  'model/step',
  'model/iges',
  'application/octet-stream',
] as const;

export const FileDescriptor = z.strictObject({
  name: z.string().trim().min(1).max(255),
  mime_type: z.string().trim().toLowerCase().max(150),
  size_bytes: z.number().int().positive(),
});
export type FileDescriptor = z.input<typeof FileDescriptor>;

export const ENTITY_TYPE_REGEX = /^[a-z][a-z0-9_]{1,49}$/;

export const CreateDocumentBody = z.strictObject({
  title: text(200).min(1),
  document_type: DocumentType.default('general'),
  description: optionalText(4000),
  site_id: Uuid.nullish(),
  entity_type: z.string().regex(ENTITY_TYPE_REGEX).nullish(),
  entity_id: Uuid.nullish(),
  metadata: Settings.default({}),
  file: FileDescriptor,
});
export type CreateDocumentBody = z.input<typeof CreateDocumentBody>;

export const UpdateDocumentBody = z.strictObject({
  title: text(200).min(1).optional(),
  document_type: DocumentType.optional(),
  description: optionalText(4000),
  metadata: Settings.optional(),
});
export type UpdateDocumentBody = z.input<typeof UpdateDocumentBody>;

export const NewDocumentVersionBody = z.strictObject({ file: FileDescriptor });
export type NewDocumentVersionBody = z.input<typeof NewDocumentVersionBody>;

export const DocumentVersion = z.object({
  id: Uuid,
  version_no: z.number().int(),
  file_name: z.string(),
  original_file_name: z.string(),
  mime_type: z.string(),
  size_bytes: z.number().int(),
  status: z.enum(['pending', 'uploaded']),
  uploaded_by: Uuid,
  created_at: z.string(),
  uploaded_at: z.string().nullable(),
});
export type DocumentVersion = z.infer<typeof DocumentVersion>;

export const Document = z.object({
  id: Uuid,
  title: z.string(),
  description: z.string().nullable(),
  document_type: DocumentType,
  status: DocumentStatus,
  site_id: Uuid.nullable(),
  entity_type: z.string().nullable(),
  entity_id: Uuid.nullable(),
  metadata: Settings,
  current_version: DocumentVersion.nullable(),
  versions: z.array(DocumentVersion).optional(),
  allowed_actions: z.array(z.enum(DOCUMENT_ACTIONS)),
  created_by: Uuid.nullable(),
  version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  archived_at: z.string().nullable(),
});
export type Document = z.infer<typeof Document>;

/** Response of POST /documents and POST /documents/{id}/versions. */
export const DocumentUpload = z.object({
  document: Document,
  version_id: Uuid,
  upload: UploadTicket,
});
export type DocumentUpload = z.infer<typeof DocumentUpload>;

export const DocumentListQuery = z.object({
  site_id: Uuid.optional(),
  document_type: DocumentType.optional(),
  status: DocumentStatus.optional(),
  entity_type: z.string().max(50).optional(),
  entity_id: Uuid.optional(),
  q: z.string().max(100).optional(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type DocumentListQuery = z.input<typeof DocumentListQuery>;

export const DocumentPage = page(Document);

// -- notifications -----------------------------------------------------------------------------

export const Notification = z.object({
  id: Uuid,
  organization_id: Uuid,
  notification_type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  resource_type: z.string().nullable(),
  resource_id: Uuid.nullable(),
  read_at: z.string().nullable(),
  created_at: z.string(),
});
export type Notification = z.infer<typeof Notification>;

export const NotificationPage = z.object({
  items: z.array(Notification),
  next_cursor: z.string().nullable(),
  unread_count: z.number().int(),
});
export type NotificationPage = z.infer<typeof NotificationPage>;

// -- async contract (docs/09 §9.8) ------------------------------------------------------------

export const ORGANIZATION_EVENTS = {
  TENANT_CREATED: 'mom.organization.tenant.created.v1',
  TENANT_UPDATED: 'mom.organization.tenant.updated.v1',
  TENANT_STATE: 'mom.organization.tenant.state.v1',
  SITE_CREATED: 'mom.organization.site.created.v1',
  SITE_UPDATED: 'mom.organization.site.updated.v1',
  SITE_STATUS_CHANGED: 'mom.organization.site.status_changed.v1',
  SITE_STATE: 'mom.organization.site.state.v1',
  DEPARTMENT_STATE: 'mom.organization.department.state.v1',
  /** Full access snapshot of one member (workflow resolves approvers by role and plant). */
  MEMBER_ACCESS_CHANGED: 'mom.organization.member.access_changed.v1',
} as const;

export const ORGANIZATION_TOPICS = {
  TENANT_EVENTS: 'mom.organization.tenant.events.v1',
  TENANT_STATE: 'mom.organization.tenant.state.v1',
  SITE_EVENTS: 'mom.organization.site.events.v1',
  SITE_STATE: 'mom.organization.site.state.v1',
  DEPARTMENT_EVENTS: 'mom.organization.department.events.v1',
  DEPARTMENT_STATE: 'mom.organization.department.state.v1',
  MEMBER_EVENTS: 'mom.organization.member.events.v1',
  ROLE_EVENTS: 'mom.organization.role.events.v1',
  INVITATION_EVENTS: 'mom.organization.invitation.events.v1',
  DOCUMENT_EVENTS: 'mom.organization.document.events.v1',
} as const;

/** `data` of mom.organization.site.state.v1 (compacted; key = site id). */
export const SiteStateData = z.object({
  site_id: Uuid,
  code: z.string(),
  name: z.string(),
  time_zone: z.string(),
  status: SiteStatus,
  site_type: SiteType.optional(),
});
export type SiteStateData = z.infer<typeof SiteStateData>;

/** `data` of mom.organization.department.state.v1 (compacted; key = department id). */
export const DepartmentStateData = z.object({
  department_id: Uuid,
  code: z.string(),
  name: z.string(),
  site_id: Uuid.nullable(),
  parent_id: Uuid.nullable(),
  status: z.string(),
});
export type DepartmentStateData = z.infer<typeof DepartmentStateData>;

/** `data` of mom.organization.member.access_changed.v1 (key = member id): the whole snapshot. */
export const MemberAccessChangedData = z.object({
  member_id: Uuid,
  user_id: Uuid,
  email: z.string().nullable(),
  full_name: z.string().nullable(),
  status: z.string(),
  assignments: z.array(
    z.object({
      role_id: Uuid,
      role_code: z.string(),
      role_name: z.string(),
      site_id: Uuid.nullable(),
    }),
  ),
});
export type MemberAccessChangedData = z.infer<typeof MemberAccessChangedData>;
