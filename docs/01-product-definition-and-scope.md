# Report 1 — Product Definition and Scope

## 1.1 Product vision

> A modular, cloud-native Manufacturing Operations Management platform that becomes the **operational system of record for what happens on the factory floor**: what is being made, on which resources, by whom, with which materials, at what quality and cost. It exposes that reality through clean APIs and events, so that people today, and intelligent agents tomorrow, can coordinate the factory reliably.

The product plays the same role for factories that our FSM plays for HVAC/MEP service businesses: **Layer 1 operational infrastructure**. The Agentic Manufacturing Operations Coordinator is **Layer 2**. It will consume this platform's data and events and act only through its commands.

## 1.2 Problem statement

Small and mid-sized manufacturers (roughly 20–500 employees, 1–5 plants) typically run on:

- An ERP or accounting system that knows *what was sold and bought*, but not *what happened on the floor*.
- Spreadsheets, whiteboards and paper travelers for production orders, schedules and WIP.
- Separate (or no) maintenance tracking, and machine downtime recorded from memory.
- Quality records on paper. Traceability is reconstructed manually during a customer complaint.

The results:

| Pain | Operational consequence |
|------|------------------------|
| No real-time WIP visibility | Missed due dates, expediting, overtime |
| Material shortages discovered at the machine | Idle work centers, schedule churn |
| Downtime not recorded with reasons | No basis for OEE or maintenance improvement |
| Paper traceability | Slow recalls and customer audits; compliance risk |
| Cost known only at month-end, if at all | Unprofitable jobs go unnoticed |
| Data fragmented and inconsistent | **No foundation for analytics, optimization or AI** |

Enterprise MES products (Siemens Opcenter, SAP DM, Critical Manufacturing) solve this for large plants, but at a cost and implementation effort SMEs cannot absorb. SMB MRP tools (Katana, MRPeasy, Odoo MRP) are affordable but shallow on execution, maintenance, machine data and integration. None is designed as a substrate for autonomous agents.

## 1.3 Target users

| Persona | Primary needs | Main surfaces |
|---------|--------------|---------------|
| **Plant / Operations Manager** | Plant status, bottlenecks, KPIs, approvals | Dashboards, approval inbox |
| **Production Planner / Scheduler** | Create and release orders, check material and capacity, sequence work | Planning board, order management |
| **Production Supervisor / Shift Lead** | Dispatch work, assign operators, handle exceptions, shift handover | Line/work-center board, exception list |
| **Machine Operator** | See next job, instructions, report qty/scrap/downtime | **Shop-floor terminal** (tablet/kiosk, touch-first) |
| **Storekeeper / Warehouse Operator** | Receive, put away, pick/issue, count, transfer | Mobile/scanner UI |
| **Maintenance Planner / Technician** | Breakdown response, PM schedules, spare parts | Maintenance board, mobile work order app |
| **Quality Inspector / Engineer** | Inspections, NCRs, dispositions, CAPA | Inspection screens, NCR workflow |
| **Buyer** | Requisitions to POs, supplier follow-up | Procurement screens |
| **Manufacturing / Process Engineer** | Items, BOMs, routings, work instructions | Engineering master data screens |
| **Cost Controller / Finance** | Order costs, variances, ERP export | Cost reports |
| **Tenant Administrator** | Users, roles, sites, configuration, integrations | Admin console |
| **Integration / System principal** *(non-human)* | Sync with ERP, SCADA, edge | APIs, webhooks, event streams |
| **AI Agent principal** *(future, non-human)* | Observe, recommend, act within policy | Agent gateway (Report 5) |

## 1.4 Manufacturing environments

### Industry analysis — common vs. specific capabilities

| Capability | Metal fab / engineering | Automotive components | Textile & apparel | Food & beverage | Electronics |
|-----------|---|---|---|---|---|
| Dominant model | Job-shop, MTO, ETO-lite | Repetitive / batch, MTS on customer schedules | Batch, MTO/MTS, style-size-color variants | **Process / batch**, MTS | Batch / repetitive, high-mix assembly |
| BOM style | Multi-level, cut lists, sheet nesting | Multi-level, stable | Variant matrix BOM, marker-based cutting | **Recipes / formulas**, co- and by-products, yields | Multi-level, many components, alternates |
| Routing | Highly variable per job | Fixed, high-volume | Bundle-based operations, piece-rate | Phases/steps (ISA-88) | Fixed lines (SMT → THT → test) |
| Traceability | Heat/lot numbers on material certs | **Mandatory** lot + serial (IATF 16949), PPAP | Bundle/lot | **Mandatory lot**, expiry, recall (FSMA, HACCP) | Serial, component reel/lot, MSL |
| Quality | Dimensional inspections, first-article | SPC, control plans, FMEA, 8D | AQL sampling | HACCP CCPs, lab results, holds | AOI/ICT/functional test data |
| Machine data | CNC, lasers, press brakes (MTConnect/OPC UA) | PLC lines, presses, robots | Sewing (often none) | PLC/SCADA, batch controllers | SMT machines (IPC-CFX / Hermes) |
| Labor | Skilled, certification-heavy | Shift-based, line-balanced | **Piece-rate**, high headcount | Shift-based, hygiene certs | Skill-certified (IPC-A-610) |

**Common core (build once):** item master, BOM, routing, work centers, production orders with operations, material reservation/issue/output, lot tracking, machine registry and state, downtime, labor time capture, maintenance, inspections, NCR, approvals, events.

**Industry-specific (extension packs, later):**

- **Process pack:** recipes, formula scaling, potency, co/by-products, ISA-88 phases, expiry/FEFO, CCPs.
- **Automotive pack:** SPC, control plans, PPAP docs, serialised genealogy, customer schedule (EDI DELJIT) intake.
- **Apparel pack:** style/size/color matrix, bundle tickets, piece-rate earnings.
- **Electronics pack:** component reel tracking, MSL timers, IPC-CFX ingestion, test result import.
- **Fabrication pack:** nesting/cut-list import, material cert attachment by heat number, quoting for ETO.

### Manufacturing model support

| Model | Initial release | How it extends |
|-------|----------------|----------------|
| **Discrete** | ✅ Full | — |
| **Job-shop** | ✅ Full: per-order routing edits, operation-level dispatch | Finite scheduling in Phase 4; optimization in Layer 2 |
| **Batch (discrete, lot-tracked)** | ✅ Full: lot-controlled output, lot genealogy | — |
| **Make-to-Order** | ✅ Demand line → production order pegging | Configure-to-order variants later |
| **Make-to-Stock** | ✅ Reorder points / manual orders to stock | MRP-lite in Phase 4 |
| **Repetitive / flow** | ⚠️ Partial: model as long-running orders with periodic confirmations | "Run orders" (rate-based, backflush, takt) in Phase 4+ |
| **Process (formula-based)** | ❌ Hooks only: multi-output BOM lines, UoM conversions, lot attributes | Process pack (ISA-88 recipe model) post-Phase 4 |
| **Engineer-to-Order** | ❌ | Project-linked orders, later |

**Why:** discrete/job-shop/batch covers the largest SME segment (fabrication, components, assembly). It is also where paper-based operations hurt most. Process manufacturing needs a different master data model (recipes, not BOMs) and heavier compliance. Doing it badly in v1 would harm credibility. We will **design the data model so process can be added without migration pain** (see Report 4 §4.3 extension points).

## 1.5 Product boundaries

### In scope (the platform owns)

- Manufacturing master data needed for execution: items (as used in manufacturing), BOMs, routings, work centers, machines, skills.
- Production orders and execution: dispatch, start/stop, quantities, scrap, labor and machine time, material consumption, output.
- Inventory **as needed for manufacturing**: multi-location stock, lots/serials, reservations, issues, receipts, transfers, counts.
- Maintenance (CMMS essentials), quality (inspections, NCR, CAPA-lite), procurement (requisition to receipt), planning and basic scheduling, OEE and operational KPIs, actual cost collection.
- Configurable approvals, audit, events, APIs, integration hub, edge data ingestion.

### Out of scope (integrate instead)

| Capability | Owner | Our role |
|-----------|-------|----------|
| General ledger, AP/AR, tax, financial statements | ERP / accounting (Xero, QuickBooks, SAP B1, D365, Odoo…) | Export cost postings, inventory valuation movements, receipts |
| Sales orders, CRM, invoicing | ERP / CRM | Import demand (sales order lines) as **demand records** |
| Payroll, recruitment, leave, appraisals | HRMS | Import employees and leave; export worked hours |
| Machine control, setpoints, safety interlocks | PLC / SCADA / DCS | **Read** states and counters; never write (initially) |
| Advanced warehouse automation (AS/RS, wave picking) | WMS | Exchange stock movements |
| PLM / CAD | PLM | Import released BOMs and routings |
| Advanced optimisation, forecasting, autonomous decisions | **Layer 2 Intelligence** | Provide data, events and commands |

## 1.6 Relationship with ERP, MES, MOM and CMMS

```mermaid
flowchart TB
  subgraph L4["ISA-95 Level 4 — Business Planning & Logistics"]
    ERP[ERP / Accounting]
    CRM[CRM / Sales]
    HR[HRMS / Payroll]
  end
  subgraph L3["ISA-95 Level 3 — Manufacturing Operations Management (OUR PLATFORM)"]
    PROD[Production Ops<br/>= MES core]
    MAINT[Maintenance Ops<br/>= CMMS]
    QUAL[Quality Ops<br/>= QMS-lite]
    INV[Inventory Ops<br/>= WMS-lite]
    PLAN[Planning & Scheduling]
  end
  subgraph L2["Level 2 — Supervisory"]
    SCADA[SCADA / HMI / Historian]
  end
  subgraph L01["Levels 0–1 — Sensing & Control"]
    PLC[PLCs / CNC controllers / sensors]
  end
  AI["Layer 2: Agentic Intelligence<br/>(future, separate system)"]

  ERP <-- "items, demand, POs, cost postings" --> L3
  HR -- "employees, leave" --> L3
  SCADA -- "states, counts, alarms (read)" --> L3
  PLC -. "via edge connector (read-only)" .-> L3
  AI <-- "APIs, events, commands (governed)" --> L3
```

- **MOM** (ISA-95 Level 3) is the umbrella. It covers four operational categories: production, maintenance, quality and inventory operations. That is exactly our module set.
- **MES** is commonly used to mean "production operations management" inside MOM. We include the *essential* MES functions: dispatching, execution, data collection, WIP tracking, genealogy and performance analysis. We exclude heavy MES functions such as electronic batch records with 21 CFR Part 11 validation, recipe download to controllers, and complex SPC, at least initially.
- **CMMS** is our Maintenance module, scoped to manufacturing assets. It is deliberately *not* a facilities/EAM product.
- **ERP** remains the financial and commercial system of record. A configurable **system-of-record matrix** (Report 3 §3.8) decides per tenant who owns items, suppliers and purchase orders.

## 1.7 Infrastructure vs. intelligence — the separation contract

| Concern | Layer 1: MOM (this project) | Layer 2: Intelligence (future) |
|---------|----------------------------|-------------------------------|
| Truth | **Owns** the operational state and its history | Reads it; never stores authoritative copies |
| Rules | Enforces **hard invariants**: can't consume unreleased lots, can't complete more than released quantity, can't start an operation on a machine that is down | Explores **soft trade-offs**: which order first, which machine, when to do PM |
| Decisions | Records decisions, whoever made them | Proposes or makes decisions under policy |
| Planning | Deterministic, explainable: backward scheduling, infinite/finite capacity loading, MRP netting | Optimization: CP/MILP schedules, RL dispatch, forecasting |
| Execution | Executes commands, validates, emits events | Issues commands through the gateway only |
| Failure mode | Must work 100% with Layer 2 switched off | Degrades gracefully; human fallback always exists |

**Rule of thumb:** if a capability must be correct and deterministic, and a factory would expect it from conventional software, it belongs in Layer 1. If it involves prediction, optimisation over large search spaces, or judgement, it belongs in Layer 2. Layer 1 provides the **hooks**: recommendation records, pluggable scheduler interface and policy-governed commands.

## 1.8 Success measures for the product

- A design-partner plant runs **all production orders and maintenance work orders** through the platform for 8+ consecutive weeks, with paper travelers retired.
- WIP and machine status are visible within 1 minute of reality (manual reporting) or 10 seconds (connected machines, Phase 5).
- A forward and backward lot trace query returns in under 2 seconds.
- ≥95% of downtime minutes have a reason code (a data-readiness metric for AI).
- Zero direct DB access by integrations. 100% of state changes are attributable to a principal and command.
