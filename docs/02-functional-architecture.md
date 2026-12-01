# Report 2 — Functional Architecture

## 2.1 Critique of the proposed module list

The ten proposed modules are a good starting point. Before architecting them, we made the following changes:

| Issue | Change |
|-------|--------|
| **Module 1 mixes two lifecycles.** Engineering master data (BOM, routing) changes rarely and is versioned. Production orders change by the minute. | Split into **Product & Process Definition** (master data) and **Production Execution** (transactions). |
| **"Work orders" is ambiguous.** It is used for both production operations and maintenance jobs. | Vocabulary: **Production Order** → **Operations** (per routing step). **Maintenance Work Order (MWO)** is only for maintenance. Never "work order" alone. |
| **Workflow & Approvals is not a business module.** Every module needs it. | Promoted to a **platform capability** (engine plus policy configuration). Domain modules declare *approval points*. |
| **Cost & Performance mixes two concerns.** OEE/KPIs are near-real-time operational metrics; costing is a financial roll-up. | Split into **Performance (OEE/KPIs)** and **Costing**. They share a single module in v1 but have separate sub-domains. |
| **Work centers live in no module.** | Placed in **Manufacturing Resources** together with machines. A work center is the *planning* resource; a machine is the *physical* asset. |
| **Missing: demand.** MTO needs to know *why* an order exists. | Added **Demand** (sales-order lines and forecasts imported from ERP) inside Planning. |
| **Missing: traceability/genealogy.** It is listed as a feature in three modules, so nobody owns it. | Owned by **Inventory & Materials** (lot/serial and genealogy graph). Production *writes* genealogy links through consumption and output. |
| **Missing: shop-floor terminal.** | Added as a **dedicated frontend surface**, not a module. It uses Production, Resources, Workforce and Quality APIs. |
| **Missing: documents / work instructions.** | Platform **Documents** service, with controlled revisions for SOPs and work instructions attached to routing operations. |
| **Missing: integration hub & edge ingestion.** | Platform **Integration Hub** (connectors, mappings, sync jobs) plus the **Edge Connector** (separate deployable). |
| **Missing: organisation/factory model.** | Platform **Organisation & Site Model** (ISA-95 hierarchy). |
| **Machine "sensor data" inside Asset module** risks turning the transactional DB into a historian. | Resources stores **derived state** (state intervals, counters, alarms). Raw telemetry goes to a **time-series store**. |
| **Procurement duplicates ERP** for many customers. | Procurement is **optional/configurable**: "MOM-led" (full requisition → PO → receipt) or "ERP-led" (POs imported, only receipts done in MOM). |
| **Workforce risks becoming an HRMS.** | Scope is operational only: skills, certifications, shifts, availability, assignments, labor time. The employee master can be synced from the HRMS. |

## 2.2 Final module map

```mermaid
flowchart TB
  subgraph PLATFORM["Platform Core (reusable, domain-agnostic — shareable with FSM)"]
    IAM[Identity & Access<br/>users, roles, scopes, agent principals]
    ORG[Organisation & Site Model<br/>tenant → enterprise → site → area → line]
    WF[Workflow & Approvals<br/>state machines, approval policies, escalations]
    CMD[Command, Event & Audit Infrastructure<br/>outbox, event store, audit log]
    DOC[Documents & Attachments]
    NOTIF[Notifications]
    CFG[Configuration<br/>UoM, calendars, numbering, reason codes, custom fields]
    INT[Integration Hub<br/>connectors, mappings, webhooks]
  end

  subgraph DOMAIN["Manufacturing Domain Modules"]
    PPD[1. Product & Process Definition<br/>items, BOM, routing, instructions]
    RES[2. Manufacturing Resources<br/>work centers, machines, state, downtime]
    WFM[3. Workforce Operations<br/>operators, skills, shifts, labor]
    INV[4. Inventory & Materials<br/>stock, lots, reservations, genealogy]
    PEX[5. Production Execution<br/>orders, operations, WIP, reporting]
    MNT[6. Maintenance<br/>MWOs, PM, spare parts]
    QMS[7. Quality<br/>inspections, NCR, CAPA]
    PRC[8. Procurement<br/>requisitions, POs, receipts, suppliers]
    PLN[9. Planning & Scheduling<br/>demand, MRP-lite, capacity, schedule]
    PERF[10. Performance & Costing<br/>OEE, KPIs, actual cost]
  end

  subgraph SURFACES["User & System Surfaces"]
    WEB[Back-office Web App]
    SFT[Shop-Floor Terminal PWA]
    MOB[Mobile: stores & maintenance]
    API[Public REST API + Webhooks]
    AGW[Agent Gateway — Phase 6]
    EDGE[Edge Connector — Phase 5]
  end

  DOMAIN --> PLATFORM
  SURFACES --> DOMAIN
```

### Module dependency graph (who may call whom)

Dependencies are **acyclic**. Lower modules never call higher ones; they publish events that higher modules subscribe to.

```mermaid
flowchart BT
  CFG_ORG["Platform Core"]
  PPD[Product & Process Def] --> CFG_ORG
  RES[Resources] --> CFG_ORG
  WFM[Workforce] --> CFG_ORG
  INV[Inventory] --> PPD
  PEX[Production Execution] --> PPD & RES & WFM & INV
  MNT[Maintenance] --> RES & WFM & INV
  QMS[Quality] --> PPD & INV & RES
  PRC[Procurement] --> PPD & INV
  PLN[Planning] --> PEX & PRC & INV & RES & WFM & MNT
  PERF[Performance & Costing] --> PEX & RES & MNT & QMS & INV
```

Note the deliberate inversions handled by events:

- Production does not call Quality. Quality subscribes to `OperationCompleted` to create in-process inspections, and Production reads inspection *holds* through a small query interface that Quality exposes.
- Resources does not call Maintenance. Maintenance subscribes to `MachineBreakdownReported`.

---

## 2.3 Platform Core capabilities

| Capability | Responsibilities | Key design points |
|-----------|-----------------|-------------------|
| **Identity & Access** | Users, groups, roles, permissions, **scopes** (site/area/line), service and agent principals, API keys, shop-floor badge/PIN login | RBAC + scope (ABAC-lite). Permissions are named `module.resource.action`, e.g. `production.order.release`. Agents are principals with their own role sets (Report 5). |
| **Organisation & Site Model** | ISA-95 role-based equipment hierarchy: Tenant → Enterprise → Site → Area → (Production Line \| Process Cell \| Storage Zone) → Work Center → Work Unit | Every operational record carries `site_id`, which drives scoping, calendars, time zones and data partitioning. |
| **Workflow & Approvals** | (a) Code-defined state machines for domain entities. (b) **Configurable approval policies**: condition → approver rule → SLA → escalation. (c) Generic `ApprovalRequest` entity with history. | Domain modules declare approval *points* (e.g. `purchase_order.approve`, `production_order.release`, `material.substitute`). Tenants configure *whether* and *who*. Approvals can be requested by humans, rules or agents. |
| **Command/Event/Audit** | Command bus with idempotency and optimistic concurrency; transactional outbox; event catalog; immutable audit log | Covered in depth in Reports 3–5. |
| **Documents** | Files, versions, controlled documents (draft → approved → effective → obsolete), linking to any entity | S3-compatible storage. Work instructions are controlled documents. |
| **Notifications** | In-app, email, push, (later) SMS/Teams/Slack; subscription rules by event type and scope | Fed from domain events. Escalations come from approval SLAs. |
| **Configuration** | Units of measure and conversions, **production calendars** (shifts, holidays), numbering sequences, **reason code catalogs** (downtime, scrap, rework, hold), custom fields (JSON-schema validated) | Reason codes are hierarchical and standardised. They are crucial for AI. |
| **Integration Hub** | Connector registry, field mappings, sync jobs, inbound/outbound message log, retry/dead letter, webhooks | See Report 3 §3.8. |

---

## 2.4 Domain modules

Each module is described using the same template: **Problem · Why · How it works · Entities · Workflows · APIs · Integrations · Dependencies · Future intelligence**.

### Module 1 — Product & Process Definition

- **Problem:** Production can't run without an agreed definition of *what* to make (BOM) and *how* (routing). These definitions are often spread across CAD files and spreadsheets.
- **Why:** It is the master data that every order, plan, cost and trace depends on. Errors here multiply downstream.
- **How it works:**
  - **Item** is the single master for everything that is stocked or made: raw, component, semi-finished, finished, spare, consumable, packaging and tooling. It carries `item_type`, base UoM, tracking mode (`none | lot | serial`), procurement type (`make | buy | both`), shelf life and default locations.
  - **Variants** use *item templates + attributes* (e.g. size, colour, material grade). Each variant is a full Item, so transactions stay simple.
  - **BOM** is versioned with effectivity dates and a status (`draft → approved → active → obsolete`). Lines carry component item, quantity per, UoM, scrap factor, **consumption operation** (which routing step consumes it), issue method (`manual | backflush`) and **line type** (`component | co_product | by_product`). Co/by-products are reserved for the process pack.
  - **Multi-level** BOMs work by component items that themselves have BOMs. Phantom BOMs (kits) are supported with a flag.
  - **Routing** is versioned. It is an ordered list of **Routing Operations**, each with work center (or work-center group), setup time, run time per unit (or rate), queue/move times, required skill, work instructions, inspection checkpoint reference and whether it is a reporting point. Simple sequential routings come in v1. Parallel/alternate operations come in Phase 4 using a predecessor list.
  - A **Manufacturing Definition** links item + BOM version + routing version. It is what a production order is created from. This lets one item have alternative ways of making it.
  - **Engineering Change (ECO-lite):** BOM and routing changes go through draft → approval → effective date. Open orders keep their **snapshot** (see Production Execution).
- **Entities:** Item, ItemTemplate, ItemAttribute, UoMConversion, BOM, BOMLine, Routing, RoutingOperation, ManufacturingDefinition, WorkInstruction (Document link), EngineeringChange.
- **Workflows:** create item → create BOM draft → create routing draft → approve (approval point `bom.approve`) → activate → available for orders.
- **APIs:** `GET/POST /items`, `/boms`, `/boms/{id}/explode?qty=&date=` (multi-level explosion), `/routings`, `/manufacturing-definitions`, `POST /boms/{id}/approve`, `/where-used?item_id=`.
- **Integrations:** Import from ERP item master or PLM (CSV/REST). Export item master to ERP when MOM-led.
- **Dependencies:** Platform (UoM, documents, approvals).
- **Future intelligence:** Standard times feed scheduling optimisation. Learned actual run times (from execution history) can propose routing time updates as **recommendations**. Alternate BOM/routings give optimisers degrees of freedom.

### Module 2 — Manufacturing Resources (Work Centers, Machines & Assets)

- **Problem:** Factories need a single truth about which resources exist, what they can do, and what state they are in *right now*.
- **Why:** Planning needs capacity, execution needs availability, maintenance needs the asset register, and OEE needs state history.
- **How it works:**
  - **Work Center** = a schedulable capacity unit (e.g. "Laser cutting", "Assembly cell 2"). It has a calendar, capacity (number of parallel units × efficiency), cost rates (machine/hour, labor/hour, overhead) and capabilities. **Work Center Groups** allow routing to "any press brake".
  - **Machine / Equipment** = a physical asset with specifications, manufacturer, serial, install date, criticality (A/B/C), location in the site hierarchy, parent/child (component assets), meters (operating hours, cycles) and documents. A machine *belongs to* zero or one work center. Non-production assets such as compressors and forklifts also live here for maintenance.
  - **Capabilities** (e.g. `bend_max_length=3000mm`, `material=steel`) are typed key-values. Routing operations can require capabilities. Constraints like these are used by optimisers later.
  - **Machine state model:** every machine has a current **operational state** from a fixed, cross-industry set: `RUNNING, IDLE, SETUP, PLANNED_STOP, UNPLANNED_STOP, MAINTENANCE, OFFLINE/UNKNOWN`. Customers can add sub-states. State changes come from operators (terminal), maintenance (MWO start/complete) or the edge connector (Phase 5). They are stored as **state intervals** (start, end, state, reason code, source).
  - **Downtime events** are unplanned or planned stop intervals with a reason code, a comment, and linked MWO/production order. A stop longer than a configurable threshold must be given a reason code by the operator.
  - **Counters/meters:** hours and cycles, used for meter-based PM.
- **Entities:** WorkCenter, WorkCenterGroup, Machine, MachineCategory, Capability, MachineCapability, MachineStateInterval, DowntimeEvent, Meter, MeterReading, AssetDocument (link).
- **Workflows:** register machine → assign to work center/line → commission (`commissioning → active`) → state changes during operations → decommission.
- **APIs:** `/work-centers`, `/machines`, `/machines/{id}/state` (GET current), `POST /machines/{id}/state-changes` (command), `/machines/{id}/downtime`, `/machines/{id}/meter-readings`, `/machines/availability?from=&to=`.
- **Integrations:** Edge connector posts state changes and counters (Phase 5). Import of asset register from existing CMMS/ERP.
- **Dependencies:** Platform (site model, calendars, reason codes).
- **Future intelligence:** State intervals and meter histories are the foundation for predictive maintenance, anomaly detection and digital twins. The capability model enables constraint-based scheduling.

### Module 3 — Workforce Operations

- **Problem:** Supervisors need to know who is available and qualified for which operation. Factories need actual labor time per order for costing and performance.
- **Why:** Labor is usually a binding constraint alongside machines. Skill and certification compliance is a safety and quality requirement.
- **How it works:**
  - **Worker** = an operational profile linked (optionally) to a platform User and to an HRMS employee ID. Not everyone on the floor has a login: operators can authenticate on shared terminals with a **badge/PIN**.
  - **Skills & certifications** with proficiency levels (0–4) and expiry dates. Routing operations and MWO task types can require skills. **Assignment validation** blocks or warns (configurable) when a worker lacks a valid certification.
  - **Shift patterns** (e.g. 3×8, 2×12 rotating) generate **shift instances** per site. **Rosters** assign workers to crews/shifts. **Availability** = roster − leave (imported) − already assigned.
  - **Attendance**: clock-in/out is imported from a time-and-attendance system or captured on the terminal (simple mode).
  - **Labor time logs**: append-only records of `worker × activity (production operation | MWO | indirect) × start/end`. These come from operation start/stop on the terminal. Overtime is flagged against the shift definition (we flag; payroll calculates).
- **Entities:** Worker, Crew, Skill, WorkerSkill, Certification, ShiftPattern, ShiftInstance, RosterAssignment, AttendanceRecord, LaborTimeLog, IndirectActivityType.
- **Out of scope:** payroll, leave approval, recruitment, performance reviews.
- **APIs:** `/workers`, `/workers/{id}/skills`, `/shifts`, `/rosters`, `/workforce/availability?site=&from=&to=&skill=`, `POST /labor-logs:clock-on`, `POST /labor-logs:clock-off`.
- **Integrations:** HRMS sync (employees, leave), T&A devices (CSV/REST), payroll export (worked hours by pay code).
- **Dependencies:** Platform (IAM, calendars).
- **Future intelligence:** Skill matrices plus availability let a Workforce Agent build optimised assignments. Labor logs support learning curves and productivity models.

### Module 4 — Inventory & Materials

- **Problem:** Production stops when materials are missing. Traceability fails when issues aren't recorded by lot.
- **Why:** Material is typically 40–70% of product cost. Correct stock is a precondition for any planning.
- **How it works:**
  - **Locations** are hierarchical: Site → Warehouse → Zone → Bin. Special location types: `receiving`, `quarantine`, `wip` (one per work center or line), `scrap`, `in_transit`, `supplier_consignment`.
  - **Inventory Transaction ledger** (append-only): every movement is a transaction with type (`receipt, issue, return, transfer, adjust, scrap, production_output, count_adjust`), item, lot/serial, qty, UoM, from/to location, unit cost snapshot, **source document reference** (PO receipt, production order, MWO, NCR) and actor. Corrections are made by **reversing transactions**, never edits.
  - **Stock balances** are a projection: (item, location, lot, status) → on-hand. They are updated in the same DB transaction as the ledger insert, with row-level locking on the balance row to prevent negative stock races.
  - **Lots** carry status (`quarantine | available | blocked | rejected | expired`), manufacture/expiry dates, supplier lot and certificate attachments. **Serial units** are tracked individually when the item is serial-tracked.
  - **Reservations** (soft allocation of qty to a demand: production order material line, MWO spare part, transfer) give `available = on_hand − reserved − blocked`. They can be item-level or lot-specific.
  - **Genealogy:** every `production_output` transaction is linked to the `issue` transactions of the same production order (or operation) as **genealogy edges** (consumed lot/serial → produced lot/serial). Forward and backward trace are graph traversals over these edges (recursive CTE in Postgres).
  - **Valuation integration:** the MOM keeps a moving-average or standard unit cost per item for costing. **Financial inventory valuation stays in the ERP**, which we feed with movement summaries.
  - **Cycle counts:** count tasks → counted qty → variance → adjust (approval point if over threshold).
- **Entities:** Warehouse, Location, Lot, SerialUnit, InventoryTransaction, StockBalance (projection), Reservation, GenealogyLink, CountTask, ReorderPolicy.
- **Workflows:** receive → (inspect) → put away → reserve for order → pick/issue to WIP → consume → output received → transfer to FG.
- **APIs:** `/stock?item=&site=&location=`, `/stock/availability` (on-hand/reserved/available/incoming), `POST /inventory/receipts|issues|transfers|adjustments|returns`, `/reservations`, `/lots/{id}`, `/lots/{id}/trace?direction=backward|forward`.
- **Integrations:** ERP (movements export, item costs), WMS (movements exchange), barcode/label printing (ZPL templates), scanners.
- **Dependencies:** Product & Process Definition (items), Platform.
- **Future intelligence:** The movement ledger plus reservations are the base for demand forecasting, safety stock optimisation and shortage prediction. Genealogy supports quality root-cause models.

### Module 5 — Production Execution

- **Problem:** Turning a demand into finished goods through a sequence of operations, while knowing at every moment where the work is, what was consumed and what was produced.
- **Why:** It is the core MES function and the reason the product exists.
- **How it works:**
  - **Production Order** is created from a Manufacturing Definition for (item, qty, due date, site), optionally **pegged** to a Demand line (MTO) or to stock (MTS). On **release**, the order takes a **snapshot** of BOM lines (→ *order material lines*) and routing operations (→ *order operations*). Later engineering changes do not affect it unless explicitly re-snapshotted. For job-shop work, planners can edit the order's own operations and materials (this is audited).
  - **Order Operation** = the execution unit dispatched to a work center (and optionally a specific machine and workers). Each has planned setup/run times, planned start/end (from scheduling), status, and good/scrap/rework quantities.
  - **Execution on the terminal:** the operator selects their work center → sees the dispatch list → **Start setup / Start run** (creates labor and machine time logs and sets the machine state to SETUP/RUNNING) → **Report quantity** (good, scrap with reason, rework) one or more times (*partial confirmations*) → **Pause** (with reason) → **Complete**.
  - **Material consumption:** either *manual issue* (operator or stores scans a lot and qty against an order material line) or *backflush* (on confirmation, consume qty-per × good+scrap qty from the work center's WIP location, using a FIFO/FEFO lot policy). Over/under-consumption against standard is recorded as a variance.
  - **Output:** a confirmation at the last reporting operation creates a `production_output` receipt into a target location. A new output lot is created (or a serial range for serial-tracked items) and genealogy links are recorded.
  - **WIP tracking:** WIP qty per operation = good qty reported at the previous reporting point − good qty reported at this point. Order progress and WIP value derive from confirmations.
  - **Quantity validation:** confirmed qty can't exceed the qty received from the previous operation plus a configurable over-delivery tolerance. The last operation's good qty drives order completion.
  - **Holds:** orders and operations can be put on hold (quality hold, material shortage, engineering query), with a reason. While on hold they can't be started.
- **Entities:** ProductionOrder, OrderMaterialLine, OrderOperation, OperationConfirmation (append-only), OperationTimeLog (labor & machine), ProductionHold, OutputReceipt (→ InventoryTransaction), ProductionOrderSnapshot (BOM/routing version refs).
- **State machines:** see Report 4 §4.6.
- **APIs:** `/production-orders` CRUD (draft), `POST /production-orders/{id}/confirm|plan|release|hold|resume|complete|close|cancel`, `/production-orders/{id}/operations`, `POST /operations/{id}/start|pause|resume|complete`, `POST /operations/{id}/confirmations`, `POST /production-orders/{id}/material-issues`, `/work-centers/{id}/dispatch-list`, `/wip?site=&line=`.
- **Integrations:** ERP (demand in, completions/costs out), label printing, edge counters (Phase 5) to propose or auto-create confirmations.
- **Dependencies:** Product & Process Definition, Resources, Workforce, Inventory, Platform (approvals for release and substitutions).
- **Future intelligence:** Confirmations plus time logs produce learned cycle times and yield models. Release, re-sequence and hold are the commands a Production Agent will issue.

### Module 6 — Maintenance (CMMS essentials)

- **Problem:** Breakdowns are reported verbally, preventive maintenance is forgotten, and spare part usage and costs are invisible.
- **Why:** Availability is a third of OEE. Maintenance competes with production for machine time and needs coordination.
- **How it works:**
  - **Maintenance Request** can be raised by anyone, including the shop-floor terminal ("machine broken" button that also sets machine state to `UNPLANNED_STOP`). It is triaged into an MWO or rejected.
  - **Maintenance Work Order (MWO)** has types `corrective | breakdown | preventive | inspection | improvement`, priority, asset, failure codes (problem/cause/remedy hierarchy, ISO 14224-inspired), tasks/checklist, required skills, planned duration, **downtime required?** flag, assigned technicians, spare part lines (reserved and issued from Inventory), labor logs and completion notes.
  - **Preventive Maintenance Plans** are time-based (every N days/weeks, calendar-aligned) or meter-based (every N hours/cycles). A scheduler job generates MWOs ahead of due date. Floating vs. fixed schedule is configurable.
  - **Maintenance Procedures** = reusable task lists and checklists (with measurements) linked to asset categories.
  - **Coordination with production:** an MWO that requires downtime creates a **planned stop reservation** on the machine's calendar. Planning sees reduced capacity. Production can request postponement (approval).
  - **Completion & verification:** technician completes → production or a supervisor verifies the machine is running → close. Costs (labor + parts + external services) roll up to the asset.
- **Entities:** MaintenanceRequest, MaintenanceWorkOrder, MWOTask, MWOPartLine, FailureCode, PMPlan, PMTrigger, MaintenanceProcedure, ExternalServiceLine.
- **APIs:** `/maintenance-requests`, `/maintenance-work-orders`, `POST /mwo/{id}/approve|schedule|assign|start|hold|complete|verify|close`, `/pm-plans`, `/assets/{id}/maintenance-history`.
- **Integrations:** Existing CMMS (two-way MWO sync, in "MOM as production-only" deployments), ERP (maintenance cost postings, external service POs).
- **Dependencies:** Resources, Workforce, Inventory, Platform.
- **Future intelligence:** Failure codes + state history + meters + sensor data enable predictive maintenance and fault diagnosis. MWOs are the command target of a Maintenance Agent ("create MWO for bearing inspection on M-12 before Friday").

### Module 7 — Quality

- **Initial scope (Phase 3):** inspection plans (characteristics with spec limits, attribute or variable), inspection triggers (receipt, operation completion, final, periodic), inspection execution (measurements, pass/fail, sample size), automatic lot status changes (quarantine → available/rejected), **Non-Conformance Reports** with disposition (use-as-is, rework, scrap, return to vendor), rework orders (production order type `rework`), scrap recording, **CAPA-lite** (8D-style steps), quality approvals.
- **MVP scope:** scrap and reject recording with reason codes during confirmations, plus lot **quarantine/hold/release** status. These are the minimum that later quality features build on.
- **Advanced / later:** SPC charts and rules (Western Electric), control plans/FMEA, supplier quality scorecards, AQL sampling tables, lab LIMS integration, COA generation, quality prediction.
- **How it works:** Quality subscribes to events (`GoodsReceived`, `OperationCompleted`, `ProductionOrderCompleted`) and creates **Inspection Lots** according to matching inspection plans. A failing inspection emits `QualityInspectionFailed`, places the lot/operation on hold through a command, and opens an NCR. NCR dispositions issue commands to other modules (create rework order, post scrap transaction, create return).
- **Entities:** InspectionPlan, InspectionCharacteristic, InspectionTrigger, InspectionLot, InspectionResult, Defect, DefectCode, NonConformance, Disposition, CAPA, CAPAAction.
- **APIs:** `/inspection-plans`, `/inspection-lots`, `POST /inspection-lots/{id}/results`, `POST /inspection-lots/{id}/decide`, `/ncrs`, `POST /ncrs/{id}/disposition`, `/capas`.
- **Future intelligence:** Inspection measurements with genealogy and machine/operator context enable quality prediction and root-cause analysis.

### Module 8 — Procurement

- **Two operating modes** (tenant setting, part of the system-of-record matrix):
  - **ERP-led:** POs are created in the ERP and synced in. The MOM performs **goods receipt** (with lot capture and inspection) and sends receipts back.
  - **MOM-led:** full cycle in the MOM. Suppliers, supplier-item info (lead time, MOQ, price), purchase requisitions (from MRP-lite, reorder points, MWO spare parts or manual), approvals, RFQ & quotation comparison (Phase 3b), POs, PO sending (PDF/email), delivery tracking (expected vs. confirmed date), goods receipt, returns, supplier performance (on-time, in-full, quality reject rate).
- **Relationship with inventory and planning:** open POs are **incoming supply** in availability and MRP. Requisitions are generated by Planning but owned by Procurement.
- **Entities:** Supplier, SupplierItem, PurchaseRequisition, RFQ, SupplierQuotation, PurchaseOrder, POLine, GoodsReceipt (→ InventoryTransaction), SupplierPerformanceRecord.
- **APIs:** `/suppliers`, `/purchase-requisitions`, `POST /purchase-requisitions/{id}/approve|convert`, `/purchase-orders`, `POST /purchase-orders/{id}/approve|send|cancel`, `POST /goods-receipts`.
- **Future intelligence:** Lead-time history plus price history drives procurement intelligence. The Procurement Agent drafts requisitions and POs as **proposals** that need human approval.

### Module 9 — Planning & Scheduling

**Clear separation (critical):**

| Layer 1 — conventional (we build) | Layer 2 — optimisation (future, plug-in) |
|---|---|
| Demand register (imported sales lines, manual forecasts) | Demand forecasting (time-series ML) |
| **MRP-lite netting:** gross requirements → net against stock, reservations, open supply → planned orders (make/buy) with lead-time offsetting; lot-sizing rules (lot-for-lot, fixed, min/multiple) | Inventory optimisation, multi-echelon, stochastic lead times |
| **Capacity requirements:** load per work center per bucket vs. available capacity (infinite loading, overload highlighting) | Capacity-constrained planning |
| **Basic scheduling:** backward from due date / forward from today; **finite-capacity sequential loading** per work center using priority rules (due date, priority, FIFO); manual drag-and-drop on a Gantt/board; schedule versions (draft vs. published) | CP-SAT/MILP schedulers, RL dispatching, multi-objective trade-offs (setup minimisation, tardiness, energy) |
| **Material availability check** (ATP-lite) per order before release | Shortage prediction |
| Planned vs. actual tracking | Schedule robustness, re-optimisation on disruption |

- **Pluggable scheduler interface:** a `SchedulingProblem` export (orders, operations, resources, calendars, constraints, current state) and a `ScheduleProposal` import (operation → resource → start/end). The built-in heuristic scheduler implements the same interface. A future optimiser (Python, OR-Tools) can then replace it without changing the domain. Proposals are **validated** by the domain (calendar, capability, precedence) before they are published.
- **Entities:** DemandLine, Forecast, MRPRun, PlannedOrder, CapacityBucket (projection), Schedule (version), ScheduledOperation, ScheduleChange.
- **Future intelligence:** This module is the main hand-off point to the Production Agent and optimisation engines.

### Module 10 — Performance & Costing

- **Performance:** OEE per machine/work center/line/site with **Availability** (from state intervals vs. planned production time), **Performance** (ideal cycle time × total count / run time) and **Quality** (good / total). It also covers the downtime Pareto, MTBF/MTTR, schedule adherence, throughput, WIP aging, first-pass yield and labor efficiency. KPIs are computed by **projection jobs** into KPI tables at hourly, shift and day granularity, so dashboards never scan raw ledgers.
- **Costing (operational, not financial):** standard cost roll-up (material + labor + machine + overhead rates from work centers) for each item/BOM/routing; **actual cost collection** per production order (issued material at unit cost + labor logs × rates + machine time × rates + scrap/rework), variances (material usage, efficiency, rate); maintenance cost per asset. Order costs are **exported to the ERP** as postings or summaries. The MOM never maintains a GL.
- **APIs:** `/kpis/oee?scope=&from=&to=&granularity=`, `/kpis/downtime-pareto`, `/production-orders/{id}/costs`, `/cost-rollups`.
- **Future intelligence:** OEE loss trees are the target metric for optimisation agents and the reward signal for RL experiments.

---

## 2.5 End-to-end workflows

### W1 — Make-to-Order: from demand to shipped goods

```mermaid
sequenceDiagram
  autonumber
  participant ERP
  participant PLN as Planning
  participant PEX as Production
  participant INV as Inventory
  participant PRC as Procurement
  participant WF as Approvals
  participant OP as Operator (terminal)
  participant QMS as Quality

  ERP->>PLN: Sales order line → DemandLine
  PLN->>PLN: MRP-lite: explode BOM, net stock
  PLN->>PEX: Planned order → Production Order (Draft→Confirmed)
  PLN->>PRC: Shortage → Purchase Requisition
  PRC->>WF: approval point purchase_requisition.approve
  WF-->>PRC: Approved → PO → GoodsReceipt
  PRC->>INV: receipt into quarantine
  INV->>QMS: GoodsReceived → incoming inspection
  QMS->>INV: lot released (available)
  PEX->>INV: availability check + reservations
  PEX->>WF: production_order.release (if policy)
  PEX->>PEX: Released → dispatch lists
  OP->>PEX: start op 10, report qty, scrap w/ reason
  OP->>INV: issue lots (scan) / backflush
  OP->>PEX: complete final op → output lot
  PEX->>INV: production_output + genealogy
  PEX->>QMS: final inspection → pass
  PEX->>ERP: completion + actual costs
```

### W2 — Breakdown during production

1. The operator presses **Machine Down** on the terminal and selects a symptom. The command `ReportMachineBreakdown` sets the machine state to `UNPLANNED_STOP`, pauses the running operation (reason = `BREAKDOWN`), and creates a Maintenance Request. Events: `MachineStatusChanged`, `MachineBreakdownReported`, `OperationPaused`.
2. Policy: for criticality-A machines the request auto-converts to a breakdown MWO with priority P1 (no approval). The maintenance supervisor is notified.
3. A technician is assigned (skill check) and starts the MWO. Machine state becomes `MAINTENANCE`. Spare parts are issued from stores.
4. The technician completes the MWO with failure codes. The supervisor/operator verifies. Machine state goes to `IDLE`. The operation resumes.
5. Downtime interval is closed with reason `BREAKDOWN → MECHANICAL → BEARING`. MTTR/MTBF and OEE update. Planning sees the delay; affected orders are flagged `at_risk` if their slack is exceeded.

### W3 — Preventive maintenance vs. production conflict

PM plan triggers an MWO due Thursday → it requests a 4h planned stop on Press-03 → Planning detects a conflict with a high-priority order → the planner proposes moving the PM to Friday night shift → approval point `mwo.reschedule` (maintenance manager) → approved → the calendar is updated and events are emitted.

### W4 — Material shortage at release

Release check finds component X short by 40 units → order cannot be released (hard rule) unless (a) partial release is allowed for operations that don't consume X, or (b) a **material substitution request** (approval point `material.substitute`, approver = process engineer) approves alternate item Y → the order material line is updated with an audit trail → reservation → release.

### W5 — Quality failure in process (Phase 3)

Inspection at op 30 fails a diameter measurement → `QualityInspectionFailed` → the operation is placed on hold and the produced qty moved to a quarantine status → NCR opened → disposition "rework 12 pcs, scrap 3" → rework order created (routing: rework op), scrap transaction posted with cost → hold released for the remaining qty → CAPA opened if defect recurs ≥3 times in 30 days (rule).

## 2.6 User roles and permissions

Roles are **templates** that tenants can clone and adjust. Permissions are scoped by site/area/line.

| Permission group | Admin | Plant Mgr | Planner | Supervisor | Operator | Storekeeper | Maint. Planner | Technician | QA | Buyer | Engineer | Cost Ctrl |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Org, users, config | ✏️ | 👁 | | | | | | | | | | |
| Items / BOM / routing | 👁 | 👁 | 👁 | 👁 | 👁 | 👁 | 👁 | | 👁 | 👁 | ✏️✅ | 👁 |
| Production orders create/plan | | 👁 | ✏️ | 👁 | | | | | | | 👁 | 👁 |
| Production release | | ✅ | ✏️ | | | | | | | | | |
| Operation start/report | | | | ✏️ | ✏️ | | | | | | | |
| Inventory movements | | 👁 | 👁 | ✏️(issue) | ✏️(issue) | ✏️ | | ✏️(spares) | | | | 👁 |
| Stock adjustments | | ✅ | | | | ✏️ | | | | | | ✅ |
| Machine state / downtime reasons | | 👁 | 👁 | ✏️ | ✏️ | | ✏️ | ✏️ | | | | |
| MWO create / request | | ✏️ | | ✏️ | request | | ✏️ | request | | | | |
| MWO approve / assign | | ✅ | | | | | ✏️✅ | | | | | |
| Inspections / NCR | | 👁 | | | ✏️(record) | | | | ✏️✅ | | 👁 | |
| Requisitions / POs | | ✅ | ✏️(req) | | | ✏️(req) | ✏️(req) | | | ✏️ | | 👁 |
| Costs & KPIs | ✏️ | 👁 | 👁 | 👁 | | | 👁 | | 👁 | | | ✏️ |

✏️ = create/edit · ✅ = approve · 👁 = view. Approvals are additionally governed by **approval policies** (amount, priority, site). A role that "can approve" is necessary but not sufficient.

**Segregation-of-duties rules** (configurable): a requester cannot approve their own request, and a stock adjustment above threshold needs a second person.
