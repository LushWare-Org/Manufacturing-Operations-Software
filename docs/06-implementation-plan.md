# Report 6 — Overall Implementation Plan

> **Timeline, staffing and Phase 1 scope are superseded by [Report 9 §9.15](09-microservices-architecture.md#915-revised-roadmap-and-team)** (microservices: ~14 people, MVP in ~11 months, Phase 1 adds the service kit, Kubernetes/GitOps, Kafka and the platform services). The feature content, technical approach, testing and completion criteria of each phase below still apply, and Report 9 adds microservice-specific exit criteria.

## 6.1 Refinements to the proposed phases

| Proposed | Refinement | Reason |
|----------|-----------|--------|
| — | **Add Phase 0: Discovery & design partners** | Factory workflows vary. Validating with 2–3 real plants before coding the domain prevents costly rework |
| Phase 1 "common workflows" | Phase 1 also builds the **command bus, outbox/event log, audit, idempotency and the approval engine** | These are the agent-readiness foundations. Retrofitting them across 10 modules later is very expensive |
| Phase 2 includes workforce in full | Phase 2 includes only the **workforce needed for execution** (workers, skills, shifts, labor logs) | Keeps the MVP critical path short |
| Phase 3 = maintenance + procurement + quality + approvals + cost | Split: **Phase 3A** (essential maintenance + approval points in use + pilot hardening = **MVP release**) and **Phase 3B** (quality, procurement, costing) | Delivers a usable MVP sooner. Maintenance is the module most tightly coupled to machine availability, so it belongs with the MVP |
| Phase 4 OEE | Data for OEE is **captured from Phase 2** (state intervals, counts). Phase 4 builds the calculations and dashboards | OEE needs history; start collecting early |
| Phase 5 "APIs, event infrastructure" | APIs and events already exist from Phase 1. Phase 5 = **edge connectivity, telemetry, broker, ERP connectors** | Avoids treating the API as an afterthought |
| Phase 6 | Phase 6 = **Agent Gateway, autonomy policies, recommendations, MCP facade, data-readiness scoring, sandbox** | Hardening, not foundation |

## 6.2 Timeline overview

Assumed team: **1 tech lead/architect, 4–5 backend, 2 frontend, 1 QA/automation, 0.5 DevOps, 1 product owner with manufacturing domain knowledge, 0.5 UX**. Durations are estimates and should be re-baselined after Phase 0.

```mermaid
gantt
  title MOM Platform roadmap (indicative)
  dateFormat YYYY-MM-DD
  axisFormat %b %Y
  section Foundation
  Phase 0 Discovery & design partners  :p0, 2027-01-04, 4w
  Phase 1 Platform foundation          :p1, after p0, 10w
  section MVP
  Phase 2 Essential manufacturing      :p2, after p1, 14w
  Phase 3A Maintenance + MVP hardening :p3a, after p2, 8w
  MVP pilot (design partners)          :milestone, m1, after p3a, 0d
  section Expansion
  Phase 3B Quality, procurement, cost  :p3b, after p3a, 12w
  Phase 4 Planning & performance       :p4, after p3b, 12w
  Phase 5 Industrial integration       :p5, after p3b, 14w
  Phase 6 Agentic readiness            :p6, after p4, 10w
```

The MVP is in pilot about **9 months** after start. Phase 5 can run partly in parallel with Phase 4 if a dedicated integration engineer is added.

---

## Phase 0 — Discovery & Design Partners (4 weeks)

- **Features:** none (no production code). Deliverables are knowledge and decisions.
- **Activities:**
  - Recruit 2–3 design-partner plants (ideally metal fabrication/job-shop + discrete assembly).
  - Gemba walks: map actual flows (order → traveler → floor → stores → shipping), downtime handling, maintenance requests, and their current data (spreadsheets, ERP exports).
  - Confirm the system-of-record stance (ERP-led vs. MOM-led), terminal hardware, network conditions and shift patterns.
  - Resolve open questions from the [README](README.md) (FSM stack reuse, deployment model).
  - Event-storming workshops per bounded context → validated command and event lists.
  - Clickable prototypes of the shop-floor terminal, tested with real operators.
  - Technical spikes: RLS performance with representative data; outbox relay throughput; offline PWA queue.
- **Deliverables:** validated domain glossary; event-storming boards; prioritised MVP backlog; UX prototypes; ADRs for stack and tenancy; data migration templates (items, BOMs, routings, stock).
- **Completion criteria:** design partners have signed off on the three MVP scenarios (Report 7 §7.6); architecture decision records are accepted.

## Phase 1 — Core Platform Foundation (10 weeks)

| Area | Implementation approach |
|------|------------------------|
| Repo & tooling | pnpm + Turborepo monorepo (packages, services, apps); ESLint boundary rules; pre-commit; CI (lint, type check with TypeScript strict, tests, OpenAPI diff, event schema compatibility check); container builds; dev environment via Docker Compose |
| Shared kernel | `Quantity` (value + UoM with conversion), `Money`, UUIDv7 IDs, `Clock` abstraction (testable time), domain event base, aggregate base with versioning, `Result`/error code catalog |
| Identity & Access | Keycloak realm per environment; tenant ↔ org mapping; principals (user/integration/device; agent kind reserved); roles, permissions, scoped assignments; permission check middleware; shop-floor device registration + badge/PIN session flow |
| Org & Site model | Tenant → enterprise → site → area → line → work center skeleton (work center details come in Phase 2); site time zone; site calendars |
| Command infrastructure | Command bus; middleware chain (authN, authZ+scope, idempotency, approval policy, audit, transaction/UoW); `dry_run` support; error → RFC 9457 mapping |
| Events | Outbox table, relay worker (LISTEN/NOTIFY + polling), in-process subscriber registry, webhook delivery with HMAC/retries/DLQ, CloudEvents envelope, JSON Schema registry folder, AsyncAPI generation |
| Audit | `audit_record` and `state_transition_log` written by middleware; audit viewer API |
| Workflow & approvals | State machine library (declarative transitions + guards + hooks); approval policy model (condition expressions via a safe expression language, e.g. CEL), approver rules (role/scope/specific user/manager-of), SLA & escalation jobs, approval inbox API, delegation |
| Configuration | UoM + conversions, numbering sequences, reason code catalogs, custom fields (JSON Schema), production calendars & shift patterns (the pattern definitions) |
| Documents | Upload/download via pre-signed URLs, versions, entity links |
| Notifications | In-app + email channels, subscriptions from events, templates |
| Background jobs | Postgres-backed queue with transactional enqueue, scheduled (cron) jobs, job resource API |
| Frontend shell | App shell, auth, navigation, design system (`packages/ui`), generated API client, generic list/detail/form patterns, admin console (users, roles, sites, reason codes, calendars, approval policies) |
| Observability & deploy | OpenTelemetry, structured logs, Sentry; staging deploy on Kubernetes via Helm; DB migrations pipeline |

- **Dependencies:** Phase 0 ADRs.
- **Development order:** kernel → IAM/tenancy + RLS → command bus + audit + outbox → config → approvals/state machines → documents/notifications → admin UI.
- **Database:** `platform_*` schemas; RLS policies; append-only grants on audit/outbox; partitioning templates.
- **API:** `/auth/*`, `/tenants`, `/sites`, `/users`, `/roles`, `/reason-codes`, `/uoms`, `/calendars`, `/approval-policies`, `/approval-requests`, `/documents`, `/webhook-subscriptions`, `/audit`, `/jobs`.
- **Testing:** unit tests for kernel, state machine and policy evaluation (property-based for UoM conversion); integration tests on real Postgres (Testcontainers); **tenant isolation test suite** (every endpoint is called cross-tenant and must return 404); idempotency replay tests; outbox exactly-once-effect tests under crash injection.
- **Deliverables:** a deployable platform with admin UI. A *sample "hello" module* demonstrates the full command → event → webhook → audit path and serves as the template for domain modules.
- **Completion criteria:** a reference module passes all architecture fitness tests (import contracts, RLS, idempotency, audit coverage = 100% of commands); p95 command latency < 150 ms on staging; developer docs for "how to add a module".

## Phase 2 — Essential Manufacturing Infrastructure (14 weeks)

**Build order (respects dependencies):**

1. **Product & Process Definition (weeks 1–4):** items, variants (template + attributes), UoM conversions per item, BOM (versioned, multi-level, explosion service with cycle detection), routing (sequential), manufacturing definitions, where-used, CSV import with validation report.
2. **Resources (weeks 2–5, parallel):** work centers (capacity, calendar, cost rates), work center groups, machines (registry, hierarchy, criticality, documents, capabilities), machine state service (current state + contiguous interval ledger with exclusion constraint), downtime events and reason assignment, meters.
3. **Inventory (weeks 4–9):** warehouses/locations (including WIP per work center), lots/serials, transaction ledger + balance projection with locking, receipts (non-PO), issues, returns, transfers, adjustments (approval point), reservations, lot status, genealogy links and trace queries (recursive CTE), cycle counts (basic), label printing (ZPL templates).
4. **Workforce (weeks 5–8):** workers (linked to users or badge-only), skills & certifications, shift instances generated from patterns, rosters, availability query, labor time logs.
5. **Production Execution (weeks 7–14):** production orders (create/confirm/plan/release with snapshot), material availability check, reservations on release, operations lifecycle, dispatch list per work center (manual sequencing), confirmations (partial, scrap/rework with reasons), manual issue + backflush, output receipt with lot creation and genealogy, holds, completion with WIP reconciliation, close, reversals.
6. **Shop-floor terminal (weeks 8–14):** work-center login, dispatch list, start/pause/complete, quantity reporting, scrap reasons, material scan-to-issue, machine down button, downtime reason prompt, work instruction viewer, offline queue.

- **Technical approach highlights:**
  - Backflush and confirmations run in one unit of work across Production → Inventory (via the inventory command handler) with ordered balance locking.
  - BOM explosion is a pure domain service, heavily unit-tested with fixtures (phantoms, scrap factors, UoM conversions, effectivity dates).
  - Machine state changes triggered by operation start/stop go through the Resources command `RecordMachineStateChange` (source=`operator`), the same path the edge connector will use later.
- **Database:** `product_definition`, `resources`, `inventory`, `workforce`, `production` schemas; exclusion constraints; partitioned ledgers.
- **API:** as in Report 2 per module; dispatch list and WIP read models; SSE stream for terminal updates.
- **Testing:** scenario tests (Given-When-Then over commands and events) for every workflow in Report 7 §7.6; concurrency tests (parallel issues of the same lot; double confirmations); genealogy trace correctness on generated multi-level data; terminal E2E tests (Playwright) including offline replay; load test: 200 concurrent terminals at 1 confirmation/min each.
- **Deliverables:** an order can be planned, released, executed, consumed and completed with full lot genealogy, with downtime recorded.
- **Completion criteria:** scenario suite green; stock ledger reconciliation = 0 drift after a 24-hour soak test; trace query < 2 s for 5 levels / 10k links; usability test with ≥ 5 real operators (task success ≥ 90% without help).

## Phase 3A — Essential Maintenance & MVP Hardening (8 weeks)

- **Features:** maintenance requests (including from the terminal breakdown button), MWOs (lifecycle, tasks/checklists, technician assignment with skill check, spare parts reservation/issue, labor logs, failure codes, verification), PM plans (calendar + meter based; generator job), maintenance history per asset, planned-stop windows visible on machine calendars; approval points live (`production_order.release`, `stock.adjust`, `mwo.approve`, `material.substitute`); notifications; basic dashboards (WIP, machine status board, open MWOs, downtime by reason); data import tooling for go-live; pilot support tooling (impersonation with audit, data correction via reversal commands).
- **Dependencies:** Resources, Inventory, Workforce (Phase 2).
- **Testing:** breakdown-to-recovery E2E; PM generation over simulated 12 months (time-travel tests using the `Clock` abstraction); security pen test (external); backup/restore drill.
- **Completion criteria:** MVP acceptance criteria (Report 7 §7.9) met; pilot deployed at design partners.

## Phase 3B — Quality, Procurement & Costing (12 weeks)

| Capability | Approach |
|-----------|----------|
| **Quality** | Inspection plans and characteristics; event-driven inspection lot creation (receipt, operation, final); results entry on terminal and back office; automatic lot quarantine/release; NCR with dispositions issuing commands (rework order, scrap, return to vendor); CAPA-lite; defect Pareto |
| **Procurement** | Mode switch (ERP-led / MOM-led); suppliers + supplier items; requisitions (manual, reorder-point job, MWO spare part); approvals by value thresholds; POs with PDF output and email; goods receipt against PO (partial, lot capture, to quarantine if inspection required); returns; supplier OTIF metrics. RFQ/quotation comparison at the end of the phase if partners need it |
| **Costing** | Standard cost roll-up (multi-level, with work-center rates); actual cost collection per order from ledgers; variance analysis; maintenance cost per asset; export of cost postings/journals to accounting (CSV + first connector) |

- **Completion criteria:** incoming inspection → release → consumption traced end-to-end; PO-to-receipt cycle live at one partner; order cost reconciles with ledgers to the cent.

## Phase 4 — Planning & Performance (12 weeks)

| Capability | Approach |
|-----------|----------|
| Demand | Demand lines (from ERP or manual), simple forecast entry |
| MRP-lite | Nightly + on-demand run job: multi-level netting with lead-time offsetting and lot-sizing; output planned orders and requisition proposals; exception messages (expedite, defer, cancel) |
| Capacity | Load vs. capacity per work center per day/shift bucket (projection); overload heatmap |
| Scheduling | Built-in heuristic finite scheduler (priority-rule dispatching, forward/backward) behind the **`Scheduler` port** with `SchedulingProblem`/`ScheduleProposal` contracts; frozen zone; schedule versions (draft/published); interactive Gantt board with drag-and-drop validated by domain rules |
| Planned vs. actual | Published schedule snapshots compared with execution |
| OEE & KPIs | KPI projection jobs (hour/shift/day) from state intervals, confirmations and ideal cycle times; OEE loss tree; MTBF/MTTR; schedule adherence; FPY; dashboards with drill-down to events |
| Reporting | Read replica; report builder for tabular exports; scheduled report emails |

- **Testing:** MRP golden-dataset tests (known inputs → expected planned orders); scheduler property tests (no overlaps, precedence respected, calendar respected); OEE calculation unit tests against hand-computed examples (including shift boundary splitting).
- **Completion criteria:** a planner at a design partner builds the weekly schedule in the system; OEE matches a manual calculation within ±1%.

## Phase 5 — Industrial Integration (14 weeks)

| Capability | Approach |
|-----------|----------|
| Edge Connector | TypeScript (Node.js) service in a container: OPC UA client (node-opcua), Modbus TCP (modbus-serial), MQTT (mqtt.js) incl. Sparkplug B decoding; tag mapping UI in the cloud; edge rules for state derivation; store-and-forward; device certs; remote config/upgrade; health telemetry |
| Ingestion | Telemetry ingest service → TimescaleDB (hypertables, compression, retention); derived commands into MOM (`RecordMachineStateChange`, `RecordProductionCount`) with dedup |
| Auto-confirmation | Counts proposed as confirmations; operator confirms or auto-confirm per work center |
| Event broker | NATS JetStream fed by the outbox relay; per-tenant subjects; durable consumers for external subscribers |
| ERP connectors | Generic REST/CSV hardened; Odoo + one accounting connector (Xero/QBO) + ERPNext; B2MML import/export for enterprise prospects (on demand) |
| HRMS / T&A | Employee and leave import; attendance import |

- **Testing:** OPC UA/Modbus simulators in CI; network partition tests (edge buffer replay with no duplicates); telemetry throughput test (e.g. 500 tags × 1 Hz per site); connector contract tests with sandbox accounts.
- **Completion criteria:** at least one design-partner machine group streams state and counts live; availability is derived automatically; ERP sync runs unattended for 30 days with < 0.1% manual intervention.

## Phase 6 — Agentic Intelligence Readiness (10 weeks)

| Capability | Approach |
|-----------|----------|
| Agent principals | Agent registration, credentials, model/version metadata, owners |
| Autonomy policy engine | L0–L4 policies, limit expressions, budgets, kill switch, non-delegable permission list |
| Recommendation API & inbox | Create/validate (auto dry-run)/accept/reject/expire; UI inbox with evidence rendering |
| Agent Gateway | Separate deployable (thin proxy): authN, policy, rate limiting, action trace, tool catalog |
| Snapshot & problem APIs | Site snapshot, time-phased availability, scheduling problem export, `as_of` queries |
| Reversibility | Compensating command pairs, `/commands/{id}/revert` within a window |
| MCP facade | MCP server exposing curated tools and resources over the gateway |
| Data readiness | Data-readiness score dashboard; CDC → Parquet lake exports; event log archive; documented feature datasets |
| Sandbox | **Simulation tenant**: clone of a tenant's master data with an event replay/simulated clock, so agents can be tested without touching production |
| Reference agent | A simple **rule-based** "reference agent" (e.g. propose a maintenance request after N micro-stops/hour) to prove the full loop. Real intelligence remains Layer 2 |

- **Testing:** policy evaluation matrix tests; adversarial tests (agent tries non-delegable actions, exceeds budgets, replays stale versions); chaos tests on the gateway; full audit chain verification.
- **Completion criteria:** the reference agent runs at L1 and L3 at a design partner in sandbox and production; 100% of agent effects are traceable; kill switch verified < 5 s.

## 6.3 Module-by-module sequence summary

| Module | P1 | P2 | P3A | P3B | P4 | P5 | P6 |
|--------|----|----|-----|-----|----|----|----|
| Platform core | ● build | ○ extend | ○ | ○ | ○ | ○ broker | ● gateway |
| Product & Process Definition | | ● | | ○ cost roll-up | ○ alt. routings | | |
| Resources | ○ hierarchy | ● | ○ planned stops | | ○ OEE | ● edge | |
| Workforce | | ● core | ○ technicians | | ○ capacity | ○ HRMS | |
| Inventory | | ● | ○ spares | ○ PO receipts | ○ MRP inputs | ○ ERP sync | |
| Production Execution | | ● | ○ | ○ rework | ○ schedule | ○ auto-confirm | |
| Maintenance | | | ● | | ○ PM in capacity | ○ meter from edge | |
| Quality | | ○ scrap/lot status | | ● | | | |
| Procurement | | | | ● | ○ MRP proposals | ○ ERP | |
| Planning | | ○ manual dispatch | | | ● | | ○ problem API |
| Performance & Costing | | ○ data capture | ○ basic dashboards | ● costing | ● OEE | | ○ readiness score |

● major build · ○ extension

## 6.4 Cross-cutting testing & validation strategy

| Layer | Tooling | Coverage target |
|-------|---------|----------------|
| Domain unit tests | Vitest, fast-check (property-based) | ≥ 90% of `domain/` |
| Command/scenario tests | Given(events/state) → When(command) → Then(events, state, errors) DSL | Every command, every guard |
| Integration tests | Testcontainers Postgres, NATS, Keycloak | Repositories, outbox, RLS |
| Architecture fitness | ESLint boundary rules, custom checks (every command audited, every state change via transition) | 100% |
| Contract tests | OpenAPI diff (oasdiff), JSON Schema compatibility for events | Every PR |
| E2E | Playwright (web + terminal incl. offline) | MVP scenarios |
| Performance | k6 (API), custom load for terminals and telemetry | Before each phase exit |
| Security | SAST (Semgrep), dependency/container scan, ZAP baseline, external pen test (pre-pilot, pre-GA) | |
| Data correctness | Nightly ledger/balance reconciliation, trace consistency checks in production | Alerts on drift |
| UAT | Design-partner scripted scenarios + free-use pilot | Sign-off per phase |

## 6.5 Deployment strategy

1. **Pilot (MVP):** single-region managed Kubernetes, shared Postgres with RLS, design partners as tenants; daily releases to staging, weekly to production with feature flags (per tenant).
2. **GA:** multi-AZ database, read replica, status page, SLAs; tenant-level feature flags for module licensing.
3. **Edge (Phase 5):** signed connector images, staged rollouts per site, remote health monitoring.
4. **Enterprise options:** dedicated DB per tenant, single-tenant deployment, on-prem package (Helm/k3s) — offered only when a deal justifies the support cost.

## 6.6 Key risks and mitigations

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Scope creep toward ERP | Delays MVP | System-of-record matrix; explicit out-of-scope list; product owner gate |
| Operators don't use the terminal | Garbage data, AI-readiness fails | Co-design with operators in Phase 0; ≤ 3 taps per common action; badge login; offline support |
| Factory workflow variety | Over-customisation per customer | Configuration (reason codes, approval policies, custom fields, optional steps) instead of code forks; industry packs later |
| Poor plant connectivity | Terminals unusable | Offline queue; later hybrid site node (decision deferred, high complexity) |
| Module boundary erosion in monolith | Can't evolve or extract | ESLint boundary rules in CI, architecture reviews, ADRs |
| Data migration from spreadsheets | Slow go-lives | Import templates and validation reports from Phase 0; migration as a product feature |
| FSM/MOM duplication of platform work | Wasted effort | Phase 0 decision on shared platform core (identity, workflow, notifications, agent gateway) |
| Premature agent autonomy | Safety/trust incidents | L0/L1 defaults, non-delegable list, sandbox, kill switch |
