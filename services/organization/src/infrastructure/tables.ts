/**
 * Drizzle model of the organization schema. Must match the migrations exactly
 * (column set, types, nullability): the schema drift test enforces it.
 */
import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import type {
  DepartmentStatus,
  DocumentStatus,
  InvitationStatus,
  MemberStatus,
  ProfileStatus,
  SiteStatus,
  SiteType,
  TenantStatus,
} from '@mom/contracts';

export const SCHEMA = 'organization';
const organization = pgSchema(SCHEMA);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
type Json = Record<string, unknown>;

const addressColumns = () => ({
  addressLine1: varchar('address_line_1', { length: 200 }),
  addressLine2: varchar('address_line_2', { length: 200 }),
  city: varchar('city', { length: 100 }),
  stateOrProvince: varchar('state_or_province', { length: 100 }),
  postalCode: varchar('postal_code', { length: 20 }),
  countryCode: varchar('country_code', { length: 2 }),
});

const authorship = () => ({
  createdBy: uuid('created_by'),
  updatedBy: uuid('updated_by'),
});

export const tenantTable = organization.table('tenant', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  code: varchar('code', { length: 40 }).notNull().unique('uq_tenant_code'),
  name: varchar('name', { length: 200 }).notNull(),
  status: varchar('status', { length: 20 }).$type<TenantStatus>().notNull(),
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  legalName: varchar('legal_name', { length: 200 }),
  industry: varchar('industry', { length: 40 }),
  companySize: varchar('company_size', { length: 20 }),
  email: varchar('email', { length: 254 }),
  phone: varchar('phone', { length: 40 }),
  website: varchar('website', { length: 300 }),
  taxRegistrationNumber: varchar('tax_registration_number', { length: 50 }),
  logoPath: varchar('logo_path', { length: 500 }),
  ...addressColumns(),
  timeZone: varchar('time_zone', { length: 64 }).notNull().default('UTC'),
  defaultCurrency: varchar('default_currency', { length: 3 }).notNull().default('USD'),
  settings: jsonb('settings').$type<Json>().notNull().default({}),
  updatedAt: ts('updated_at').notNull(),
  ...authorship(),
});

export const siteTable = organization.table(
  'site',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    code: varchar('code', { length: 40 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    timeZone: varchar('time_zone', { length: 64 }).notNull(),
    status: varchar('status', { length: 20 }).$type<SiteStatus>().notNull(),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    siteType: varchar('site_type', { length: 20 }).$type<SiteType>().notNull().default('plant'),
    description: text('description'),
    email: varchar('email', { length: 254 }),
    phone: varchar('phone', { length: 40 }),
    ...addressColumns(),
    ...authorship(),
  },
  (t) => [
    unique('uq_site_tenant_id_code').on(t.tenantId, t.code),
    unique('uq_site_tenant_id_id').on(t.tenantId, t.id),
  ],
);

export const profileTable = organization.table('profile', {
  id: uuid('id').primaryKey(),
  email: varchar('email', { length: 254 }).notNull(),
  fullName: varchar('full_name', { length: 200 }).notNull().default(''),
  phone: varchar('phone', { length: 40 }),
  avatarPath: varchar('avatar_path', { length: 500 }),
  locale: varchar('locale', { length: 10 }).notNull().default('en'),
  timeZone: varchar('time_zone', { length: 64 }),
  preferences: jsonb('preferences').$type<Json>().notNull().default({}),
  status: varchar('status', { length: 20 }).$type<ProfileStatus>().notNull().default('active'),
  lastSeenAt: ts('last_seen_at'),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

export const memberTable = organization.table(
  'member',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    status: varchar('status', { length: 20 }).$type<MemberStatus>().notNull(),
    joinedAt: ts('joined_at').notNull(),
    invitedBy: uuid('invited_by'),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    ...authorship(),
  },
  (t) => [
    unique('uq_member_tenant_id_user_id').on(t.tenantId, t.userId),
    unique('uq_member_tenant_id_id').on(t.tenantId, t.id),
  ],
);

export const permissionTable = organization.table('permission', {
  code: varchar('code', { length: 100 }).primaryKey(),
  module: varchar('module', { length: 50 }).notNull(),
  resource: varchar('resource', { length: 50 }).notNull(),
  action: varchar('action', { length: 50 }).notNull(),
  description: varchar('description', { length: 300 }).notNull(),
  scope: varchar('scope', { length: 10 }).$type<'org' | 'site'>().notNull(),
});

export const roleTable = organization.table(
  'role',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    code: varchar('code', { length: 50 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    description: text('description'),
    isSystem: boolean('is_system').notNull().default(false),
    allPermissions: boolean('all_permissions').notNull().default(false),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    ...authorship(),
  },
  (t) => [
    unique('uq_role_tenant_id_code').on(t.tenantId, t.code),
    unique('uq_role_tenant_id_id').on(t.tenantId, t.id),
  ],
);

export const rolePermissionTable = organization.table(
  'role_permission',
  {
    tenantId: uuid('tenant_id').notNull(),
    roleId: uuid('role_id').notNull(),
    permissionCode: varchar('permission_code', { length: 100 }).notNull(),
  },
  (t) => [primaryKey({ name: 'pk_role_permission', columns: [t.roleId, t.permissionCode] })],
);

export const memberRoleTable = organization.table('member_role', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  memberId: uuid('member_id').notNull(),
  roleId: uuid('role_id').notNull(),
  siteId: uuid('site_id'),
  assignedAt: ts('assigned_at').notNull(),
  assignedBy: uuid('assigned_by'),
});

export const invitationTable = organization.table('invitation', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  email: varchar('email', { length: 254 }).notNull(),
  roleId: uuid('role_id').notNull(),
  siteId: uuid('site_id'),
  status: varchar('status', { length: 20 }).$type<InvitationStatus>().notNull(),
  message: text('message'),
  expiresAt: ts('expires_at').notNull(),
  invitedBy: uuid('invited_by').notNull(),
  respondedAt: ts('responded_at'),
  respondedBy: uuid('responded_by'),
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
});

export const departmentTable = organization.table(
  'department',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    siteId: uuid('site_id'),
    parentId: uuid('parent_id'),
    code: varchar('code', { length: 40 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    status: varchar('status', { length: 20 }).$type<DepartmentStatus>().notNull(),
    version: integer('version').notNull(),
    createdAt: ts('created_at').notNull(),
    updatedAt: ts('updated_at').notNull(),
    ...authorship(),
  },
  (t) => [
    unique('uq_department_tenant_id_code').on(t.tenantId, t.code),
    unique('uq_department_tenant_id_id').on(t.tenantId, t.id),
  ],
);

export const documentTable = organization.table('document', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  siteId: uuid('site_id'),
  title: varchar('title', { length: 200 }).notNull(),
  description: text('description'),
  documentType: varchar('document_type', { length: 40 }).notNull(),
  status: varchar('status', { length: 20 }).$type<DocumentStatus>().notNull(),
  currentVersionId: uuid('current_version_id'),
  currentVersionNo: integer('current_version_no').notNull().default(0),
  entityType: varchar('entity_type', { length: 50 }),
  entityId: uuid('entity_id'),
  metadata: jsonb('metadata').$type<Json>().notNull().default({}),
  archivedAt: ts('archived_at'),
  archivedBy: uuid('archived_by'),
  version: integer('version').notNull(),
  createdAt: ts('created_at').notNull(),
  updatedAt: ts('updated_at').notNull(),
  ...authorship(),
});

export const documentVersionTable = organization.table('document_version', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  documentId: uuid('document_id').notNull(),
  versionNo: integer('version_no').notNull(),
  fileName: varchar('file_name', { length: 255 }).notNull(),
  originalFileName: varchar('original_file_name', { length: 255 }).notNull(),
  storageBucket: varchar('storage_bucket', { length: 100 }).notNull(),
  storagePath: varchar('storage_path', { length: 500 }).notNull(),
  mimeType: varchar('mime_type', { length: 150 }).notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  status: varchar('status', { length: 20 }).$type<'pending' | 'uploaded'>().notNull(),
  uploadedBy: uuid('uploaded_by').notNull(),
  createdAt: ts('created_at').notNull(),
  uploadedAt: ts('uploaded_at'),
});

export const notificationTable = organization.table('notification', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  recipientUserId: uuid('recipient_user_id').notNull(),
  notificationType: varchar('notification_type', { length: 50 }).notNull(),
  title: varchar('title', { length: 200 }).notNull(),
  body: text('body'),
  resourceType: varchar('resource_type', { length: 100 }),
  resourceId: uuid('resource_id'),
  readAt: ts('read_at'),
  createdAt: ts('created_at').notNull(),
});

export const ORGANIZATION_TABLES = [
  tenantTable,
  siteTable,
  profileTable,
  memberTable,
  permissionTable,
  roleTable,
  rolePermissionTable,
  memberRoleTable,
  invitationTable,
  departmentTable,
  documentTable,
  documentVersionTable,
  notificationTable,
];
