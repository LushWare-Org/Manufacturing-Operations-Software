# MOM Platform

Modular Manufacturing Operations Management platform with essential MES capabilities. It is the Layer 1 operational infrastructure for the future Agentic Manufacturing Operations Coordinator. It is built as **TypeScript microservices** ([docs/09](docs/09-microservices-architecture.md)) with a React web app.

Architecture and roadmap: [docs/](docs/README.md) · Supabase setup: [docs/runbooks/supabase.md](docs/runbooks/supabase.md)

## Stack

| Layer     | Choice                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------ |
| Services  | **NestJS** on **Fastify**, Node.js 22, TypeScript strict                                               |
| Data      | **PostgreSQL** (local Docker or **Supabase**) with **Drizzle ORM**, row-level security per tenant      |
| Messaging | **Kafka** (Redpanda locally) via Confluent's official Node client; transactional outbox + inbox        |
| Contracts | **Zod** schemas in `@mom/contracts`, shared by services and the web app; OpenAPI generated from them   |
| Web app   | **React 19 + Vite**, **Mantine**, **TanStack Router + Query**, **React Hook Form**                     |
| Tooling   | **pnpm** workspaces + **Turborepo**, **Vitest**, ESLint (incl. service-boundary rules), Prettier, tsup |

## Repository layout

```
packages/
  kernel/               @mom/kernel: framework-free domain building blocks (ids, clock, errors,
                        Quantity, state machines, AggregateRoot with events + state snapshots)
  contracts/            @mom/contracts: Zod schemas, enums, event types (services + browser)
  service-kit/          @mom/service-kit: what every service gets: NestJS/Fastify app factory,
                        command bus (authz, idempotency, approval gate, optimistic locking,
                        outbox + audit in one tx), outbox → Kafka relay, inbox consumers
                        (idempotent, DLQ), reference projections, RLS tenancy, auth,
                        problem+json, migrations runner, schema drift check, test helpers
services/
  organization/         tenants, sites (ISA-95 root)                          → :8101
  product-definition/   item master (BOM/routing next); consumes site state    → :8102
  resources/            work centers, workstations, machines and assets         → :8103
  production/           production orders, work orders, WIP                     → :8104
  workforce/            employees, skills, shifts, attendance, assignments      → :8105
  inventory/            stock ledger, warehouses, lots, reservations,           → :8106
                        consumption, adjustments (docs/DEV_SECTIONS/E-…)
  maintenance/          work orders, preventive maintenance, breakdowns,       → :8107
                        downtime, spare parts, costs (docs/DEV_SECTIONS/F-…)
  quality/              inspection plans, inspections, defects, NCR, CAPA,     → :8108
                        batch quality, approvals (docs/DEV_SECTIONS/G-…)
  procurement/          suppliers, requisitions, RFQs, approvals, purchase    → :8109
                        orders, deliveries, goods receipts (docs/DEV_SECTIONS/H-…)
  planning/             production plans, capacity, materials, scheduling      → :8110
                        runs, Gantt, revisions, priorities (docs/DEV_SECTIONS/I-…)
  workflow/             workflow definitions, approvals, production change      → :8111
                        requests, exceptions, escalations (docs/DEV_SECTIONS/J-…)
  cost-performance/     production costs, rates, OEE, downtime, allocation,    → :8112
                        adjustments, periods (docs/DEV_SECTIONS/K-…)
apps/
  web/                  back-office web app (Items, Sites, Settings)           → :5173
server/                 @mom/server: every service + the web app in ONE process → :8000
                        (monolith alternative to the containers; see server/README.md)
tests/e2e/              cross-service flow over real Kafka; Supabase shared-database mode
deploy/gateway/         API gateway routes (Kong, DB-less)
infra/postgres/init/    local DB-per-service setup (databases + roles)
infra/supabase/         Supabase project bootstrap (roles)
Dockerfile              one image per service (--build-arg SERVICE=...)
docker-compose.yml      Postgres + Redpanda; profiles: console, auth, apps, monolith
```

## How the services fit together

```
browser ──► web (nginx) ──► gateway (/api/v1/sites → organization, /api/v1/items → product-definition)
organization ──(outbox → relay)──► Kafka  mom.organization.site.{events,state}.v1
                                            │
product-definition ◄──(inbox consumer)──────┘  → product_definition.site_ref projection
product-definition ──(outbox → relay)──► Kafka  mom.product_definition.item.{events,state}.v1
```

Each service owns its database (or schema set on Supabase), its roles, its migrations and its image. Services never import each other; ESLint enforces this in CI.

## Getting started (local)

Prerequisites: Docker, Node.js 22+, pnpm 10 (`corepack enable`).

```bash
pnpm install
docker compose up -d --wait            # Postgres :5433 (DB per service) + Redpanda :19092

pnpm migrate                           # both services
pnpm --filter @mom/organization-service admin create-tenant --code DEMO --name "Demo Fabrication"
#   → prints the tenant id; paste it into the web app's Settings page

# run (separate terminals)
pnpm --filter @mom/organization-service dev           # API :8101 (watch mode)
pnpm --filter @mom/organization-service relay         # outbox → Kafka
pnpm --filter @mom/product-definition-service dev     # API :8102
pnpm --filter @mom/product-definition-service relay
pnpm --filter @mom/product-definition-service consumers
pnpm --filter @mom/inventory-service migrate          # likewise for the other services
pnpm --filter @mom/inventory-service dev              # API :8106
pnpm --filter @mom/inventory-service maintain         # expiry, reservation expiry, reconciliation
pnpm --filter @mom/maintenance-service dev            # API :8107
pnpm --filter @mom/maintenance-service consumers      # workforce, inventory, meter readings, machines
pnpm --filter @mom/maintenance-service maintain       # preventive maintenance scheduler
pnpm --filter @mom/quality-service dev                # API :8108
pnpm --filter @mom/quality-service consumers          # receipts, operations, orders, lots, instructions
pnpm --filter @mom/quality-service maintain           # inventory instruction retries
pnpm --filter @mom/procurement-service dev            # API :8109
pnpm --filter @mom/procurement-service consumers      # projections, demand signals, receipt answers, quality
pnpm --filter @mom/procurement-service maintain       # posting retries, escalations, RFQ closing, delays
pnpm --filter @mom/planning-service dev               # API :8110
pnpm --filter @mom/planning-service consumers         # orders, machines, maintenance, stock, supply, profiles
pnpm --filter @mom/planning-service maintain          # queued runs, priority escalation, delay detection
pnpm --filter @mom/organization-service consumers     # member access changes out, workflow notifications in
pnpm --filter @mom/workflow-service dev               # API :8111
pnpm --filter @mom/workflow-service consumers         # members, orders, module approvals and exceptions, change results
pnpm --filter @mom/workflow-service maintain          # due dates, reminders, escalations, SLAs, waits, reconciliation
pnpm --filter @mom/cost-performance-service dev       # API :8112
pnpm --filter @mom/cost-performance-service consumers # orders, records, stock, time, machine status, maintenance, defects
pnpm --filter @mom/cost-performance-service maintain  # rolling recalculation and the order / machine-day queue
pnpm --filter @mom/web dev                            # web app http://localhost:5173
```

Or everything in containers: one per service, plus the gateway and web app:

```bash
docker compose --profile apps up -d --build           # web app http://localhost:8080
```

Or the whole platform as one monolith, with the same service code, databases and Kafka topics in one process on one port (**[server/README.md](server/README.md)**):

```bash
pnpm --filter @mom/server dev                         # all services on :8000
pnpm --filter @mom/web dev        # with MOM_API_URL=http://localhost:8000 in apps/web/.env.local
docker compose --profile monolith up -d --build       # or one container, web app included: :8090
```

Each service container runs `node dist/all.js`. That applies migrations (`MOM_MIGRATE_ON_START=false` skips them), then runs the API, outbox relay, event consumers and maintenance loop in one process. If one of them fails, the container exits and is restarted. To split them across containers later (for example, to scale the API on its own), set `MOM_PROCESSES` (e.g. `api` in one container and `relay,consumers,maintenance` in another). The single-process entry points (`dist/main.js`, `relay.js`, `consumers.js`, `maintain.js [--once]`, `migrate.js`) still exist for that, and for cron jobs.

Dev auth: `Authorization: Bearer dev` + `X-Tenant-Id: <tenant id>` (the web app sends these from its Settings page). Commands need `Idempotency-Key`; updates and lifecycle actions need `If-Match`. API reference: `/docs` on each service (OpenAPI at `/openapi.json`).

## Using Supabase PostgreSQL

See **[docs/runbooks/supabase.md](docs/runbooks/supabase.md)**. In short:

1. Run `infra/supabase/bootstrap.sql` once per project.
2. Point `MOM_DATABASE_URL` and `MOM_DATABASE_SYSTEM_URL` at the **transaction pooler (6543)**, and `MOM_DATABASE_OWNER_URL` at the **session pooler (5432)** for migrations.
3. Set `MOM_DATABASE_SSL=true`, preferably with `MOM_DATABASE_SSL_CA`.
4. When services share a project, give each its own `MOM_DATABASE_PLATFORM_SCHEMA`.

Local development and tests keep using Docker Postgres.

## Checks

```bash
pnpm lint                # ESLint, incl. service-boundary rules
pnpm format:check        # Prettier
pnpm typecheck           # TypeScript strict, every package
pnpm test:unit           # unit tests, no Docker needed
pnpm test                # + integration, messaging, e2e (needs docker compose up)
pnpm test:browser        # web app in Google Chrome against a stubbed API (Playwright)
pnpm test:live           # web app against the running services (needs postgres + redpanda)
pnpm build               # service bundles (tsup) + web app (Vite)
```

Integration tests include a **schema drift check** (migrations vs. Drizzle model) per service.

The browser tests replay API responses recorded from the integration tests
(`apps/web/e2e/fixtures`). After a contract change, record them again (Docker Postgres running):

```bash
F=$PWD/apps/web/e2e/fixtures
# planning-world.json and planning.json (the Gantt draft)
(cd services/planning   && CAPTURE_BROWSER_FIXTURES=$F/planning-world.json pnpm vitest run test/planning.int.test.ts -t "browser fixtures")
(cd services/production && CAPTURE_BROWSER_FIXTURES=$F/production.json pnpm vitest run test/production.int.test.ts -t "browser fixture")
(cd services/resources  && CAPTURE_BROWSER_FIXTURES=$F/resources.json pnpm vitest run test/machines.int.test.ts -t "workstation bookings")
(cd services/workforce  && CAPTURE_BROWSER_FIXTURES=$F/workforce-world.json pnpm vitest run test/workforce.int.test.ts -t "employee page world")
(cd services/product-definition && CAPTURE_BROWSER_FIXTURES=$F/definition-world.json pnpm vitest run test/definitions.int.test.ts -t "browser fixtures")
```

`pnpm test:live` needs no recordings: `tests/e2e/src/live-stack.ts` starts organization, product
definition, resources, production, workforce and planning on their usual ports (8101–8110) against
the Docker test databases and Redpanda, seeds a released order with a published schedule through
their APIs, and the browser reaches them through the Vite proxy. Stop any services already on
those ports first. Set `MOM_TEST_DB_HOST` / `TEST_KAFKA` as for the integration tests.

## Adding a service

Copy `services/product-definition` (the reference service):

1. `package.json` (`@mom/<name>-service`) depending on `@mom/kernel`, `@mom/contracts` and `@mom/service-kit`
2. `src/domain/`: aggregates (`eventPrefix: "mom.<context>.<entity>"`; `publishesState: true` for reference data), framework-free. `src/application/`: commands via `defineCommand`. `src/infrastructure/`: Drizzle tables in the service's schema, plus repositories. `src/api/`: NestJS controllers
3. Contracts (request bodies, resources, event payloads) go in `packages/contracts`
4. `src/main.ts` via `createServiceApp`, `relay.ts`, `consumers.main.ts` if it consumes events, `migrate.ts`
5. Migration `0001`: `ensureRoles`, `createPlatformTables`, your tables, `enableTenantRls`, `grantServiceRoles`
6. Add the database and roles to `infra/postgres/init` and `infra/supabase/bootstrap.sql`, routes to `deploy/gateway/kong.yml` and `apps/web/vite.config.ts`, boundary rules to `eslint.config.js`, and the image to CI and `docker-compose.yml`
