# MOM Platform

Modular Manufacturing Operations Management platform with essential MES capabilities. It is the Layer 1 operational infrastructure that the future Agentic Manufacturing Operations Coordinator will run on.

Architecture and roadmap: [docs/](docs/README.md).

## Status

**Phase 1 (Platform foundation), in progress.** Implemented so far:

| Area | What exists |
|------|-------------|
| Shared kernel | UUIDv7 ids, `Clock` abstraction, error catalog with stable codes, exact `Quantity`, declarative state machines, aggregate base with domain events |
| Command pipeline | Every write is a named command: permission × site scope check → idempotency (replay / key-reuse detection, race-safe) → approval-gate hook → handler → optimistic concurrency → **outbox event + state-transition log + audit record in one transaction**. `dry_run` support; rejected commands are audited too |
| Events | Transactional outbox = durable event log (CloudEvents envelope), relay worker with per-aggregate ordering, retries and dead-lettering, pull feed `GET /api/v1/events` |
| Tenancy & security | Shared schema + PostgreSQL **row-level security**; API runs as a non-owner role; append-only ledgers (the app role cannot UPDATE/DELETE audit, events or transitions); dev auth + OIDC (Keycloak) provider; role templates |
| API | REST + explicit action endpoints, `Idempotency-Key`, `If-Match`/`ETag`, RFC 9457 problem+json, cursor pagination, OpenAPI at `/docs` |
| Modules | Platform: sites. **Product & Process Definition: Item master** (create, update, block/unblock/obsolete), the reference implementation every other module follows |
| Quality gates | Unit tests, integration tests against real Postgres (RLS, idempotency, concurrency, relay), import-linter boundary contracts, mypy strict, ruff, `alembic check`, GitHub Actions CI |

Next (docs/07 §7.8): approval policy engine, notifications, documents, reason codes/UoM/calendars, admin UI and the frontend shell.

## Repository layout

```
docs/                     Architecture & plan (reports 1–8)
backend/
  src/mom/kernel/         Framework-free building blocks
  src/mom/platform/       Reusable platform capabilities (identity, commands, events, audit, org)
  src/mom/modules/        Manufacturing bounded contexts (domain / application / infrastructure / api)
  migrations/             Alembic migrations (schemas, RLS policies, grants)
  tests/unit, tests/integration
infra/postgres/init/      Local DB roles (mom_app = RLS enforced, mom_system = workers)
docker-compose.yml        PostgreSQL (+ Keycloak with --profile auth)
```

## Getting started

Prerequisites: Docker, [uv](https://docs.astral.sh/uv/), Python 3.12+.

```bash
docker compose up -d --wait postgres      # first start creates roles + mom_test DB
cd backend
uv sync
uv run alembic upgrade head
uv run python -m mom.cli create-tenant --code DEMO --name "Demo Fabrication"   # prints tenant id
uv run uvicorn mom.main:create_app --factory --reload --port 8010
# in another terminal (optional): event relay
uv run python -m mom.worker
```

Try it (dev auth: `Bearer dev` + `X-Tenant-Id`):

```bash
TENANT=<id printed above>
curl -s -X POST localhost:8010/api/v1/items \
  -H "Authorization: Bearer dev" -H "X-Tenant-Id: $TENANT" \
  -H "Idempotency-Key: $(uuidgen)" -H "Content-Type: application/json" \
  -d '{"code":"BRK-100","name":"Steel bracket","item_type":"finished","base_uom":"EA"}'

curl -s localhost:8010/api/v1/events -H "Authorization: Bearer dev" -H "X-Tenant-Id: $TENANT"
```

OpenAPI UI: http://localhost:8010/docs

## Checks

```bash
cd backend
uv run pytest                 # integration tests skip if Postgres is down
uv run ruff check . && uv run ruff format --check .
uv run mypy
uv run lint-imports           # module boundary contracts
uv run alembic check          # model and migrations in sync
```

## Conventions for adding a module

Copy `modules/product_definition`:

1. `domain/`: aggregates as plain dataclasses subclassing `AggregateRoot`; validate with `ErrorCollector`; lifecycle via `StateMachine`; call `record_event` / `record_transition`. No framework imports (enforced).
2. `application/`: `Command` subclasses declaring `command_type`, `permission`, optional `approval_point`; handlers load via repository, `ctx.require_version`, mutate, `ctx.track`, `ctx.flush`, return a view.
3. `infrastructure/`: tables in the module's own Postgres schema, imperative mapping with `version_id_col`, repository.
4. `api/`: reads use `TenantSession`; writes call `run_command`; state changes are `POST /{id}/<action>` endpoints.
5. `events.py` and `contracts.py` are the **only** files other modules may import.
6. Migration: tables + `tenant_isolation` RLS policy + least-privilege grants (ledgers: SELECT/INSERT only).
