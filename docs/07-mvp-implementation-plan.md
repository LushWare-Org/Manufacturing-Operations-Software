# Report 7 — MVP Implementation Plan

> **Microservices note:** MVP scope, roles, entities, endpoints (served unchanged through the API gateway), screens, scenarios and acceptance criteria below are unchanged. **The sprint sequence in §7.8 is replaced by [Report 9 §9.15](09-microservices-architecture.md#mvp-sprint-plan-replaces-report-7-78)** (19 sprints, three parallel streams). MVP services: gateway, experience-bff, organization, workflow, notification, document, audit, integration (webhooks), product-definition, resources, workforce, inventory, production, maintenance.

## 7.1 Scope evaluation: are all six priority modules needed?

| Priority module | In MVP? | Depth | Reasoning |
|----------------|---------|-------|-----------|
| 1. Production Management | ✅ | **Full core** | The reason to buy. Without it, nothing else matters |
| 2. Machine & Asset Management | ✅ | **Core**: registry, work centers, state, downtime | Production needs work centers; downtime capture starts the OEE/AI data asset |
| 3. Workforce Management | ✅ | **Thin**: workers, skills/certs, shifts, labor logs | Needed for operator identity and labor time; rosters/availability optimisation later |
| 4. Inventory & Materials | ✅ | **Core**: locations, lots, ledger, reservations, issue/output, genealogy | Material consumption and traceability are inseparable from production |
| 5. Maintenance | ✅ | **Essential**: requests, MWOs, simple PM, spare parts | Breakdown → repair → resume is one of the most demonstrable loops and closes the machine-state story. Without it, downtime data has no follow-up |
| 6. Workflow & Approvals | ✅ | **Engine + 4 approval points** | The engine is a Phase 1 platform capability anyway; the MVP uses a few high-value points |
| Quality | ⚠️ Minimal | Scrap/rework reasons, lot quarantine/hold/release | The data foundation for Phase 3B |
| Procurement | ❌ | Non-PO goods receipt only | ERP/accounting or email handles purchasing for pilot customers |
| Planning | ⚠️ Minimal | Due dates, priorities, manual dispatch sequencing, material availability check | No MRP or finite scheduling yet |
| Costing / OEE | ⚠️ Data only | Capture everything; simple dashboards (WIP, status, downtime Pareto) | Calculations come in Phase 3B/4 |

**Conclusion:** keep all six, but at the depth shown. A smaller MVP (production + inventory only) would be quicker but not distinctive, because Katana/MRPeasy already cover it. The **production ↔ machine ↔ maintenance loop on the shop floor** is what makes this product an *operations* platform and what creates AI-relevant data.

## 7.2 Exact feature scope

### Platform (from Phase 1)
- Tenants, sites (1–3 per tenant), areas, lines; users, roles (templates below), scoped permissions; badge/PIN shop-floor sessions on registered devices.
- Reason code catalogs: downtime, scrap, rework, pause, hold, adjustment, failure (problem/cause/remedy).
- UoM and conversions; numbering; calendars and shift patterns; custom fields on items, orders and machines.
- Approval engine with policies on: `production_order.release`, `stock.adjust` (above value/qty threshold), `mwo.approve` (non-breakdown), `material.substitute`.
- Audit viewer; webhooks; CSV import/export for items, BOMs, routings, machines, workers, opening stock.
- In-app + email notifications.

### Product & Process Definition
- Items (all types), variants via template + attributes, lot/serial tracking flags, item UoM conversions.
- BOM: versioned, multi-level, phantom flag, scrap factor, consumption operation, issue method, alternates list (used by substitution).
- Routing: sequential operations with work center, setup/run times, ideal cycle time, reporting-point flag, work instruction document.
- Manufacturing definition (item + BOM + routing); BOM explosion and where-used.

### Resources
- Work centers (capacity units, calendar, rates), machines (specs, hierarchy, criticality, documents, meters), machine categories.
- Machine state board; state changes from operator, maintenance and system; downtime events with mandatory reason for stops > N minutes (configurable).

### Workforce
- Workers (with or without user login), skills and certifications with expiry warnings, shift patterns → shift instances, crew assignment, labor time logs (from terminal actions + indirect time).

### Inventory
- Warehouses, locations (storage, receiving, quarantine, WIP, scrap), lots and serials, lot status.
- Transactions: receipt (non-PO), issue, return, transfer, adjustment, scrap, production output, reversal.
- Reservations; availability query; low-stock threshold events (reorder point per item/site).
- Genealogy and forward/backward trace screen.
- Cycle count (simple: count list → variance → adjustment).
- Label printing (lot and pallet labels, ZPL).

### Production Execution
- Production orders: create (manual or from CSV/ERP webhook), confirm, plan (dates), material availability check, release (with snapshot and reservations), hold/resume, complete (incl. short-close), close, cancel; rework order type (manual creation).
- Operations: dispatch list per work center (planner-set sequence), start setup/run, pause with reason, partial confirmations (good/scrap/rework with reasons), complete, reopen (supervisor).
- Materials: manual issue by scan, backflush, return of unused, substitution request.
- Output: lot creation, genealogy, put-away to target location (quarantine if flagged).
- WIP view per work center/line; order progress; order history timeline (events).

### Maintenance
- Maintenance requests (terminal button, web, mobile); breakdown fast path.
- MWOs: lifecycle per Report 4; tasks/checklists from procedures; technician assignment with skill check; spare part reservation/issue; labor logs; failure codes; verification; close.
- PM plans: calendar-based and meter-based (manual meter readings); generator job; PM calendar view.
- Asset maintenance history.

### Minimal quality
- Scrap and rework with reason codes at confirmation; lot status changes (quarantine/blocked/released) with reason; hold on production orders.

### Dashboards
- Plant overview (machine states, running orders, holds, open breakdowns); WIP by work center; downtime Pareto (by reason, by machine, last 7/30 days); open MWOs and overdue PM; orders late or at risk (due date vs. remaining work, simple heuristic).

## 7.3 User roles (MVP templates)

| Role | MVP capabilities |
|------|------------------|
| Tenant Admin | Users, roles, sites, configuration, imports, integrations (webhooks) |
| Plant Manager | All views; approvals (release override, large adjustments) |
| Production Planner | Orders create/confirm/plan/release; dispatch sequence; substitution requests |
| Production Supervisor | Dispatch, assign operators, holds, reopen operations, verify MWOs, resolve terminal exceptions |
| Operator | Terminal: start/pause/complete, report qty/scrap, issue materials, machine down, downtime reasons |
| Storekeeper | Receipts, put-away, issues, transfers, counts, adjustments (below threshold), labels |
| Maintenance Planner | Triage requests, approve/schedule/assign MWOs, PM plans, procedures |
| Technician | Mobile MWO execution: start, checklist, parts, time, complete |
| Process Engineer | Items, BOMs, routings, work instructions; approves substitutions |

## 7.4 Core entities (MVP)

Platform: `Tenant, Site, Area, Line, Principal, Role, RoleAssignment, ReasonCode, UoM, UoMConversion, Calendar, ShiftPattern, ApprovalPolicy, ApprovalRequest, AuditRecord, StateTransitionLog, OutboxEvent, IdempotencyRecord, Document, DocumentLink, Notification, WebhookSubscription, ExternalRef, Job`

Domain: `Item, ItemTemplate, BOM, BOMLine, Routing, RoutingOperation, ManufacturingDefinition, WorkCenter, Machine, MachineCategory, MachineStateInterval, DowntimeEvent, Meter, MeterReading, Worker, Skill, WorkerSkill, Certification, ShiftInstance, LaborTimeLog, Warehouse, Location, Lot, SerialUnit, InventoryTransaction, StockBalance, Reservation, GenealogyLink, CountTask, ProductionOrder, OrderOperation, OrderMaterialLine, OperationConfirmation, ProductionHold, MaterialSubstitutionRequest, MaintenanceRequest, MaintenanceWorkOrder, MWOTask, MWOPartLine, FailureCode, PMPlan, MaintenanceProcedure`

Database structure: schemas and columns as specified in [Report 4](04-data-architecture.md) §4.3. MVP migrations create all of the above. The `recommendation` table and agent principal kind are created but unused.

## 7.5 API endpoints (MVP)

All under `/api/v1`. All commands require `Idempotency-Key`. Mutations of versioned aggregates require `If-Match`.

| Area | Endpoints |
|------|-----------|
| Platform | `GET/POST /sites`, `/areas`, `/lines`; `GET/POST /users`, `/roles`, `/role-assignments`; `GET/POST /reason-codes`; `/uoms`; `/calendars`; `/shift-patterns`; `GET/POST /approval-policies`; `GET /approval-requests?assignee=me`; `POST /approval-requests/{id}/approve|reject`; `POST /documents` (pre-signed upload); `GET /audit?entity=`; `POST /imports/{entity}` → job; `GET /jobs/{id}`; `GET/POST /webhook-subscriptions`; `GET /events/stream?site=` (SSE) |
| Product definition | `GET/POST/PATCH /items`; `GET/POST /item-templates`; `GET/POST/PATCH /boms`; `POST /boms/{id}/approve|activate|obsolete`; `GET /boms/{id}/explosion?qty=&at=`; `GET /items/{id}/where-used`; `GET/POST/PATCH /routings`; `POST /routings/{id}/approve|activate`; `GET/POST /manufacturing-definitions` |
| Resources | `GET/POST/PATCH /work-centers`; `GET/POST/PATCH /machines`; `GET /machines/{id}/state`; `POST /machines/{id}/state-changes`; `POST /machines/{id}/breakdowns`; `GET /machines/{id}/state-intervals?from=&to=`; `GET /downtime-events?…`; `POST /downtime-events/{id}/reason`; `POST /machines/{id}/meter-readings`; `GET /machine-board?site=` |
| Workforce | `GET/POST/PATCH /workers`; `POST /workers/{id}/skills`; `POST /workers/{id}/certifications`; `GET /shift-instances?site=&date=`; `POST /shift-instances/{id}/crew`; `GET /labor-logs?…`; `POST /labor-logs/indirect` |
| Inventory | `GET/POST /warehouses`, `/locations`; `GET /stock?…`; `GET /stock/availability?items=&site=`; `POST /inventory/receipts`; `/inventory/issues`; `/inventory/returns`; `/inventory/transfers`; `/inventory/adjustments`; `/inventory/scraps`; `POST /inventory/transactions/{id}/reverse`; `GET /inventory/transactions?…`; `GET/POST /reservations`; `POST /reservations/{id}/release`; `GET /lots/{id}`; `POST /lots/{id}/status`; `GET /lots/{id}/trace?direction=`; `GET/POST /count-tasks`; `POST /count-tasks/{id}/counts`; `POST /labels/print` |
| Production | `GET/POST/PATCH /production-orders`; `POST /production-orders/{id}/confirm|plan|release|unrelease|hold|resume|complete|close|cancel|reopen`; `GET /production-orders/{id}/availability-check`; `GET /production-orders/{id}/timeline`; `GET /work-centers/{id}/dispatch-list`; `PUT /work-centers/{id}/dispatch-sequence`; `POST /operations/{id}/start-setup|start-run|pause|resume|complete|reopen`; `POST /operations/{id}/assign`; `POST /operations/{id}/confirmations`; `POST /confirmations/{id}/reverse`; `POST /production-orders/{id}/material-issues`; `POST /production-orders/{id}/material-returns`; `POST /production-orders/{id}/substitution-requests`; `GET /wip?site=&line=` |
| Maintenance | `GET/POST /maintenance-requests`; `POST /maintenance-requests/{id}/convert|reject`; `GET/POST/PATCH /maintenance-work-orders`; `POST /maintenance-work-orders/{id}/approve|reject|schedule|assign|start|hold|resume|complete|verify|reopen|close|cancel`; `POST /maintenance-work-orders/{id}/part-issues`; `POST /maintenance-work-orders/{id}/tasks/{task_id}/result`; `GET/POST /pm-plans`; `GET /pm-calendar?site=&from=&to=`; `GET /machines/{id}/maintenance-history`; `GET/POST /maintenance-procedures`; `GET /failure-codes` |
| Dashboards | `GET /dashboards/plant-overview?site=`; `/dashboards/downtime-pareto`; `/dashboards/orders-at-risk`; `/dashboards/maintenance-backlog` |

## 7.6 End-to-end scenarios (MVP demo & acceptance)

### Scenario A — Job-shop MTO order with lot traceability (metal fabrication)

*Context:* a customer orders 200 steel brackets (`BRK-100`), due Friday. The BOM is sheet steel S235 2 mm (lot-tracked by heat number), 4 × M8 bolts (backflush) and powder coat (consumable). The routing is 10 Laser cut → 20 Press brake → 30 Weld → 40 Powder coat.

1. **Receipt:** the storekeeper receives 3 sheets of S235 from supplier lot `HEAT-88412`, attaches the material certificate, and prints lot labels. The lot is `available` (no inspection in MVP).
2. **Order creation:** the planner creates MO-0042 for 200 EA due Friday (manual entry or ERP webhook) → confirm → plan (planned dates) → **availability check** OK → **release**. Snapshot taken, reservations created; `production_order.released` event fires.
3. **Execution, op 10:** an operator at Laser-01 logs in with badge, sees MO-0042 first in the dispatch list, scans the sheet lot label (manual issue of 3 sheets from `HEAT-88412` to WIP), starts setup (machine → SETUP), starts run (→ RUNNING), reports 204 good, 0 scrap, completes.
4. **Op 20:** Press-brake-02 reports 198 good and 6 scrap (reason: `BEND_ANGLE_OUT_OF_TOL`).
5. **Op 30:** the welder's certification is checked (warning shown if expired). Bolts are backflushed at confirmation (4 × 198). Mid-run the welder pauses for 20 minutes (reason: `WAITING_FOR_MATERIAL`).
6. **Op 40 (final):** 196 good, 2 rework. Output lot `BRK-100-L2412-01` is received into FG. Genealogy links it to `HEAT-88412` and the bolt lots.
7. **Complete & close:** the supervisor short-closes for 196 with reason, returns leftover WIP sheet offcut to stock, and closes.
8. **Trace:** a customer complaint arrives. QA searches `BRK-100-L2412-01` → backward trace shows heat `HEAT-88412`, supplier and certificate, machines, operators and timestamps per operation. Forward trace from `HEAT-88412` shows all other orders that used the heat.

**Proves:** BOM/routing snapshot, dispatching, terminal, manual + backflush consumption, scrap reasons, labor/machine time, lot genealogy, audit and events.

### Scenario B — Breakdown during production → maintenance → recovery (automotive components)

*Context:* MO-0057 (5,000 stamped clips) is running on Press-03 (criticality A).

1. At 09:12 the operator presses **Machine Down** and selects symptom "Hydraulic pressure low". Machine → `UNPLANNED_STOP`; the running operation pauses (reason `BREAKDOWN`); a maintenance request is created and auto-converted to breakdown MWO-0881 (P1), per policy, without approval. The maintenance planner is notified (in-app + email).
2. The planner assigns technician T. Silva (skill `HYDRAULICS ≥ 2` verified). The technician starts the MWO on mobile: machine → `MAINTENANCE`.
3. The technician completes the checklist, issues spare part `SEAL-KIT-H40` (reserved from the spare parts store), logs 1.5 h, and selects failure codes: problem `LEAK`, cause `SEAL_WEAR`, remedy `REPLACE_SEAL`. Completes at 11:05.
4. The shift supervisor verifies a test run. Machine → `IDLE`; the operator resumes the operation (→ `RUNNING`).
5. **Results:** downtime interval 09:12–11:05 classified (`UNPLANNED_STOP` 09:12–09:31 waiting for technician, `MAINTENANCE` 09:31–11:05); MWO cost = labor + parts; MO-0057 shows as **at risk** on the dashboard; the downtime Pareto updates; machine history shows the event. Events: `machine.breakdown_reported`, `mwo.created/assigned/started/completed/verified`, `machine.status_changed` ×4, `operation.paused/resumed`.

**Proves:** machine state model, maintenance integration, skill validation, spare-part inventory, approval policy (auto-approve rule), notifications, the shared production/maintenance timeline, and AI-relevant labelled data (failure codes + state intervals).

### Scenario C — Material shortage, substitution approval and preventive maintenance conflict (electronics assembly)

*Context:* MO-0063 (300 control boards) is planned for Wednesday. Capacitor `C-470uF-A` has 1,200 available but 1,500 are required.

1. **Availability check fails** → release is blocked with `INSUFFICIENT_AVAILABILITY` (shortage 300 shown). The `material.shortage_detected` event fires and the planner is notified.
2. The planner opens a **material substitution request**: alternate `C-470uF-B` (listed as an alternate on the BOM line) for 300 units. Approval point `material.substitute` → process engineer.
3. The engineer approves with a comment. The order material line is split (1,200 A + 300 B), with an audit trail and the substitution reference. Release proceeds and reservations are created.
4. Meanwhile, PM plan "Reflow oven quarterly" generates MWO-0890 for Wednesday 08:00–12:00 (planned stop on Reflow-01). The planner sees the planned stop on the machine calendar and dispatch list, and moves the PM to Tuesday night shift. Reschedule approval point → maintenance planner approves → MWO rescheduled.
5. Wednesday: the order runs; the operator scans lots of both capacitors; genealogy records which boards contain lot B parts.
6. **Stock adjustment:** a cycle count finds 15 fewer resistors than expected (value above threshold) → adjustment requires plant manager approval → approved → `stock.adjusted` event.

**Proves:** availability check, shortage events, the configurable approval workflow on three different points, substitution with traceability, PM generation and rescheduling, and segregation of duties.

### Scenario D (optional demo) — Make-to-stock replenishment

A finished good falls below its reorder point after output and shipment issue → `inventory.below_threshold` → a notification is sent to the planner → the planner creates a production order from the notification (pre-filled quantity = reorder quantity).

## 7.7 Frontend screens

### Back office (web)

| # | Screen | Key elements |
|---|--------|--------------|
| 1 | Login / site switcher | SSO, site scope selector |
| 2 | Plant overview dashboard | Machine state tiles, running orders, holds, breakdowns, at-risk orders |
| 3 | Approval inbox | Pending items with context, approve/reject with comment, history |
| 4 | Items list / detail | Variants, UoM conversions, tracking, stock by location tab, where-used tab |
| 5 | BOM editor | Multi-level tree, versions, alternates, consumption op mapping, compare versions |
| 6 | Routing editor | Operations table, work center picker, times, instructions upload |
| 7 | Production orders list | Filters by status/due/work center; bulk confirm/release |
| 8 | Production order detail | Header, operations progress, materials (required/reserved/issued), confirmations, timeline (events), genealogy, actions bar |
| 9 | Dispatch board | Per work center columns, drag to resequence, operator assignment |
| 10 | WIP view | Quantities between operations per line/work center, aging |
| 11 | Work centers & machines | Registry, hierarchy tree, specs, documents, meters |
| 12 | Machine detail | Current state, state timeline (Gantt strip), downtime list with reason editing, maintenance history |
| 13 | Downtime analysis | Pareto, filters, unclassified-downtime worklist |
| 14 | Stock overview | By item/location/lot, availability columns |
| 15 | Inventory transaction forms | Receipt, transfer, adjustment, scrap, count (scanner-friendly) |
| 16 | Lot detail & trace | Lot status, movements, forward/backward genealogy graph |
| 17 | Workers & skills matrix | Matrix view, certification expiry highlighting |
| 18 | Shifts & crews | Calendar of shift instances, crew assignment |
| 19 | Maintenance board | Kanban by MWO status, filters by priority/asset |
| 20 | MWO detail | Tasks, parts, labor, failure codes, verification |
| 21 | PM plans & PM calendar | Plan editor, upcoming generated MWOs, conflicts with planned production |
| 22 | Admin: users, roles, sites, reason codes, calendars, approval policies, custom fields, webhooks, imports, audit log | |

### Shop-floor terminal (PWA, touch-first)

| # | Screen |
|---|--------|
| T1 | Device setup (bind to site/work center) & badge/PIN login |
| T2 | Dispatch list for my work center (next jobs, status, priority, material readiness indicator) |
| T3 | Operation execution: big Start setup / Start run / Pause / Complete buttons, live timer, qty counters (+/−, keypad), scrap/rework with reason picker |
| T4 | Material scan & issue (scan lot label → qty → confirm) |
| T5 | Work instructions viewer (PDF/images/video) |
| T6 | Machine down / downtime reason prompt (hierarchical reason picker with icons) |
| T7 | Offline status and pending queue; sync conflicts for supervisor |

### Mobile (PWA)
- **Stores:** receive, put away, pick/issue, transfer, count, print label.
- **Technician:** my MWOs, checklist, parts issue (scan), time, failure codes, photos.

## 7.8 Implementation sequence (sprints of 2 weeks)

Assumes Phase 0 is complete. Sprints 1–5 = Phase 1, 6–12 = Phase 2, 13–16 = Phase 3A.

| Sprint | Backend | Frontend | Exit demo |
|--------|---------|----------|-----------|
| S1 | Repo, CI, kernel, Postgres + RLS, Keycloak integration | Monorepo, app shell, login | Logged-in empty shell, tenant-isolated |
| S2 | Command bus + middleware, audit, idempotency, outbox + relay | Design system basics, generated client | Reference command with audit and webhook |
| S3 | Org/site model, roles/permissions/scopes, config (UoM, reason codes, numbering, calendars) | Admin: users, roles, sites, reason codes | Admin configures a tenant |
| S4 | State machine lib, approval engine, notifications, jobs | Approval inbox, notifications | Approval flow on reference command |
| S5 | Documents, imports framework, SSE stream, shop-floor device sessions | Import wizard, terminal shell + badge login | **Phase 1 exit** |
| S6 | Items, templates, UoM conversions; work centers, machines | Item screens; machine registry | Master data import from partner files |
| S7 | BOM + explosion; routing; manufacturing definitions; machine state + downtime | BOM/routing editors; machine detail | Multi-level BOM explosion; manual state changes |
| S8 | Locations, lots, ledger + balances, receipts/transfers/adjustments; workers, skills, shifts | Stock screens, receipt form, skills matrix | Receive lot with label |
| S9 | Reservations, issues/returns, genealogy, trace; labor logs | Lot detail + trace graph | Trace on synthetic data |
| S10 | Production orders lifecycle, snapshot, availability check, release | Order list/detail | Release with reservations |
| S11 | Operations lifecycle, dispatch list, confirmations, backflush, output + genealogy | Dispatch board; terminal T2–T4 | **Scenario A** on terminal |
| S12 | Holds, completion/close, reversals, WIP read model, substitution request | Terminal T5–T7 (offline); WIP view | **Phase 2 exit**: Scenario A end-to-end |
| S13 | Maintenance requests, MWO lifecycle, failure codes, breakdown fast path | Maintenance board, MWO detail, terminal machine-down | Scenario B (part) |
| S14 | Spare parts on MWOs, procedures/checklists, PM plans + generator, planned stops | Technician mobile, PM calendar | **Scenario B** end-to-end |
| S15 | Dashboards read models, at-risk heuristic, cycle counts, approval points wiring | Dashboards, count screens | **Scenario C** end-to-end |
| S16 | Hardening: performance, pen-test fixes, backup/restore drill, migration tooling, docs | Polish, i18n, accessibility | **MVP acceptance** → pilot |

## 7.9 Testing strategy and acceptance criteria

### Testing
- Scenario tests (backend DSL) for A, B, C plus all guard failures (e.g. releasing with a shortage, issuing a quarantined lot, completing more than released, starting an operation on a machine in `MAINTENANCE` with block policy).
- Playwright E2E for A, B, C on web + terminal + mobile, including **offline replay** in A (network cut during op 20).
- Concurrency: 20 parallel issues of the same lot; duplicate confirmations with the same idempotency key.
- Load: 200 terminals + 30 back-office users per tenant, 10 tenants; p95 command < 300 ms; SSE fan-out < 2 s.
- Security: tenant isolation suite, role/scope matrix tests, external pen test.
- Pilot UAT at design partners with scripted scenarios, then 4 weeks of free use.

### Acceptance criteria (MVP "done")

1. Scenarios A, B and C run end-to-end on staging and at least one design partner with real master data.
2. Every state change in those scenarios appears in the audit log with actor, timestamps and (where applicable) approval chain, and as a schema-valid event delivered to a test webhook.
3. Ledger/balance reconciliation shows zero drift after the pilot's first 2 weeks.
4. Backward and forward trace for any output lot returns correct results in < 2 s.
5. 100% of downtime > threshold has a reason code (enforced) and machine state intervals have no gaps or overlaps.
6. Operators complete the common terminal tasks (start, report, complete, machine down) in ≤ 3 taps each after login; usability task success ≥ 90%.
7. No P1/P2 security findings open; backup restore verified; RPO/RTO targets met in a drill.
8. OpenAPI and AsyncAPI documentation published; every UI action is achievable via the public API.

## 7.10 Integration and deployment requirements (MVP)

- **Integrations:** CSV import/export for all master data and opening balances; webhooks for all events; inbound REST for production orders (ERP or scripts); email (SMTP/SES). No ERP connector yet; the first connector is chosen by design-partner need in Phase 3B/5.
- **Hardware:** Android or Windows tablets / touchscreen PCs with Chrome; USB/Bluetooth barcode scanners (keyboard wedge) or camera scanning; Zebra-compatible label printers (network ZPL) via a print relay in the browser or a small print agent.
- **Deployment:** managed Kubernetes (single region), managed Postgres (with PITR), S3, Keycloak (managed container), SMTP service; CI/CD with staging; feature flags per tenant; monitoring and alerting on SLOs; support runbooks.
