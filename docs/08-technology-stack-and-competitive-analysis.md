# Report 8 — Technology Stack and Competitive Analysis

## 8.1 Selection criteria (weighted)

1. **Data integrity** (ACID, constraints, concurrency control): non-negotiable for inventory and genealogy.
2. **Python AI/ML/OR ecosystem alignment:** Layer 2 will be Python (OR-Tools, PyTorch, scikit-learn, Pyomo, LLM SDKs).
3. **Long-term maintainability:** typed code, mature ecosystem, hiring pool.
4. **API-first fit:** first-class OpenAPI generation.
5. **Operational simplicity** for a small team; **open source** where it is mature.
6. **Industrial protocol support** (OPC UA, Modbus, MQTT libraries).

> ⚠️ **Strongest overriding factor:** if the FSM platform already has an established backend stack and platform services (identity, workflow, notifications), **reusing them** probably outweighs the differences below. This must be resolved in Phase 0.

## 8.2 Recommended stack

| Layer | Recommendation | Alternatives considered | Why |
|-------|---------------|------------------------|-----|
| **Backend language/framework** | **Python 3.12+ with FastAPI, SQLAlchemy 2.0 (typed), Pydantic v2, Alembic** | Django + DRF; .NET 8 (ASP.NET Core + EF Core); Java/Kotlin (Spring Boot); TypeScript (NestJS) | See §8.3 |
| **Database** | **PostgreSQL 16+** | MySQL, SQL Server, MongoDB | RLS for multi-tenancy, exclusion constraints (non-overlapping state intervals), recursive CTEs (genealogy), JSONB (custom fields), partitioning, strong MVCC. MongoDB rejected: multi-document transactions and relational integrity are central here |
| **Time-series (Phase 5)** | **TimescaleDB** (Postgres extension, separate instance) | InfluxDB, QuestDB, ClickHouse | SQL + joins with operational dimensions; same operational skill set; compression and retention built in. ClickHouse is a candidate later for heavy analytics |
| **Message broker** | **MVP: transactional outbox + in-process dispatch + webhooks. Phase 5: NATS JetStream** | Kafka, RabbitMQ, Redis Streams | Outbox gives atomicity without a broker. NATS is light, has persistent streams, multi-tenant subjects and a native **MQTT gateway**, and ops is simple. Kafka is excellent but heavy for our scale (add it only for enterprise mandates). RabbitMQ is good, but its replay/stream story is weaker |
| **Workflow / state** | **In-house**: declarative state machines + approval policy engine (CEL expressions via `cel-python`) | Camunda/Zeebe (BPMN), Temporal, Flowable | Domain lifecycles belong in code (tested, versioned). Approvals need *configurable policies*, not general BPMN. BPMN engines add a second runtime (Java) and a modelling burden on SME customers. **Temporal** is a candidate for Layer 2 long-running agent orchestration, not Layer 1 |
| **Background jobs** | **Postgres-backed queue (Procrastinate)** | Celery + Redis/RabbitMQ, Dramatiq, RQ, arq | Transactional enqueue (jobs exist only if the business tx commits); no extra infrastructure. Revisit Celery/Dramatiq if throughput exceeds ~1k jobs/s |
| **Authentication** | **Keycloak** (OIDC/SAML, MFA, federation) | Auth0/Okta, Zitadel, Ory, AWS Cognito | Open source, self-hostable (required for on-prem/enterprise), mature SAML federation, fine-grained clients for integrations and agents. Zitadel is a lighter modern alternative worth piloting. Auth0 is easiest but has cost and lock-in issues |
| **Authorization** | **In-app policy module** (RBAC × scope × SoD × approval policies) | OpenFGA, Cedar, OPA, Casbin | Our rules are domain-specific and evaluated in the command middleware. Externalise to OpenFGA/Cedar only if relationship-based sharing grows |
| **API documentation** | **OpenAPI 3.1** (FastAPI-generated, hand-curated descriptions) rendered with **Scalar/Redoc**; **AsyncAPI** for events; JSON Schema registry | GraphQL schema | REST + explicit commands map cleanly to our model and to agent tools. GraphQL could be added later as a read-only facade |
| **Frontend** | **React 18/19 + TypeScript + Vite**, TanStack Query/Router, React Hook Form + Zod, **Mantine** component library, **AG Grid Community**, **Apache ECharts**, orval (OpenAPI → TS client), Workbox (PWA/offline) | Angular, Vue/Nuxt, Svelte | React has the largest ecosystem for data-heavy enterprise UIs and hiring. Angular is a solid alternative for large enterprise teams. Mantine is fast to build with and themeable; MUI is a valid alternative |
| **Gantt / planning board (Phase 4)** | Evaluate **Bryntum Scheduler Pro** (commercial) vs. **vis-timeline** / custom on a canvas | DHTMLX Gantt, Frappe Gantt | Scheduling boards are deceptively hard (drag constraints, thousands of bars). A commercial component may pay off; decide in Phase 4 |
| **File storage** | **S3-compatible** (AWS S3 / Azure Blob via S3 API; **MinIO** on-prem) | DB blobs | Cheap, scalable, presigned URLs, object lock for audit archives |
| **Search** | **Postgres full-text + trigram** | OpenSearch | Sufficient for item/order lookups; avoids another cluster |
| **Monitoring** | **OpenTelemetry** → Grafana stack (Prometheus/Mimir, Loki, Tempo) or Grafana Cloud; **Sentry** | Datadog, New Relic | Vendor-neutral instrumentation; Datadog is easier but costly at scale |
| **Deployment** | **Docker, Kubernetes (managed) + Helm, Terraform, GitHub Actions**; Docker Compose/k3s for on-prem | Serverless, PaaS (Render/Fly) | K8s supports worker pools, edge fleets and on-prem parity. A PaaS is acceptable for the pilot if the team lacks K8s experience, provided the images are portable |
| **Industrial integration** | **Edge Connector in Python**: `asyncua` (OPC UA), `pymodbus`, `aiomqtt` + Sparkplug B protobuf; **EMQX** or **Mosquitto** where a plant MQTT broker is needed | Node-RED, Go-based connector, commercial (Kepware, HighByte, Litmus) | Same language as the backend and AI team. Python is adequate for edge throughput at SME scale. Go is an option if resource limits bite. **Integrate with Kepware/HighByte/Litmus** where customers already run them, rather than competing |
| **Analytics** | **Phase 1–4:** Postgres projections + read replica. **Phase 5–6:** CDC (**Debezium**) or batch export → **Parquet/Apache Iceberg** on object storage → **DuckDB** (embedded analytics) / **ClickHouse** (served analytics); optional Metabase/Superset for customer self-service BI | Snowflake/BigQuery, Power BI embedded | Open formats keep data portable for Layer 2 ML pipelines. Customers can bring their own BI through exports |
| **Testing** | pytest, Hypothesis, Testcontainers, Playwright, k6, Schemathesis (OpenAPI fuzzing), oasdiff | | Schemathesis fuzzes every endpoint against its contract |
| **Code quality** | Ruff, mypy (strict), import-linter, ESLint, Prettier, Semgrep, Renovate | | Boundary enforcement and typing are essential in a large monolith |

## 8.3 Backend language decision in depth

| Criterion | Python (FastAPI + SQLAlchemy) | Django | .NET 8 | Java/Kotlin Spring | TypeScript NestJS |
|-----------|---|---|---|---|---|
| AI/ML/OR alignment | ★★★★★ same language as Layer 2 | ★★★★★ | ★★ | ★★ | ★★ |
| Domain modelling / DDD | ★★★★ (SQLAlchemy data-mapper keeps domain clean) | ★★★ (Active Record couples domain to ORM) | ★★★★★ | ★★★★★ | ★★★★ |
| Type safety | ★★★ (mypy strict + Pydantic) | ★★ | ★★★★★ | ★★★★★ | ★★★★ |
| Raw performance | ★★★ (adequate; CPU-heavy jobs go to workers) | ★★★ | ★★★★★ | ★★★★★ | ★★★★ |
| Productivity for CRUD/admin | ★★★★ | ★★★★★ (admin, auth built in) | ★★★★ | ★★★ | ★★★★ |
| Industrial libraries | ★★★★ (asyncua, pymodbus) | ★★★★ | ★★★★★ (OPC Foundation .NET stack) | ★★★★ (Eclipse Milo) | ★★★ (node-opcua) |
| Manufacturing industry precedent | Odoo, ERPNext (Python) | | Many MES vendors | SAP, Opcenter components | Tulip (JS stack) |

**Recommendation:** Python/FastAPI/SQLAlchemy. It offers:

1. One language across Layer 1 and Layer 2. Optimisers can import domain contracts (e.g. `SchedulingProblem` Pydantic models) directly, and data scientists can read the domain code.
2. SQLAlchemy's data-mapper pattern supports a clean domain layer, which Django's Active Record does not.
3. A precedent of Python-based manufacturing systems at scale (Odoo, ERPNext).

**Trade-offs accepted:** weaker static typing than .NET/Java. This is mitigated with mypy strict, Pydantic and import-linter, plus a discipline of keeping CPU-intensive work (MRP, scheduling, KPI projections) in worker processes.

**When to choose differently:** pick .NET or Java if the team's existing expertise is there (especially if FSM is built on it) *and* the AI team accepts a service boundary. That boundary exists anyway in our architecture (the gateway). Choose Django if speed-to-MVP dominates and the team is comfortable accepting looser DDD separation.

## 8.4 Competitive and architectural analysis

> Note: this analysis reflects publicly known product capabilities and architecture as of the author's knowledge. Licensing, feature details and pricing change frequently. Verify specific claims before using them in external material.

### Summary comparison

| Platform | Segment | Core manufacturing model | Architecture | Extensibility & API | Strengths | Limitations (for our target) |
|----------|---------|-------------------------|--------------|---------------------|-----------|------------------------------|
| **Odoo Manufacturing (MRP)** | SME–mid ERP | Manufacturing Orders → Work Orders per operation; BOM with operations embedded; work centers; PLM, Quality, Maintenance apps | Python monolith with its own ORM; modules ("apps") inherit and override models; PostgreSQL | XML-RPC/JSON-RPC external API; huge module ecosystem; server-side customisation via inheritance | Fully integrated ERP; low cost; broad functionality; strong module system | Shop-floor execution and scheduling are basic; ORM inheritance makes upgrades painful; no event-driven integration model; limited machine connectivity; an ERP first, not an operations platform |
| **ERPNext (Frappe)** | SME ERP, open source | Work Order → Job Cards per operation; BOM, routing, workstations; Quality inspection | Python/Frappe framework; metadata-driven "DocTypes" (schema defined as data); MariaDB | Auto-generated REST for every DocType; webhooks; server scripts; custom fields | Fully open source; metadata-driven customisation; auto REST; low TCO | Limited finite scheduling, MES depth and OEE; performance at scale; customisation tends toward low-code sprawl |
| **Siemens Opcenter** (Execution Discrete/Process, APS, Quality) | Enterprise MES/MOM | Deep ISA-95 model; electronic batch/device history records; genealogy; APS (ex-Preactor) | Enterprise suite (largely .NET/Java components); on-prem and cloud variants; integrated with Teamcenter/Siemens PLM | Rich but heavy integration (SOA, B2MML); vendor/partner customisation | Depth, compliance (pharma, aerospace), proven APS, closed-loop with PLM and automation | Cost, implementation time (months to years), needs specialised integrators; overkill for SMEs |
| **Tulip** | Frontline operations platform | No-code "apps" built by engineers; Tables (data); Machine monitoring; Edge devices | Cloud SaaS (JS stack), edge IO devices, connectors | App editor, connectors (HTTP, SQL, OPC UA via edge), triggers; APIs on Tables | Very fast to deploy operator apps; strong IIoT/edge story; composable; citizen developer model | Not a structured system of record for planning, inventory or costing by default; data models are user-defined tables (inconsistent across sites); scaling governance is hard. Complementary rather than a direct substitute |
| **Microsoft Dynamics 365 SCM** | Mid–enterprise ERP | Production orders, batch orders (process), Kanban (lean); Production floor execution interface; resource capabilities; master planning (Planning Optimization) | Cloud ERP on Azure; X++; Dataverse integration | OData "data entities", Dual-write, business events, Power Platform | Breadth (discrete, process, lean in one); capability-based scheduling; business events; Power Platform extensibility | Complexity and cost; requires partners; MES depth relies on ISVs; not an SME product |
| **Plex (Rockwell)** | Mid-market cloud MES+ERP | Production control, quality, traceability strong in automotive | Multi-tenant cloud | APIs, Plex Connect | Genuinely cloud-native multi-tenant MES; automotive depth | Automotive/food focus; costly for small shops; tied to Rockwell ecosystem |
| **Katana / MRPeasy** | Small manufacturers cloud MRP | Simple MOs, BOMs, operations, inventory | Modern SaaS | REST APIs, accounting integrations | Ease of use, fast onboarding, price | Shallow execution, no maintenance, minimal machine data; little operational depth |
| **MaintainX / Fiix / UpKeep** | CMMS | Work orders, PM, assets | SaaS | REST APIs, IoT triggers | Excellent mobile technician UX | Maintenance only; no production context |
| **MachineMetrics / Vorne** | Machine monitoring / OEE | State, counts, OEE | Edge + cloud | APIs | Fast OEE visibility | Monitoring only; no orders/materials system of record |
| **Critical Manufacturing / SAP Digital Manufacturing** | Enterprise MES | Deep, configurable MES | Modern (CM: .NET + event-driven; SAP DM: SAP BTP cloud) | Rich APIs | Modern enterprise MES architecture | Enterprise pricing/implementation |

### Positioning gap we target

```mermaid
quadrantChart
  title Operational depth vs. accessibility (SMEs)
  x-axis Hard to adopt --> Easy to adopt
  y-axis Shallow shop-floor ops --> Deep shop-floor ops
  quadrant-1 Target zone
  quadrant-2 Enterprise MES
  quadrant-3 Legacy
  quadrant-4 SMB MRP
  Siemens Opcenter: [0.1, 0.92]
  Critical Manufacturing: [0.15, 0.85]
  D365 SCM: [0.2, 0.65]
  Plex: [0.35, 0.75]
  Odoo MRP: [0.6, 0.45]
  ERPNext: [0.55, 0.38]
  Tulip: [0.75, 0.55]
  Katana and MRPeasy: [0.88, 0.25]
  MOM Platform target: [0.78, 0.78]
```

Our differentiators:

1. SME-accessible **and** operationally deep across production + machines + maintenance + materials on one timeline.
2. Event-native and API-first, with explicit commands.
3. **Agent-ready governance** (autonomy levels, recommendations, audit chain). No competitor in the SME segment offers this as an infrastructure feature.
4. Shared platform with our FSM product.

### Design patterns to adopt (and what to avoid)

| Learn from | Pattern | How we apply it |
|-----------|---------|-----------------|
| Odoo | Production order with operation-level work orders; modular "apps" licensing | Order → Operations; modules licensed per tenant through feature flags |
| Odoo (avoid) | Extensibility by ORM model inheritance across modules | We use contracts + events + custom fields instead. No monkey-patching of domain models |
| ERPNext | Metadata-driven custom fields with auto-exposed API | JSON-Schema custom fields per entity, automatically included in the OpenAPI and events |
| ERPNext (avoid) | Everything-is-a-generic-document | Explicit aggregates and commands, so domain rules are not scattered across scripts |
| Siemens Opcenter | ISA-95 equipment hierarchy, genealogy, separation of APS from execution | ISA-95 backbone; genealogy from ledgers; pluggable scheduler port |
| Tulip | Composable operator apps; edge devices; low friction for frontline | Touch-first terminal; edge connector with remote config; *later*: configurable terminal layouts per work center |
| Tulip (avoid) | Unstructured user-defined data models as system of record | Structured core model; customisation within it |
| D365 SCM | Resource **capabilities** for scheduling; **business events**; data entities; separate production floor execution UI | Capabilities on machines/routing ops; event catalog; command-based API; dedicated terminal app |
| Plex | True multi-tenant cloud MES | Shared-schema + RLS tenancy with isolation options |
| MaintainX | Mobile-first technician UX | Technician PWA, photo-first, offline checklists |
| MachineMetrics | Machine-state-first OEE | Contiguous state-interval ledger as the OEE foundation |

## 8.5 Architectural decision record summary

| ADR | Decision | Status | Key trade-off |
|-----|----------|--------|---------------|
| ADR-001 | Modular monolith with enforced module boundaries | Proposed | Simplicity and ACID vs. independent scaling |
| ADR-002 | ISA-95 as the conceptual model | Proposed | Shared vocabulary vs. some modelling overhead for tiny shops |
| ADR-003 | PostgreSQL with shared-schema multi-tenancy + RLS; dedicated-DB option | Proposed | Cost efficiency vs. noisy-neighbour risk |
| ADR-004 | Commands for all state changes; idempotency + optimistic concurrency mandatory | Proposed | Slight API verbosity vs. safety for integrations and agents |
| ADR-005 | Append-only ledgers + current-state aggregates (not full event sourcing) | Proposed | Simpler than ES; still full history for facts that matter |
| ADR-006 | Transactional outbox; NATS JetStream from Phase 5 | Proposed | Delayed broker adoption vs. early infra cost |
| ADR-007 | In-house state machines + approval policy engine; no BPMN engine | Proposed | Less "visual workflow" flexibility vs. much lower complexity |
| ADR-008 | Python/FastAPI/SQLAlchemy backend; React/TS frontend | **Pending Phase 0** (FSM stack alignment) | AI alignment vs. raw performance/typing |
| ADR-009 | Read-only, outbound-only edge connector; no machine control | Proposed | Safety and simplicity vs. closed-loop features |
| ADR-010 | Agents as governed principals via gateway; L0–L4 autonomy | Proposed | Governance overhead vs. trust and safety |
| ADR-011 | UUIDv7 IDs; `occurred_at` + `recorded_at` on all facts | Proposed | Storage overhead vs. offline safety and AI time correctness |
| ADR-012 | ERP integration over ERP features; system-of-record matrix | Proposed | Dependency on connectors vs. focus |

ADRs should be stored in `docs/adr/` as individual files once accepted in Phase 0.
