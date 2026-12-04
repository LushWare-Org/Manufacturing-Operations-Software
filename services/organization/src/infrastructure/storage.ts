/**
 * Object storage port + Supabase Storage adapter.
 *
 * Buckets are private. The browser never gets the service-role key: it receives
 * short-lived signed URLs, issued only after the service has checked
 * permissions. Paths are built by the server (domain/files.ts), never taken
 * from clients.
 */
import { DomainError } from '@mom/kernel';

export class ServiceUnavailable extends DomainError {
  static override readonly code: string = 'SERVICE_UNAVAILABLE';
  static override readonly status = 503;
}

export interface StoredObject {
  size: number;
  mimeType: string | null;
}

export interface FileStorage {
  readonly configured: boolean;
  /** Signed URL the client PUTs the file to (one object, no overwrite). */
  createUploadUrl(bucket: string, path: string): Promise<{ url: string; expiresAt: Date }>;
  /** Short-lived download URL. */
  createDownloadUrl(
    bucket: string,
    path: string,
    options: { expiresInSeconds: number; downloadName?: string },
  ): Promise<{ url: string; expiresAt: Date }>;
  stat(bucket: string, path: string): Promise<StoredObject | null>;
}

/** Signed upload URLs from Supabase are valid for 2 hours. */
const UPLOAD_TTL_MS = 2 * 3600 * 1000;

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

export class SupabaseStorage implements FileStorage {
  readonly configured = true;
  private readonly base: string;

  constructor(
    url: string,
    private readonly serviceRoleKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = `${url.replace(/\/$/, '')}/storage/v1`;
  }

  private headers(): Record<string, string> {
    return {
      apikey: this.serviceRoleKey,
      authorization: `Bearer ${this.serviceRoleKey}`,
      'content-type': 'application/json',
    };
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    const response = await this.fetchImpl(`${this.base}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init.headers as Record<string, string>) },
      signal: AbortSignal.timeout(5000),
    });
    return response;
  }

  async createUploadUrl(bucket: string, path: string) {
    const response = await this.call(`/object/upload/sign/${bucket}/${encodePath(path)}`, {
      method: 'POST',
      body: '{}',
    });
    if (!response.ok)
      throw new ServiceUnavailable(`Storage refused the upload URL (${response.status})`);
    const body = (await response.json()) as { url?: string };
    if (!body.url) throw new ServiceUnavailable('Storage returned no upload URL');
    return { url: `${this.base}${body.url}`, expiresAt: new Date(Date.now() + UPLOAD_TTL_MS) };
  }

  async createDownloadUrl(
    bucket: string,
    path: string,
    options: { expiresInSeconds: number; downloadName?: string },
  ) {
    const response = await this.call(`/object/sign/${bucket}/${encodePath(path)}`, {
      method: 'POST',
      body: JSON.stringify({ expiresIn: options.expiresInSeconds }),
    });
    if (!response.ok)
      throw new ServiceUnavailable(`Storage refused the download URL (${response.status})`);
    const body = (await response.json()) as { signedURL?: string; signedUrl?: string };
    const signed = body.signedURL ?? body.signedUrl;
    if (!signed) throw new ServiceUnavailable('Storage returned no download URL');
    const download = options.downloadName
      ? `&download=${encodeURIComponent(options.downloadName)}`
      : '';
    return {
      url: `${this.base}${signed}${download}`,
      expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000),
    };
  }

  async stat(bucket: string, path: string): Promise<StoredObject | null> {
    const response = await this.call(`/object/${bucket}/${encodePath(path)}`, { method: 'HEAD' });
    if (response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new ServiceUnavailable(`Storage lookup failed (${response.status})`);
    return {
      size: Number(response.headers.get('content-length') ?? 0),
      mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() ?? null,
    };
  }
}

/** Storage is not configured: every file operation answers 503. */
export class UnconfiguredStorage implements FileStorage {
  readonly configured = false;
  private fail(): never {
    throw new ServiceUnavailable(
      'File storage is not configured (set MOM_SUPABASE_URL and MOM_SUPABASE_SERVICE_ROLE_KEY)',
      { code: 'STORAGE_NOT_CONFIGURED' },
    );
  }
  async createUploadUrl(): Promise<never> {
    return this.fail();
  }
  async createDownloadUrl(): Promise<never> {
    return this.fail();
  }
  async stat(): Promise<never> {
    return this.fail();
  }
}

/** In-memory storage for tests: "uploads" are registered with `put`. */
export class InMemoryStorage implements FileStorage {
  readonly configured = true;
  readonly objects = new Map<string, StoredObject>();

  put(bucket: string, path: string, object: StoredObject): void {
    this.objects.set(`${bucket}/${path}`, object);
  }

  async createUploadUrl(bucket: string, path: string) {
    return {
      url: `memory://${bucket}/${path}?token=upload`,
      expiresAt: new Date(Date.now() + UPLOAD_TTL_MS),
    };
  }

  async createDownloadUrl(bucket: string, path: string, options: { expiresInSeconds: number }) {
    return {
      url: `memory://${bucket}/${path}?token=download`,
      expiresAt: new Date(Date.now() + options.expiresInSeconds * 1000),
    };
  }

  async stat(bucket: string, path: string) {
    return this.objects.get(`${bucket}/${path}`) ?? null;
  }
}

/** Supabase Auth admin: sends Supabase's own invitation email to new users. */
export interface AuthAdmin {
  /** Best effort: false when the user already exists or the call failed. */
  inviteUser(email: string, redirectTo: string): Promise<boolean>;
}

export class SupabaseAuthAdmin implements AuthAdmin {
  constructor(
    private readonly url: string,
    private readonly serviceRoleKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async inviteUser(email: string, redirectTo: string): Promise<boolean> {
    try {
      const response = await this.fetchImpl(
        `${this.url.replace(/\/$/, '')}/auth/v1/invite?redirect_to=${encodeURIComponent(redirectTo)}`,
        {
          method: 'POST',
          headers: {
            apikey: this.serviceRoleKey,
            authorization: `Bearer ${this.serviceRoleKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ email }),
          signal: AbortSignal.timeout(5000),
        },
      );
      return response.ok;
    } catch {
      return false;
    }
  }
}

export const noAuthAdmin: AuthAdmin = { inviteUser: async () => false };
