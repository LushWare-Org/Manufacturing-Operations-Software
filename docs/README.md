# MOM Platform — Architecture & Development Plan

Planning documents for the **Modular Manufacturing Operations Management (MOM) Platform with essential MES capabilities**. The platform is the manufacturing counterpart of our FSM operational infrastructure. It is also the foundation for a future Agentic Manufacturing Operations Coordinator.

| # | Report | What it answers |
|---|--------|-----------------|
| 1 | [Product Definition & Scope](01-product-definition-and-scope.md) | What we build and for whom; what we deliberately don't build; where we sit next to ERP, MES and CMMS |
| 2 | [Functional Architecture](02-functional-architecture.md) | The refined module map, each module's responsibilities, workflows, roles and dependencies |
| 3 | [Technical Architecture](03-technical-architecture.md) | Modular monolith, bounded contexts, APIs, events, integration, security, deployment |
| 4 | [Data Architecture](04-data-architecture.md) | Domain model, ER diagrams, schema rules, state machines, event schemas, data lifecycle |
| 5 | [Agentic Intelligence Readiness](05-agentic-intelligence-readiness.md) | Agent-facing APIs, command and event contracts, autonomy policies, AI data requirements |
| 6 | [Overall Implementation Plan](06-implementation-plan.md) | Phases 0–6 with dependencies, approach, testing and exit criteria |
| 7 | [MVP Implementation Plan](07-mvp-implementation-plan.md) | Exact MVP scope, screens, endpoints, scenarios, sprint sequence, acceptance criteria |
| 8 | [Technology Stack & Competitive Analysis](08-technology-stack-and-competitive-analysis.md) | Stack choices with trade-offs; Odoo, ERPNext, Opcenter, Tulip, D365 and others |

## Key decisions at a glance

| # | Decision | Rationale (detail in report) |
|---|----------|------------------------------|
| D1 | **Modular monolith**, one deployable, ~12 bounded-context modules with enforced boundaries | Strong transactional integrity across inventory, production and cost; small team; we can extract services later (R3) |
| D2 | **ISA-95 / IEC 62264 as the conceptual backbone** (equipment hierarchy, Level 3 scope, B2MML-aligned integration objects) | Shared vocabulary with ERP, SCADA and customers' engineers; clear boundary with machine control (R1, R3) |
| D3 | **Monitor and coordinate. Never control.** No PLC writes; edge connectors are read-only by default | Safety and liability; control stays in PLC/SCADA (R3 §Integration) |
| D4 | **Append-only operational ledgers** (inventory transactions, production confirmations, machine state intervals, labor logs) plus projections | Traceability, auditability, and the high-quality history AI needs (R4) |
| D5 | **Transactional outbox + versioned event contracts from day one** | Events are the agent interface. Retrofitting them is expensive (R3, R5) |
| D6 | **Every state change goes through a command** (idempotency key, expected version, actor, reason) | The same path serves UI, integrations and future agents (R5) |
| D7 | **Agents are first-class principals** with scoped permissions and configurable autonomy levels; no DB access | Safe, auditable, human-in-the-loop execution (R5) |
| D8 | **ERP integration over ERP replacement**. Financial accounting, payroll, sales and full HR stay out of scope | Focus; most target customers already run an ERP or accounting tool (R1) |
| D9 | **Initial manufacturing model:** discrete, job-shop and batch (lot-tracked), MTO + MTS. Process and repetitive come later through extension points | Realistic MVP; covers metal fab, automotive components, electronics assembly and apparel cut-make (R1) |
| D10 | **Python (FastAPI + SQLAlchemy) + PostgreSQL + React/TypeScript** | Python aligns with the future AI/optimization layer. *Revisit if the FSM platform already standardises on another stack* (R8) |

## Open questions to resolve in Phase 0

1. **FSM platform stack and shared services.** Can we share identity, workflow, notifications and the agent gateway with FSM? This affects D10 and Phase 1 scope.
2. **System-of-record stance per design partner.** Is it ERP-led (ERP owns items and POs) or MOM-led (no ERP, or accounting-only)? We support both, but the MVP defaults to MOM-led with accounting export.
3. **Deployment model demand.** Is it pure SaaS or a hybrid with on-premise edge? Do any customers require fully on-premise deployment?
4. **Regulated industries** (food: FSMA/HACCP; automotive: IATF 16949; electronics: IPC). These decide the order of quality features in Phase 3.
5. **Design partners.** We need 2–3 SME factories, ideally metal fabrication plus one assembly operation, to validate the MVP workflows.
