# Report 4 — Data Architecture

> **Microservices note ([Report 9](09-microservices-architecture.md) §9.6–9.7):** each module's schema below becomes a **separate database owned by one service**. Relationships that cross module boundaries in the ER diagrams are **UUID references validated against local reference projections**, not foreign keys. Rows in §4.5 that rely on one DB transaction across modules (confirmation + backflush) are implemented as sagas. Production orders gain a transient `RELEASING` state. Everything inside a single module (ledgers, constraints, state machines, events) is unchanged.

## 4.1 Data classification

| Class | Characteristics | Examples | Storage pattern |
|-------|----------------|----------|-----------------|
| **Configuration** | Tenant setup, rarely changes | UoM, calendars, reason codes, approval policies, numbering | Mutable, audited |
| **Master data** | Long-lived, versioned, referenced by transactions | Items, BOMs, routings, work centers, machines, workers, suppliers, locations | Mutable with **versioning/effectivity** where it drives execution (BOM, routing); audited diffs |
| **Transactional documents** | Have a lifecycle (state machine) | Production orders, MWOs, POs, NCRs, inspection lots, approval requests | Current-state row + `version` + state history table |
| **Operational ledgers (facts)** | Immutable, timestamped, append-only | Inventory transactions, operation confirmations, labor/machine time logs, machine state intervals, meter readings, inspection results | Insert-only; corrections by reversal; partitioned by time |
| **Events** | Notifications of facts | `ProductionOrderReleased` … | Outbox/event log |
| **Telemetry** | High-frequency process values | Spindle load, temperature, vibration | TimescaleDB, separate from OLTP |
| **Projections / read models** | Derived, rebuildable | Stock balances, WIP, KPI tables, dispatch lists | Rebuildable from ledgers/events |
| **Audit** | Who did what, when, why | Command audit records | Append-only, long retention |

**Data ownership rule:** each table is owned by exactly one module, and only that module writes to it.

## 4.2 Core domain model (cross-module overview)

```mermaid
erDiagram
  SITE ||--o{ AREA : contains
  AREA ||--o{ WORK_CENTER : contains
  WORK_CENTER ||--o{ MACHINE : "hosts"
  SITE ||--o{ WAREHOUSE : has
  WAREHOUSE ||--o{ LOCATION : has

  ITEM ||--o{ BOM : "made by"
  BOM ||--|{ BOM_LINE : has
  BOM_LINE }o--|| ITEM : "component"
  ITEM ||--o{ ROUTING : "made via"
  ROUTING ||--|{ ROUTING_OPERATION : has
  ROUTING_OPERATION }o--|| WORK_CENTER : "performed at"
  BOM_LINE }o--o| ROUTING_OPERATION : "consumed at"
  ITEM ||--o{ MANUFACTURING_DEFINITION : has
  MANUFACTURING_DEFINITION }o--|| BOM : uses
  MANUFACTURING_DEFINITION }o--|| ROUTING : uses

  DEMAND_LINE }o--o| PRODUCTION_ORDER : "pegged to"
  PRODUCTION_ORDER }o--|| MANUFACTURING_DEFINITION : "created from"
  PRODUCTION_ORDER ||--|{ ORDER_OPERATION : has
  PRODUCTION_ORDER ||--|{ ORDER_MATERIAL_LINE : has
  ORDER_OPERATION }o--|| WORK_CENTER : "dispatched to"
  ORDER_OPERATION }o--o| MACHINE : "runs on"
  ORDER_OPERATION ||--o{ OPERATION_CONFIRMATION : "reported by"
  ORDER_OPERATION ||--o{ TIME_LOG : "labor/machine time"
  TIME_LOG }o--o| WORKER : "by"
  ORDER_MATERIAL_LINE ||--o{ RESERVATION : "reserves"
  ORDER_MATERIAL_LINE ||--o{ INVENTORY_TRANSACTION : "issues"
  INVENTORY_TRANSACTION }o--o| LOT : "lot"
  INVENTORY_TRANSACTION }o--|| LOCATION : "at"
  LOT ||--o{ GENEALOGY_LINK : "parent/child"

  MACHINE ||--o{ MACHINE_STATE_INTERVAL : has
  MACHINE ||--o{ DOWNTIME_EVENT : has
  MACHINE ||--o{ MAINTENANCE_WORK_ORDER : "maintained by"
  MAINTENANCE_WORK_ORDER ||--o{ MWO_PART_LINE : uses
  MWO_PART_LINE }o--|| ITEM : "spare part"
  MAINTENANCE_WORK_ORDER ||--o{ TIME_LOG : "technician time"
  PM_PLAN ||--o{ MAINTENANCE_WORK_ORDER : generates

  INSPECTION_PLAN ||--o{ INSPECTION_LOT : instantiates
  INSPECTION_LOT }o--o| LOT : inspects
  INSPECTION_LOT }o--o| ORDER_OPERATION : "in-process"
  INSPECTION_LOT ||--o{ NON_CONFORMANCE : raises

  SUPPLIER ||--o{ PURCHASE_ORDER : receives
  PURCHASE_ORDER ||--|{ PO_LINE : has
  PO_LINE }o--|| ITEM : orders
  PO_LINE ||--o{ INVENTORY_TRANSACTION : "received as"

  WORKER ||--o{ WORKER_SKILL : has
  ROUTING_OPERATION }o--o{ SKILL : requires
```

## 4.3 Detailed schemas by module

### Product & Process Definition

```mermaid
erDiagram
  ITEM {
    uuid id PK
    uuid tenant_id
    string code UK "per tenant"
    string name
    enum item_type "raw|component|semi|finished|spare|consumable|packaging|tool"
    uuid base_uom_id FK
    enum tracking "none|lot|serial"
    enum procurement "make|buy|both"
    uuid template_id FK "nullable, variants"
    jsonb variant_attributes
    int shelf_life_days
    numeric standard_cost
    enum status "active|blocked|obsolete"
    jsonb attributes "custom fields"
    int version
  }
  BOM {
    uuid id PK
    uuid item_id FK
    string revision
    numeric base_quantity
    enum status "draft|approved|active|obsolete"
    date effective_from
    date effective_to
    bool is_phantom
  }
  BOM_LINE {
    uuid id PK
    uuid bom_id FK
    int line_no
    uuid component_item_id FK
    numeric qty_per
    uuid uom_id FK
    numeric scrap_factor_pct
    enum line_type "component|co_product|by_product"
    enum issue_method "manual|backflush"
    string consume_at_op_no "routing op sequence"
    jsonb alternates "substitute items + priority"
  }
  ROUTING {
    uuid id PK
    uuid item_id FK
    string revision
    enum status "draft|approved|active|obsolete"
  }
  ROUTING_OPERATION {
    uuid id PK
    uuid routing_id FK
    string op_no "10,20,30"
    string description
    uuid work_center_id FK "or group"
    numeric setup_time_min
    numeric run_time_per_unit_min
    numeric ideal_cycle_time_sec "for OEE"
    numeric queue_time_min
    numeric move_time_min
    bool is_reporting_point
    uuid work_instruction_doc_id FK
    uuid inspection_plan_id FK "nullable"
    jsonb required_capabilities
    jsonb predecessors "Phase 4: non-linear"
  }
  ITEM ||--o{ BOM : has
  BOM ||--|{ BOM_LINE : has
  ITEM ||--o{ ROUTING : has
  ROUTING ||--|{ ROUTING_OPERATION : has
```

**Extension points for process manufacturing (designed now, used later):** `line_type` co/by-products; `base_quantity` for scaling; UoM conversions per item (kg ↔ L via density); lot `attributes` (potency, grade); `ROUTING_OPERATION` can later map to an ISA-88 phase via a `phase_ref`. A future `RECIPE` aggregate can produce the same `ORDER_MATERIAL_LINE`/`ORDER_OPERATION` snapshots, so **execution does not change**.

### Production Execution

```mermaid
erDiagram
  PRODUCTION_ORDER {
    uuid id PK
    string number UK
    uuid site_id FK
    uuid item_id FK
    uuid manufacturing_definition_id FK
    uuid bom_id FK "snapshot source"
    uuid routing_id FK "snapshot source"
    enum order_type "standard|rework|prototype"
    numeric planned_qty
    numeric completed_good_qty
    numeric scrapped_qty
    uuid uom_id FK
    int priority "1-5"
    timestamptz due_at
    timestamptz planned_start_at
    timestamptz planned_end_at
    timestamptz actual_start_at
    timestamptz actual_end_at
    enum status
    enum hold_status "none|on_hold"
    uuid demand_line_id FK "MTO peg, nullable"
    uuid parent_order_id FK "multi-level"
    int version
  }
  ORDER_OPERATION {
    uuid id PK
    uuid production_order_id FK
    string op_no
    uuid work_center_id FK
    uuid machine_id FK "nullable"
    numeric planned_setup_min
    numeric planned_run_min
    timestamptz sched_start_at
    timestamptz sched_end_at
    numeric good_qty
    numeric scrap_qty
    numeric rework_qty
    enum status
    int dispatch_sequence
    int version
  }
  ORDER_MATERIAL_LINE {
    uuid id PK
    uuid production_order_id FK
    uuid item_id FK
    string consume_at_op_no
    numeric required_qty
    numeric reserved_qty
    numeric issued_qty
    enum issue_method
    uuid substituted_from_item_id FK "nullable"
  }
  OPERATION_CONFIRMATION {
    uuid id PK
    uuid order_operation_id FK
    numeric good_qty
    numeric scrap_qty
    numeric rework_qty
    uuid scrap_reason_id FK
    uuid worker_id FK
    uuid machine_id FK
    uuid output_lot_id FK "nullable"
    bool is_final
    timestamptz occurred_at
    timestamptz recorded_at
    enum source "terminal|api|edge|agent"
    uuid reverses_id FK "nullable"
  }
  TIME_LOG {
    uuid id PK
    enum activity_type "setup|run|pause|mwo|indirect"
    uuid order_operation_id FK "nullable"
    uuid mwo_id FK "nullable"
    uuid worker_id FK "nullable (machine-only)"
    uuid machine_id FK "nullable"
    timestamptz started_at
    timestamptz ended_at
    uuid pause_reason_id FK
  }
  PRODUCTION_ORDER ||--|{ ORDER_OPERATION : has
  PRODUCTION_ORDER ||--|{ ORDER_MATERIAL_LINE : has
  ORDER_OPERATION ||--o{ OPERATION_CONFIRMATION : has
  ORDER_OPERATION ||--o{ TIME_LOG : has
```

### Inventory & Materials

```mermaid
erDiagram
  LOCATION {
    uuid id PK
    uuid warehouse_id FK
    uuid parent_id FK
    string code
    enum location_type "storage|receiving|quarantine|wip|scrap|in_transit|shipping"
    uuid work_center_id FK "for wip type"
    bool is_nettable "counts in MRP availability"
  }
  LOT {
    uuid id PK
    uuid item_id FK
    string lot_number UK "per item"
    enum status "quarantine|available|blocked|rejected|expired|consumed"
    date manufactured_on
    date expires_on
    string supplier_lot
    uuid supplier_id FK
    jsonb attributes "heat no, potency, grade"
  }
  SERIAL_UNIT {
    uuid id PK
    uuid item_id FK
    string serial_number UK
    uuid lot_id FK
    enum status
    uuid current_location_id FK
  }
  INVENTORY_TRANSACTION {
    uuid id PK
    bigint seq "per tenant, gapless order"
    enum txn_type "receipt|issue|return|transfer_out|transfer_in|adjust|scrap|production_output|count_adjust|reversal"
    uuid item_id FK
    uuid lot_id FK
    uuid serial_unit_id FK
    uuid location_id FK
    numeric qty_delta "signed, base UoM"
    numeric unit_cost
    enum stock_status "available|quarantine|blocked"
    string source_doc_type "production_order|po|mwo|ncr|count"
    uuid source_doc_id
    uuid source_line_id
    uuid reverses_txn_id FK
    uuid command_id "idempotency + audit"
    timestamptz occurred_at
    timestamptz recorded_at
    uuid actor_id
  }
  STOCK_BALANCE {
    uuid item_id PK
    uuid location_id PK
    uuid lot_id PK
    enum stock_status PK
    numeric on_hand
    numeric reserved
    int version
  }
  RESERVATION {
    uuid id PK
    uuid item_id FK
    uuid lot_id FK "nullable"
    uuid location_id FK "nullable"
    numeric qty
    numeric fulfilled_qty
    string demand_doc_type
    uuid demand_doc_id
    uuid demand_line_id
    enum status "active|partially_fulfilled|fulfilled|released"
  }
  GENEALOGY_LINK {
    uuid id PK
    uuid parent_lot_id FK "consumed"
    uuid parent_serial_id FK
    uuid child_lot_id FK "produced"
    uuid child_serial_id FK
    numeric qty
    uuid production_order_id FK
    uuid order_operation_id FK
    uuid issue_txn_id FK
    uuid output_txn_id FK
  }
  LOT ||--o{ INVENTORY_TRANSACTION : moves
  LOCATION ||--o{ INVENTORY_TRANSACTION : at
  LOT ||--o{ GENEALOGY_LINK : "as parent"
  LOT ||--o{ GENEALOGY_LINK : "as child"
```

**Invariants:**

- `STOCK_BALANCE.on_hand = Σ qty_delta` over the ledger for the key. A nightly reconciliation job verifies this and alerts on drift.
- `on_hand ≥ 0` unless the location type or item policy allows negative stock (configurable for backflush timing).
- Issuing from a lot with status ≠ `available` is rejected (`LOT_NOT_AVAILABLE`).
- Serial-tracked item ⇒ qty per transaction = 1 per serial.

### Resources & Maintenance

```mermaid
erDiagram
  MACHINE {
    uuid id PK
    string code UK
    string name
    uuid category_id FK
    uuid site_id FK
    uuid area_id FK
    uuid work_center_id FK
    uuid parent_machine_id FK
    string manufacturer
    string model
    string serial_no
    enum criticality "A|B|C"
    enum lifecycle_status "commissioning|active|inactive|decommissioned"
    enum current_state "RUNNING|IDLE|SETUP|PLANNED_STOP|UNPLANNED_STOP|MAINTENANCE|OFFLINE"
    timestamptz state_since
    jsonb specifications
  }
  MACHINE_STATE_INTERVAL {
    uuid id PK
    uuid machine_id FK
    enum state
    uuid reason_code_id FK
    timestamptz started_at
    timestamptz ended_at "null = current"
    enum source "operator|edge|maintenance|system|agent"
    uuid order_operation_id FK
    uuid mwo_id FK
    uuid shift_instance_id FK
  }
  METER_READING {
    uuid id PK
    uuid meter_id FK
    numeric value
    timestamptz occurred_at
    enum source
  }
  MAINTENANCE_WORK_ORDER {
    uuid id PK
    string number UK
    enum mwo_type "breakdown|corrective|preventive|inspection|improvement"
    uuid machine_id FK
    uuid request_id FK
    uuid pm_plan_id FK
    int priority
    enum status
    bool requires_downtime
    timestamptz due_at
    timestamptz planned_start_at
    numeric planned_duration_min
    uuid problem_code_id FK
    uuid cause_code_id FK
    uuid remedy_code_id FK
    text completion_notes
    uuid verified_by
    int version
  }
  PM_PLAN {
    uuid id PK
    uuid machine_id FK
    uuid procedure_id FK
    enum trigger_type "calendar|meter|both"
    int interval_days
    numeric interval_meter
    enum schedule_mode "fixed|floating"
    timestamptz last_done_at
    numeric last_done_meter
    int lead_days
  }
  MACHINE ||--o{ MACHINE_STATE_INTERVAL : has
  MACHINE ||--o{ METER_READING : has
  MACHINE ||--o{ MAINTENANCE_WORK_ORDER : has
  PM_PLAN ||--o{ MAINTENANCE_WORK_ORDER : generates
```

**Machine state invariant:** for each machine, state intervals are **contiguous and non-overlapping** (exclusion constraint `EXCLUDE USING gist (machine_id WITH =, tstzrange(started_at, ended_at) WITH &&)`). Every second of a machine's life is classified, which makes OEE exact.

### Platform tables (selected)

| Table | Purpose |
|-------|---------|
| `tenant`, `enterprise`, `site`, `area` | Org/ISA-95 hierarchy |
| `principal` (`kind`: user, integration, agent, device), `role`, `permission`, `role_assignment(principal, role, scope)` | IAM |
| `approval_policy(point, condition_expr, approver_rule, sla, escalation)`, `approval_request(command_payload, status, …)`, `approval_decision` | Workflow |
| `state_transition_log(entity_type, entity_id, from, to, command_id, actor, at, reason)` | Uniform state history for every lifecycle entity |
| `audit_record(command_id, command_type, actor, on_behalf_of, payload, result, diff, at, client)` | Audit |
| `outbox_event` (= event log) | Events |
| `idempotency_record(key, principal, request_hash, response, expires_at)` | Idempotency |
| `reason_code(category, parent_id, code, label)` | Downtime/scrap/pause/hold/rework reasons |
| `external_ref(entity_type, entity_id, system, external_id)` | Integration mapping |
| `document`, `document_version`, `document_link` | Documents |
| `recommendation` (Phase 6, schema reserved from Phase 1) | Agent/rule-produced suggestions |

## 4.4 Key relationship rules (explained)

1. **Product → BOM → Production Order:** an order references the *versions* used and **copies** lines into `ORDER_MATERIAL_LINE` / `ORDER_OPERATION` at release. This snapshot guarantees that historical orders show exactly what was planned, which audits and ML training both rely on.
2. **Routing operation → Work center (not machine):** routings target capacity pools. The specific machine is chosen at dispatch or scheduling. This is the key degree of freedom for future optimisers.
3. **BOM line → consumption operation:** links material to *where* it is consumed. It enables operation-level backflush, partial releases and accurate WIP valuation.
4. **Order operation ↔ machine ↔ state intervals ↔ time logs:** gives the join that answers "which order was running when the machine stopped, and who was operating it". This is the core of OEE loss attribution and anomaly labelling.
5. **Inventory transaction → source document:** every movement says *why* it happened. Without this, traceability and cost collection are impossible.
6. **Genealogy link → issue & output transactions:** the trace is computed from immutable facts, not typed in.
7. **MWO → machine → state intervals:** maintenance time is visible as machine state `MAINTENANCE`, so maintenance and production share one timeline.
8. **Inspection lot → lot / operation:** quality results attach to the exact material and process step.
9. **PO line → receipt transactions:** supports partial deliveries and supplier performance (promised vs. actual date and qty).

## 4.5 Transaction integrity rules

| Scenario | Rule |
|----------|------|
| Confirmation with backflush | One DB transaction: insert confirmation → issue transactions (with balance locks) → genealogy links → update operation quantities → outbox events. Any failure rolls everything back |
| Concurrent issues of the same lot | `SELECT … FOR UPDATE` on the `STOCK_BALANCE` row(s) in deterministic key order (deadlock avoidance) |
| Two supervisors editing an order | Optimistic concurrency (`version`); the second gets `409 VERSION_CONFLICT` with the current state |
| Offline terminal replay | Idempotency key per confirmation, generated on the device (UUIDv7). The server also validates the order/operation state at replay; if invalid (e.g. order closed), the command goes to an **exception queue** for the supervisor rather than being silently dropped |
| Corrections | Reversal transactions referencing the original (`reverses_id`). Editing a posted fact is never allowed |
| Backdating | `occurred_at` may be earlier than `recorded_at` within a configurable window (e.g. 72 h). Beyond that, a supervisor approval is required. Closed periods (after order close or cost export) are locked |

## 4.6 Operational state models

**Common mechanics:** state machines are declared in code per aggregate (transition table + guard functions + side effects). Each transition is triggered by a named command, validated by guards, logged to `state_transition_log`, and emits an event. Generic `status` updates are impossible.

### Production Order

```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Confirmed: confirm (definition valid, qty>0)
  Confirmed --> Planned: plan / schedule (dates assigned)
  Confirmed --> Draft: reopen
  Planned --> Released: release (material check passed or override approved; policy approval)
  Released --> InProgress: first operation started (automatic)
  InProgress --> Completed: final op complete OR complete (short-close with reason)
  Completed --> Closed: close (costs settled, no open reservations)
  Released --> Planned: unrelease (no activity yet)
  Draft --> Cancelled
  Confirmed --> Cancelled
  Planned --> Cancelled
  Released --> Cancelled: cancel (no confirmations/issues)
  Completed --> InProgress: reopen (approval; before Closed)
  Closed --> [*]
  Cancelled --> [*]
```

`OnHold` is an **orthogonal flag** (`hold_status`) applicable in Released/InProgress. It blocks start and confirmation commands and carries a hold reason and owner. This avoids losing the underlying state.

**Guards (examples):** `release` requires an active BOM/routing snapshot, all work centers active, materials available or a substitution/shortage override approved, and the order not on hold. `complete` requires no operation `InProgress` and reconciles WIP: leftover WIP must be scrapped or returned. `close` requires no open reservations, all time logs closed, and costs calculated.

### Order Operation

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Ready: predecessor reported qty / order released (first op)
  Ready --> Setup: start_setup
  Ready --> Running: start_run (no setup)
  Setup --> Running: start_run
  Running --> Paused: pause(reason)
  Setup --> Paused: pause(reason)
  Paused --> Running: resume
  Running --> Completed: complete (qty reconciled)
  Ready --> Skipped: skip (approval, non-mandatory op)
  Completed --> Running: reopen (supervisor, before order Completed)
  Completed --> [*]
  Skipped --> [*]
```

Partial confirmations occur in `Running`/`Paused`. **Overlapping operations** (op 20 starts once op 10 reports a first partial qty) are supported by `Ready` being triggered by quantity availability, not only by predecessor completion.

### Maintenance Work Order

```mermaid
stateDiagram-v2
  [*] --> Requested
  Requested --> Approved: approve (policy; auto for breakdown on A-critical)
  Requested --> Rejected: reject(reason)
  Approved --> Scheduled: schedule (date, downtime window)
  Scheduled --> Assigned: assign (skill-valid technicians)
  Approved --> Assigned: assign (urgent path)
  Assigned --> InProgress: start (machine → MAINTENANCE if requires_downtime)
  InProgress --> OnHold: hold (waiting parts / access / vendor)
  OnHold --> InProgress: resume
  InProgress --> Completed: complete (failure codes, checklist done, time logged)
  Completed --> InProgress: verification failed
  Completed --> Verified: verify (requester/supervisor)
  Verified --> Closed: close (costs rolled up)
  Requested --> Cancelled
  Approved --> Cancelled
  Scheduled --> Cancelled
  Rejected --> [*]
  Closed --> [*]
  Cancelled --> [*]
```

### Machine operational state

```mermaid
stateDiagram-v2
  [*] --> OFFLINE
  OFFLINE --> IDLE: online / commissioned
  IDLE --> SETUP: operation setup started
  SETUP --> RUNNING: run started
  IDLE --> RUNNING
  RUNNING --> IDLE: operation paused/completed
  RUNNING --> UNPLANNED_STOP: breakdown / micro-stop (edge) / operator stop
  IDLE --> UNPLANNED_STOP
  UNPLANNED_STOP --> MAINTENANCE: MWO started
  UNPLANNED_STOP --> IDLE: restarted (reason required if > threshold)
  MAINTENANCE --> IDLE: MWO completed
  IDLE --> PLANNED_STOP: break / no demand / planned PM window
  PLANNED_STOP --> IDLE
  PLANNED_STOP --> MAINTENANCE
```

Machine-state transitions are **permissive** (reality wins: if the edge says it is running, it is running). They are therefore recorded rather than rejected. Inconsistencies, such as RUNNING with no active operation, raise an `UnattributedRunDetected` exception for the supervisor.

### Other lifecycles

| Entity | States |
|--------|--------|
| **Lot** | `quarantine → available ⇄ blocked`; `quarantine → rejected`; `available → expired` (scheduled job); `available → consumed` (qty = 0, derived) |
| **Reservation** | `active → partially_fulfilled → fulfilled`; `active/partially_fulfilled → released` |
| **Maintenance Request** | `open → converted (MWO) | rejected | duplicate` |
| **Inspection Lot** | `created → in_progress → passed | failed | conditionally_accepted`; `failed → (NCR raised)` |
| **NCR** | `open → under_review → dispositioned → implemented → closed`; `cancelled` |
| **CAPA** | `initiated → root_cause → action_planned → implementing → effectiveness_check → closed` (loop back from effectiveness_check if ineffective) |
| **Purchase Requisition** | `draft → submitted → approved | rejected → converted (PO) | cancelled` |
| **Purchase Order** | `draft → pending_approval → approved → sent → partially_received → received → closed`; `cancelled` (before receipt) |
| **BOM / Routing** | `draft → approved → active → obsolete` |
| **Approval Request** | `pending → approved | rejected | expired | withdrawn`; `pending → escalated → …` |
| **Schedule** | `draft → published → superseded` |
| **Recommendation** (Phase 6) | `proposed → accepted | rejected | expired`; `accepted → executed | execution_failed` |

## 4.7 Event recording

- **Every committed command** produces: (1) a `state_transition_log` row when the state changed, (2) one or more domain events in the outbox, and (3) an `audit_record`.
- Events carry **IDs plus essential payload** (enough for most consumers to avoid a callback), never full aggregates.

## 4.8 Event schemas

### Envelope (CloudEvents 1.0 + extensions)

```json
{
  "specversion": "1.0",
  "id": "01933f7e-8a2c-7d41-b6a3-5c9f0e2d4a11",
  "source": "mom://tenant/7f3c.../site/plant-01/production",
  "type": "mom.production.operation.completed.v1",
  "subject": "order-operation/01933f6a-...",
  "time": "2026-12-01T09:42:17.381Z",
  "datacontenttype": "application/json",
  "tenantid": "7f3c...",
  "siteid": "plant-01",
  "correlationid": "01933f70-...",
  "causationid": "cmd-01933f7e-...",
  "actor": { "type": "user", "id": "u-123", "onbehalfof": null },
  "aggregatetype": "ProductionOrder",
  "aggregateid": "01933f60-...",
  "aggregateversion": 14,
  "data": {
    "production_order_id": "01933f60-...",
    "production_order_number": "MO-2026-004211",
    "operation_id": "01933f6a-...",
    "op_no": "30",
    "work_center_id": "wc-bend-01",
    "machine_id": "m-pb-03",
    "item_id": "itm-bracket-a",
    "good_qty": 120,
    "scrap_qty": 3,
    "rework_qty": 0,
    "uom": "EA",
    "actual_setup_min": 22.5,
    "actual_run_min": 184.0,
    "started_at": "2026-12-01T06:10:02Z",
    "completed_at": "2026-12-01T09:42:11Z"
  }
}
```

### Event catalog (v1)

| Domain | Event types (`mom.<domain>.<entity>.<event>.v1`) |
|--------|-----------------------------------------------|
| Product definition | `item.created/updated`, `bom.activated`, `routing.activated`, `engineering_change.approved` |
| Production | `production_order.created/confirmed/planned/released/started/held/resumed/completed/closed/cancelled`, `operation.ready/started/paused/resumed/completed`, `operation.confirmation_recorded`, `operation.confirmation_reversed`, `production_order.at_risk` |
| Inventory | `goods.received`, `material.issued`, `material.returned`, `production.output_received`, `stock.adjusted`, `stock.transferred`, `lot.status_changed`, `reservation.created/released`, `inventory.below_threshold`, `material.shortage_detected` |
| Resources | `machine.status_changed`, `machine.breakdown_reported`, `downtime.started/ended/reason_assigned`, `meter.reading_recorded`, `machine.unattributed_run_detected` |
| Workforce | `worker.clocked_on/off`, `worker.assigned`, `certification.expiring`, `shift.started/ended` |
| Maintenance | `maintenance_request.created`, `mwo.created/approved/scheduled/assigned/started/held/completed/verified/closed`, `pm.due` |
| Quality | `inspection.created`, `inspection.passed/failed`, `ncr.opened/dispositioned/closed`, `capa.opened/closed` |
| Procurement | `requisition.created/approved`, `purchase_order.approved/sent/received/cancelled`, `delivery.late` |
| Planning | `mrp.run_completed`, `planned_order.created`, `schedule.published`, `schedule.changed` |
| Platform | `approval.requested/approved/rejected/escalated/expired`, `recommendation.created/accepted/rejected` (Phase 6) |

**Detection events** (`inventory.below_threshold`, `material.shortage_detected`, `production_order.at_risk`, `delivery.late`, `pm.due`) are produced by **deterministic rule jobs** in Layer 1. Layer 2 may later produce *predictive* equivalents (e.g. `prediction.machine_failure_risk`) through the recommendation API.

## 4.9 Data lifecycle and retention

| Data | Hot (OLTP) | Warm | Archive |
|------|-----------|------|---------|
| Master data | Always | — | Obsolete records kept (never hard-deleted while referenced) |
| Open transactional docs | Always | — | — |
| Closed orders, MWOs, POs | 24 months | Read replica / analytical store | Object storage (Parquet), 7–10 years (configurable for regulated industries) |
| Ledgers | 24 months (monthly partitions) | Analytical store | Parquet, ≥ 10 years for traceability |
| Event log | 24 months | — | Parquet, indefinitely (AI training) |
| Telemetry raw | 30–90 days | Downsampled (1 min) 2 years | Parquet on demand |
| Audit | 7 years min | — | Immutable storage (object lock) |

- **Deletion:** soft-delete only for master data (`status=obsolete`). GDPR erasure of worker PII is done by **pseudonymisation** (records keep a worker ID, personal fields are erased), which preserves operational history.
- **Analytics path (Phase 4+):** Postgres → CDC (Debezium) or nightly export → object storage (Parquet/Iceberg) → DuckDB/ClickHouse for analytics and ML feature engineering. Read models in Postgres serve the operational dashboards.
