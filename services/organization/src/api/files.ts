/** Injection tokens and helpers shared by the controllers that deal with files. */
import { Inject } from '@nestjs/common';
import type { UploadTicket } from '@mom/contracts';
import type { CommandDeps } from '../application/organizations';
import type { FileStorage } from '../infrastructure/storage';

export const FILES = Symbol('organization.files');
export const AUTH_ADMIN = Symbol('organization.auth-admin');

export interface FilesConfig extends CommandDeps {
  /** Where invitation emails send people (the web app). */
  publicWebUrl: string;
}

export const InjectFiles = () => Inject(FILES);
export const InjectAuthAdmin = () => Inject(AUTH_ADMIN);

/** Download URLs are short-lived: they are fetched right before use. */
export const DOWNLOAD_TTL_SECONDS = 60;
/** Image URLs embedded in pages (logos, avatars) live a little longer. */
export const IMAGE_TTL_SECONDS = 3600;

export async function uploadTicket(
  storage: FileStorage,
  bucket: string,
  path: string,
): Promise<UploadTicket> {
  const { url, expiresAt } = await storage.createUploadUrl(bucket, path);
  return { url, path, method: 'PUT', expires_at: expiresAt.toISOString() };
}

/** Signed URL for an image, or null when there is none or storage is off. */
export async function imageUrl(files: FilesConfig, path: string | null): Promise<string | null> {
  if (!path || !files.storage.configured) return null;
  try {
    const { url } = await files.storage.createDownloadUrl(files.buckets.images, path, {
      expiresInSeconds: IMAGE_TTL_SECONDS,
    });
    return url;
  } catch {
    return null;
  }
}
