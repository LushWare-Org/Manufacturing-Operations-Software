# Report 3 — Technical Architecture

> **Superseded in part by [Report 9 — Microservices](09-microservices-architecture.md).** §3.1 (pattern), §3.2 (containers), the in-process/cross-module transaction parts of §3.3, the shared-database layout in §3.5, the broker choice in §3.8 and §3.10 deployment are replaced. The command pipeline, API conventions (§3.6), industrial integration (§3.7), event envelope and security model (§3.9) still apply, now **inside each service**.

## 3.1 Architectural pattern: modular monolith

### Options evaluated

| Option | For | Against | Verdict |
|--------|-----|---------|---------|
| **Microservices from day one** | Independent scaling and deploys; team autonomy | Production, inventory and costing need **atomic cross-entity transactions** (issue material + confirm qty + post cost). In microservices these become sagas with complex compensation. High ops cost (service mesh, N databases, distributed tracing as a necessity) for a team of 6–10. Boundaries are still being discovered. | ❌ Premature |
| **Traditional layered monolith** | Simplest | Boundaries erode into a "big ball of mud"; can't extract later; module ownership unclear | ❌ |
| **Modular monolith** (DDD bounded contexts as modules, one deployable, one database with schema-per-module) | ACID transactions where needed; one deploy; boundaries enforced in code; cheap refactoring while the domain is still being learned; a module can be extracted when there's a real reason | Needs discipline and tooling to enforce boundaries; scales as one unit (fine for this domain's load) | ✅ **Chosen** |

**Load reality check:** a 500-employee plant generates roughly 10–50k transactions/day of human-entered data. Machine telemetry is the only high-volume stream, and it goes to a **separate ingestion path and store** (§3.7). A well-built monolith on PostgreSQL serves hundreds of such tenants.

### Planned extraction candidates (only when triggered)

| Candidate | Trigger for extraction |
|-----------|----------------------|
| **Telemetry ingestion service** | Built separate from day one (Phase 5): different scaling profile |
| **Edge Connector** | Always separate: runs on customer premises |
| **Agent Gateway** | Phase 6. Separate security perimeter and rate limiting; thin proxy over the monolith's command API |
| **Analytics / reporting** | When KPI queries affect OLTP latency → move to CDC-fed analytical store |
| **Scheduler/optimiser workers** | CPU-heavy. Run as separate worker pools from the start, but in the same codebase |

## 3.2 System context and containers

```mermaid
flowchart LR
  subgraph Users
    BO[Back-office users<br/>browser]
    SF[Operators<br/>shop-floor tablets/kiosks]
    MB[Stores & Maintenance<br/>mobile/scanners]
  end

  subgraph Cloud["MOM SaaS (per region)"]
    GW[API Gateway / Ingress<br/>TLS, WAF, rate limits]
    WEB[Web App SPA<br/>static, CDN]
    APP[MOM Application<br/>modular monolith — API pods]
    WRK[Worker pods<br/>jobs, projections, outbox relay, integrations]
    SCHED[Optimiser workers<br/>Phase 4+]
    PG[(PostgreSQL<br/>OLTP, schema per module)]
    TS[(TimescaleDB<br/>telemetry, Phase 5)]
    OBJ[(Object storage<br/>S3/MinIO)]
    BUS[[Event broker<br/>NATS JetStream — Phase 5]]
    IDP[Keycloak<br/>OIDC/SAML]
    ING[Telemetry ingest<br/>Phase 5]
    AGW[Agent Gateway<br/>Phase 6]
  end

  subgraph Plant["Customer plant network"]
    EDGE[Edge Connector<br/>OPC UA / Modbus / MQTT client]
    PLC[PLCs / CNC / SCADA]
  end

  subgraph Ext["External systems"]
    ERP[ERP / Accounting]
    HR[HRMS]
    AI[Layer 2 Intelligence]
  end

  BO & SF & MB --> WEB
  BO & SF & MB --> GW
  GW --> APP
  APP --> PG
  APP --> OBJ
  APP --> IDP
  WRK --> PG
  WRK --> BUS
  PLC --> EDGE
  EDGE -- "outbound MQTT/HTTPS only" --> ING
  ING --> TS
  ING -- "derived states/counters as commands" --> APP
  ERP <--> WRK
  HR --> WRK
  AI --> AGW --> APP
  BUS --> AI
```

## 3.3 Backend architecture

### Module internal structure (hexagonal per bounded context)

```
src/mom/
  platform/                  # shared kernel + platform services
    identity/  org/  workflow/  audit/  events/  documents/  notifications/  config/  integration/
    kernel/                  # Money, Quantity+UoM, IDs, Clock, Result types, base Entity/Aggregate
  modules/
    product_definition/
      domain/                # aggregates, value objects, domain services, invariants — NO framework imports
      application/           # command handlers, query handlers, DTOs, ports (interfaces)
      infrastructure/        # Drizzle tables + repositories, external adapters
      api/                   # NestJS controllers; request/response schemas live in @mom/contracts (Zod)
      events.py              # public event contracts (the ONLY things others may import)
      contracts.py           # public query interface for other modules (read-only facade)
    resources/  workforce/  inventory/  production/  maintenance/  quality/
    procurement/  planning/  performance/
  app.py                     # composition root
```

**Boundary rules (enforced by ESLint `no-restricted-imports` rules in CI):**

1. A module may import another module **only** via its `contracts.py` (synchronous read-only queries) or `events.py` (event types).
2. No module writes to another module's tables. Cross-module writes happen via **commands** routed through the command bus.
3. `domain/` folders must not import NestJS, Drizzle, pg or any infrastructure.
4. Foreign keys across module schemas are allowed for **referential integrity** (e.g. `production.order_material_line.item_id → product_definition.item.id`), but ORM relationships across modules are not. Each module reads foreign data through contracts.

### Command & query flow

```mermaid
sequenceDiagram
  participant C as Client (UI / integration / agent)
  participant API as API router
  participant BUS as Command bus
  participant MW as Middleware chain
  participant H as Command handler
  participant AGG as Aggregate
  participant DB as PostgreSQL (same tx)

  C->>API: POST /production-orders/{id}/release<br/>Idempotency-Key, If-Match: v7
  API->>BUS: ReleaseProductionOrder(cmd)
  BUS->>MW: authn → authz (permission+scope) → idempotency check → approval-policy check
  MW->>H: handle(cmd)
  H->>AGG: load(id, expected_version=7)
  AGG->>AGG: validate invariants, transition state, record domain events
  H->>DB: save aggregate (version=8)
  H->>DB: insert outbox events
  H->>DB: insert audit record
  H->>DB: store idempotency result
  DB-->>H: COMMIT (atomic)
  H-->>C: 200 {state: RELEASED, version: 8, events:[...]}
```

- **Commands** are explicit, named, versioned objects (`ReleaseProductionOrder v1`). Every one carries `command_id`, `idempotency_key`, `actor` (principal + on-behalf-of), `correlation_id`, `causation_id`, `reason` (optional free text plus a reason code) and `expected_version`.
- **Approval-policy middleware:** if a command hits an approval point whose policy requires approval for this actor/context, the command is **not executed**. An `ApprovalRequest` is created with the serialized command and the API returns `202 Accepted` with `approval_request_id`. On approval, the stored command is re-validated and executed under the original actor, with `approved_by` attached. This single mechanism serves humans and agents.
- **Queries** bypass the bus and read from tables or read models directly. Complex screens use dedicated **read models** (projections) maintained by event handlers.
- **Not full event sourcing.** Aggregates are stored as current-state rows, plus **append-only ledgers** for the facts that matter (inventory transactions, confirmations, time logs, state intervals), plus the outbox/event log. Full event sourcing would add complexity (snapshots, upcasting, projections for every read) without proportional benefit. The ledgers give us the history AI needs.

### In-process vs. asynchronous handling

| Interaction | Mechanism | Example |
|-------------|-----------|---------|
| Must be atomic with the command | Same transaction, called via the target module's application service (command bus, in-process) | Confirmation + backflush issue + WIP update |
| Reaction that may lag a few seconds | Outbox → event dispatcher → handler in worker (at-least-once, idempotent handlers) | `OperationCompleted` → Quality creates inspection lot |
| External consumers | Outbox → webhooks (MVP) / NATS JetStream (Phase 5+) | ERP sync, agents |

> **Cross-module atomic writes** (e.g. Production issuing inventory) are permitted **only** through the target module's public command handler, inside the caller's transaction (a "unit of work" spanning modules). This is the pragmatic advantage of the monolith. Each such dependency is documented and kept minimal, so extraction stays possible (it would convert into a saga).

## 3.4 Frontend architecture

| Surface | Users | Technology & approach |
|---------|-------|----------------------|
| **Back-office web app** | Planners, managers, engineers, buyers, QA, admins | React + TypeScript SPA, route-based code splitting per module, data grids (AG Grid), forms (React Hook Form + Zod generated from OpenAPI), charts (ECharts), Gantt/planning board (Phase 4) |
| **Shop-floor terminal (PWA)** | Operators, supervisors | Same codebase, separate app shell: **touch-first**, large targets, kiosk mode, badge/PIN login on a device-bound session, barcode-scanner input (keyboard wedge + camera), **offline queue** for confirmations with idempotency keys (replays safely), live updates via SSE |
| **Mobile (stores, maintenance)** | Storekeepers, technicians | PWA in v1 (camera scanning, offline MWO checklist). Native app only if device features demand it |

- **Monorepo** (pnpm workspaces): `apps/web`, `apps/shopfloor`, `packages/ui` (design system), `packages/api-client` (generated from OpenAPI with orval), `packages/domain-ui` (shared components such as ItemPicker, LotPicker, StatusBadge).
- **Server state** via TanStack Query; minimal client state. **Real-time** via Server-Sent Events channel per site (`/events/stream?site=`) driven from the outbox. WebSockets only if bidirectional needs arise.
- **i18n from day one** (factories are multilingual), RTL-ready. Units and number formats come from locale + UoM config.

## 3.5 Database architecture

- **PostgreSQL 16+**, one cluster per region (SaaS). Each **module owns a schema** (`production`, `inventory`, …). Platform tables live in `platform_*` schemas.
- **Multi-tenancy:** shared database, shared schema, `tenant_id` on every table, **Row-Level Security** policies keyed on `current_setting('app.tenant_id')`, which is set per transaction by the app. This is defence in depth alongside repository filtering.
  - **Enterprise isolation option:** dedicated database (same schema) per tenant, selected by a tenant routing table. The same code serves both.
  - **On-prem option:** a single-tenant install of the same containers.
- **Keys:** UUIDv7 primary keys (time-ordered, globally unique, safe to generate at the edge/offline). Human-readable **document numbers** (e.g. `PO-2026-000123`, `MO-…`) come from per-tenant, per-site sequences.
- **Concurrency:** `version` column on aggregates (optimistic locking via `If-Match`/`expected_version`). **Pessimistic row locks** (`SELECT … FOR UPDATE`) on stock balance rows during issues, to make negative-stock checks race-free.
- **Ledgers** (inventory transactions, confirmations, time logs, state intervals, audit, outbox) are append-only. A DB role without UPDATE/DELETE grants on them is used by the app. They are partitioned by month (declarative partitioning) once volume warrants.
- **Time:** all timestamps are `timestamptz` in UTC. Site time zone is used for shift and calendar logic. Each operational fact records **`occurred_at` (business time, from the floor) and `recorded_at` (system time)**. This distinction is essential for backdated entries and offline sync.
- **Custom fields:** `jsonb attributes` column validated against tenant-defined JSON Schema, with GIN index.
- **Read replicas** for reporting from Phase 4. **CDC (Debezium) → analytical store** when needed (Report 4 §4.9).

## 3.6 API architecture

- **API-first:** OpenAPI 3.1 is the contract. The UI uses *only* the public API (no private endpoints), which guarantees integrations and agents can do everything the UI can.
- **Style:** REST, resource-oriented for reads and draft edits. **State transitions are explicit action endpoints**: `POST /production-orders/{id}/release`. There is no generic `PATCH status`. Actions map 1:1 to commands.
- **Conventions:**
  - Versioning in the path (`/api/v1`); additive changes are non-breaking; deprecation headers before removal.
  - `Idempotency-Key` header **required** on all POST commands (stored for 7 days with the response).
  - `ETag`/`If-Match` for optimistic concurrency.
  - Cursor pagination, filtering (`?filter[status]=RELEASED&filter[site_id]=…`), sorting, sparse fieldsets, `expand=` for related resources.
  - Error format: RFC 9457 Problem Details with **machine-readable `code`** (e.g. `INSUFFICIENT_STOCK`, `INVALID_STATE_TRANSITION`, `APPROVAL_REQUIRED`) and `violations[]`. Agents depend on this.
  - **`dry_run=true`** on commands: validate and return projected effects without committing. This is very valuable for planners and agents (Report 5).
  - Bulk endpoints for imports (`POST /items:bulk`), processed as background jobs that return a job resource.
- **Async API:** events documented with **AsyncAPI**. Webhook subscriptions (`/webhook-subscriptions`) with HMAC signatures, retries with exponential backoff, and a dead-letter view.
- **Rate limits** per principal type (user, integration, agent).

## 3.7 Industrial integration architecture

### The monitoring / coordination / control boundary

| Level | What it means | Our stance |
|-------|---------------|-----------|
| **Monitoring** | Reading machine states, counts, alarms, process values | ✅ Phase 5, via edge connector, read-only |
| **Operational coordination** | Deciding *what* to run *where* and *when*; dispatching to humans; recording outcomes | ✅ Core purpose of the platform |
| **Supervisory write-back** | Sending a job/recipe/program number to SCADA/HMI for an operator to load | ⚠️ Deferred (post-Phase 6). Only via SCADA/MES-integration interfaces, never directly to the PLC, always operator-confirmed at the machine, per-tag allow-list, disabled by default |
| **Machine control** | Setpoints, start/stop, interlocks, safety functions | ❌ **Never.** Remains in PLC/SCADA under IEC 61508/62061 safety engineering |

### Edge connector

```mermaid
flowchart LR
  subgraph OT["OT network (Level 0–2)"]
    PLC1[PLC — OPC UA server]
    PLC2[Legacy PLC — Modbus TCP]
    CNC[CNC — MTConnect / OPC UA]
    SEN[IoT sensors — MQTT]
  end
  subgraph DMZ["Industrial DMZ (Level 3.5)"]
    EC[Edge Connector<br/>container on IPC/VM]
    BUF[(Local buffer<br/>SQLite/disk queue)]
  end
  subgraph Cloud
    ING[Telemetry ingest]
    TS[(TimescaleDB)]
    APP[MOM app]
  end
  PLC1 -- OPC UA client, subscriptions --> EC
  PLC2 -- Modbus polling --> EC
  CNC --> EC
  SEN -- MQTT --> EC
  EC --> BUF
  EC -- "MQTT over TLS / HTTPS, outbound only, mTLS device cert" --> ING
  ING --> TS
  ING -- "state-change & counter commands" --> APP
```

- **Edge Connector:** a containerised service at the plant, managed from the cloud (config pull, health heartbeat, remote upgrades). It has **protocol adapters** (OPC UA, Modbus TCP/RTU, MQTT/Sparkplug B, MTConnect later) and a **tag mapping** (tag → machine → signal type: `state`, `good_count`, `reject_count`, `alarm`, `process_value`). It runs **state derivation rules** at the edge (e.g. `spindle_running && feed>0 → RUNNING`), uses store-and-forward buffering for network outages, and makes **outbound-only connections** (no inbound firewall holes).
- **Two data paths in the cloud:**
  1. **Raw/process values** → TimescaleDB (hypertables, compression, retention policies). This is for trends, anomaly detection and future ML.
  2. **Derived business events** (state changes, count deltas, alarms) → commands into the MOM (`RecordMachineStateChange`, `RecordProductionCount`). These are deduplicated by edge sequence number.
- **Security (IEC 62443-inspired):** zones and conduits (connector in DMZ), per-device certificates, least-privilege OPC UA user (read-only), signed configuration, no remote shell, audit of configuration changes.

### Protocol and standard evaluation

| Standard / protocol | Role | Inclusion |
|---|---|---|
| **REST + OpenAPI** | Primary API for ERP, apps, agents | **Phase 1 (core)** |
| **Webhooks** | Outbound event delivery to SaaS integrations | **Phase 1–2** |
| **CSV/Excel import/export** | Realistic SME integration and onboarding | **Phase 1–2** |
| **ISA-95 / IEC 62264** | Conceptual model: equipment hierarchy, activity model, object names. **B2MML** (XML schema for ISA-95) for ERP exchange with enterprise customers | Model: **Phase 1**. B2MML adapter: Phase 5 (on demand) |
| **MQTT (3.1.1/5) + Sparkplug B** | Lightweight pub/sub for edge and IIoT sensors; Sparkplug adds state awareness and a topic namespace | **Phase 5** |
| **OPC UA** | Standard for modern PLC/machine data, rich information models (companion specs: Machinery, PackML, Robotics) | **Phase 5** (client in edge connector, read-only subscriptions) |
| **Modbus TCP/RTU** | Legacy PLCs, meters, simple devices (polling, no semantics) | **Phase 5** (basic) |
| **MTConnect** | CNC machine monitoring standard (read-only by design, good fit) | Phase 5+ (on demand, fabrication customers) |
| **ISA-88** | Batch control model (recipes, procedures, phases) | **Deferred** to the process pack. Hooks in the routing model (operation → phase mapping) |
| **IPC-CFX / Hermes** | Electronics assembly line data | Deferred (electronics pack) |
| **EDI (DELFOR/DELJIT)** | Automotive customer schedules | Deferred (automotive pack) via integration partners |
| **NATS JetStream / Kafka** | Event streaming to external/internal consumers | NATS in Phase 5; Kafka only if a large customer mandates it |

### Enterprise integration (ERP, HRMS, CMMS, WMS)

- **Integration Hub inside the monolith:** connector plugins (`connectors/odoo`, `connectors/xero`, `connectors/generic_rest`, `connectors/csv`), with each connector implementing `pull()`, `push()` and `map()`. A **mapping table** of external IDs per entity (`external_ref(entity_type, entity_id, system, external_id)`). Message log, retries, dead-letter queue and a reprocessing UI.
- **System-of-record matrix** (per tenant configuration):

| Data | ERP-led mode | MOM-led mode |
|------|-------------|-------------|
| Items | ERP → MOM (manufacturing attributes enriched in MOM) | MOM → ERP |
| BOM / routing | MOM (or PLM → MOM) | MOM |
| Customers / sales orders | ERP → MOM (demand) | ERP/CRM → MOM, or manual entry |
| Suppliers / POs | ERP → MOM; receipts MOM → ERP | MOM → ERP (accounting) |
| Stock quantities | MOM is authoritative for manufacturing locations; ERP receives movements | MOM |
| Inventory valuation / GL | ERP | ERP/accounting |
| Employees | HRMS → MOM | MOM (simple) |

- **First connectors (prioritise by design partners):** generic CSV, generic REST/webhook, then **Odoo**, **Xero** or **QuickBooks Online** (SME accounting), **ERPNext**, and then Business Central / SAP Business One. Larger ERPs (SAP S/4, D365 F&O) go via partners or B2MML/iDoc middleware.

## 3.8 Event-driven architecture

- **Transactional outbox:** domain events are written to `platform_events.outbox` in the same transaction as the state change. A **relay worker** reads in commit order (`LISTEN/NOTIFY` + polling fallback) and dispatches to internal handlers (MVP), webhooks (MVP) and NATS JetStream (Phase 5+). This gives at-least-once delivery, so all consumers are **idempotent** (dedup by `event_id`).
- **Event log retention:** the outbox doubles as an **event log** (kept ≥ 2 years, partitioned monthly, archived to object storage as Parquet). This is the replay source for new projections and AI training.
- **Envelope:** CloudEvents 1.0 (`id`, `source`, `type`, `time`, `subject`, `datacontenttype`) plus extensions (`tenantid`, `siteid`, `correlationid`, `causationid`, `actor`, `aggregateversion`, `schemaversion`). See Report 4 §4.8.
- **Ordering:** guaranteed per aggregate (partition key = aggregate id). Consumers must not assume global ordering.
- **Schema governance:** JSON Schema per event type in a registry folder (`contracts/events/`), checked in CI for backward compatibility. Breaking changes require a new major event type (`…v2`) published in parallel during migration.

## 3.9 Security and authorization

| Area | Design |
|------|--------|
| Authentication | Keycloak (OIDC). Enterprise SSO via SAML/OIDC federation. MFA for admins and approvers. Shop-floor: device registered to a site/work center + badge/PIN user switch (short-lived, scoped session) |
| Machine/service identity | OAuth2 client credentials for integrations. mTLS device certificates for edge connectors. **Agent principals** (Phase 6) with dedicated client IDs and constrained scopes |
| Authorization | RBAC (permissions in roles) × **scope** (tenant → site → area → line/work center) × **approval policies** × **SoD rules**. Evaluated in the command middleware; queries apply scope filters. Implemented in-app (a policy module with a unit-testable `can(principal, action, resource)`); revisit OpenFGA/Cedar if relationship-based rules grow complex |
| Tenant isolation | RLS + tenant-aware repositories + automated cross-tenant leak tests in CI |
| Data protection | TLS 1.2+ everywhere, encryption at rest (DB, object storage), secrets in a vault/KMS, PII minimisation (worker records hold operational data only) |
| Audit | Immutable audit log for every command (who, on behalf of whom, what, before/after diff for master data, when, from which client/IP/device, approval chain) |
| OT safety | No write paths to control systems. Edge connector is read-only, outbound-only, and in the DMZ (IEC 62443 zones) |
| AppSec | OWASP ASVS L2 target, dependency scanning, SAST, container scanning, pen test before GA |
| Compliance readiness | ISO 27001/SOC 2 controls designed in. 21 CFR Part 11 (e-signatures) deferred to the process/pharma pack, but audit + re-authentication on approval are designed to enable it |

## 3.10 Scalability, reliability and deployment

- **Stateless API pods** scale horizontally. **Worker pools** are separated by queue (default, integrations, projections, optimiser). Postgres scales vertically first, then read replicas, then partitioning, then tenant sharding (dedicated DBs for large tenants).
- **Background jobs:** a Postgres-backed queue (transactional enqueue: a job is enqueued *only if* the business transaction commits). It covers PM generation, KPI projections, MRP runs, imports, integration sync and notifications.
- **Shop-floor resilience:** the terminal works through brief connectivity loss (offline queue). For plants with unreliable internet, a **hybrid deployment** is offered: a local "site node" running the full monolith with bidirectional sync is a Phase 5+ option, flagged as a significant decision (see Report 6 risks).
- **Environments:** dev → staging (anonymised design-partner data) → production. Per-PR ephemeral environments in Phase 2+.
- **Deployment:** containers (Docker), Kubernetes (managed: EKS/AKS/GKE) via Helm, infrastructure with Terraform, GitHub Actions CI/CD, blue-green or rolling deploys. Expand–contract DB migrations (Alembic) to allow zero-downtime releases. On-prem: the same images via Docker Compose (small) or k3s.
- **Observability:** OpenTelemetry traces, metrics and logs → Grafana stack (Tempo/Prometheus/Loki) or a managed equivalent. Sentry for frontend/backend errors. Business SLOs: command p95 < 300 ms, event delivery lag p95 < 5 s, terminal confirmation round-trip < 1 s.
- **Backups & DR:** PITR (WAL archiving), daily snapshots, cross-region copies. RPO ≤ 5 min, RTO ≤ 4 h for v1.
