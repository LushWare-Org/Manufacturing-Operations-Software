# Module K — Cost & Performance Management: Plan, Design and Implementation Report

> Scope: one operational cost and performance system that connects manufacturing activity with its
> financial and operational outcome. Production order costs (material, direct labor, machine
> operating cost, allocated overhead, approved adjustments) calculated from the authoritative
> records of Inventory, Workforce, Resources and Production, with actual, standard, planned and
> estimated values kept apart; material price / usage and labor efficiency variances; machine
> operating cost (hourly, metered energy, hybrid) without double counting; maintenance cost
> analysis from Maintenance's own cost records; a single machine time ledger from which machine
> utilization, downtime, MTBF / MTTR and **OEE** (availability × performance × quality) are
> calculated with their methodology and data completeness; a downtime registry that reconciles
> machine status, maintenance and manual reports into one incident; scrap / rework / cost of poor
> quality as the *loss portion* of costs already counted; shared-cost allocation with its full
> basis; reproducible, versioned calculation runs with data-quality diagnostics; cost periods with
> controlled recalculation. Built on Module A (Platform Core) and integrated with Modules B–J through
> events. Operational costing only: it is not a general ledger. No AI decisions: structured data,
> explained calculations and governed commands that future agents can use.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Cost classification, costing methods and calculation methodology
5. Report 5 — Database design
6. Report 6 — Service architecture and calculation engines
7. Report 7 — API specification
8. Report 8 — Events and integrations
9. Report 9 — Roles, permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module K

| Area | What exists | Consequence for Module K |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier, `decimal.js` for every quantity and amount | Same tooling, no new technology. Money is `numeric` in PostgreSQL and `Decimal` in code; never `number` |
| Architecture | **Microservices**, NestJS on Fastify, one schema per service, no synchronous calls between services. docs/09 §9.3 reserves **`costing-service`** (order cost, variances, ERP export) and **`performance-service`** (OEE, KPIs, loss trees), split "because their consistency needs differ" | One deployable **`cost-performance-service`** (schema `cost_performance`, database `mom_cost_performance`, port **8112**, API `/api/v1/cost-performance`), with costing and performance as separate internal modules owning separate tables (§6). Reason (§1.2): both need the *same* projections (machine time, output, work orders, rates); two services would duplicate seven projections and the reconciliation logic. The split stays possible: the performance module only reads costing *rates* |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers with retry and DLQ, problem+json, forward-only migrations, schema drift check | Reused unchanged. Every user change (rates, adjustments, downtime classification, period close, calculation requests) is a command; status history = transition log |
| Organization (A) | Tenants, plants (time zone), departments, members, roles with plant-scoped assignments, permission catalog, documents | Plants are projected; permissions and roles added by a new organization migration (§9). Evidence for downtime is a list of `organization.document` ids — no second file store |
| Production (B) | Order state (item, planned / finished / scrap quantity, BOM, routing, actual dates); work order state (operation, work center, workstation, actual start / end); **append-only production records** (`recorded` / `reversed`: good, scrap, rework quantities per operation and workstation) | **Production stays authoritative for execution and output.** Output and scrap / rework *quantities* come only from production records; reversals arrive as negated records and net out |
| Product definition | Routing state (setup minutes, run minutes per unit per operation, work center); BOM state (quantity per base quantity, scrap %) | Standard material quantities and standard / ideal times (fallback ideal cycle time) |
| Inventory (E) | Moving-average valuation per plant and item; every stock event carries ledger **entries with unit cost and value**; issues / returns / reversals against a production order carry `production_order_id`; item settings hold a `standard_cost` (not yet published) | **Inventory stays authoritative for stock and valuation.** Material cost = −Σ ledger value of the order's issue, return and reversal entries; each cost line keeps the movement and entry it came from. Missing dependency: publish the standard cost (§1.3) |
| Workforce (D) | Employees; **task assignments with time logs**, `task_assignment.completed` carries `worked_minutes` per work order; attendance `working_time.recorded` (worked, regular, overtime, night minutes per day). **No pay rates anywhere** | Direct labor hours come only from completed production task assignments (validated, one per assignment — attendance alone never allocates hours). Rates are **costing rates owned by this module** (restricted, effective-dated, approved), not payroll |
| Resources (C) | Machine master (work center, line, workstations); **status intervals** (`status_changed` with from / to at an instant; 13 operational statuses); `downtime_started` / `ended`; meter readings (`meter_reading_recorded`, incl. `energy` with delta). Interval reason / reclassification corrections are **not published** | The status timeline is the **single source of machine time** (no overlapping intervals by construction). Missing dependency: publish corrections (§1.3) |
| Maintenance (F) | Work orders (category preventive / corrective / breakdown …, machine), **labor entries with cost** (minutes × its own maintenance rate), parts consumed with **inventory value**, external cost entries and approved adjustments, maintenance downtime events | **Maintenance stays authoritative for maintenance cost.** Its three cost streams are projected as facts. Parts issued to maintenance never enter production material cost (they carry no `production_order_id`) |
| Quality (G) | Defects (production order, operation, machine, item, lot, quantity, disposition scrap / rework …), NCRs, inspections | Quality stays authoritative for defects and dispositions; Module K projects defects to attribute scrap / rework loss to defect codes |
| Planning (I) | Calendars and schedules (not published as calendars) | Module K owns a light **performance calendar** (weekly shift windows + closed days per plant) for planned production time; status-based basis when no calendar exists |
| Workflow (J) | Central approval engine + module-local approvals | Rate, standard cost and adjustment approvals are local single-level approvals with separation of duties (same pattern as planning / quality); adopting the Workflow contract is roadmap §11 |
| Finance / ERP | **None** | Module K owns exchange rates, product standard costs and cost periods until a finance integration exists; integration contracts for `mom.finance.*` are documented (§8.4) instead of invented data |
| Background jobs | Per-service `maintain.ts` loop | `cost-performance-jobs`: recalculation queue, rolling machine-day performance, threshold events, downtime auto-close |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, lazy routes | New "Cost & performance" navigation entries; dependency-free SVG trend charts |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Twelve logical services (§6) | One service per bounded context; projections are shared by costing and performance | **One deployable service**, internal modules (§6.1). The calculation engines are pure functions (`src/domain`) behind application services, independently tested |
| `cost_records`, `cost_record_components`, `production_order_costs`, `production_operation_costs`, `production_batch_costs`, `material_consumption_costs`, `labor_cost_records`, `machine_operating_costs` … | One calculated representation with dimensions is easier to keep consistent than nine tables with the same columns | **`cost_line`**: one row per calculated cost with cost type (actual / standard / planned / estimated), component, classification, all dimensions (operation, machine, workstation, employee, item, lot) and the source record + rate version + method. **`production_cost_result`** is the per-order summary of one run. Operation / batch / product / machine / facility views are SQL aggregations of current lines |
| `cost_sources`, `cost_performance_external_references` | — | Typed `source_type` + `source_id` + `source_ref` on every line and fact |
| `cost_adjustments`, `cost_reversals`, `material_cost_adjustments` | Never edit derived or source records | `cost_adjustment` (approved, signed; a reversal is a new adjustment that negates one) |
| `production_cost_snapshots`, `production_cost_calculation_runs`, `labor_cost_calculation_runs`, `oee_calculation_runs`, `production_performance_calculation_runs`, `performance_calculation_history` | — | One **`calculation_run`** table (type, scope, inputs digest, method version, configuration version, status incl. superseded) — results are immutable per run, the newest is flagged current |
| `material_price_history` | Inventory owns valuation | `material_price_point`: receipt and issue unit costs projected from inventory ledger entries (read-only history, not a competing valuation) |
| `labor_cost_rates`, `labor_cost_rate_versions` | Versions = rows | `labor_cost_rate` rows with effective ranges (no overlap per scope: `EXCLUDE` constraint) and draft → pending → active approval |
| `machine_cost_rates`, `machine_cost_rate_versions` | Same | `machine_cost_rate` (hourly, metered, hybrid; `energy_included` guard) |
| `machine_time_records`, `machine_utilization_records`, `machine_performance_snapshots`, `oee_records`, `oee_availability_records`, `oee_performance_records`, `oee_quality_records`, `oee_loss_records`, `oee_calculation_snapshots` | One time ledger feeds all of them; A, P and Q must come from the *same* inputs | Raw time: **`machine_status_point`** (projection). Results: **`machine_period_result`** per machine and bucket (day or shift) per run, with every time class, counts, ideal time, A / P / Q / OEE, utilization, operating and energy cost, loss breakdown (jsonb), completeness and issues. Line and plant OEE are re-calculated from summed times and counts, never averaged |
| `oee_configurations`, `oee_configuration_versions` | — | OEE methodology in `cost_policy` (versioned; the version is stored on every run) + `status_classification` + calendars |
| `oee_ideal_cycle_times` | — | `ideal_cycle_time` (machine / work center, optional product, effective range); routing run time is the labelled fallback |
| `downtime_categories`, `downtime_reason_codes`, `downtime_reason_hierarchies` | Resources has flat reason codes | `downtime_reason` (hierarchical: `parent_id`, fixed category set, planned flag) |
| `machine_downtime_events`, `downtime_impact_records`, `downtime_cost_records` | Resources, maintenance and users can all report the same stop | **`downtime_event`** registry with reconciliation (§6.5). Impact and cost are calculated on read from the event, the time ledger and maintenance costs |
| `scrap_cost_records`, `rework_cost_records`, `quality_loss_cost_records`, `*_components`, `quality_loss_summaries`, `cost_of_poor_quality_records` | Scrap must not be counted twice | Analysis lines in `cost_line` (`is_analysis = true`, excluded from totals) + scrap / rework / COPQ columns on the order result |
| `cost_allocation_rules`, `…_rule_versions`, `…_runs`, `…_results`, `…_drivers`, `…_adjustments` | — | `cost_pool` (the shared cost to allocate), `allocation_rule` (driver), `allocation_result` (one row per pool × order with driver quantity, total, rate, amount); runs are `calculation_run` rows; the rule is snapshot in the run |
| `production_target_records`, `production_actual_records`, `production_efficiency_metrics` | Plans / orders already hold targets; records hold actuals | Calculated on read; stored per order result (planned qty, output, standard vs actual hours) |
| `performance_kpi_definitions`, `…_values`, `…_snapshots`, `performance_dashboard_configurations`, `performance_report_definitions` | — | KPI definitions are **code** (`domain/kpis.ts`, exposed at `GET /kpi-definitions` with formula, sources, basis); values are computed from current results. Dashboard configuration: roadmap |
| `cost_performance_event_outbox`, `…_integration_logs`, `…_audit_logs`, `cost_audit_logs` | Platform outbox / inbox / DLQ / audit | Reused |
| `cost_performance_data_quality_logs` | — | `data_quality_issue` (deduplicated per subject + code, first / last seen, occurrences) |
| `cost_categories`, `cost_subcategories` | — | Fixed component + classification enums in contracts (§4.1); configurable *pools* carry subcategories |
| `cost_centers` | No cost centers anywhere | Plant (+ department where the source has it) is the cost center dimension for now; a `cost_center` dimension is roadmap with finance integration |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| resources | `AssignMachineDowntimeReason` and `ReclassifyMachineStatusInterval` publish `mom.resources.machine.status_interval_corrected.v1` (machine, interval start / end, status, original status, reason code) | Late corrections of the time ledger must reach OEE and utilization (recalculation) |
| inventory | `mom.inventory.item.settings_updated.v1` also carries `standard_cost` | Planned / standard material cost uses inventory's authoritative standard cost |
| organization | Migration `0013_cost_performance_permissions`: permission catalog, roles *Cost & Performance Administrator*, *Cost Manager*, *Finance Manager*, *Cost Analyst*; grants to existing roles; `SYSTEM_ROLES` | Permissions (§9) |
| service-kit | Role templates `cost_manager`, `cost_analyst`; `plant_manager` keeps `*.read` (cannot see employee compensation: that permission is not a `.read`) | Dev auth / tests |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose (api, relay, consumers, jobs), CI image, ESLint boundaries, README | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| # | Capability (prompt §3) | How |
|---|---|---|
| 3.1 | Production cost tracking | Per order: actual by component and classification, standard for actual output, planned for planned quantity, cost per unit, variances, completeness, history of runs; operation, product, machine, plant views by aggregation; trends per month |
| 3.2 | Material cost | Inventory ledger value per movement entry (issues, returns, reversals, late valuation through reversal / re-issue); material price history; price and usage variance per item; substitutions = consumed items not on the BOM; wastage from production scrap share |
| 3.3 | Labor cost | Completed production task time × effective costing rate (employee → job title → department → plant); employer burden %, shift allowance, overtime premium share from attendance; planned vs actual hours; productivity; labor exceeding attendance flagged |
| 3.4 | Machine operating cost | Time attributed from the status ledger to concurrent work orders (equal split); hourly, metered-energy or hybrid rate; consumables per hour, tooling per unit; energy never counted twice |
| 3.5 | Maintenance cost | Projection of maintenance labor, parts and external cost entries; per machine, category (preventive / corrective / breakdown …), month; per operating hour and per good unit; share of production cost |
| 3.6 | Production efficiency | Output achievement, labor productivity, production rate, cycle-time variance, lead time, cost efficiency — separate metrics, never one score |
| 3.7 | Machine utilization | Calendar / scheduled / planned stop / operating / setup / idle / unplanned stop / not scheduled seconds per machine and bucket; utilization on a stated basis |
| 3.8 | Downtime | Registry fed by machine status (automatic), maintenance downtime (linked) and manual reports (validated for overlap); hierarchical reason codes, classification, verification, evidence, resolution; analysis by reason / machine / category; MTBF / MTTR; direct cost vs estimated lost output value |
| 3.9 | Scrap and rework cost | Scrap loss = scrapped share of actual cost (already in the total, shown as loss); rework cost estimated from standard rework time × rates (labelled estimated); COPQ |
| 3.10 | OEE | Engine with configurable planned-time basis and status classification; A, P, Q shown separately; machine, line, plant, shift, day, week, month, product; loss breakdown; completeness and diagnostics; history per run |
| 4.3 | Cost allocation | Pools allocated by machine hours, labor hours, good quantity or direct cost; deterministic rounding; one current allocation per pool |
| 4.4 | Currency and precision | Base currency per organization; inventory / maintenance source currencies declared; exchange rates by date; numeric(20,4) amounts, numeric(18,6) quantities, rates numeric(20,6) |
| 9 | Calculation runs and recalculation | Every result belongs to a run with inputs digest, as-of, method and configuration version; consumers queue affected subjects; the job recalculates and supersedes |
| — | Cost periods | Open / closed per plant and month; closed periods freeze results; recalculation needs an extra permission and a reason |

### 2.2 Actors

| Actor | Role | Does |
|---|---|---|
| Cost & performance administrator | `cost_performance_administrator` (new), `admin` | Configuration (policy, classifications, reasons, calendars, ideal cycle times), all reads |
| Cost manager | `cost_manager` (new) | Rates and standard costs (create, approve), allocation, adjustments (approve), periods, calculations, compensation view |
| Finance manager | `finance_manager` (new) | As cost manager without configuration; exports |
| Cost / production / finance analyst | `cost_analyst` (new), `planner` | Read costs and breakdowns, run calculations, create adjustments (not approve) |
| Operations / facility manager | `factory_manager` | Read everything except employee compensation; verify downtime; approve adjustments |
| Maintenance manager / analyst | `maintenance_manager`, `maintenance_planner` | Performance, downtime (record, verify), maintenance cost |
| Quality manager | `quality_manager`, `quality_engineer` | Quality loss cost, performance |
| Supervisor | `supervisor` | Record and classify downtime, read performance |
| Management viewer | `read_only` | Totals, performance and reports, no breakdown below order level, no compensation |
| AI agent (future) | agent principal with explicit grants | Reads, calculation requests, draft adjustments; never approves (§9.3) |

### 2.3 Business rules (summary)

1. **Sources are never modified.** Facts are projections of other modules' records; corrections arrive as
   reversals or corrections from the owner. Cost lines reference their fact (`source_type`, `source_id`).
2. **Actual, standard, planned and estimated are different `cost_type`s** and are never summed together.
   Estimated values (e.g. rework) are always labelled.
3. **No silent zeros.** A missing rate, value, ideal cycle time, count or exchange rate leaves the amount /
   metric `null`, records a data-quality issue and lowers completeness; totals state which components are
   incomplete.
4. Material cost of an order = −Σ ledger value of its issue / return / reversal entries in inventory
   currency, converted to base currency at the posting date.
5. Direct labor hours = Σ worked minutes of **completed production task assignments** of the order's work
   orders (one fact per assignment, upserted by id: never double-counted). Attendance only adds the
   overtime premium share and the labor-vs-attendance check.
6. Machine time attributed to an order = running (+ setup, configurable) seconds of the machines of the work
   order's workstation inside the work order's active window, split equally among concurrently active work
   orders on that machine.
7. A machine rate with `energy_included = true` never gets metered energy added; `metered` / `hybrid` rates
   require `energy_included = false`.
8. Maintenance cost is **not** charged to production orders directly; it reaches orders only through an
   explicit `maintenance` cost pool and allocation, and is excluded from machine operating cost.
9. Scrap / rework / COPQ lines are analysis lines (`is_analysis = true`) and never add to totals.
10. Rates and standard costs: effective ranges per scope never overlap among active rows; activation needs
    approval by someone other than the submitter (policy `sod_enabled`); an active rate is never edited —
    a new version ends the old one the day before.
11. Adjustments: created as draft, submitted, approved by someone else; approved adjustments are immutable
    and reversed only by a negating adjustment.
12. Allocation: a pool is allocated by at most one *current* run; re-running supersedes and re-queues the
    affected orders; Σ allocated = pool amount exactly (residue to the largest driver); a pool with zero
    driver total is not allocated (issue `NO_ALLOCATION_BASIS`).
13. Closed period (plant + month): automatic recalculation of orders finished in it is skipped and raises
    `CLOSED_PERIOD_CHANGE`; a manual recalculation needs `cost_performance.period.recalculate_closed` and a
    reason; rates effective inside a closed period cannot be created.
14. OEE: A × P × Q from one input set; `null` when planned production time, ideal cycle time or total count
    is missing; performance > 100 % is flagged `suspect` (wrong ideal cycle time), never capped silently.
15. Downtime registry: one incident per machine and start; maintenance downtime overlapping an existing
    incident is linked, not duplicated; a manual report that overlaps a recorded incident is refused
    (`DOWNTIME_OVERLAP`) unless it is attached to it.
16. Employee-level labor lines and employee-scoped rates are visible only with
    `cost_performance.compensation.view`; others see labor aggregated per operation.

### 2.4 Edge cases handled

Partial issues, returns and reversals (signed ledger entries net out); late valuation adjustment
(reversal + re-issue arrive → order queued → new run supersedes); issue without unit cost (value
`null` → issue `MISSING_MATERIAL_VALUE`); substitution (consumed item not on BOM → usage variance line
with `substitute`); order cancellation (costs incurred stay; result status `cancelled`, no standard
variance); late production records / reversals (queue order and machine-day); duplicated events (inbox
+ unique source keys); task time changed after completion (fact upserted by assignment, newer event
wins); multiple employees on one order; one employee on several orders the same day; machine shared by
concurrent work orders; machines without status data (manual downtime + calendar, completeness
`partial`); overlapping manual downtime (refused or merged in OEE by interval union); unknown status time
(counted as loss and flagged); planned vs unplanned maintenance; open downtime at bucket end (clipped);
time-zone day boundaries (plant time zone); missing ideal cycle time / standard cost / labor rate /
exchange rate; zero output; closed periods; allocation with no driver.

---

## 3. Report 3 — Module structure and navigation

```
Cost & performance            (permission: cost_performance.report.read | cost.read | performance.read)
├── Overview                  /cost-performance
├── Production costs          /cost-performance/production-costs          → /production-costs/$orderId
├── Material costs            /cost-performance/materials
├── Labor costs               /cost-performance/labor
├── Machine performance       /cost-performance/machines                  → /machines/$machineId
├── OEE                       /cost-performance/oee
├── Downtime                  /cost-performance/downtime
├── Maintenance costs         /cost-performance/maintenance-costs
├── Scrap & rework            /cost-performance/quality-costs
├── Cost allocation           /cost-performance/allocation
├── Adjustments               /cost-performance/adjustments
├── Calculations & data       /cost-performance/runs
└── Settings                  /cost-performance/settings   (policy, rates, standard costs, exchange
                                                            rates, ideal cycle times, status
                                                            classification, downtime reasons,
                                                            calendars, periods, KPI definitions)
```

Service layout (`services/cost-performance/src`):

```
domain/       money.ts, time.ts, calendar.ts, time-ledger.ts, oee.ts, costing.ts, allocation.ts,
              reliability.ts, kpis.ts, classification.ts, rules.ts (CostRecord aggregate)  ← pure, unit-tested
application/  common.ts, events.ts, config.ts, rates.ts, periods.ts, ledger.ts, order-costs.ts,
              machine-performance.ts, downtime.ts, allocation.ts, adjustments.ts, runs.ts,
              analytics.ts (incl. maintenance and quality cost), maintenance.ts (job)
api/          support.ts, config.controller.ts, costs.controller.ts, performance.controller.ts,
              finance.controller.ts (rates, periods, allocation, adjustments)
consumers.ts  infrastructure/{tables.ts, sql.ts}  migrations/  main / relay / consumers / migrate / maintain
```

---

## 4. Report 4 — Cost classification, costing methods and calculation methodology

### 4.1 Classification model

| Component | Classification | Source (authoritative) | Method | Mandatory dimensions |
|---|---|---|---|---|
| `material` | direct | inventory ledger entries of the order | `ledger_value` (actual), `bom_x_standard_price` (planned / standard) | order, item, movement; lot when tracked; operation when the BOM consumes at one |
| `labor` | direct | workforce task assignments (production) | `rate_x_hours` | order, work order / operation, employee, rate version |
| `machine` | direct | resources status ledger + energy meters | `rate_x_hours`, `metered`, `hybrid` | order, operation, machine, rate version |
| `overhead` | indirect | cost pools (manual / future finance) | `allocated` | order, pool, rule, run |
| `adjustment` | direct or indirect (as entered) | approved cost adjustments | `adjustment` | order, adjustment |
| `scrap_loss`, `rework` | quality_loss (analysis) | production records × actual / standard cost | `loss_share`, `estimated` | order, operation |
| maintenance (machine-level) | maintenance | maintenance labor / parts / external | `source_amount` | machine, work order, category |

Classification values: `direct`, `indirect`, `quality_loss`, `maintenance`. Cost types: `actual`,
`standard`, `planned`, `estimated`. Line origin (`method`) distinguishes original transaction cost
(`ledger_value`, `source_amount`), calculated operational cost (`rate_x_hours`, `metered`), allocated
(`allocated`), adjusted (`adjustment`) and reversed values (negative lines carrying the reversal's source).

### 4.2 Production order cost (run type `production_order_cost`)

```
material_actual   = Σ_entries  −ledger_value(entry) × fx(inventory_ccy → base, posted_on)
labor_actual      = Σ_assignments  h × rate.regular × (1 + burden%) + h × rate.shift_allowance
                    + h × ot_share(employee, day) × rate.regular × (rate.ot_multiplier − 1)
                    where h = worked_minutes / 60, ot_share = overtime_minutes / worked_minutes (attendance)
machine_actual    = Σ_machines  h_attr × (rate.operating + rate.consumables)          [hourly]
                    + kWh_attr × rate.energy        (only if !rate.energy_included)  [metered / hybrid]
                    + good_units × rate.tooling_per_unit
overhead          = Σ current allocation_result(order)
adjustments       = Σ approved cost_adjustment(order)
actual_total      = material + labor + machine + overhead + adjustments   (null components excluded, flagged)
cost_per_unit     = actual_total / finished_good_quantity                 (null when 0)
standard_total    = finished_good_quantity × standard_cost(item, effective at actual start).total
planned_total     = planned material + planned labor + planned machine     (planned quantity; estimated rates)
variance_vs_std   = actual_total − standard_total;  cost_efficiency = standard_total / actual_total × 100
```

Variances (stored per result):

* Material, per item: `std_qty = qty_per / base_qty × (1 + scrap%) × finished_good`;
  `price_variance = (actual_unit_cost − std_price) × actual_qty`;
  `usage_variance = (actual_qty − std_qty) × std_price`. Items not on the BOM: `substitute = true`.
* Labor, per operation: `std_hours = (setup + run_per_unit × processed) / 60`; `efficiency = std/actual`.

Quality loss (analysis only): `scrap_loss = actual_total × scrap_qty / (good_qty + scrap_qty)` (the share
of cost consumed by scrapped units, already inside the total); `rework_estimated = Σ_ops rework_qty ×
run_minutes / 60 × (default labor rate + machine rate)`; `COPQ = scrap_loss + rework_estimated`.

### 4.3 Machine time ledger, utilization and OEE (run type `machine_performance`)

The machine's status points (`at`, `status`) form a gap-free timeline; each interval lasts until the
next point. Each operational status maps (configurable, `status_classification`) to a **time class**
and an **OEE treatment**:

| Status (resources) | Default time class | Default downtime category | OEE treatment |
|---|---|---|---|
| running | operating | — | operating |
| setup, changeover | setup | setup_changeover | availability loss (planned) |
| planned_downtime | planned_stop | planned_shutdown | excluded from planned production time |
| under_maintenance | maintenance | preventive_maintenance | excluded (policy `planned_maintenance_treatment`) |
| unplanned_downtime, faulted | unplanned_stop | equipment_breakdown | availability loss |
| waiting_for_material | unplanned_stop | material_shortage | availability loss |
| waiting_for_operator | unplanned_stop | workforce_shortage | availability loss |
| idle, waiting_for_production | idle | — | excluded (no demand) |
| offline | not_scheduled | — | excluded |
| unknown | unknown | — | availability loss, flagged |

Per machine and bucket `[a, b)` (plant-local day, or calendar shift):

```
calendar_s           = b − a
scheduled_s          = calendar windows ∩ [a,b)      (basis "calendar")
                     | calendar_s − not_scheduled_s  (basis "status", default without calendar)
planned_production_s = scheduled_s − excluded_s (planned stops, excluded maintenance, idle without demand)
operating_s          = running seconds inside scheduled time
availability         = operating_s / planned_production_s
performance          = Σ(total_count_i × ideal_cycle_s_i) / operating_s
quality              = good_count / total_count            (first pass; rework is not good)
OEE                  = availability × performance × quality   (fractions; ×100 for display)
utilization          = operating_s / scheduled_s            (basis per policy; also operating / calendar)
availability_loss_s  = planned_production_s − operating_s   (by category and reason)
performance_loss_s   = operating_s − ideal_s
quality_loss_s       = (total_count − good_count) × ideal_cycle_s
```

Example: A 90 %, P 95 %, Q 98 % → OEE = 0.90 × 0.95 × 0.98 × 100 = **83.79 %**.

Counts are first-pass production records at the machine's workstations in the bucket (reversals net
out). When a workstation has several machines, counts go to its `primary` machine. Ideal cycle time:
configured (machine + product) → (machine) → (work center + product) → (work center) → routing run
minutes per unit of the operation (`routing_standard`). Aggregation to line / plant / week / month sums
seconds, counts and ideal seconds and recomputes the ratios (never averages percentages). Machines with
no status data use calendar time minus the union of their manual downtime events (completeness
`partial`). Overlapping manual events are merged (interval union) before subtraction.

### 4.4 Downtime cost (workflow D)

```
direct_cost           = Σ maintenance cost of linked work orders + duration_h × rate.downtime_hourly
estimated_lost_units  = duration_s / ideal_cycle_s     (during planned production time only)
estimated_lost_value  = estimated_lost_units × standard cost per unit   (labelled estimate, not expense)
```

### 4.5 Reliability

`MTBF = operating_s / failures`, `MTTR = Σ repair_s / failures`, where failures are closed unplanned
stops with category `equipment_breakdown` in the period (from the registry, itself fed by the ledger).

### 4.6 Allocation

```
driver_total = Σ_orders driver(order, period)     driver ∈ machine_hours | labor_hours | good_quantity | direct_cost
rate         = pool.amount / driver_total
share_i      = round(driver_i × rate, money_scale); residue → order with the largest driver (stable by id)
```

Drivers are measured from current actual cost lines dated inside the period.

### 4.7 Currency and precision

Amounts `numeric(20,4)` in the base currency (results), source currency kept on facts; rates
`numeric(20,6)`; quantities `numeric(18,6)`; seconds `numeric(14,2)`; ratios `numeric(9,6)`. Display
rounding to `money_scale` (default 2, half-up) only at presentation and allocation shares. Conversion
uses the exchange rate with the greatest `effective_date ≤ transaction date`; none → amount `null` +
issue `MISSING_EXCHANGE_RATE`.

---

## 5. Report 5 — Database design

Schema `cost_performance`. UUID v7 keys, `tenant_id` on every table with RLS; plant-owned tables also
restrictive plant RLS on `site_id`. Audit columns (`version`, `created_at/by`, `updated_at/by`) on owned
records. Status history = platform transition log; audit = platform audit record.

### 5.1 ERD (core)

```mermaid
erDiagram
  production_order_ref ||--o{ work_order_ref : has
  production_order_ref ||--o{ material_cost_fact : "consumes (inventory)"
  production_order_ref ||--o{ production_output_fact : "records (production)"
  work_order_ref ||--o{ labor_time_fact : "task time (workforce)"
  machine_ref ||--o{ machine_status_point : "time ledger (resources)"
  machine_ref ||--o{ energy_reading_fact : meters
  machine_ref ||--o{ maintenance_cost_fact : "maintenance"
  calculation_run ||--o{ production_cost_result : produces
  production_cost_result ||--o{ cost_line : "breakdown"
  calculation_run ||--o{ machine_period_result : produces
  calculation_run ||--o{ allocation_result : produces
  cost_pool ||--o{ allocation_result : "allocated by"
  allocation_rule ||--o{ allocation_result : "driver"
  labor_cost_rate ||--o{ cost_line : "rate version"
  machine_cost_rate ||--o{ cost_line : "rate version"
  downtime_reason ||--o{ downtime_reason : parent
  downtime_reason ||--o{ downtime_event : classifies
  machine_ref ||--o{ downtime_event : stops
  cost_adjustment }o--|| production_order_ref : adjusts
  calculation_run ||--o{ data_quality_issue : reports
  cost_period ||--o{ calculation_run : "freezes"
```

### 5.2 Table catalogue

| Group | Table | Purpose | Key constraints / indexes |
|---|---|---|---|
| Projections | `site_ref`, `item_ref`, `work_center_ref`, `workstation_ref`, `machine_ref`, `employee_ref`, `routing_ref`, `bom_ref`, `production_order_ref`, `work_order_ref`, `item_cost_ref`, `maintenance_work_order_ref`, `quality_defect_ref`, `maintenance_downtime_ref` | Read-only copies, version- or time-guarded | PK id; ix by site / order / workstation / machine |
| Source facts | `material_cost_fact` | Inventory ledger entries of production orders (signed consumption qty / value) | UQ (movement_id, entry_key); ix (order) |
| | `material_price_point` | Receipt / issue unit costs (price history) | UQ (movement_id, entry_key, source); ix (item, occurred_at) |
| | `production_output_fact` | Production records (signed good / scrap / rework) | UQ record_id; ix (order), (workstation, occurred_at) |
| | `labor_time_fact` | Completed task assignments (worked minutes) | PK assignment id; ix (work_order) |
| | `attendance_time_fact` | Working time per employee and day | PK record id; UQ (employee, work_date) ix |
| | `machine_status_point` | Status changes (the time ledger) | UQ (machine_id, at); ix (machine, at) |
| | `energy_reading_fact` | Energy meter readings with delta | UQ event id; ix (machine, at) |
| | `maintenance_cost_fact` | Maintenance labor / parts / external entries | UQ source_key; ix (machine, incurred_at) |
| Config | `cost_policy` | Base currency, precision, thresholds, OEE methodology (versioned) | PK tenant |
| | `status_classification` | Operational status → time class, category, planned, OEE treatment | UQ (tenant, status) |
| | `downtime_reason` | Hierarchical reason codes | UQ (tenant, code); FK parent; CK category |
| | `performance_calendar` | Weekly shift windows + closed dates per plant | UQ (site) |
| | `ideal_cycle_time` | Ideal seconds per unit by machine / work center / product | CK one of machine / work center; ix |
| Rates | `labor_cost_rate`, `machine_cost_rate`, `standard_cost`, `exchange_rate` | Effective-dated, approved | `EXCLUDE` overlap of active ranges per scope; CK amounts ≥ 0; CK method / energy rule |
| Periods | `cost_period` | Plant month open / closed | UQ (site, period) |
| Runs & results | `calculation_run` | Every calculation | CK status, type; ix (subject, current) |
| | `production_cost_result` | Order summary per run | UQ (run, order); partial UQ (order) WHERE is_current |
| | `cost_line` | Calculated cost lines | ix (result), (order, component), (machine), (occurred_at) |
| | `machine_period_result` | Time / OEE / utilization / cost per machine bucket | UQ (run, machine, bucket, bucket_start); partial UQ current |
| Downtime | `downtime_event` | Reconciled incident registry | UQ (machine, started_at); CK ended > started |
| Allocation | `cost_pool`, `allocation_rule`, `allocation_result` | Shared cost, driver, result | partial UQ (pool) WHERE current; CK amounts |
| Adjustments | `cost_adjustment` | Approved manual corrections | CK status; FK reverses |
| Quality of data | `data_quality_issue`, `recalculation_request` | Diagnostics, dirty queue | partial UQ open (subject, code); UQ (subject, day) |
| Numbering | `number_sequence` | DT- / ADJ- numbers | PK (tenant, kind) |

Retention: facts and results are kept for the life of the organization (calculation history is the
audit trail); superseded results remain queryable by run. Recalculation requests are deleted when done.

### 5.3 Integrity, indexing and transactional consistency

* Every fact insert is `ON CONFLICT DO NOTHING / DO UPDATE WHERE newer` on its source key (idempotent).
* A run writes its results, lines, issues and the `is_current` swap in **one transaction**; readers never
  see a half-written order cost.
* `EXCLUDE USING gist (tenant_id WITH =, scope_key WITH =, daterange(effective_from, effective_to, '[]') WITH &&) WHERE (status = 'active')`
  on rate tables.
* Results and facts: app role INSERT / SELECT / UPDATE of `is_current` only (append-mostly); no DELETE
  except the recalculation queue and the current-flag swap.

---

## 6. Report 6 — Service architecture and calculation engines

### 6.1 Internal modules (prompt §6 → files)

| Logical service | Module |
|---|---|
| 6.1 Cost management | `application/config.ts` (policy, classifications), `rates.ts`, `periods.ts`, `adjustments.ts` |
| 6.2 Production cost calculation | `application/order-costs.ts` + `domain/costing.ts` |
| 6.3 Material cost | `order-costs.ts` (material part), `analytics.ts` (price history, variances) |
| 6.4 Labor cost | `order-costs.ts` (labor part), `analytics.ts` (productivity) |
| 6.5 Machine operating cost | `domain/time-ledger.ts` + `order-costs.ts` / `machine-performance.ts` |
| 6.6 Maintenance cost | `analytics.ts` (maintenance views) over `maintenance_cost_fact` |
| 6.7 Allocation engine | `application/allocation.ts` + `domain/allocation.ts` |
| 6.8 Production performance | `analytics.ts` (efficiency) |
| 6.9 Machine performance & downtime | `machine-performance.ts`, `downtime.ts`, `domain/reliability.ts` |
| 6.10 OEE calculation | `domain/oee.ts` (pure engine) + `machine-performance.ts` |
| 6.11 Analytics | `analytics.ts`, `domain/kpis.ts` |
| 6.12 Integration | `consumers.ts`, `application/facts.ts`, `runs.ts` (queue) |

### 6.2 Calculation run lifecycle

`pending → running → completed | partially_completed | failed`, later `superseded` when a newer run of
the same subject completes. A run stores: type, subject, period, `method_version` (code constant per
engine), `config_version` (policy version), `inputs` (counts, as-of of every projection used, rate ids,
standard cost id, ideal cycle sources), `input_digest` (sha-256 of the canonical inputs), `reason`
(manual / event / schedule / recalculation), timings, error and issue counts. A completed run whose
digest equals the current run's is recorded as `superseded` immediately (no churn).

### 6.3 Recalculation

Consumers enqueue `recalculation_request(subject_type, subject_id, day)` whenever a fact or projection that
feeds a subject changes: order (material, output, labor, work order, allocation, adjustment, standard cost,
rate activation), machine-day (status point, correction, output, energy, rate activation). The job takes
batches with `FOR UPDATE SKIP LOCKED`, runs them, deletes the requests; failures retry with backoff.
Manual `POST …/calculate` runs synchronously for a single subject (≤ 50 subjects) and queues larger scopes.

### 6.4 Data quality validation

Codes: `MISSING_MATERIAL_VALUE`, `MISSING_EXCHANGE_RATE`, `MISSING_LABOR_RATE`, `MISSING_MACHINE_RATE`,
`MISSING_STANDARD_COST`, `MISSING_IDEAL_CYCLE_TIME`, `NO_TIME_DATA`, `UNKNOWN_STATUS_TIME`,
`PERFORMANCE_OVER_100`, `OPERATING_WITHOUT_OUTPUT`, `OUTPUT_WITHOUT_OPERATING`, `NEGATIVE_CONSUMPTION`,
`LABOR_EXCEEDS_ATTENDANCE`, `NO_ALLOCATION_BASIS`, `CLOSED_PERIOD_CHANGE`, `DOWNTIME_OVERLAP`,
`MISSING_ENERGY_DATA`. Severity error (metric not calculable) / warning (calculable, doubtful) / info.

### 6.5 Downtime registry and reconciliation

* **Resources status** (authoritative for machine time): entering a status whose class is not operating /
  idle / not scheduled opens an incident (`source = resources`, key machine + start); leaving it closes the
  incident. Category / planned flag default from the classification; a resources reason code is kept.
* **Maintenance downtime**: linked to the open or overlapping incident of the same machine (`source_refs`,
  `maintenance_work_order_id`); only when none overlaps does it create its own incident
  (`source = maintenance`).
* **Manual**: for machines / lines without status integration; refused when it overlaps an incident of the
  same machine (`DOWNTIME_OVERLAP`).
* Users classify (reason → category, planned), attach evidence, record resolution and verify (verifier ≠
  reporter). OEE time never comes from the registry when the ledger has data — the registry cannot double
  count availability losses.

---

## 7. Report 7 — API specification

Base `/api/v1/cost-performance`. Conventions as every service: JSON, problem+json errors with stable
`code`, `Idempotency-Key` on commands, `If-Match` on versioned updates, cursor pagination (`cursor`,
`limit`), plant filter `site_id`, period filter `from` / `to` (dates, plant time zone).

| Group | Endpoints |
|---|---|
| Dashboard / KPIs | `GET /dashboard`, `GET /kpi-definitions`, `GET /kpis` |
| Production costs | `GET /production-costs`, `GET /production-costs/orders/{orderId}`, `GET /production-costs/orders/{orderId}/history`, `POST /production-costs/calculate`, `GET /production-costs/variances`, `GET /production-costs/trends`, `GET /production-costs/products`, `GET /production-costs/operations` |
| Material / labor | `GET /material-costs`, `GET /material-costs/price-history`, `GET /material-costs/variances`, `GET /labor-costs`, `GET /labor-costs/productivity` |
| Machines | `GET /machine-performance`, `GET /machine-performance/{machineId}`, `POST /machine-performance/calculate`, `GET /machine-performance/reliability` |
| OEE | `GET /oee`, `GET /oee/trends`, `GET /oee/loss-analysis` |
| Downtime | `GET /downtime-events`, `POST /downtime-events`, `GET /downtime-events/{id}`, `POST /downtime-events/{id}/{classify|resolve|verify|close}`, `GET /downtime-analysis` |
| Maintenance / quality | `GET /maintenance-costs`, `GET /quality-costs` |
| Allocation | `GET/POST /cost-pools`, `GET/POST /allocation-rules`, `PATCH /allocation-rules/{id}`, `POST /allocation-runs`, `GET /allocation-runs/{id}` |
| Adjustments | `GET/POST /cost-adjustments`, `POST /cost-adjustments/{id}/{submit|approve|reject|reverse}` |
| Rates | `GET/POST /labor-rates`, `GET/POST /machine-rates`, `GET/POST /standard-costs`, `POST /{kind}/{id}/{submit|approve|reject|retire}`, `GET/POST /exchange-rates` |
| Configuration | `GET/PUT /policy`, `GET/PUT /status-classifications`, `GET/POST /downtime-reasons`, `PATCH /downtime-reasons/{id}`, `GET/PUT /calendars/{siteId}`, `GET/POST /ideal-cycle-times`, `PATCH /ideal-cycle-times/{id}` |
| Periods | `GET/POST /periods`, `POST /periods/{id}/{close|reopen}` |
| Runs / data | `GET /calculation-runs`, `GET /calculation-runs/{id}`, `GET /data-quality-issues`, `POST /data-quality-issues/{id}/resolve` |

Request / response schemas are Zod definitions in `packages/contracts/src/cost-performance.ts`
(published in OpenAPI by the service).

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.cost_performance.<entity>.<event>.v1`, transactional outbox, key = aggregate id)

| Event | When | Payload (main fields) |
|---|---|---|
| `production_cost.calculated` | Order run completed with changed digest | order, run, currency, actual / standard / planned totals, cost per unit, completeness |
| `production_cost.variance_detected` | \|variance vs standard\| > policy threshold | order, variance, variance %, threshold |
| `machine_performance.calculated` | Machine-day run completed | machine, bucket, A / P / Q / OEE, utilization, completeness |
| `machine_performance.oee_below_target` | OEE < policy target (complete data only) | machine, bucket, oee, target |
| `machine_performance.utilization_below_target` | utilization < target | machine, bucket, utilization, target |
| `downtime_event.recorded` / `classified` / `verified` / `closed` | Registry lifecycle | incident, machine, start / end, category, planned, reason |
| `cost_allocation.completed` | Allocation run | run, pool, amount, orders |
| `cost_rate.activated` | Rate / standard cost approved | kind, id, scope, effective range (no amounts) |
| `cost_adjustment.approved` | Adjustment approved / reversed | adjustment, order, amount |
| `cost_period.closed` / `reopened` | Period lifecycle | plant, period |
| `data_quality.issue_detected` | New error-severity issue | subject, code, message |

Delivery: at least once; consumers must dedupe by event id. Versioning: additive fields only within `v1`.

### 8.2 Consumed

| Topic | Events | Effect |
|---|---|---|
| organization site.state | state | `site_ref` |
| product-definition item / routing / bom state | state | refs |
| resources work_center / workstation / machine state | state | refs (machine workstations with assignment type) |
| resources machine.events | `status_changed`, `status_interval_corrected` (new), `meter_reading_recorded` | `machine_status_point`, downtime registry, `energy_reading_fact`; queue machine-days |
| production production_order.state, work_order.state | state | refs; queue order and machine-days |
| production production_record.events | `recorded`, `reversed` | `production_output_fact`; queue order + machine-day |
| inventory stock.events | `issued`, `received`, `movement_reversed` | `material_cost_fact` (order-linked issue / return / reversal), `material_price_point`; queue order |
| inventory item.events | `settings_updated` (with `standard_cost`) | `item_cost_ref` |
| workforce employee.state | state | `employee_ref` |
| workforce task_assignment.events | `completed` | `labor_time_fact`; queue order |
| workforce working_time.events | `recorded` | `attendance_time_fact` |
| maintenance work_order / labor / materials / cost / downtime events | lifecycle, `recorded`, `consumed` | `maintenance_work_order_ref`, `maintenance_cost_fact`, `maintenance_downtime_ref` + registry link |
| quality defect.events | `detected`, `dispositioned` | `quality_defect_ref` |

Consumer groups: `cost_performance.reference-data`, `.production`, `.inventory`, `.workforce`,
`.resources`, `.maintenance`, `.quality`. Idempotent (inbox + unique source keys), retried, dead-lettered.

### 8.3 Prompt events that have no source yet (contracts, not invented data)

`ProductionTimeRecorded`, `MachineOperatingTimeRecorded` → derived (task time, status ledger).
`MachineEnergyConsumptionRecorded` → meter readings of type `energy`. `EmployeeLaborRateUpdated` →
none (rates are owned here). `ProductionSchedulePublished` → planning `schedule.published` /
`schedule.released`, consumed by group `cost_performance.planning`: the published operations are kept
in `schedule_ref` / `schedule_operation_ref` and become the planned time when the policy's planned-time
basis is `schedule`. A machine-day with no published schedule, or one whose operations are only planned
at work-center level, falls back to the calendar (or status) basis with an info issue
`NO_SCHEDULE` / `SCHEDULE_NOT_MACHINE_LEVEL`, so the run states which basis it used.

### 8.4 Finance / ERP integration contract (consumed; no finance module publishes yet)

Contracts live in `packages/contracts/src/finance.ts` (`FINANCE_EVENTS`, `FINANCE_TOPICS`, payload
schemas) and are consumed by group `cost_performance.finance`. Every handler is idempotent on the finance
reference; a reference this service has not synchronized yet (order, item, plant) throws so the event is
retried instead of being dropped. Finance-owned rows carry `source = 'finance'`, show a FINANCE badge and
refuse local actions (`FINANCE_OWNED`).

| Event | Maps to |
|---|---|
| `mom.finance.exchange_rate.updated.v1` {from, to, rate, effective_date} | `exchange_rate` (source `finance`) |
| `mom.finance.standard_cost.updated.v1` {item, site, components, effective_from} | `standard_cost` (status active, source `finance`, no local approval) |
| `mom.finance.period.closed.v1` {site, period} | `cost_period` close |
| `mom.finance.cost_adjustment.posted.v1` {order, amount, reason} | `cost_adjustment` approved (source `finance`) |
| `mom.finance.overhead.posted.v1` {site, period, pool type, amount} | `cost_pool` |

Outbound: `production_cost.calculated` is the ERP cost export feed.

---

## 9. Report 9 — Roles, permission matrix and security

### 9.1 Permissions (`cost_performance.*`)

| Permission | Scope | Meaning |
|---|---|---|
| `cost.read` | site | Order cost totals, cost per unit, variances, trends |
| `cost_breakdown.read` | site | Component lines, material / machine / overhead drill-down, run history |
| `labor_cost.read` | site | Labor cost aggregated per order / operation |
| `compensation.view` | site | Employee-level labor lines and employee-scoped rates |
| `performance.read` | site | Machine time, utilization, OEE, downtime, reliability |
| `downtime.record` | site | Record and classify downtime, attach evidence, resolve |
| `downtime.verify` | site | Verify downtime incidents |
| `rate.read` | org | View machine rates, standard costs, exchange rates |
| `rate.manage` | org | Create / submit / retire rates, standard costs, exchange rates |
| `rate.approve` | org | Approve / reject rates and standard costs |
| `calculation.run` | site | Run cost and performance calculations |
| `adjustment.create` | site | Draft and submit cost adjustments |
| `adjustment.approve` | site | Approve, reject, reverse adjustments |
| `allocation.manage` | site | Cost pools, allocation rules and runs |
| `period.manage` | site | Create, close and reopen cost periods |
| `period.recalculate_closed` | site | Recalculate subjects in a closed period (with reason) |
| `config.manage` | org | Policy, classifications, reasons, calendars, ideal cycle times |
| `report.read` | site | Dashboard, analytics, KPI values |
| `report.export` | site | CSV exports |
| `audit.read` | org | Calculation inputs and audit trail |

### 9.2 Matrix (✔ granted)

| Role | cost | breakdown | labor | compensation | perf | downtime rec / verify | rate read / manage / approve | calc | adj create / approve | alloc | period | config | report / export |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| admin, cost_performance_administrator | ✔ | ✔ | ✔ | ✔ (admin only) | ✔ | ✔ / ✔ | ✔ / ✔ / – | ✔ | – / – | ✔ | ✔ | ✔ | ✔ / ✔ |
| cost_manager | ✔ | ✔ | ✔ | ✔ | ✔ | – | ✔ / ✔ / ✔ | ✔ | ✔ / ✔ | ✔ | ✔ (+closed) | – | ✔ / ✔ |
| finance_manager | ✔ | ✔ | ✔ | ✔ | ✔ | – | ✔ / ✔ / ✔ | ✔ | ✔ / ✔ | ✔ | ✔ (+closed) | – | ✔ / ✔ |
| cost_analyst | ✔ | ✔ | ✔ | – | ✔ | – | ✔ / – / – | ✔ | ✔ / – | – | – | – | ✔ / ✔ |
| factory_manager | ✔ | ✔ | ✔ | – | ✔ | ✔ / ✔ | ✔ / – / – | ✔ | – / ✔ | – | – | – | ✔ / ✔ |
| maintenance_manager | – | – | – | – | ✔ | ✔ / ✔ | – | ✔ | – | – | – | – | ✔ / – |
| maintenance_planner, supervisor | – | – | – | – | ✔ | ✔ / – | – | – | – | – | – | – | ✔ / – |
| quality_manager, quality_engineer, planner | ✔ | – | – | – | ✔ | – | – | – | – | – | – | – | ✔ / – |
| read_only | ✔ | – | – | – | ✔ | – | – | – | – | – | – | – | ✔ / – |

(admin holds every permission; `cost_performance_administrator` holds config + reads but not approvals.)

### 9.3 Security rules

Tenant RLS and plant RLS on every plant-owned row; reads run in `principalScope(principal, permission)`.
Separation of duties on rates, standard costs and adjustments (approver ≠ submitter) and downtime
verification (verifier ≠ reporter). Employee-level data stripped in the application layer unless
`compensation.view` holds for that plant. Agents (`actor.type = agent`) are refused approval commands
(`AGENT_CANNOT_APPROVE`) and may never modify facts (no such command exists). Every command is audited
by the bus, including denials.

---

## 10. Report 10 — KPI definitions

All KPIs are defined in `domain/kpis.ts` (served at `GET /kpi-definitions`): formula, sources,
frequency, dimensions, period, completeness rule, interpretation. Summary:

| KPI | Formula | Basis / denominator | Completeness |
|---|---|---|---|
| Total production cost | Σ actual_total of current order results with activity in period | base currency | orders with complete data / all |
| Cost per unit | actual_total / finished good qty | per order, product | requires good qty > 0 |
| Material / labor / machine / overhead % | component / actual_total × 100 | same orders | components not null |
| Cost variance vs standard (planned) | actual − standard (planned) | orders with a standard (plan) | standard present |
| Cost efficiency | standard for actual output / actual × 100 | — | standard present |
| Material price / usage variance | §4.2 | per item | std price present |
| Labor cost per unit, hours per unit | labor / good, hours / good | — | rate present |
| Labor productivity | good qty / direct labor hours | — | hours > 0 |
| Overtime premium % | overtime premium / labor cost × 100 | — | attendance present |
| Machine operating cost per hour / unit | machine cost / operating h, / good units | per machine | rate present |
| Energy cost per unit | energy cost / good units | — | meters present |
| Maintenance cost per operating hour | maintenance cost / operating h | per machine | time data present |
| Maintenance % of production cost | maintenance / total production cost × 100 | plant, period | — |
| Preventive share | preventive / (preventive + corrective + breakdown) maintenance cost | — | — |
| Output achievement | finished good / planned qty × 100 | per order | — |
| Production rate | good units / operating h | per machine | — |
| Cycle time variance | actual s/unit − ideal s/unit | per machine, product | ideal present |
| Lead time | actual end − actual start (orders completed) | — | dates present |
| Machine utilization | operating / scheduled × 100 (policy: or / calendar) | stated in the result | time data |
| Downtime, frequency, average duration | Σ duration, count, Σ / count | planned and unplanned separately | — |
| MTBF / MTTR | §4.5 | equipment breakdowns | — |
| Scrap rate / rework rate | scrap / (good + scrap + rework); rework / same | first-pass records | — |
| Scrap cost, rework cost, COPQ | §4.2 | — | rework is estimated |
| Availability, Performance, Quality, OEE | §4.3 | planned production time | ideal, counts, time |
| Availability / performance / quality loss | seconds per §4.3 | — | — |

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Roadmap

| Phase | Scope | Status |
|---|---|---|
| K1 Cost data foundation | Service, schema, projections and facts, policy, classifications, periods, runs, data quality, contracts, permissions, infra | This delivery |
| K2 Production cost tracking | Material, labor, machine cost; order results and lines; standard / planned; variances; adjustments; rates and approvals | This delivery |
| K3 Operational performance | Time ledger, utilization, downtime registry with reconciliation, MTBF / MTTR | This delivery |
| K4 Quality loss costs | Scrap loss, rework estimate, COPQ, defect projection | This delivery |
| K5 OEE | Engine, configuration, machine / line / plant / shift / day aggregation, loss analysis | This delivery |
| K6 Allocation and analytics | Pools, rules, runs (machine / labor hours, quantity, direct cost); dashboard; KPI catalog | This delivery (basic) |
| K7a | Schedule-based planned time (§8.3); finance integration consumers (§8.4); cost & performance insights — statistical anomaly detection, agent submissions, human decisions (§12.4); editable status classification; browser suite | Delivered (second pass) |
| K7b | Workflow & Approval adoption for rates and adjustments; cost centers; batch / lot cost views; activity-based costing; materialized monthly snapshots; PDF exports; LLM-generated explanations of insights | Roadmap |

### 11.2 Testing strategy

* **Unit (pure engines):** OEE formula incl. the 83.79 % example, missing data → null, performance > 100 %
  flagged; time ledger clipping, classification, overlapping manual intervals merged; costing (labor with
  burden / overtime share, machine hourly vs metered vs hybrid without double counting, material
  variances, scrap loss not added); allocation residue and zero driver; reliability; currency conversion
  and rounding; KPI catalog completeness.
* **Integration (PostgreSQL):** schema drift; projections through consumers; end-to-end order cost with
  partial issue, return, reversal and late valuation; multi-employee and multi-order labor; machine cost
  hourly vs energy; maintenance cost aggregation; duplicate event delivery; downtime reconciliation
  (resources + maintenance + manual overlap); machine-day OEE with complete / missing data and product
  ideal cycle times; shift buckets; allocation; rate approval with SoD and overlap; period closure;
  recalculation after reversal supersedes the previous run; plant isolation; compensation masking.
* **Web:** typecheck + lint; Playwright suite `e2e/cost-performance.e2e.ts` replays a world recorded by
  the integration test (`CAPTURE_BROWSER_FIXTURES`), so every screen renders real service responses
  rather than hand-written mocks.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Contracts | `packages/contracts/src/cost-performance.ts` (bodies, queries, views, events); `MACHINE_EVENTS.METER_READING_RECORDED` and `STATUS_INTERVAL_CORRECTED` |
| Other services (additive, §1.3) | inventory `item.settings_updated` carries `standard_cost`; resources emits `status_interval_corrected` on reason assignment and reclassification; organization migration `0013_cost_performance_permissions` (20 permissions, 4 system roles, grants per §9.2) + `SYSTEM_ROLES`; service-kit role template `cost_controller` |
| Service | `services/cost-performance` on :8112 — migration `0001` (schema `cost_performance`, tenant + plant RLS, exclusion constraints on active rate ranges), 7 consumer groups (§8.2), 26 commands, ~60 endpoints (§7) including the CSV export, maintenance job (rolling machine-days every 15 min + recalculation queue with back-off) |
| Engines | order costing (material ledger value, labor rate × hours with burden / allowance / overtime share, machine time from the status ledger split among concurrent work orders, energy, allocation, adjustments, standard / planned, variances, scrap loss, rework); machine-day and shift OEE against the calendar; downtime registry reconciled with resources and maintenance; allocation with residue to the largest driver |
| Web | `api/costPerformance.ts`, `components/CostParts.tsx`, `pages/CostPerformancePages.tsx` (overview, production costs + detail + CSV, material, labor, maintenance, scrap & rework) and `pages/CostPerformanceOpsPages.tsx` (machines + detail, OEE, downtime with drawer actions, allocation, adjustments, calculations & data quality, settings with 11 tabs); 13 navigation entries |
| Platform | DB init (`mom_cost_performance` + `_test`, roles `cost_performance_app/_system`), Supabase bootstrap, Kong route, docker-compose (migrate / api / relay / consumers / jobs), CI image, Vite proxy (`MOM_COST_PERFORMANCE_URL`), ESLint service boundaries, README |

Charts follow the platform palette (`viz.css`). The four cost components use categorical slots 1–4,
validated with the data-viz validator (adjacent CVD ΔE ≥ 11.8 light / 11.1 dark, normal-vision ≥ 21);
light-mode slots 2–4 are below 3:1 contrast, so every component bar ships with a legend carrying the
amounts and a table of exact values.

### 12.2 Tests

| Suite | Result |
|---|---|
| `cost-performance/test/domain.test.ts` — spans, buckets, time ledger (status and manual fallback), OEE incl. missing ideal time / >100 % / invalid counts, labor / machine / energy / material variance / scrap / rework formulas, currency conversion and no-silent-zero sums, allocation residue, calendars (overnight, closed dates, time zones, overlaps), classification, reliability, lifecycles, KPI catalog, schedule basis (spans, work-center-only fallback), robust z-score (median / MAD, MAD = 0 fallback, minimum samples, practical-size floor, direction) | 34 passed |
| `cost-performance/test/cost-performance.int.test.ts` — Drizzle model vs database, configuration reads, order costed from facts fed through the consumers (material 1 000 + labor 160 + machine 350 = 1 510), idempotent recalculation, CSV export, missing rates reported (not zero), adjustment with SoD applied by the maintenance job (1 560), allocation by output recalculated into the order (overhead 200), compensation masking, plant isolation, downtime from machine status + overlap refusal + verification, machine-day OEE = 7/8 × 6/7 × 0.95, period close / reopen with reason, dashboard and KPIs; schedule-based availability 5/6 with version guard and release fallback (the run records the basis it fell back to; issues filtered by `run_id`); finance events (rate, standard, period close, adjustment, overhead; idempotent; unsynchronized order retried); insights detect / idempotent / evidence / acknowledge / dismiss / agent cannot decide / visibility / once per plant-day; browser-world capture | 16 passed, 1 capture skipped |
| `apps/web/e2e/cost-performance.e2e.ts` — all 16 routes render from the recorded world; settings tabs; classification edit sends every row; schedule basis offered; insight decisions and detection; overview → insights; finance badge without local actions; run drawer from the runs list, the machine-day (basis used) and the order (and back to the production order); observations recorded from an order and plant-wide, with fact validation and the confidence sent as a ratio; an order not calculated yet explained and calculated on request | 28 passed |
| organization `access.test.ts` (roles and grants exist, SoD-relevant splits) | 23 passed |
| resources, inventory unit suites (unchanged behaviour) | 17 + 13 passed |
| web unit tests; `tsc`; `vite build` | 14 passed; clean; built |
| ESLint (service, organization, web) and Prettier on all changed files | clean |

Integration tests run against local Postgres (`MOM_TEST_DB_HOST=[::1]:5433`), never Supabase.

### 12.3 Known gaps and follow-ups

- No finance / ERP module publishes the §8.4 events yet; the consumers are exercised by the integration
  test only.
- Insights are statistical (detector `k-1.0`); agents can submit findings through `POST /insights` but
  no LLM agent is wired up, and findings are never acted on without a human decision.
- Items of K7b (§11.1) remain roadmap.
- Unrelated to this section: the planning browser tests are timing-sensitive when run with 3–4
  workers (they pass on their own).

### 12.4 Second pass — what was added

| Area | Delivered |
|---|---|
| Schedule-based planned time | Contract basis `schedule`; migration `0002` (`schedule_ref`, `schedule_operation_ref`); consumer of planning `schedule.published` / `released` with version guard; machine-days re-queued only when the policy uses the schedule; run inputs record the basis and the schedules used; methodology formula `scheduled_time` |
| Finance integration | `contracts/finance.ts`; consumer group `cost_performance.finance`; `source` / `source_reference` on standard cost, adjustment and pool with unique finance references; finance rows are read-only locally (`FINANCE_OWNED`) |
| Insights (AI features) | Table `cost_insight` (fingerprint-unique) and `insight_detection` (once per plant-day); detectors `unit_cost_outlier` (item history 180 days, robust z ≥ 3.5 and ≥ 15 %), `cost_variance` (policy threshold), `oee_drop` and `downtime_spike` (previous 28 days), `material_price_jump` (receipts, ≥ 20 %); evidence and suggested actions on every finding; auto-resolve when no longer detected; maintenance job runs detection for yesterday; `POST /insights` for agent / user submissions, decisions (acknowledge / dismiss with reason / resolve) by humans only; kind-based visibility (cost vs performance permission) |
| Web | Editable status classification (time class, planned flag, add status, save all rows); policy offers the schedule basis; insights page and open-insights panel on the overview; FINANCE badges on pools, rates and adjustments |
| Web — tracing and links | Calculation run drawer (`components/CostRunDrawer.tsx`): what the run was calculated from in words per run type — for a machine-day the planned-time basis it actually used, flagged when it fell back from the schedule — its issues (`GET /data-quality-issues?run_id=`), the runs it replaced or was replaced by, and the raw inputs; opened from the runs list, each data-quality issue, each machine-day and the order cost (current run and history). Order cost ↔ production order and machine performance ↔ machine record links (shown with the read permission of the other side); an order without a calculation says so and offers *Calculate now* instead of an error. *Record an observation* (insights page, order cost, machine performance): plant, subject (plant, order, machine, item), severity, rationale, facts, confidence, suggested next step |
| Bugs found by the visual review | recalculation after an allocation failed (`uom = 'good_quantity'` exceeded `varchar(10)`; now `h` / order unit, the driver goes to notes) — hidden because the test helper counted only give-ups, it now fails on any retry; the job's `last_error` now leads with the database message; KPI *production cost efficiency* included orders without a standard in the denominator (17.8 % instead of 91.2 %); ratio KPIs showed as `0.44 ratio` instead of a percentage; a single-point trend chart drew nothing and repeated its date label |
