# MOM monolith (`@mom/server`)

All twelve services in `/services`, plus the web app, in **one Node process on one port**. It behaves
like the full microservice deployment (`docker compose --profile apps`) and uses the same:

- **code:** each service's own `create*App`, migrations, consumers and maintenance job, imported
  unchanged. Nothing in `/services` is copied or modified, so service changes reach the monolith
  automatically.
- **PostgreSQL:** each service keeps its own database (`mom_<svc>`) or schema, its
  `<svc>_app`/`<svc>_system` roles, RLS and migration history.
- **Kafka:** each service's outbox relay and consumers run with the same topics, consumer groups
  and client ids, against Redpanda/Kafka.
- **API:** the gateway in `src/gateway.ts` routes the public paths by prefix, exactly as
  `deploy/gateway/kong.yml` does (strip_path off, `X-Request-Id` generated when missing).
- **permissions:** the other services ask organization (`/api/v1/me/access`) over HTTP, at the
  server's own address (as `MOM_ACCESS_MODE=remote` in docker-compose).

What it adds: one process, one container and one port; `/health/ready` checks all services together;
`/docs` lists every service's API reference (`/docs/<service>`, `/openapi/<service>.json`).

## Run it

```bash
docker compose up -d --wait                 # Postgres + Redpanda
pnpm --filter @mom/server dev               # http://localhost:8000 (watch mode)
pnpm --filter @mom/web dev               # web app on :5173 via the monolith (see below)
```

To point the web app at the monolith, put `MOM_API_URL=http://localhost:8000` in `apps/web/.env.local` (git-ignored), or set it in the shell, which takes precedence.

Or the production bundle / one container (the web app is served by the server itself):

```bash
pnpm --filter @mom/server build && node server/dist/main.js
docker compose --profile monolith up -d --build      # http://localhost:8090
```

Use the monolith **instead of** the microservice containers (profile `apps`), never at the same
time. Both run the same consumer groups and maintenance jobs.

## Configuration

Every `MOM_*` variable a service reads works as usual and applies to all services, for example
`MOM_KAFKA_BOOTSTRAP_SERVERS`, `MOM_AUTH_MODE`, `MOM_SUPABASE_URL`, `MOM_DATABASE_SSL`,
`MOM_DATABASE_POOL_SIZE` and `MOM_PUBLIC_WEB_URL`. Values that must differ per service are namespaced
with the service's key: `ORGANIZATION`, `PRODUCT_DEFINITION`, `RESOURCES`, `PRODUCTION`,
`WORKFORCE`, `INVENTORY`, `MAINTENANCE`, `QUALITY`, `PROCUREMENT`, `PLANNING`, `WORKFLOW`,
`COST_PERFORMANCE`.

| Variable                                                                         | Default            | Meaning                                                                                   |
| -------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| `MOM_PORT`                                                                       | `8000`             | The server's HTTP port                                                                    |
| `MOM_DATABASE_HOST`                                                              | `localhost:5433`   | Local Postgres: `mom_<svc>` databases with the local role passwords                       |
| `MOM_<KEY>_DATABASE_URL`, `_SYSTEM_URL`, `_OWNER_URL`                            | from the host      | A service's connection strings (Supabase: see below)                                      |
| `MOM_<KEY>_DATABASE_PLATFORM_SCHEMA`                                             | `platform`         | A service's outbox/inbox/audit schema                                                     |
| `MOM_DATABASE_SHARED`                                                            | `false`            | `true`: services share one database; platform schema defaults to `<role_prefix>_platform` |
| `MOM_<KEY>_DATABASE_POOL_SIZE`                                                   | shared value       | Pool size for one service                                                                 |
| `MOM_ACCESS_MODE`                                                                | `remote`           | `template` makes services trust token roles instead of asking organization                |
| `MOM_PROCESSES`                                                                  | all                | Subset of `api,relay,consumers,maintenance`, e.g. to scale the API apart                  |
| `MOM_MIGRATE_ON_START`                                                           | `true`             | `false` skips migrations (run them as a job)                                              |
| `MOM_<KEY>_MAINTENANCE_INTERVAL_SECONDS` (or the job's own variable with prefix) | the service's      | Maintenance interval for one service                                                      |
| `MOM_WEB_DIST`                                                                   | unset (image: set) | Serve the built web app (`apps/web/dist`) with SPA fallback                               |

`MOM_DATABASE_URL`, `MOM_DATABASE_SYSTEM_URL`, `MOM_DATABASE_OWNER_URL`,
`MOM_DATABASE_PLATFORM_SCHEMA`, `MOM_SERVICE_NAME` and `MOM_ACCESS_URL` are rejected at startup: in
one process they would apply to all twelve services. Use the per-service form.

**Supabase (shared project, schema-per-service):** set `MOM_DATABASE_SHARED=true`,
`MOM_DATABASE_SSL=true`, a small `MOM_DATABASE_POOL_SIZE` and, for each service, the three URLs from
`docs/runbooks/supabase.md`, e.g. `MOM_INVENTORY_DATABASE_URL=postgres://inventory_app.REF:…@…:6543/postgres`.

## Connections and resources

Each service opens its own pools, as its container did: the API, relay, consumers and maintenance
loop each create a `Database` with an app and a system pool. Twelve services can therefore hold
many idle connections. On Supabase, keep `MOM_DATABASE_POOL_SIZE` at 1–3. The process uses far less
memory than twelve containers.

## Keeping it in step

`src/services.ts` lists the services, their route prefixes and their maintenance jobs. When you add a
service, route or job, add it there too. The unit tests (`pnpm --filter @mom/server test:unit`) fail
if the list drifts from `/services`, the services' `all.ts` or `deploy/gateway/kong.yml`.
