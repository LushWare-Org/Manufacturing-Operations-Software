# Module F — Maintenance Management: Plan, Design and Implementation Report

> Scope: maintenance work orders with a configurable, permission-controlled lifecycle; preventive
> maintenance plans, procedures and a time- and meter-based scheduling engine; corrective
> maintenance (defects), equipment breakdowns with separate operational milestones, root cause
> analysis and corrective actions; technician and team assignment through Workforce; spare-part
> requirements, reservations, issues, returns and consumption through Inventory; downtime events
> with multiple intervals and availability; labour, material and external costs; equipment repair
> history; reliability KPIs, reports and a dashboard. Built on Module A (Platform Core) and
> integrated with Modules B (Production), C (Machines), D (Workforce) and E (Inventory). No
> predictive maintenance, no ML, no AI agents — only the data foundation and interfaces for them.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Lifecycles and workflows (work orders, PM scheduling, breakdowns, assignment,
   spare parts, downtime, costing)
5. Report 5 — Database design (ERD, catalogue, tables, constraints, indexes, ownership)
6. Report 6 — Service architecture
7. Report 7 — API specification
8. Report 8 — Events and integrations
9. Report 9 — Permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module F

| Area | What exists | Consequence for Module F |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling |
| Architecture | **Microservices**: `organization`, `product-definition`, `resources`, `production`, `workforce`, `inventory`. NestJS on Fastify, one database per service (or one schema per service in a shared Supabase project). docs/09 §9.3 reserves **`maintenance-service`** ("requests, MWOs, PM plans, procedures, failure codes"; topics `mom.maintenance.*`) | Module F is that **new service**: schema `maintenance`, database `mom_maintenance`, port **8107**. Inside it, the nine logical services of the prompt are internal modules (§6) |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers, problem+json, keyset pagination, forward-only TS migrations, schema drift check | Reused unchanged. Every state change is a command; every lifecycle change is in the transition log (no separate status-history table) |
| Inter-service calls | **None.** Services never call each other; they publish events and read projections. Multi-service user actions are orchestrated by the web client (e.g. registering an inventory item creates it in product-definition first) | Maintenance never calls Inventory or Workforce from the server. The web calls the owning service's API **with a maintenance reference**; Maintenance learns the outcome from that service's events (§4.5, §4.4). No distributed transactions, no new pattern |
| Machines | resources owns machines (`machine.state`: code, name, category, work center, line, location, lifecycle), operational status intervals (sticky `faulted` / `under_maintenance` accepted from `source_type = maintenance`), availability periods, meters and readings (`machine.meter_reading_recorded` with lifetime value), equipment timeline | `machine_ref` projection; meter readings drive usage-based PM (`meter_ref` keeps only the latest lifetime value — readings stay in resources). A new resources consumer turns maintenance events into machine status changes and timeline entries (C §7.2 planned exactly this) |
| Inventory | Item master settings, ledger, balances, moving-average valuation, reservations with `reference_type = maintenance_work_order`, `machine_id`, spare-part compatibility check, `material_issue` / `material_return` movements, consumption record per reference. Events carry reference type/id/number | **No spare-parts inventory in maintenance.** Requirements are maintenance data; reservations, issues, returns are inventory commands; maintenance projects them from `reservation.*` and `stock.*` events. Two additive payload fields are needed (§1.3) |
| Workforce | Employees (`employee.state`), skills, certifications, requirement registry (targets include `machine`, `machine_category`), shifts, rosters, availability, **task assignments with `task_source = maintenance` and `external_reference`**, qualification and overlap checks with override, start/pause/complete with time logs (`worked_minutes`) | Technician assignment **is** a workforce task assignment. Maintenance stores the requirement (skills) and the maintenance-only facts (acceptance, arrival, team) and projects the assignment from `task_assignment.*` events. Workforce gains a machine qualification target and maintenance skill requirements on the assignment call (§1.3) |
| Production | `production_order.state` (status, finished quantity, actual end) | `production_order_ref` for "affected production orders" on breakdowns and the cost-per-produced-unit KPI |
| Identity / permissions | Permission catalog in organization (`<module>.<resource>.<action>`, org or site scope), system roles, one migration per module adds permissions and grants | Organization migration `0007_maintenance_permissions` (§9) with three new system roles |
| Documents | Organization documents linked by `entity_type` / `entity_id`, shared `AttachedDocuments` web component | Attachments (images, videos, manuals) are organization documents with `entity_type = maintenance_work_order / breakdown / pm_plan / maintenance_procedure`. No attachment table |
| Audit / approval / notification | Audit record per command; transition log; approval gate seam in the bus (no policy engine yet); **no notification service** | Approvals are lifecycle states with separation of duties enforced in commands; status history = transition log; notifications = domain events (a notification service can subscribe later). No `maintenance_audit_logs`, `maintenance_notifications`, `maintenance_approval_*` tables |
| Costing / finance | Not built (`costing-service` is Phase 3B) | Maintenance computes work-order cost from authoritative sources (inventory ledger values, labour × approved rates, recorded external costs). Labour rates live in maintenance until costing exists (§4.7) |
| Background jobs | Per-service `maintain.ts` loop | `maintenance-scheduler`: PM occurrence generation, overdue/missed detection |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, pickers, lazy routes | New "Maintenance" navigation group; a Maintenance tab on the machine detail page |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Nine microservices (§5) | One service per bounded context; work order, PM, breakdown, downtime and cost data change together in one transaction (completing a PM work order closes its occurrence and reschedules) | **One deployable `maintenance-service`**, nine internal modules (§6) with separate table ownership, extractable later. Splitting now would need sagas for every completion |
| "Maintenance initiates inventory transactions through the inventory API" | No server-to-server HTTP; inventory owns stock and its own authorization | The web initiates them **in the user's name** on the inventory API with `reference_type = maintenance_work_order`, `reference_id = WO id`, `machine_id` (inventory checks the user's inventory permissions and part compatibility). Maintenance projects every reservation and posted movement that references a work order (idempotent by movement id). Maintenance never writes stock |
| `maintenance_work_order_assignments`, skill checks, availability | Workforce owns employees, skills, certifications, availability, overlaps, time logs | The assignment is a **workforce task assignment**; maintenance keeps a projection keyed by the workforce assignment id plus acceptance/arrival. Skill requirements are stored on plans/work orders and **enforced by workforce** when the web passes them with the assignment (§4.4) |
| `maintenance_labor_records` | Workforce time logs are the source of worked time | Labour entries in maintenance: `source = workforce_task` (created once per completed assignment from its worked minutes) or `manual` (contractor hours, retro booking). Costed with labour rates |
| `maintenance_work_order_status_history`, `maintenance_assignment_history`, `maintenance_audit_logs`, approval history | Platform transition log + audit record per command | Not created. `GET /work-orders/{id}/history` reads the transition log |
| `maintenance_work_order_priorities` table | — | Priority is a fixed 1–5 scale (1 critical … 5 planned/low) with response targets per priority in the policy. A table adds nothing a scale does not |
| `maintenance_work_order_checklists`, `…_checklist_items`, `…_tasks` | — | One `work_order_task` table (task type `action`, `check`, `measurement`, expected value / limits, result, mandatory flag, source procedure step). Checklists are tasks |
| `preventive_maintenance_plan_assets`, `…_schedules`, `…_recurrence_rules` | — | One `pm_schedule` row per (plan, machine): recurrence (calendar) and/or meter interval, tolerances, lead time, next due. A plan for ten machines has ten schedules |
| `preventive_maintenance_generated_orders`, `…_compliance_records` | — | One `pm_occurrence` row per due occurrence: due date/meter, window, status, work order, completion, compliance. `uq (schedule_id, sequence_no)` makes generation idempotent |
| `preventive_maintenance_meter_readings` | Readings are owned by resources | Not duplicated. `meter_ref` keeps the latest lifetime value per meter from `meter_reading_recorded`; baselines live on the schedule |
| `equipment_failure_categories`, `…_codes`, `…_causes` | — | One hierarchical `failure_code` catalog (`code_type`: `category`, `problem`, `cause`, `remedy`, ISO 14224 style) |
| `equipment_failure_reports`, `equipment_defects` | — | `defect` = a reported equipment problem without a stoppage; a breakdown is a stoppage. Both start corrective work |
| `equipment_restoration_records` | — | Restoration fields on the breakdown (restored, verified by/at, returned to operation) |
| `equipment_operational_state_history`, `equipment_availability_records` | resources owns status intervals | Not duplicated. Availability is computed on read from maintenance downtime intervals (§4.6) |
| `equipment_downtime_categories`, `…_reasons` | resources has machine downtime reasons for status | Fixed downtime **category** enum (maintenance phases) + free-text reason. No second reason catalogue |
| `maintenance_material_issues`, `…_consumption`, `…_returns`, `…_usage_history` | Inventory ledger is authoritative | One `material_transaction` projection per posted movement line referencing a work order (signed quantity and ledger value). Usage history = queries over it |
| `maintenance_cost_records`, `…_labor_costs`, `…_material_costs`, `…_external_service_costs`, `…_other_expenses`, `…_cost_categories` | — | Labour cost from `labor_entry`, material cost from `material_transaction` (ledger values), external/other costs in `cost_entry` (category enum). Estimates in `cost_estimate`. Summary computed, never stored twice |
| `maintenance_event_outbox`, `maintenance_integration_logs` | Platform `outbox_event` / `inbox_event` | Reused |
| `maintenance_custom_fields` | — | `attributes jsonb` on work orders, breakdowns, plans |
| `maintenance_document_references` | Organization documents | Reused |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| inventory | `reservation.created` event gains `reference_id`; movement events' ledger `entries` gain `unit_cost` and `value`; `GET /reservations` gains a `reference_id` filter | Maintenance must map reservations to work orders and cost consumption with the ledger's own values |
| workforce | `POST /task-assignments` gains optional `machine_id` (qualification target `machine` → its category) and `required_skills` (skill id + minimum level) evaluated with the requirement registry; task lifecycle events gain `task_source`, `external_reference` and, on completion, `worked_minutes` | "Assignment must respect required skills and availability" — enforced where skills live |
| resources | Consumer `resources.maintenance-activity` of `mom.maintenance.*`: downtime start → `faulted` (breakdown) or `under_maintenance`; last open downtime ended → `idle`; timeline entries for breakdowns, work orders and downtime | Machine status and equipment timeline follow maintenance without maintenance calling resources |
| organization | Migration `0007_maintenance_permissions`, roles, grants; `SYSTEM_ROLES` | Permissions |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose (migrate, api, relay, consumers, scheduler), CI image, ESLint boundary, e2e shared database | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability (prompt §3) | Main entities |
|---|---|---|
| F1 | Work order management (A) | `work_order`, `work_order_task`, `work_order_finding`, `work_order_comment`, `work_order_component_replacement`, `work_order_type` |
| F2 | Preventive maintenance (B) | `maintenance_procedure(+step)`, `pm_plan`, `pm_plan_part`, `pm_schedule`, `pm_occurrence`, `meter_ref` |
| F3 | Corrective maintenance (C) | `defect`, `failure_code`, `root_cause_analysis`, `corrective_action` |
| F4 | Breakdown management (D) | `breakdown`, `breakdown_event` |
| F5 | Technician and team assignment (E) | `work_order_assignment` (workforce projection + maintenance facts), `maintenance_team(+member)`, `labor_entry` |
| F6 | Spare parts (F) | `material_requirement`, `material_reservation_link`, `material_transaction` |
| F7 | Repair history (G) | Queries over all of the above per machine (timeline) |
| F8 | Downtime (H) | `downtime_event`, `downtime_interval` |
| F9 | Costs (I) | `cost_estimate`, `cost_entry`, `labor_rate` + labour and material actuals |
| F10 | Reports, KPIs, dashboard | SQL read models (§10) |

### 2.2 Actors

| Actor | Role | Does |
|---|---|---|
| Maintenance administrator | `admin` | Everything incl. configuration |
| Maintenance manager | `maintenance_manager` (new) | Approvals, close, reopen, cost approval, all maintenance data, reports |
| Maintenance planner | `maintenance_planner` (new) | PM plans/schedules/procedures, work order planning and scheduling, requirements, assignments, reservations |
| Maintenance supervisor | `supervisor` | Approve, plan, assign, inspect, close, resolve breakdowns |
| Maintenance technician | `maintenance_technician` (new) | Accept, arrive, start, hold, tasks, findings, labour, complete, report breakdowns/defects |
| Equipment operator | `employee` | Report breakdowns and defects, see their machine's work |
| Inventory officer | inventory roles | Reads maintenance work orders; issues parts (inventory permission) |
| Production manager | `factory_manager` | Reads everything, reports breakdowns, approves |
| Management viewer | `read_only` | Reads, reports, KPIs |
| AI agent (future) | agent principal with explicit grants | Same commands, audited as `actor.type = agent` |

### 2.3 Workflows (summary; details in Report 4)

**W1 — Configure.** Work order types (category, approval/inspection required, default priority),
failure codes (category → problem; causes; remedies), procedures with steps, labour rates,
teams, policy (response targets per priority, auto-await-parts, repeat failure window,
generation horizon, currency).

**W2 — Preventive.** Create a plan (type, priority, procedure, duration, skills, parts, downtime
needed) → add machines with a calendar recurrence and/or a meter interval, tolerance window and
lead time → activate. The scheduler generates one occurrence and one work order per due
occurrence (never twice), tracks upcoming/overdue/missed, and records compliance on completion.

**W3 — Corrective.** Anyone with the permission registers a defect (machine, description,
severity, failure category/problem, observations, suspected cause) → a planner converts it into
a corrective work order (or defers/rejects it).

**W4 — Breakdown.** An operator reports a breakdown (machine, occurred/detected times, symptoms,
severity, impact, affected production orders, immediate actions). Downtime starts automatically
(policy, default on) and resources marks the machine faulted. A corrective work order is created
(automatically by policy or by hand; several may follow). Milestones (response, repair start,
restored, returned to operation) are recorded separately. Verification by a different person
closes the downtime and resolves the breakdown; repeats are flagged.

**W5 — Execute.** Plan and schedule → assign technicians (workforce) and optionally a team →
technicians accept and arrive → start → tasks/checklist, findings, replaced components, labour →
complete with failure codes and notes → inspection (when the type requires it) → close.
Hold, await parts, resume, reopen (audited) and cancel along the way.

**W6 — Spare parts.** Requirements (from the plan or by hand, emergency flag) → availability
check and reservation (inventory) → shortage moves the work order to *awaiting spare parts* and
back automatically when inventory allocates → issue (inventory) → consumption, returns and
damaged parts are visible on the work order with ledger values.

**W7 — Downtime.** Downtime events (planned/unplanned, category, linked breakdown/work order)
with one or more intervals (e.g. waiting for technician → repair → waiting for parts → testing).
Availability, MTTR and MTBF read these.

**W8 — Cost.** Estimates per category → actuals: labour (entries × rate), materials (ledger),
external/other cost entries → estimate vs actual per work order, machine, line, plant, period.
Adjustments need approval by someone else.

**W9 — History and analysis.** Machine maintenance timeline, reports and KPIs.

### 2.4 Business rules (summary)

1. A work order references an existing machine of its plant (`machine_ref`); retired or disposed
   machines get no new work orders (`MACHINE_NOT_MAINTAINABLE`).
2. Status changes follow the state machine (§4.1); each needs its permission; illegal ones are
   refused with `INVALID_STATE_TRANSITION`. Every change is in the transition log.
3. Completion needs completion notes, every mandatory task done (or not applicable with a note),
   and for corrective/breakdown work a problem code and a remedy code (`COMPLETION_INCOMPLETE`).
4. Approver ≠ requester; inspector ≠ person who completed; cost adjustment approver ≠ recorder
   (`SELF_APPROVAL`).
5. Reopening a closed work order needs `maintenance.work_order.reopen` and a reason; the reopen
   count is kept.
6. Labour and cost entries are refused on closed or cancelled work orders, except adjustments.
7. PM: at most one occurrence per (schedule, sequence) and at most one open occurrence per
   schedule — database-enforced. Meter triggers use the lifetime value (resets and replacements
   do not re-trigger). Plan or schedule edits never change existing occurrences or work orders.
8. Breakdown timestamps are ordered (`occurred ≤ detected ≤ reported`, `repair_started ≥
   occurred`, `restored ≥ repair_started`, `returned_to_operation ≥ restored`) and the original
   reported timestamps are immutable (corrections are breakdown events).
9. Downtime intervals of one event never overlap; at most one open interval per event; an event
   is closed when its last interval ends. Work order duration is never treated as downtime.
10. Maintenance never changes stock: material data comes only from inventory events.
11. Costs: material cost = inventory ledger value; labour cost = minutes × the labour rate valid on
    the work date (rate snapshot stored on the entry); estimates and actuals are separate columns
    and categories.

### 2.5 Edge cases handled

Duplicate API calls (Idempotency-Key); duplicate or replayed events (inbox + natural keys:
movement line, assignment id, reading time); scheduler running twice or concurrently (unique
occurrence key, `FOR UPDATE SKIP LOCKED`); meter reset/replacement (lifetime values); a meter
reading arriving out of order (older reading ignored); a work order cancelled after generation
(occurrence `cancelled`, next one scheduled); a machine retired with active schedules (schedules
suspended by the consumer); an assignment reassigned in workforce (old one cancelled, new one
projected); a reservation released or expired; a reversal of an issue (negative consumption); a
breakdown with no work order; several work orders for one breakdown; overlapping downtime of two
events on one machine (union in availability); a work order closed while a downtime interval is
still open (refused, `DOWNTIME_OPEN`).

---

## 3. Report 3 — Module structure and navigation

Navigation group **Maintenance**:

| Screen | Route | Contents |
|---|---|---|
| Overview | /maintenance | KPIs (active work orders, awaiting assignment, in progress, overdue, upcoming/overdue PM, open breakdowns, machines under maintenance, downtime and spend this period, PM compliance), work orders by status, recent breakdowns |
| Work orders | /maintenance/work-orders | Search, status/priority/type/machine/plant filters, overdue flag; create dialog |
| Work order detail | /maintenance/work-orders/$workOrderId | Header (number, status, priority, machine, dates, source); lifecycle actions; tabs: Overview & planning, Tasks & checklist, Technicians & labour, Spare parts, Findings & components, Downtime, Costs, Documents, History |
| Preventive | /maintenance/preventive | Plans list; schedules tab with upcoming, overdue and calendar (month) views |
| Plan detail | /maintenance/preventive/$planId | Plan, machines/schedules (recurrence, meter), parts, skills, generated occurrences/work orders, activate/suspend |
| Procedures | /maintenance/procedures, /maintenance/procedures/$procedureId | Procedure list and steps |
| Breakdowns & defects | /maintenance/breakdowns | Active/all breakdowns, defects tab; report dialogs |
| Breakdown detail | /maintenance/breakdowns/$breakdownId | Timeline of milestones, linked work orders, downtime, RCA and corrective actions, restoration/verification |
| Technician assignments | /maintenance/assignments | My work (for the signed-in technician), assignment board by technician, unassigned work |
| Downtime | /maintenance/downtime | Events with intervals, open downtime, availability by machine |
| Repair history | /maintenance/history | Machine picker → consolidated timeline, failures, parts, costs |
| Costs | /maintenance/costs | Cost by machine / line / category / month, estimate vs actual |
| Reports | /maintenance/reports | Reliability (MTBF, MTTR, availability), downtime, PM compliance, costs, backlog, technician utilization, repeat failures; CSV export |
| Configuration | /maintenance/settings | Policy, work order types, failure codes, labour rates, teams |
| Machine detail | /machines/$machineId → Maintenance tab | Same timeline and KPIs for that machine |

Every screen has loading, empty and error states, confirmation for irreversible actions, and
hides actions the user cannot perform (`useAccess().can(permission, siteId)`).

---

## 4. Report 4 — Lifecycles and workflows

### 4.1 Work order lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> submitted: submit (type needs approval)
  draft --> approved: submit (no approval needed)
  submitted --> approved: approve (≠ requester)
  submitted --> draft: reject (reason)
  approved --> planned: plan
  planned --> scheduled: schedule (planned start)
  approved --> assigned: technician assigned
  planned --> assigned: technician assigned
  scheduled --> assigned: technician assigned
  approved --> in_progress: start
  planned --> in_progress: start
  scheduled --> in_progress: start
  assigned --> in_progress: start / task started
  in_progress --> on_hold: hold (reason)
  on_hold --> in_progress: resume
  in_progress --> awaiting_parts: await parts / shortage
  awaiting_parts --> in_progress: resume / parts allocated
  in_progress --> awaiting_inspection: complete (type needs inspection)
  in_progress --> completed: complete
  awaiting_inspection --> completed: inspect pass (≠ completer)
  awaiting_inspection --> in_progress: inspect fail (rework)
  completed --> closed: close
  closed --> in_progress: reopen (permission + reason)
  draft --> cancelled
  submitted --> cancelled
  approved --> cancelled
  planned --> cancelled
  scheduled --> cancelled
  assigned --> cancelled
  on_hold --> cancelled
  awaiting_parts --> cancelled
```

| Action | Permission | Rule |
|---|---|---|
| submit | work_order.create | Draft complete (machine, title, type) |
| approve / reject | work_order.approve | Approver ≠ requester; reject needs a reason |
| plan, schedule | work_order.plan | Schedule needs `planned_start_at` (and end ≥ start) |
| start, hold, resume, await_parts, complete | work_order.execute | Hold needs a reason; complete needs completion data (§2.4 #3) |
| inspect | work_order.inspect | Inspector ≠ completer; failure needs a reason |
| close | work_order.close | No open downtime interval for the work order |
| reopen | work_order.reopen | Reason; `reopen_count + 1` |
| cancel | work_order.plan | Reason; refused once work has started (in_progress or later) |

Automatic (system) transitions, each with the triggering event as reason: first workforce
assignment → `assigned` (from approved/planned/scheduled); first task started → `in_progress`
(from assigned); reservation shortage → `awaiting_parts` (when the policy says so, from
approved…in_progress, remembering the previous status); shortage cleared → back to the
remembered status. Approval requirement and inspection requirement are flags of the work order
type, so the lifecycle is configurable per type without code.

Generated work orders (PM, breakdown) start in `approved` — the plan activation or the breakdown
report is the authorization.

### 4.2 Preventive scheduling engine

**Schedule definition (per plan × machine):** `trigger_type` ∈ `calendar`, `meter`,
`calendar_or_meter` (whichever comes first). Calendar: `frequency` (`daily`, `weekly`,
`monthly`, `quarterly`, `yearly`, `days`) × `interval`, `start_on` (the anchor: weekly series
keep its weekday, monthly series its day of month, clamped to the month's last day); `basis` =
`fixed` (due dates follow the calendar) or `floating` (next due = completion + interval). Meter: `meter_id`, `meter_interval` (in the meter's unit).
`tolerance_before_days`/`tolerance_after_days` (and `meter_tolerance`) define the compliance
window; `lead_days` (and `meter_lead`) define how early the work order is generated.

**Occurrence key:** `sequence_no` = previous + 1; `uq (schedule_id, sequence_no)` and a partial
unique index "one open occurrence per schedule" make generation idempotent under concurrent
runs and retries.

**Generation (job, every 5 min, and immediately after a meter reading for meter schedules):**

```
for each active schedule of an active plan on an active machine (FOR UPDATE SKIP LOCKED):
  if an open occurrence exists: check overdue (below); continue
  calendar due = basis fixed   → next calendar date after the last occurrence's due date
                 basis floating → last completion + interval (first: start_on)
  meter due    = last completion lifetime value (baseline) + meter_interval
  generate when today ≥ calendar due − lead_days  or  lifetime value ≥ meter due − meter_lead
  → insert occurrence (due date and/or due meter, window) and an approved work order with the
    plan's type, priority, duration, skills, procedure steps as tasks, parts as requirements,
    planned window = due window; publish preventive_schedule.due / work_order.created
```

**Overdue / missed:** an open occurrence whose window end passed (or whose meter value passed
due + tolerance) is flagged `overdue` once (`preventive_schedule.overdue`). Cancelling its work
order marks it `missed`. The next occurrence is computed only after the open one is completed,
missed or skipped — so overdue work is never buried under duplicates.

**Completion:** completing the work order completes the occurrence: `completed_at`,
`completed_meter` (latest lifetime value), compliance `on_time` (within window), `early`, or
`late`; the schedule's baseline (`last_completed_at`, `last_completed_meter`) moves forward.

**Edits:** plan/schedule changes apply to future occurrences only; occurrences store their own
due data and work orders their own copies (tasks, parts, skills). Suspending a schedule (or plan)
stops generation; open work orders stay. Condition-based maintenance later = a new
`trigger_type` (`condition`) fed by sensor events, same occurrence mechanism.

### 4.3 Breakdown and corrective workflow

```mermaid
sequenceDiagram
  actor Op as Operator
  participant MNT as maintenance
  participant RES as resources
  participant INV as inventory
  participant WF as workforce
  Op->>MNT: POST /breakdowns (occurred, detected, symptoms, severity, impact)
  MNT->>MNT: breakdown open + downtime event (unplanned, interval "waiting_technician")
  MNT-->>RES: breakdown.reported, downtime.started → machine faulted, timeline
  MNT->>MNT: corrective WO (policy auto or POST /breakdowns/{id}/create-work-order)
  Op->>WF: (web) POST /task-assignments task_source=maintenance, machine_id, required skills
  WF-->>MNT: task_assignment.assigned → WO assigned
  MNT->>MNT: technician arrives → breakdown.response_at, interval "diagnosis"
  MNT->>MNT: WO started → repair_started_at, interval "repair"
  Op->>INV: (web) POST /reservations reference=WO → issue
  INV-->>MNT: reservation.*, stock.issued → material transactions, costs
  MNT->>MNT: complete WO (codes, findings, components) → restored_at
  MNT->>MNT: verify (≠ reporter of restoration) → downtime ends, returned_to_operation
  MNT-->>RES: downtime.ended → machine idle
  MNT->>MNT: resolve breakdown; close WO
```

Breakdown statuses: `reported → in_progress (first repair or WO start) → restored → resolved`
(after verification; resolution text required) → `closed` (all linked work orders closed or
cancelled), `cancelled` (reported in error; reason). Milestones (each a nullable timestamp,
validated for order, every change also a `breakdown_event`): `occurred_at` (failure start),
`detected_at`, `reported_at` (server time, immutable), `production_interrupted_at`,
`response_at` (first technician at the machine), `repair_started_at`, `restored_at`,
`verified_at`, `returned_to_operation_at`. **Repeat failure:** another breakdown of the same
machine with the same failure category within `repeat_failure_window_days` (policy, default 30)
→ `is_repeat`, `previous_breakdown_id`. Defects: `open → work_order_created | deferred |
rejected → resolved` (when its work order completes).

### 4.4 Technician assignment

1. The planner opens *Assign technician* on the work order. The web lists qualified, available
   technicians from workforce `POST /qualified-employees` (target `machine`, window = planned
   window) and shows the work order's required skills.
2. The web calls workforce `POST /task-assignments` with `task_source = maintenance`,
   `external_reference = WO id`, `machine_id`, `required_skills` (from the work order), role
   (`technician` lead or `assistant`), planned window. Workforce enforces plant membership,
   availability, overlaps, the machine/category requirement chain **and** the work order's skills
   (`NOT_QUALIFIED` unless overridden with permission and reason).
3. `task_assignment.assigned` → maintenance `work_order_assignment` (keyed by the workforce id)
   → work order `assigned`. Reassignment in workforce cancels the old one and assigns a new one;
   both are visible in history.
4. The technician accepts (`POST /assignments/{id}/accept`) and records arrival
   (`/arrive` → breakdown response milestone, downtime interval switch to `diagnosis` when the
   breakdown was waiting for a technician; starting the work order switches it to `repair`).
5. Start/pause/complete happen in workforce (time logs); maintenance mirrors status. On
   `completed`, a labour entry is created once (`uq assignment_id`) from `worked_minutes`.
6. Multiple technicians per work order; planned vs actual labour hours per technician and per
   work order. Teams (`maintenance_team`) are a planning label on the work order.

### 4.5 Spare parts integration

| Step | Who | How |
|---|---|---|
| Requirements | maintenance | `material_requirement` (item, quantity, unit, emergency); PM plans copy their parts |
| Availability | inventory | Web: `POST /inventory/availability-check` |
| Reserve | inventory | Web: `POST /inventory/reservations` (`reference_type = maintenance_work_order`, `reference_id = WO id`, `reference_number`, `machine_id`, lines from requirements, `submit = true`) |
| Projection | maintenance | `reservation.created/allocated/shortage_detected/issued/released/cancelled/expired` → `material_reservation_link` (status, shortage) → work order `material_status` and auto `awaiting_parts` |
| Issue | inventory | Web: `POST /inventory/reservations/{id}/issue` (or direct `material_issue` movement with the WO reference) |
| Consumption | maintenance | `stock.issued` / `stock.received` (material_return) / `stock.scrapped` with the WO reference → `material_transaction` per ledger line: signed quantity, ledger value, lot, serials; reversals negate |
| Returns | inventory | Web: `POST /inventory/consumption/{id}/return` or a `material_return` movement |
| Damaged parts | both | Removed components on the work order (`work_order_component_replacement`, condition); scrapping stock is an inventory `scrap` movement with the WO reference |

Maintenance stores no stock quantities; the work order shows required vs reserved vs issued vs
returned vs net consumed per item.

### 4.6 Downtime logic

- `downtime_event`: machine, `is_planned`, category of the event (`breakdown`, `preventive`,
  `corrective`, `inspection`, `other`), optional breakdown/work order, reason, status
  `open|closed`, `started_at`/`ended_at` = first/last interval.
- `downtime_interval`: phase category (`waiting_technician`, `diagnosis`, `repair`,
  `waiting_parts`, `inspection_testing`, `planned_maintenance`, `other`), start, end. Exclusion
  constraint: no overlap within an event; one open interval per event.
- Switching phase = close the open interval and open the next at the same instant (one command).
- Breakdown reports open an event automatically (policy, when the impact stops the machine or is
  a safety stop) in `waiting_technician`; arrival switches to `diagnosis`; starting the work
  order to `repair`; awaiting parts to `waiting_parts` and resuming back to `repair`; completion
  (restored) to `inspection_testing`; verification ends the event. Closing a work order whose
  downtime is still open is refused (`DOWNTIME_OPEN`).
- **Availability(machine, window)** = 1 − |∪ unplanned intervals ∩ window| ÷ (|window| −
  |∪ planned intervals ∩ window|). Overlapping intervals of different events are merged (union),
  never double counted. Open intervals count up to `min(now, window end)`.

### 4.7 Costing logic

| Category | Source | Rule |
|---|---|---|
| labour | `labor_entry` | minutes ÷ 60 × hourly rate; rate = most specific active `labor_rate` valid on the work date (employee > site default > organization default); rate and cost are stored on the entry at creation (later rate changes do not rewrite history) |
| spare_parts / consumables | `material_transaction` | −Σ ledger value of issues, returns and reversals (inventory moving average). Items of type `consumable` count as consumables |
| contractor, service, rental, other | `cost_entry` | Amount as recorded (supplier, reference, date) |
| estimates | `cost_estimate` | Per category per work order; PM plans give a default labour estimate (duration × default rate) |

Adjustments: a negative or positive `cost_entry` with `adjusts_entry_id` is `pending_approval`
until someone else with `maintenance.cost.approve` approves it. Voiding a labour entry needs a
reason and `maintenance.labor.manage`. Currency = policy currency (single currency in this
phase).

---

## 5. Report 5 — Database design

Conventions (as Modules C–E): UUIDv7 ids from the application, `timestamptz`, `date`,
`numeric(18,6)` quantities, `numeric(20,6)` money, `numeric(18,4)` meter values, never floats;
`varchar + CHECK` for controlled values; `version` for optimistic locking; `created_by/updated_by`;
`pk_/uq_/fk_/ix_/ck_/ex_` prefixes; no `ON DELETE CASCADE`. Every table has `tenant_id` (tenant
RLS); plant-owned tables have `site_id` (restrictive plant RLS) and composite FKs
`(tenant_id, site_id, …)` so a row never points into another plant.

### 5.1 ERD

```mermaid
erDiagram
  MACHINE_REF ||--o{ WORK_ORDER : "maintained by"
  WORK_ORDER_TYPE ||--o{ WORK_ORDER : typed
  WORK_ORDER ||--o{ WORK_ORDER_TASK : "tasks / checklist"
  WORK_ORDER ||--o{ WORK_ORDER_FINDING : findings
  WORK_ORDER ||--o{ WORK_ORDER_COMMENT : comments
  WORK_ORDER ||--o{ WORK_ORDER_COMPONENT_REPLACEMENT : "replaced parts"
  WORK_ORDER ||--o{ WORK_ORDER_ASSIGNMENT : "technicians (workforce)"
  EMPLOYEE_REF ||--o{ WORK_ORDER_ASSIGNMENT : ""
  WORK_ORDER ||--o{ LABOR_ENTRY : labour
  WORK_ORDER_ASSIGNMENT |o--o| LABOR_ENTRY : "worked time"
  WORK_ORDER ||--o{ MATERIAL_REQUIREMENT : "needs parts"
  ITEM_REF ||--o{ MATERIAL_REQUIREMENT : ""
  WORK_ORDER ||--o{ MATERIAL_RESERVATION_LINK : "inventory reservations"
  WORK_ORDER ||--o{ MATERIAL_TRANSACTION : "inventory movements"
  WORK_ORDER ||--o{ COST_ESTIMATE : estimates
  WORK_ORDER ||--o{ COST_ENTRY : "external / other costs"
  MAINTENANCE_TEAM |o--o{ WORK_ORDER : "team"
  MAINTENANCE_TEAM ||--o{ MAINTENANCE_TEAM_MEMBER : members
  BREAKDOWN |o--o{ WORK_ORDER : "corrective work"
  DEFECT |o--o| WORK_ORDER : "corrective work"
  PM_OCCURRENCE |o--o| WORK_ORDER : generates
  MACHINE_REF ||--o{ BREAKDOWN : ""
  BREAKDOWN ||--o{ BREAKDOWN_EVENT : milestones
  BREAKDOWN |o--o| BREAKDOWN : "repeat of"
  BREAKDOWN ||--o{ ROOT_CAUSE_ANALYSIS : ""
  WORK_ORDER |o--o{ ROOT_CAUSE_ANALYSIS : ""
  ROOT_CAUSE_ANALYSIS ||--o{ CORRECTIVE_ACTION : actions
  FAILURE_CODE |o--o{ FAILURE_CODE : parent
  FAILURE_CODE |o--o{ BREAKDOWN : "category / problem / cause"
  FAILURE_CODE |o--o{ WORK_ORDER : "problem / cause / remedy"
  MACHINE_REF ||--o{ DOWNTIME_EVENT : ""
  DOWNTIME_EVENT ||--|{ DOWNTIME_INTERVAL : intervals
  BREAKDOWN |o--o{ DOWNTIME_EVENT : ""
  WORK_ORDER |o--o{ DOWNTIME_EVENT : ""
  MAINTENANCE_PROCEDURE ||--o{ PROCEDURE_STEP : steps
  PM_PLAN }o--o| MAINTENANCE_PROCEDURE : uses
  PM_PLAN ||--o{ PM_PLAN_PART : parts
  PM_PLAN ||--o{ PM_SCHEDULE : "per machine"
  MACHINE_REF ||--o{ PM_SCHEDULE : ""
  METER_REF |o--o{ PM_SCHEDULE : "usage trigger"
  PM_SCHEDULE ||--o{ PM_OCCURRENCE : occurrences
  LABOR_RATE }o--o| EMPLOYEE_REF : ""
```

### 5.2 Table catalogue and ownership

| Group (module) | Table | Scope | Authoritative here? |
|---|---|---|---|
| Projections (integration) | `site_ref`, `machine_ref`, `employee_ref`, `item_ref`, `meter_ref`, `production_order_ref` | org (machine, meter, order carry site) | No — copies of organization, resources, workforce, product-definition, production |
| Configuration (catalog) | `number_sequence`, `maintenance_policy`, `work_order_type`, `failure_code`, `labor_rate`, `maintenance_team`, `maintenance_team_member` | org (`labor_rate`, team: plant or org) | Yes |
| Procedures (preventive) | `maintenance_procedure`, `procedure_step` | org | Yes |
| Preventive | `pm_plan`, `pm_plan_part`, `pm_schedule`, `pm_occurrence` | plant | Yes |
| Work orders | `work_order`, `work_order_task`, `work_order_finding`, `work_order_comment`, `work_order_component_replacement` | plant | Yes |
| Corrective/breakdown | `defect`, `breakdown`, `breakdown_event`, `root_cause_analysis`, `corrective_action` | plant | Yes |
| Workforce coordination | `work_order_assignment` | plant | Projection of workforce + acceptance/arrival (authoritative) |
| | `labor_entry` | plant | Yes (maintenance labour costing) |
| Materials | `material_requirement` | plant | Yes |
| | `material_reservation_link`, `material_transaction` | plant | No — projections of inventory |
| Downtime | `downtime_event`, `downtime_interval` | plant | Yes (maintenance-attributed downtime) |
| Costs | `cost_estimate`, `cost_entry` | plant | Yes |
| Platform | `outbox_event`, `inbox_event`, `audit_record`, `state_transition_log`, `idempotency_record` | org | service kit |

### 5.3 Projections

| Table | Source | Columns |
|---|---|---|
| `site_ref` | `mom.organization.site.state.v1` | code, name, time_zone, status |
| `machine_ref` | `mom.resources.machine.state.v1` | site_id, machine_code, name, category_id, work_center_id, production_line_id, location_id, lifecycle_status |
| `employee_ref` | `mom.workforce.employee.state.v1` | employee_number, display_name, employment_status, primary_site_id, site_ids uuid[], category_kind, user_id |
| `item_ref` | `mom.product_definition.item.state.v1` | code, name, item_type, base_uom, status |
| `production_order_ref` | `mom.production.production_order.state.v1` | site_id, order_number, item_id, uom, status, finished_good_quantity, actual_end_at |
| `meter_ref` | `mom.resources.machine.meter_reading_recorded.v1` (events) | site_id, machine_id, meter_code, meter_type, unit, lifetime_value, value, last_reading_at — upsert only when `recorded_at` is newer |

### 5.4 Configuration

| Table | Columns | Constraints / rules |
|---|---|---|
| `number_sequence` | tenant_id, sequence_key, next_value | PK (tenant_id, sequence_key). `MWO-`, `BD-`, `DF-`, `DT-`, `PM-` |
| `maintenance_policy` | tenant_id (PK), currency_code, auto_downtime_on_breakdown, auto_work_order_on_breakdown, auto_await_parts, repeat_failure_window_days, response_target_minutes jsonb {"1":30,…}, pm_horizon_days, default_breakdown_type_id, version, updated_at/by | Missing row = defaults (USD, true, true, true, 30, {1:30,2:120,3:480,4:1440,5:4320}, 30) |
| `work_order_type` | id, code, name, category (`preventive, corrective, breakdown, inspection, calibration, improvement, other`), requires_approval, requires_inspection, default_priority 1..5, status, version, audit | `uq (tenant_id, code)`; seeded defaults via `POST /work-order-types/seed-defaults` (PM, CM, BD, INSP, CAL) |
| `failure_code` | id, code_type (`category, problem, cause, remedy`), code, name, description, parent_id null, status, version, audit | `uq (tenant_id, code_type, code)`; parent is a `category` (checked in command) |
| `labor_rate` | id, site_id null, employee_id null, name, hourly_rate numeric(18,6), currency_code, valid_from date, valid_to date null, status, version, audit | `ck rate ≥ 0`, `ck valid_to ≥ valid_from`; precedence employee > site > org |
| `maintenance_team` | id, site_id, code, name, supervisor_employee_id null, status, version, audit | `uq (tenant_id, site_id, code)` |
| `maintenance_team_member` | id, team_id, employee_id, created_at, created_by | `uq (team_id, employee_id)`; delete allowed (audited) |
| `maintenance_procedure` | id, code, name, description, revision int, status (`draft, active, retired`), version, audit | `uq (tenant_id, code)` |
| `procedure_step` | id, procedure_id, step_no, instruction, step_type (`action, check, measurement`), expected_value, unit, min_value, max_value, is_mandatory, estimated_minutes | `uq (procedure_id, step_no)`; `ck max ≥ min` |

### 5.5 Preventive

| Table | Columns | Constraints / rules |
|---|---|---|
| `pm_plan` | id, site_id, plan_number, code, name, description, work_order_type_id, priority, procedure_id null, estimated_minutes, required_skills jsonb [{skill_id, code, name, min_level_rank}], requires_shutdown, planned_downtime_minutes, status (`draft, active, suspended, retired`), attributes jsonb, version, audit | `uq (tenant_id, code)`; FK type, procedure |
| `pm_plan_part` | id, site_id, plan_id, item_id, quantity, uom, notes | `uq (plan_id, item_id)`; `ck quantity > 0` |
| `pm_schedule` | id, site_id, plan_id, machine_id, trigger_type (`calendar, meter, calendar_or_meter`), frequency (`daily, weekly, monthly, quarterly, yearly, days`) null, interval_count, start_on, basis (`fixed, floating`), meter_id null, meter_interval numeric(18,4), meter_tolerance, meter_lead, tolerance_before_days, tolerance_after_days, lead_days, last_completed_at, last_completed_meter, last_due_on, last_sequence_no, status (`active, suspended`), version, audit | `uq (plan_id, machine_id)` (one schedule per machine per plan); calendar fields required for calendar triggers, meter fields for meter triggers (CHECK); FK machine same plant |
| `pm_occurrence` | id, site_id, schedule_id, plan_id, machine_id, sequence_no, due_on date null, due_meter null, window_start date, window_end date, trigger_reason (`calendar, meter, manual`), status (`open, completed, missed, skipped, cancelled`), is_overdue, overdue_at, work_order_id, generated_at, completed_at, completed_meter, compliance (`on_time, early, late`) null, version | **`uq (schedule_id, sequence_no)`**, **partial `uq (schedule_id) WHERE status = 'open'`**; `ix (site_id, status, window_end)` |

### 5.6 Work orders

| Table | Columns | Constraints / rules |
|---|---|---|
| `work_order` | id, site_id, wo_number, work_order_type_id, category (snapshot), title, description, instructions, machine_id, priority 1..5, status (13 values §4.1), status_before_hold, source_type (`manual, breakdown, defect, preventive, inspection, system`), breakdown_id, defect_id, pm_occurrence_id, team_id, requested_by, requested_at, submitted_by/at, approved_by/at, planned_start_at, planned_end_at (expected completion), estimated_minutes, required_skills jsonb, requires_shutdown, material_status (`none, pending, shortage, reserved, issued`), actual_start_at, actual_end_at, completed_by/at, completion_notes, unresolved_issues, problem_code_id, cause_code_id, remedy_code_id, inspected_by/at, inspection_notes, closed_by/at, cancel_reason, hold_reason, reopen_count, attributes jsonb, version, audit | `uq (tenant_id, wo_number)`, `uq (tenant_id, site_id, id)`; FK machine `(tenant_id, site_id, machine_id)` → `machine_ref (tenant_id, site_id, id)`; FK breakdown/defect same plant; **partial `uq (pm_occurrence_id)`** (one work order per occurrence); `ck priority BETWEEN 1 AND 5`; `ck planned_end ≥ planned_start`; `ix (site_id, status)`, `ix (machine_id, created_at)`, `ix (breakdown_id)` |
| `work_order_task` | id, site_id, work_order_id, seq, description, task_type (`action, check, measurement`), expected_value, unit, min_value, max_value, is_mandatory, estimated_minutes, procedure_step_id, status (`pending, done, skipped, not_applicable`), result (`pass, fail`) null, measured_value, result_notes, completed_by/at, version | `uq (work_order_id, seq)`; measurement results outside limits → result `fail` |
| `work_order_finding` | id, site_id, work_order_id, finding_type (`observation, defect, measurement, recommendation, cause`), description, severity (`low, medium, high, critical`) null, failure_code_id, component, recorded_by, recorded_at | append-only |
| `work_order_comment` | id, site_id, work_order_id, body, created_by, created_at | append-only |
| `work_order_component_replacement` | id, site_id, work_order_id, component, removed_item_id, removed_serial, installed_item_id, installed_serial, quantity, removed_condition (`worn, damaged, failed, obsolete, preventive`), disposition (`scrap, repair, return_to_supplier, keep`), notes, recorded_by, recorded_at | append-only |

### 5.7 Corrective and breakdown

| Table | Columns | Constraints / rules |
|---|---|---|
| `defect` | id, site_id, defect_number, machine_id, title, description, observations, suspected_cause, severity (`low, medium, high, critical`), operational_impact, category_code_id, problem_code_id, detected_at, reported_by, source (`operator, technician, supervisor, system, integration`), status (`open, work_order_created, deferred, rejected, resolved`), work_order_id, decision_note, version, audit | `uq (tenant_id, defect_number)` |
| `breakdown` | id, site_id, breakdown_number, machine_id, title, symptoms, description, severity (`minor, major, critical`), operational_impact (`none, reduced_capacity, quality_risk, machine_stopped, line_stopped, safety_risk`), category_code_id, problem_code_id, cause_code_id, occurred_at, detected_at, reported_at, production_interrupted_at, response_at, repair_started_at, restored_at, verified_at, verified_by, verification_notes, returned_to_operation_at, immediate_actions, resolution, affected_orders jsonb [{production_order_id, order_number}], source, reported_by, is_repeat, previous_breakdown_id, status (`reported, in_progress, restored, resolved, closed, cancelled`), cancel_reason, attributes jsonb, version, audit | `uq (tenant_id, breakdown_number)`; **`ck occurred_at ≤ detected_at ≤ reported_at`**, `ck repair_started_at ≥ occurred_at`, `ck restored_at ≥ repair_started_at`, `ck returned_to_operation_at ≥ restored_at`; `ix (machine_id, occurred_at)` |
| `breakdown_event` | id, site_id, breakdown_id, event_type (`reported, milestone, note, status, correction, work_order_linked`), milestone, occurred_at, notes, details jsonb, recorded_by, recorded_at | append-only; the breakdown's milestone history |
| `root_cause_analysis` | id, site_id, breakdown_id null, work_order_id null, method (`five_whys, fishbone, fault_tree, other`), problem_statement, root_cause, cause_code_id, contributing_factors, analysis jsonb, status (`draft, completed`), completed_by/at, version, audit | `ck breakdown_id IS NOT NULL OR work_order_id IS NOT NULL` |
| `corrective_action` | id, site_id, rca_id, description, action_type (`corrective, preventive`), owner_employee_id, due_on, status (`open, done, cancelled`), completed_at, completed_by, verification_notes, version, audit | FK rca |

### 5.8 Workforce, materials, downtime, costs

| Table | Columns | Constraints / rules |
|---|---|---|
| `work_order_assignment` | id (= workforce assignment id), site_id, work_order_id, employee_id, assignment_role, planned_start_at, planned_end_at, status (`planned, in_progress, paused, completed, cancelled`), qualification_status, replaces_assignment_id, accepted_at, accepted_by, arrived_at, actual_start_at, actual_end_at, worked_minutes, last_event_at, version, created_at, updated_at | FK work order; `ix (employee_id, status)` |
| `labor_entry` | id, site_id, work_order_id, employee_id, assignment_id null, source (`workforce_task, manual`), work_date, started_at, ended_at, minutes, labor_type (`regular, overtime`), hourly_rate, cost, currency_code, notes, status (`active, voided`), void_reason, voided_by/at, recorded_by, recorded_at, version | **partial `uq (assignment_id) WHERE assignment_id IS NOT NULL`**; `ck minutes > 0`; `ck cost ≥ 0` |
| `material_requirement` | id, site_id, work_order_id, line_no, item_id, quantity, uom, source (`plan, manual`), is_emergency, notes, version, audit | `uq (work_order_id, item_id)`; `ck quantity > 0` |
| `material_reservation_link` | reservation_id (PK), site_id, work_order_id, reservation_number, status, lines jsonb [{item_id, required, reserved, issued, shortage}], has_shortage, last_event_at, updated_at | projection |
| `material_transaction` | id, site_id, work_order_id, movement_id, movement_line_key, movement_number, movement_type, is_reversal, item_id, item_type, quantity (signed: + consumed, − returned), uom, value (signed), lot_id, serial_numbers text[], occurred_at, posted_at | **`uq (movement_id, movement_line_key)`** (exactly once); `ix (work_order_id)`, `ix (item_id, posted_at)` |
| `downtime_event` | id, site_id, downtime_number, machine_id, is_planned, event_category (`breakdown, preventive, corrective, inspection, other`), breakdown_id, work_order_id, reason, source (`manual, breakdown, work_order, system`), status (`open, closed`), started_at, ended_at, version, audit | FK machine same plant; `ix (machine_id, started_at)` |
| `downtime_interval` | id, site_id, downtime_event_id, machine_id, phase (§4.6), started_at, ended_at null, notes, recorded_by, created_at | **`EXCLUDE USING gist (downtime_event_id WITH =, tstzrange(started_at, ended_at) WITH &&)`**, **partial `uq (downtime_event_id) WHERE ended_at IS NULL`**, `ck ended_at > started_at`; `ix (machine_id, started_at)` |
| `cost_estimate` | id, site_id, work_order_id, category (`labor, spare_parts, consumables, contractor, service, rental, other`), amount, notes, updated_by/at | `uq (work_order_id, category)`; `ck amount ≥ 0` |
| `cost_entry` | id, site_id, work_order_id, category (`consumables, contractor, service, rental, other`), description, supplier, external_reference, incurred_on, amount (signed for adjustments), currency_code, adjusts_entry_id, status (`recorded, pending_approval, approved, rejected, voided`), decided_by/at, decision_note, recorded_by, recorded_at, version | `ck amount <> 0`; adjustments only `pending_approval → approved/rejected` |

### 5.9 Tenant isolation, RLS and grants

All tables: `tenant_isolation` + `system_access` policies (kit). Plant tables (everything except
projections and configuration): restrictive `site_scope` (`app.site_ids`). Append-only for the
app role: `work_order_finding`, `work_order_comment`, `work_order_component_replacement`,
`breakdown_event`, `material_transaction`. DELETE only on `maintenance_team_member`,
`material_requirement`, `cost_estimate` (mapping/plan data, audited by the command). Nothing
operational is ever deleted: cancel/void with reasons.

### 5.10 Indexing strategy

- Lists: `work_order (tenant_id, site_id, status)`, `(machine_id, created_at)`, keyset on uuid7.
- Overdue: `work_order (site_id, planned_end_at) WHERE status NOT IN ('completed','closed','cancelled')`.
- Scheduler: `pm_schedule (status)`, `pm_occurrence (status, window_end)`, unique open occurrence.
- History: `(machine_id, …)` on breakdowns, downtime, work orders, material transactions.
- Reliability: `downtime_interval (machine_id, started_at)`, `breakdown (machine_id, occurred_at)`.

### 5.11 Migration strategy

Forward-only TypeScript migrations in `services/maintenance/src/migrations` (same SQL for local
Postgres and Supabase, run with an advisory lock). `0001_initial` creates everything above plus
`btree_gist`. Seeds are explicit API calls (`POST /work-order-types/seed-defaults`,
`POST /failure-codes/seed-defaults`), idempotent. The schema model (`MAINTENANCE_TABLES`) is
verified against the database in the integration tests.

---

## 6. Report 6 — Service architecture

One deployable `maintenance-service`; logical services (prompt §5) are modules with their own
tables. Modules call each other in-process inside one transaction; the outside world sees only
APIs and events.

| Logical service | Module (`services/maintenance/src/application/…`) | Owns | APIs | Publishes | Consumes |
|---|---|---|---|---|---|
| A Work order | `work-order-core.ts`, `work-orders.ts`, `tasks.ts`, `effects.ts` | work_order, task, finding, comment, component replacement | /work-orders… | work_order.* | — |
| B Preventive | `preventive.ts` (engine + commands; `runPreventiveScheduler`), `maintain.ts` (scheduler loop) | procedure, step, pm_plan, part, schedule, occurrence | /procedures, /preventive-plans, /schedules | preventive_schedule.due/overdue/missed, preventive_plan.* | meter readings, machine state |
| C Breakdown & corrective | `breakdowns.ts` | breakdown, event, defect, rca, corrective_action | /breakdowns, /defects, /rca | breakdown.*, defect.* | — |
| D Workforce coordination | `assignments.ts` | work_order_assignment (facts), labor_entry, team | /assignments, /labor, /teams | work_order.assigned, labor.recorded | workforce employee.state, task_assignment.* |
| E Materials integration | `materials.ts` | material_requirement, reservation link, material_transaction | /work-orders/{id}/spare-parts, /materials | materials.requested, materials.consumed | inventory reservation.*, stock.* |
| F Downtime & reliability | `downtime.ts` | downtime_event, interval | /downtime-events, /equipment/{id}/availability | downtime.started/ended | — |
| G Cost | `costs.ts`, `catalog.ts` (rates, types, codes, teams, policy) | cost_estimate, cost_entry, labor_rate | /work-orders/{id}/costs, /labor-rates | cost.recorded | — |
| H Reporting | `reports.ts` | — | /dashboard, /reports/*, /equipment/{id}/history | — | — |
| I Integration & events | `consumers.ts`, `events.ts`, outbox | projections | /events | all via outbox | site, machine, meter, employee, item, order, inventory, workforce |

Processes: `maintenance-api` (:8107), `maintenance-relay` (outbox → Kafka),
`maintenance-consumers` (projections + reactions), `maintenance-scheduler` (`maintain.ts`:
PM generation and overdue detection).

**Failure handling.** Commands: one transaction, Idempotency-Key replay, optimistic locking
(If-Match). Events: transactional outbox; relay retries with backoff; consumers idempotent
(inbox + natural keys) and dead-letter after retries. Cross-service steps that fail (an inventory
reservation refused, a workforce assignment refused) fail in the user's request against the
owning service — nothing to compensate in maintenance because it records only what the owner
confirmed. Scheduler: row locks with `SKIP LOCKED`, unique occurrence keys, each schedule in its
own transaction so one bad schedule does not stop the run. No distributed transactions.

**Security boundaries.** Every route requires an authenticated principal and a permission;
plant scope by RLS; inventory and workforce actions require the user's own permissions there;
consumers run as the system role and only touch projections and system transitions.

---

## 7. Report 7 — API specification

All endpoints under **`/api/v1/maintenance`** (gateway → maintenance-service). JSON, organization
header, RFC 9457 problems with stable codes, `Idempotency-Key` on every command, `If-Match` on
versioned updates and lifecycle actions, keyset pagination (`cursor`, `limit` ≤ 200), filters as
query parameters, sorting by creation (newest first) unless stated. Money and quantities are
decimal strings; timestamps ISO-8601 UTC.

| Area | Method & path | Permission |
|---|---|---|
| Policy | GET/PUT `/policy` | work_order.read / config.manage |
| Types | GET/POST `/work-order-types` · PATCH `/work-order-types/{id}` · POST `/{id}/activate\|deactivate` · POST `/work-order-types/seed-defaults` | work_order.read / config.manage |
| Failure codes | GET/POST `/failure-codes` · PATCH `/failure-codes/{id}` · POST `/{id}/activate\|deactivate` · POST `/failure-codes/seed-defaults` | work_order.read / config.manage |
| Labour rates | GET/POST `/labor-rates` · PATCH `/labor-rates/{id}` | cost.read / config.manage |
| Teams | GET/POST `/teams` · PATCH `/teams/{id}` · POST `/teams/{id}/members` · POST `/teams/{id}/members/{employeeId}/remove` | work_order.read / config.manage |
| Work orders | GET `/work-orders` (site, status, priority, type, category, machine, breakdown, overdue, assigned_to, q, cursor) · POST `/work-orders` · GET `/work-orders/{id}` · PATCH `/work-orders/{id}` · GET `/work-orders/{id}/history` | work_order.read / create / plan |
| | POST `/work-orders/{id}/submit\|approve\|reject\|plan\|schedule\|start\|hold\|resume\|await-parts\|complete\|inspect\|close\|reopen\|cancel` | §4.1 |
| Tasks | POST `/work-orders/{id}/tasks` · PATCH `/work-order-tasks/{tid}` · POST `/work-order-tasks/{tid}/record` | plan / execute |
| Findings etc. | POST `/work-orders/{id}/findings` · `/comments` · `/component-replacements` | execute (comments: read) |
| Assignments | GET `/work-orders/{id}/assignments` · GET `/assignments` (employee, status, site) · POST `/assignments/{id}/accept\|arrive` | work_order.read / execute |
| Labour | GET `/work-orders/{id}/labor` · POST `/work-orders/{id}/labor` · POST `/labor/{id}/void` | work_order.read / labor.record / labor.manage |
| Spare parts | GET `/work-orders/{id}/spare-parts` (requirements + reservations + transactions per item) · POST `/work-orders/{id}/spare-parts` · PATCH `/spare-parts/{rid}` · POST `/spare-parts/{rid}/remove` · GET `/materials` (consumption by machine/item) | work_order.read / material.plan |
| Preventive | GET/POST `/procedures` · GET/PATCH `/procedures/{id}` · PUT `/procedures/{id}/steps` · POST `/procedures/{id}/activate\|retire` | preventive.read / preventive.manage |
| | GET/POST `/preventive-plans` · GET/PATCH `/preventive-plans/{id}` · PUT `/preventive-plans/{id}/parts` · POST `/preventive-plans/{id}/activate\|suspend\|retire` | preventive.read / preventive.manage |
| | POST `/preventive-plans/{id}/schedules` · PATCH `/schedules/{sid}` · POST `/schedules/{sid}/suspend\|resume` · POST `/schedules/{sid}/generate` (manual occurrence) | preventive.manage |
| | GET `/schedules` · GET `/schedules/upcoming?days=` · GET `/schedules/overdue` · GET `/occurrences` (status, from, to) · POST `/occurrences/{id}/skip` | preventive.read / manage |
| Breakdowns | GET `/breakdowns` · POST `/breakdowns` · GET `/breakdowns/{id}` · POST `/breakdowns/{id}/milestones` · `/notes` · `/verify` · `/resolve` · `/close` · `/cancel` · `/create-work-order` | breakdown.read / report / manage |
| Defects | GET/POST `/defects` · GET `/defects/{id}` · POST `/defects/{id}/create-work-order\|defer\|reject` | breakdown.read / report / manage |
| RCA | POST `/rca` · GET/PATCH `/rca/{id}` · POST `/rca/{id}/complete` · POST `/rca/{id}/actions` · PATCH `/corrective-actions/{aid}` · POST `/corrective-actions/{aid}/complete\|cancel` | breakdown.manage |
| Downtime | GET `/downtime-events` · POST `/downtime-events` · GET `/downtime-events/{id}` · POST `/downtime-events/{id}/phase` (switch) · POST `/downtime-events/{id}/end` | downtime.read / record |
| Equipment | GET `/equipment/{machineId}/history` · `/downtime` · `/availability?from&to` · `/maintenance-costs` · `/summary` | work_order.read / downtime.read / cost.read |
| Costs | GET `/work-orders/{id}/costs` · PUT `/work-orders/{id}/cost-estimates` · POST `/work-orders/{id}/costs` · POST `/cost-entries/{id}/approve\|reject\|void` | cost.read / cost.record / cost.approve |
| Reports | GET `/dashboard` · GET `/reports/reliability\|downtime\|preventive-compliance\|maintenance-costs\|backlog\|technicians\|repeat-failures\|work-orders` | report.read (costs: + cost.read) |
| Platform | GET `/events` · GET `/audit` | event.read / audit.read |

Prompt mapping: `POST /work-orders/{id}/assign` and `/assignments` → workforce
`POST /task-assignments` (web) + maintenance projection; `reserve-materials`, `issue-materials`,
`return-materials` → inventory reservations/issue/return (web) with the WO reference;
`record-consumption` → inventory issue (consumption follows from the ledger); `GET
/work-orders/{id}/spare-parts` is the consolidated view.

Example — complete a corrective work order:

```http
POST /api/v1/maintenance/work-orders/{id}/complete
Idempotency-Key: 4c…   If-Match: "7"
{ "completion_notes": "Replaced bearing, aligned shaft", "problem_code_id": "…", "cause_code_id": "…",
  "remedy_code_id": "…", "unresolved_issues": null, "completed_at": "2026-12-07T10:42:00Z" }
→ 200 { "id": "…", "wo_number": "MWO-000012", "status": "awaiting_inspection", "version": 8, … }
```

Validation errors 422 with `violations[]`; state conflicts 409 (`INVALID_STATE_TRANSITION`,
`VERSION_CONFLICT`, `SELF_APPROVAL`, `COMPLETION_INCOMPLETE`, `DOWNTIME_OPEN`, `WORK_ORDER_CLOSED`);
not found 404; permission 403. New codes: `MACHINE_NOT_FOUND`, `MACHINE_NOT_MAINTAINABLE`,
`WRONG_PLANT`, `TYPE_NOT_FOUND`, `FAILURE_CODE_INVALID`, `MILESTONE_ORDER`,
`BREAKDOWN_NOT_OPEN`, `VERIFIER_SAME_AS_REPAIRER`, `SCHEDULE_INVALID`, `PLAN_NOT_ACTIVE`,
`OCCURRENCE_OPEN`, `DOWNTIME_OVERLAP`, `DOWNTIME_CLOSED`, `RATE_NOT_FOUND`, `REASON_REQUIRED`.

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.maintenance.<entity>.<event>.v1`, topic `mom.maintenance.<entity>.events.v1`)

| Event | Data |
|---|---|
| `work_order.created`, `submitted`, `approved`, `rejected`, `planned`, `scheduled`, `assigned`, `started`, `held`, `resumed`, `awaiting_parts`, `completed`, `inspected`, `closed`, `reopened`, `cancelled` | work_order_id, wo_number, site_id, machine_id, type, category, priority, status from/to, source (breakdown/defect/occurrence ids), planned window, reason |
| `preventive_schedule.due` | occurrence, schedule, plan, machine, due_on/due_meter, window, work_order_id |
| `preventive_schedule.overdue`, `preventive_schedule.missed`, `preventive_schedule.completed` | same + compliance |
| `breakdown.reported`, `breakdown.milestone_recorded`, `breakdown.restored`, `breakdown.resolved`, `breakdown.closed`, `breakdown.cancelled` | breakdown id/number, machine, severity, impact, category, milestones, is_repeat |
| `defect.reported`, `defect.work_order_created` | defect, machine, severity |
| `downtime.started`, `downtime.phase_changed`, `downtime.ended` | event id, machine, planned, category, phase, breakdown/work order, started/ended, duration |
| `materials.requested` | work order, machine, requirement lines (item, quantity, emergency) |
| `materials.consumed` | work order, movement, lines (item, signed quantity, value) |
| `labor.recorded`, `cost.recorded` | work order, category, amount, minutes |

Envelope (CloudEvents, kit): `id`, `type`, `tenantid`, `siteid`, `correlationid` (the command or
triggering event), `causationid`, `actor`, `aggregateid`, `aggregateversion`, `data`.
**Idempotency key for consumers = event id** (inbox). Versioning: the `.v1` suffix; breaking
changes publish `.v2` side by side.

### 8.2 Consumed

| Topic / event | Effect |
|---|---|
| `mom.organization.site.state.v1` | `site_ref` |
| `mom.resources.machine.state.v1` | `machine_ref`; retired/disposed → suspend the machine's schedules |
| `mom.resources.machine.meter_reading_recorded.v1` | `meter_ref` (newest only) → evaluate meter schedules of that machine |
| `mom.workforce.employee.state.v1` | `employee_ref` |
| `mom.workforce.task_assignment.{assigned,started,paused,completed,cancelled}.v1` with `task_source = maintenance` | `work_order_assignment`; WO `assigned` / `in_progress`; completed → labour entry (once) |
| `mom.product_definition.item.state.v1` | `item_ref` |
| `mom.production.production_order.state.v1` | `production_order_ref` |
| `mom.inventory.reservation.*.v1` (reference `maintenance_work_order`) | `material_reservation_link`; shortage → `awaiting_parts`; allocated without shortage → resume |
| `mom.inventory.stock.{issued,received,scrapped}.v1` (reference `maintenance_work_order`) | `material_transaction` per ledger entry (exactly once by movement + line) |

Not consumed (prompt list) and why: `equipment.status.changed` (maintenance does not infer
breakdowns from status in this phase; an operator reports them — automation can be added as a
policy later), `inventory.stock.available` (no such event; allocation events cover it),
`workforce.shift.updated` / `skills.updated` (workforce evaluates them at assignment time),
`production.order.started/completed` (not needed beyond the order state projection).

### 8.3 Integration consumers in other services

| Service | Consumer | Effect |
|---|---|---|
| resources | `resources.maintenance-activity` (`mom.maintenance.downtime.events.v1`, `breakdown`, `work_order`) | downtime started: phase `waiting_technician`/`diagnosis`/`repair` of a breakdown → `faulted`, any other → `under_maintenance` (source `maintenance`, reference DT number); downtime ended with no other open maintenance downtime → `idle`; timeline entries `maintenance.breakdown_reported`, `maintenance.work_order_completed`, … |

### 8.4 AI readiness

Structured failure codes (category/problem/cause/remedy), timestamped milestones, planned vs
actual (dates, minutes, costs, parts), structured findings and measurements, ledger-valued parts,
labour per technician, and traceability (machine → breakdown → work orders → tasks, parts,
labour, downtime, costs) give failure prediction, MTTR estimation, parts forecasting and
technician recommendation clean inputs. Agents act through the same commands (`dry_run=true`
for what-if), are audited as agents, cannot approve their own work (separation of duties), and
can never write stock or bypass the lifecycle.

---

## 9. Report 9 — Permission matrix and security

Organization migration `0007_maintenance_permissions`. `site` = grantable per plant. New system
roles: **Maintenance Manager** (`maintenance_manager`), **Maintenance Planner**
(`maintenance_planner`), **Maintenance Technician** (`maintenance_technician`).

| Code | Scope | Admin | Factory Mgr | Mnt Mgr | Planner | Technician | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|---|
| maintenance.work_order.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| maintenance.work_order.create | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| maintenance.work_order.approve | site | ✓ | ✓ | ✓ | | | ✓ | | |
| maintenance.work_order.plan (plan, schedule, edit, team, cancel) | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | |
| maintenance.work_order.execute (start, hold, tasks, findings, complete, accept, arrive) | site | ✓ | | ✓ | | ✓ | ✓ | | |
| maintenance.work_order.inspect | site | ✓ | ✓ | ✓ | | | ✓ | | |
| maintenance.work_order.close | site | ✓ | ✓ | ✓ | | | ✓ | | |
| maintenance.work_order.reopen | site | ✓ | | ✓ | | | | | |
| maintenance.preventive.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| maintenance.preventive.manage | site | ✓ | | ✓ | ✓ | | | | |
| maintenance.breakdown.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| maintenance.breakdown.report (breakdowns and defects) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| maintenance.breakdown.manage (milestones, verify, resolve, RCA, convert) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| maintenance.downtime.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| maintenance.downtime.record | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| maintenance.labor.record (own and assigned work) | site | ✓ | | ✓ | ✓ | ✓ | ✓ | | |
| maintenance.labor.manage (anyone's, void) | site | ✓ | | ✓ | | | ✓ | | |
| maintenance.material.plan | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| maintenance.cost.read | site | ✓ | ✓ | ✓ | ✓ | | | | ✓ |
| maintenance.cost.record | site | ✓ | | ✓ | ✓ | | | | |
| maintenance.cost.approve (not your own) | site | ✓ | ✓ | ✓ | | | | | |
| maintenance.report.read | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | ✓ |
| maintenance.config.manage | org | ✓ | | ✓ | | | | | |
| maintenance.event.read | org | ✓ | | | | | | | |
| maintenance.audit.read | org | ✓ | ✓ | ✓ | | | | | ✓ |

New maintenance roles also get the base reads they work with (organization, items, machines,
workforce employees/skills, inventory items/stock/reservations) and the planner/technician get
`workforce.task_assignment.create` (planner) and `inventory.reservation.create` (planner) so the
orchestrated calls succeed in the owning services. Inventory officers keep inventory roles; the
production manager is `factory_manager`; management viewers are `read_only`.

Security measures: RBAC per command; plant RLS (equipment/plant-level access); four-eyes rules
in commands (§2.4 #4); immutable history (append-only tables, transition log, audit record per
command including rejected attempts); attachments through organization documents (signed URLs,
permission-checked); every consumed event validated with Zod and ignored when it does not
reference a maintenance work order.

---

## 10. Report 10 — KPI definitions

Common rules: measurement period `[from, to)` in UTC (default last 30 days); filters plant,
machine, line, work center, category; only machines that existed in the period; open intervals
clipped at `min(now, to)`; cancelled records excluded; all values from authoritative records
listed below.

| KPI | Meaning | Formula | Source | Inclusion / exclusion | Data quality |
|---|---|---|---|---|---|
| MTBF | Average operating time between failures | (period time − total downtime) ÷ number of failures; failures = breakdowns with `occurred_at` in period (not cancelled) | breakdown, downtime_interval | Planned downtime is excluded from operating time; minor breakdowns included (severity filter available) | Requires every stoppage reported as a breakdown; null when no failure |
| MTTR | Average time to restore | Σ (restored_at − repair_started_at … reported as two variants: **repair** = restored − repair_started; **total** = restored − occurred) ÷ restored breakdowns | breakdown milestones | Breakdowns restored in period | Needs both milestones; breakdowns missing them are counted in "incomplete" |
| MTTRsp (response) | Average time until a technician is at the machine | Σ (response_at − reported_at) ÷ breakdowns with response in period | breakdown | | `response_at` set by arrival or manually |
| Availability | Share of planned operating time the machine was not down for maintenance | 1 − unplanned downtime ÷ (period − planned downtime) (union of intervals, §4.6) | downtime_interval | Only maintenance-attributed downtime; production stoppages are resources' OEE availability | Intervals must be closed for exact values; open ones clipped at now |
| PM compliance | PM done on time | occurrences completed `on_time` ÷ occurrences whose window ended in period (completed, missed or still open) | pm_occurrence | Skipped and cancelled-by-plan-suspension excluded | |
| PM completion rate | PM done at all | completed occurrences ÷ (completed + missed + overdue) with window end in period | pm_occurrence | | |
| Corrective maintenance ratio | Share of corrective work | corrective + breakdown work orders completed ÷ all completed work orders in period | work_order (category) | By count; hours variant uses labour minutes | Category is a snapshot of the type |
| Planned vs unplanned ratio | Planned work share | (preventive + inspection + calibration + planned improvement) ÷ all completed | work_order | | |
| Breakdown frequency | Failures per machine per period | count(breakdowns) ÷ machines in scope (and per 1,000 operating hours) | breakdown | | |
| Total downtime | Hours down | Σ union(interval) hours, split planned/unplanned and by phase | downtime_interval | | |
| Maintenance cost per equipment | Spend per machine | Σ labour cost + material value + cost entries for work orders of the machine, by work-order completion date (or open work orders' to-date actuals) | labor_entry, material_transaction, cost_entry | Voided and rejected entries excluded; pending adjustments shown separately | Labour cost needs a rate (entries without one are flagged) |
| Maintenance cost per production unit | Spend per good unit | plant maintenance cost ÷ Σ finished good quantity of production orders closed in period, per unit of measure | production_order_ref | Plant level (machine-level output is not available yet) | Mixed units reported separately |
| Spare parts consumption cost | Parts spend | −Σ value of material transactions in period | material_transaction | Includes returns and reversals | Ledger values |
| Technician utilization | Share of rostered maintenance time spent on work orders | Σ labour minutes (workforce tasks) ÷ Σ planned task minutes … reported as booked hours per technician and booked ÷ available hours where workforce roster is known | labor_entry, work_order_assignment | Manual contractor entries excluded | Roster hours come from workforce; when unavailable, only booked hours are shown |
| Work order completion rate | Throughput | work orders completed in period ÷ (completed + open created in period) | work_order | Cancelled excluded | |
| Backlog | Outstanding work | count and Σ estimated hours of work orders not completed/closed/cancelled; overdue = planned_end_at < now | work_order | Draft excluded | Estimated minutes needed for hours |
| Repeat failure rate | Failures that come back | breakdowns flagged `is_repeat` ÷ breakdowns in period | breakdown | Window = policy `repeat_failure_window_days`, same machine and failure category | Failure category needed |

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Implementation roadmap

| Milestone | Content | Depends on |
|---|---|---|
| M0 Integration prerequisites | inventory event fields + reference filter; workforce machine target, required skills, task event fields; organization permissions 0007; service-kit role templates | — |
| M1 Foundations | contracts, service skeleton, migration, projections + consumers, configuration (policy, types, failure codes, rates, teams), infra wiring | M0 |
| M2 Work orders | lifecycle, tasks, findings, comments, components, history | M1 |
| M3 Breakdowns & downtime | breakdowns, milestones, defects, RCA, actions, downtime events/intervals, resources consumer | M2 |
| M4 Preventive | procedures, plans, schedules, occurrences, scheduler, meter triggers, compliance | M2 |
| M5 Workforce & materials | assignment projection, accept/arrive, labour, requirements, inventory projections, awaiting parts | M2 |
| M6 Costs & reports | estimates, entries with approval, labour costing, cost views, equipment history, KPIs, dashboard | M3–M5 |
| M7 Web | navigation, all screens, machine Maintenance tab | M2–M6 |
| M8 Verification | unit, integration (real PostgreSQL), scenario tests 1–3, browser smoke | all |
| M9 Next | condition-based triggers from sensors, notification service, costing-service export, mobile technician UX, offline checklists, calendars from production schedules, multi-currency | — |

### 11.2 Testing strategy

**Unit** (`test/domain.test.ts`): work order state machine and completion rules, calendar
recurrence (fixed/floating, month ends, quarterly/yearly), meter due computation with resets via
lifetime values, compliance classification, breakdown milestone ordering, interval union and
availability, MTBF/MTTR arithmetic, labour costing and rate precedence, signed material values.

**Integration** (real PostgreSQL, `test/maintenance.int.test.ts`): schema drift; configuration
seeds; work order lifecycle incl. approval four-eyes, inspection four-eyes, completion rules,
reopen permission; PM generation (calendar + meter), **duplicate generation refused under
concurrent scheduler runs**, overdue, missed, compliance and rescheduling; breakdown with
milestones, downtime, multiple work orders, verification, repeat detection; downtime overlap
refused; assignment projection from workforce events (incl. reassignment) and labour entry once;
inventory events → material transactions exactly once (duplicate event, reversal), shortage →
awaiting parts → resume; costs with labour rate, ledger values and adjustment approval; KPIs;
plant isolation; authorization (technician cannot approve, operator can only report).

**Scenario tests** (HTTP + fed events): Scenario 1 preventive, Scenario 2 breakdown, Scenario 3
spare part unavailable — each asserting no duplicate records and consistent material totals.

**Cross-service**: resources consumer test (maintenance events → faulted / under maintenance /
idle and timeline); workforce test for machine target and required skills; inventory test for
the new payload fields; organization RBAC test for the new grants; e2e shared-database test
migrates the new service.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Contract | `packages/contracts/src/maintenance.ts`: enums, request/response schemas, list queries, report rows, dashboard, event payloads (`DowntimeEventData`, `MaintenanceTimelineData`), `MAINTENANCE_EVENTS` / `MAINTENANCE_TOPICS` |
| Service | `services/maintenance` (port 8107, schema `maintenance`): migrations, Drizzle model, 5 controllers (configuration, work orders, preventive, corrective/downtime, reports/equipment), commands with audit + transition log + outbox, projections and reactions (`consumers.ts`), scheduler process (`maintain.ts`), relay |
| Domain | Work order state machine and completion rules, recurrence (fixed/floating, month ends), meter due computation on lifetime values, compliance windows, downtime interval arithmetic, MTBF/MTTR/availability, labour rate precedence (`src/domain/*`) |
| Integrations | Inventory: reservations and stock movements projected by work order reference; consumption value from the ledger. Workforce: assignments projected from `task_assignment.*`, labour booked once from `worked_minutes`, qualification enforced by workforce. Resources: machine status and timeline follow maintenance downtime and milestones (`resources.maintenance-activity`) |
| Other services (M0) | inventory event fields, workforce machine target / required skills / task event fields, organization migration `0007-maintenance-permissions`, service-kit role templates |
| Infrastructure | Postgres init, Supabase bootstrap, Kong route, Vite proxy, docker-compose (migrate, api, relay, consumers, scheduler), CI matrix, ESLint boundaries, e2e shared database |
| Web | `api/maintenance.ts`, `components/MaintenanceParts.tsx`, `pages/MaintenancePages.tsx` (overview, work orders, work order detail with tasks / technicians & labour / spare parts / findings & components / downtime / costs / documents / history, technician assignments), `pages/MaintenanceOpsPages.tsx` (preventive plans, upcoming / overdue / month calendar, plan detail, procedures, breakdowns & defects, breakdown detail with milestones / verification / RCA, downtime (recorded against a machine and optionally a work order), repair history, costs, reports with CSV, settings); 15 routes, navigation entries, machine page *Maintenance* tab |

### 12.2 Test results (local, PostgreSQL in Docker)

| Suite | Result |
|---|---|
| maintenance — unit (`domain.test.ts`) | 20 / 20 |
| maintenance — integration (`maintenance.int.test.ts`) | 15 / 15: schema drift; scenario 1 breakdown → corrective → inspection → verification with downtime phases (30 / 10 / 60 / 20 min), separation of duties (`SELF_APPROVAL`, `VERIFIER_SAME_AS_REPAIRER`, `NOT_ASSIGNEE`), `DOWNTIME_OPEN`, reliability KPIs and outbox events; repeat failure and future time; scenario 2 preventive generation idempotent under concurrent runs, on-time compliance, next due, late generation → overdue → cancel → missed, compliance 50 %; meter trigger ignoring an older reading; scenario 3 shortage → awaiting parts → allocated, stock issue counted once, labour once from workforce, cost adjustment four-eyes, cost totals and report; If-Match / state / reason rules; plant isolation; retired machine suspends schedules and refuses work; dashboard and all 8 reports; downtime overlap / range / future / closed refusals and availability over the interval union; workforce reassignment (old assignment cancelled, stale events and non-maintenance tasks ignored); inventory reversal movements netting consumption and cost to zero; operator / technician / planner role matrix including reopen permission and reason; downtime linked to a work order (listed by work order, blocks closure, refused for another machine's or a cancelled work order) |
| resources | 36 / 36 (new: maintenance downtime → faulted → under maintenance → idle, timeline, unknown machine ignored) |
| workforce | 33 / 33 (new: maintenance task assignments — machine qualification and skill level enforced, `task_source` / `external_reference` / `machine_id` / `worked_minutes` in events) |
| inventory | 32 / 32 (spare-part reservation test extended: `reference_id` filter, reservation events carry the work order reference, issue events carry unit cost and value) |
| organization | 41 / 41 |
| e2e shared database | 6 / 6 |
| Typecheck (workspace), ESLint, web production build | clean |
| Browser smoke test (headless Chrome against local services, dev auth) | 18 / 18 steps, no console errors or failed API calls: dashboard; settings; report breakdown → work order created → detail tabs → assign technician dialog → start; new work order dialog; work order list; new preventive plan → add machine → activate; upcoming / overdue / calendar; procedures; assignments; downtime; costs; reports; repair history; machine *Maintenance* tab. Second run: work order *Downtime* tab — start (defaults from the work order), change phase, end, breakdown downtime shown on its work order; *Record downtime* with the work order picker (enabled once a machine is chosen) |

Defect found by the tests and fixed: a lifecycle action that the current state does not allow
(e.g. *complete* on a draft) reported missing completion data instead of
`INVALID_STATE_TRANSITION`; the transition is now checked before the action's data.
The browser smoke test found the dashboard's *Recent breakdowns* badges truncated; fixed.

The work order *Downtime* tab lists the work order's downtime events (its own and its breakdown's, the set that blocks closure) with planned / unplanned totals, starts downtime for it (planned unless breakdown work; category from the work order) and changes phase or ends open events. Downtime cannot be linked to a closed or cancelled work order (`WORK_ORDER_CLOSED`).

The work order *Spare parts* tab reserves the outstanding quantity in Inventory directly
(*Reserve in Inventory*, needs `inventory.reservation.create`); the reservation links back to
the work order through `reference_type = maintenance_work_order`.

### 12.3 Not yet covered / known limitations

- The browser smoke test is a manual run (headless Chrome via playwright-core), not part of CI.
- Assigning a technician is asynchronous: the web posts to workforce and the work order shows
  `assigned` once the event is projected (the screen refreshes shortly after).
- M9 items (sensor-based triggers, notifications, mobile/offline technician UX, multi-currency)
  remain open.
