/**
 * Platform core server state: the signed-in user, organizations, departments,
 * members, invitations, roles, documents, audit and notifications. Query keys
 * include the organization so switching organizations never mixes data.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  AuditRecord,
  Department,
  Document,
  DocumentPage,
  DocumentUpload,
  Invitation,
  Member,
  MyOrganization,
  NotificationPage,
  Organization,
  Permission,
  Profile,
  Role,
  SignedUrl,
  Site,
  UploadTicket,
  page,
  type CreateDepartmentBody,
  type CreateDocumentBody,
  type CreateInvitationBody,
  type CreateOrganizationBody,
  type CreateRoleBody,
  type DepartmentAction,
  type DocumentAction,
  type DocumentType,
  type UpdateDepartmentBody,
  type UpdateDocumentBody,
  type UpdateOrganizationBody,
  type UpdateProfileBody,
  type UpdateSiteBody,
} from '@mom/contracts';
import { api } from './client';
import { useSession } from './session';

const useOrg = () => useSession().organizationId;

/** Invalidate everything of the active organization after a change. */
function useInvalidate() {
  const client = useQueryClient();
  return (...keys: string[]) =>
    Promise.all(keys.map((k) => client.invalidateQueries({ queryKey: [k] })));
}

// -- me ----------------------------------------------------------------------------------------

export function useProfile() {
  const { user } = useSession();
  return useQuery({
    queryKey: ['me', user?.email],
    queryFn: () => api('/api/v1/me', { schema: Profile, scope: 'user' }),
    enabled: Boolean(user),
  });
}

export function useUpdateProfile() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: UpdateProfileBody) =>
      api('/api/v1/me', { method: 'PATCH', body, schema: Profile, scope: 'user', command: true }),
    onSuccess: () => invalidate('me', 'members'),
  });
}

export function useMyOrganizations() {
  const { user } = useSession();
  return useQuery({
    queryKey: ['my-organizations', user?.email],
    queryFn: () =>
      api('/api/v1/me/organizations', { schema: z.array(MyOrganization), scope: 'user' }),
    enabled: Boolean(user),
  });
}

export function useMyInvitations() {
  const { user } = useSession();
  return useQuery({
    queryKey: ['my-invitations', user?.email],
    queryFn: () => api('/api/v1/me/invitations', { schema: z.array(Invitation), scope: 'user' }),
    enabled: Boolean(user),
  });
}

export function useRespondToInvitation() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { id: string; answer: 'accept' | 'decline' }) =>
      api(`/api/v1/me/invitations/${input.id}/${input.answer}`, {
        method: 'POST',
        schema: z.object({ organization_id: z.string(), status: z.string() }),
        scope: 'user',
        command: true,
      }),
    onSuccess: () => invalidate('my-invitations', 'my-organizations'),
  });
}

export function useCreateOrganization() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: CreateOrganizationBody) =>
      api('/api/v1/organizations', {
        method: 'POST',
        body,
        schema: Organization,
        scope: 'user',
        command: true,
      }),
    onSuccess: () => invalidate('my-organizations'),
  });
}

export function useNotifications(unreadOnly = false) {
  const { user } = useSession();
  return useQuery({
    queryKey: ['notifications', user?.email, unreadOnly],
    queryFn: () =>
      api(`/api/v1/me/notifications?limit=50${unreadOnly ? '&unread=true' : ''}`, {
        schema: NotificationPage,
        scope: 'user',
      }),
    enabled: Boolean(user),
    refetchInterval: 60_000,
  });
}

export function useMarkNotificationsRead() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (id?: string) =>
      api(id ? `/api/v1/me/notifications/${id}/read` : '/api/v1/me/notifications/read', {
        method: 'POST',
        schema: z.object({ updated: z.number() }),
        scope: 'user',
      }),
    onSuccess: () => invalidate('notifications'),
  });
}

/**
 * PUT a file to a signed upload URL (Supabase Storage). Uses XMLHttpRequest
 * because fetch cannot report upload progress; `onProgress` gets 0–100.
 */
export function uploadFile(
  ticket: UploadTicket,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', ticket.url);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(Math.round((event.loaded / event.total) * 100));
      }
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed (HTTP ${xhr.status})`));
    xhr.onerror = () => reject(new Error('Upload failed (network error)'));
    xhr.onabort = () => reject(new Error('Upload cancelled'));
    xhr.send(file);
  });
}

export function useImageUpload(target: 'avatar' | 'logo') {
  const org = useOrg();
  return useMutation({
    mutationFn: async (file: File) => {
      const body = { mime_type: file.type, size_bytes: file.size };
      const ticket =
        target === 'avatar'
          ? await api('/api/v1/me/avatar/upload-url', {
              method: 'POST',
              body,
              schema: UploadTicket,
              scope: 'user',
            })
          : await api(`/api/v1/organizations/${org}/logo/upload-url`, {
              method: 'POST',
              body,
              schema: UploadTicket,
            });
      await uploadFile(ticket, file);
      return ticket.path;
    },
  });
}

// -- organization ------------------------------------------------------------------------------

export function useOrganization() {
  const org = useOrg();
  return useQuery({
    queryKey: ['organization', org],
    queryFn: () => api(`/api/v1/organizations/${org}`, { schema: Organization }),
    enabled: Boolean(org),
  });
}

export function useUpdateOrganization() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { organization: Organization; changes: UpdateOrganizationBody }) =>
      api(`/api/v1/organizations/${input.organization.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Organization,
        command: true,
        version: input.organization.version,
      }),
    onSuccess: () => invalidate('organization', 'my-organizations'),
  });
}

export function useUpdateSite() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { site: Site; changes: UpdateSiteBody }) =>
      api(`/api/v1/sites/${input.site.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Site,
        command: true,
        version: input.site.version,
      }),
    onSuccess: () => invalidate('sites'),
  });
}

// -- departments -------------------------------------------------------------------------------

export function useDepartments() {
  const org = useOrg();
  return useQuery({
    queryKey: ['departments', org],
    queryFn: () => api('/api/v1/departments', { schema: z.array(Department) }),
    enabled: Boolean(org),
  });
}

export function useCreateDepartment() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: CreateDepartmentBody) =>
      api('/api/v1/departments', { method: 'POST', body, schema: Department, command: true }),
    onSuccess: () => invalidate('departments'),
  });
}

export function useUpdateDepartment() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { department: Department; changes: UpdateDepartmentBody }) =>
      api(`/api/v1/departments/${input.department.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Department,
        command: true,
        version: input.department.version,
      }),
    onSuccess: () => invalidate('departments'),
  });
}

export function useDepartmentAction() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { department: Department; action: DepartmentAction; reason?: string }) =>
      api(`/api/v1/departments/${input.department.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Department,
        command: true,
        version: input.department.version,
      }),
    onSuccess: () => invalidate('departments'),
  });
}

// -- members, invitations, roles ---------------------------------------------------------------

export function useMembers() {
  const org = useOrg();
  return useQuery({
    queryKey: ['members', org],
    queryFn: () => api('/api/v1/members', { schema: z.array(Member) }),
    enabled: Boolean(org),
  });
}

export function useSetMemberRoles() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: {
      member: Member;
      assignments: { role_id: string; site_id: string | null }[];
    }) =>
      api(`/api/v1/members/${input.member.id}/roles`, {
        method: 'PUT',
        body: { assignments: input.assignments },
        schema: Member,
        command: true,
        version: input.member.version,
      }),
    onSuccess: () => invalidate('members', 'roles', 'access'),
  });
}

export function useMemberAction() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: {
      member: Member;
      action: 'suspend' | 'reactivate' | 'remove';
      reason?: string;
    }) =>
      api(`/api/v1/members/${input.member.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: z.object({ id: z.string(), status: z.string() }).loose(),
        command: true,
        version: input.member.version,
      }),
    onSuccess: () => invalidate('members', 'roles'),
  });
}

export function useInvitations() {
  const org = useOrg();
  return useQuery({
    queryKey: ['invitations', org],
    queryFn: () => api('/api/v1/invitations', { schema: z.array(Invitation) }),
    enabled: Boolean(org),
  });
}

export function useCreateInvitation() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: CreateInvitationBody) =>
      api('/api/v1/invitations', { method: 'POST', body, schema: Invitation, command: true }),
    onSuccess: () => invalidate('invitations'),
  });
}

export function useRevokeInvitation() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (id: string) =>
      api(`/api/v1/invitations/${id}/revoke`, {
        method: 'POST',
        body: {},
        schema: Invitation,
        command: true,
      }),
    onSuccess: () => invalidate('invitations'),
  });
}

export function useRoles(enabled = true) {
  const org = useOrg();
  return useQuery({
    queryKey: ['roles', org],
    queryFn: () => api('/api/v1/roles', { schema: z.array(Role) }),
    enabled: Boolean(org) && enabled,
  });
}

export function usePermissions() {
  const org = useOrg();
  return useQuery({
    queryKey: ['permissions', org],
    queryFn: () => api('/api/v1/permissions', { schema: z.array(Permission) }),
    enabled: Boolean(org),
    staleTime: 10 * 60_000,
  });
}

export function useCreateRole() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: CreateRoleBody) =>
      api('/api/v1/roles', { method: 'POST', body, schema: Role, command: true }),
    onSuccess: () => invalidate('roles'),
  });
}

export function useSaveRole() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: async (input: {
      role: Role;
      name: string;
      description: string | null;
      permissions: string[];
    }) => {
      let role = input.role;
      if (role.name !== input.name || role.description !== input.description) {
        role = await api(`/api/v1/roles/${role.id}`, {
          method: 'PATCH',
          body: { name: input.name, description: input.description },
          schema: Role,
          command: true,
          version: role.version,
        });
      }
      const current = [...role.permissions].sort().join();
      if (current !== [...input.permissions].sort().join()) {
        role = await api(`/api/v1/roles/${role.id}/permissions`, {
          method: 'PUT',
          body: { permissions: input.permissions },
          schema: Role,
          command: true,
          version: role.version,
        });
      }
      return role;
    },
    onSuccess: () => invalidate('roles', 'access'),
  });
}

export function useDeleteRole() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (role: Role) =>
      api(`/api/v1/roles/${role.id}`, {
        method: 'DELETE',
        schema: z.object({ id: z.string(), deleted: z.boolean() }),
        command: true,
        version: role.version,
      }),
    onSuccess: () => invalidate('roles'),
  });
}

// -- documents ---------------------------------------------------------------------------------

export interface DocumentFilters {
  q?: string;
  documentType?: DocumentType | null;
  siteId?: string | null;
  status?: Document['status'] | null;
  /** Documents attached to one record, e.g. `machine` + its id. */
  entityType?: string | null;
  entityId?: string | null;
}

export function useDocuments(filters: DocumentFilters) {
  const org = useOrg();
  return useInfiniteQuery({
    queryKey: ['documents', org, filters],
    enabled: Boolean(org),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (filters.q?.trim()) params.set('q', filters.q.trim());
      if (filters.documentType) params.set('document_type', filters.documentType);
      if (filters.siteId) params.set('site_id', filters.siteId);
      if (filters.status) params.set('status', filters.status);
      if (filters.entityType) params.set('entity_type', filters.entityType);
      if (filters.entityId) params.set('entity_id', filters.entityId);
      if (pageParam) params.set('cursor', pageParam);
      return api(`/api/v1/documents?${params}`, { schema: DocumentPage });
    },
    getNextPageParam: (last) => last.next_cursor,
  });
}

export function useDocument(id: string | null) {
  const org = useOrg();
  return useQuery({
    queryKey: ['document', org, id],
    queryFn: () => api(`/api/v1/documents/${id}`, { schema: Document }),
    enabled: Boolean(org && id),
  });
}

/** Register → PUT the bytes to the signed URL → complete. */
export function useUploadDocument() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: async (input: {
      file: File;
      documentId?: string;
      metadata?: Omit<CreateDocumentBody, 'file'>;
      onProgress?: (percent: number) => void;
    }) => {
      const file = {
        name: input.file.name,
        mime_type: input.file.type || 'application/octet-stream',
        size_bytes: input.file.size,
      };
      const registered = input.documentId
        ? await api(`/api/v1/documents/${input.documentId}/versions`, {
            method: 'POST',
            body: { file },
            schema: DocumentUpload,
            command: true,
          })
        : await api('/api/v1/documents', {
            method: 'POST',
            body: { ...input.metadata, file },
            schema: DocumentUpload,
            command: true,
          });
      await uploadFile(registered.upload, input.file, input.onProgress);
      return api(
        `/api/v1/documents/${registered.document.id}/versions/${registered.version_id}/complete`,
        { method: 'POST', schema: Document, command: true },
      );
    },
    onSuccess: () => invalidate('documents', 'document'),
  });
}

export function useUpdateDocument() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { document: Document; changes: UpdateDocumentBody }) =>
      api(`/api/v1/documents/${input.document.id}`, {
        method: 'PATCH',
        body: input.changes,
        schema: Document,
        command: true,
        version: input.document.version,
      }),
    onSuccess: () => invalidate('documents', 'document'),
  });
}

export function useDocumentAction() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (input: { document: Document; action: DocumentAction; reason?: string }) =>
      api(`/api/v1/documents/${input.document.id}/${input.action}`, {
        method: 'POST',
        body: { reason: input.reason || null },
        schema: Document,
        command: true,
        version: input.document.version,
      }),
    onSuccess: () => invalidate('documents', 'document'),
  });
}

export async function downloadDocument(document: Document, versionId?: string): Promise<void> {
  const query = versionId ? `?version_id=${versionId}` : '';
  const link = await api(`/api/v1/documents/${document.id}/download${query}`, {
    schema: SignedUrl,
  });
  window.open(link.url, '_blank', 'noopener');
}

// -- audit -------------------------------------------------------------------------------------

export interface AuditFilters {
  resourceType?: string | null;
  actorId?: string | null;
  status?: string | null;
}

export function useAudit(filters: AuditFilters) {
  const org = useOrg();
  return useInfiniteQuery({
    queryKey: ['audit', org, filters],
    enabled: Boolean(org),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (filters.resourceType) params.set('resource_type', filters.resourceType);
      if (filters.actorId) params.set('actor_id', filters.actorId);
      if (filters.status) params.set('status', filters.status);
      if (pageParam) params.set('cursor', pageParam);
      return api(`/api/v1/organization/audit?${params}`, { schema: page(AuditRecord) });
    },
    getNextPageParam: (last) => last.next_cursor,
  });
}
