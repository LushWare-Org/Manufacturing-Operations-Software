# Report 9 — Microservices Architecture & Revised Development Plan

> **Status: authoritative.** This report replaces the modular-monolith decision (ADR-001) and supersedes the sections listed in §9.18. Bounded contexts, the domain model, commands, events, state machines, the agent-readiness design and the public REST API from Reports 1–8 are **unchanged**. This report changes how those contexts are *deployed, how they communicate, and how they keep data consistent*.

## 9.1 The decision and its consequences

**Decision:** the MOM platform is built as **independently deployable microservices**, one per bounded context (with a few deliberate merges), each owning its own database. They communicate through an **event backbone (Kafka)** and a small number of synchronous APIs, behind an **API gateway**.

**What this buys us:**
- Independent deployment and scaling per service. Telemetry, planning/optimisation and the shop-floor path have very different load profiles.
- Fault isolation. A failing procurement integration cannot take down shop-floor confirmations.
- Clear ownership per team, and freedom to use a different technology in a service where it pays (e.g. an optimiser or edge ingest).
- A natural fit for Layer 2. Agents, ML pipelines and digital twins consume the same Kafka event streams as the services.
- Per-module licensing and per-customer deployment shapes (e.g. a "maintenance only" deployment).

**What it costs (and how this plan pays for it):**

| Cost | Mitigation built into this plan |
|------|--------------------------------|
| Cross-context transactions become **distributed** (e.g. confirmation + material consumption) | Sagas with the *reserve-then-consume* pattern, transactional outbox + idempotent inbox (§9.7) |
| Network failures, latency, partial outages | Async-first communication; timeouts, retries, circuit breakers; at most one synchronous hop on write paths (§9.5) |
| Cross-service queries (screens that join orders, machines, stock) | Read-model projections fed by events + BFF composition (§9.6) |
| Operational overhead (K8s, Kafka, tracing, N pipelines) | A platform team and a shared **service kit** library; GitOps; one service template (§9.11–9.12) |
| Risk of a "distributed monolith" (services that must deploy together) | Contract rules, versioned events, schema registry compatibility checks, no shared DB, consumer-driven contract tests (§9.2, §9.13) |
| Larger team and longer path to MVP | Fewer, coarser services in the MVP; revised staffing and timeline (§9.15) |

## 9.2 Service design rules (non-negotiable)

1. **One service owns one bounded context and its data.** No other service reads its database. There are no cross-service foreign keys and no shared tables.
2. **Async by default.** Services react to events. A synchronous call is allowed only for a *query the caller can't proceed without* (e.g. validating a reservation). Write paths make **at most one** synchronous hop.
3. **Every state change is a command inside one service** (same command pipeline as today: authorization, idempotency, optimistic locking, outbox, audit). A business process spanning services is a **saga** of local commands.
4. **Events are the public contract.** They are versioned (`…v1`), registered in the schema registry, and backward-compatible within a major version. Breaking changes publish `v2` in parallel.
5. **Consumers are idempotent** (inbox table keyed by event id) and **tolerate out-of-order delivery** across aggregates. Ordering is guaranteed per aggregate (Kafka partition key = aggregate id).
6. **Reference data is replicated, not fetched.** A service keeps a local, read-only projection of the foreign data it needs (e.g. Production keeps `item_ref` from Product Definition events).
7. **Independent deployability is tested:** every service must deploy against the previous released versions of its neighbours (contract tests in CI).
8. **Tenant context travels with every request and event** (JWT claim / event header). Every service enforces RLS in its own database.
9. **Shared code goes in libraries, never in shared services.** The kernel and service kit are versioned packages. There is no "common-service" that everything calls.
10. **No service controls machines.** The OT boundary from Report 3 §3.7 is unchanged.

## 9.3 Service catalog

### Platform services

| Service | Owns (data) | Main responsibilities | Publishes | Consumes | Phase |
|---------|-------------|----------------------|-----------|----------|-------|
| **api-gateway** *(Kong or Envoy Gateway, configuration only)* | — | TLS, JWT validation, routing `/api/v1/*` to services, rate limits, request ids | — | — | 1 |
| **experience-bff** | Read-model cache only | Screen-shaped composition for web and shop-floor (dispatch list + machine state + material readiness), SSE fan-out to terminals | — | Most domain events (for SSE) | 1–2 |
| **organization-service** | Tenants, sites, areas, lines, production calendars, shift patterns, UoM + conversions, reason-code catalogs, numbering config, role→permission templates, custom-field schemas | Org/ISA-95 hierarchy and **reference data** for everyone | `mom.org.*` (compacted reference topics) | — | 1 |
| **identity** *(Keycloak)* | Users, credentials, SSO, clients (integrations, devices, agents) | Authentication, token issuance, badge/PIN flow for devices | Admin events → organization-service | — | 1 |
| **workflow-service** | Approval policies, approval requests/decisions, escalation timers, **pending commands** | Policy evaluation (sync, cached), approval lifecycle, SLAs/escalation; later: agent recommendations inbox | `mom.workflow.approval.*` | `*.approval_requested` | 1 |
| **notification-service** | Subscriptions, templates, delivery log | In-app, email, push; event-driven | — | All `mom.*` (filtered) | 1 |
| **document-service** | Document metadata, versions, links, controlled-document lifecycle | Pre-signed S3 uploads/downloads; work instructions | `mom.document.*` | — | 1 |
| **audit-service** | Tenant-wide audit index (copy) | Search and export across services. Each service still writes its own audit row in its command transaction (source of truth) | — | `mom.audit.*` | 1 |
| **integration-service** | Connector configs, mappings (`external_ref`), message log, DLQ | ERP/HRMS/CSV connectors, **webhook delivery** | `mom.integration.*` | Configured topics | 1 (webhooks), 5 (ERP) |
| **agent-gateway** | Agent registrations, autonomy policies, action traces | Report 5 governance layer, MCP facade | `mom.agent.*` | Recommendation outcomes | 6 |

### Domain services

| Service | Bounded context(s) | Owns | Key sync APIs offered | Publishes | Consumes | Phase |
|---------|-------------------|------|----------------------|-----------|----------|-------|
| **product-definition-service** | Module 1 | Items, variants, BOMs, routings, manufacturing definitions, engineering changes | BOM explosion, where-used | `mom.product_definition.*` (compacted `item`, `bom`, `routing`) | org reference data | 1 (items) → 2 |
| **resources-service** | Module 2 | Work centers, machines, capabilities, **machine state intervals**, downtime, meters | Machine availability | `mom.resources.*` | org, production (op start/stop), maintenance (MWO start/complete), telemetry | 2 |
| **workforce-service** | Module 3 | Workers, skills, certifications, shift instances, rosters, **labor time logs** | Availability, assignment validation | `mom.workforce.*` | org, production, maintenance | 2 |
| **inventory-service** | Module 4 | Locations, lots, serials, **inventory ledger**, balances, **reservations**, **genealogy** | Availability (time-phased), reserve, trace | `mom.inventory.*` | product-definition, production, maintenance, procurement, quality | 2 |
| **production-service** | Module 5 | Production orders, operations, confirmations, holds, **saga process managers** (release, consumption) | Dispatch list (own data), WIP | `mom.production.*` | product-definition, resources, workforce, inventory, quality, workflow | 2 |
| **maintenance-service** | Module 6 | Requests, MWOs, PM plans, procedures, failure codes | — | `mom.maintenance.*` | resources (breakdowns, meters), inventory (part issues), workforce | 3A |
| **quality-service** | Module 7 | Inspection plans/lots/results, NCR, CAPA | Hold status query | `mom.quality.*` | inventory (receipts), production (op/order completed) | 3B |
| **procurement-service** | Module 8 | Suppliers, requisitions, RFQs, POs, receipts (as documents) | — | `mom.procurement.*` | inventory (shortages), planning (proposals), maintenance (spares) | 3B |
| **costing-service** | Module 10b | Standard cost roll-ups, actual order costs, variances, ERP cost export | Order cost | `mom.costing.*` | inventory, production, workforce, maintenance, quality | 3B |
| **planning-service** | Module 9 | Demand, MRP runs, planned orders, capacity buckets, schedules (versions) | Scheduling-problem export | `mom.planning.*` | almost all domain events | 4 |
| **scheduler-workers** | Module 9 (compute) | Stateless | Scheduler port (`SchedulingProblem` → `ScheduleProposal`) | — | — | 4 |
| **performance-service** | Module 10a | OEE, KPIs, loss trees (projections) | KPI queries | `mom.performance.*` | resources, production, quality, maintenance | 4 |
| **telemetry-ingest-service** | Module 2 (high-volume path) | TimescaleDB telemetry | Edge config API | `mom.telemetry.derived.*` | — | 5 |
| **edge-connector** | Runs on plant premises | Local buffer | — | MQTT/HTTPS to ingest | OPC UA / Modbus / MQTT | 5 |

**Deliberate merges (to avoid nano-services):** UoM, calendars, reason codes and numbering live in organization-service, not in four tiny services. Notifications stay separate from workflow because their scaling and failure modes differ. OEE and costing are split because their consistency needs differ (near-real-time vs. period-close).

**Granularity guardrail:** split a service further only when there's evidence (different scaling, different team, different release cadence). Never split because a context "could be" separate.

## 9.4 Runtime architecture

```mermaid
flowchart TB
  subgraph Clients
    WEB[Web app]
    SFT[Shop-floor PWA]
    MOB[Mobile PWA]
    EXT[Integrations / ERP]
    AGT[Agents — Phase 6]
  end

  GW[API Gateway<br/>JWT, routing, rate limits]
  BFF[experience-bff<br/>composition + SSE]
  KC[Keycloak]

  subgraph Platform
    ORG[organization]
    WF[workflow]
    NOTIF[notification]
    DOCS[document]
    AUD[audit]
    INT[integration]
    AGW[agent-gateway]
  end

  subgraph Domain
    PD[product-definition]
    RES[resources]
    WFM[workforce]
    INV[inventory]
    PROD[production]
    MNT[maintenance]
    QMS[quality]
    PRC[procurement]
    CST[costing]
    PLN[planning]
    PERF[performance]
    TEL[telemetry-ingest]
  end

  BUS[[Kafka event backbone<br/>+ schema registry]]
  EDGE[Edge connector<br/>plant DMZ]

  WEB & SFT & MOB --> GW
  EXT --> GW
  AGT --> AGW
  GW --> BFF
  GW --> Platform
  GW --> Domain
  AGW --> Domain
  GW -. token validation .-> KC
  Platform <--> BUS
  Domain <--> BUS
  BFF <-- events --> BUS
  EDGE --> TEL
```

Each service has its **own PostgreSQL database** (TimescaleDB for telemetry) and its own deployment, autoscaling policy, dashboards and on-call ownership.

## 9.5 Communication rules

| Interaction | Mechanism | Rules |
|-------------|-----------|-------|
| Client → service | REST via gateway (unchanged public API `/api/v1/...`; gateway routes by path prefix) | OpenAPI per service; aggregated docs portal |
| Screen composition | experience-bff (REST) | BFF reads its **own projections** built from events, not fan-out on every request; fan-out only for detail pages (≤ 3 parallel calls, 300 ms budget) |
| Service → service (query) | REST with generated clients (internal), mTLS | Timeout 1 s, 2 retries with jitter (idempotent GETs only), circuit breaker; caller must have a degraded behaviour |
| Service → service (command) | **Event or explicit command message on Kafka** (`<service>.commands` topic) | Preferred for anything that can be asynchronous |
| Synchronous command (exception) | REST with `Idempotency-Key` | Allowed only where the user must see the outcome immediately and the callee is the owner (e.g. production → inventory `reserve` at release). Max one hop |
| Notifications to UI | SSE from experience-bff | Driven by events |

**Why REST internally (not gRPC):** a single toolchain (OpenAPI, generated clients, problem+json errors), payloads that are readable in traces, and the same contracts agents use. gRPC remains an option for the high-throughput telemetry → resources path in Phase 5.

## 9.6 Data architecture in a service world

### Database per service

- Each service owns a PostgreSQL **database** with its own credentials. In early environments these are separate databases on **one shared Postgres cluster per environment** (cost); large tenants and hot services move to dedicated clusters without code change.
- **Hosted on Supabase:** a Supabase project provides one database, so services share a project per environment with **schema-per-service + role-per-service** (`MOM_DATABASE_PLATFORM_SCHEMA`, per-service grants and RLS), and move to their own project when needed. See [runbooks/supabase.md](runbooks/supabase.md).
- Per service there are still three roles (`owner`, `app` with RLS, `system`), same as today. **RLS multi-tenancy, append-only ledgers, the outbox and audit are implemented in every service through the service kit.**
- **No cross-service FKs.** References are UUIDs plus a **local reference projection** that validates existence and status:

| Service | Local reference projections (from events) |
|---------|------------------------------------------|
| production | `item_ref`, `bom_snapshot` (on demand at release), `routing_snapshot`, `work_center_ref`, `machine_state_ref`, `worker_ref` |
| inventory | `item_ref` (tracking mode, base UoM, status), `location` (own), `site_ref` |
| maintenance | `machine_ref`, `item_ref` (spares), `worker_ref` (skills) |
| resources | `site/area/line_ref`, `calendar_ref` |
| planning | most domain projections (it is the "read everything" service) |

- **Bootstrapping a projection** uses compacted Kafka topics (`mom.product_definition.item.state` keyed by item id with the latest snapshot). A new service or a rebuilt projection replays the topic. This is *event-carried state transfer*.
- **Snapshot at the boundary.** At release, production calls product-definition **once** (sync) for the exact BOM/routing version and stores it as the order snapshot. This is the same rule as Report 4 §4.4, now also a resilience feature.

### Cross-service reads and reporting

- **Operational screens:** BFF projections (e.g. `dispatch_list_view` = operations + machine state + material readiness + operator skills), updated within seconds by events.
- **Analytics/KPIs:** performance-service and planning-service own their projections. The tenant-wide analytical store (Phase 4+) is fed from **Kafka topics** directly (Kafka Connect → Parquet/Iceberg), which is simpler than CDC from 15 databases.
- **Trace queries** (genealogy) stay inside inventory-service. It records production order/operation ids on genealogy edges, and the BFF enriches the results.

### Consistency expectations (documented per screen)

| Data | Consistency |
|------|-------------|
| Within one aggregate/service | Strong (ACID) |
| Projections in other services / BFF | Eventual, typically < 2 s; the UI shows "updating…" on version mismatch |
| Stock availability at release | Strong for the reservation itself (owner service, synchronous) |
| KPIs | Eventual (seconds to minutes) |

## 9.7 Cross-service consistency: sagas

**Toolkit (in the service kit):** transactional **outbox → Kafka**; **inbox** (processed-event table) for idempotent consumers; **process manager** (saga state table + timeouts) for orchestrated sagas; **compensating commands** declared per command (the same reversibility metadata as Report 5 §5.5).

**Key design pattern — reserve-then-consume:** stock for a production order is **reserved (hard-allocated)** in inventory at release. Consumption at confirmation is then made against a reservation that the inventory service has already guaranteed, so the asynchronous consumption step *cannot fail for availability reasons*. That removes the most dangerous compensation case (un-confirming production because stock vanished).

### Saga 1 — Release production order (orchestrated by production-service)

```mermaid
sequenceDiagram
  autonumber
  participant P as production-service
  participant WF as workflow-service
  participant PD as product-definition
  participant I as inventory-service
  P->>P: ReleaseProductionOrder (local: status=RELEASING, saga started)
  P->>WF: evaluate policy production_order.release (sync, cached)
  alt approval required
    WF-->>P: required → ApprovalRequest created (async)
    Note over P,WF: order stays RELEASING; continues on approval.granted event
  end
  P->>PD: get BOM/routing version (sync, once) → store snapshot
  P->>I: POST /reservations:batch (sync, Idempotency-Key = saga id)
  alt all reserved
    I-->>P: reservations created (also published as events)
    P->>P: status=RELEASED, emit production_order.released
  else shortage
    I-->>P: 409 INSUFFICIENT_AVAILABILITY (+ shortage lines)
    P->>P: status back to PLANNED, emit material.shortage_detected
  end
  Note over P,I: Timeout/crash → process manager retries with same key,<br/>or compensates: inventory ReleaseReservations(saga id)
```

`RELEASING` is a new transient state (added to Report 4 §4.6), visible in the UI as "Releasing…".

### Saga 2 — Operation confirmation with backflush (choreographed)

1. **production-service:** `RecordConfirmation` (local tx: confirmation, operation quantities, WIP) → event `operation.confirmation_recorded.v1` carrying the **material consumption lines** (item, qty, reservation id) and `output` request if final.
2. **inventory-service** (consumer, idempotent by confirmation id): posts issue transactions against the reservations, creates the output lot + genealogy links → `material.consumed.v1`, `production.output_received.v1` (with the lot number).
3. **production-service** consumes those to mark the confirmation `materials_posted` and to show the output lot.
4. **workforce-service / resources-service** consume the same confirmation and operation events for labor logs and machine state.
5. **Failure path:** if inventory rejects (e.g. lot blocked by quality in the meantime) → `material.consumption_failed.v1` → production flags the confirmation for **supervisor exception handling** (the same exception queue as offline replays). Confirmations are never silently reverted.

**Terminal latency:** the operator gets an immediate response from production-service. Material posting finishes within seconds, and the terminal shows a small "materials posted ✓" indicator via SSE.

### Saga 3 — Breakdown → maintenance → recovery (choreographed)

Terminal "Machine down" → **resources-service** `ReportMachineBreakdown` (state `UNPLANNED_STOP`) → `machine.breakdown_reported` → **production-service** pauses the running operation; **maintenance-service** creates a request and auto-converts it to an MWO per policy → `mwo.started` → **resources** sets state `MAINTENANCE` → `mwo.verified` → **resources** sets `IDLE` → the operator resumes. Each step is a local command reacting to an event, so no orchestrator is needed.

### Saga 4 — Approval for any command (cross-cutting)

The originating service evaluates the policy via workflow-service (sync, cached for 60 s). If approval is required, it stores the **pending command** locally (status `AWAITING_APPROVAL`) and emits `approval_requested`. workflow-service runs the approval lifecycle and emits `approval.granted/rejected`. The originating service re-validates and executes the stored command (or discards it). This preserves Report 3's single approval mechanism for humans and agents, now across services.

### Saga 5 — Goods receipt → inspection → lot release (Phase 3B, choreographed)

inventory `goods.received` (lot status `quarantine`) → quality creates an inspection lot → `inspection.passed` → inventory `ChangeLotStatus(available)`. Or `inspection.failed` → NCR → disposition commands go back to inventory/procurement.

## 9.8 Event backbone (Kafka)

| Topic design | Rule |
|-------------|------|
| Domain event topics | `mom.<service>.<aggregate>.events.v1`, key = aggregate id, value = CloudEvents JSON (envelope unchanged from Report 4 §4.8), tenant id and trace context in headers |
| State (compacted) topics | `mom.<service>.<aggregate>.state.v1`: latest snapshot per key, for reference projections and bootstrapping |
| Command topics | `mom.<service>.commands.v1`, for asynchronous cross-service commands |
| Retry / DLQ | `<consumer-group>.retry.<n>` and `<consumer-group>.dlq`, with a reprocessing UI in integration-service |
| Partitions | 12 per event topic initially (ordering per aggregate); increase per service as needed |
| Retention | Event topics 30 days on brokers + **infinite archive** to object storage (Parquet, for replay and AI); state topics compacted forever |
| Schemas | Schema registry (Apicurio or Confluent) with **JSON Schema**, compatibility `BACKWARD_TRANSITIVE`, checked in CI before deploy |
| Multi-tenancy | Shared topics with a tenant header (cost-efficient); dedicated topic sets only for enterprise isolation deals |

**Kafka vs. NATS (revised from ADR-006):** with 12–20 services exchanging events from day one, we need **log compaction** (reference data), **replay**, consumer-group scaling, Kafka Connect (analytics lake, ERP/CDC connectors) and the Debezium ecosystem. Kafka is the better fit. Use **Redpanda** (Kafka API, single binary) for local dev and CI, and **managed Kafka** (MSK, Confluent Cloud, Aiven) or **Strimzi** in production. NATS stays an option for edge-side messaging only.

**Outbox publishing:** each service runs the outbox relay (already implemented) with a Kafka publisher. Debezium's outbox event router is an alternative for services with very high event rates.

## 9.9 Security across services

- **North–south:** the gateway validates Keycloak JWTs (signature, audience, expiry) and forwards the token. **Services validate it again** (zero trust, no trust in the network position).
- **East–west:** a service mesh (**Linkerd**) provides mTLS between pods, plus Kubernetes NetworkPolicies (deny-all by default; allow-lists per service).
- **Service identity:** each service has its own Keycloak client. Calls made on behalf of a user use **token exchange** (RFC 8693) so the downstream service sees the original user *and* the calling service. Background reactions to events act as the service principal and carry the original actor in the event envelope for audit.
- **Permissions:** role→permission templates come from organization-service, cached in each service via the compacted topic. Each service enforces its own `module.resource.action` permissions with the shared policy library.
- **Secrets:** External Secrets Operator + cloud KMS/Vault. Per-service DB credentials, rotated.
- **Kafka ACLs:** a service may write only its own topics and read the topics it declares.

## 9.10 Observability and operations

- **OpenTelemetry is mandatory** in the service kit: traces across HTTP and Kafka (trace context in message headers); `correlation_id` = trace id.
- **Golden signals per service** plus **saga dashboards** (stuck sagas, consumer lag, DLQ depth, reservation/consumption mismatch).
- **Business reconciliation jobs** run across services (e.g. production confirmations vs. inventory issues per order) and alert on drift.
- **SLOs:** command p95 < 300 ms; event propagation p95 < 2 s; consumer lag < 5 s at peak; terminal round-trip < 1 s.
- **Runbooks** per saga (how to replay, compensate, or resolve exceptions).

## 9.11 Platform and infrastructure

| Concern | Choice |
|---------|--------|
| Orchestration | Kubernetes (managed EKS/AKS/GKE); **k3s** for on-prem/hybrid |
| Packaging | One Helm chart template (`charts/mom-service`) + per-service values |
| Delivery | **GitOps with Argo CD**; per-service image tags; progressive delivery (Argo Rollouts canary) for domain services |
| Gateway | Kong (DB-less) or Envoy Gateway; config in Git |
| Mesh | Linkerd (lightweight mTLS, retries, golden metrics) |
| Event backbone | Managed Kafka / Strimzi; Redpanda in dev/CI; schema registry |
| Databases | Managed PostgreSQL clusters; DB per service; TimescaleDB for telemetry |
| Object storage | S3 / MinIO |
| Identity | Keycloak (HA) |
| Observability | OTel Collector → Grafana (Tempo, Loki, Mimir/Prometheus); Sentry |
| Local development | `docker compose` for infrastructure (Postgres, Redpanda, Keycloak, MinIO) + **Tilt** to run only the services you work on, the others from published images |
| Environments | dev, staging, prod; **ephemeral preview environments** per PR for the services changed (namespaces) |

## 9.12 Code organisation

**Monorepo** (atomic changes to contracts and services, shared tooling, independent deployment through path-filtered CI):

```
libs/
  mom-kernel/            # existing kernel: ids, clock, errors, Quantity, StateMachine, AggregateRoot
  mom-service-kit/       # command bus, approval gate client, outbox→Kafka relay, inbox consumer,
                         # tenant/RLS sessions, auth (JWT, token exchange), problem+json, pagination,
                         # health, OTel, saga/process-manager, reference-projection helpers
  mom-contracts/         # Zod schemas for REST bodies and events (shared by services and web)
services/
  organization/  workflow/  notification/  document/  audit/  integration/
  product-definition/  resources/  workforce/  inventory/  production/  maintenance/
  quality/  procurement/  costing/  planning/  performance/  telemetry-ingest/
  experience-bff/  agent-gateway/
edge/connector/
frontend/                # apps/web, apps/shopfloor, packages/ui, packages/api-client
deploy/charts/mom-service, deploy/gitops/<env>/
tools/service-template/  # copier template: new service with all conventions
```

**Mapping the code already written:**

| Today (backend/) | Becomes |
|------------------|---------|
| `mom/kernel/*` | `libs/mom-kernel` (unchanged) |
| `platform/commands`, `events`, `audit`, `db`, `identity`, `api` | `libs/mom-service-kit` (bus, outbox, audit, RLS session, auth, errors, pagination). The relay gets a Kafka publisher, and an inbox consumer is added |
| `platform/org` (tenant, site) | `services/organization` |
| `modules/product_definition` | `services/product-definition` (first domain service; template reference) |
| Migration 0001 | Split: per-service migrations (each service: its tables + outbox/audit/idempotency/inbox + RLS + grants) |
| Integration tests | Kit tests + per-service component tests |

Each service keeps the **hexagonal layout already in use** (domain / application / infrastructure / api), and the ESLint boundary rules cover each service.

**Versioning:** libs use semver and are published to an internal package index. Services pin kit versions and are upgraded by Renovate. Contract packages are generated from the schema registry.

## 9.13 Testing strategy (revised)

| Level | Scope | Tooling |
|-------|-------|---------|
| Unit | Domain logic per service | Vitest, fast-check |
| Service component | One service with real Postgres + Redpanda; other services stubbed | Testcontainers; event fixtures |
| **Event contract** | Producer schemas stay compatible; consumers validate against registered schemas | Schema registry compatibility check in CI |
| **API contract** | Consumer-driven contracts for every sync call (production→inventory, production→product-definition, BFF→services) | Pact + Pact Broker; `can-i-deploy` gate |
| Saga tests | Happy path, timeouts, duplicates, reordering, crash-in-the-middle | Component tests with fault injection |
| End-to-end | MVP scenarios A–C (Report 7) only, in a preview environment | Playwright + API scripts |
| Resilience | Kill pods, partition Kafka, slow dependencies | Chaos Mesh in staging |
| Performance | Per service + end-to-end terminal path | k6 |

## 9.14 Effect on agentic readiness (Report 5)

Microservices strengthen the Layer 2 story:
- Agents and ML pipelines subscribe directly to **Kafka topics** (through the agent gateway's ACL-controlled consumer groups) instead of webhooks.
- The **agent-gateway** becomes a natural service: it enforces autonomy policies and routes commands to the owning services. Recommendation records live in workflow-service.
- The **site snapshot API** is served by experience-bff (or a dedicated `factory-state` projection service if load requires).
- The **event archive** (Parquet) and state topics give ML training data without touching OLTP databases.

## 9.15 Revised roadmap and team

### Staffing (minimum viable for microservices)

| Role | Monolith plan | Microservices plan |
|------|--------------|-------------------|
| Tech lead / architect | 1 | 1 |
| Backend engineers | 4–5 | **6–7** (organised in 2 stream-aligned squads) |
| Platform / SRE engineers | 0.5 | **2** (K8s, Kafka, GitOps, observability, service kit) |
| Frontend | 2 | 2 |
| QA / test automation | 1 | 1–2 (contract + saga testing) |
| Product owner (manufacturing) / UX | 1 / 0.5 | 1 / 0.5 |
| **Total** | ~10 | **~14** |

**Team topology:** *Platform team* (service kit, infra, gateway, organization, workflow, notification, document, audit, integration). *Squad Execution* (product-definition, production, resources, workforce, experience-bff). *Squad Operations* (inventory, maintenance; later quality, procurement, costing). Planning, performance and telemetry are assigned in Phase 4/5.

With ~10 people instead of 14, add **~35–40%** to the timeline below.

### Phases (replaces Report 6 §6.2 timeline)

```mermaid
gantt
  title MOM microservices roadmap (team of ~14, indicative)
  dateFormat YYYY-MM-DD
  axisFormat %b %Y
  section Foundation
  Phase 0 Discovery + service boundaries     :p0, 2027-01-04, 5w
  Phase 1 Platform + service kit + infra     :p1, after p0, 14w
  section MVP
  Phase 2 Core manufacturing services        :p2, after p1, 16w
  Phase 3A Maintenance + hardening           :p3a, after p2, 8w
  MVP pilot                                  :milestone, m1, after p3a, 0d
  section Expansion
  Phase 3B Quality, procurement, costing     :p3b, after p3a, 12w
  Phase 4 Planning & performance             :p4, after p3b, 12w
  Phase 5 Telemetry, edge, ERP connectors    :p5, after p3b, 14w
  Phase 6 Agent gateway & readiness          :p6, after p4, 10w
```

The MVP is in pilot about **11 months** after start (vs. ~9 for the monolith).

| Phase | Services delivered | Additional microservice work | Exit criteria (in addition to Report 6) |
|-------|-------------------|------------------------------|----------------------------------------|
| **0** (5 w) | — | Validate service boundaries with event storming; define sync calls and sagas; ADRs for Kafka, gateway, mesh, schema registry | Context map with every cross-service interaction classified (event / sync query / sync command) |
| **1** (14 w) | api-gateway, organization, workflow, notification, document, audit, integration (webhooks only), product-definition (items), experience-bff (shell) | K8s + GitOps + Kafka + schema registry + Keycloak + Linkerd + OTel; **service kit** (extracted from today's code + Kafka relay + inbox + saga manager + token exchange); service template; per-service CI/CD; Pact broker; preview environments | A new service can be generated from the template and deployed to staging in < 1 day; tracing spans gateway → service → Kafka → consumer; tenant isolation suite runs per service |
| **2** (16 w) | product-definition (BOM, routing), resources, workforce, inventory, production; BFF projections (dispatch list, WIP, machine board) | Release saga, confirmation/consumption saga, reference projections, reconciliation jobs | Scenario A end-to-end; zero drift between confirmations and inventory issues over a 24 h soak; consumer lag < 5 s at 200 terminals |
| **3A** (8 w) | maintenance; breakdown saga; approval points live across services | Chaos tests on sagas; runbooks; DR drill per database | MVP acceptance (Report 7 §7.9) + saga runbooks validated |
| **3B** (12 w) | quality, procurement, costing | Receipt→inspection→release saga; cost roll-up from events | As Report 6 |
| **4** (12 w) | planning + scheduler-workers, performance | Analytical lake via Kafka Connect | As Report 6 |
| **5** (14 w) | telemetry-ingest, edge-connector, integration (ERP connectors) | gRPC/stream ingest path; TimescaleDB | As Report 6 |
| **6** (10 w) | agent-gateway (+ MCP facade), recommendations in workflow | Agent consumer groups with Kafka ACLs | As Report 6 |

### MVP sprint plan (replaces Report 7 §7.8)

Two-week sprints. Sprints 1–7 = Phase 1, 8–15 = Phase 2, 16–19 = Phase 3A.

| Sprint | Platform team | Squad Execution | Squad Operations |
|--------|--------------|-----------------|------------------|
| S1 | K8s clusters, Argo CD, Kafka/Redpanda, Postgres, Keycloak; extract `mom-kernel` + `mom-service-kit` from current code | Frontend monorepo + app shell | Context map & event catalog in schema registry |
| S2 | Kit: Kafka outbox relay, inbox consumer, OTel, JWT/token exchange; service template | **product-definition-service** from existing code (items) on the template | organization-service: tenants, sites, hierarchy |
| S3 | Gateway routes, Linkerd mTLS, per-service CI/CD, Pact broker | experience-bff shell, SSE | organization: UoM, reason codes, calendars, shift patterns, compacted state topics |
| S4 | workflow-service: policies, approval requests, policy-eval API with caching | Admin UI: sites, reason codes, calendars | Kit: reference-projection helper; tenant isolation suite per service |
| S5 | notification-service, audit-service | Approval inbox UI | document-service (S3, versions) |
| S6 | integration-service: webhooks, DLQ UI; preview environments | Import framework (CSV) in product-definition | Kit: saga/process-manager + pending-command (approval) support |
| S7 | Hardening, dashboards, chaos baseline | **Phase 1 exit demo** | **Phase 1 exit demo** |
| S8 | Platform support, perf baseline | product-definition: BOM + explosion, routing | resources-service: work centers, machines, state intervals |
| S9 | | production-service: orders lifecycle, snapshot | inventory-service: locations, lots, ledger, receipts/transfers |
| S10 | | production: **release saga** (Pact with inventory) | inventory: reservations API, availability, genealogy |
| S11 | | production: operations, dispatch, confirmations | workforce-service: workers, skills, shifts, labor logs |
| S12 | | BFF dispatch-list / WIP projections; terminal T2–T4 | inventory: consumption & output consumers (**confirmation saga**) |
| S13 | | Terminal offline queue, holds, reversals | resources: reactions to op start/stop; downtime reasons |
| S14 | Reconciliation jobs, saga dashboards | Substitution request (approval across services) | Cycle counts, labels |
| S15 | Soak + load test (200 terminals) | **Scenario A end-to-end** | **Phase 2 exit** |
| S16 | DR drill per DB | Maintenance UI (board, MWO detail) | **maintenance-service**: requests, MWOs, breakdown saga |
| S17 | Chaos tests on sagas | Technician mobile, PM calendar | PM plans + generator, spare parts via inventory |
| S18 | Runbooks, alerting | Dashboards (BFF projections) | **Scenario B and C** end-to-end |
| S19 | Pen test fixes, perf | Polish, i18n | Hardening → **MVP acceptance** → pilot |

## 9.16 Risks specific to microservices

| Risk | Mitigation |
|------|-----------|
| Distributed monolith (lock-step deploys) | Pact `can-i-deploy`, schema compatibility gates, rule "deploy against previous neighbours" |
| Saga bugs cause data drift | Reserve-then-consume, idempotent inbox, reconciliation jobs, saga dashboards, runbooks |
| Platform work starves features | Dedicated platform team; feature squads start on the template from sprint 2 |
| Kafka operational complexity | Managed Kafka in production; Redpanda locally; limited topic patterns |
| Debugging across services | Mandatory OTel; correlation id in every log; trace links in the audit UI |
| Cost for small SaaS tenants | Shared clusters, shared topics with tenant header, scale-to-minimum for low-traffic services |
| On-prem/hybrid deployments become heavy | "Compact profile": the same images on k3s with Redpanda and one Postgres; minimal replica counts |
| Shop-floor latency through multiple hops | Terminal talks to BFF + production only on the hot path; materials posted asynchronously with visible status |

## 9.17 Revised architecture decisions

| ADR | Decision | Replaces |
|-----|----------|----------|
| ADR-001r | **Microservices**, one per bounded context with deliberate merges; database per service | ADR-001 (modular monolith) |
| ADR-006r | **Kafka** (+ schema registry, JSON Schema, compacted state topics); Redpanda for dev/CI | ADR-006 (outbox + NATS) |
| ADR-013 | Async-first; at most one synchronous hop on write paths; REST internally | new |
| ADR-014 | Sagas with reserve-then-consume; outbox + inbox in every service via the service kit | new |
| ADR-015 | API gateway + experience-bff; public `/api/v1` paths unchanged | new |
| ADR-016 | Kubernetes + Argo CD GitOps + Linkerd mTLS + OTel mandatory | refines §3.10 |
| ADR-017 | Monorepo with shared libraries (`mom-kernel`, `mom-service-kit`, `mom-contracts`); no shared services for shared code | new |
| ADR-002–005, 007–012 | Unchanged (ISA-95, RLS tenancy now per service, commands, ledgers, state machines, OT boundary, agent principals, UUIDv7, ERP integration) | — |

## 9.18 Superseded sections in earlier reports

| Report | Section | Status |
|--------|---------|--------|
| README | D1, D5 decisions | Updated to point here |
| 3 | §3.1 (pattern), §3.2 (containers), §3.3 "in-process vs asynchronous" and "cross-module atomic writes", §3.5 "one database with schema per module", §3.8 broker choice, §3.10 deployment | Superseded by §9.4–9.11 |
| 4 | §4.2 cross-module FKs; §4.5 "one DB transaction" rows for confirmation/backflush | Superseded by §9.6–9.7. Within-service integrity rules still apply. Production order adds the `RELEASING` transient state |
| 6 | §6.2 timeline, phase durations and staffing; Phase 1 scope | Superseded by §9.15. Per-phase feature content, testing and completion criteria still apply |
| 7 | §7.8 implementation sequence | Superseded by §9.15. Scope, endpoints, screens, scenarios and acceptance criteria are unchanged |
| 8 | Message broker row, ADR-001/ADR-006, background jobs (Postgres queue stays *per service*) | Superseded by §9.8, §9.17 |
