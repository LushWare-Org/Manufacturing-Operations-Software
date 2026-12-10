# Module B — Production Management: Plan, Design and Implementation Report

> Scope: product manufacturing definitions (BOM, routing), work centers and workstations,
> production orders, operations, work orders, production execution records, progress, WIP
> and completion. Built on Module A (Platform Core). No inventory, machine, workforce,
> quality, procurement or scheduling-optimisation functionality, and no AI agents.
>
> Status: see Report 7 at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing project audit
2. Report 2 — Functional specification
3. Report 3 — PostgreSQL database design
4. Report 4 — Production business logic
5. Report 5 — Backend and API design
6. Report 6 — Frontend plan
7. Implementation sequence and testing strategy
8. Report 7 — Implementation and testing report

---

## 1. Report 1 — Existing project audit

### 1.1 Architecture found

| Area | What exists | Consequence for Module B |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service-boundary rules, Vitest, Prettier | Same tooling, no additions |
| Services | `organization` (Platform Core) and `product-definition` (items), NestJS on Fastify, hexagonal layout | docs/09 §9.3 assigns **BOMs and routings to product-definition**, **work centers to resources-service** and **orders/operations/confirmations to production-service**. Module B follows that map: it extends one service and adds two |
| Shared libs | `@mom/kernel` (UUIDv7, errors, `StateMachine`, `AggregateRoot`, `Quantity` on decimal.js), `@mom/contracts` (Zod, browser-safe), `@mom/service-kit` (command bus, RLS sessions, outbox → Kafka, inbox consumers, reference projections, audit, problem+json, pagination, migrations, auth) | Reused as-is. One kit extension: plant-scoped RLS (§3.6) |
| Write path | Every change is a command: Zod → permission → idempotency → handler → outbox events + state snapshot + transition log + audit, one transaction | All Module B mutations are commands. Status history and audit come from the kit's `state_transition_log` and `audit_record`: no `*_status_history` tables are needed |
| Database | Database per service (schema-per-service on one Supabase project), forward-only TS migrations, `tenant_id` + RLS `tenant_isolation`, roles `<svc>_app` (RLS) / `<svc>_system` | Same per service. No cross-service foreign keys: references to other services' data go through **local reference projections** fed by compacted `*.state.v1` topics |
| Platform Core data | `tenant` (= organization), `site` (= plant), `profile`, `member`, `role`, `permission` (catalog), `member_role` (org-wide or plant-scoped), `department`, `document` (+ `entity_type`/`entity_id` links), `notification`, `audit_record` | Reused. Organizations and plants are referenced as `tenant_id` / `site_id` (A §1.4 naming decision). New permission codes are added to the catalog by an organization-service migration |
| Product master | `product_definition.item`: code, name, `item_type` (`raw, component, semi_finished, finished, spare, consumable, packaging, tool`), `base_uom` (code), `tracking`, `procurement` (`make, buy, both`), `status`, attributes. Publishes `mom.product_definition.item.state.v1` | **Item is the product master.** No `products` table is created. Subassemblies are `semi_finished` items |
| Units of measure | A code on the item (`EA`, `KG`). The catalog and conversions are owned by inventory (Module E) and projected here (`uom_ref`, `uom_conversion_ref`) | No `units_of_measure` table is created here. A BOM line may use any unit with a conversion to the component's base unit (§8.8) |
| Auth | Supabase JWT or dev headers; other services resolve permissions via organization-service `GET /me/access` (`MOM_ACCESS_MODE=remote`) | New services use the same configuration |
| Web | React 19 + Vite + Mantine + TanStack Router/Query + RHF + Zod; `useAccess().can()`, `LifecycleActions`, `QueryState`, `StatusBadge` | Production screens use the same components and patterns |
| Tests | Unit + integration (`*.int.test.ts`, real Postgres on :5433), drift check, e2e over Kafka | Same style per new service |

### 1.2 First real database run of Platform Core

Platform Core's integration tests had never run (no Docker). For this module a PostgreSQL 16 server
was started locally, and the existing suites were executed for the first time:

| Finding | Fix |
|---|---|
| `0002_platform_core` failed: a policy named `create` is a reserved word | Policy names are quoted |
| `0002_platform_core` created `system_access` on `tenant` twice (already created in `0001_initial`) | Duplicate removed |
| Creating an organization failed with an RLS violation: `INSERT … ON CONFLICT DO NOTHING` makes PostgreSQL apply the SELECT policy to the new row, which cannot pass before the organization exists | Plain `INSERT`, unique violation on `uq_tenant_code` mapped to `ORGANIZATION_CODE_EXISTS` |

After these fixes all 17 organization integration tests and the product-definition item
integration tests pass. The migration had never been applied anywhere, so fixing it in place is safe.

### 1.3 Reusable functionality

Command bus, outbox/relay, consumers + inbox, `referenceHandler` projections, audit with field
changes, idempotency, ETag/If-Match, problem+json codes, keyset pagination, Zod contracts →
OpenAPI, migration runner, drift check, test helpers, web components (`LifecycleActions`,
`QueryState`, `StatusBadge`, `applyServerErrors`).

### 1.4 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| `products`, `product_variants` | `product_definition.item` is the single master (docs/02 Module 1) | Reuse `item`. Manufacturing eligibility = `procurement ∈ {make, both}` and `status = active`. **Variants are out of scope** (docs/02: item templates + attributes, each variant a full item; nothing in production needs them yet) |
| `units_of_measure` | UoM codes only | No table. A BOM line in another unit needs a conversion in inventory's catalog (validated, §8.8) |
| `organization_id`, `plant_id` | `tenant_id`, `site_id` everywhere (RLS, outbox, events) | Keep `tenant_id`/`site_id`; the API and UI say organization/plant |
| Plural table names | Singular (`item`, `site`) | Singular |
| BOM/routing/work centers/orders in one module | docs/09: separate bounded contexts and services | **product-definition**: BOM, routing. **resources-service** (new): work centers, workstations, production lines — the future Machine & Asset module extends this same service with machines. **production-service** (new): orders, operations, work orders, records, WIP |
| `production_lines` ownership | docs/09 lists "lines" under organization-service, but nothing was built there; lines matter only to resources and production | Lines live in **resources-service** with work centers (same plant, same lifecycle owner). Recorded as a deviation |
| `production_order_status_history`, `production_work_order_status_history` | Kit `state_transition_log` (entity, action, from, to, reason, command, actor, time) written in every command transaction | No new tables; history endpoints read the transition log |
| `production_wip_records`, `production_wip_movements` | — | One append-only execution ledger `production_record`; WIP is derived from it (§4.6) |
| docs/09 §9.6: production fetches BOM/routing **synchronously** at release | No service-to-service token exchange exists yet (users' Supabase tokens only) | **Event-carried state transfer**: product-definition publishes full BOM/routing revision content on its state topics; production keeps `bom_ref`/`routing_ref` projections and snapshots from them. No synchronous hop, no token propagation, production keeps working when product-definition is down. Recorded as a deviation |
| `organization`-style permission-aware RLS in every table | Other services have no copy of memberships | Kit extension: the request's plant scope (`app.site_ids`, computed from the principal's grants) is enforced by a **restrictive RLS policy** on plant-owned tables (§3.6) |

### 1.5 Dependencies

Module B depends on Platform Core for identity, memberships, permissions, plants (site state
topic) and documents (work instructions and completion evidence via `entity_type`/`entity_id`).
It depends on nothing else. Kafka is required at runtime to replicate items, plants, work centers
and BOM/routing revisions between services; tests feed projections directly.

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities by service

```mermaid
flowchart LR
  ORG[organization-service<br/>plants, permissions] -- site.state --> RES
  ORG -- site.state --> PD
  ORG -- site.state --> PROD
  RES[resources-service<br/>production lines, work centers, workstations] -- work_center.state<br/>workstation.state --> PD
  RES -- work_center.state<br/>workstation.state --> PROD
  PD[product-definition-service<br/>items, BOMs, routings] -- item.state<br/>bom.state<br/>routing.state --> PROD
  PROD[production-service<br/>orders, operations, work orders,<br/>records, WIP]
```

| ID | Capability | Service |
|---|---|---|
| B1 | Product definition foundation (items, manufacturing eligibility) | product-definition (existing items) |
| B2 | BOM management: revisions, lines, alternatives, multi-level explosion, where-used, cycle prevention | product-definition |
| B3 | Routing management: revisions, operations, dependencies (sequential or network), work-center/workstation assignment | product-definition |
| B4 | Production lines, work centers, workstations: codes, types, capacity, lifecycle status, operational availability | resources |
| B5 | Production orders: lifecycle, snapshots, material requirements, operations | production |
| B6 | Work orders: generation, manual split, workstation assignment, execution lifecycle | production |
| B7 | Progress tracking: quantity and operation progress, delays | production |
| B8 | WIP: per order / operation / workstation / product / plant | production |
| B9 | Production records: output, rework resolution, reversals, evidence | production |

### 2.2 Actors and roles

| Actor | Typical system role | Does |
|---|---|---|
| Process / manufacturing engineer | Factory Manager (or custom "Process Engineer") | BOMs, routings, work centers, workstations |
| Production planner | Factory Manager / custom | Creates, confirms, plans and releases orders |
| Supervisor | Supervisor | Assigns and splits work orders, holds/resumes, completes operations, corrects records |
| Operator | Employee (+ execution permissions) | Starts, pauses, records output, completes own work orders |
| Viewer | Read-Only | Sees everything, changes nothing |

### 2.3 Workflows

**W1 — BOM creation and activation.** Select a make/both item → create BOM (number, revision `1`,
plant optional, base quantity, type `production|phantom`, effectivity) → add lines (component,
quantity, UoM (default: the component's base UoM; another unit needs a conversion, §8.8), scrap %, optional flag, consume-at operation code, issue method)
and alternatives → *submit for review* (structure validated: ≥ 1 line, no cycles, components
active) → *approve* (or *return to draft*) → *activate*: the previous active revision of the same BOM
number is superseded in the same transaction. Approved/active revisions are immutable (enforced in
the database). Changes = *new revision* (copies lines into a draft `revision + 1`) or *duplicate*
(new BOM number, revision 1, optionally for another item).

**W2 — Routing creation.** Same lifecycle. Routing = sequencing mode (`sequential`: operations run in
sequence order; `network`: explicit finish-to-start dependencies, parallel branches allowed) +
operations (code, sequence, work center, optional default workstation of that work center, setup
minutes, run minutes per unit, instructions, optional work-instruction document, mandatory flag).
Validation: ≥ 1 operation, unique codes/sequences, work centers/workstations active and in the
routing's plant, dependency graph acyclic, at least one start and one end operation.

**W3 — Production order creation and release.** Create draft (plant, item, quantity, dates, priority,
BOM + routing revisions; defaults = the item's active revisions valid for the plant) → *confirm*
(validates the definition and takes the **snapshot**: material requirements, operations,
dependencies) → *plan* (dates required; generates one work order per operation, with the routing's
default workstation) → planner adjusts work orders (assign workstation, split quantity) → *release*
(re-validates items, work centers, workstations; launches the quantity; work orders become
ready). `reopen` returns a confirmed order to draft (snapshot discarded); `reject` refuses a draft or
confirmed order.

**W4 — Execution.** Operator opens the work-order queue (filter by plant/work center/workstation) →
*start* (requires a workstation and input quantity available at the operation; the first start also
starts the order) → *record output* (good / scrap with reason / rework) any number of times →
*resolve rework* (rework units become good or scrap) → *pause* (partially completed) / *resume* →
*complete*. Each record updates the operation, the work order and the order counters and the
successor operations' available input in the same transaction. Corrections are *reversals* of a
record (supervisor permission, reason required).

**W5 — Completion.** All mandatory operations completed (non-mandatory ones are skipped), no work
order open, no WIP left (queues empty except unlaunched quantity at first operations, no rework
pending) → *complete* (a reason is required when good output < planned: short close) → *close*.
Quality and inventory hook in later through the `production_order.completed` and
`production_record.recorded` events (§11 of the prompt; Report 5 §5.6).

### 2.4 Permission catalog (added to `organization.permission`)

Scope `site` = can be granted for one plant. BOMs and routings are organization-level master data
(like items), so their permissions are organization-wide.

| Code | Scope | Owner | Admin | Factory Mgr | Dept Mgr | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|
| product_definition.bom.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| product_definition.bom.create / update | org | ✓ | ✓ | ✓ | | | | |
| product_definition.bom.approve | org | ✓ | ✓ | ✓ | | | | |
| product_definition.routing.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| product_definition.routing.create / update | org | ✓ | ✓ | ✓ | | | | |
| product_definition.routing.approve | org | ✓ | ✓ | ✓ | | | | |
| resources.work_center.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.work_center.manage | site | ✓ | ✓ | ✓ | | | | |
| resources.workstation.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.workstation.manage | site | ✓ | ✓ | ✓ | | | | |
| resources.workstation.set_availability | site | ✓ | ✓ | ✓ | | ✓ | | |
| production.order.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| production.order.create / update | site | ✓ | ✓ | ✓ | | | | |
| production.order.confirm (also reopen, reject) | site | ✓ | ✓ | ✓ | | | | |
| production.order.plan | site | ✓ | ✓ | ✓ | | | | |
| production.order.release (also unrelease) | site | ✓ | ✓ | ✓ | | | | |
| production.order.hold (hold, resume) | site | ✓ | ✓ | ✓ | | ✓ | | |
| production.order.complete | site | ✓ | ✓ | ✓ | | ✓ | | |
| production.order.close | site | ✓ | ✓ | ✓ | | | | |
| production.order.cancel | site | ✓ | ✓ | ✓ | | | | |
| production.work_order.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| production.work_order.manage (create, split, assign, cancel, reject, hold) | site | ✓ | ✓ | ✓ | | ✓ | | |
| production.work_order.execute (start, pause, resume, record output) | site | ✓ | ✓ | ✓ | | ✓ | ✓ | |
| production.work_order.complete (also complete/skip operation) | site | ✓ | ✓ | ✓ | | ✓ | ✓ | |
| production.record.correct (reversals) | site | ✓ | ✓ | ✓ | | ✓ | | |
| production.event.read, resources.event.read | org | ✓ | ✓ | | | | | |
| production.audit.read, resources.audit.read | org | ✓ | ✓ | ✓ | | | | ✓ |

Owner holds `all_permissions`. Existing organizations' system roles receive the new grants in the
same migration; new organizations get them from `SYSTEM_ROLES`.

---

## 3. Report 3 — PostgreSQL database design

Conventions (unchanged from Module A): UUIDv7 ids from the application, `timestamptz`,
`numeric(18,6)` for quantities (no floating point; decimal.js in code), `numeric(7,4)` for
percentages, `numeric(12,4)` for minutes, `varchar(20)` + `CHECK` for statuses, `version integer` for
optimistic locking on aggregates, `created_by`/`updated_by` user ids, `pk_/uq_/fk_/ix_/ck_`
prefixes, no `ON DELETE CASCADE` on business data, JSONB only in projections of foreign data and in
immutable snapshot payloads (alternatives).

**Tenant integrity:** every table carries `tenant_id`; every parent has `UNIQUE (tenant_id, id)`
(plus `(tenant_id, site_id, id)` where plant matters) and every child references it with a
**composite foreign key**, so a row can never point at another organization's (or another plant's)
row, even through application bugs. References to other services go to local projections with the
same composite keys.

### 3.1 resources-service (schema `resources`)

```mermaid
erDiagram
  SITE_REF ||--o{ PRODUCTION_LINE : hosts
  SITE_REF ||--o{ WORK_CENTER : hosts
  WORK_CENTER ||--o{ WORKSTATION : groups
  PRODUCTION_LINE |o--o{ WORKSTATION : "laid out on"
```

| Table | Key columns | Constraints |
|---|---|---|
| `site_ref` | projection of plants: id, tenant_id, code, name, time_zone, status, version, synced_at | `uq (tenant_id, id)` |
| `production_line` | id, tenant_id, site_id, code, name, description, status (`active,inactive`), version, audit cols | `uq (tenant_id, code)`, `uq (tenant_id, site_id, id)`, FK `(tenant_id, site_id) → site_ref` |
| `work_center` | id, tenant_id, site_id, code, name, description, work_center_type, capacity_units int ≥ 1, efficiency_pct (0,200], status, version, audit cols | `uq (tenant_id, code)`, `uq (tenant_id, site_id, id)`, FK to site_ref |
| `workstation` | id, tenant_id, site_id, work_center_id, production_line_id null, code, name, description, workstation_type (`machining, welding, assembly, painting, testing, inspection, packaging, manual, other`), capacity_units ≥ 1, status (`active, inactive, retired`), availability (`available, unavailable, maintenance`), availability_reason, version, audit cols | `uq (tenant_id, code)`, FK `(tenant_id, site_id, work_center_id) → work_center (tenant_id, site_id, id)` and same for line: **a workstation can only belong to a work center and line of its own plant** |

A workstation is a place/resource where work is done, not a machine. Machines (Machine & Asset
module) will be added to this service later with a nullable `workstation_id`; nothing here
duplicates them. Lifecycle status (is it in use at all?) and operational availability (can work start
there now?) are separate columns with separate commands; history of both is in the transition log.

### 3.2 product-definition-service (schema `product_definition`, extended)

```mermaid
erDiagram
  ITEM ||--o{ BOM : "made by"
  BOM ||--|{ BOM_ITEM : lines
  ITEM ||--o{ BOM_ITEM : "used as component"
  BOM_ITEM ||--o{ BOM_ITEM_ALTERNATIVE : alternatives
  ITEM ||--o{ ROUTING : "made by"
  ROUTING ||--|{ ROUTING_OPERATION : operations
  ROUTING_OPERATION ||--o{ ROUTING_OPERATION_DEPENDENCY : "predecessor of"
  WORK_CENTER_REF ||--o{ ROUTING_OPERATION : "performed at"
  WORKSTATION_REF |o--o{ ROUTING_OPERATION : "default station"
```

| Table | Key columns | Constraints |
|---|---|---|
| `bom` | id, tenant_id, item_id, site_id null (null = all plants), bom_number, revision int, name, description, bom_type (`production, phantom`), base_quantity > 0, status (`draft, under_review, approved, active, superseded, archived`), effective_from date null, effective_to date null, approved_at/by, activated_at/by, version, audit cols | `uq (tenant_id, bom_number, revision)`, `uq (tenant_id, id)`, `uq (id, item_id)`, FK `(tenant_id, item_id) → item`, FK `(tenant_id, site_id) → site_ref`, **partial unique `(tenant_id, bom_number) WHERE status = 'active'`** (one active revision per BOM), `ck effective_to ≥ effective_from` |
| `bom_item` | id, tenant_id, bom_id, parent_item_id, line_no, component_item_id, quantity > 0, uom, scrap_percentage [0,100), is_optional, consume_at_operation varchar null, issue_method (`manual, backflush`), notes | FK `(bom_id, parent_item_id) → bom (id, item_id)`, FK `(tenant_id, component_item_id) → item`, **`ck component_item_id <> parent_item_id`** (direct self-reference impossible in the database), `uq (bom_id, line_no)`, `uq (bom_id, component_item_id)` |
| `bom_item_alternative` | id, tenant_id, bom_item_id, alternative_item_id, quantity > 0, uom, priority ≥ 1, notes | FK `(tenant_id, bom_item_id) → bom_item`, FK to item, `uq (bom_item_id, alternative_item_id)` |
| `routing` | as `bom` minus base_quantity/bom_type, plus routing_number, sequencing (`sequential, network`) | same uniqueness, one active revision per routing number |
| `routing_operation` | id, tenant_id, routing_id, operation_code, sequence, name, description, instructions, work_center_id, workstation_id null, setup_minutes ≥ 0, run_minutes_per_unit ≥ 0, is_mandatory, document_id null (work instruction in organization documents) | `uq (routing_id, operation_code)`, `uq (routing_id, sequence)`, `uq (routing_id, id)`, FK `(tenant_id, work_center_id) → work_center_ref`, FK `(tenant_id, workstation_id) → workstation_ref` |
| `routing_operation_dependency` | tenant_id, routing_id, predecessor_id, successor_id | PK (predecessor_id, successor_id), FKs `(routing_id, predecessor_id)` and `(routing_id, successor_id) → routing_operation (routing_id, id)` (both in the same routing), `ck predecessor_id <> successor_id` |
| `work_center_ref`, `workstation_ref` | projections from resources (site_id, code, name, status; workstation: work_center_id, availability) | `uq (tenant_id, id)` |

**Immutability trigger** (`trg_bom_lines_draft_only`, `trg_routing_lines_draft_only`): INSERT, UPDATE or
DELETE on `bom_item`, `bom_item_alternative`, `routing_operation`, `routing_operation_dependency` is
rejected unless the parent header is `draft`. Header definition columns (item, number, revision,
base quantity, type, sequencing) are immutable after draft. This makes "approved revisions never
change" a database guarantee, not just an application rule. These are the only triggers in the
module: they guard invariants, they implement no business logic.

### 3.3 BOM and routing revision architecture

**Chosen: one row per revision** (`bom_number` + `revision`), not a parent `bom` + child
`bom_revision`.

| | Row per revision (chosen) | Parent + revision tables |
|---|---|---|
| References from orders | One id identifies exactly one immutable definition | Need revision id anyway; parent id alone is ambiguous |
| Queries (explode, where-used) | One join less | Extra join everywhere |
| Shared header data (name, plant) | Copied per revision (can legitimately change between revisions) | Stored once |
| "One active revision" | Partial unique index on `bom_number` | Pointer column on parent |

Revision numbers are integers assigned by the system (`max + 1`), so they sort and cannot collide.
Revision history = all rows with the same number. `superseded` revisions stay readable forever; orders
reference revision ids.

### 3.4 production-service (schema `production`)

```mermaid
erDiagram
  PRODUCTION_ORDER ||--|{ PRODUCTION_ORDER_MATERIAL : "requires (snapshot)"
  PRODUCTION_ORDER ||--|{ PRODUCTION_ORDER_OPERATION : "routes through (snapshot)"
  PRODUCTION_ORDER_OPERATION ||--o{ PRODUCTION_ORDER_OPERATION_DEPENDENCY : "predecessor of"
  PRODUCTION_ORDER_OPERATION |o--o{ PRODUCTION_ORDER_MATERIAL : "consumed at"
  PRODUCTION_ORDER_OPERATION ||--o{ WORK_ORDER : "executed by"
  WORK_ORDER ||--o{ PRODUCTION_RECORD : "records"
  PRODUCTION_RECORD |o--o| PRODUCTION_RECORD : reverses
  ITEM_REF ||--o{ PRODUCTION_ORDER : produces
  SITE_REF ||--o{ PRODUCTION_ORDER : "made in"
  WORKSTATION_REF |o--o{ WORK_ORDER : "assigned to"
```

| Table | Responsibility | Key constraints |
|---|---|---|
| `item_ref`, `site_ref`, `work_center_ref`, `workstation_ref` | Projections of foreign master data | `uq (tenant_id, id)` |
| `bom_ref`, `routing_ref` | Projections of BOM/routing **revisions** with full content (`lines`/`operations` JSONB as published) | `uq (tenant_id, id)` |
| `number_sequence` | Per-tenant counters (`MO-2026-…`) | PK (tenant_id, sequence_key) |
| `production_order` | Header: site, number, item (+ code/name/uom snapshot), bom/routing revision ids **and** number/revision snapshot, planned/released quantity, finished_good/scrap/rework_pending (derived counters), priority 1–5, status, held_from_status, planned/actual start/end, snapshot_at, notes, version, audit cols | `uq (tenant_id, order_number)`, `uq (tenant_id, site_id, id)`, FK `(tenant_id, site_id) → site_ref`, FK `(tenant_id, item_id) → item_ref`, `ck planned_quantity > 0`, `ck counters ≥ 0`, `ck planned_end ≥ planned_start`, `ck priority 1–5` |
| `production_order_material` | **Immutable** requirement snapshot: line_no, component item (+ code/name/uom), quantity_per (per one unit of product), scrap %, required_quantity, optional, consume-at operation, issue method, procurement (`make/buy` for future planning), phantom path, alternatives (JSONB, immutable), source bom/bom_item ids | FK `(tenant_id, site_id, order_id) → production_order`, `uq (order_id, line_no)`, app role: SELECT/INSERT/DELETE only; trigger: DELETE only while the order is `draft` |
| `production_order_operation` | Snapshot of a routing operation **plus** its execution state: code, sequence, name, instructions, work center, default workstation, setup/run minutes, planned duration, mandatory; status, input_quantity, processed/good/scrap/rework counters, actual start/end, version | `uq (order_id, operation_code)`, `uq (tenant_id, site_id, id)`, `uq (order_id, id)`, counters `≥ 0`, `ck processed_quantity ≤ input_quantity`, trigger: definition columns immutable, DELETE only while draft |
| `production_order_operation_dependency` | Snapshot of the dependency graph (sequential routings are materialised as a chain) | FKs `(order_id, predecessor_id)`/`(order_id, successor_id) → operation (order_id, id)` |
| `work_order` | Executable assignment of (part of) an operation's quantity to a workstation: number, planned quantity, workstation/work center, status, held_from_status, good/scrap/rework counters, planned/actual start/end, assigned_by/at, notes, version | FK `(tenant_id, site_id, operation_id) → operation`, FK `(order_id, operation_id) → operation (order_id, id)`, `uq (tenant_id, work_order_number)`, FK `(tenant_id, workstation_id) → workstation_ref` |
| `production_record` | **Append-only execution ledger**: record_type (`output, rework_resolution, reversal`), order/operation/work order/workstation, good/scrap/rework quantities (signed, see §4.5), scrap_reason, occurred_at, recorded_at, recorded_by, notes, reverses_record_id | FK `(tenant_id, site_id, work_order_id) → work_order`, FK `(order_id, operation_id)`, **`uq reverses_record_id`** (a record can be reversed once), sign checks per type, app role: SELECT/INSERT only (no UPDATE/DELETE grant) |

**Operations vs. work orders (B6 decision): separate entities.** The operation is the *planned step*
of the order (what, where in the work-center sense, how long, in which order, with what
dependencies; it owns the WIP balance of that step). The work order is the *dispatchable unit of
execution* (who/where exactly: one workstation, one quantity, its own start/finish). One operation has
one work order by default, and more when it is split across workstations or shifts. Merging them
would either forbid splits or duplicate the step definition per split. Quantities are not duplicated:
the ledger records quantities once (per work order); operation and order counters are derived
sums, maintained in the same transaction.

### 3.5 Production order snapshots (decision)

**Combination of immutable revision references and relational snapshots.** The order stores the
revision ids (so lineage is queryable) *and* copies the definition into
`production_order_material`, `production_order_operation` and `…_dependency` at **confirm**. Execution
reads only the copies. The copies are immutable after confirm (database trigger and grants), and
the order header keeps the item code/name/UoM and BOM/routing number/revision used. A pure
reference would be enough for immutable revisions, but the copy also: (a) freezes the *phantom
expansion and quantity calculation* that was valid at that time, (b) carries execution state per
operation, and (c) keeps production independent of product-definition availability.

### 3.6 Row-level security

| Service | Policies |
|---|---|
| all tables | `tenant_isolation` (kit): `tenant_id = app.tenant_id`; `system_access` for the system role |
| plant-owned tables (`resources.*` except `site_ref`; `production.production_order`, `…_material`, `…_operation`, `…_dependency`, `work_order`, `production_record`) | **restrictive** `site_scope`: `app.site_ids = '*' OR site_id = ANY(app.site_ids)` |

`app.site_ids` is new session state set by the kit per transaction: `*` when the principal holds the
service's read permission organization-wide, otherwise the array of plants where it holds it
(possibly empty). Request handlers and the command bus set it from the principal; consumers and
system jobs use `*`. A user with production rights for plant A therefore cannot read or write plant
B's orders even if the application forgot a filter. Write permissions per action are enforced by
the bus and handlers (plant-aware `principal.can(permission, site_id)`), and, for the module's critical
invariants, by constraints and triggers.

### 3.7 Indexes

Foreign keys used for lookups are indexed (or covered by unique constraints). Additional:
`production_order (tenant_id, site_id, status)`, `(tenant_id, item_id)`; `work_order (tenant_id,
site_id, status)`, `(workstation_id, status)`; `production_record (order_id, id)`, `(work_order_id)`;
`bom (tenant_id, item_id, status)`, `bom_item (tenant_id, component_item_id)` (where-used);
`routing (tenant_id, item_id, status)`. Lists use keyset pagination on UUIDv7 ids.

---

## 4. Report 4 — Production business logic

### 4.1 BOM validation

On every line change and again at submit/approve/activate: component ≠ parent (also a DB check);
component exists, is not obsolete, line UoM = component base UoM or convertible to it (§8.8); quantity > 0; 0 ≤ scrap < 100;
alternatives ≠ component and ≠ parent; **no cycles**: a recursive query walks every non-archived BOM
of the component (and of its components…) and rejects the line if it reaches the parent item. Line
changes take a per-tenant advisory lock (`pg_advisory_xact_lock`) so two concurrent edits (A→B and
B→A) cannot both pass the check.

### 4.2 BOM explosion

`GET /boms/{id}/explode?quantity=Q&date=D` (multi-level):

```
explode(bom, qty, level, path):
  for each line:
     req = line.quantity / bom.base_quantity × qty × (1 + line.scrap% / 100)
     child = effective BOM of line.component at date D for the BOM's plant
             (active, effective on D, plant-specific preferred over all-plants)
     emit {level, path, component, req, uom, make: child ≠ null}
     if child: explode(child, req, level + 1, path + component)
totals = sum of req per component over leaves (purchased/no BOM) and per make item
```

Example — 10 pumps; pump BOM: 1 casing assembly (subassembly), 1 motor, 4 bolts (scrap 5 %);
casing assembly BOM (base quantity 1): 1 casting, 2 bearings, 8 bolts. Result: level 1 casing
assembly 10, motor 10, bolts 42; level 2 casting 10, bearings 20, bolts 80 → **total bolts 122**.
Scrap compounds down the tree (a subassembly's scrap increases its own components' requirement).
Optional lines are listed with `optional: true` and excluded from totals. Depth is unbounded by
design; cycles are impossible (§4.1), and a guard of 50 levels protects against corrupted data.

**Production order materials are single-level** (direct components of the selected revision; phantom
BOMs are expanded in place and recorded with their `phantom_path`), because each manufactured
subassembly is produced by its own order in a multi-level plan. The full explosion is the planning
view (future MRP).

### 4.3 Routing operation generation

At confirm: operations are copied in sequence order with planned duration = setup + run per unit ×
planned quantity. Dependencies: `sequential` routings become a chain by sequence; `network`
routings copy their edges. The graph must be acyclic (topological sort) with at least one start
(no predecessors) and one end operation (no successors).

### 4.4 State machines

**Production order** (`H` = hold, which records the state it came from):

| Action | From → To | Permission | Guards | Side effects |
|---|---|---|---|---|
| create | — → draft | order.create (plant) | plant active; item active, make/both; BOM/routing (optional) of that item, approved/active, plant-compatible | number assigned |
| update | draft | order.update | as create | — |
| confirm | draft → confirmed | order.confirm | BOM + routing set, approved/active, effective on planned start, same item, plant-compatible; work centers active in the plant; components not obsolete; graph valid | **snapshot** (materials, operations, dependencies) |
| reopen | confirmed → draft | order.confirm | no work orders | snapshot deleted (trigger allows only for draft) |
| reject | draft, confirmed → rejected | order.confirm | reason required | — |
| plan | confirmed → planned | order.plan | planned start/end set | one work order per operation (`pending`) |
| release | planned → released | order.release | item active; every work center and assigned workstation active; ≥ 1 work order per mandatory operation; work-order quantities ≤ planned per operation | `released_quantity = planned`; first operations' input = released; work orders → `ready` |
| unrelease | released → planned | order.release | nothing started, no records | work orders → `pending`, input reset |
| start | released → in_progress | (automatic on the first work-order start; also explicit with work_order.execute) | not on hold | actual_start_at |
| hold / resume | released, in_progress ⇄ on_hold | order.hold | reason for hold | blocks starts and records |
| complete | in_progress → completed | order.complete | §4.8 | non-mandatory untouched operations → skipped; actual_end_at |
| close | completed → closed | order.close | — (later: inventory receipt posted, quality released) | final |
| cancel | draft, confirmed, planned, released → cancelled | order.cancel | no production records; reason | open work orders cancelled |

**Work order:** `pending → ready` (release) → `in_progress` (start: workstation assigned and
`available`, order released/in progress and not on hold, operation has unprocessed input) →
`partially_completed` (pause) ⇄ `in_progress` (resume) → `completed` (complete). `on_hold` from
ready/in_progress/partially_completed and back (supervisor). `cancelled` (no records) and `rejected`
(from pending/ready: cannot be executed as planned; reason) are terminal; their unprocessed quantity
returns to the operation for a new work order.

**Operation** (status derived and stored in the same transaction): `pending` (no input yet) →
`ready` (input available) → `in_progress` (a work order running) → `partially_completed` (output
recorded, nothing running) → `completed` (§4.8) | `skipped` (non-mandatory, at order completion or
explicitly) | `cancelled` (order cancelled).

**BOM / routing:** `draft → under_review` (submit, structure valid) → `approved` (approve) or `draft`
(return) → `active` (activate; previous active → `superseded`) → `superseded`; `archived` from
draft, approved or superseded. Submit needs `…update`; approve/return/activate need `…approve`.

Every transition: named command, state-machine check, optimistic version check (If-Match),
transition-log row, audit record with reason, outbox event.

### 4.5 Production quantity accounting (one model, used everywhere)

Each record carries signed quantities `g` (good), `s` (scrap), `r` (rework). Per operation, as sums
over its records:

| Quantity | Definition |
|---|---|
| `input` | First operations: `released_quantity`. Others: **min over predecessors of their `good`** (a unit must pass every predecessor) |
| `processed` | Σ (g + s + r) — units taken from the queue |
| `good` | Σ g |
| `scrap` | Σ s |
| `rework_pending` | Σ r |
| `queue` (awaiting processing) | `input − processed` |

Record types: **output** `g, s, r ≥ 0`, `g + s + r > 0` (takes units from the queue); **rework
resolution** `g, s ≥ 0`, `r = −(g + s)` (units leave the rework bucket as good or scrap, nothing new
taken from the queue); **reversal** = the exact negation of one earlier record.

Rules (checked under a row lock on the order, so concurrent recordings serialise):

1. `processed + (g + s + r) ≤ input` → **cannot process more than is available** (no double
   counting across work orders: all work orders of an operation draw on the same queue).
2. Rework resolution `g + s ≤ rework_pending`.
3. Reversal: allowed once per record (unique `reverses_record_id`), not on closed/completed/cancelled
   orders, and only if the result stays consistent: the operation's `good − g` must still cover what
   every successor has already processed (**no undoing units that moved on**), `rework_pending − r ≥ 0`.
4. A downstream operation can only process what upstream operations produced (rule 1 with the
   `input` definition) → **no downstream completion before upstream**. Partial transfer is allowed
   (operation 20 can start once operation 10 reported some good units).
5. Work-order counters are the same sums per work order; the workstation of each record is stored,
   so moving work between workstations (a second work order on another station) keeps traceability.

Order level: `finished_good` = min over end operations of `good`; `scrap` = Σ scrap over operations;
`rework_pending` = Σ rework_pending; `not_started` = Σ queue at first operations;
`in_process (WIP)` = `released − not_started − finished_good − scrap` (sequential routings; for
network routings WIP is reported per operation, because a unit is in several branches at once).

The prompt's example (100 planned: 40 completed, 5 scrapped, 10 in rework) gives **45** not yet
processed, not 50: 40 + 5 + 10 + 45 = 100. To end with more good units the planner must launch
more quantity (future "release additional quantity" command); scrap never silently reduces or
inflates other buckets.

### 4.6 Progress and WIP calculations

- **Quantity progress** = finished_good ÷ planned × 100 (can exceed 100 with over-production).
- **Operation progress** = completed (or skipped) mandatory operations ÷ mandatory operations × 100.
- They differ: an order can have 4 of 5 operations completed and 0 % finished goods (all units still
  waiting at the last step), or 100 % operations with 90 % quantity (short close). Neither is
  user-entered; both are computed from records and statuses.
- **Delayed**: not completed/closed/cancelled and `now > planned_end_at` (order) or, for a work order,
  `now > planned_end_at` while not completed. Computed in views (no scheduler job yet).
- **WIP views** (all from operation counters and open work orders): by order (per-operation queue,
  in rework, processed, good, scrap), by operation, by workstation (open work orders: planned −
  processed by that work order; running ones flagged), by product and by plant (sum of in-process per
  item / plant over orders in released/in_progress/on_hold).

### 4.7 Corrections

Records are never updated or deleted (grants: INSERT/SELECT only). A correction is a **reversal**
record (permission `production.record.correct`, reason required) followed, if needed, by a new
correct record. Both are audited with the actor; the original stays visible with "reversed by".

### 4.8 Completion validation

Operation `completed` when: every predecessor is completed/skipped, no work order of it is
in_progress/partially_completed/on_hold, `rework_pending = 0`, and `queue = 0`. A **first**
operation may be completed with `queue > 0` (short close: launched units that were never started are
simply not made; reason required). The operation auto-completes when its last open work order
completes and these conditions hold; otherwise a supervisor completes it explicitly (or creates a work
order for the rest, or records scrap for stranded units).

Order `complete`: every mandatory operation completed (others are skipped), no open work orders, no
rework pending, no queue except at first operations; reason required when `finished_good < planned`.

---

## 5. Report 5 — Backend and API design

All endpoints under `/api/v1`, JSON, `X-Organization-Id`, RFC 9457 problems with stable codes,
`Idempotency-Key` required on every command (replays return the stored response — this makes
double-clicked *release* or *record output* safe), `If-Match` on mutations of versioned resources,
keyset pagination, `?dry_run=true` support. Authentication: Supabase JWT (or dev headers);
permissions from memberships (`MOM_ACCESS_MODE=remote`). Every command runs in one transaction
with its audit record, transition log and outbox events.

### 5.1 resources-service (`:8103`)

| Method & path | Permission |
|---|---|
| GET /production-lines, POST /production-lines, PATCH /production-lines/{id}, POST /production-lines/{id}/activate \| deactivate | work_center.read / manage |
| GET /work-centers, GET /work-centers/{id}, POST, PATCH, POST /{id}/activate \| deactivate | work_center.read / manage |
| GET /workstations (site, work_center, line, status, availability filters), GET /workstations/{id}, POST, PATCH, POST /{id}/activate \| deactivate \| retire | workstation.read / manage |
| POST /workstations/{id}/availability `{availability, reason}` | workstation.set_availability |
| GET /workstations/{id}/history | workstation.read |
| GET /resources/events, /resources/audit | event.read / audit.read |

### 5.2 product-definition-service (extended)

| Method & path | Permission |
|---|---|
| GET /boms (item_id, status, q), GET /items/{id}/boms, POST /boms, GET /boms/{id} (with lines + alternatives), PATCH /boms/{id} (draft header) | bom.read / create / update |
| POST /boms/{id}/lines, PATCH /boms/{id}/lines/{lineId}, DELETE /boms/{id}/lines/{lineId} (draft only) | bom.update |
| POST /boms/{id}/submit \| return \| approve \| activate \| archive | update (submit) / approve |
| POST /boms/{id}/revisions (new draft revision), POST /boms/{id}/duplicate | bom.create |
| GET /boms/{id}/revisions, GET /boms/{id}/explode?quantity&date, GET /boms/{id}/validate | bom.read |
| GET /items/{id}/where-used | bom.read |
| GET /routings, GET /items/{id}/routings, POST /routings, GET /routings/{id}, PATCH /routings/{id} | routing.* |
| POST /routings/{id}/operations, PATCH/DELETE /routings/{id}/operations/{opId}, PUT /routings/{id}/dependencies | routing.update |
| POST /routings/{id}/submit \| return \| approve \| activate \| archive, /revisions, /duplicate, GET /routings/{id}/revisions | as BOM |

### 5.3 production-service (`:8104`)

| Method & path | Permission |
|---|---|
| GET /production-orders (site, status, item, q, delayed), POST /production-orders, GET /production-orders/{id}, PATCH /production-orders/{id} | order.read / create / update |
| POST /production-orders/{id}/confirm \| reopen \| reject \| plan \| release \| unrelease \| start \| hold \| resume \| complete \| close \| cancel | per §4.4 |
| GET /production-orders/{id}/materials \| operations \| work-orders \| records \| progress \| wip \| history | order.read |
| POST /production-orders/{id}/operations/{opId}/complete \| skip | work_order.complete |
| GET /work-orders (queue: site, work_center, workstation, status), GET /work-orders/{id}, POST /work-orders (manual / split), PATCH /work-orders/{id} (workstation, planned qty, dates, notes) | work_order.read / manage |
| POST /work-orders/{id}/start \| pause \| resume \| complete \| hold \| release-hold \| cancel \| reject | execute / complete / manage |
| POST /work-orders/{id}/records `{type: output\|rework_resolution, good, scrap, rework, scrap_reason, occurred_at, notes}` | work_order.execute |
| POST /production-records/{id}/reverse `{reason}` | record.correct |
| GET /production-records (order, work order, workstation), GET /wip (site, group_by: order\|operation\|workstation\|product\|plant), GET /production/dashboard | order.read |
| GET /production/events, /production/audit | event.read / audit.read |

### 5.4 Transactions, concurrency and idempotency

- Every execution command locks the order row `FOR UPDATE` first, then loads operations and work
  orders: all quantity checks for one order are serialised; different orders run in parallel.
- Aggregates carry `version`; `UPDATE … WHERE version = :loaded` turns lost updates into `409
  VERSION_CONFLICT`. Lifecycle endpoints require If-Match.
- Double submissions with the same `Idempotency-Key` replay; two users releasing the same order
  concurrently → one succeeds, the other gets `409` (version or `INVALID_STATE_TRANSITION`).
- Numbers come from `number_sequence` (`UPDATE … RETURNING` under row lock, inside the command
  transaction: no gaps on rollback, no duplicates).

### 5.5 Error codes (new)

`BOM_NOT_FOUND`, `BOM_NOT_EDITABLE`, `BOM_CYCLE`, `BOM_INVALID`, `BOM_NUMBER_EXISTS`,
`COMPONENT_UOM_MISMATCH`, `ITEM_NOT_MANUFACTURABLE`, `ROUTING_NOT_FOUND`, `ROUTING_NOT_EDITABLE`,
`ROUTING_INVALID`, `ROUTING_CYCLE`, `WORK_CENTER_NOT_FOUND`, `WORK_CENTER_INACTIVE`,
`WORKSTATION_NOT_FOUND`, `WORKSTATION_UNAVAILABLE`, `WORKSTATION_WRONG_WORK_CENTER`,
`CODE_EXISTS`, `DEFINITION_NOT_AVAILABLE` (projection not yet synced or not approved),
`DEFINITION_MISMATCH`, `ORDER_NOT_EDITABLE`, `ORDER_ON_HOLD`, `QUANTITY_EXCEEDS_AVAILABLE`,
`REWORK_EXCEEDS_PENDING`, `RECORD_ALREADY_REVERSED`, `REVERSAL_CONFLICTS_DOWNSTREAM`,
`OPERATION_NOT_COMPLETABLE`, `ORDER_NOT_COMPLETABLE`, `WORK_ORDER_QUANTITY_EXCEEDED`,
`NO_INPUT_AVAILABLE`, `REASON_REQUIRED`.

### 5.6 Events (outbox → Kafka) and integration boundaries

| Event (type) | Prompt name | Consumers (future) |
|---|---|---|
| mom.resources.work_center.{created,updated,status_changed}.v1 + state | — | product-definition, production, planning |
| mom.resources.workstation.{created,updated,status_changed,availability_changed}.v1 + state | — | product-definition, production, machine module |
| mom.product_definition.bom.{created,updated,submitted,approved,activated,superseded,archived}.v1 + state (full content) | BOMRevisionActivated | production (projection), planning/MRP, costing |
| mom.product_definition.routing.{…}.v1 + state (full content) | RoutingRevisionActivated | production, planning |
| mom.production.production_order.{created,updated,confirmed,reopened,rejected,planned,released,unreleased,started,held,resumed,completed,closed,cancelled}.v1 + state | ProductionOrderCreated/Confirmed/Released/Started/Completed/Closed | inventory (reservations at release, receipt at completion), quality (inspection at completion), costing, planning |
| mom.production.operation.{started,completed,skipped,wip_changed}.v1 | ProductionOperationStarted/Completed, WIPLevelChanged | quality (in-process inspection), performance |
| mom.production.work_order.{created,updated,started,paused,resumed,completed,held,released_hold,cancelled,rejected}.v1 | WorkOrderCreated/Started/Completed | workforce (labor logs), resources (station state) |
| mom.production.production_record.{recorded,reversed}.v1 | ProductionProgressRecorded | inventory (backflush consumption: material requirements × quantity), quality, costing |

`ProductionOrderDelayed` needs a time-based job (no scheduler infrastructure yet): delay is computed
in views; the event is a follow-up.

**Integration boundaries.** Inventory: consumes `production_order.released` (material requirements
are in the payload/state and via `GET /production-orders/{id}/materials`) to reserve, and
`production_record.recorded` to consume/receive; production stores no stock. Machine & Asset: adds
machines to resources-service referencing workstations. Workforce: consumes work-order events and
will add `assignee` references to work orders. Quality: consumes `operation.completed` /
`production_order.completed`; a future quality hold uses the existing order/work-order hold. Planning:
reads orders, operations (durations, dependencies, work centers) and capacity from the events and
APIs above, and publishes `mom.planning.schedule.published.v1`. Production consumes it (consumer
`production.planning`, migration `0002_planning_schedule`) into separate `schedule_*` /
`scheduled_*` columns of orders and operations, shown as `schedule` in the API. The order's own
`planned_start_at` / `planned_end_at` stay production's and are never overwritten; the projection
does not change the order's version. Orders and operations report `is_behind_schedule` when the
scheduled end has passed and they are not finished. Work orders carry `planned_dates_source`
(`order`, `schedule`, `user`, migration `0003_work_order_dates_source`): one that has not started
and was not dated by a user follows its operation's slot, and returns to the order's dates when
the schedule is released (`mom.planning.schedule.released.v1`); the change is a normal versioned
`updated` event. A user hands a work order they dated back to planning with
`POST /work-orders/{id}/follow-planning` (before it starts) (docs/DEV_SECTIONS/I-planning-scheduling.md §12.2).

---

## 6. Report 6 — Frontend plan

Navigation adds a **Production** group (shown per permission): Production dashboard, Production
orders, Work queue, WIP; **Engineering**: BOMs, Routings; **Resources**: Work centers & workstations.

| Screen | Route | Contents |
|---|---|---|
| Production dashboard | /production | Orders by status, active (released/in progress/on hold), delayed, planned vs finished quantity, work orders awaiting execution, WIP by operation |
| Production orders | /production-orders | List (status, plant, delayed filters), create (plant, item, qty, dates, priority, BOM/routing revision preselected) |
| Order detail | /production-orders/$id | Header + lifecycle actions, progress bars (quantity vs operations), tabs: Operations (flow with counters), Work orders (assign/split), Materials (snapshot), Records (reverse), WIP, History (timeline) |
| Work queue | /work-queue | Shop-floor list filtered by plant/work center/workstation: big buttons Start / Record / Pause / Complete; record dialog with good/scrap/rework number inputs and reason |
| WIP | /wip | Group by order / operation / workstation / product / plant |
| BOMs | /boms, /boms/$id | List; editor (header, lines table, alternatives), validation messages, lifecycle actions, revisions, explosion tree with totals, where-used for a component |
| Routings | /routings, /routings/$id | List; editor (operations table, dependencies for network routings, flow visualisation by levels), lifecycle, revisions |
| Work centers & workstations | /resources | Tabs: lines, work centers, workstations; create/edit; activate/deactivate; availability switch with reason |

Shop-floor rules: few fields, large touch targets, numeric inputs, server errors shown in plain
language (e.g. "Only 12 units are available at this operation"), every action idempotent.

---

## 7. Implementation sequence and testing strategy

1. Kit: plant scope in sessions (`app.site_ids`), restrictive `site_scope` policy helper, bus/app option.
2. Contracts: resources, BOM/routing, production (Zod, events, topics).
3. resources-service: migration, domain, commands, controllers, consumers (site_ref), tests.
4. product-definition: migration `0003_manufacturing_definitions`, BOM/routing domain + commands +
   explosion + where-used, projections of work centers/workstations, tests.
5. production-service: migration, projections, domain (order, operation, work order, record,
   quantity model), commands, queries, tests.
6. organization-service: migration `0003_production_permissions` + `SYSTEM_ROLES`.
7. Infra: compose, gateway, Vite proxy, init SQL, Supabase bootstrap, CI matrix, ESLint boundaries.
8. Web app screens.
9. Full checks (lint, format, typecheck, unit, integration against PostgreSQL), Report 7.

**Testing.** Unit: BOM cycle and explosion maths, routing graph validation, state machines,
quantity model (every rule in §4.5), progress maths. Integration (real PostgreSQL): migrations +
drift check per service; tenant and plant isolation through HTTP and direct SQL under RLS; immutable
revisions (trigger rejects edits of approved BOM lines; snapshot rows immutable); end-to-end
pump scenario (BOM → routing → order → confirm → plan → release → partial records with
scrap/rework → reversal → completion → close); concurrency (parallel release of one order, parallel
recordings exceeding available quantity, idempotent replay); permission denials (operator cannot
release, cannot reverse, plant-scoped user cannot see another plant).

---

## 8. Report 7 — Implementation and testing report

Status on 2026-12-05: stages 1–9 of §7 are implemented. Everything listed as tested below was
run and passed against a real PostgreSQL 16.16 (embedded, port 5433). Gaps are stated in §8.5.

### 8.1 What was built

| Area | Where | Notes |
|---|---|---|
| Kit | `packages/service-kit` | Plant scope per transaction (`app.site_ids`), `enableSiteRls`, state snapshots (`publishesState`), `transitionHistory`, `referenceHandler`, test helpers (`testAuth`, `stateEvent`) |
| Contracts | `packages/contracts/src/{resources,manufacturing-definition,production}.ts` | Zod request/response schemas, event types and topics shared by services and the web app |
| resources-service (new, :8103) | `services/resources` | Production lines, work centers, workstations (availability with reason), site projection, status history |
| product-definition (extended) | `services/product-definition` migration `0003_manufacturing_definitions` | BOM and routing revisions (draft → under review → approved → active → superseded/archived), lines with alternatives, cycle prevention under an advisory lock, multi-level explosion with scrap, where-used, routing graph validation, work center/workstation projections |
| production-service (new, :8104) | `services/production` | Production orders with snapshots taken at confirm, operations, work orders (split/assign), append-only production records (output, rework resolution, reversal), progress, WIP, dashboard, projections of plants, items, BOMs, routings, work centers and workstations |
| organization (extended) | migration `0003_production_permissions`, `domain/rbac.ts` | 32 permissions of §2.4, granted to the system roles of existing organizations by the migration and to new organizations through `SYSTEM_ROLES` |
| Infrastructure | compose, Kong, Vite proxy, local init SQL, Supabase bootstrap, CI image matrix, ESLint | Both new services are wired everywhere the existing ones are; ESLint now forbids imports between any two of the four services |
| Web app | `apps/web/src` | Production dashboard, production orders (list, create, detail with operations, work orders, materials, records, history), work queue with record dialog, WIP, BOMs, routings, work centers. The production screens are loaded on first visit (code-split) |

### 8.2 Decisions taken during implementation

- **Quantities are counters checked by the database.** Each operation stores input, processed, good,
  scrap and rework. CHECK constraints enforce processed = good + scrap + rework and
  processed ≤ input. The records ledger has a CHECK on the sign of each record type, and the app
  role cannot UPDATE or DELETE records. A reversal is a new record with negated quantities, and a
  unique index allows only one reversal per record.
- **One lock per order.** Every execution command (record, reverse, status change, split) first
  locks the order row with `FOR UPDATE`, then recalculates inputs, queues, statuses and order totals
  from the counters. Parallel recordings therefore cannot exceed the available quantity, and the
  integration test proves it.
- **Input to an operation** is the released quantity for first operations. For later operations
  it is the smallest output of its predecessors: their good quantity, or their input if skipped. A
  downstream operation therefore cannot start before units reach it, and a reversal that would take
  back units already processed downstream is refused (`REVERSAL_CONFLICTS_DOWNSTREAM`).
- **Snapshots are immutable.** Triggers reject changes to snapshot operations, dependencies and
  materials once the order has left draft, even from the table owner. Reopening an order (confirmed →
  draft) deletes the snapshot so it can be rebuilt. Phantom BOMs are expanded at snapshot time, so
  the snapshot lists their components with the phantom path.
- **Read endpoints accept plant-scoped users.** Reads check that the user holds the permission
  in at least one plant. Row-level security then limits the rows to those plants, so another
  plant's order returns 404. The first test run caught a bug here: plant-scoped users were refused
  (403), and the fix is covered by a test.
- **Permissions live in one place per side.** The migration exports `PRODUCTION_ROLE_GRANTS`, and
  `SYSTEM_ROLES` is built from it, so existing and new organizations get identical grants.

### 8.3 Test results (run on 2026-12-05)

| Suite | Result |
|---|---|
| `pnpm lint` (ESLint, whole repo, 0 warnings allowed) | pass |
| `pnpm format:check` (Prettier) | pass |
| `turbo run typecheck` (9 packages, TypeScript strict) | pass |
| production-service integration (`production.int.test.ts`) | 10/10 |
| product-definition-service (unit + integration, incl. 14 BOM/routing tests) | 46/46 |
| resources-service integration | 7/7 |
| organization-service (unit + integration, now with migration 0003) | 37/37 |
| service-kit, kernel, web unit tests | 28/28, 16/16, 8/8 |
| web production build (Vite) | pass, production screens in separate chunks |
| e2e over Redpanda + Postgres in Docker (`tests/e2e`, §8.7) | 6/6 |
| `docker compose --profile apps` stack, smoke test through the gateway (§8.7) | pass |

What the production integration tests prove:

1. **Pump scenario, end to end**, over HTTP: create → confirm (snapshot: 100 casings, 100 motors,
   420 bolts with 5 % scrap, 200 washers via phantom kit) → plan (refused without dates) → release →
   work orders per operation. 0020 cannot start before units reach it. Recording
   40 good + 5 scrap + 10 rework at 0010 leaves 45 not started, and progress reports exactly that.
   Rework resolution (8 good, 2 scrap) cannot exceed what is pending. 0020 processes 48. Reversal
   is refused when it conflicts downstream, works otherwise, and works only once. Then both
   operations complete, the order completes short (reason required) and closes. The test also
   checks the ledger, the history of order, operations and work orders, and the outbox events
   (`released` carries the materials).
2. **Lifecycle guards**: hold blocks execution and resume restores the previous status.
   Unrelease returns work orders to pending. Cancel needs a reason and cancels the work orders.
   Reopen drops the snapshot and allows editing. Reject needs a reason. A started order cannot be
   cancelled.
3. **Split and assignment**: a work order is shrunk and a second one created on another
   workstation. Over-allocation is refused, and so is a workstation from another work center. Both
   stations draw on the operation's queue. WIP is checked by workstation and by operation, and the
   dashboard by work center.
4. **Concurrency and idempotency**: three parallel recordings of 60 against 100 available give
   exactly one success. A double-submitted recording with the same idempotency key counts once.
   Two parallel releases give one 200 and one 409.
5. **Isolation and permissions**: a plant-A operator sees only plant-A orders (other plants
   return 404). The operator can start and record but not complete, reverse or create (403).
   Direct SQL under RLS returns 2 / 1 / 0 / 0 rows for all plants, plant A, no plant and another
   organization. Plant B cannot use plant A's work centers (`WRONG_PLANT`).
6. **Database integrity**: the app role cannot update or delete records. Snapshot and frozen
   order fields reject changes even from the owner. The counter and sign CHECKs reject
   inconsistent rows.
7. **Drift**: migrations match the Drizzle model (`verifySchema`).

The editing screens added after the first report (§8.6) are backed by three more integration
tests. They cover editing production lines, work centers and workstations (including moving a
workstation to another work center or line, and refusing a work center from another plant). They
also cover editing BOM headers and line alternatives, editing routing headers and operations, and
switching a routing between network and sequential. Duplicating a BOM and reading BOM and routing
history are covered too.

### 8.4 How to run

```bash
docker compose up -d --wait            # Postgres (creates mom_resources / mom_production + roles) and Redpanda
pnpm migrate                           # all services, including organization 0003 and product-definition 0003
pnpm test                              # unit + integration (+ e2e with Redpanda)
docker compose --profile apps up -d    # services, gateway (:8010) and web
```

Supabase: re-run `infra/supabase/bootstrap.sql` (it now creates the `resources_*` and
`production_*` roles and revokes the Supabase API roles on the new schemas), then run the
migrations.

### 8.5 Not tested or not built (honest list)

- **The browser UI was not clicked through.** The web app typechecks, lints and builds, and its
  existing unit tests pass. The running web container serves every production screen's code and
  proxies the API (§8.7), but no one has used the screens in a browser, and no component or browser
  tests exist for them.
- **Cold start of the stack:** for about a minute after `docker compose up`, a request can fail
  with 500. The services ask organization for the caller's access with a 2-second timeout, which a
  cold organization service can miss. Consumers can also take up to about 50 s to receive their
  first messages while their groups join. Both settle without intervention (§8.7). Returning 503
  instead of 500 for an access-lookup timeout is a small Platform Core follow-up.
- **No restart policy in `docker-compose.yml`:** a process that crashes stays down. Consumers no
  longer crash on a broker that is still starting (§8.7), but a restart policy is still worth adding
  for deployments.
- **No separate unit tests for the production domain.** The quantity model, state machines and
  progress maths are covered by the HTTP integration tests above, not by isolated unit tests as §7
  planned. BOM explosion and cycle checks are covered by the product-definition tests.
- **UI scope:** every Module B API now has a screen (see §8.6). Added 2026-12-10: a routing's
  **Flow** tab draws its operations as a diagram (columns by how many steps precede them, so
  parallel branches sit side by side; sequential routings as their chain; optional operations
  dashed), and the dependency editor shows the same diagram, where clicking one operation and
  then another adds or removes the arrow between them and a cycle is outlined in red before
  saving (the server still refuses it). A BOM alternative's unit (empty: the component's base
  unit; any other unit needs a conversion, §8.8) and notes are now edited with the line,
  and the line table shows the notes. Browser tests (`apps/web/e2e/definition.e2e.ts`) replay a
  routing and BOM recorded from `definitions.int.test.ts` (opt-in `browser fixtures`).
- **Not in scope, by design:** inventory issue and consumption (materials are requirements only),
  scheduling and capacity planning, labour and machine time capture, quality inspections.

### 8.6 UI completion (added 2026-12-05)

The screens that were missing from the first report are now built. Every one calls an API
covered by an integration test.

| Screen | What it does |
|---|---|
| Work centers → **Production lines** tab | List, create, edit (name, description), activate and deactivate lines; count of workstations on each line |
| Work centers → **Edit** work center | Name, type, capacity units, efficiency %, description (the plant and code are fixed) |
| Work centers → **Edit** workstation | Name, type, capacity, work center, production line, description; **History** shows status and availability changes |
| BOM → **Edit** (draft) | Name, description, plant, base quantity, phantom, effective dates |
| BOM → line **Edit** (draft) | Line number, quantity, scrap %, consume-at operation, backflush, optional, notes, and the **alternatives** editor (substitute component, quantity, priority; at most 10) |
| BOM and routing → **Duplicate** | Copies any revision into a new number as revision 1, optionally for another product |
| BOM and routing → **History** tab | Lifecycle transitions with who-what-why |
| Routing → **Edit** (draft) | Name, description, plant, effective dates, sequential or network (switching to sequential drops the declared dependencies) |
| Routing → operation **Edit** (draft) | Code, sequence, name, work center, default workstation, setup and run minutes, mandatory, description, work instructions |
| Routing → **Edit dependencies** (draft, network) | Predecessors for each operation, saved as one graph; the server rejects cycles |
| Routing → **Revisions** tab | Every revision of the routing number |
| Production order → **Work in progress** tab | WIP of this order per operation |

### 8.7 Kafka and the full stack (run on 2026-12-05, Docker available)

**End-to-end tests** (`tests/e2e`, Redpanda and Postgres from `docker compose`), 6/6:

- `production-flow.int.test.ts` (new) runs the four services with their real consumers on Kafka:
  1. A plant created in organization reaches resources, product-definition and production.
  2. Work centers and a workstation created in resources reach product-definition and production.
  3. Items, an active BOM and an active routing reach production.
  4. A production order is then created, confirmed, planned and released from those projections
     alone. Its snapshot is MOTOR 10 and BOLT 42 (5 % scrap), and its work orders land on MACH/CNC-1
     and ASSY.
  5. A separate subscriber receives production's own `created`, `confirmed` and `released` events.
  6. A later availability change of the workstation reaches production.
- `shared-database.int.test.ts` now migrates all four services into one database as a
  non-superuser (Supabase shared-project mode). It checks each model, the per-service platform
  schemas and migration history, and that every service's roles are denied the other services'
  schemas.
- The existing organization → product-definition site flow still passes.

**Full stack** (`docker compose --profile apps up`, 19 containers): all four migrations ran, and
every API, relay and consumer stayed up. A smoke script went through the Kong gateway (:8010) only,
as the owner of an organization created with the admin CLI. Access was resolved remotely by
organization, so the production permissions granted by migration 0003 were used for real. In order:
plant → work centers, line, workstation → items, BOM, routing (released) → production order
(confirmed, planned, released) → start work order → record 8 good and 1 scrap → WIP (8 waiting at
0020), dashboard, progress → workstation into maintenance. All succeeded. Warm-stack propagation:
0.5 s from organization to resources, 0.1 s from resources to product-definition, 7.4 s until all
production references had arrived. The web container (:8080) serves the app, every production
screen chunk, deep links and the `/api` proxy.

**Defects found and fixed by running against Kafka:**

- **State topics were not compacted.** Nothing created topics, so Redpanda auto-created them as
  ordinary topics whose old messages expire. A new consumer group, such as a production service
  deployed later, could then not rebuild its reference data. `KafkaPublisher` now creates a topic
  before its first send, and `KafkaSource` before subscribing (`ensureTopics`, `*.state.v*`
  compacted). Concurrent creation by two processes is tolerated. All Module B state topics were
  verified compacted. On an existing broker, a state topic created before this fix stays as it is:
  run `rpk topic alter-config <topic> --set cleanup.policy=compact`. This was done locally for
  `mom.organization.tenant.state.v1`.
- **A consumer died if the broker was not ready at start.** On the first `compose up`,
  `resources-consumers` exited on a transient `Broker transport failure` while creating its
  topics. The consumer now retries topic setup with backoff (0.5 s doubling, up to 15 s) until it
  succeeds or is stopped. After a rebuild, all consumers started cleanly.

### 8.8 Unit conversions on BOM lines (added 2026-12-10)

Until now a BOM line had to be in its component's base unit (`COMPONENT_UOM_MISMATCH`,
"conversions are not supported yet"). Lines and alternatives may now be entered in any unit that
inventory can convert to the component's base unit.

- **One rule, one owner.** Inventory owns the unit catalog and the conversions (Module E §5.1).
  The lookup rule (item-specific direct, item-specific inverse, global direct, global inverse,
  never chained) and the precision check (`toBase`: at most six decimals, never rounded) moved to
  `@mom/kernel` (`uom.ts`), so inventory, product definition and procurement apply the same rule.
- **Projection.** Inventory publishes `mom.inventory.uom.state.v1` and
  `mom.inventory.uom_conversion.state.v1`. Product definition projects them into `uom_ref` and
  `uom_conversion_ref` (consumer `product-definition.units`, migration `0004_unit_conversions`).
- **Fixed when saved.** Each line and alternative stores the entered quantity and unit, the base
  unit and the factor (`base_uom`, `conversion_factor numeric(24,12)`). A released BOM keeps
  meaning what it meant when it was approved, even if inventory later changes a factor. Existing
  lines were in the base unit: `base_uom` NULL means "the line's own unit", factor 1, so no
  released line is rewritten.
- **Refusals.** No conversion → `COMPONENT_UOM_MISMATCH` ("No conversion from L to WIRE's base
  unit KG: define one in Inventory → Settings → Conversions"). A base quantity that needs more
  than six decimals → `QUANTITY_PRECISION`. If inventory changes a factor after a line was saved,
  validation and submit report `CONVERSION_CHANGED` until the line is saved again (in the screen,
  saving the line unchanged is enough).
- **Downstream in the base unit.** Requirements, explosion and where-used work in base units. The
  BOM state event publishes `quantity` and `uom` in the base unit, as before, so production and
  planning are unchanged; `entered_quantity` and `entered_uom` ride along for display. The API
  views add `base_quantity`, `base_uom` and `conversion_factor` to lines and alternatives.
- **Screens.** The line form has a Unit field (empty: base unit) that shows "= 2.5 KG" for a
  converted line, and the BOM line table shows the base quantity under a converted one.
- **Tests.** `definitions.int.test.ts` "BOM lines in another unit": 2500 G steel and 2 BOX bolts
  (with a rivet alternative of 1 BOX through an inverse conversion) are stored with their factors;
  explosion for 2 frames gives 5 KG and 96 EA; a unit without a conversion and a 0.5 LB quantity
  (0.226796185 KG) are refused; a changed factor gives `CONVERSION_CHANGED` and blocks submit
  until the line is saved again; the released BOM's state event carries base and entered
  quantities. Kernel unit tests cover the lookup order and precision rule. Product definition:
  47 tests pass.
- **Limits.** Units are codes; product definition does not check that a unit exists in the
  catalog beyond having a conversion. Production orders snapshot base quantities only, so a
  production order shows materials in base units.
