/**
 * Shared helpers for the local demo seed scripts: who we act as, HTTP through the
 * gateway with dev auth, and find-or-create / lifecycle helpers.
 *
 * Env: MOM_SEED_API (default http://localhost:8010), MOM_SEED_ORG_CODE (HMFM),
 *      MOM_SEED_PG_CONTAINER (mom-postgres-1).
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const API = process.env.MOM_SEED_API ?? 'http://localhost:8010';
export const ORG_CODE = process.env.MOM_SEED_ORG_CODE ?? 'HMFM';
const PG = process.env.MOM_SEED_PG_CONTAINER ?? 'mom-postgres-1';

export function psql(sql, db = 'mom_organization') {
  return execFileSync('docker', ['exec', PG, 'psql', '-U', 'postgres', '-d', db, '-tAc', sql], {
    encoding: 'utf8',
  }).trim();
}

const code = ORG_CODE.replace(/'/g, "''");
const row = psql(`SELECT t.id, m.user_id FROM organization.tenant t
  JOIN organization.member m ON m.tenant_id = t.id AND m.status = 'active'
  JOIN organization.member_role mr ON mr.member_id = m.id
  JOIN organization.role r ON r.id = mr.role_id AND r.all_permissions
  WHERE t.code = '${code}' ORDER BY m.created_at LIMIT 1`);
if (!row) throw new Error(`No organization ${ORG_CODE} with an active owner`);
export const [ORG_ID, USER_ID] = row.split('|');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function call(method, path, body, version) {
  const headers = {
    authorization: 'Bearer dev',
    // A UUID dev user is used as the user id as is: the owner's own identity.
    'x-dev-user': USER_ID,
    'x-organization-id': ORG_ID,
    accept: 'application/json',
  };
  if (method !== 'GET') headers['idempotency-key'] = randomUUID();
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (version !== undefined && version !== null) headers['if-match'] = `"${version}"`;
  // The local Docker port proxy drops connections now and then: retry network errors.
  // The idempotency key stays the same, so a retried command runs once.
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      break;
    } catch (e) {
      if (attempt >= 6) throw e;
      await sleep(1000 * attempt);
    }
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const v = data?.violations ? ' ' + JSON.stringify(data.violations).slice(0, 400) : '';
    const err = new Error(`${method} ${path} → ${res.status} ${data?.code ?? ''} ${data?.title ?? data?.detail ?? text}${v}`);
    err.status = res.status;
    err.problem = data;
    throw err;
  }
  return data;
}

/**
 * Commands that reference records owned by another service wait for its projection
 * (Kafka → consumer) to catch up: retry while the reference is not known yet.
 */
export async function eventually(fn, what, tries = 30) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (![404, 409, 422].includes(e.status) || (e.status === 409 && e.problem?.code === 'CONFLICT')) throw e;
      const v = JSON.stringify(e.problem?.violations ?? e.problem?.detail ?? '');
      if (i === 0) console.log(`  … waiting for ${what} (${e.problem?.code ?? e.status} ${v.slice(0, 200)})`);
      await sleep(1000);
    }
  }
  throw last;
}

export const items = (data) => (Array.isArray(data) ? data : (data?.items ?? data?.data ?? []));

export async function list(path) {
  const sep = path.includes('?') ? '&' : '?';
  return items(await call('GET', `${path}${sep}limit=200`));
}

/** Find by code (or another key) or create. */
export async function ensure(kind, path, key, body, { listPath = path, field = 'code', wait = false } = {}) {
  const existing = (await list(listPath)).find((r) => r[field] === key);
  if (existing) {
    console.log(`  = ${kind} ${key}`);
    return existing;
  }
  const create = () => call('POST', path, typeof body === 'function' ? body() : body);
  const created = wait ? await eventually(create, `${kind} ${key} references`) : await create();
  console.log(`  + ${kind} ${key}`);
  return created;
}

/** Run lifecycle actions in order, skipping ones the resource has already passed. */
export async function advance(path, resource, actions, bodies = {}) {
  let current = resource;
  for (const action of actions) {
    if (current.allowed_actions && !current.allowed_actions.includes(action)) continue;
    current = await eventually(
      () => call('POST', `${path}/${current.id}/${action}`, bodies[action] ?? {}, current.version),
      `${action}`,
    );
  }
  return current;
}

/** Run a seeding step; report and continue on failure so one bad step does not stop the rest. */
export const failures = [];
export async function step(name, fn) {
  try {
    return await fn();
  } catch (e) {
    failures.push(`${name}: ${e.message}`);
    console.log(`  ! ${name}: ${e.message}`);
    return undefined;
  }
}

export const day = (d, h = 8, m = 0) => {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() + d);
  t.setUTCHours(h - 6, m + 30, 0, 0); // Colombo is UTC+5:30
  return t.toISOString();
};
export const date = (d) => day(d).slice(0, 10);
