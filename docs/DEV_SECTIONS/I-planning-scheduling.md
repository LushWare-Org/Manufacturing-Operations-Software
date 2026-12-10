# Module I — Planning & Scheduling: Plan, Design and Implementation Report

> Scope: production plans that turn approved production orders into a planning cycle (period,
> quantities, due dates, assumptions, versions, approval, scenarios); a capacity engine that
> separates theoretical, scheduled, available, committed, required, utilized and remaining capacity
> per machine, workstation and work center and finds overloads, under-use and bottlenecks; machine
> and workforce availability built from the authoritative modules (machine master and status,
> maintenance work orders, rosters, skills, certifications and absences); time-phased material
> readiness from inventory positions and incoming purchase orders; a finite-capacity, explainable
> scheduling engine with configurable strategies and hard / soft constraints; versioned schedules
> with transactional, double-booking-proof resource reservations; schedule revisions with diffs,
> impact assessment and approval; production priorities with dynamic scores, overrides, escalation
> and impact analysis; planning exceptions raised by breakdowns, maintenance, shortages and order
> changes. Built on Module A (Platform Core) and integrated with Modules B–H. No AI decisions:
> only structured data, explanations and governed commands that future agents can use.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Lifecycles and workflows
5. Report 5 — Database design
6. Report 6 — Service architecture and the scheduling engine
7. Report 7 — API specification
8. Report 8 — Events and integrations
9. Report 9 — Permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module I

| Area | What exists | Consequence for Module I |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling, no new technology |
| Architecture | **Microservices**, NestJS on Fastify, one schema per service. docs/09 §9.3 reserves **`planning-service`** ("demand, MRP runs, planned orders, capacity buckets, schedules (versions)", topics `mom.planning.*`, consumes "almost all domain events") and a stateless **scheduler port** (`SchedulingProblem → ScheduleProposal`) | Module I is that **new service**: schema `planning`, database `mom_planning`, port **8110**. The eight logical services of the prompt are internal modules (§6). The scheduler is a pure, in-process module behind an interface so it can move to `scheduler-workers` later without changing callers |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers with DLQ, problem+json, forward-only TS migrations, schema drift check | Reused unchanged. Every state change is a command; status history = transition log; audit = audit record per command |
| Inter-service calls | **None.** Services publish events and keep projections; cross-service effects are instruction events answered by the owner | Planning never calls another service. It **projects** what it needs and publishes plans, schedules, priorities and shortages as events |
| Production (B) | Orders (status, quantities, `bom_id`, `routing_id`, planned / actual dates) on `production_order.state`; operation events (`operation_id`, `order_id`, `operation_code`, WIP quantities, actual start / end); work order state | **Production stays authoritative for orders and execution.** Planning projects order state and operation progress (keyed by order + operation code) for *planned vs actual* |
| Product definition | `routing.state` (operations: work center, workstation, setup minutes, run minutes per unit, mandatory, **dependencies**) and `bom.state` (lines, quantity per base quantity, scrap %) | Routing and BOM projections give operations, precedence and material requirements without new upstream events |
| Resources (C) | Work centers, workstations (`availability`), machines (`machine.state`: work center, line, workstations, lifecycle); `status_changed`, `downtime_started/ended` events; **machine availability periods** (incl. `reserved`, `source_type = planning`) | Machine master, operating status and machine calendar stay in resources. Planning projects machines and their live status and keeps **its own production reservations** (the scheduling commitment). Mirroring them as resources availability periods is a follow-up (§11, M12) |
| Maintenance (F) | Work order events carry `machine_id`, `status`, `planned_start_at`, `planned_end_at`; breakdown and downtime events | Maintenance windows are projected from work order events and are **hard blocks** on machine capacity; breakdowns raise planning exceptions |
| Workforce (D) | Employees (state topic); skills, certifications, shift instances, rosters and approved absences exist **but are not published** | Missing dependency, built first (§1.3): a **planning profile feed** published by the workforce maintenance job (`mom.workforce.employee.planning_profile.v1`) |
| Inventory (E) | `stock.availability_changed` (site, item: on hand, reserved, available, restricted), `reservation.shortage_detected` (production order, item, shortage), reservation lifecycle events | Stock positions and released-order shortages are projected. Inventory stays authoritative for balances, reservations and the ledger; planning keeps no stock |
| Procurement (H) | PO events carry header data only (no lines or dates per item) | Missing dependency, built first: a **supply feed** (`mom.procurement.purchase_order.supply_changed.v1`) with open PO lines (item, outstanding quantity, expected date). And a consumer that turns planning procurement requests into **demand signals** (never POs) |
| Quality (G) | NCR / inspection events | Failed inspections and NCRs that reference a production order raise *quality hold* exceptions |
| Organization | Sites (time zone), departments; **no production calendars or shift patterns** | Planning owns **planning calendars** (weekly working pattern + exceptions per plant) until organization offers calendars (docs/09 lists them there; noted in §11) |
| Approval / notification | No shared workflow engine; each module owns its approvals | Plans, schedule versions and revisions carry their own single-level approval with separation of duties; notifications are domain events |
| Background jobs | Per-service `maintain.ts` loop | `planning-maintenance`: queued scheduling runs, priority escalation, delay / at-risk detection, stale snapshot flags |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, lazy routes | New "Planning" navigation group; a dependency-free Gantt timeline component |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Eight logical services (§5) | One service per bounded context; plans, schedules, reservations and revisions change together in one transaction | **One deployable `planning-service`** with internal modules owning separate tables (§6). The scheduling engine is a pure module behind `Scheduler` (extractable to `scheduler-workers`) |
| "Production Management receives the published schedule" | No inter-service calls | `mom.planning.schedule.published.v1` carries every scheduled operation (order, operation code, resource, start, end). Production consumes it (consumer `production.planning`) and stores the scheduled window of each order and the slot of each operation **beside** its own planned dates, which it keeps owning (see 12.2) |
| Resource reservations | resources owns the machine calendar | Planning's `resource_reservation` is the **scheduling commitment** (who is booked when, by which schedule version), protected by a PostgreSQL `EXCLUDE` constraint; machine status and calendar stay in resources |
| `machine_availability_snapshots`, `workforce_availability_snapshots`, `material_availability_snapshots` | Derived values must not become stale truth | Availability is **computed on read** from projections. Each projection row records its source timestamp; plan evaluations and scheduling runs **snapshot their inputs** (with as-of times and a digest) for reproducibility |
| `production_plan_material_requirements`, `…_resource_requirements`, `capacity_requirements`, `material_requirements`, `material_shortages`, `material_readiness_assessments` | Derived | One append-only `plan_evaluation` per evaluation (capacity, labor, material lines with pegging, shortages, readiness, issues) |
| `production_plan_assumptions` | — | `assumptions jsonb` on the plan (list of statements) |
| `production_plan_status_history`, `schedule_revision_status_history`, `planning_activity_logs`, `planning_audit_logs` | Transition log + audit record | Not created |
| `production_plan_approvals`, `schedule_revision_approvals` | Single-level approval | Approval columns + transition log; separation of duties by policy |
| `capacity_plan_periods`, `capacity_utilization_records`, `capacity_shortages`, `capacity_constraints`, `capacity_scenarios` | Derived | `capacity_plan` with resource overrides (scenario) and a calculated `result` snapshot (buckets per resource with every capacity measure, overloads, bottlenecks) |
| `resource_capacity_profiles`, `resource_capacity_calendars` | No calendars elsewhere | `resource_capacity_profile` (units, efficiency, calendar) + `planning_calendar` / `_shift` / `_exception` |
| `machine_production_reservations`, `machine_reservation_operations`, `workforce_reservations` | One mechanism | `resource_reservation` (machine, workstation, work-center slot, employee) |
| `machine_availability_exceptions`, `workforce_planning_exceptions`, `material_planning_exceptions` | One mechanism | `planning_exception` (type, source event, affected schedule / operations / orders) |
| `scheduled_operation_dependencies` | Routing dependencies | `predecessor_keys` on the scheduled operation (copied from the routing; reproducible) |
| `scheduled_resource_assignments`, `scheduled_machine_assignments`, `scheduled_material_allocations` | — | Resource columns on `scheduled_operation`; labor in `scheduled_labor_assignment`; material readiness on the operation (`material_ready_at`) and pegging in the run snapshot |
| `schedule_constraints`, `scheduling_objectives`, `scheduling_rules`, `scheduling_parameters`, `scheduling_strategy_configurations`, `scheduling_constraint_configurations` | Configuration | Strategy object (stored on every run and version) with defaults in `planning_policy`; constraint modes (`hard` / `warn` / `ignore`) for materials and labor; hard constraints are not configurable (§6.4) |
| `scheduling_resource_preferences`, `machine_compatibility_rules` | — | `machine_compatibility_rule` (allowed / preferred / excluded, rate factor, setup override) |
| `workforce_skill_requirements`, `workforce_capacity_requirements` | Workforce has `workforce_requirement` for workstations | Planning's `operation_labor_requirement` (skill + level, certification, headcount per routing operation or work center) |
| `schedule_revision_operations`, `schedule_revision_resource_changes` | — | One `schedule_revision_change` (added / removed / retimed / reassigned / requantified with old and new values) |
| `production_priorities`, `production_priority_rules`, `priority_escalation_rules` | — | Levels, score weights and escalation rules in `planning_policy`; `order_priority` (current), `priority_history` (append-only) |
| `priority_impact_assessments`, `schedule_revision_impact_assessments` | Derived | Computed by simulation; stored as `impact` on the revision |
| `planning_horizons`, `planning_scenarios`, `planning_scenario_results` | — | Horizon type and period on the plan; scenarios are plans with `is_scenario` and `base_plan_id`, compared through their evaluations |
| `planning_event_outbox`, `planning_integration_logs`, `planning_notifications` | Platform outbox / inbox / DLQ | Reused |
| `planning_document_references` | Organization documents | Reused (`planning_*` entity types) |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| workforce | Migration `0002_planning_feed` (`planning_feed_state`); maintenance step *planning profiles*: per employee, digest of skills (active, level, valid until), certifications (active, expiry), roster entries of the next 14 days and approved unavailability; publishes `mom.workforce.employee.planning_profile.v1` when the digest changes | Workforce planning needs shifts, skills and absences; workforce stays the owner and decides what it publishes |
| procurement | Migration `0002_planning_feed`; maintenance step *supply feed*: per open PO, digest of its lines (item, outstanding quantity, expected date); publishes `mom.procurement.purchase_order.supply_changed.v1` when it changes (lines of closed / cancelled POs published once with no lines). Consumer `procurement.planning-requests`: `mom.planning.material.procurement_requested.v1` → `production_shortage` **demand signal** | Incoming supply by item and date; planning shortages reach purchasing through the existing requisition workflow, never as orders |
| organization | Migration `0010_planning_permissions`, roles and grants; `SYSTEM_ROLES` | Permissions |
| service-kit | Role templates `production_planner`, `scheduling_supervisor` | Dev auth / tests |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose, CI image, ESLint boundaries, e2e shared database, README | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability (prompt §3) | Main entities |
|---|---|---|
| S1 | Production planning (3.1) | `production_plan`, `production_plan_order`, `production_plan_version`, `plan_evaluation` |
| S2 | Capacity planning (3.2) | `capacity_plan`, `resource_capacity_profile`, `planning_calendar*` |
| S3 | Machine availability (3.3) | projections `machine_ref`, `machine_status_ref`, `maintenance_window`; `machine_compatibility_rule`; `resource_reservation` |
| S4 | Workforce planning (3.4) | `employee_ref`, `employee_planning_profile`; `operation_labor_requirement`; `scheduled_labor_assignment`; employee reservations |
| S5 | Material availability (3.5) | `stock_position`, `incoming_supply`, `order_material_shortage`; netting in evaluations and runs; `material_procurement_request` |
| S6 | Production scheduling (3.6) | `scheduling_run`, `production_schedule`, `schedule_version`, `scheduled_operation`, `schedule_conflict`, `resource_reservation` |
| S7 | Revisions and rescheduling (3.7) | `schedule_revision`, `schedule_revision_change`, `planning_exception` |
| S8 | Priority management (3.8) | `order_priority`, `priority_history`, policy levels / weights / escalation |
| S9 | Reports, KPIs, dashboard | SQL read models (§10) |

### 2.2 Actors

| Actor | Role | Does |
|---|---|---|
| Planning administrator | `admin`, `planning_administrator` (new) | Everything incl. configuration |
| Production planner | `production_planner` (new) | Plans, evaluations, scenarios, capacity plans, scheduling runs, draft schedule edits, revisions (create, simulate, submit), priorities (assign) |
| Senior planner / scheduling supervisor | `scheduling_supervisor` (new) | Planner + approve plans, versions and revisions, publish, lock / unlock, priority overrides, procurement requests |
| Production / operations manager | `factory_manager` | Read everything, approve plans and revisions, priority overrides |
| Production supervisor | `supervisor` | Read schedules, exceptions, own plant |
| Management viewer | `read_only` | Read plans, schedules, KPIs |
| AI agent (future) | agent principal with explicit grants | Same commands (runs, simulations, draft revisions), audited as `actor.type = agent`; cannot approve or publish (§9.3) |

### 2.3 Business rules (summary)

1. **Plans are not schedules.** A plan lists *what* (orders, quantities, due dates) for a period; only
   an **approved** (or released) plan can be scheduled (`PLAN_NOT_APPROVED`).
2. An order may be in at most one **committed** plan (submitted, approved, released, active) at a time
   (`ORDER_ALREADY_PLANNED`); scenarios are exempt. Orders must be `confirmed` / `planned` /
   `released` / `in_progress` / `on_hold` in production (`ORDER_NOT_PLANNABLE` otherwise).
3. Planned quantity > 0 and ≤ the order's remaining quantity unless the planner states an
   over-plan reason; period end ≥ period start; due dates inside or after the period.
4. Every submit, approval and change after approval writes a `production_plan_version` snapshot and
   increments `revision_no`; an approved plan that is edited returns to `draft` (re-approval).
5. Separation of duties (policy, default on): the person who submitted a plan / version / revision
   cannot approve it (`SEGREGATION_OF_DUTIES`).
6. A schedule is **never feasible** with a hard conflict; a version with hard conflicts cannot be
   submitted, approved or published (`SCHEDULE_INFEASIBLE`).
7. Publishing commits reservations **in the same transaction**: the previous published version's
   reservations are released and the new ones inserted; any overlap with another schedule's active
   reservations aborts the publish (`RESERVATION_CONFLICT`, with the resource and the clash).
8. Published and superseded versions are immutable; every change after publication is a revision that
   produces a new version (`VERSION_IMMUTABLE`).
9. A locked schedule refuses revisions, publishing and edits until unlocked (`SCHEDULE_LOCKED`).
10. Operations already started or completed in production, and operations inside the policy's frozen
    window, are pinned during rescheduling.
11. Priority overrides need a reason and the override permission; every change is in the history.
12. Material shortages create recommendations and, on request by an authorized user, a procurement
    demand signal — never a purchase order.

### 2.4 Edge cases handled

Duplicate commands (Idempotency-Key) and events (inbox + natural keys: exception dedupe key, supply
line id, stock position as-of guard, profile version guard); two planners publishing overlapping
schedules (EXCLUDE constraint, the second gets `RESERVATION_CONFLICT`); concurrent edits of a
version (`If-Match`, row locks); operations without a routing (`ROUTING_MISSING` → unscheduled with
reason); routing with a cycle (`ROUTING_CYCLE`); work centers without resources (scheduled on
work-center slots); machine excluded by a rule for every candidate (`NO_CAPABLE_RESOURCE`);
operation longer than the horizon (`HORIZON_TOO_SHORT`); calendars with no working time
(`NO_WORKING_TIME`); stale projections (snapshot age shown, warning when older than policy);
breakdown on a machine with no published reservations (exception without affected operations);
order cancelled after publication (exception `order_cancelled`, released by revision); scheduling
run fails mid-way (run `failed` with code, no partial version); queued run cancelled.

---

## 3. Report 3 — Module structure and navigation

Navigation group **Planning**:

| Screen | Route | Contents |
|---|---|---|
| Planning overview | /planning | KPI tiles (active / approved plans, orders awaiting scheduling, scheduled orders, machine and workforce utilization this week, material readiness %, open shortages, open conflicts / exceptions, overdue and at-risk orders, revisions awaiting approval), top bottlenecks, upcoming published operations |
| Production plans | /planning/plans, /…/$planId | List; create; detail: orders (planned qty, due, priority), assumptions, evaluation (capacity by resource, material readiness and shortages, labor, issues), versions, scenarios and comparison, planned vs actual, lifecycle actions |
| Capacity planning | /planning/capacity, /…/$capacityPlanId | Capacity plans (source plan / schedule / open orders, window, bucket, overrides); results: per resource and bucket theoretical / scheduled / available / committed / required / utilized / remaining, utilization bars with labels, overloads, under-use, bottlenecks |
| Resource availability | /planning/availability | Machines: availability timeline (working time, maintenance, downtime, reservations) with alternatives per work center; Workforce: roster, absences, skills coverage per requirement |
| Material availability | /planning/materials | Requirements by order / item, on hand, reserved, available, incoming (PO, date), shortage, ready date, readiness per order; *Request procurement* |
| Schedules | /planning/schedules, /…/$scheduleId | Schedules list; detail: versions (status badges: draft / pending approval / approved / published / superseded), Gantt by machine / order / work center, drag to move (draft only), pin, conflict list, metrics, explanations per operation, simulate, submit / approve / publish, lock / unlock, compare versions, planned vs actual |
| Scheduling runs | /planning/runs, /…/$runId | Runs with strategy, status, duration, feasible, scheduled / unscheduled counts; diagnostics (unscheduled with reasons, bottlenecks, decisions) |
| Schedule revisions | /planning/revisions, /…/$revisionId | Revisions with type, reason, trigger; changes table (previous vs proposed timing / resource), impact (late orders, completion deltas), approval and publish |
| Planning exceptions | /planning/exceptions | Breakdowns, maintenance conflicts, shortages, order changes, quality holds; affected operations; *Create revision*, acknowledge, resolve |
| Priorities | /planning/priorities | Orders with level, score, due, override, escalation; change / override with reason; history; impact analysis |
| Reports | /planning/reports | KPIs (§10) with CSV |
| Configuration | /planning/settings | Policy (strategy defaults, constraint modes, frozen window, approval and SoD, priority levels / weights / escalation), calendars, capacity profiles, compatibility rules, labor requirements, changeover rules |

Status is always text plus a badge (never color alone); Gantt bars carry the order number and a
pattern for pinned / conflicting operations.

---

## 4. Report 4 — Lifecycles and workflows

### 4.1 Production plan

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> submitted: submit
  submitted --> draft: return (reason)
  submitted --> approved: approve
  approved --> draft: edit (re-approval)
  approved --> released: release (eligible for scheduling + published plan)
  released --> active: first schedule published
  active --> completed: all orders completed / close
  released --> suspended: suspend (reason)
  active --> suspended: suspend (reason)
  suspended --> released: resume
  draft --> cancelled
  submitted --> cancelled
  approved --> cancelled
  released --> cancelled
  suspended --> cancelled
```

Scheduling accepts `approved`, `released` and `active` plans. Scenarios (`is_scenario`) never leave
`draft` (they are evaluated and compared, then promoted by copying their orders into the base plan).

### 4.2 Schedule version

```mermaid
stateDiagram-v2
  [*] --> draft: run / copy / manual
  draft --> pending_approval: submit (no hard conflicts)
  draft --> approved: submit (approval not required)
  pending_approval --> approved: approve
  pending_approval --> draft: return (reason)
  approved --> published: publish (reservations committed)
  published --> superseded: a newer version published
  draft --> discarded
  pending_approval --> rejected
```

Schedule (container): `draft` (no published version) → `published` → `archived` / `cancelled`; `is_locked` is a flag.

### 4.3 Revision

`draft` (base = current published version; proposed version copied) → simulate (diff + impact) →
`pending_approval` (type requires approval) or `approved` → `published` (proposed version
published) — or `rejected` / `cancelled` (proposed version discarded, published version untouched).

### 4.4 Scheduling run

`queued` → `running` → `completed` | `failed`; `queued` → `cancelled`. Synchronous runs go straight
through in the command; asynchronous ones are picked by the maintenance worker.

### 4.5 Workflows (prompt §8)

**A — Standard planning.** Eligible orders (production confirmed / planned) → planner creates a plan
(period, line, orders, quantities, due dates, assumptions) → *Evaluate*: routing and BOM explosion,
labor and capacity requirement per resource and bucket, available / committed capacity, machine and
workforce availability, time-phased material netting → issues (overload, shortage, missing routing,
no capable machine, skill gap) → planner adjusts or creates a scenario and compares → submit →
approve (SoD) → release.

**B — Automatic scheduling.** Approved / released plan → *Generate schedule* (strategy) → run:
problem built from projections (operations, precedence, candidates per compatibility rules,
calendars minus maintenance and downtime, existing reservations of other schedules, labor pool,
material ready dates) → engine (§6.3) → validator → proposed draft version with conflicts, metrics and
explanations → planner reviews, edits (move / reassign / pin, revalidated), simulates → submit →
approve → **publish**: reservations committed atomically, previous version superseded,
`schedule.published` event with the operations (production integration, §8).

**C — Machine breakdown.** `breakdown.reported` / `machine.downtime_started` → exception
`machine_breakdown` lists active reservations on the machine from now to the expected end (or the
policy's assumed repair time) → *Create revision* (type `machine_breakdown`, scope partial: affected
operations and their successors) → rescheduling run with the machine blocked → impact (orders whose
completion moves, lateness) → approve → publish; previous version stays `superseded`.

**D — Material shortage.** Stock / supply / shortage events → material readiness recomputed for
published operations (maintenance job) → `material_shortage` exception per order at risk with the
pegging (stock, incoming PO, shortfall) → recommendation: resequence (revision run with material mode
`hard`) and / or *Request procurement* (demand signal) → planner approves the revision.

**E — Urgent order.** Order approved and added to a plan (or a revision of type `urgent_order` with
the order added) → priority set to `critical` (override with reason) → *Impact analysis* (simulated
schedule vs current: displaced orders, completion deltas) → revision approved by an authorized user →
published.

---

## 5. Report 5 — Database design

Conventions: `tenant_id` on every row (RLS), `site_id` on plant-owned rows (restrictive plant RLS),
UUIDv7 keys, `timestamptz` everywhere (plant time zone from `site_ref` for day buckets and
calendars), quantities `numeric(18,6)`, minutes `numeric(14,4)`, percentages `numeric(9,4)`, audit
columns `version, created_at, updated_at, created_by, updated_by`. Append-only tables get INSERT
only. `btree_gist` for the reservation exclusion constraint.

### 5.1 ERD (core)

```mermaid
erDiagram
  production_plan ||--o{ production_plan_order : contains
  production_plan ||--o{ production_plan_version : snapshots
  production_plan ||--o{ plan_evaluation : evaluated
  production_plan ||--o{ production_plan : "scenarios (base_plan_id)"
  production_plan ||--o{ production_schedule : "scheduled as"
  production_schedule ||--o{ schedule_version : versions
  schedule_version ||--o{ scheduled_operation : contains
  scheduled_operation ||--o{ scheduled_labor_assignment : staffed
  schedule_version ||--o{ schedule_conflict : validated
  schedule_version ||--o{ resource_reservation : "commits (published)"
  scheduling_run ||--o| schedule_version : produces
  production_schedule ||--o{ schedule_revision : revised
  schedule_revision ||--|| schedule_version : "base / proposed"
  schedule_revision ||--o{ schedule_revision_change : changes
  planning_exception }o--o| schedule_revision : "resolved by"
  order_priority ||--o{ priority_history : history
  planning_calendar ||--o{ planning_calendar_shift : pattern
  planning_calendar ||--o{ planning_calendar_exception : exceptions
  resource_capacity_profile }o--|| planning_calendar : uses
  production_order_ref ||--o{ production_plan_order : "planned in"
  routing_ref ||--o{ production_order_ref : routes
```

### 5.2 Table catalogue

**Projections (read-only copies; source in parentheses; every row has its source time):**

| Table | Purpose / key columns |
|---|---|
| site_ref | Plants (organization `site.state`): code, name, time zone, status |
| item_ref | Items (product-definition `item.state`): code, name, type, base UoM, procurement, status |
| work_center_ref | Work centers (resources): site, code, name, status |
| workstation_ref | Workstations: work center, line, type, status, availability |
| machine_ref | Machines (`machine.state`): site, code, name, work center, line, lifecycle, workstation ids |
| machine_status_ref | Live machine status (`machine.status_changed`, `downtime_*`): status, down since, changed at (time-guarded) |
| routing_ref | Routing revisions (`routing.state`): item, number, revision, status, operations jsonb, dependencies jsonb |
| bom_ref | BOM revisions (`bom.state`): item, base quantity, status, lines jsonb |
| production_order_ref | Orders (`production_order.state`): status, quantities, bom / routing, planned and actual dates |
| operation_progress | Order operations (production operation events), PK = production operation id: order, operation code, status, quantities, actual start / end, `as_of` (time-guarded) |
| employee_ref | Employees (`employee.state`) |
| employee_planning_profile | Workforce planning feed: skills, certifications, roster (14 days), unavailability as jsonb; `published_at` (source time), version-guarded |
| maintenance_window | Maintenance work orders (maintenance events), PK = work order id: machine, number, title, status, planned start / end, `as_of` |
| stock_position | PK (tenant, site, item): on hand, reserved, available, restricted, `as_of` (time-guarded) |
| incoming_supply | PK = PO line id: PO, supplier, item, outstanding quantity, expected date, `as_of` |
| order_material_shortage | PK (reservation, item): released-order shortages (inventory), cleared by reservation allocation / issue / release / cancel |

**Configuration:** `number_sequence`; `planning_policy` (tenant, settings jsonb); `planning_calendar`
(site, code, name, time zone, default flag); `planning_calendar_shift` (ISO day 1–7, shift code,
start / end time, end ≤ start = crosses midnight, break minutes); `planning_calendar_exception`
(date, `closed` / `custom_hours` / `extra_shift`, times, reason); `resource_capacity_profile`
(resource type `work_center` / `workstation` / `machine`, resource, calendar, capacity units,
efficiency %, schedulable, utilization target); `machine_compatibility_rule` (scope: work center,
operation code, item — each optional; machine; `allowed` / `preferred` / `excluded`; rate factor;
setup override; reason); `operation_labor_requirement` (scope: work center, operation code, item;
skill code + minimum level, certification code, headcount, mandatory); `changeover_rule` (work
center, from item, to item, minutes).

**Planning:** `production_plan`, `production_plan_order`, `production_plan_version` (append-only),
`plan_evaluation` (append-only), `capacity_plan`, `material_procurement_request`.

**Scheduling:** `scheduling_run`, `production_schedule`, `schedule_version`, `scheduled_operation`,
`scheduled_labor_assignment`, `schedule_conflict`, `resource_reservation`.

**Revisions, priorities, exceptions:** `schedule_revision`, `schedule_revision_change`,
`order_priority`, `priority_history` (append-only), `planning_exception`.

### 5.3 Key tables (columns abbreviated; full DDL in `migrations/0001-initial.ts`)

**production_plan** — `id, tenant_id, site_id, plan_number, name, description, horizon_type
(daily|weekly|monthly|custom), period_start date, period_end date, production_line_id,
department_id, status, priority_level, assumptions jsonb, revision_no, is_scenario, base_plan_id,
scenario_name, submitted_by/at, approved_by/at, released_at, status_reason, AUDIT`.
`uq (tenant, plan_number)`, `ck period_end >= period_start`, `ck status IN (…)`,
`ck (is_scenario = (base_plan_id IS NOT NULL))`, `ix (tenant, site, status)`.

**production_plan_order** — `id, plan_id, production_order_id, planned_quantity, due_date,
planned_start_at, planned_end_at, sequence, priority_level, over_plan_reason, notes`.
`uq (plan_id, production_order_id)`, `ck planned_quantity > 0`, `ix (production_order_id)`.

**scheduling_run** — `id, site_id, run_number, schedule_id, base_version_id, result_version_id,
plan_id, revision_id, strategy jsonb, status, input_snapshot jsonb, input_digest, summary jsonb,
diagnostics jsonb, is_feasible, scheduled_count, unscheduled_count, error_code, error_message,
requested_by, requested_at, started_at, finished_at, duration_ms, attempts, version`.

**schedule_version** — `id, schedule_id, version_no, kind (initial|revision|manual),
parent_version_id, run_id, revision_id, status, is_feasible, hard_conflicts, soft_conflicts,
metrics jsonb, strategy jsonb, validated_at, submitted_by/at, approved_by/at, published_by/at,
superseded_at, status_reason, AUDIT`. `uq (schedule_id, version_no)`,
`uq (schedule_id) WHERE status = 'published'` (one published version).

**scheduled_operation** — `id, version_id, schedule_id, production_order_id, order_number, item_id,
op_key (routing operation id), operation_code, sequence, name, work_center_id, resource_type
(machine|workstation|work_center), resource_id, slot_no, quantity, setup_minutes, run_minutes,
changeover_minutes, start_at, end_at, status (scheduled|unscheduled|in_progress|completed),
is_pinned, predecessor_keys text[], due_at, priority_level, priority_score, material_ready_at,
late_minutes, explanation jsonb, constraint_flags text[]`. `uq (version_id, production_order_id,
op_key)`, `ck (status = 'unscheduled') = (start_at IS NULL)`, `ck end_at > start_at`,
`ix (version_id, resource_id, start_at)`.

**resource_reservation** — `id, site_id, resource_type (machine|workstation|work_center|employee),
resource_id, slot_no, schedule_id, version_id, scheduled_operation_id, start_at, end_at, status
(active|released), released_at, released_reason, created_at`.
`EXCLUDE USING gist (tenant_id WITH =, resource_type WITH =, resource_id WITH =, slot_no WITH =,
tstzrange(start_at, end_at) WITH &&) WHERE (status = 'active')` — **no double booking, ever**, across
all schedules and concurrent publishers.

**schedule_revision** — `id, schedule_id, revision_number, base_version_id, proposed_version_id,
revision_type (manual|machine_breakdown|maintenance|material_shortage|workforce_shortage|urgent_order
|priority_change|quantity_change|production_delay|quality|other), scope (partial|full), reason,
trigger jsonb, exception_ids uuid[], status, requires_approval, impact jsonb, initiated_kind
(user|system|agent), submitted_by/at, approved_by/at, rejected_reason, published_at, AUDIT`.

**schedule_revision_change** — `revision_id, production_order_id, order_number, op_key,
operation_code, change_type (added|removed|retimed|reassigned|requantified), old_values jsonb,
new_values jsonb, start_shift_minutes, end_shift_minutes`.

**order_priority** — `production_order_id (uq), site_id, priority_level, customer_importance 1–5,
due_date, manual_override, override_reason, override_by, override_at, calculated_score,
effective_score, escalation_level, escalated_at, AUDIT`.

**planning_exception** — `exception_type (machine_breakdown|machine_downtime|maintenance_conflict
|material_shortage|workforce_shortage|order_changed|order_cancelled|quality_hold|schedule_delay),
severity (critical|high|medium|low), status (open|acknowledged|revision_created|resolved|dismissed),
dedupe_key (uq per tenant), source_type, source_event_id, source_reference, resource_type,
resource_id, item_id, schedule_id, affected_operation_ids uuid[], affected_order_ids uuid[],
window_start, window_end, message, details jsonb, revision_id, resolved_by/at, resolution`.

### 5.4 Integrity, indexing and retention

- Composite plant-safe foreign keys `(tenant_id, site_id, x_id)` between plant tables; projections
  are referenced by id only (no FK across ownership boundaries — a projection may arrive later).
- Indexes on every foreign key, on `(tenant_id, site_id, status)` for lists, on
  `(resource_type, resource_id, start_at)` and the GiST exclusion for reservations, on
  `(version_id, start_at)` for Gantt reads.
- Plans, schedules, versions, revisions, runs, evaluations and history are **never deleted**
  (cancel / archive). `schedule_conflict` and `schedule_revision_change` are regenerated by
  validation / simulation of a *draft* (DELETE granted); `run.input_snapshot` is kept for
  reproducibility (retention policy: compress / purge after 2 years — documented, not automated).

---

## 6. Report 6 — Service architecture and the scheduling engine

### 6.1 Internal modules (prompt §5 → files)

| Logical service | Module | Owns |
|---|---|---|
| Production Planning | `application/plans.ts` | plans, plan orders, versions, scenarios, evaluations |
| Capacity Planning | `application/capacity.ts`, `domain/capacity.ts` | capacity plans; capacity measures |
| Resource Availability | `application/resources.ts`, `domain/calendar.ts` | calendars, profiles, compatibility, labor requirements, availability queries |
| Material Planning | `application/materials.ts`, `domain/materials.ts` | netting, readiness, procurement requests |
| Scheduling Engine | `domain/scheduler/*` (pure), `application/runs.ts` (problem building, runs) | runs, the `Scheduler` interface and strategies, validator, explanations |
| Schedule Management | `application/schedules.ts`, `application/revisions.ts` | schedules, versions, operations, conflicts, reservations, revisions |
| Production Priority | `application/priorities.ts`, `domain/priority.ts` | order priorities, scores, history, escalation, impact |
| Integration & Events | `consumers.ts`, `application/exceptions.ts`, `application/maintenance.ts` | projections, exceptions, background work |

### 6.2 Calendars and availability

`domain/calendar.ts` expands a calendar into **working intervals** (UTC instants) for a window in
the plant time zone: weekly shifts (minus breaks, placed in the middle of the shift as a pragmatic
approximation of unspecified break times), overridden per date by exceptions (`closed` removes,
`custom_hours` replaces, `extra_shift` adds). Resource availability = working intervals × capacity
units, **minus** maintenance windows (machine), open downtime (until the policy's assumed repair
time), workstation `unavailable` / `maintenance`, lifecycle not `active`; for capacity, available
minutes are multiplied by efficiency. Employee availability = roster entries minus approved
unavailability.

### 6.3 Scheduling engine

`SchedulingProblem` (serialisable, stored on the run) → `Scheduler.solve()` → `ScheduleProposal`
(assignments with explanations, unscheduled operations with reasons, metrics, diagnostics). The
default `ListScheduler` is a **serial schedule-generation heuristic**:

1. Jobs (orders) get a sort key from the dispatch rule: `priority` (level rank, then dynamic score,
   then due), `edd` (due date), `fcfs` (release / order created), `spt` / `lpt` (total processing),
   `critical_ratio` ((due − now) ÷ remaining processing), `bottleneck` (processing on the most
   loaded work center, then due).
2. Operations are taken in topological order of the routing dependencies (`ROUTING_CYCLE` on a
   cycle; parallel branches are independent). Earliest start = max(horizon start, order release,
   predecessors' end, material ready date when material mode is `hard`). Pinned operations keep
   their resource and time.
3. Candidates = machines / workstations of the operation's work center (or its fixed
   workstation), filtered by compatibility rules (`excluded` removed, `allowed` lists restrict,
   `preferred` ranked first) and by schedulability; without any, the work center's slots
   (capacity units). Duration = setup (or rule override, or changeover rule from the resource's
   previous item) + run × quantity ÷ (efficiency × rate factor). Working time is consumed across
   the resource's available intervals; the resource is occupied from start to end.
4. **Forward**: each candidate's earliest slot that fits (finite: also not overlapping existing
   reservations and earlier assignments; infinite: calendar only). The candidate with the earliest
   finish wins (tie: preferred, then least loaded). **Backward**: operations in reverse order from
   the due date, latest slot that fits; if a job cannot fit before the horizon start it is
   re-scheduled forward and flagged `late`.
5. Labor: requirements (skill ≥ level, certification, headcount) are matched against employees
   rostered over the slot, not absent, not already assigned; mode `hard` moves the search to the
   next slot (bounded), `warn` schedules and records `workforce_shortage`.
6. Every decision is recorded: candidates considered with their earliest finish or rejection reason
   (excluded by rule, not schedulable, no working time, busy until, no labor), the chosen resource and
   why, the binding constraint of the start (predecessor, material, resource busy, calendar,
   release), lateness.
7. An independent **validator** (`domain/scheduler/validate.ts`) checks every proposal and every
   manual edit against the hard constraints; results become `schedule_conflict` rows and
   `is_feasible`.

Strategies are registered by name (`list` today); a constraint-programming or MIP solver can be
added behind the same interface and selected per facility. Complex optimisation is deliberately
out of scope until the heuristic's results are measured against real plants (prompt §3.6).

### 6.4 Constraint model

| Constraint | Kind | Configurable |
|---|---|---|
| Capability (work center, compatibility rules) | hard | rules only |
| Operation sequence (routing dependencies) | hard | no |
| Resource availability (calendar, maintenance, lifecycle, workstation availability) | hard | calendars |
| No double booking (resources, employees) | hard (DB-enforced at publish) | no |
| Capacity limits (units) | hard in finite mode | `capacity_mode = infinite` for preliminary analysis (never publishable) |
| Labor (skills, certification, headcount) | hard / warn / ignore | `labor_mode` |
| Material availability | hard / warn / ignore | `material_mode` |
| Quantity (operation quantity = planned quantity − good quantity already produced) | hard | no |
| Due dates, priorities, changeovers, idle time, preferred resources | soft (objective, flags) | dispatch rule, weights |

A version produced with `capacity_mode = infinite` is marked `analysis_only` and cannot be published.

### 6.5 Priority score

`score = w_level·L + w_due·U + w_cr·C + w_progress·(1 − P) + w_age·A + w_material·M + w_customer·K`
(each factor normalised to 0–100; weights in policy). L: level (critical 100, high 75, normal 50,
low 25); U: due-date urgency (100 when overdue, linear to 0 at the policy horizon); C: critical ratio
urgency (100 at CR ≤ 0.5, 0 at CR ≥ 2); P: quantity progress; A: order age capped at 30 days; M:
material readiness (ready 100); K: customer importance (1–5 → 0–100). A manual override fixes the
effective level; escalation raises the level one step when the due date is within the policy's
escalation days and progress is below the threshold (once per level, recorded).

---

## 7. Report 7 — API specification

Base path `/api/v1/planning`; problem+json errors; keyset pagination (`cursor`, `limit`) on lists;
`If-Match` on state changes of versioned resources; `Idempotency-Key` on every command; dry run via
`X-Dry-Run`. Reads require the read permission in the plant (RLS filters others).

| Group | Endpoints |
|---|---|
| Configuration | `GET/PUT /policy`; `GET/POST /calendars`, `GET/PATCH /calendars/{id}`, `PUT /calendars/{id}/shifts`, `POST/DELETE /calendars/{id}/exceptions[/{exceptionId}]`; `GET/POST /capacity-profiles`, `PATCH /capacity-profiles/{id}`; `GET/POST /compatibility-rules`, `PATCH …/{id}`; `GET/POST /labor-requirements`, `PATCH …/{id}`; `GET/POST /changeover-rules`, `PATCH …/{id}` |
| Reference reads | `GET /orders/plannable`, `GET /resources` (machines, workstations, work centers of a plant with profiles), `GET /routings/{id}` |
| Production plans | `GET/POST /production-plans`, `GET/PATCH /production-plans/{id}`, `PUT /production-plans/{id}/orders`, `POST /production-plans/{id}/{submit|return|approve|release|suspend|resume|complete|cancel}`, `POST /production-plans/{id}/evaluate`, `GET /production-plans/{id}/evaluations[/latest]`, `GET /production-plans/{id}/versions`, `POST /production-plans/{id}/scenarios`, `GET /production-plans/{id}/compare?with=`, `POST /production-plans/{id}/generate-schedule`, `GET /production-plans/{id}/progress` |
| Capacity | `GET/POST /capacity-plans`, `GET/PATCH /capacity-plans/{id}`, `POST /capacity-plans/{id}/calculate`, `GET /capacity-plans/{id}/{utilization|shortages|bottlenecks}` |
| Availability | `GET /resource-availability/machines?site_id&from&to`, `GET /resource-availability/workforce`, `GET /resource-availability/calendars`, `POST /resource-availability/check`, `GET /resource-availability/reservations`, `GET /resource-availability/conflicts` |
| Materials | `POST /material-planning/check`, `GET /material-planning/requirements`, `GET /material-planning/shortages`, `GET /material-planning/readiness`, `POST /material-planning/procurement-requests`, `GET /material-planning/procurement-requests` |
| Scheduling runs | `POST /scheduling-runs`, `GET /scheduling-runs`, `GET /scheduling-runs/{id}`, `POST /scheduling-runs/{id}/cancel`, `GET /scheduling-runs/{id}/results` |
| Schedules | `GET/POST /schedules`, `GET /schedules/{id}`, `POST /schedules/{id}/{lock|unlock|archive|cancel}`, `GET /schedules/{id}/gantt?version_id&view=machine|order|work_center|employee`, `GET /schedule-versions/{id}`, `POST /schedule-versions/{id}/{simulate|submit|return|approve|reject|publish|discard}`, `PATCH /scheduled-operations/{id}` (move / reassign / pin in a draft), `GET /schedule-versions/compare?base&target`, `GET /schedules/{id}/actuals` |
| Revisions | `POST /schedules/{id}/revisions`, `GET /schedules/{id}/revisions`, `GET /schedule-revisions`, `GET /schedule-revisions/{id}`, `POST /schedule-revisions/{id}/{reschedule|simulate|submit|approve|reject|publish|cancel}`, `GET /schedule-revisions/{id}/impact` |
| Priorities | `GET /production-priorities`, `POST /production-priorities` (set level / importance / due), `POST /production-orders/{id}/priority` (override with reason), `GET /production-orders/{id}/priority-history`, `POST /priority-impact-analysis`, `POST /production-priorities/recalculate` |
| Exceptions | `GET /exceptions`, `GET /exceptions/{id}`, `POST /exceptions/{id}/{acknowledge|resolve|dismiss}` |
| Reports | `GET /dashboard`, `GET /reports/{kpis|schedule-adherence|utilization|revisions|material-readiness}` (CSV with `Accept: text/csv` on the web side) |

Example — create a run (synchronous, ≤ 500 operations):

```json
POST /api/v1/planning/scheduling-runs
{ "plan_id": "0193…", "strategy": { "direction": "forward", "capacity_mode": "finite",
  "dispatch_rule": "priority", "material_mode": "warn", "labor_mode": "warn" },
  "horizon_start": "2026-12-09T06:00:00Z", "horizon_end": "2026-12-23T06:00:00Z" }
→ 201 { "id": "…", "run_number": "SR-000012", "status": "completed", "is_feasible": true,
  "result_version_id": "…", "schedule_id": "…", "scheduled_count": 42, "unscheduled_count": 0,
  "summary": { "makespan_minutes": 9120, "late_orders": 1, "total_tardiness_minutes": 340,
               "changeovers": 6, "utilization_pct": { "…machine id…": "81.2" } } }
```

Validation errors (422 `VALIDATION_FAILED` with field violations), state errors (409
`INVALID_STATE_TRANSITION` with allowed source states), domain conflicts (409 with codes such as
`RESERVATION_CONFLICT`, `SCHEDULE_INFEASIBLE`, `SCHEDULE_LOCKED`, `ORDER_ALREADY_PLANNED`,
`SEGREGATION_OF_DUTIES`, `VERSION_IMMUTABLE`), 412 `VERSION_CONFLICT` on stale `If-Match`.

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.planning.<entity>.<event>.v1`, partition key = aggregate id, outbox)

| Event | When | Payload (main fields) |
|---|---|---|
| `production_plan.created / updated / submitted / approved / released / suspended / completed / cancelled` | Plan lifecycle | plan id, number, site, status, period, order count, revision_no |
| `scheduling_run.started / completed / failed` | Runs | run id, number, schedule, plan, strategy, feasible, counts, error code |
| `schedule.generated` | A run produced a draft version | schedule, version, run, feasible, metrics |
| `schedule.published` | Version published (reservations committed) | schedule, version, previous version, revision, **operations[]** (order id / number, op code, sequence, work center, resource type / id, start, end, quantity) |
| `schedule.revised` | Revision published | revision, type, reason, changed operation count, impact summary |
| `schedule.changed` | Lock / unlock / archive / cancel | schedule, action |
| `schedule.conflict_detected` | Validation found hard conflicts in a version submitted / or exception found conflicts on a published one | schedule, version, conflicts[] |
| `schedule.at_risk` / `schedule.delayed` | Maintenance job: material / resource risk, or published operations behind plan | schedule, operations, orders, reason |
| `priority.changed` | Level / override / escalation | order id, from / to level and score, source, reason |
| `capacity.shortage_identified` | Calculation / evaluation found overloads | resource, bucket, required, available |
| `material.shortage_identified` | Evaluation / readiness check found a shortage | site, item, shortage, need date, orders |
| `material.procurement_requested` | *Request procurement* | request id, site, item, quantity, need date, plan / order references |
| `resource.conflict_detected` | Publish refused or exception overlapping reservations | resource, intervals, versions |

Delivery: transactional outbox → Kafka (at least once); consumers dedupe by event id. Versioning:
additive fields only in `v1`; breaking changes go to `v2` in parallel.

### 8.2 Consumed

| Source event | Handler | Effect |
|---|---|---|
| organization `site.state` | reference | `site_ref` |
| product-definition `item.state`, `routing.state`, `bom.state` | reference | `item_ref`, `routing_ref`, `bom_ref` |
| resources `work_center.state`, `workstation.state`, `machine.state` | reference | projections |
| resources `machine.status_changed`, `machine.downtime_started/ended` | machine status | `machine_status_ref`; `downtime_started` → exception `machine_downtime` with affected reservations |
| production `production_order.state` | reference + order watch | `production_order_ref`; a planned / scheduled order that becomes `cancelled` or changes quantity → exception `order_cancelled` / `order_changed` |
| production `operation.*` | progress | `operation_progress` (time-guarded) |
| workforce `employee.state`, `employee.planning_profile` | reference | `employee_ref`, `employee_planning_profile` |
| maintenance `work_order.*` | maintenance windows | `maintenance_window`; a window overlapping active reservations → exception `maintenance_conflict` |
| maintenance `breakdown.reported` | breakdown | exception `machine_breakdown` with affected reservations |
| inventory `stock.availability_changed` | stock | `stock_position` |
| inventory `reservation.shortage_detected` / `allocated` / `issued` / `released` / `cancelled` | shortages | `order_material_shortage`; new shortage on a scheduled order → exception `material_shortage` |
| procurement `purchase_order.supply_changed` | supply | `incoming_supply` (replace the PO's lines) |
| quality `inspection.failed`, `non_conformance.created` (with a production order) | quality | exception `quality_hold` |

All handlers are idempotent (inbox + version / time guards + exception dedupe keys).

### 8.3 Outbound integrations

- **Procurement** consumes `material.procurement_requested` → demand signal `production_shortage`
  keyed `planning:<request id>` (procurement's requisition approval workflow applies).
- **Production** (follow-up): consume `schedule.published` to set order / work order planned dates.
- **Resources** (follow-up): mirror reservations as availability periods `source_type = planning`.

### 8.4 Reservation safety without distributed transactions

Reservations live in planning's database: publish = one local transaction (release old, insert new,
EXCLUDE guard, mark versions, outbox). Nothing in another service has to succeed for a publish to be
consistent; downstream consumers are idempotent and converge. A failed publish leaves the previous
published version and its reservations untouched (compensation is not needed because nothing was
committed). Reconciliation: the maintenance job recomputes material readiness and resource risks for
published versions and raises exceptions; projections can be rebuilt by replaying compacted topics.

---

## 9. Report 9 — Permission matrix and security

| Permission | Scope | planner | scheduling_supervisor | factory_manager | supervisor | read_only | admin |
|---|---|---|---|---|---|---|---|
| planning.plan.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.plan.manage (create, edit, submit, evaluate, scenarios) | site | ✓ | ✓ | | | | ✓ |
| planning.plan.approve (approve, return, release, suspend, cancel) | site | | ✓ | ✓ | | | ✓ |
| planning.capacity.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.capacity.calculate | site | ✓ | ✓ | ✓ | | | ✓ |
| planning.resource.read (availability, reservations) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.material.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.material.request_procurement | site | | ✓ | ✓ | | | ✓ |
| planning.schedule.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.schedule.create (runs, drafts, edits, simulate, submit) | site | ✓ | ✓ | | | | ✓ |
| planning.schedule.approve | site | | ✓ | ✓ | | | ✓ |
| planning.schedule.publish | site | | ✓ | ✓ | | | ✓ |
| planning.schedule.lock (lock / unlock / archive) | site | | ✓ | ✓ | | | ✓ |
| planning.revision.create | site | ✓ | ✓ | | | | ✓ |
| planning.revision.approve | site | | ✓ | ✓ | | | ✓ |
| planning.priority.change (level, importance, due) | site | ✓ | ✓ | ✓ | | | ✓ |
| planning.priority.override | site | | ✓ | ✓ | | | ✓ |
| planning.exception.manage | site | ✓ | ✓ | ✓ | ✓ | | ✓ |
| planning.report.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| planning.config.manage | org | | | | | | ✓ (+ planning_administrator) |
| planning.audit.read | org | | | ✓ | | ✓ | ✓ |

9.2 Plant boundaries: every plant table has restrictive plant RLS; every command checks the
permission in the document's plant. 9.3 Agents: an agent principal may hold `plan.manage`,
`schedule.create`, `revision.create` (runs, simulations, draft revisions with `initiated_kind =
agent`), never `*.approve`, `schedule.publish` or `priority.override`; all actions are audited
with the actor type.

---

## 10. Report 10 — KPI definitions

All KPIs per plant and period `[from, to)` (default: last 4 weeks), grouped by week; timestamps are
event times recorded by the owning module (production actuals) or planning (publish, approval).

| KPI | Formula | Sources | Interpretation |
|---|---|---|---|
| Plan completion rate | completed plan orders ÷ plan orders of plans whose period ended in the window | plans, order projection | Higher is better |
| Planned vs actual quantity | Σ finished good ÷ Σ planned quantity (plan orders) | plans, orders | ~100 % |
| Plan approval time | avg(approved_at − submitted_at) | plans | Lower is better |
| Scheduling coverage | plan orders with a published scheduled operation ÷ plan orders (approved / released / active plans) | plans, published versions | 100 % target |
| Machine utilization (planned) | reserved minutes ÷ available minutes (calendar − maintenance) per machine | reservations, calendars | 70–85 % healthy |
| Bottleneck frequency | weeks in which a resource had the highest utilization ≥ 85 % | capacity results | Persistent bottleneck → investment |
| Schedule adherence | published operations whose actual start is within ± tolerance (policy, default 60 min) of the planned start ÷ published operations that started | published versions, operation progress | Higher is better |
| On-time completion | orders completed (production actual end) ≤ due date ÷ orders completed | orders, plan due dates | Higher is better |
| Schedule stability | 1 − (operations changed by revisions ÷ operations published) | revisions, versions | Higher is better |
| Revision frequency | revisions published per schedule per week; % schedules revised after publication | revisions | Lower is better |
| Revision approval time | avg(approved_at − submitted_at) | revisions | Lower is better |
| Revision reasons | count by revision type | revisions | Pareto of disruptions |
| Schedule generation time | avg run duration_ms | runs | Performance |
| Feasibility rate | feasible runs ÷ completed runs | runs | Higher is better |
| Material readiness rate | scheduled orders material-ready at planned start ÷ scheduled orders | readiness | Higher is better |
| Orders delayed by material | exceptions `material_shortage` with affected orders | exceptions | Lower is better |
| Resource conflict frequency | hard conflicts found + publish refusals per week | conflicts, audit | Lower is better |

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Roadmap

| Milestone | Content | Depends on |
|---|---|---|
| M0 Prerequisites | workforce planning profile feed; procurement supply feed and planning request consumer; organization 0010; role templates; infra wiring | — |
| M1 Foundation | contracts, service skeleton, migration, projections and consumers, configuration (policy, calendars, profiles, rules) | M0 |
| M2 Plans | plans, orders, versions, lifecycle, scenarios, plannable orders | M1 |
| M3 Availability & materials | calendar engine, machine / workforce availability, material netting, evaluations, procurement requests | M2 |
| M4 Capacity | capacity plans and measures, bottlenecks | M3 |
| M5 Engine | problem builder, list scheduler (forward / backward, finite / infinite, rules, labor, materials), validator, explanations, runs (sync + queued) | M3 |
| M6 Schedules | versions, manual edits, simulation, approval, publish with reservations, lock, compare, actuals | M5 |
| M7 Revisions & priorities | revisions with rescheduling, changes, impact, approval; priorities, scores, overrides, escalation, impact analysis | M6 |
| M8 Exceptions & jobs | consumers raising exceptions, maintenance job (queued runs, escalation, delay / risk) | M6–M7 |
| M9 Reports | dashboard and KPIs | M6–M8 |
| M10 Web | navigation, all screens, Gantt with drag-and-drop | M2–M9 |
| M11 Verification | unit (calendar, engine, validator, priority, netting, capacity), integration on real PostgreSQL (scenarios §11.2), cross-service feed tests | all |
| M12 Next | ~~production consumes `schedule.published`~~ (done, 12.2: scheduled dates beside planned dates); resources mirrors reservations; organization calendars replace planning calendars; CP / MIP strategy behind `Scheduler`; demand forecasts; multi-level MRP (planned orders); AI agents through the same commands | — |

### 11.2 Testing strategy

**Unit:** calendar expansion (time zones, midnight shifts, exceptions, breaks); capacity measures;
material netting and pegging; priority scores and escalation; engine: precedence, parallel branches,
finite vs infinite, forward vs backward, dispatch rules, compatibility rules, changeovers, labor
hard / warn, material hard / warn, pinned operations, unscheduled reasons, explanations; validator
(overlap, precedence, outside working time, capability, labor).

**Integration (real PostgreSQL):** schema drift; scenario 1 normal scheduling (plan → evaluate →
approve → run → publish → reservations → event); 2 limited capacity (orders queue on one machine);
3 workforce shortage (warn vs hard); 4 material shortage (hard mode delays / unschedules; procurement
request event); 5 machine breakdown → exception → revision → publish, previous version superseded;
6 maintenance conflict; 7 urgent order → priority override → impact analysis; 8 competing orders on
one machine (no overlap); 9 dependencies; 10 parallel operations; 11 partial completion (remaining
quantity, completed operations pinned); 12 revision after publication with diff; 13 concurrent
publishes (EXCLUDE → `RESERVATION_CONFLICT`); 14 duplicate events; 15 plant isolation; SoD.

**Cross-service:** workforce profile feed; procurement supply feed and planning request → demand
signal; organization permissions.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Contract | `packages/contracts/src/planning.ts`: enums and action lists (plan, schedule, version, run, revision, exception), `SchedulingStrategy` and `PlanningPolicyBody`, request schemas and list queries, typed views for every read (plans, evaluations, capacity plans and buckets, availability, reservations, materials, runs and diagnostics, schedules, versions, operations with explanations, Gantt, comparisons, actuals, revisions with impact, priorities, exceptions, dashboard, KPIs), `PLANNING_EVENTS` / `PLANNING_TOPICS`, and the feed contracts `SchedulePublishedData`, `ProcurementRequestedData`, `EmployeePlanningProfileData`, `PurchaseSupplyData` |
| Service | `services/planning` (port 8110, schema `planning`, 43 tables): migration `0001_initial` with tenant / plant RLS and grants, Drizzle model, 5 controllers (configuration; plans; capacity, availability and materials; runs, schedules and versions; revisions, priorities, exceptions and reports), 36 commands with audit, transition log and outbox, consumers (`planning.reference-data`, `.production`, `.resources`, `.materials`, `.workforce`, `.quality`), maintenance job (`maintain.ts`: queued runs, priority recalculation and escalation, delay detection and resolution), relay |
| Domain | Calendar expansion (time zones, DST, overnight shifts, breaks, closed days, custom hours, extra shifts); the list scheduler behind a `Scheduler` interface (topological order, precedence with overlap, finite / infinite capacity, forward / backward, seven dispatch rules, compatibility rules, changeovers, labour and material hard / warn / ignore, pinned operations, blocked windows, unscheduled reasons, per-operation explanations); the validator (overlaps, precedence, outside working time, capability, labour); priority scores with escalation; time-phased material netting and pegging; state rules (`src/domain/*`) |
| Integrations | Production: order state, operations and progress (actuals mirrored on published operations; cancellations and quantity changes raise exceptions). Resources: machines and live machine status (downtime raises `machine_downtime`). Maintenance: work-order windows (`maintenance_conflict`) and breakdowns. Inventory: availability positions and reservation shortages (`material_shortage`). Quality: failed inspections and NCRs on an order (`quality_hold`). Procurement: incoming supply from the new PO feed, and `procurement_requested` → demand signal. Workforce: planning profiles from the new feed. Planning publishes `schedule.published`, `schedule.delayed` and `procurement_requested` |
| Other services (M0) | **workforce**: migration `0002_planning_feed` (`planning_feed_state`), `application/planning-feed.ts` (14-day profile: skills, certifications, roster with shift code, approved absences; published only when its digest changes), maintenance step 5. **procurement**: migration `0002_planning_feed` (`supply_feed_state`), `application/supply-feed.ts` (outstanding quantity and expected date per open PO line, published on change), consumer `procurement.planning-requests` (planning requests become `production_shortage` signals keyed `planning:<request_id>`), maintenance step. **organization**: migration `0010_planning_permissions` (21 permissions, roles Planner / Scheduling Supervisor / Planning Administrator, grants to existing system roles per the §9 matrix). **service-kit**: role templates |
| Infrastructure | Postgres init and Supabase bootstrap (`mom_planning`, `planning_app` / `planning_system`), Kong route `/api/v1/planning`, Vite proxy, docker-compose (planning migrate, api, relay, consumers, jobs), CI image matrix, ESLint service boundaries, e2e shared database, README |
| Web | `api/planning.ts` (queries keyed under `plan`, one invalidation per command), `components/PlanningParts.tsx` (badges, command runner, lifecycle action bar with reason / confirmation prompts, document links, resource picker, time-scaled **Gantt chart** with non-working time, maintenance / downtime / other-schedule blocks, now line, late and conflict colouring, pinned bars, tooltips and selection, load bars), `pages/PlanningPages.tsx` (dashboard with KPI tiles opening pre-filtered lists, bottlenecks, exceptions by type and upcoming operations; plan list and entry; plan detail with lifecycle, order selection from plannable orders (quantities, priorities, change reason on approved plans), evaluation (feasibility, resource load, materials, labour, issues, stale-evaluation warning), progress, scenarios with side-by-side comparison, schedules, details and revision history; *Generate schedule* with horizon and strategy; scheduling runs and run diagnostics; schedules list; schedule detail with version picker and version workflow, metrics, Gantt by machine / work center / order / employee, operation panel with the *why here* explanation and candidates, manual move / reassign / pin with cascade on drafts, operations, conflicts, version comparison, plan vs actual, revisions and versions), `pages/PlanningOpsPages.tsx` (revisions list and detail with impact, changes and the proposed Gantt; exceptions list and detail with acknowledge / resolve / dismiss and *Create revision* prefilled from the exception (type, affected operations, blocked machine window); capacity plans with a resource × bucket heat map; resource availability (machines, workforce, skill coverage, reservations, conflicts); material planning (requirements, shortages with *request procurement*, order readiness, requests); priorities with edit, override, history and impact simulation; reports (KPIs with formulas and weekly series, revision reasons); settings (policy, calendars with exceptions, capacity profiles, compatibility, labour and changeover rules)); 18 routes, 12 navigation entries |

### 12.2 Decisions taken during implementation

- **Commitment is checked at submit, not while drafting.** A draft plan may contain orders that
  another committed plan already holds; `ORDER_ALREADY_PLANNED` is raised when the plan is
  submitted (and the plannable-order picker marks such orders). Drafts stay cheap to build and compare.
- **`production_plan_version` is mutable for the service role.** The row of the current (draft)
  revision is refreshed while the plan is edited; earlier revisions are never written again. It was
  first granted append-only, which made `CreatePlan` fail with 42501; the grant was changed in
  `0001_initial` (not yet released).
- **Added command `RecalculatePriorities`** (`POST /production-priorities/recalculate`,
  `planning.priority.change` organization-wide) so a planner can apply new weights immediately
  instead of waiting for the maintenance job.
- **Extra read endpoints** beyond §7: `GET /resource-availability/skills` (skill coverage per labour
  requirement) and `GET /resource-availability/conflicts` (conflicts on in-flight and published
  versions of a plant). Reports are served as `GET /reports/{kpis|schedule-adherence|utilization|revisions|material-readiness}`.
- **Feed versions.** The workforce profile and procurement supply events carry their own version
  sequence (stored in `planning_feed_state` / `supply_feed_state`), not the employee or purchase
  order aggregate version, so planning's version guard is not confused by unrelated edits.
- **Gantt editing.** On a draft version a bar can be dragged to a new time (snapped to 15 minutes)
  and, in the by-machine view, dropped on another machine's row; clicking a bar opens the operation
  panel with the same move as a form (start, resource, pin, cascade). Both send
  `PATCH /scheduled-operations/{id}`, and the version is validated again after each move.
- **Plant authorization** is checked inside each command (`permission: null` on the bus); reads use
  row-level security per plant.
- **Quantities to make** (fixed while adding scenario 11). An operation was planned for the order
  quantity less its own good output, ignoring finished goods; and a plan's quantity — which already
  leaves out what was finished when the order was planned — had finished goods subtracted again in
  runs, evaluation, material requirements and capacity plans. One rule now applies everywhere
  (`domain/materials.ts`: `quantityToMake`, `operationQuantityToMake`): the target is the order
  quantity (or the plan's, when it over-plans with a reason) less finished goods, capped by the
  plan's quantity; an operation also leaves out what already passed through it.
- **Read-only POSTs answer 200.** `POST /priority-impact-analysis`, `/material-planning/check` and
  `/resource-availability/check` store nothing, so they no longer answer 201.
- **One query at a time per transaction.** Reads that started several queries together on one
  transaction client (which `pg` queues and deprecates) now run them in turn (`inSequence`).
- **Production follows the published schedule without giving up its dates.** Production consumes
  `schedule.published` and stores, beside its own planned start and end, the schedule, version and
  window of each order, and the start, end, resource and quantity of each operation (migration
  `0002_planning_schedule`). Production users keep entering planned dates; planning never writes
  them. Only the consumer writes the scheduled columns, and it does not bump the order's version,
  so a re-plan does not interrupt someone editing the order. An event applies to an order only
  when it is newer than what the order holds (publish time, or a later version of the same
  schedule): redelivered and late events, and an older version of a schedule the order has left,
  change nothing. Operations a new version leaves out are cleared unless they have started; an
  order the new version drops loses its schedule. The API returns `schedule` on orders and
  operations; the order screen shows "Scheduled" beside "Planned", per operation too, with a link
  to the schedule.
- **Browser tests run against a stubbed API.** Playwright drives the real app (Vite dev server,
  dev sign-in) in Google Chrome; `/api/v1/**` is answered in the page. The planning and production
  fixtures are real responses captured from the services' integration tests, and the stubs are
  validated against the contracts on every run, so they cannot drift silently. Full-stack runs
  stay with the Kafka e2e and `docker compose --profile apps`.
- **Planning announces when a schedule stops holding its slots.** Archiving a published schedule
  or cancelling a draft emits `mom.planning.schedule.released.v1` (`ScheduleReleasedData`: schedule,
  plant, `archived` / `cancelled`, reason, last published version). Production and resources use
  it to drop what they hold for that schedule. A published schedule can only be archived; cancel
  stays a draft action.
- **Work orders follow the schedule unless someone set their dates.** A work order records where
  its planned dates came from: `planned_dates_source` = `order`, `schedule` or `user` (production
  migration `0003_work_order_dates_source`). A work order created without dates takes its
  operation's scheduled slot when there is one (`schedule`), otherwise the order's dates
  (`order`); dates entered when creating or editing make it `user`, and planning never moves it
  again. When a schedule is published or released, production moves only work orders that have
  not started (pending, ready) and are not `user`: to the operation's slot, or back to the order's
  dates when the slot goes away. The move goes through the work-order domain, bumps its version,
  and writes the `updated` event and state snapshot to the outbox like a command would
  (`appendAggregates` in service-kit, acting as the system actor `planning`). The order's own
  planned dates are still never written.
- **Behind schedule.** Orders and operations report `is_behind_schedule` when the scheduled end
  has passed and the order is not finished (the operation is not completed, skipped or cancelled).
  It is computed when read, beside the existing `is_delayed` against the planned dates. The order
  list and order page show an orange *behind schedule* badge; late operations are marked
  *· behind*; work orders whose dates came from the schedule say so.
- **Resources mirrors reservations on the machine calendar.** Consumer
  `resources.planning-reservations` turns each published version's machine operations into
  `reserved` availability periods (`source_type = planning`, `source_reference` = schedule id).
  Back-to-back or overlapping operations on a machine become one period; time already blocked
  by another exclusive period (maintenance, downtime) is cut out, and the machine timeline gets an
  `availability.planning_reserved` entry naming the operations that collided with it. Planning's
  own reservations stay the source of truth: resources does not refuse a schedule. A new version
  replaces the schedule's periods; release cancels them. The table `planning_schedule_mirror`
  (resources migration `0003_planning_reservations`) keeps the latest publish time per schedule
  and its release, so late, older or post-release events change nothing.
- **Browser fixtures are recorded from the services.** The planning integration test has an
  opt-in block that builds a full planning world (approved and draft plans, a run, a published
  schedule, a draft revision, an exception, a capacity plan) and writes every GET response the
  screens need, keyed by URL template (`apps/web/e2e/fixtures/planning-urls.json`); the production
  test captures an order after a schedule reached it. Set `CAPTURE_BROWSER_FIXTURES=<output
  file>` and run the test to refresh them. In the browser an unrecorded GET fails the test, so a
  screen that starts reading a new endpoint shows up at once.
- **What-if checks have screens.** *Check a window* on Resource availability asks
  `POST /resource-availability/check` whether one machine, workstation, work center or employee
  of the plant is free for a chosen window and lists why not (outside working time, maintenance,
  downtime, reservations, not rostered). *Check orders* on Material planning sends chosen orders
  to `POST /material-planning/check` and shows their readiness and material lines. Neither stores
  anything. The planning capture records both answers (keys `POST <path>`) beside the GETs.
- **The employee page is recorded whole.** The workforce integration test has an opt-in block
  (`employee page world`) that builds an employee with a job, a skill assessment, a verified
  certification, a shift and its assignment, a workstation assignment, approved training, a task
  and a published schedule booking them twice (one booking clashing with the training), then
  records every GET the twelve tabs make (`fixtures/workforce-urls.json`,
  `workforce-world.json`). `employee.e2e.ts` checks each tab shows the recorded data with no
  unrecorded request and no error, and that *Add period* posts a planned leave with an
  idempotency key. The replay helper takes the API prefix, so planning and workforce share it.
- **A live stack for the browser.** `tests/e2e/src/live-stack.ts` runs organization, product
  definition, resources, production, workforce and planning in one process on their usual ports
  against the Docker test databases and Redpanda, with their outbox relays and Kafka consumers,
  and seeds everything through the public APIs (plant, work centers, workstation, items, BOM,
  routing, released order, an operator with the skill and a shift, a labour requirement, a run
  in hard labour mode, submit → approve → publish), waiting until each projection arrives.
  `playwright.live.config.ts` starts it and a Vite server proxying to it; `pnpm test:live` runs
  `e2e/live/*.live.ts` with the real clock and no stubs.
- **The published event carries the crew.** Each operation in `schedule.published` lists the
  employees planning booked for it (`crew`: employee, skill, start, end; empty when labour is not
  planned, and defaulted for older events).
- **Workstation bookings are a read model in resources.** A workstation has capacity units, not
  an exclusive calendar, so resources keeps planning's workstation operations in
  `planning_workstation_reservation` (migration `0004_planning_workstation_load`), replaced with
  each version and deleted on release, behind the same `planning_schedule_mirror` guard.
  `GET /workstations/{id}/planning-load?from&to` (default: the next 14 days) returns the bookings
  with the most running at once during each one, and flags those above the capacity units. The
  resources screen shows it as *Planned load* per workstation.
- **Employee bookings are a read model in workforce.** Consumer `workforce.planning-reservations`
  keeps the crew of each published version in `planning_employee_reservation` (migration
  `0003_planning_reservations`, with its own `planning_schedule_mirror`), for employees of the
  schedule's plant only. Workforce does not turn a booking into a task assignment: staffing stays
  a supervisor's decision. `GET /workforce/employees/{id}/planning-load` returns the bookings with
  what each clashes with: approved absences (not *restricted*) and exclusive task assignments for
  other orders (work on the same order is the booking being carried out). The employee's Tasks
  tab lists them under *Booked by planning*.
- **A user can hand a work order back to planning.** `POST /work-orders/{id}/follow-planning`
  (`If-Match`, `production.work_order.manage`) puts a work order that has not started back on its
  operation's slot, or on the order's dates while there is no schedule, and new schedules move it
  again. A started work order answers 409 `WORK_ORDER_STARTED`. The work-order list shows *dates
  set by hand · follow planning*.
- **Bookings that become impossible are planning exceptions.** Planning stays the owner of its
  bookings, so the clash is raised where it can be resolved (a revision), not refused where the
  absence or outage is recorded: illness and broken benches cannot be refused.
  - A workforce profile whose approved absence overlaps the employee's crew assignments in a
    published schedule raises `workforce_shortage` (resource: the employee; affected: the
    operations they are booked on, found through the crew assignments). An absence that
    disappears from a newer profile resolves it; an older profile changes nothing.
  - A workstation that published operations use going inactive or unavailable raises the new
    type `workstation_unavailable` (planning migration `0002_workstation_exception`), one open
    exception per workstation; available again resolves it. *Create revision* from it blocks
    the workstation like a machine.
  - Exceptions show employees by number and name.
- **Workforce asks for a reason before taking booked crew away.** An exclusive task assignment
  that overlaps the employee's planning booking for another order answers 409
  `PLANNING_BOOKING_CONFLICT` (naming the order, operation and schedule) unless it carries an
  `override_reason` from someone with the task override permission; the reason is stored and
  the response warns `planning_booking`. Work on the same order is the booking being carried
  out and needs no reason.
- **Started work orders keep their dates on purpose.** Planning pins operations that have
  started (a revision cannot move them) and production keeps their slot when a revision leaves
  them out, so the slot of a started work order does not change; there is nothing to follow.
- **Fix in resources (pre-existing).** `machineNames` started its queries together on one
  transaction client; they now run in turn.
- **Fix in production (pre-existing).** Two reads ran three queries at once on one transaction
  client (the same `pg` deprecation as above); they now run in turn.
- **Fix in procurement (pre-existing).** `flagDelayedDeliveries` selected an ambiguous `id` after
  joining `site_ref`, so procurement's maintenance job failed before reaching later steps. It now
  locks the deliveries in a subquery (`FOR UPDATE OF d SKIP LOCKED`) and joins the plant zone outside it.

### 12.3 Test results (local, PostgreSQL in Docker)

| Suite | Result |
|---|---|
| planning — unit (`domain.test.ts`) | 22 / 22: spans, DST, calendars (closed, custom hours, extra and overnight shifts), scheduler (topological order, precedence and capacity, priority, blocked windows, unscheduled reasons, pinned operations, backward), validator overlaps, priority, material netting (partial vs short, reserved stock), line requirement, quantities to make (finished goods, plan quantities, over-planning, operation output), state rules |
| planning — integration (`planning.int.test.ts`) | 24 / 24 (new: a used workstation going to maintenance raises one `workstation_unavailable` with the affected operation, a further change raises no second one, available again resolves it, an unused workstation raises nothing; a booked operator's absence raises `workforce_shortage` on the booked operations, a redelivery or an absence without bookings adds nothing, an older profile changes nothing, the absence withdrawn resolves it. Earlier: the published event carries each operation's crew inside its slot; archiving a published schedule releases its reservations and emits one `schedule.released`; cancelling it is refused). Scenario 1: plan approval, duplicate commitment refused at submit, evaluation, run → submit → approve → publish with reservations, Gantt and one published event. 2, 8, 9: competing orders queue on the only schedulable machine without overlaps, precedence kept, bottleneck reported. 3: labour hard mode waits for the qualified operator's shift (crew assigned), warn mode starts earlier with `LABOR_SHORTAGE` and soft conflicts only. 4: material hard mode leaves the short order unscheduled (`MATERIAL_UNAVAILABLE`), warn mode flags it, confirmed supply lets it start on its expected date, the material check answers 200, a procurement request emits one `procurement_requested` event. 5: downtime → exception → revision → publish → resolved. 6: maintenance work order → `maintenance_conflict` on the affected operation, a full revision keeps the machine free in the window, completion resolves the exception. 7: priority impact simulation stores nothing; an urgent critical order added by an approved revision goes first, the old version is superseded, reservations follow (12: the revision lists added operations). 10: parallel operations run at the same time on two machines. 11: a partly completed order plans only the remaining operation and quantity (open-order run, plan run and evaluation); a started operation stays pinned in a revision. 13: two overlapping schedules published at the same time — exactly one wins, the other gets 409 (`RESERVATION_CONFLICT` / `HARD_CONFLICTS`), no double booking, one published event, the loser is refused again with `HARD_CONFLICTS`. 14: redelivered downtime and cancellation events and a stale order snapshot change nothing; a repeated operation event keeps one progress row and the first start. Separation of duties when the policy turns it on (plans and versions); delay detection; order cancellation; priority override; plant isolation; dashboard and KPIs |
| workforce | 35 / 35 (+1 opt-in recording of the employee page world) (new: profiles published only when they change; crew bookings — an exclusive task over a booking for another order is refused with `PLANNING_BOOKING_CONFLICT` and accepted with a reason (warning `planning_booking`), outside the booking it needs none; only employees of the schedule's plant, a clash with approved training and with an exclusive task for other work, none with work on the same order, minutes inside the window, v2 replaces v1, a late v1 is ignored, release removes them and a later publish is ignored, 404 and 422 on the read) |
| procurement | 33 / 33 (new: supply feed; planning request → demand signal) |
| organization (unit) | 27 / 27 (new: planning roles and grants, separation of duties) |
| service-kit | 28 / 28 |
| e2e shared database | 4 / 4 (with Kafka: 6 / 6) (planning migrated as a non-superuser, model matches, cross-schema access denied) |
| e2e over Kafka (`production-flow`, Redpanda) | 1 / 1 (now also: work order 0010 takes the operation's slot, source `schedule`): planning receives plant, workstation, routing and the released order through the topics alone, schedules it (operation bound to its workstation), publishes, a downstream subscriber receives `schedule.published`, and production shows the scheduled window and operation slot while its planned dates stay as entered |
| production — unit (`schedule-view.test.ts`, new) | 3 / 3: a new order has no schedule; an edit keeps the projected schedule beside the planned dates; the view maps it and satisfies the contract. Production had no unit tests, so its `test:unit` task failed with "no test files" |
| production — integration (`production.int.test.ts`) | 14 / 14 (new: a user hands a work order back to planning — the order's dates without a schedule, the slot with one, a stale version gets 409 `VERSION_CONFLICT`, a started work order 409 `WORK_ORDER_STARTED`. Earlier: work orders move with the schedule unless a user dated them, with the `updated` event and state snapshot in the outbox; a split work order takes its operation's slot; release puts work orders back on the order's dates; orders and operations behind the published schedule are flagged. Earlier: published schedule through the real consumer — stored beside the planned dates without a version bump, a duplicate is skipped by the inbox, a late event changes nothing, a started operation keeps its slot when a revision leaves it out, an order dropped by a revision loses its schedule, an order moved to another schedule ignores an earlier-published version of the old one, an unknown order is skipped) |
| resources — integration (`machines.int.test.ts`) | 38 / 38 (new: workstation bookings — two parallel jobs within two capacity units, a third from another schedule over capacity, a booking reaching into the window still counts, v2 replaces v1, a late v1 is ignored, release removes them, a reversed window answers 422. Earlier: planning reservations — operations merged into one period, a period split around maintenance with a timeline note, free windows reflect them, one `availability_changed` per period, v2 replaces v1, a late v1 is ignored, release cancels them, a publish after release is ignored) |
| web — browser (`apps/web/e2e`, Playwright, Chrome) | 30 / 30 (new: *Check a window* sends the resource and window and lists the recorded reasons; *Check orders* sends the chosen orders and shows readiness and shortages; routing flow diagram and dependency editing, BOM alternative unit and notes (Module B). Earlier: every tab of the employee page shows its recorded data — overview, skills, certifications, shifts, availability, workstations, tasks with the planning bookings and the clash — with no unrecorded request and no error; *Add period* posts a planned leave. Earlier: the workstation and employee bookings now replay responses recorded from resources and workforce; new: a workstation's planned load with the over-capacity bookings; an employee's planning bookings with a clash; *follow planning* on a work order dated by hand sends `If-Match` and the row shows the schedule's dates). Planning screens (`planning-screens.e2e.ts`, 15): every planning route and tab loads with and without a plant with no unrecorded request and no error; dashboard; plan list → draft plan → submit (`If-Match`); approved plan; run → *Open schedule*; revision submit; exception resolve requires a reason; capacity recalculate; resources; materials → procurement request; priorities recalculate; reports; settings → edit policy (`PUT` with `If-Match`). Gantt (5): drag a bar to another machine and two hours later (PATCH with start, machine and slot, `If-Match` and idempotency key; success notice; operation panel opens); drag within the row sends only the start, snapped to 15 minutes; a click selects without moving; a refused move shows the reason; a published version cannot be dragged; the production order shows planned and scheduled dates (order and operations) and links to the schedule page; no schedule, no scheduled dates; an order behind its schedule shows the badge and the late operation, and work orders show whose dates they use |
| web — live (`apps/web/e2e/live`, `pnpm test:live`) | 4 / 4 against the running services: the production order shows its published schedule, its operations and work orders *dates from schedule*, and links to the Gantt with both bars; the workstation's *Planned load* lists the order; the operator's Tasks tab lists the crew booking without clashes; setting the workstation to maintenance in the resources screen raises *Workstation CNC-1 is maintenance* on the planning exceptions page, naming the order |
| web unit tests | 14 / 14 (new: routing flow layout — parallel columns, cycle members only, sequential chain) |
| `turbo typecheck test:unit` (28 tasks), ESLint (whole repo), Prettier (changed files), web production build | clean |

### 12.4 Not yet covered / known limitations

- **The stubbed browser tests replay recordings**: refresh them with `CAPTURE_BROWSER_FIXTURES`
  after a contract change (README). The live suite covers the planning path only (production,
  resources, workforce, planning); inventory, maintenance, quality and procurement are not in
  the live stack, and the browser tests of those modules still use stubs.
- **The live suite needs Docker and free ports 8101–8110**, so it is not part of `pnpm test` or
  CI yet.
