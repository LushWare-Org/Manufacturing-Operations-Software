# Module C — Machine & Asset Management: Plan, Design and Implementation Report

> Scope: machine registration, equipment specifications, physical locations, capabilities,
> operational status, utilization, availability, operating hours and meters, sensor
> registration and telemetry ingestion, and a unified equipment history. Built on Module A
> (Platform Core) and integrated with Module B (Production Management). No maintenance
> planning or execution, scheduling optimisation, predictive maintenance, ML or AI agents.
>
> Status: see Report 8 (§9) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing project audit
2. Report 2 — Functional specification
3. Report 3 — PostgreSQL database design
4. Report 4 — Business logic
5. Report 5 — Backend and API design
6. Report 6 — Frontend plan
7. Report 7 — Integration design
8. Implementation sequence and testing strategy
9. Report 8 — Implementation and testing report

---

## 1. Report 1 — Existing project audit

### 1.1 What exists and what it means for Module C

| Area | What exists | Consequence for Module C |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling, nothing new |
| Services | `organization` (Platform Core), `product-definition`, `resources` (lines, work centers, workstations), `production`; NestJS on Fastify, hexagonal layout | docs/09 §9.3 assigns **machines, capabilities, machine state intervals, downtime and meters to resources-service**, and Module B §3.1 reserved it for this module. Module C **extends resources-service** (schema `resources`); no new service |
| Shared kit | Command bus (Zod → permission → idempotency → handler → outbox + state snapshot + transition log + audit in one transaction), plant-scoped RLS (`app.site_ids`), reference projections, inbox consumers, problem+json, keyset pagination, forward-only TS migrations, drift check, test helpers | Reused as-is. Every user mutation is a command |
| Tenancy | `tenant_id` (= organization) and `site_id` (= plant) everywhere, `tenant_isolation` + restrictive `site_scope` RLS, composite foreign keys `(tenant_id, site_id, id)` | Same. The prompt's `organization_id` / `plant_id` are `tenant_id` / `site_id` (Module A §1.4 naming decision) |
| Platform Core data | plants (`site.state` topic, already projected into `resources.site_ref`), departments (`department.state` topic, not yet projected here), documents with `entity_type`/`entity_id` links and Supabase Storage, audit, notifications, permission catalog with org- and plant-scoped grants | **Machine documents and photographs are organization documents** with `entity_type = 'machine'`: no `machine_documents` table. Departments are projected (`department_ref`). New permission codes are added by organization migration `0004` |
| Production data | `resources.workstation` (place where work is done, *not* a machine; lifecycle status + availability), work orders in production carry `workstation_id`; production publishes `mom.production.work_order.*` events | Machines relate to workstations through an assignment table. Production keeps ownership of execution |
| Units of measure | Only codes on items; no UoM catalog | No units table. Engineering units are codes; telemetry unit normalisation uses a small built-in conversion table (§4.9) |
| Manufacturer / supplier master | None (procurement not built) | `machine_manufacturer` is created here (org-level, also used by sensors); procurement can later link suppliers to it |
| Status history pattern | Kit `state_transition_log` for lifecycle transitions | Used for machine/sensor lifecycle. Operational status needs **time intervals** (utilization), so it gets its own interval table (§3.5) |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `LifecycleActions`, `QueryState`, `StatusBadge`, `HistoryTable`, pickers | Machine screens follow the same components, code-split like the production screens |
| Runtime | Docker: Postgres 16 (:5433), Redpanda (:19092), full app stack | Integration tests run against the real database |

### 1.2 Missing capabilities (built by this module)

Machine registry and catalogs (categories, manufacturers, downtime reasons, capability and
specification definitions); hierarchical physical locations; specification and capability
revisions; operational status intervals and corrections; utilization calculation; availability
periods and reservations; meters and readings with reset/replacement; sensors, integrations
(API keys), telemetry ingestion, partitioned reading storage, hourly roll-ups, thresholds and
violations, connectivity tracking; unified equipment event timeline; machine state topic for
other services; production work-order event consumer.

### 1.3 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| `organization_id`, `plant_id`, plural table names | `tenant_id`, `site_id`, singular names | Keep the project conventions |
| `machine_documents` | Organization documents with entity links | Reuse; the machine page lists/uploads documents with `entity_type='machine'` |
| `machine_status_history` **and** `machine_operating_intervals` | Two tables would hold the same facts twice | **One table `machine_state_interval`**: contiguous, non-overlapping intervals (database exclusion constraint). Status history = the intervals in order; utilization = sums over them. `machine.operational_status` is a cached copy of the open interval, written in the same transaction |
| `sensor_measurement_definitions` table | Unit conversion needs code anyway; a per-tenant table would need seeding into every organization | **Built-in measurement catalog in `@mom/contracts`** (type → canonical unit + accepted units). Sensors of type `other` declare their own unit |
| Separate `machine_specification_history` | Effective-dated rows already are the history | **Revision rows**: a change closes the current row (`effective_to`) and inserts a new one. No separate history table |
| Machine reservations | Scheduling will be owned by Production Planning | resources stores **availability periods** (including `reserved`) as the machine's calendar, with `source_type` + `source_reference`. Planning creates/cancels them through the API; it owns *why*, resources owns *when the machine is blocked* |
| `machine_utilization_summaries` | Interval volume is small (≈ 10–100 changes per machine per day) | **Not created**: utilization is computed from intervals on demand (indexed). Add a daily summary only when reporting windows exceed ~1 M intervals |
| Machine plant transfer | Children reference `(tenant_id, site_id, machine_id)` | **The plant of a machine is fixed.** Moving between plants is a documented future command (register the asset in the new plant, or a transfer command that re-keys children) |
| Production "which machine was used" | Production owns execution records | **Production stays authoritative** (future `machine_id` on work orders, validated against a `machine_ref` fed by `machine.state`). resources *derives* usage into the machine timeline from work-order events and the workstation→machine assignment |
| External time-series database (TimescaleDB, docs/09 phase 5) | Supabase Postgres today | **Not now.** Monthly range partitions + BRIN + hourly roll-ups in the same database; §3.9 states when to move |

### 1.4 Dependencies

Platform Core: identity, memberships, permissions, plants and departments (state topics),
documents. Production Management: workstations, work centers and lines (same service) and
work-order events (consumed). Kafka is needed at runtime for the projections and the production
consumer; tests feed handlers directly.

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability | Main entities |
|---|---|---|
| C1 | Machine registration | `machine`, `machine_category`, `machine_manufacturer`, documents |
| C2 | Equipment specifications | `machine_specification_definition`, `machine_specification` |
| C3 | Location management | `asset_location`, `machine_location_history`, `machine_workstation_assignment` |
| C4 | Capabilities | `capability_definition`, `machine_capability`, `machine_capability_limit` |
| C5 | Operating status | `machine.operational_status`, `machine_state_interval`, `machine_downtime_reason` |
| C6 | Utilization | computed from `machine_state_interval` |
| C7 | Availability | `machine_availability_period` |
| C8 | Operating hours | `machine_meter`, `machine_meter_reading` (+ running hours computed from intervals) |
| C9 | Sensor integration | `sensor`, `sensor_integration`, `machine_sensor_reading` (partitioned), `machine_sensor_reading_hourly`, `sensor_threshold`, `sensor_threshold_violation`, `sensor_connectivity_event` |
| C10 | Equipment history | `machine_event` (unified timeline) + the domain tables above |

### 2.2 Actors

| Actor | Typical role | Does |
|---|---|---|
| Maintenance / reliability engineer | Factory Manager or custom | Registers machines, specifications, capabilities, meters, sensors, thresholds |
| Plant / production manager | Factory Manager | Dashboards, utilization, availability, lifecycle decisions |
| Supervisor | Supervisor | Status changes and corrections, downtime reasons, reservations, meter readings, external events |
| Operator | Employee | Sets machine status (running / waiting / fault), records meter readings |
| Integration (gateway, SCADA bridge) | API key of a `sensor_integration` | Pushes telemetry for its plant's bound sensors only |
| Viewer | Read-Only | Everything visible, nothing changeable |

### 2.3 Workflows

**W1 — Register and commission.** Choose plant → code (unique per organization), name, category,
manufacturer/model/serial (serial unique per manufacturer), asset number, ownership, dates,
criticality, optional parent machine, physical location, work center, line, department →
machine is `registered`, operational status `offline` → add specifications, capabilities, meters,
documents/photos → *start commissioning* → *activate* (status becomes `idle`) → assign to
workstation(s).

**W2 — Relocate.** Choose a new location of the same plant + reason (+ effective time) → current
location history row closed, new row opened, machine record updated, `relocated` event, timeline
entry. Workstation assignment is changed separately (functional vs physical).

**W3 — Status.** Operator/supervisor picks a status (+ reason code for downtime) → open interval
closed, new interval opened. Sensors (running-state signal) and production work-order events
change status automatically for machines in `automatic` / `production` status mode, subject to the
precedence rules of §4.4. Supervisors assign reasons to past downtime and reclassify wrong
intervals (corrections are flagged and audited).

**W4 — Availability.** Planner/maintenance blocks windows (planned maintenance, unavailable,
restricted) or reserves the machine for a production reference → overlap of exclusive periods
refused by the database → availability view shows free windows and conflicts; downtime during a
reservation marks it *at risk* and is announced in the downtime event.

**W5 — Meters.** Define meters (running hours, cycles…) → manual or sensor readings (monotonic,
rate-checked) → reset or replacement keeps a continuous lifetime value → corrections of the latest
reading are preserved, never overwritten.

**W6 — Telemetry.** Register an integration (API key shown once) → register sensors (bound to the
integration, external id = tag) and install them on machines → gateway posts batches → readings
validated, normalised, deduplicated and stored; latest values, thresholds and connectivity updated.
A maintenance job marks silent sensors stale, rolls up hourly aggregates and manages partitions.

**W7 — History.** Machine page → History tab shows one timeline of registration, lifecycle,
relocations, assignments, specification/capability revisions, status/downtime, meter readings,
sensor installation/connectivity/threshold events, production usage and maintenance events
recorded by integrations.

### 2.4 Permission catalog (added to `organization.permission` by migration `0004`)

`site` = can be granted for one plant. Permission codes have three segments
(`module.resource.action`), as the catalog requires.

| Code | Scope | Admin | Factory Mgr | Dept Mgr | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|
| resources.machine.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.machine.create | site | ✓ | ✓ | | | | |
| resources.machine.update (details, assignments, meters) | site | ✓ | ✓ | | | | |
| resources.machine.lifecycle | site | ✓ | ✓ | | | | |
| resources.machine.relocate | site | ✓ | ✓ | | ✓ | | |
| resources.machine.set_status | site | ✓ | ✓ | | ✓ | ✓ | |
| resources.machine.correct_status | site | ✓ | ✓ | | ✓ | | |
| resources.machine.schedule (availability, reservations) | site | ✓ | ✓ | | ✓ | | |
| resources.machine.record_reading | site | ✓ | ✓ | | ✓ | ✓ | |
| resources.machine.correct_reading (reset, replace, correct) | site | ✓ | ✓ | | ✓ | | |
| resources.machine.record_event (external history events) | site | ✓ | ✓ | | ✓ | | |
| resources.machine_spec.manage | site | ✓ | ✓ | | | | |
| resources.machine_capability.manage | site | ✓ | ✓ | | | | |
| resources.asset_location.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.asset_location.manage | site | ✓ | ✓ | | | | |
| resources.machine_catalog.manage | org | ✓ | ✓ | | | | |
| resources.sensor.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.sensor.manage (register, install, thresholds) | site | ✓ | ✓ | | | | |
| resources.telemetry.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| resources.integration.manage | site | ✓ | ✓ | | | | |
| resources.telemetry.ingest | site | — | — | — | — | — | — |

Owner holds all permissions. `resources.telemetry.ingest` is held only by integration
principals built from an API key (§5.5); no human role is granted it. Catalog reads (categories,
reasons, definitions) require `resources.machine.read` in any plant.

---

## 3. Report 3 — PostgreSQL database design

Conventions (unchanged): UUIDv7 ids from the application, `timestamptz`, `numeric(18,6)` for
measurements, meter values and limits (no floating point anywhere), `varchar + CHECK` for
controlled values, `version` for optimistic locking on aggregates, `created_by`/`updated_by`,
`pk_/uq_/fk_/ix_/ck_/ex_` prefixes, no `ON DELETE CASCADE`, JSONB only for genuinely free-form
metadata (`machine_event.details`, `capability configuration`). Every table carries `tenant_id`
(tenant RLS) and every plant-owned table `site_id` (restrictive `site_scope` RLS). New extension:
`btree_gist` (exclusion constraints on `uuid` + `tstzrange`; available on Supabase).

### 3.1 ER overview

```mermaid
erDiagram
  SITE_REF ||--o{ ASSET_LOCATION : contains
  ASSET_LOCATION |o--o{ ASSET_LOCATION : parent
  SITE_REF ||--o{ MACHINE : "registered in"
  MACHINE_CATEGORY ||--o{ MACHINE : classifies
  MACHINE_MANUFACTURER |o--o{ MACHINE : makes
  ASSET_LOCATION |o--o{ MACHINE : "physically at"
  WORK_CENTER |o--o{ MACHINE : "functional home"
  PRODUCTION_LINE |o--o{ MACHINE : "functional line"
  DEPARTMENT_REF |o--o{ MACHINE : "responsible"
  MACHINE |o--o{ MACHINE : "parent asset"
  MACHINE ||--o{ MACHINE_LOCATION_HISTORY : moved
  MACHINE ||--o{ MACHINE_WORKSTATION_ASSIGNMENT : "assigned to"
  WORKSTATION ||--o{ MACHINE_WORKSTATION_ASSIGNMENT : hosts
  MACHINE ||--o{ MACHINE_SPECIFICATION : "specified by"
  MACHINE_SPECIFICATION_DEFINITION |o--o{ MACHINE_SPECIFICATION : template
  MACHINE ||--o{ MACHINE_CAPABILITY : "can do"
  CAPABILITY_DEFINITION ||--o{ MACHINE_CAPABILITY : "kind of"
  MACHINE_CAPABILITY ||--o{ MACHINE_CAPABILITY_LIMIT : "limited by"
  MACHINE ||--o{ MACHINE_STATE_INTERVAL : "status over time"
  MACHINE_DOWNTIME_REASON |o--o{ MACHINE_STATE_INTERVAL : explains
  MACHINE ||--o{ MACHINE_AVAILABILITY_PERIOD : calendar
  MACHINE ||--o{ MACHINE_METER : has
  MACHINE_METER ||--o{ MACHINE_METER_READING : readings
  SENSOR_INTEGRATION |o--o{ SENSOR : feeds
  MACHINE |o--o{ SENSOR : "installed on"
  SENSOR ||--o{ MACHINE_SENSOR_READING : "measures (partitioned)"
  SENSOR ||--o{ MACHINE_SENSOR_READING_HOURLY : "rolled up"
  SENSOR ||--o{ SENSOR_THRESHOLD : limits
  SENSOR_THRESHOLD ||--o{ SENSOR_THRESHOLD_VIOLATION : violated
  SENSOR ||--o{ SENSOR_CONNECTIVITY_EVENT : connectivity
  MACHINE ||--o{ MACHINE_EVENT : timeline
```

### 3.2 Catalogs (organization-level master data)

| Table | Columns | Constraints |
|---|---|---|
| `machine_category` | id, tenant_id, code, name, description, status (`active,inactive`), version, audit | `uq (tenant_id, code)`, `uq (tenant_id, id)`, code pattern |
| `machine_manufacturer` | id, tenant_id, code, name, description, website, country_code, status, version, audit | same |
| `machine_downtime_reason` | id, tenant_id, code, name, description, reason_category (`planned, unplanned, maintenance, external, quality, other`), status, version, audit | same |
| `capability_definition` | id, tenant_id, code, name, description, capability_type (`process, material, dimension, weight, precision, speed, power, other`), status, version, audit | same |
| `machine_specification_definition` | id, tenant_id, category_id null, code, name, description, value_kind (`numeric, text, boolean`), unit, is_critical, sort_order, status, version, audit | same; FK `(tenant_id, category_id) → machine_category` |
| `department_ref` | projection of organization departments (id, tenant_id, site_id null, code, name, status, version, synced_at) | `uq (tenant_id, id)` |

Categories are configurable per organization; the UI offers the prompt's list (CNC, lathe, …) as
suggestions only — nothing is hard-coded.

### 3.3 Locations and machine registry

| Table | Columns | Constraints |
|---|---|---|
| `asset_location` | id, tenant_id, site_id, parent_location_id null, code, name, location_type (`building, floor, area, zone, line_area, cell, room, yard, other`), description, status, version, audit | `uq (tenant_id, site_id, code)`, `uq (tenant_id, site_id, id)`, FK `(tenant_id, site_id) → site_ref`, **FK `(tenant_id, site_id, parent_location_id) → asset_location`** (parent in the same plant), `ck parent ≠ id`, **trigger `trg_asset_location_no_cycle`** (walks ancestors on insert/parent change; rejects cycles) |
| `machine` | id, tenant_id, site_id, machine_code, asset_number, name, description, category_id, manufacturer_id, model, serial_number, year_built, ownership_type (`owned, leased, rented, customer_owned, other`), owner_name, purchase_date, installation_date, commissioning_date, warranty_start_date, warranty_end_date, criticality (`A,B,C`), parent_machine_id, location_id, work_center_id, production_line_id, department_id, lifecycle_status (`registered, commissioning, active, temporarily_decommissioned, retired, disposed`), operational_status (13 values, §4.4), status_since, status_source, status_reason_code_id, status_reason, status_mode (`manual, automatic, production`), notes, version, audit | `uq (tenant_id, machine_code)`, `uq (tenant_id, site_id, id)`, partial `uq (tenant_id, asset_number)`, partial **`uq (tenant_id, manufacturer_id, serial_number)`**, composite FKs: category, manufacturer, department (tenant); location, work center, line, parent machine, site (tenant + **same plant**); `ck warranty_end ≥ warranty_start`, `ck parent ≠ id`, code pattern |
| `machine_location_history` | id, tenant_id, site_id, machine_id, from_location_id, to_location_id, effective_from, effective_to, reason, moved_by, created_at | FKs `(tenant_id, site_id, machine_id)`, locations same plant; **partial unique (machine_id) WHERE effective_to IS NULL** (one current row); `ck effective_to > effective_from`; app role: SELECT, INSERT, UPDATE(effective_to) only |
| `machine_workstation_assignment` | id, tenant_id, site_id, machine_id, workstation_id, assignment_type (`primary, secondary, alternative`), effective_from, effective_to, reason, created_by, ended_by, created_at | FKs `(tenant_id, site_id, machine_id) → machine`, **`(tenant_id, site_id, workstation_id) → workstation`** (new `uq_workstation_tenant_site_id`); partial uniques (active): `(machine_id, workstation_id)`, `(workstation_id) WHERE primary`, `(machine_id) WHERE primary`; app role: SELECT, INSERT, UPDATE(effective_to, ended_by) |

Physical location (`location_id`, history) and functional assignment (work center, line,
workstations) are separate columns, separate commands and separate events.

### 3.4 Specifications and capabilities

| Table | Columns | Constraints |
|---|---|---|
| `machine_specification` | id, tenant_id, site_id, machine_id, definition_id null, code, name, value_kind, numeric_value, text_value, boolean_value, unit, minimum_value, maximum_value, source (`manufacturer_rated, nameplate, measured, engineering, other`), is_critical, effective_from, effective_to, supersedes_id, change_reason, created_by, created_at | FK machine (same plant), FK definition; **partial unique `(machine_id, code, source) WHERE effective_to IS NULL`**; `ck` value matches kind (exactly one value column); `ck min ≤ max`; append-only + UPDATE(effective_to) |
| `machine_capability` | id, tenant_id, site_id, machine_id, capability_definition_id, notes, configuration jsonb, effective_from, effective_to, supersedes_id, change_reason, created_by, created_at | partial unique `(machine_id, capability_definition_id) WHERE effective_to IS NULL`; append-only + UPDATE(effective_to) |
| `machine_capability_limit` | id, tenant_id, site_id, capability_id, parameter_code, parameter_name, limit_kind (`range, set`), minimum_value, maximum_value, unit, allowed_values text[] | FK `(tenant_id, site_id, capability_id)`; `uq (capability_id, parameter_code)`; `ck` range needs min or max, set needs values; insert-only (a change = a new capability revision) |

Static specifications (rated/nameplate/engineering) and *measured* specification values are
distinguished by `source`; live sensor values never go into specifications.

### 3.5 Operational status and downtime

| Table | Columns | Constraints |
|---|---|---|
| `machine_state_interval` | id, tenant_id, site_id, machine_id, status, started_at, ended_at (null = open), reason_code_id, reason, source_type (`manual, sensor, integration, production, maintenance, system`), source_reference, recorded_by, original_status, corrected_at, corrected_by, created_at | FK machine (same plant), FK reason; **`EXCLUDE USING gist (machine_id WITH =, tstzrange(started_at, ended_at) WITH &&)`** (no overlaps), **partial unique (machine_id) WHERE ended_at IS NULL** (exactly one open interval), `ck ended_at > started_at`, status check; app role: SELECT, INSERT, UPDATE(ended_at, reason_code_id, reason, status, original_status, corrected_at, corrected_by) |

`machine.operational_status/status_since/status_source/status_reason*` is the **cache of the open
interval**, written in the same transaction under the machine row lock; it never changes any other
way (only the status command path writes it). Contiguity: a new interval starts exactly where the
previous one ends.

### 3.6 Availability

| Table | Columns | Constraints |
|---|---|---|
| `machine_availability_period` | id, tenant_id, site_id, machine_id, availability_type (`reserved, planned_maintenance, unavailable, restricted`), start_at, end_at, reason, source_type (`manual, planning, production, maintenance, system`), source_reference, status (`active, cancelled`), cancelled_reason, version, audit | FK machine (same plant), `ck end_at > start_at`, **`EXCLUDE USING gist (machine_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE (status = 'active' AND availability_type <> 'restricted')`** — exclusive periods never overlap; `restricted` (usable with limitations) may overlap |

### 3.7 Meters

| Table | Columns | Constraints |
|---|---|---|
| `machine_meter` | id, tenant_id, site_id, machine_id, code, name, meter_type (`running_hours, engine_hours, spindle_hours, operating_cycles, production_cycles, start_stop_count, energy, distance, other`), unit, source (`manual, sensor`), sensor_id null, max_rate_per_hour null, lifetime_offset, current_value, current_lifetime_value, current_reading_at, status (`active, inactive`), version, audit | `uq (machine_id, code)`, FK machine, FK sensor (same plant), `ck lifetime_offset ≥ 0` |
| `machine_meter_reading` | id, tenant_id, site_id, machine_id, meter_id, reading_type (`reading, reset, replacement, correction`), value, lifetime_value, delta, recorded_at, source_type, source_reference, is_abnormal, abnormal_reason, corrects_reading_id, corrected_by_reading_id, reason, recorded_by, created_at | FK meter `(tenant_id, site_id, meter_id)`, `ck value ≥ 0`, `uq corrects_reading_id`; append-only + UPDATE(corrected_by_reading_id); index `(meter_id, recorded_at)` |

### 3.8 Sensors and telemetry

| Table | Columns | Constraints |
|---|---|---|
| `sensor_integration` | id, tenant_id, site_id, code, name, integration_type (`mqtt_bridge, opc_ua_gateway, scada, plc_gateway, rest, iot_platform, edge_device, other`), key_hash (sha256 hex), key_hint, status (`active, revoked`), last_used_at, version, audit | `uq (tenant_id, code)`; the secret is never stored |
| `sensor` | id, tenant_id, site_id, machine_id null, integration_id null, sensor_code, external_id, name, sensor_type (`physical, virtual, plc_tag, gateway_channel`), measurement_type, unit, manufacturer_id, model, serial_number, installation_date, installed_at, sampling_interval_seconds, stale_after_seconds, status (`active, inactive, retired`), connectivity (`unknown, online, stale`), health_status (`unknown, ok, degraded, faulty`), last_seen_at, last_recorded_at, last_numeric_value, last_text_value, last_quality, version, audit | `uq (tenant_id, sensor_code)`, partial `uq (integration_id, external_id)`, FKs machine/integration **same plant** |
| `machine_sensor_reading` | **partitioned by month on `recorded_at`**: tenant_id, site_id, sensor_id, machine_id, measurement_type, numeric_value numeric(18,6), text_value, unit, quality (`good, uncertain, bad`), recorded_at, received_at, integration_id, source_reference | **PK (sensor_id, recorded_at)** = dedupe key; FK sensor (same plant); BRIN on recorded_at; btree `(machine_id, recorded_at)`; append-only (no UPDATE/DELETE grant); default partition as a safety net |
| `machine_sensor_reading_hourly` | tenant_id, site_id, sensor_id, machine_id, bucket_start, reading_count, min_value, max_value, avg_value, sum_value, last_value, last_recorded_at | PK (sensor_id, bucket_start); written by the roll-up job (system role) |
| `sensor_threshold` | id, tenant_id, site_id, sensor_id, threshold_type (`max, min`), severity (`warning, critical`), value, status, version, audit | `uq (sensor_id, threshold_type, severity)` |
| `sensor_threshold_violation` | id, tenant_id, site_id, sensor_id, machine_id, threshold_id, threshold_type, severity, threshold_value, started_at, ended_at, first_value, peak_value, last_value, created_at | partial unique `(threshold_id) WHERE ended_at IS NULL`; app role: SELECT, INSERT, UPDATE(ended_at, peak_value, last_value) |
| `sensor_connectivity_event` | id, tenant_id, site_id, sensor_id, machine_id, connectivity, occurred_at, detail, created_at | append-only |

### 3.9 Telemetry storage strategy and volume assumptions

- **Expected volume (initial target):** gateways send on-change or 10–60 s samples: e.g. a plant
  with 100 machines × 5 sensors × 1 reading / 30 s ≈ 17 readings/s ≈ 1.4 M rows/day ≈ 45 M/month
  per busy plant. Row ≈ 120 B + indexes ≈ 10 GB/month at that rate.
- **Layout:** monthly range partitions (`machine_sensor_reading_yYYYYmMM`) created ahead by
  `resources.ensure_sensor_reading_partitions()` (SECURITY DEFINER, run by migrations and the
  maintenance job); a default partition catches anything unexpected and the function moves such
  rows when the matching partition is created.
- **Indexes:** PK `(sensor_id, recorded_at)` serves the main query (one sensor, time range) and
  deduplication; `(machine_id, recorded_at)` serves the machine telemetry view; BRIN on
  `recorded_at` is nearly free for time scans. No other indexes (ingest cost).
- **Retention:** raw 90 days (partitions dropped by `resources.drop_sensor_reading_partitions()`),
  hourly roll-ups 2 years. Queries over > 7 days read the hourly table.
- **When to move off:** sustained > ~2 000 readings/s per database, raw high-frequency signals
  (vibration waveforms, > 1 Hz per channel), or analytics needing compression/continuous
  aggregates → the docs/09 phase-5 `telemetry-ingest-service` (TimescaleDB or an industrial IoT
  platform). The ingest API contract (§5.5) stays the same, so gateways do not change.

### 3.10 Equipment history

| Table | Columns | Constraints |
|---|---|---|
| `machine_event` | id, tenant_id, site_id, machine_id, event_type, occurred_at, source_type (`user, system, integration, sensor, production, maintenance`), source_reference, summary, details jsonb, is_correction, corrects_event_id, recorded_by, created_at | FK machine (same plant); index `(machine_id, occurred_at)`; append-only |

The timeline is written **in the same transaction** as each structured change (or by the
consumer/ingest path). It never replaces the structured tables: it is the consolidated read model,
and its `details` only repeat identifiers and values for display.

### 3.11 Row-level security and grants

| Tables | Policies |
|---|---|
| all new tables | `tenant_isolation` + `system_access` (kit) |
| plant-owned (all except catalogs and `department_ref`) | restrictive `site_scope` (`app.site_ids`) |

The session plant scope for machine reads is the plants where the caller holds the read
permission of the screen (`machine.read`, `sensor.read`, `telemetry.read`, `asset_location.read`).
History/ledger tables have no UPDATE (except the listed columns) and no DELETE grants.

---

## 4. Report 4 — Business logic

### 4.1 Registration and identity

- `machine_code` normalised upper-case (`A-Z 0-9 . _ / -`, ≤ 40), unique per organization; the id
  never changes. Name, location, category, manufacturer data, status, specs, capabilities change
  without creating a new identity.
- Duplicate detection: same code → `CODE_EXISTS`; same manufacturer + serial → `SERIAL_EXISTS`
  (database partial unique); same asset number → `ASSET_NUMBER_EXISTS`.
- References must be active and, for plant-owned ones, in the machine's plant (`WRONG_PLANT`);
  the database composite keys guarantee the plant even if the application forgot.
- Reclassification (category change) is an update with audit and a timeline entry.
- Machines are never deleted. Retired/disposed machines stay readable for reporting.

### 4.2 Lifecycle state machine

| Action | From → To | Side effects |
|---|---|---|
| start_commissioning | registered → commissioning | — |
| activate | registered, commissioning, temporarily_decommissioned → active | operational status → `idle` (system) if it was `offline`; commissioning_date defaults to today if empty |
| decommission | active, commissioning → temporarily_decommissioned | status → `offline` (system); reason required |
| retire | registered, commissioning, active, temporarily_decommissioned → retired | refused while sensors are installed (`MACHINE_HAS_SENSORS`) or future active reservations/maintenance periods exist (`MACHINE_HAS_RESERVATIONS`); active workstation assignments ended; status → `offline`; reason required |
| dispose | retired → disposed | reason required |

Every transition: transition log, audit, outbox event (`commissioning_started`, `activated`,
`decommissioned`, `retired`, `disposed`), machine state snapshot, timeline entry.

### 4.3 Locations

Hierarchy of any depth inside one plant. Cycles are impossible (trigger + application check).
A location with active child locations or machines cannot be deactivated (`LOCATION_IN_USE`).
Relocation: target active and in the machine's plant; same location → no-op; effective time
defaults to now and may not precede the current row's start.

### 4.4 Operational status

Statuses and how utilization classifies them:

| Status | Class |
|---|---|
| running | running |
| idle, waiting_for_material, waiting_for_operator, waiting_for_production | idle (available, unused) |
| setup, changeover | setup |
| planned_downtime | planned stop |
| under_maintenance | maintenance |
| unplanned_downtime, faulted | unplanned stop |
| offline | not scheduled |
| unknown | no data |

Rules (checked under the machine row lock):

1. **Lifecycle gate:** only `active` and `commissioning` machines change status; otherwise the
   status is `offline` (system) and requests fail with `MACHINE_NOT_OPERATIONAL`.
2. **Duplicates:** same status (and same reason) → no change, outcome `unchanged` (idempotent).
3. **Time:** `occurred_at` (default now) must be after the open interval's start and not more than
   60 s in the future. Manual requests violating this get `STATUS_TIME_INVALID`; automated ones
   are ignored as `stale` (out-of-order events never rewrite history).
4. **Precedence:** `faulted` and `under_maintenance` set by a person or maintenance are *sticky*:
   automated sources (`sensor`, `integration`, `production`) cannot leave them (outcome
   `ignored`). A person leaves them with a reason; maintenance leaves `under_maintenance`.
5. **Mode:** sensor-derived status applies only to machines in `automatic` mode, work-order-derived
   status only in `production` mode; manual changes are always possible (with permission).
6. **Stale signals:** an `automatic` machine whose running-state sensor is stale is set to
   `unknown` (system) by the maintenance job. `unknown` is excluded from utilization
   denominators and shown as missing data.
7. **Downtime events:** entering `unplanned_downtime` or `faulted` emits `downtime_started` with the
   machine's workstations and the active reservations overlapping now (*affected*); leaving emits
   `downtime_ended` with the duration.
8. **Corrections:** a supervisor may assign/replace the downtime reason of any interval, and
   *reclassify* a closed interval's status (reason required). The first correction keeps
   `original_status`; boundaries are never edited; every correction is audited and appears in
   the timeline as a correction.

### 4.5 Utilization (exact definitions)

For a window `[from, to)` (default: last 7 days) intervals are clipped to the window and to now.

| Term | Definition |
|---|---|
| Calendar time | `to − from` (clipped to now) minus time before registration |
| Unknown time | Σ `unknown` + time without interval |
| Not scheduled | Σ `offline` |
| Available time | calendar − not scheduled − unknown |
| Planned production time (PPT) | available time − planned stop |
| Running time | Σ `running` |
| **Utilization %** | running ÷ available time × 100 |
| **Availability % (time-based, OEE-A)** | running ÷ PPT × 100 (setup, idle-waiting, maintenance and unplanned stops are losses) |
| Calendar utilization % | running ÷ (calendar − unknown) × 100 |
| Downtime | unplanned stop + maintenance; also count of unplanned stops |
| Performance, Quality, OEE | **not computed** (needs ideal cycle times and good counts from production/quality) — returned as `null` with a note |

Aggregations by line / work center / plant / category sum the components per machine **before**
dividing (never averages of percentages), grouped by the machine's current assignment.
Underutilized/high-utilization flags use thresholds of 30 % / 85 % (query parameters).
Corrections to intervals change results automatically: nothing stored needs recalculation.

### 4.6 Availability

A machine is *available* at time t when lifecycle is `active`, no active exclusive period covers
t, and (for "now") its status is not a stop. The availability query returns, per machine, the
periods in the window, the free windows (window minus exclusive periods), the current status and
`at_risk` reservations (reservations overlapping now while the machine is down). Unexpected
downtime **does not cancel reservations**: the owner (planning/production) decides; the downtime
event lists the affected reservations. Changes/cancellations of periods are versioned and audited.

### 4.7 Meters

- Readings are cumulative meter values with a timestamp newer than the meter's latest reading
  (`READING_OUT_OF_ORDER`), not in the future.
- `value` may not decrease (`METER_DECREASED`) except through `reset` (meter set back, e.g. to 0) or
  `replacement` (new meter; reason required). Both add the previous raw value to
  `lifetime_offset`, so the lifetime value stays continuous: `lifetime = value + offset`.
- Hour meters cannot advance faster than wall-clock time (`METER_RATE_IMPOSSIBLE`); other meters
  above `max_rate_per_hour` are accepted but flagged abnormal.
- A `correction` replaces the latest reading's value: a new row with `corrects_reading_id`, the old
  row gets `corrected_by_reading_id`; both stay.
- Running hours computed from status intervals are reported **next to** meter values, never
  written into a meter.

### 4.8 Sensor ingestion validation

Per reading: sensor bound to the authenticated integration and `active`; timestamp ≤ now + 5 min
and ≥ now − 7 days; measurement value kind matches (numeric vs text); unit converted to the
sensor's unit (§4.9) or rejected; quality defaults to `good`. Duplicates (same sensor and
timestamp) are ignored and counted. Batches ≤ 1 000 readings; per-integration rate limit
(in-process token bucket, 20 requests/s, burst 40). Partial acceptance: the response lists
accepted, duplicate and rejected readings with reasons.

After insert, for each sensor (rows locked in id order): latest values move forward only (an older
reading never overwrites a newer latest), connectivity becomes `online` (connectivity event if it
was `stale`), thresholds evaluated on the newest good numeric reading (open/extend/close
violations, events `threshold_exceeded` / `threshold_cleared`), and running-state readings drive
the machine status for `automatic` machines (§4.4).

### 4.9 Measurement catalog and unit normalisation

Built-in types (contracts): temperature (°C; K, °F), vibration (mm/s; in/s), pressure (bar; kPa,
MPa, psi), hydraulic_pressure (bar), air_pressure (bar), humidity (%RH), current (A; mA), voltage
(V; kV), power (kW; W), energy (kWh; Wh, MWh), rpm (rpm), flow_rate (l/min; m3/h), cycle_count
(count), production_count (count), running_state (text), alarm (text), error_code (text), other
(own unit, no conversion). Conversions use decimal arithmetic.

### 4.10 Equipment history generation

Each command writes one `machine_event` per affected machine in its transaction (type, summary,
ids/values in details, actor). Consumers and ingestion write events with their source type.
Corrections are events with `is_correction = true`. Not written: individual sensor readings and
unchanged automated status observations (volume), which stay in their own tables.

---

## 5. Report 5 — Backend and API design

All endpoints under `/api/v1` (gateway → resources-service), JSON, `X-Organization-Id`, RFC 9457
problems with stable codes, `Idempotency-Key` on every command, `If-Match` on mutations of
versioned aggregates, keyset pagination, `?dry_run=true`. Every command runs in one transaction
with audit, transition log (lifecycles), outbox events and timeline entries.

### 5.1 Catalogs

| Method & path | Permission |
|---|---|
| GET /machine-categories, /machine-manufacturers, /downtime-reasons, /capability-definitions, /specification-definitions | machine.read (any plant) |
| POST, PATCH /{id}, POST /{id}/activate\|deactivate on each | machine_catalog.manage |

### 5.2 Locations

| GET /asset-locations (site, status, parent, q) · POST · PATCH /{id} (name, type, description, parent) · POST /{id}/activate\|deactivate | asset_location.read / manage |
|---|---|

### 5.3 Machines

| Method & path | Permission |
|---|---|
| GET /machines (site, category, lifecycle, status, location incl. descendants, work center, line, q, include_retired) · GET /machines/{id} | machine.read |
| POST /machines · PATCH /machines/{id} | machine.create / machine.update |
| POST /machines/{id}/start_commissioning\|activate\|decommission\|retire\|dispose · GET /machines/{id}/lifecycle-history | machine.lifecycle / read |
| POST /machines/{id}/relocate · GET /machines/{id}/location-history | machine.relocate / read |
| GET /machines/{id}/workstation-assignments · POST · POST /{aid}/end · GET /workstations/{id}/machines | machine.update / read |
| GET /machines/{id}/specifications (current) · GET …/history · POST · PATCH /{specId} (new revision) · POST /{specId}/end | machine.read / machine_spec.manage |
| GET /machines/{id}/capabilities · GET …/history · POST · PATCH /{capId} (new revision) · POST /{capId}/end | machine.read / machine_capability.manage |
| POST /machines/suitability `{site_id, requirements[], from?, to?}` | machine.read |
| GET /machines/{id}/status · GET /machines/{id}/status-history (= operating intervals) · POST /machines/{id}/status-transitions · PATCH /machines/{id}/status-history/{intervalId} (reason) · POST …/{intervalId}/reclassify | machine.read / set_status / correct_status |
| GET /machines/status-board · GET /machines/dashboard | machine.read |
| GET /machines/{id}/utilization · GET /machines/utilization (group_by machine\|line\|work_center\|plant\|category) · GET /machines/{id}/downtime | machine.read |
| GET /machines/{id}/availability · GET /machines/availability · POST /machines/{id}/availability-periods · PATCH /{pid} · POST /{pid}/cancel | machine.read / schedule |
| GET /machines/{id}/meters · POST · PATCH /{mid} · GET /machines/{id}/meter-readings · POST /machines/{id}/meter-readings · GET /machines/{id}/operating-hours | read / update / record_reading (reset, replacement, correction: correct_reading) |
| GET /machines/{id}/history (timeline, filters) · POST /machines/{id}/events (external: maintenance, inspection, note) | machine.read / record_event |
| GET /machines/{id}/sensors · GET /machines/{id}/telemetry (latest per sensor) · GET /machines/{id}/threshold-violations | sensor.read / telemetry.read |

### 5.4 Sensors and integrations

| Method & path | Permission |
|---|---|
| GET /sensors · GET /sensors/{id} · POST · PATCH /{id} · POST /{id}/install `{machine_id}` · POST /{id}/uninstall · POST /{id}/activate\|deactivate\|retire · GET /{id}/history | sensor.read / manage |
| GET /sensors/{id}/readings `?from&to&resolution=raw\|hour` · GET /sensors/{id}/connectivity | telemetry.read |
| GET/POST /sensors/{id}/thresholds · PATCH /{tid} · POST /{tid}/activate\|deactivate · GET /sensors/{id}/threshold-violations | sensor.manage / telemetry.read |
| GET /sensor-integrations · POST (returns the key once) · POST /{id}/rotate-key · POST /{id}/revoke | integration.manage |
| **POST /integrations/telemetry** | API key (`X-Api-Key: <integration id>.<secret>` + `X-Organization-Id`) |

### 5.5 Telemetry ingestion boundary

Devices never talk to Supabase or Kafka. PLCs, OPC UA servers, MQTT brokers and SCADA systems are
reached by an **edge gateway** (customer-side, e.g. an MQTT/OPC UA bridge) that batches readings
and calls `POST /integrations/telemetry` over HTTPS through the API gateway. The key authenticates
one `sensor_integration` of one plant; the request runs as an `integration` principal holding only
`resources.telemetry.ingest` for that plant; only sensors bound to that integration are accepted.
Keys are 256-bit random secrets stored as SHA-256 hashes, compared in constant time, rotatable and
revocable. Ingestion is not a bus command (no audit row per batch); it is transactional per batch,
idempotent per `(sensor, recorded_at)`, and updates `last_used_at` at most once a minute.

### 5.6 Transactions, concurrency and idempotency

- Status changes, relocations and lifecycle actions lock the machine row (`FOR UPDATE`); meter
  readings lock the meter; ingestion locks the touched sensors in id order. Concurrent status
  updates therefore serialise; the exclusion constraint is the last line of defence.
- Aggregates carry `version`; If-Match mismatches → `409 VERSION_CONFLICT`.
- Commands are idempotent by `Idempotency-Key`; telemetry by primary key; consumers by inbox.

### 5.7 Error codes (new)

`MACHINE_NOT_FOUND`, `SERIAL_EXISTS`, `ASSET_NUMBER_EXISTS`, `CODE_EXISTS`, `WRONG_PLANT`, `INACTIVE`,
`LOCATION_CYCLE`, `LOCATION_IN_USE`, `MACHINE_NOT_OPERATIONAL`, `MACHINE_RETIRED`,
`MACHINE_HAS_SENSORS`, `MACHINE_HAS_RESERVATIONS`, `STATUS_TIME_INVALID`, `STATUS_LOCKED`,
`INTERVAL_OPEN`, `ASSIGNMENT_EXISTS`, `PRIMARY_EXISTS`, `SPEC_VALUE_INVALID`,
`CAPABILITY_EXISTS`, `AVAILABILITY_CONFLICT`, `METER_DECREASED`, `METER_RATE_IMPOSSIBLE`,
`READING_OUT_OF_ORDER`, `READING_NOT_LATEST`, `SENSOR_INSTALLED`, `SENSOR_NOT_INSTALLED`,
`INVALID_API_KEY`, `RATE_LIMITED`, `BATCH_TOO_LARGE`, `REASON_REQUIRED`.

### 5.8 Events (outbox → Kafka)

| Event type `mom.resources.<entity>.<name>.v1` | Prompt name |
|---|---|
| machine.registered, updated | MachineRegistered |
| machine.commissioning_started, activated, decommissioned, retired, disposed | MachineActivated, MachineDecommissioned, MachineRetired |
| machine.relocated, workstation_assigned, workstation_unassigned | MachineRelocated |
| machine.specification_updated, capability_updated | MachineSpecificationUpdated, MachineCapabilityUpdated |
| machine.status_changed (+ `started`/`stopped` flags), downtime_started, downtime_ended | MachineStatusChanged, MachineStarted/Stopped, MachineDowntimeStarted/Ended |
| machine.availability_changed | MachineAvailabilityChanged |
| machine.meter_reading_recorded | MachineMeterReadingRecorded |
| **machine.state** (compacted: identity, plant, lifecycle, status, workstations, work center, line) | — (reference data for production, maintenance, planning) |
| sensor.registered, updated, installed, uninstalled, status_changed, threshold_exceeded, threshold_cleared, disconnected, reconnected | SensorRegistered, SensorThresholdExceeded, SensorDisconnected |

`SensorReadingReceived` is **not** published per reading (volume); consumers that need raw
telemetry read it through the API, or later from the telemetry service's stream.

---

## 6. Report 6 — Frontend plan

Navigation adds a **Machines** group: Machine dashboard, Machine registry, Status board,
Utilization, Locations, Sensors, Machine settings (catalogs).

| Screen | Route | Contents |
|---|---|---|
| Machine dashboard | /machines | Counts (registered, active, running, idle, maintenance, unplanned downtime, unavailable, stale sensors), utilization overview (7 days), recent events; filters plant, category, location |
| Machine registry | /machines/registry | List with search and filters (category, lifecycle, status, location), register modal |
| Machine detail | /machines/$machineId | Header (code, name, lifecycle, status, actions) and tabs: Overview, Specifications, Capabilities, Location & assignments, Status, Utilization, Availability, Operating hours, Sensors & telemetry, History, Documents |
| Status board | /machine-status | Plant-wide tiles by status, downtime list, manual status change |
| Utilization | /machine-utilization | Group by machine/line/work center/category, period selector, stacked time bars |
| Locations | /asset-locations | Tree, create/edit/move, machines per location |
| Sensors | /sensors, /sensors/$sensorId | Registry, integrations (key shown once), sensor detail: latest value, chart, thresholds, violations, connectivity |
| Machine settings | /machine-settings | Categories, manufacturers, downtime reasons, capability and specification definitions |

Factory-floor rules: plain-language errors, statuses with colour and text, large status buttons,
every action idempotent, technical data (keys, external ids) only where needed.

---

## 7. Report 7 — Integration design

### 7.1 Production Management

| Need | Interface |
|---|---|
| Machines of a workstation (primary, secondary, alternative) | `GET /workstations/{id}/machines`; `machine.state` topic carries active assignments |
| Machines suitable for an operation | `POST /machines/suitability` with capability codes and parameter requirements (e.g. MILLING with MAX_SPINDLE_SPEED ≥ 8000 rpm, workpiece length ≥ 600 mm) → machines with match details, current status and availability in the window |
| Which machine was used | Owned by production (future `machine_id` on work orders/records, validated against a `machine_ref` projection of `machine.state`). Until then resources derives usage: work-order `started/paused/resumed/completed` events → timeline entries for the workstation's primary machine (+ status in `production` mode) |
| Downtime visibility | `downtime_started` / `downtime_ended` / `status_changed` events carry workstation ids and affected reservations; `GET /machines/status-board` |
| Availability for scheduling | `GET /machines/availability` (free windows), reservations via availability periods with `source_type = planning` |

### 7.2 Maintenance Management

| Need | Interface |
|---|---|
| Reference machines | `machine.state` topic (→ `machine_ref` in maintenance), `GET /machines` |
| Maintenance periods affect availability | Availability periods `planned_maintenance` with `source_type = maintenance`, `source_reference = MWO id` |
| Maintenance updates status | `POST /machines/{id}/status-transitions` with `source_type = maintenance` (sticky `under_maintenance`) |
| Maintenance history in timeline | `POST /machines/{id}/events` (`maintenance.*` event types, reference); later a consumer of `mom.maintenance.*` doing the same |
| Operating hours for PM triggers | `GET /machines/{id}/meters`, `GET /machines/{id}/operating-hours`, `meter_reading_recorded` events |
| Condition data | `GET /sensors/{id}/readings`, threshold violation events |
| Specifications and manuals | specification endpoints and machine documents |

### 7.3 Future intelligence

Stable ids, contiguous status intervals with sources and reasons, traceable meter readings,
normalised telemetry with quality flags, versioned specs/capabilities, timeline and outbox events
give predictive maintenance, anomaly detection and scheduling optimisers clean inputs without any
AI code in this module.

---

## 8. Implementation sequence and testing strategy

1. Contracts `packages/contracts/src/machines.ts` (+ `DepartmentStateData`).
2. resources-service migration `0002_machine_asset` (tables, constraints, triggers, partitions,
   functions, RLS, grants), Drizzle model, domain (machine, location, status rules, utilization,
   availability, meters, telemetry), repositories/queries, commands, controllers, ingest endpoint,
   consumers (departments, production work orders), maintenance job.
3. organization migration `0004_machine_permissions` + `SYSTEM_ROLES`; dev role templates.
4. Infra: gateway routes, Vite proxy, compose (maintenance job), CI unchanged (same image).
5. Web screens.
6. Tests and full checks; Report 8.

**Testing.** Unit: status rules, utilization maths, free-window calculation, meter rules, unit
conversion. Integration (real PostgreSQL): drift; registration and duplicates; tenant/plant
isolation (HTTP and SQL under RLS); composite-key and cycle guards; relocation and history;
specification and capability revisions and suitability; status rules, exclusion constraint,
concurrency (parallel status updates), corrections; utilization over a scripted timeline;
availability overlaps and free windows; meters (decrease, reset, replacement, correction, rate);
sensors, API-key ingestion (auth, binding, duplicates, out-of-order, unit conversion, thresholds,
running-state status), stale job, partitions and roll-up; production work-order consumer;
permissions (operator cannot register, plant-scoped users see only their plant).

---

## 9. Report 8 — Implementation and testing report

Status as of 2026-12-05.

### 9.1 Implemented

**Contracts** — `packages/contracts/src/machines.ts`: enums, the measurement and unit
catalogue, request/response schemas for every endpoint, `MachineStateData` and event and
topic names. `organization.ts` adds `DepartmentStateData`.

**Database** — resources migration `0002_machine_asset`:
- Catalogs, asset locations, machines, workstation assignments, location history,
  versioned specifications and capabilities (with limits), status intervals, availability
  periods, meters and readings, sensors, thresholds, violations, connectivity events,
  integrations, the equipment timeline, and the `department_ref` projection.
- Telemetry readings are partitioned by month and rolled up into an hourly table.
- Composite tenant/plant foreign keys, `EXCLUDE` constraints that stop status intervals and
  exclusive availability periods from overlapping, and cycle and depth guards on locations.
- RLS on every table. The system role writes only the hourly roll-up and runs the partition
  functions.

The organization migration `0004_machine_permissions` adds 21 permissions and grants them to
the system roles of existing organizations; `SYSTEM_ROLES` grants the same set to new ones.
The operator role template gains `set_status` and `record_reading`.

**Domain and application (resources-service)**
- Machine aggregate with the §4.2 lifecycle, side effects and the state snapshot.
- Status rules (`decideStatus`):
  - lifecycle gate and status modes
  - Faulted and Under maintenance are sticky
  - stale or out-of-order times from automated sources are ignored; from users they are
    rejected
  - reasons are required where the rules call for them
  - downtime events list affected reservations
  - status changes never bump the machine's master-data version
- Utilization maths (§4.5): gaps count as unknown; grouping by machine, line, work center,
  category or plant.
- Free windows; meters (reset, replacement and correction keep the lifetime value
  continuous; impossible rates are refused; abnormal rates are flagged).
- Capability suitability matching.
- Telemetry ingestion:
  - API-key auth bound to one integration and one plant, plus a rate limiter
  - per-reading validation, unit normalisation and duplicate suppression
  - threshold violations open and close
  - running-state signals drive status; sensor-fed meters update
- Maintenance job (`src/maintain.ts`): partitions, roll-ups, retention, and marking silent
  sensors stale (machines on automatic go to unknown).
- Consumers: site and department projections, and production work-order events (timeline
  entries, and status for machines in production mode).

**API** — every endpoint in §5, including per-path catalog controllers, and the public
`POST /api/v1/integrations/telemetry`.

**Infra**
- Kong routes and Vite proxy entries for all new paths.
- `resources-maintenance` service in docker-compose.

**Web**
- Data layer `api/machines.ts`; pages for dashboard, registry, machine detail (10 tabs),
  status board, utilization, availability board, machine suitability search ("Find a
  machine"), asset locations, sensors and sensor detail, and machine settings (catalogs and
  integrations); navigation entries.
- Shared forms in `components/MachineForms.tsx`:
  - status dialog with a reason picker
  - specification add and revise; capability add and revise, with range and set limits
  - meter create and edit; availability period create and edit
  - sensor edit
  - a preset or custom date range control
- Second UI pass:
  - **Dashboard:** category and location filters.
  - **Registry:**
    - paged with "Load more"
    - operational-status and location filters
    - registration covers department, parent machine, owner, and purchase, installation,
      commissioning and warranty dates
  - **Status board:** "Set status" on every card and row, plus a "Stopped" view of
    machines in unplanned, maintenance or planned stops, longest first, flagging any with
    no reason.
  - **Machine detail:**
    - the master-data edit covers every field
    - custom date ranges on status and utilization, plus running hours per day
    - meters and availability periods can be edited
    - specifications and capabilities are revised in place, not ended and re-added
    - history is paged, and recorded events can be corrected (the original stays,
      marked corrected)
    - new Documents tab: upload and download organization documents linked to the
      machine
  - **Sensors:**
    - the list is paged
    - the sensor detail page has an Edit button
    - threshold values can be changed
    - readings take a custom range
  - **Asset locations:** select a location to list the machines in it and its
    sub-locations.
  - **Production resources:** each workstation has a "Machines" view of the machines
    assigned to it.
- Charts are built from plain HTML/SVG:
  - The status mix and status timeline use three validated hues plus neutral steps, a
    hatched texture for unknown time, legends, tooltips and table views.
  - The sensor line chart has a crosshair tooltip, a min/max band and threshold reference
    lines.

### 9.2 Tested

| Suite | Result |
|---|---|
| resources unit (`machine-domain.test.ts`: status rules, utilization, free windows, meters, units, thresholds, lifecycle, API keys) | 17/17 |
| resources integration (`machines.int.test.ts`, real PostgreSQL) | 11/11 |
| resources, all suites (including existing `resources.int.test.ts`) | 35/35 |
| organization unit (adds machine-grant consistency) / integration | 21/21, 17/17 |
| production integration (regression) | 10/10 |
| kernel, service-kit, product-definition, web unit | all pass |
| `pnpm lint`, `pnpm typecheck` (9 packages), `prettier --check`, `vite build` | clean |
| second UI pass: web `tsc --noEmit`, `pnpm lint`, `vite build`, web unit | clean, 8/8 |

The integration suite covers:
- registry validation and duplicates, plant rules, location filters, and the guards on
  locations in use and on cycles
- lifecycle side effects, history and the state snapshot
- status, `If-Match` and downtime events
- plant scope over HTTP and under RLS, and isolation between organizations
- assignments, spec revisions and suitability
- reservation overlap (the `EXCLUDE` constraint) and free windows; retire is refused while
  reservations or sensors exist
- meter readings
- ingestion: auth, duplicates, units, rejects, violations and status
- the maintenance job, which is idempotent
- the production consumer and the department projection
- external events and schema drift (`verifySchema`)

Environment note: on the development machine, Docker Desktop's port proxy intermittently hangs
new connections to `localhost:5433` (about 30 s, then `ECONNRESET`). The test runs above used
`MOM_TEST_DB_HOST=[::1]:5433` or a local reconnecting TCP relay. No product code depends on
this.

### 9.3 Not done / known limitations

- The web screens typecheck and build but have **not been exercised in a browser** yet.
  There is no browser or E2E coverage for them.
- Machine documents use the organization document store's generic `entity_type`/`entity_id`
  link (`machine`). Document permissions come from Platform Core, not from machine access.
- The availability board looks ahead from now only. Booking a period from the board is not
  built; periods are added on the machine's Availability tab.
- Utilization is time-based only. **OEE needs performance and quality data from Production
  and stays `null`** (`oee_note` explains this).
- The idempotency record of `CreateIntegration` / `RotateIntegrationKey` stores the command
  response, which contains the plain API key. That lets a retry return the same key, but the
  key then sits in the idempotency table until it expires. A follow-up should store a
  redacted response.
- `downtime_started` lists affected reservations for the next 24 hours only.
- Telemetry ingestion runs as the integration, not as a `Principal`. Audit entries show
  integration actors, and the `resources.telemetry.ingest` permission is documented but not
  checked per request; the API key binding is the control.
- No test yet runs parallel status updates against one machine. The bus's optimistic
  locking and the `EXCLUDE` constraint cover that case, but it is not exercised.
- Production does not yet record `machine_id` on work orders. Machine usage is inferred
  from workstation assignments (§7.1).
- Maintenance Management does not exist yet. It integrates through the endpoints in §7.2.

### 9.4 How Production and Maintenance integrate

Production and Maintenance connect only through the published interfaces in §7.1 and §7.2.
- **Production** reads workstation→machine assignments (`GET /workstations/{id}/machines`,
  `machine.state` topic), finds capable machines (`POST /machines/suitability`), reserves
  time (availability periods with `source_type = planning`) and listens to
  `status_changed` / `downtime_*` events.
- Resources consumes `mom.production.work_order.events.v1` to put work orders on the
  equipment timeline and to drive status for machines in `production` mode.
- **Planning** (added with module I): consumer `resources.planning-reservations` turns each
  published schedule's machine operations into `reserved` periods (`source_type = planning`,
  `source_reference` = schedule id). Overlapping or back-to-back operations become one period;
  time already held by another exclusive period (maintenance, downtime) is cut out, because
  exclusive periods may not overlap, and the timeline records the collision
  (`availability.planning_reserved`). A newer version replaces the schedule's periods;
  `schedule.released` cancels them. `planning_schedule_mirror` (migration
  `0003_planning_reservations`) ignores late, older and post-release events. Operations on a
  workstation are kept as bookings (`planning_workstation_reservation`, migration
  `0004_planning_workstation_load`) and read with `GET /workstations/{id}/planning-load`, which
  flags bookings above the workstation's capacity units. See I-planning-scheduling.md §12.2.
- **Maintenance** (future) will:
  - project `machine.state`
  - block time with `planned_maintenance` periods
  - set `under_maintenance` through status transitions with `source_type = maintenance`
  - write `maintenance.*` timeline events
  - drive preventive-maintenance triggers from meters, operating hours and sensor
    threshold events.
