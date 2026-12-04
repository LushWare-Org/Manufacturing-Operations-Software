/** File rules for uploads: allow-list, size limits, safe names and server-built paths. */
import { DOCUMENT_MIME_TYPES, MAX_DOCUMENT_BYTES, type FileDescriptor } from '@mom/contracts';
import { ValidationFailed, uuid7 } from '@mom/kernel';

const ALLOWED = new Set<string>(DOCUMENT_MIME_TYPES);

export const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/** Keep letters, digits, dot, dash and underscore; never trust client names in paths. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base
    .normalize('NFKD')
    .replace(/[^\w.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(-120);
  return cleaned || 'file';
}

export function checkDocumentFile(file: Required<FileDescriptor>): void {
  if (!ALLOWED.has(file.mime_type)) {
    throw new ValidationFailed(`Files of type ${file.mime_type} are not allowed`, {
      code: 'UNSUPPORTED_FILE_TYPE',
      violations: [
        {
          field: 'file.mime_type',
          message: 'Unsupported file type',
          code: 'UNSUPPORTED_FILE_TYPE',
        },
      ],
    });
  }
  if (file.size_bytes > MAX_DOCUMENT_BYTES) {
    throw new ValidationFailed('The file is larger than 50 MB', {
      code: 'FILE_TOO_LARGE',
      violations: [{ field: 'file.size_bytes', message: 'At most 50 MB', code: 'FILE_TOO_LARGE' }],
    });
  }
}

export const paths = {
  documentVersion: (tenantId: string, documentId: string, versionNo: number, fileName: string) =>
    `${tenantId}/documents/${documentId}/v${versionNo}/${fileName}`,
  organizationLogo: (tenantId: string, mime: string) =>
    `${tenantId}/org/logo-${uuid7()}.${IMAGE_EXTENSIONS[mime] ?? 'img'}`,
  avatar: (userId: string, mime: string) =>
    `users/${userId}/avatar-${uuid7()}.${IMAGE_EXTENSIONS[mime] ?? 'img'}`,
  isOrganizationLogo: (tenantId: string, path: string) =>
    new RegExp(`^${tenantId}/org/logo-[0-9a-f-]{36}\\.(png|jpg|webp)$`).test(path),
  isAvatar: (userId: string, path: string) =>
    new RegExp(`^users/${userId}/avatar-[0-9a-f-]{36}\\.(png|jpg|webp)$`).test(path),
};
