/**
 * Attendance ingestion boundary (plan §5.3): `X-Api-Key: <integration id>.<secret>` plus
 * `X-Organization-Id`. The key authenticates one integration of one plant; the batch then runs
 * through the command bus as an integration principal holding only `workforce.attendance.ingest`
 * at that plant, so the normal audit, idempotency and outbox paths apply.
 */
import { sql } from 'drizzle-orm';
import { AuthenticationRequired, DomainError, isUuid } from '@mom/kernel';
import { Principal, type Database } from '@mom/service-kit';
import { one } from '../infrastructure/sql';
import { secretMatches } from './attendance';
import { PERMISSIONS as P } from './common';

export class RateLimited extends DomainError {
  static override readonly code = 'RATE_LIMITED';
  static override readonly status = 429;
}

/** Per-integration token bucket (10 requests/s, burst 20), in process. */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly ratePerSecond = 10,
    private readonly burst = 20,
  ) {}

  take(key: string, nowMs: number): boolean {
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: nowMs };
    b.tokens = Math.min(this.burst, b.tokens + ((nowMs - b.at) / 1000) * this.ratePerSecond);
    b.at = nowMs;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 10_000) this.buckets.clear();
    return ok;
  }
}

export function parseApiKey(value: string | undefined): { id: string; secret: string } | null {
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  const id = value.slice(0, dot);
  const secret = value.slice(dot + 1);
  return isUuid(id) && secret.length >= 20 ? { id, secret } : null;
}

export interface AuthenticatedIntegration {
  id: string;
  tenantId: string;
  siteId: string;
  code: string;
}

/** Resolve the key for the organization; constant-time secret comparison; no detail on failure. */
export async function authenticateIntegration(
  db: Database,
  tenantId: string | undefined,
  apiKey: string | undefined,
  now: Date,
): Promise<AuthenticatedIntegration> {
  const fail = () => new AuthenticationRequired('Invalid API key', { code: 'INVALID_API_KEY' });
  const parsed = parseApiKey(apiKey);
  if (!parsed || !tenantId || !isUuid(tenantId)) throw fail();
  const row = await db.tenantTx({ tenantId, userId: parsed.id, siteIds: null }, async (tx) => {
    const i = await one<{
      id: string;
      tenant_id: string;
      site_id: string;
      code: string;
      key_hash: string;
      status: string;
    }>(
      tx,
      sql`SELECT id, tenant_id, site_id, code, key_hash, status FROM workforce.attendance_integration WHERE id = ${parsed.id}`,
    );
    if (i && i.status === 'active' && secretMatches(parsed.secret, i.key_hash)) {
      await tx.execute(
        sql`UPDATE workforce.attendance_integration SET last_used_at = ${now} WHERE id = ${i.id}`,
      );
      return i;
    }
    return null;
  });
  if (!row) throw fail();
  return { id: row.id, tenantId: row.tenant_id, siteId: row.site_id, code: row.code };
}

export function integrationPrincipal(i: AuthenticatedIntegration): Principal {
  return new Principal({
    id: i.id,
    kind: 'integration',
    tenantId: i.tenantId,
    displayName: `Attendance integration ${i.code}`,
    roles: [],
    permissions: [],
    sitePermissions: { [i.siteId]: [P.ATTENDANCE_INGEST] },
  });
}
