# Runbook: Running the MOM services on Supabase PostgreSQL

## 1. Topology decision

A Supabase project gives you **one Postgres database** (`postgres`). Report 9 asks for a database per service. There are two ways to honour that on Supabase:

| Option | How | Isolation | Cost / ops | Recommended for |
|--------|-----|-----------|------------|-----------------|
| **A. Shared project, schema-per-service** | One project per environment. Each service owns its schemas (`organization`, `organization_platform`, …) and its own roles. Grants stop a service's roles from reading another service's schemas | Enforced by Postgres privileges and RLS; shared compute and connection limits | 1 project per environment | **Dev, staging, MVP pilot** |
| **B. Project per service** | Each service gets its own Supabase project | Full (separate compute, backups, limits) | 1 project per service per environment | Production services with heavy load or strict isolation (e.g. inventory, telemetry later) |

The code supports both without changes, through configuration only. **Start with A**, and move individual services to B when load or isolation requires it. This is the same "shared cluster first, split later" path as docs/09 §9.6.

## 2. Which connection string to use for what

Find them in Supabase: **Project → Connect** (the "Connect" button at the top of the dashboard).

| Purpose | Supabase endpoint | Port | Why |
|---------|-------------------|------|-----|
| Migrations (`dist/migrate.js` / `pnpm migrate`), tenant provisioning CLI | **Session pooler** (`aws-0-<region>.pooler.supabase.com`) or **direct** (`db.<ref>.supabase.co`) | 5432 | DDL and long sessions need session semantics. The direct host is IPv6-only unless you buy the IPv4 add-on, so from Docker or most office networks use the session pooler |
| API processes and event consumers (`<svc>_app`) | **Transaction pooler** | 6543 | Many short transactions from many replicas. Our tenant context is transaction-local (`set_config(..., true)`), so it's safe in transaction mode. node-postgres only sends unnamed statements, which the pooler supports |
| Outbox relay (`<svc>_system`) | Transaction pooler | 6543 | Short `SELECT … FOR UPDATE SKIP LOCKED` batches |

**Usernames through the pooler** are `<role>.<project-ref>`, e.g. `organization_app.abcdefghijklmnop`. Always enable TLS with `MOM_DATABASE_SSL=true`, and preferably verify the server with `MOM_DATABASE_SSL_CA` (download the CA certificate in **Settings → Database → SSL Configuration**). Don't put `sslmode` in the URLs; the TLS settings control it.

## 3. One-time setup (per Supabase project)

1. In **Project Settings → Database**, note the project ref, region and the `postgres` password.
2. Generate one password per service role and store them in your secret manager.
3. Open the **SQL editor** and run [`infra/supabase/bootstrap.sql`](../../infra/supabase/bootstrap.sql), with the placeholders replaced. It creates `<svc>_app` and `<svc>_system` with LOGIN.
4. Leave MOM schemas **out of** Settings → API → *Exposed schemas*. MOM data must never be reachable through Supabase's auto-generated Data API. Services are the only way in.
5. Run each service's migrations (step 5), then rerun the verification query at the end of `bootstrap.sql`.
6. Run [`infra/supabase/storage.sql`](../../infra/supabase/storage.sql). It creates the private buckets `mom-documents` and `mom-images` with **no** client policies. Files are reached only through signed URLs that organization-service issues after checking permissions.
7. In **Authentication → Providers → Email**, keep **Confirm email** turned on. Invitations are bound to the verified email in the access token, so unconfirmed sign-ups must not be able to sign in.
8. In **Authentication → URL Configuration**, set the Site URL to the web app and add `<web-url>/invitations` and `<web-url>/reset-password` to the redirect allow-list.
9. Create the first organization in the web app (any signed-in user can), or with the operator CLI: `pnpm --filter @mom/organization-service admin create-tenant --code ACME --name "Acme" --owner-user-id <auth user id> --owner-email <email>`.

## 4. Environment variables (option A: shared project)

Example for **organization-service** (replace `REF`, `REGION` and the passwords):

```bash
MOM_DATABASE_URL=postgres://organization_app.REF:APP_PASSWORD@aws-0-REGION.pooler.supabase.com:6543/postgres
MOM_DATABASE_SYSTEM_URL=postgres://organization_system.REF:SYSTEM_PASSWORD@aws-0-REGION.pooler.supabase.com:6543/postgres
MOM_DATABASE_OWNER_URL=postgres://postgres.REF:POSTGRES_PASSWORD@aws-0-REGION.pooler.supabase.com:5432/postgres
MOM_DATABASE_SSL=true
MOM_DATABASE_SSL_CA=/etc/mom/supabase-ca.crt        # optional but recommended: full certificate verification
MOM_DATABASE_PLATFORM_SCHEMA=organization_platform   # per-service schema for outbox/inbox/audit
MOM_DATABASE_POOL_SIZE=3                             # small pools: Supavisor multiplexes
```

Authentication, storage and access for **organization-service** (secrets come from **Settings → API**):

```bash
MOM_AUTH_MODE=supabase
MOM_SUPABASE_URL=https://REF.supabase.co
MOM_SUPABASE_JWT_SECRET=...            # only for legacy HS256 projects; new projects are verified through JWKS
MOM_SUPABASE_SERVICE_ROLE_KEY=...      # SERVER ONLY: storage signing + invitation emails. Never in the web app.
MOM_STORAGE_DOCUMENTS_BUCKET=mom-documents
MOM_STORAGE_IMAGES_BUCKET=mom-images
MOM_PUBLIC_WEB_URL=https://mom.example.com
```

Every other service authenticates the same Supabase tokens and asks organization-service for the caller's permissions (cached for 30 s):

```bash
MOM_AUTH_MODE=supabase
MOM_SUPABASE_URL=https://REF.supabase.co
MOM_ACCESS_MODE=remote
MOM_ACCESS_URL=http://organization-api:8000   # internal address, not through the public gateway
```

The web app gets only the public values: `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.

For **product-definition-service**, use the `product_definition_*` roles and `MOM_DATABASE_PLATFORM_SCHEMA=product_definition_platform`.

With **option B** (own project per service), keep `MOM_DATABASE_PLATFORM_SCHEMA=platform` (the default) and point the URLs at that service's project.

> URL-encode passwords that contain `@`, `:`, `/` or `#`.

## 5. Running migrations against Supabase

```bash
# from the repo root, with the variables above exported (or in services/<svc>/.env)
pnpm --filter @mom/organization-service migrate
pnpm --filter @mom/product-definition-service migrate
# in containers: node dist/migrate.js (the compose/Kubernetes migration job)
```

The migrations create the service's schemas, the platform tables (outbox, inbox, audit, transitions, idempotency), the RLS policies `tenant_isolation` and `system_access`, and least-privilege grants. Each service records its migrations in its own `public.mom_schema_migrations_<service>` table, so services sharing a project never collide. Migrations run under an advisory lock, so parallel deploys are safe.

Then provision a tenant:

```bash
pnpm --filter @mom/organization-service admin create-tenant --code DEMO --name "Demo Fabrication"
```

## 6. How the code handles Supabase

| Concern | Supabase constraint | How the kit handles it |
|---------|--------------------|------------------------|
| Superuser | `postgres` is not a superuser, so `BYPASSRLS` may not be grantable | The system role gets an explicit `system_access` RLS policy on *its own service's* tables. No BYPASSRLS anywhere |
| Transaction pooler | No session state, no named prepared statements | Tenant context is set per transaction (`set_config(..., true)`); node-postgres uses unnamed statements |
| One database per project | Services share `postgres` in option A | Per-service schemas, per-service roles and grants, `MOM_DATABASE_PLATFORM_SCHEMA` (Drizzle platform tables are built for the configured schema), per-service migration history table |
| TLS | Supabase requires encrypted connections | `MOM_DATABASE_SSL` / `MOM_DATABASE_SSL_CA` (verified) |
| Connection limits | Direct connections are limited by compute size | Pooler for runtime traffic; small per-process pools (`MOM_DATABASE_POOL_SIZE`) |
| Data API exposure | Supabase can auto-expose schemas over REST | MOM schemas are not exposed; `anon`/`authenticated` are revoked by the bootstrap script |

## 7. Local development and tests

Local work and CI keep using the Docker Postgres (`docker compose up -d`). It's fast, disposable and supports the destructive migrate-fresh test fixtures. The shared-project mode itself is covered by an automated test (`tests/e2e/test/shared-database.int.test.ts`): both services in one database, migrated by a non-superuser owner. **Never point the test suite at a Supabase project**: the fixtures drop and recreate schemas.

If you want parity with Supabase locally, `supabase start` (Supabase CLI) runs a local Supabase stack. Point the `MOM_DATABASE_*` variables at its Postgres (port 54322).

## 8. Checklist before going live

- [ ] Point-in-time recovery enabled (Pro plan add-on), with RPO and RTO matching docs/03 §3.10
- [ ] Network restrictions (Settings → Database → Network restrictions) limited to your cluster egress IPs
- [ ] SSL enforcement enabled
- [ ] Service-role passwords in the secret manager and rotated per policy
- [ ] `MOM_DATABASE_SSL_CA` set, so the server certificate is verified
- [ ] Verification query in `bootstrap.sql` shows only `postgres` and `<svc>_*` grantees
- [ ] Connection usage watched in the Supabase dashboard (pooler client connections vs. limit)
- [ ] `storage.sql` applied; both buckets private; no `storage.objects` policies for `anon`/`authenticated`
- [ ] Email confirmation on; redirect URLs restricted to the web app
- [ ] `MOM_SUPABASE_SERVICE_ROLE_KEY` only in server-side secrets (grep the web build for it: zero hits)
