# Module H — Procurement Management: Plan, Design and Implementation Report

> Scope: purchase requisitions (manual, or from inventory reorder signals and production /
> maintenance material shortages) with line-level traceability; a supplier master with contacts,
> addresses, categories, product catalog, certifications, qualification and communication history;
> requests for quotation with supplier invitations, structured quotations and revisions, a
> multi-currency comparison on landed cost and configurable weighted criteria, and documented
> sourcing decisions; a configurable, rule-based approval engine (value, category, department,
> plant, procurement type, emergency, supplier risk) with authority limits, delegation, escalation
> and separation of duties; purchase orders with versioned amendments, supplier confirmations,
> partial cancellation and independent ordered / confirmed / received / accepted / rejected /
> outstanding quantities; supplier deliveries with milestones and tracking; goods receipts that are
> posted **by inventory** through a reliable instruction contract; procurement history, a unified
> document timeline, KPIs, reports and a dashboard. Built on Module A (Platform Core) and integrated
> with Modules B (Production), D (Workforce), E (Inventory), F (Maintenance) and G (Quality). No
> AI features and no supplier portal: only the data foundation and interfaces for them.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Lifecycles and workflows
5. Report 5 — Database design (ERD, catalogue, tables, constraints, indexes, ownership)
6. Report 6 — Service architecture
7. Report 7 — API specification
8. Report 8 — Events and integrations (incl. the inventory receipt contract)
9. Report 9 — Permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module H

| Area | What exists | Consequence for Module H |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling, no new technology |
| Architecture | **Microservices** (`organization`, `product-definition`, `resources`, `production`, `workforce`, `inventory`, `maintenance`, `quality`), NestJS on Fastify, one database per service (one schema per service in a shared Supabase project). docs/09 §9.3 reserves **`procurement-service`** ("suppliers, requisitions, RFQs, POs, receipts (as documents)"; topics `mom.procurement.*`; consumes inventory shortages and maintenance spares) | Module H is that **new service**: schema `procurement`, database `mom_procurement`, port **8109**. The nine logical services of the prompt are internal modules (§6) |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers with DLQ, problem+json, keyset pagination, forward-only TS migrations, schema drift check | Reused unchanged. Every state change is a command; lifecycle history = transition log; audit = audit record per command (also for refused attempts) |
| Inter-service calls | **None.** Services publish events and keep projections; cross-service effects are *instruction events* applied and answered by the owning service (quality → inventory lot status, §G 8.3) | Procurement never writes stock. A posted goods receipt is an **instruction** to inventory, which posts its own `purchase_receipt` movement and answers (§8.3) |
| Inventory | Item settings and `item_supplier` (supplier **code + name** references), lots (supplier code/name, supplier lot, PO reference), the posting engine (`insertMovement` / `postMovement` / `reverseMovement`) with **integration idempotency** `uq (tenant, external_source, external_id)`; receipts of items with `inspection_on_receipt` land in `inspection`; `stock.below_reorder_level` (suggested quantity) and `reservation.shortage_detected` (production order / maintenance work order shortages); valuation currency in the inventory policy | **Inventory stays authoritative** for items' stock data, locations, balances, ledger, lots, serials and valuation. Procurement keeps receipt *documents* and the movement ids inventory returns. Reorder and shortage events become **demand signals**; supplier codes are the shared key with `item_supplier` and lots |
| Product definition | Item master (`item.state`: code, name, type, base unit, tracking, procurement `buy/make`) | `item_ref` projection; catalog lines reference items; non-catalog lines are allowed by policy |
| Production | Orders and their material reservations in inventory | Production shortages arrive as inventory `reservation.shortage_detected` with `reference_type = production_order` (production has no material-requirement event of its own) |
| Maintenance | Work order spare parts reserve stock in inventory (`materials.requested`) | Spare-part shortages arrive as `reservation.shortage_detected` with `reference_type = maintenance_work_order` — one signal source, no double counting |
| Quality | Incoming inspections are created automatically from receipts into `inspection` status; inspections and NCRs carry `supplier_code` and `lot_id` | Goods receipts need no direct quality call: inventory's receipt triggers the inspection. Procurement consumes `inspection.completed` and `non_conformance.created` for **supplier quality performance** and shows the inspection result on the receipt line |
| Workforce | `employee.state` with `user_id` | `employee_ref` for requesters and receiving personnel; approvers are users (linked employees shown) |
| Organization | Sites, **departments** (`department.state`), members, roles, documents (signed URLs, free `entity_type`) | `site_ref`, `department_ref`. Attachments (specifications, quotations, contracts, delivery notes, receipt documents, certificates) are organization documents (`procurement_*` entity types) — no attachment tables |
| Business partners | **None** (inventory keeps supplier code + name strings) | Procurement **becomes the supplier master** and publishes `mom.procurement.supplier.state.v1` (compacted) so inventory / quality can project it later; supplier `code` stays the cross-module key, so no other module changes its data |
| Finance / costing | **None** (costing-service is planned, docs/09) | Purchase orders keep exact commercial values (numeric money, multi-currency with the rate used) and publish them in events; supplier invoices and three-way match are a later costing/finance step (§11, M10) |
| Approval / workflow / notification | Approval-gate seam in the bus, no shared workflow engine; quality owns its approvals; **no notification service** | Procurement owns a rule-based approval engine (it carries procurement semantics: amounts, categories, authority limits). Notifications = domain events (`approval.requested`, `approval.escalated`, `delivery.delayed`) for a future notification service |
| Background jobs | Per-service `maintain.ts` loop | `procurement-maintenance`: posting retries, approval escalation, RFQ deadlines, delivery delay detection |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, `FormModal`, pickers, lazy routes | New "Procurement" navigation group |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Nine logical services (§5) | One service per bounded context; requisition, sourcing, PO and receipt states change together | **One deployable `procurement-service`** with nine internal modules owning separate tables (§6), extractable later |
| "Goods receipt initiates the inventory receipt transaction through the Inventory service" | No server-to-server HTTP | **Instruction event** `goods_receipt.posting_requested` → inventory consumer `inventory.procurement-receipts` creates and posts a `purchase_receipt` movement keyed by `external_source = 'procurement'`, `external_id = goods_receipt_id` and answers `stock.procurement_receipt_processed` (`posted`, `already_posted`, `rejected` + code, movement id/number, lots). Same for reversals (§8.3) |
| `suppliers` vs business partner master | No partner master exists | `supplier` is the master here; `supplier.code` is the key other modules already use |
| `supplier_products`, `supplier_product_identifiers` | Inventory `item_supplier` (lead time, MOQ, preferred) | Procurement's `supplier_item` is the **commercial catalog** (supplier part number, price, validity, MOQ, order multiple, lead time). Inventory's `item_supplier` stays the inventory planning view; both share the supplier code |
| `supplier_payment_terms`, `procurement_delivery_terms` | — | One `commercial_term` table (`payment` / `delivery`, days, Incoterm) |
| `supplier_delivery_capabilities` | — | Columns on `supplier` (lead time, min order value, delivery regions, supported currencies) |
| `supplier_documents`, `*_attachments`, `*_documents` | Organization documents | Reused (no tables); certifications reference a document id |
| `supplier_status_history`, `*_status_history`, `procurement_audit_logs`, `procurement_activity_logs` | Transition log + audit record | Not created; history endpoints read the transition log |
| `supplier_communication_logs`, `supplier_delivery_communications` | — | One `supplier_communication` (channel, direction, subject, optional related document type/id) |
| `purchase_requisition_justifications`, `…_sources` | — | Justification columns on `requisition`; source columns on `requisition` and `requisition_line`; inbound demand in `demand_signal` |
| `rfq_invitations` | — | Merged into `rfq_supplier` (invited → sent → responded / declined / no response) |
| `supplier_quotation_revisions`, `…_documents`, `…_comparison_records` | — | Revisions are `quotation` rows (`revision_no`, `revision_of_id`, previous `superseded`, originals immutable); comparison is computed and **snapshotted into the sourcing decision** |
| `supplier_selection_decisions` | — | `sourcing_decision` + `sourcing_award` (lines awarded, split awards = several decisions) |
| `procurement_approval_workflows`, `…_steps`, `…_history` | — | `approval_rule` (conditions → levels), `approval_authority` (amount limits), `approval_delegation`, `approval_request` (levels as numbers), `approval_decision` (append-only) |
| `purchase_order_terms`, `…_cancellations`, `…_line_revisions` | — | Term snapshots on the PO; cancellations = line `cancelled_quantity` + approval + transition log; **revisions snapshot header and lines** (`purchase_order_revision.snapshot`) |
| `supplier_delivery_milestones`, `…_tracking_events`, `supplier_shipment_references` | — | One append-only `delivery_event` (milestone, tracking, ETA change, delay) with external event id for deduplication; shipment references are delivery columns |
| `supplier_delivery_discrepancies`, `goods_receipt_discrepancies` | — | One `discrepancy` table (source delivery or receipt) |
| `goods_receipt_inventory_transactions`, `goods_receipt_reversals` | One movement per receipt | Movement id/number and reversal movement id/number on `goods_receipt` |
| `procurement_price_history` | — | `price_history` written when a PO revision is issued (and for quotations), keeps the currency and the base-currency price |
| `procurement_supplier_performance_records` | — | Performance is **computed** from PO lines, confirmations, deliveries and receipts; quality outcomes are recorded in `supplier_quality_record` (from quality events) |
| `procurement_event_outbox`, `…_integration_logs`, `…_notifications` | Platform outbox / inbox / DLQ | Reused; posting attempts are on `goods_receipt` |
| `procurement_currency_references`, `procurement_tax_configurations` | No finance module | `exchange_rate` (rate to the base currency, valid from) and `tax_code` (rate %) |
| `procurement_custom_fields`, `procurement_configuration_settings` | — | `attributes jsonb` on suppliers, requisitions, POs; `procurement_policy.settings` per organization |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |
| Status "Submitted" (requisition / approval) | — | A transition, not a resting state: submit moves to `pending_approval` (or straight to `approved` when no approval applies) |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| inventory | Consumer `inventory.procurement-receipts`: applies `mom.procurement.goods_receipt.posting_requested.v1` / `reversal_requested.v1` through the posting engine with integration idempotency and answers `mom.inventory.stock.procurement_receipt_processed.v1` | The inventory side of the receipt contract |
| organization | Migration `0009_procurement_permissions`, roles, grants; `SYSTEM_ROLES` | Permissions |
| service-kit | Role templates `procurement_manager`, `buyer`, `receiving_officer` | Dev auth / tests |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose (migrate, api, relay, consumers, jobs), CI image, ESLint boundaries, e2e shared database | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability (prompt §3) | Main entities |
|---|---|---|
| P1 | Purchase requisitions (A) | `requisition`, `requisition_line`, `demand_signal` |
| P2 | Supplier management (B) | `supplier`, `supplier_contact`, `supplier_address`, `supplier_category`, `supplier_item`, `supplier_certification`, `supplier_qualification`, `supplier_communication` |
| P3 | RFQ and quotations (C) | `rfq`, `rfq_line`, `rfq_supplier`, `quotation`, `quotation_line`, `quotation_charge`, `quotation_evaluation`, `sourcing_decision`, `sourcing_award` |
| P4 | Purchase approvals (D) | `approval_rule`, `approval_authority`, `approval_delegation`, `approval_request`, `approval_decision` |
| P5 | Purchase orders (E) | `purchase_order`, `purchase_order_line`, `po_line_requisition`, `purchase_order_charge`, `purchase_order_revision`, `purchase_order_confirmation` |
| P6 | Supplier deliveries (F) | `supplier_delivery`, `supplier_delivery_line`, `delivery_event`, `discrepancy` |
| P7 | Goods receipts (G) | `goods_receipt`, `goods_receipt_line` (+ inventory movement references) |
| P8 | Procurement history (H) | transition log, `price_history`, `supplier_quality_record`, timeline queries |
| P9 | Reports, KPIs, dashboard | SQL read models (§10) |

### 2.2 Actors

| Actor | Role | Does |
|---|---|---|
| Procurement administrator | `admin` | Everything incl. configuration |
| Procurement manager | `procurement_manager` (new) | Approvals within authority, supplier approval, awards, PO approval, amendments and cancellations, configuration, reports |
| Procurement officer / purchasing specialist / supplier manager | `buyer` (new) | Suppliers (register, qualify), RFQs, quotations, evaluations, award proposals, POs (create, submit, issue, confirm, amend), deliveries |
| Requisition requester | `employee`, `supervisor` | Create and submit requisitions |
| Department manager / purchase approver | `factory_manager`, `supervisor` | Approve requisitions (and POs where granted) |
| Receiving officer | `receiving_officer` (new) | Record deliveries, create and validate goods receipts, post them, record discrepancies |
| Inventory officer | inventory roles | Read procurement; inventory posts the receipts |
| Finance officer | `read_only` + spend | Read POs, expenditure and price history |
| Management viewer | `read_only` | Reads, reports, KPIs |
| AI agent (future) | agent principal with explicit grants | Same commands and approvals, audited as `actor.type = agent`; cannot approve |

### 2.3 Workflows (summary; details in Report 4)

**W1 — Configure.** Policy (base currency, tolerances, sourcing thresholds, separation-of-duties
switches, approval defaults, posting retries, on-time baseline, comparison weights), purchase
categories, payment and delivery terms, tax codes, exchange rates, approval rules, approval
authorities, delegations.

**W2 — Supplier onboarding.** Register (prospect) → contacts, addresses, categories, catalog,
certifications, documents → start evaluation → record qualification (score, result, validity) →
submit for approval → approved → active on first order. On hold, suspension (with reason) and
reactivation (re-qualification) are controlled transitions; every change is audited.

**W3 — Demand.** Requisitions are entered by hand or created from **demand signals** (reorder
points, production and maintenance shortages; duplicates collapse into one open signal) → lines
(catalog items or permitted non-catalog lines, quantity, unit, needed-by date, preferred supplier,
specification, estimated price) → justification (emergency purchases need an emergency
justification) → submit → approval by rule → approved.

**W4 — Source.** Approved requisition lines → RFQ (or a manual RFQ) → invite suppliers → send →
record quotations (structured lines, charges, currency, validity, terms; revisions keep the
original) → compare (landed cost in the base currency, lead time, delivery and quality performance,
payment terms, warranty, technical compliance, weighted score) → evaluate → award with a written
justification (approval by rule). Below the RFQ threshold, or with a documented sourcing exception
(single source / emergency), a PO may be raised without an RFQ.

**W5 — Order.** PO from requisition lines, from an approved award, or by hand (authorized) →
commercial terms, lines, charges, taxes → submit → approval by rule (value, category, department,
plant, type, emergency, supplier risk) → issue (revision snapshot, price history) → supplier
acknowledgement and confirmations (quantities, promised dates) → amendments (versioned,
re-approval for material changes, re-issue) → partial cancellation → close.

**W6 — Deliver.** Expected deliveries / ASNs against the PO (lines and quantities), tracking and
milestones, ETA changes, delay detection, discrepancies and supplier communication.

**W7 — Receive.** Goods receipt against the PO (optionally a delivery) → received / accepted /
rejected / damaged / missing quantities, location, lot and serial data, documents → validate
(outstanding quantity, over-delivery tolerance, tracking data, automatic discrepancies) → post →
inventory posts and answers → PO, delivery and requisition quantities update → quality inspects
automatically where the item requires it. Reversal is a controlled, approved-by-permission command
that inventory executes.

**W8 — Analyse.** Dashboard, unified timeline per document, supplier performance, price history,
spend by supplier / category / department / plant, cycle times, KPI reports with CSV export.

### 2.4 Business rules (summary)

1. Requisition quantities > 0; catalog lines reference an active item (non-catalog only when the
   policy allows and with a description); status transitions are controlled; duplicates from repeated
   source events are prevented (one open demand signal per plant, item and source; shortage signals
   keyed by reservation and item).
2. A supplier must be `approved` or `active` to receive an award or a PO (policy
   `require_qualified_supplier`); suspended and inactive suppliers cannot be invited. Changes to
   identity, tax and bank-relevant fields are audited with old and new values.
3. Quotations belong to an RFQ (or a manual sourcing record = RFQ without invitations); revisions
   create a new version and keep the previous one; currency and terms are explicit; expired
   quotations (`valid_until < today`) are flagged and cannot be awarded; comparison converts to the
   base currency with the exchange rate in effect on the quotation date; an award records its
   justification, and an award that is **not** the lowest landed cost needs one (`JUSTIFICATION_REQUIRED`).
4. Approval levels come from the most specific matching rule; approvers need the approval
   permission, the subject's permission and (when authorities are configured) an authority limit ≥
   the amount; the requester / buyer cannot approve their own document; one person approves at most
   one level; rejections need a reason; *changes requested* sends the document back for revision.
5. Material amendments after approval (price increase, total increase above the threshold, currency
   or terms change, new lines) need re-approval; issued commercial terms are preserved in revisions.
6. Ordered, confirmed, received, accepted, rejected, cancelled and outstanding quantities are kept
   separately; outstanding = ordered − cancelled − accepted; nothing is deleted.
7. Deliveries: many per PO and per line; actual dates are separate from estimated and confirmed
   ones; the **original promised date is never overwritten**; duplicate tracking events are ignored.
8. Goods receipts: received = accepted + rejected; damaged ≤ rejected; receipts beyond the
   outstanding quantity need the over-delivery tolerance or the `over_receive` permission with a
   reason; lot items need a lot number, serial items as many serial numbers as units; a receipt is
   *posted* only when inventory confirms; reversals go through inventory and are refused when the
   stock is gone.

### 2.5 Edge cases handled

Duplicate API calls (Idempotency-Key); duplicate events (inbox + natural keys: shortage
reservation + item, open reorder signal per item, inventory external id per receipt, delivery
external event ids, supplier ASN numbers); two people receiving the same PO line at once (PO row
lock + pending receipt quantities); inventory down (posting retries, then `posting_failed` with
manual resend); inventory refusing a receipt (unknown location, inactive item, currency mismatch →
`posting_failed` with the code, fix and resend or cancel); reversal of consumed stock (inventory
refuses with `INSUFFICIENT_STOCK`); quotation in another currency without a rate
(`EXCHANGE_RATE_MISSING`); quotation expired at award; supplier suspended between award and PO;
amendment while another is pending (`AMENDMENT_PENDING`); approval rule changes after a request
(the request keeps its levels); a delegate without the permission (delegation never grants rights);
concurrent approvals (row lock + one decision per level).

---

## 3. Report 3 — Module structure and navigation

Navigation group **Procurement**:

| Screen | Route | Contents |
|---|---|---|
| Procurement overview | /procurement | KPI tiles (requisitions awaiting approval, approved awaiting order, open demand signals, active RFQs, quotations to evaluate, POs pending approval, open POs, awaiting confirmation, deliveries in transit, delayed, receipts to process, posting exceptions, spend this month), supplier on-time and quality tiles, 12-week spend trend |
| Purchase requisitions | /procurement/requisitions, /…/$requisitionId | List with filters; create; detail: lines (ordered / outstanding), source references, justification, documents, approval, linked RFQs and POs, history |
| Demand signals | /procurement/demand | Open reorder and shortage signals per plant, convert to a requisition, dismiss |
| Suppliers | /procurement/suppliers, /…/$supplierId | Directory; register; profile tabs: overview, contacts, addresses, categories, catalog, certifications, qualification, documents, communication, orders, performance, history |
| RFQs & quotations | /procurement/rfqs, /…/$rfqId | RFQ lines and suppliers, send, quotations (entry with lines and charges, revisions), **side-by-side comparison**, evaluations, award, documents |
| Approvals | /procurement/approvals | Pending for me (incl. delegated), all requests, decision dialog with amount, rule, levels and history |
| Purchase orders | /procurement/orders, /…/$orderId | List; create (from requisitions / award / manual); detail: header terms, lines with all quantities, charges and totals, approval, issue, confirmations, amendments and revisions, deliveries, receipts, documents, timeline |
| Supplier deliveries | /procurement/deliveries, /…/$deliveryId | Expected / in transit / delayed; tracking timeline, milestones, discrepancies, communication |
| Goods receipts | /procurement/receipts, /…/$receiptId | Receiving worklist (open PO lines); receipt entry (ordered, previously received, outstanding, this receipt, accepted, rejected, damaged, location, lot, serials), validate, post, inventory posting status, quality status, reversal |
| Procurement history | /procurement/history | Unified timeline search by document, price history per item, supplier history |
| Reports | /procurement/reports | Spend, supplier performance, delivery performance, price analysis, cycle times, discrepancies; CSV |
| Configuration | /procurement/settings | Policy, categories, terms, tax codes, exchange rates, approval rules, authorities, delegations |

Every screen has loading, empty and error states, confirmation for irreversible actions, and hides
actions the user cannot perform (`useAccess().can(permission, siteId)`).

---

## 4. Report 4 — Lifecycles and workflows

### 4.1 Requisitions

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> pending_approval: submit (levels ≥ 1)
  draft --> approved: submit (no approval applies)
  pending_approval --> approved: final approval
  pending_approval --> rejected: reject (reason)
  pending_approval --> returned: changes requested (reason)
  returned --> pending_approval: resubmit
  approved --> partially_ordered: PO lines linked
  partially_ordered --> fully_ordered: all lines ordered
  approved --> closed: close (reason)
  partially_ordered --> closed: close remaining (reason)
  fully_ordered --> closed: close
  draft --> cancelled
  returned --> cancelled
  pending_approval --> cancelled: withdraw (approval cancelled)
  approved --> cancelled: nothing ordered
```

- Header: plant, `requisition_type` (`standard, emergency, capital, service, spare_parts`),
  priority (`low, normal, high, urgent`), department, requester employee, needed-by date,
  justification, `emergency_justification` (required for `emergency`), currency (base by default),
  estimated total (Σ lines, converted to the base currency for approval), source (`manual,
  inventory_reorder, production_shortage, maintenance_shortage, operational_request`) and source
  reference.
- Lines: item (or non-catalog description), category, quantity, unit, needed-by date, preferred
  supplier, specification, estimated unit price, currency; `ordered_quantity` (Σ linked PO line
  quantities net of cancellations), status `open → partially_ordered → ordered`, `cancelled`,
  `closed`. Editing is allowed in `draft` and `returned` only.
- **Traceability:** `po_line_requisition (po_line_id, requisition_line_id, quantity)` — one
  requisition line may be ordered on several POs, one PO line may consolidate lines of several
  requisitions (same item, unit and plant). Cancelling PO quantity releases the links (newest first)
  so the requisition line becomes orderable again.

### 4.2 Demand signals

`demand_signal(source_type, item, quantity, unit, needed by, reference type/id/number, status open
→ converted | dismissed)`. `inventory_reorder`: one **open** signal per (plant, item) — a repeated
event updates the quantity. Shortages: one signal per (reservation, item) for ever (`source_key`).
*Convert* creates a draft requisition (one line per signal, source references kept) and marks the
signals converted. Policy `auto_requisition_from_signals` creates that draft automatically — it is
never submitted, approved or ordered automatically.

### 4.3 Suppliers

```mermaid
stateDiagram-v2
  [*] --> prospect
  prospect --> under_evaluation: start evaluation
  under_evaluation --> pending_approval: submit (qualification recorded)
  pending_approval --> approved: final approval
  pending_approval --> under_evaluation: rejected / changes requested
  approved --> active: first PO issued / activate
  approved --> on_hold
  active --> on_hold: hold (reason)
  on_hold --> active: release hold
  approved --> suspended
  active --> suspended: suspend (reason)
  on_hold --> suspended
  suspended --> under_evaluation: re-qualify
  prospect --> inactive
  approved --> inactive
  active --> inactive: deactivate (reason)
  on_hold --> inactive
  inactive --> prospect: reactivate
```

Qualification records (`initial, requalification, audit`) carry a score (0–100), a result
(`qualified, conditional, not_qualified`), validity and notes; submitting needs a `qualified` or
`conditional` record. Supplier approval uses the approval engine (subject `supplier`, amount 0;
rules may require more levels for `high` risk). Supplier risk (`low, medium, high`) is a field
maintained by supplier managers. Usable for orders: `approved`, `active`; invitable to RFQs:
everything except `suspended`, `inactive` (and `prospect` only with `allow_prospect_in_rfq`).

### 4.4 RFQs, quotations, comparison and award

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> sent: send (≥ 1 line, ≥ 1 supplier)
  sent --> closed: close bidding (deadline job or manual)
  sent --> awarded: award approved
  closed --> awarded: award approved
  draft --> cancelled
  sent --> cancelled
  closed --> cancelled
```

- RFQ lines come from approved requisition lines (quantities still to order) or are entered
  manually (manual RFQ, permission `rfq.manage`). Suppliers: `invited → sent → responded |
  declined | no_response`.
- **Quotation** (`QT-`) per supplier: supplier reference, `received_at`, `valid_until`, currency,
  exchange rate (frozen at entry from `exchange_rate`), payment / delivery terms, lead time, warranty,
  comments, source (`manual_entry, document, portal`), documents; lines (RFQ line, quoted quantity,
  unit price, discount %, tax rate, lead time, MOQ, alternative offered + description, specification
  compliance `compliant | partial | non_compliant`); charges (`freight, insurance, packaging,
  customs, handling, other`). Totals are computed and stored (subtotal, discount, tax, charges,
  total, total in base currency). **Revise** creates `revision_no + 1` and marks the previous one
  `superseded`; withdrawn quotations stay visible.
- **Comparison** (`GET /rfqs/{id}/comparison`): per supplier the current quotation with, per RFQ
  line, quoted unit price, extended amount and base-currency amount; quotation-level landed cost =
  lines + charges (+ tax when `compare_including_tax`); lead time; supplier on-time rate and quality
  rate (§10); payment term days; warranty months; technical compliance; validity. Normalised scores
  0–100 per criterion (lowest cost = 100, others `min/value·100`; shortest lead time likewise;
  performance rates as they are; payment days relative to the longest; warranty relative to the
  longest; non-compliance caps the score at 0 for compliance) and the **weighted score** with the
  policy weights. The lowest price is **marked, not chosen**.
- **Evaluation** (`quotation_evaluation`, append-only): evaluator scores per criterion (override of
  the computed ones), technical compliance, recommendation, notes.
- **Award** (`sourcing_decision` + `sourcing_award` lines): quotation, lines awarded with quantity,
  `selection_basis` (`best_value, lowest_price, technical, single_source, emergency, other`),
  justification (required when the awarded landed cost is not the lowest among valid, compliant
  quotations or fewer than `min_quotations` were received), comparison snapshot. Approval by rule
  (subject `sourcing_decision`, amount = awarded base amount). Approval → decision `approved`,
  quotation `selected`, the others `not_selected`, RFQ `awarded`; the decision can then be turned
  into a PO. Expired quotations and unqualified suppliers cannot be awarded.

### 4.5 Approvals

`approval_request`: subject (`requisition, supplier, sourcing_decision, purchase_order,
po_amendment, po_cancellation`), subject id and number, plant (null for suppliers), amount and
currency + base amount, matched rule, `required_levels` 1–3, `current_level`, status `pending →
approved | rejected | changes_requested | cancelled` (*partially approved* = pending with
`current_level > 0`), `due_at`, escalation count.

**Rule resolution** (`approval_rule`, organization config): conditions — subject, plant,
department, category, procurement type, emergency flag, supplier risk, amount range `[min, max)` in
the base currency; result — `required_levels` (0–3). Candidates are active rules whose every set
condition matches; the lowest `priority` wins, then the most conditions, then the code. No match →
the policy default for the subject. Zero levels → the effect happens immediately (no request).

**Decide** (`approve`, `reject`, `request_changes`): needs `procurement.approval.decide` at the
plant **and** the subject permission (`requisition.approve`, `supplier.approve`, `rfq.award`,
`po.approve`), plus an **authority** ≥ the base amount when authorities exist for the subject.
Separation of duties: approver ≠ requester of the request, ≠ the document's requester / buyer
(policy `sod_requester_cannot_approve`, `sod_buyer_cannot_approve`), one person per level.
Delegation: an active delegation lets the delegate act for the delegator on the listed subjects
(`on_behalf_of` recorded); it never grants permissions or authority. Final approval executes the
subject's effect in the same transaction; rejection / changes requested call the subject's revert
path. Overdue requests (`due_at` passed) are escalated by the job (`approval.escalated`, count +1).

### 4.6 Purchase orders

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> pending_approval: submit (levels ≥ 1)
  draft --> approved: submit (no approval)
  pending_approval --> approved: final approval
  pending_approval --> draft: rejected / changes requested
  approved --> issued: issue (revision snapshot)
  issued --> acknowledged: supplier acknowledgement
  issued --> partially_confirmed: confirmation
  acknowledged --> partially_confirmed
  issued --> confirmed
  acknowledged --> confirmed
  partially_confirmed --> confirmed
  issued --> partially_received: receipt posted
  acknowledged --> partially_received
  partially_confirmed --> partially_received
  confirmed --> partially_received
  partially_received --> received: all lines complete
  confirmed --> received
  received --> closed: close
  partially_received --> closed: short close (reason)
  approved --> on_hold
  issued --> on_hold: hold (reason)
  on_hold --> issued: release (previous state)
  draft --> cancelled
  approved --> cancelled
  issued --> cancelled: cancellation approved (nothing received)
```

- Header: plant, supplier (+ code/name snapshot), `procurement_type`, `is_emergency`, buyer, department,
  order date, expected delivery date, currency + exchange rate (frozen at approval), payment and
  delivery terms (code + text snapshot), Incoterm place, delivery and billing address (JSON
  snapshot), terms text, source (`requisition, sourcing_decision, manual`), totals (subtotal,
  discount, tax, charges, total, total in base currency), `revision_no`, `reissue_required`,
  `amendment_pending`.
- Lines: item / description, category, supplier item code, quantity, unit, unit price, discount %,
  tax code + rate, line amounts, requested date, **original promised date** (first confirmation,
  never changed), confirmed date and quantity (latest), received, accepted, rejected and cancelled
  quantities; status `open, partially_received, received, cancelled, closed`.
- **Creation rules:** from requisition lines (approved, outstanding quantity, same plant; lines of
  several requisitions consolidate per item/unit when `consolidate`); a PO whose base amount is above
  `rfq_required_above` needs an approved award **or** a sourcing exception (`single_source` /
  `emergency` + justification, recorded on the PO); manual POs need `po.create` and still follow
  approvals. The supplier must be usable (§4.3).
- **Issue** freezes revision *n* (`purchase_order_revision` snapshot of header, lines and charges),
  writes `price_history`, sets the supplier `active` and publishes `purchase_order.issued`.
- **Confirmations** (append-only): acknowledgement, or per-line confirmed quantity and date.
- **Amendments** (`POST /purchase-orders/{id}/amend`): proposed header and line changes (quantity ≥
  accepted + pending receipts, price, discount, tax, dates, terms, new lines) → revision row with the
  diff → *material* changes need approval (`po_amendment`); approval (or no approval) applies the
  change, increments `revision_no`, sets `reissue_required`, and a confirmed PO returns to `issued`
  (the supplier must confirm the new terms). One pending amendment at a time.
- **Cancellation**: draft / approved → cancel (reason). Issued and later → cancellation request
  for the whole PO or line quantities (≤ outstanding − pending receipts) → `po_cancellation`
  approval → quantities cancelled, requisition links released; a PO with everything received or
  cancelled becomes `received` (or `cancelled` when nothing was received).
- **Close**: `received` → closed; `partially_received` → short close (reason) cancels the remaining
  outstanding quantity. Closure never deletes anything.

### 4.7 Supplier deliveries

Statuses `expected → shipped → in_transit → arrived → partially_received → received`, `cancelled`.
A delivery lists PO lines and announced quantities; tracking fields (carrier, transport mode,
tracking number, shipment reference, supplier ASN / delivery note), dates (estimated ship, actual
ship, **expected arrival**, actual arrival). `delivery_event` (append-only): `shipped, in_transit,
customs, out_for_delivery, arrived, delayed, eta_changed, note`, with an optional `external_event_id`
(duplicates ignored) — milestones move the status forward only. The job marks deliveries whose
expected arrival passed without arrival as **delayed** (once, event `delivery.delayed`). PO-line
delays are computed against the baseline date (§10). Discrepancies: `short_shipment,
over_shipment, damaged, missing, wrong_item, quality_rejection, late_delivery, documentation,
other`, with quantity, status `open → resolved | cancelled` and a resolution (`replacement,
credit_note, return_to_supplier, accepted, written_off, other`).

### 4.8 Goods receipts and inventory posting

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> validated: validate
  validated --> draft: edit
  validated --> posting: post (instruction sent)
  posting --> posted: inventory posted / already posted
  posting --> posting_failed: inventory rejected / no answer after N attempts
  posting_failed --> posting: resend
  posting_failed --> cancelled: cancel
  draft --> cancelled
  validated --> cancelled
  posted --> reversal_pending: reverse (reason)
  reversal_pending --> reversed: inventory reversed
  reversal_pending --> posted: inventory refused (error kept)
```

- Lines: PO line, item, unit (= PO unit), delivery note quantity, received, accepted, rejected,
  damaged, missing (= delivery note − received when given), location (inventory location id),
  lot number, supplier lot, manufactured / expiry dates, serial numbers, rejection reason, notes;
  after posting: inventory lot id, inventory status (`available` / `inspection`), quality result.
- **Validate** (PO row locked): PO in a receivable state; lines of this PO; `received = accepted +
  rejected`, `damaged ≤ rejected`; Σ(accepted) of this receipt + accepted and pending of other
  receipts ≤ outstanding · (1 + tolerance) — beyond needs `procurement.receipt.over_receive` and
  `over_receipt_reason`; a location for posted quantities; lot items need a lot number; serial items
  need serial numbers = accepted quantity. Validation creates `discrepancy` rows for rejected,
  damaged and missing quantities (source `goods_receipt`).
- **Post** writes `posting_status = pending`, `posting_attempts + 1` and the instruction event
  (§8.3): accepted quantities with no explicit status (inventory decides `available` or
  `inspection` from the item's `inspection_on_receipt`), rejected quantities with status `rejected`
  when the policy `rejected_receipt_handling = post_as_rejected` (otherwise they are refused at the
  dock and not taken into stock). Unit cost = PO net unit price converted to the base currency.
- **Outcome** `posted` / `already_posted`: receipt `posted` with movement id/number and lots; PO
  lines `received/accepted/rejected` quantities, line and PO statuses; delivery received quantities
  and status; requisition statuses unchanged (they follow ordering). `rejected`: `posting_failed`
  with inventory's code; nothing changed. No answer within `posting_retry_minutes` → re-sent (same
  request id) up to `posting_max_attempts`, then `posting_failed` (`NO_RESPONSE`).
- **Reversal**: posted receipts only, reason required, permission `receipt.reverse`; inventory
  reverses its movement (refuses `INSUFFICIENT_STOCK` when the goods were issued); on `reversed` the
  PO line quantities are reduced again and the receipt becomes `reversed`. A corrected receipt is a
  new receipt.

### 4.9 Procurement history and timeline

`GET /timeline?type=&id=` walks the relationships from any document: requisition ↔ RFQ lines ↔
quotations ↔ sourcing decisions ↔ PO lines (`po_line_requisition`, `sourcing_decision_id`) ↔
deliveries ↔ goods receipts ↔ inventory movement numbers, plus every approval request, and merges the
transition logs of all of them into one ordered timeline (cancelled, amended and reversed documents
included).

---

## 5. Report 5 — Database design

Conventions (as Modules C–G): UUIDv7 ids, `timestamptz`, `date`, `numeric(18,6)` quantities,
**`numeric(20,6)` money**, `numeric(20,10)` exchange rates, `numeric(9,4)` percentages, never floats;
`varchar + CHECK` for controlled values; `version` for optimistic locking; `created_by/updated_by`;
`pk_/uq_/fk_/ix_/ck_` prefixes; no `ON DELETE CASCADE`. Every table has `tenant_id` (tenant RLS);
plant-owned tables have `site_id` (restrictive plant RLS) and composite FKs `(tenant_id, site_id,
…)`.

### 5.1 ERD

```mermaid
erDiagram
  SUPPLIER ||--o{ SUPPLIER_CONTACT : contacts
  SUPPLIER ||--o{ SUPPLIER_ADDRESS : addresses
  SUPPLIER ||--o{ SUPPLIER_CATEGORY : categories
  PURCHASE_CATEGORY ||--o{ SUPPLIER_CATEGORY : ""
  SUPPLIER ||--o{ SUPPLIER_ITEM : catalog
  ITEM_REF |o--o{ SUPPLIER_ITEM : ""
  SUPPLIER ||--o{ SUPPLIER_CERTIFICATION : certifications
  SUPPLIER ||--o{ SUPPLIER_QUALIFICATION : qualifications
  SUPPLIER ||--o{ SUPPLIER_COMMUNICATION : communication
  DEMAND_SIGNAL }o--o| REQUISITION_LINE : "converted into"
  REQUISITION ||--|{ REQUISITION_LINE : lines
  REQUISITION_LINE |o--o{ RFQ_LINE : sourced
  RFQ ||--|{ RFQ_LINE : lines
  RFQ ||--o{ RFQ_SUPPLIER : invitations
  SUPPLIER ||--o{ RFQ_SUPPLIER : ""
  RFQ ||--o{ QUOTATION : quotations
  SUPPLIER ||--o{ QUOTATION : ""
  QUOTATION |o--o| QUOTATION : "revision of"
  QUOTATION ||--|{ QUOTATION_LINE : lines
  RFQ_LINE ||--o{ QUOTATION_LINE : quoted
  QUOTATION ||--o{ QUOTATION_CHARGE : charges
  QUOTATION ||--o{ QUOTATION_EVALUATION : evaluations
  RFQ ||--o{ SOURCING_DECISION : awards
  QUOTATION ||--o{ SOURCING_DECISION : ""
  SOURCING_DECISION ||--|{ SOURCING_AWARD : lines
  QUOTATION_LINE ||--o{ SOURCING_AWARD : ""
  SUPPLIER ||--o{ PURCHASE_ORDER : ""
  SOURCING_DECISION |o--o{ PURCHASE_ORDER : "ordered as"
  PURCHASE_ORDER ||--|{ PURCHASE_ORDER_LINE : lines
  PURCHASE_ORDER_LINE ||--o{ PO_LINE_REQUISITION : ""
  REQUISITION_LINE ||--o{ PO_LINE_REQUISITION : "ordered on"
  QUOTATION_LINE |o--o{ PURCHASE_ORDER_LINE : priced
  PURCHASE_ORDER ||--o{ PURCHASE_ORDER_CHARGE : charges
  PURCHASE_ORDER ||--o{ PURCHASE_ORDER_REVISION : revisions
  PURCHASE_ORDER ||--o{ PURCHASE_ORDER_CONFIRMATION : confirmations
  PURCHASE_ORDER ||--o{ SUPPLIER_DELIVERY : deliveries
  SUPPLIER_DELIVERY ||--|{ SUPPLIER_DELIVERY_LINE : lines
  PURCHASE_ORDER_LINE ||--o{ SUPPLIER_DELIVERY_LINE : ""
  SUPPLIER_DELIVERY ||--o{ DELIVERY_EVENT : tracking
  PURCHASE_ORDER ||--o{ GOODS_RECEIPT : receipts
  SUPPLIER_DELIVERY |o--o{ GOODS_RECEIPT : ""
  GOODS_RECEIPT ||--|{ GOODS_RECEIPT_LINE : lines
  PURCHASE_ORDER_LINE ||--o{ GOODS_RECEIPT_LINE : received
  GOODS_RECEIPT_LINE |o--o{ DISCREPANCY : ""
  SUPPLIER_DELIVERY |o--o{ DISCREPANCY : ""
  PURCHASE_ORDER_LINE ||--o{ PRICE_HISTORY : prices
  SUPPLIER ||--o{ SUPPLIER_QUALITY_RECORD : "quality outcomes"
  APPROVAL_RULE |o--o{ APPROVAL_REQUEST : matched
  APPROVAL_REQUEST ||--o{ APPROVAL_DECISION : levels
```

`GOODS_RECEIPT` holds the **inventory movement id and number** (and the reversal movement) — the
inventory ledger itself stays in inventory.

### 5.2 Table catalogue and ownership

| Group (module) | Table | Scope | Authoritative here? |
|---|---|---|---|
| Projections | `site_ref`, `item_ref`, `employee_ref`, `department_ref` | org | No — organization, product-definition, workforce |
| Configuration | `number_sequence`, `procurement_policy`, `purchase_category`, `commercial_term`, `tax_code`, `exchange_rate`, `approval_rule`, `approval_authority`, `approval_delegation` | org | Yes |
| Suppliers | `supplier`, `supplier_contact`, `supplier_address`, `supplier_category`, `supplier_item`, `supplier_certification`, `supplier_qualification`, `supplier_communication`, `supplier_quality_record` | org | Yes (supplier master) |
| Demand | `demand_signal`, `requisition`, `requisition_line` | plant | Yes |
| Sourcing | `rfq`, `rfq_line`, `rfq_supplier`, `quotation`, `quotation_line`, `quotation_charge`, `quotation_evaluation`, `sourcing_decision`, `sourcing_award` | plant | Yes |
| Approvals | `approval_request`, `approval_decision` | org (plant column, filtered by permission) | Yes |
| Orders | `purchase_order`, `purchase_order_line`, `po_line_requisition`, `purchase_order_charge`, `purchase_order_revision`, `purchase_order_confirmation`, `price_history` | plant | Yes |
| Deliveries | `supplier_delivery`, `supplier_delivery_line`, `delivery_event`, `discrepancy` | plant | Yes |
| Receipts | `goods_receipt`, `goods_receipt_line` | plant | Receipt documents yes; stock no |
| Platform | `outbox_event`, `inbox_event`, `audit_record`, `state_transition_log`, `idempotency_record` | org | service kit |

Approval requests also cover suppliers (organization-wide), so the approval tables carry a nullable
`site_id` without the restrictive plant policy; queries filter by the plants where the caller holds
the approval or read permission.

### 5.3 Projections

| Table | Source | Columns |
|---|---|---|
| `site_ref` | `mom.organization.site.state.v1` | code, name, time_zone, status |
| `department_ref` | `mom.organization.department.state.v1` | code, name, site_id, status |
| `item_ref` | `mom.product_definition.item.state.v1` | code, name, item_type, base_uom, tracking, procurement, status |
| `uom_conversion_ref` | `mom.inventory.uom_conversion.state.v1` | item_id (NULL = global), from_uom, to_uom, factor, status (§12.5) |
| `employee_ref` | `mom.workforce.employee.state.v1` | employee_number, display_name, employment_status, primary_site_id, site_ids, user_id, department_id |

### 5.4 Configuration

| Table | Columns | Constraints / rules |
|---|---|---|
| `number_sequence` | tenant_id, sequence_key, next_value | PK (tenant_id, sequence_key). `PR-`, `RFQ-`, `QT-`, `SD-`, `PO-`, `DL-`, `GR-`, `DSC-`, `PA-` |
| `procurement_policy` | tenant_id (PK), settings jsonb, version, updated_at, updated_by | Missing row / keys = defaults (§12.2) |
| `purchase_category` | id, code, name, description, parent_id, item_types text[], status, version, audit | `uq (tenant_id, code)`; item types map catalog items to a default category |
| `commercial_term` | id, term_type (`payment, delivery`), code, name, description, net_days, incoterm, status, version, audit | `uq (tenant_id, term_type, code)`; `ck net_days ≥ 0` |
| `tax_code` | id, code, name, rate_percent numeric(9,4), status, version, audit | `uq (tenant_id, code)`; `ck rate 0..100` |
| `exchange_rate` | id, currency_code, rate_to_base numeric(20,10), valid_from date, source, created_at, created_by | `uq (tenant_id, currency_code, valid_from)`; `ck rate > 0`; append-only; rate in effect on a day = latest `valid_from ≤ day` |
| `approval_rule` | id, code, name, subject_type, site_id, department_id, category_id, procurement_type, is_emergency, supplier_risk, min_amount, max_amount, required_levels 0..3, priority, status, version, audit | `uq (tenant_id, code)`; `ck max > min`; `ix (tenant_id, subject_type, status)` |
| `approval_authority` | id, user_id, subject_types text[], site_id, max_amount, status, notes, version, audit | `ck max_amount ≥ 0` |
| `approval_delegation` | id, delegator_user_id, delegate_user_id, subject_types text[], site_id, valid_from, valid_to, reason, status (`active, revoked`), audit | `ck delegate ≠ delegator`, `ck valid_to > valid_from` |

### 5.5 Suppliers

| Table | Columns | Constraints / rules |
|---|---|---|
| `supplier` | id, code, legal_name, trading_name, registration_number, tax_id, website, email, phone, country_code, status (8), risk_level (`low, medium, high`), currency_code, currencies text[], payment_term_id, delivery_term_id, standard_lead_time_days, min_order_value, delivery_regions, notes, status_reason, approved_at/by, last_order_at, attributes, version, audit | **`uq (tenant_id, code)`**; partial `uq (tenant_id, tax_id) WHERE tax_id IS NOT NULL`; `ix (tenant_id, status)`, trigram-free `ix (tenant_id, legal_name)` |
| `supplier_contact` | id, supplier_id, name, job_title, email, phone, mobile, is_primary, roles text[] (`sales, accounts, logistics, quality, technical`), status, version, audit | partial `uq (supplier_id) WHERE is_primary AND status = 'active'` |
| `supplier_address` | id, supplier_id, address_type (`registered, billing, shipping, remit_to, plant`), line1, line2, city, region, postal_code, country_code, is_primary, status, version, audit | partial `uq (supplier_id, address_type) WHERE is_primary AND status = 'active'` |
| `supplier_category` | id, supplier_id, category_id, is_preferred, created_at, created_by | `uq (supplier_id, category_id)` (delete allowed: assignment) |
| `supplier_item` | id, supplier_id, item_id null, category_id, supplier_item_code, description, uom, min_order_quantity, order_multiple, lead_time_days, unit_price, currency_code, price_valid_from, price_valid_to, is_preferred, status, notes, version, audit | `uq (supplier_id, supplier_item_code)`; partial `uq (item_id) WHERE is_preferred AND status = 'active'` (one preferred source per item); `ck item_id or description` |
| `supplier_certification` | id, supplier_id, cert_type (`iso_9001, iso_14001, iatf_16949, as9100, iso_45001, halal, food_safety, other`), name, certificate_number, issuer, issued_on, expires_on, document_id, status (`valid, expired, revoked`), version, audit | `ck expires_on ≥ issued_on`; expired derived when `expires_on < today` |
| `supplier_qualification` | id, supplier_id, qualification_type (`initial, requalification, audit`), score 0..100, result (`qualified, conditional, not_qualified`), criteria jsonb, valid_until, notes, evaluated_by, evaluated_at | append-only |
| `supplier_communication` | id, supplier_id, site_id null, channel (`email, phone, meeting, portal, letter, other`), direction (`inbound, outbound`), subject, body, contact_id, related_type (`rfq, quotation, purchase_order, delivery, goods_receipt, discrepancy`), related_id, occurred_at, recorded_by, created_at | append-only; `ix (supplier_id, occurred_at)`, `ix (related_id)` |
| `supplier_quality_record` | id, supplier_id null, supplier_code, site_id null, source (`inspection, ncr`), source_id, source_number, result (`passed, failed, conditional, ncr`), severity, item_id, lot_id, occurred_at | **`uq (tenant_id, source, source_id)`** (idempotent consumer); `ix (supplier_code, occurred_at)` |

### 5.6 Demand, requisitions and sourcing (plant)

| Table | Columns | Constraints / rules |
|---|---|---|
| `demand_signal` | id, site_id, source_type (`inventory_reorder, production_shortage, maintenance_shortage, other_shortage`), source_key, item_id, quantity, uom, needed_by, reference_type, reference_id, reference_number, status (`open, converted, dismissed`), requisition_id, requisition_line_id, data jsonb, occurrences, first_seen_at, last_seen_at, resolved_at, resolved_by, version | **`uq (tenant_id, source_key)`**; **partial `uq (tenant_id, site_id, item_id) WHERE status = 'open' AND source_type = 'inventory_reorder'`** |
| `requisition` | id, site_id, requisition_number, title, requisition_type, priority, status (9), source_type, source_reference, department_id, requester_employee_id, requested_by, needed_by, justification, emergency_justification, currency_code, estimated_total, estimated_total_base, approval_request_id, submitted_at, approved_at, approved_by, rejection_reason, return_reason, cancel_reason, closed_at, close_reason, attributes, version, audit | `uq (tenant_id, requisition_number)`; `ck emergency ⇒ emergency_justification`; `ix (tenant_id, site_id, status)` |
| `requisition_line` | id, site_id, requisition_id, line_no, item_id, description, category_id, quantity, uom, base_uom, conversion_factor, needed_by, preferred_supplier_id, specification, estimated_unit_price, currency_code, estimated_amount, ordered_quantity, status (`open, partially_ordered, ordered, cancelled, closed`), source_type, source_reference_id, source_reference_number, demand_signal_id, notes, version | `uq (requisition_id, line_no)`; `ck quantity > 0`, `ck ordered_quantity ≥ 0`, `ck item_id or description`; `ix (item_id)` |
| `rfq` | id, site_id, rfq_number, title, status (`draft, sent, closed, awarded, cancelled`), requisition_id, currency_code, response_due_at, delivery_site_note, terms, notes, sent_at, closed_at, awarded_at, cancel_reason, version, audit | `uq (tenant_id, rfq_number)` |
| `rfq_line` | id, site_id, rfq_id, line_no, requisition_line_id, item_id, description, quantity, uom, needed_by, specification | `uq (rfq_id, line_no)`; `ck quantity > 0` |
| `rfq_supplier` | id, site_id, rfq_id, supplier_id, contact_id, status (`invited, sent, responded, declined, no_response`), invited_at, sent_at, responded_at, decline_reason, external_reference | **`uq (rfq_id, supplier_id)`** |
| `quotation` | id, site_id, quotation_number, rfq_id, supplier_id, revision_no, revision_of_id, status (`received, evaluated, selected, not_selected, superseded, withdrawn`), supplier_reference, source, received_at, valid_until, currency_code, exchange_rate, payment_term_id, delivery_term_id, incoterm_place, lead_time_days, warranty_months, comments, subtotal, discount_total, tax_total, charges_total, total, total_base, is_late, version, audit | `uq (tenant_id, quotation_number)`; **partial `uq (rfq_id, supplier_id) WHERE status NOT IN ('superseded','withdrawn')`** (one current quotation per supplier); `uq (revision_of_id)` |
| `quotation_line` | id, site_id, quotation_id, rfq_line_id, line_no, quantity, uom, unit_price, discount_percent, tax_rate_percent, amount (net), tax_amount, lead_time_days, min_order_quantity, is_alternative, alternative_description, compliance (`compliant, partial, non_compliant`), comments | `uq (quotation_id, rfq_line_id)`; `ck unit_price ≥ 0`, `ck discount 0..100` |
| `quotation_charge` | id, site_id, quotation_id, charge_type, description, amount | `ck amount ≥ 0` |
| `quotation_evaluation` | id, site_id, quotation_id, scores jsonb, technical_compliance, total_score, recommendation (`recommended, acceptable, not_recommended`), notes, evaluated_by, evaluated_at | append-only |
| `sourcing_decision` | id, site_id, decision_number, rfq_id, quotation_id, supplier_id, status (`pending_approval, approved, rejected, cancelled`), selection_basis, justification, is_lowest_cost, quotation_count, comparison jsonb, total_amount, currency_code, total_base, approval_request_id, decided_by, decided_at, approved_at, version, audit | `uq (tenant_id, decision_number)` |
| `sourcing_award` | id, site_id, decision_id, rfq_line_id, quotation_line_id, quantity, unit_price, amount | `uq (decision_id, rfq_line_id)` |

### 5.7 Approvals

| Table | Columns | Constraints / rules |
|---|---|---|
| `approval_request` | id, site_id null, request_number, subject_type, subject_id, subject_number, summary, amount, currency_code, amount_base, rule_id, required_levels, current_level, status, requested_by, requested_at, due_at, escalated_at, escalation_count, completed_at, owner_user_id (requester / buyer for SoD), version | `uq (tenant_id, request_number)`; **partial `uq (tenant_id, subject_type, subject_id) WHERE status = 'pending'`**; `ck levels 1..3` |
| `approval_decision` | id, site_id, request_id, level, decision (`approved, rejected, changes_requested`), decided_by, on_behalf_of, comments, decided_at | append-only; **partial `uq (request_id, level) WHERE decision = 'approved'`** |

### 5.8 Orders, deliveries and receipts (plant)

| Table | Columns | Constraints / rules |
|---|---|---|
| `purchase_order` | id, site_id, po_number, revision_no, status (12), supplier_id, supplier_code, supplier_name, procurement_type, is_emergency, buyer_user_id, department_id, order_date, expected_delivery_date, currency_code, exchange_rate, payment_term_id, payment_terms_text, delivery_term_id, delivery_terms_text, incoterm_place, delivery_address jsonb, billing_address jsonb, terms_text, notes, source_type, sourcing_decision_id, sourcing_exception, sourcing_justification, subtotal, discount_total, tax_total, charges_total, total, total_base, approval_request_id, approved_at, approved_by, issued_at, issued_by, acknowledged_at, confirmed_at, closed_at, closed_by, close_reason, cancel_reason, hold_reason, status_before_hold, reissue_required, amendment_pending, attributes, version, audit | `uq (tenant_id, po_number)`; `ck exchange_rate > 0`; `ix (tenant_id, site_id, status)`, `ix (supplier_id, order_date)` |
| `purchase_order_line` | id, site_id, purchase_order_id, line_no, item_id, description, category_id, supplier_item_code, quantity, uom, base_uom, conversion_factor, unit_price, discount_percent, tax_code_id, tax_rate_percent, amount, tax_amount, requested_date, original_promised_date, confirmed_date, confirmed_quantity, received_quantity, accepted_quantity, rejected_quantity, cancelled_quantity, status, quotation_line_id, notes, version | `uq (purchase_order_id, line_no)`; `ck quantity > 0`; **`ck cancelled + accepted ≤ quantity + over-delivery`** is a command rule (tolerance); `ck received = accepted + rejected`; `ix (item_id)` |
| `po_line_requisition` | id, site_id, po_line_id, requisition_line_id, quantity, created_at | `uq (po_line_id, requisition_line_id)`; `ck quantity ≥ 0` |
| `purchase_order_charge` | id, site_id, purchase_order_id, charge_type, description, amount | `ck amount ≥ 0` |
| `purchase_order_revision` | id, site_id, purchase_order_id, revision_no, kind (`issue, amendment`), status (`pending_approval, applied, rejected, cancelled`), reason, changes jsonb, snapshot jsonb, is_material, total_before, total_after, approval_request_id, created_by, created_at, applied_at | `uq (purchase_order_id, revision_no, kind)`; partial `uq (purchase_order_id) WHERE status = 'pending_approval'` |
| `purchase_order_confirmation` | id, site_id, purchase_order_id, confirmation_no, kind (`acknowledgement, confirmation, rejection`), supplier_reference, lines jsonb, notes, confirmed_at, recorded_by, recorded_at | append-only; `uq (purchase_order_id, confirmation_no)` |
| `price_history` | id, site_id, item_id, supplier_id, purchase_order_id, po_line_id, quotation_id, source (`purchase_order, quotation`), unit_price, currency_code, unit_price_base, quantity, uom, price_date | append-only; `ix (item_id, price_date)`, `ix (supplier_id, price_date)` |
| `supplier_delivery` | id, site_id, delivery_number, purchase_order_id, supplier_id, status, supplier_reference, carrier, transport_mode, tracking_number, shipment_reference, estimated_ship_date, actual_ship_date, expected_arrival_date, original_expected_arrival_date, actual_arrival_at, is_delayed, delayed_flagged_at, notes, version, audit | `uq (tenant_id, delivery_number)`; partial `uq (tenant_id, supplier_id, supplier_reference) WHERE supplier_reference IS NOT NULL` |
| `supplier_delivery_line` | id, site_id, delivery_id, po_line_id, quantity, received_quantity | `uq (delivery_id, po_line_id)`; `ck quantity > 0` |
| `delivery_event` | id, site_id, delivery_id, event_type, occurred_at, location, description, expected_arrival_date, external_event_id, recorded_by, recorded_at | append-only; partial `uq (delivery_id, external_event_id)` |
| `discrepancy` | id, site_id, discrepancy_number, source (`delivery, goods_receipt`), purchase_order_id, po_line_id, delivery_id, goods_receipt_id, goods_receipt_line_id, supplier_id, discrepancy_type, quantity, description, status, resolution, resolution_notes, resolved_by, resolved_at, version, audit | `uq (tenant_id, discrepancy_number)`; `ix (supplier_id, created_at)` |
| `goods_receipt` | id, site_id, receipt_number, purchase_order_id, supplier_id, delivery_id, status (9), received_at, received_by_employee_id, delivery_note_number, packing_list_number, carrier, notes, over_receipt_reason, validated_by, validated_at, posting_attempts, posting_requested_at, posted_at, inventory_movement_id, inventory_movement_number, posting_error_code, posting_error, reversal_reason, reversal_requested_at, reversal_movement_id, reversal_movement_number, reversed_at, cancel_reason, version, audit | `uq (tenant_id, receipt_number)`; `ix (purchase_order_id)`; partial `ix (posting_requested_at) WHERE status IN ('posting','reversal_pending')` |
| `goods_receipt_line` | id, site_id, goods_receipt_id, po_line_id, line_no, item_id, uom, delivery_note_quantity, received_quantity, accepted_quantity, rejected_quantity, damaged_quantity, missing_quantity, location_id, lot_number, supplier_lot_number, manufactured_on, expires_on, serial_numbers text[], unit_cost_base, rejection_reason, notes, inventory_lot_id, inventory_status, quality_result, quality_reference | `uq (goods_receipt_id, line_no)`; **`ck received = accepted + rejected`**, `ck damaged ≤ rejected`, `ck quantities ≥ 0`, `ck received > 0` |

### 5.9 Tenant isolation, RLS and grants

All tables: `tenant_isolation` + `system_access`. Plant tables: restrictive `site_scope`. Approval
and supplier tables are organization tables (reads filtered by permission in queries). Append-only
for the app role: `exchange_rate`, `supplier_qualification`, `supplier_communication`,
`quotation_evaluation`, `approval_decision`, `purchase_order_confirmation`, `price_history`,
`delivery_event`, `supplier_quality_record`. DELETE only on `supplier_category` and on draft lines
(`requisition_line`, `rfq_line`, `rfq_supplier`, `quotation_line`, `quotation_charge`,
`purchase_order_line`, `purchase_order_charge`, `po_line_requisition`, `supplier_delivery_line`,
`goods_receipt_line`) through audited commands. Operational documents are never deleted: cancel /
void with reasons.

### 5.10 Indexing and migration

Lists by `(tenant_id, site_id, status)` + keyset on uuid7; history by `supplier_id`, `item_id` with
dates; jobs use partial pending indexes. Forward-only TypeScript migration `0001_initial`; defaults
are explicit idempotent calls (`POST /categories/seed-defaults`, `POST /terms/seed-defaults`). The
Drizzle model (`PROCUREMENT_TABLES`) is verified against the database in the integration tests.

---

## 6. Report 6 — Service architecture

One deployable `procurement-service`; the prompt's logical services are modules with their own
tables, calling each other in-process in one transaction.

| Logical service | Module (`services/procurement/src/application/…`) | Owns | APIs | Publishes | Consumes |
|---|---|---|---|---|---|
| A Requisitions | `requisitions.ts`, `demand.ts` | requisition, lines, demand signals, PO links (read) | /requisitions, /demand-signals | requisition.* | inventory reorder and shortage events |
| B Suppliers | `suppliers.ts` | supplier and its children | /suppliers, /supplier-items | supplier.*, supplier.state | quality inspections / NCRs (quality records) |
| C Sourcing | `sourcing.ts`, `domain/comparison.ts` | rfq, lines, suppliers, quotations, evaluations, decisions | /rfqs, /quotations, /sourcing-decisions | rfq.*, quotation.*, supplier.selected | — |
| D Approvals | `approvals.ts` | rules, authorities, delegations, requests, decisions | /approvals, /approval-rules, /approval-authorities, /delegations | approval.requested / completed / escalated | — |
| E Purchase orders | `orders.ts`, `amendments.ts` | PO, lines, links, charges, revisions, confirmations, price history | /purchase-orders | purchase_order.* | — |
| F Deliveries | `deliveries.ts` | deliveries, lines, events, discrepancies, communication | /deliveries, /discrepancies, /communications | delivery.* | — |
| G Receipts & inventory integration | `receipts.ts` | goods receipts and lines | /goods-receipts | goods_receipt.*, posting / reversal instructions | inventory answers |
| H Reporting | `reports.ts`, `timeline.ts` | — | /dashboard, /reports/*, /timeline | — | — |
| I Integration & events | `consumers.ts`, `events.ts`, `maintain.ts` | projections, retries, escalation | /events, /audit | outbox | site, department, item, employee, inventory, quality |

Processes: `procurement-api` (:8109), `procurement-relay` (outbox → Kafka),
`procurement-consumers`, `procurement-maintenance` (`maintain.ts`: posting retries, approval
escalation, RFQ deadlines, delivery delays every `PROCUREMENT_JOB_INTERVAL_SECONDS`, default 60).

**Failure handling.** Commands: one transaction, Idempotency-Key replay, If-Match versions, row
locks on the PO for receiving and amendments. Events: transactional outbox; relay retries with
backoff; consumers idempotent (inbox + natural keys) with DLQ. Inventory posting: explicit receipt
states (`posting`, `posted`, `posting_failed`, `reversal_pending`, `reversed`); inventory is
idempotent by external id, so re-sending never double-posts; retries with a limit, then a visible
exception with manual resend; no distributed transactions and no compensation needed because
procurement changes its quantities only after inventory's answer.

**Security boundaries.** Every route requires a principal and a permission; plant scope by RLS
(approval rows filtered by permission); consumers run as the system role and never approve, issue
or post anything on their own (they only create demand signals, draft requisitions when enabled,
and record answers).

---

## 7. Report 7 — API specification

All endpoints under **`/api/v1/procurement`**. JSON, RFC 9457 problems with stable codes,
`Idempotency-Key` on commands, `If-Match` on versioned updates and lifecycle actions, keyset
pagination (`cursor`, `limit` ≤ 200), filters as query parameters, newest first unless stated.
Quantities, prices, rates and money are decimal strings; timestamps ISO-8601 UTC.

| Area | Method & path | Permission |
|---|---|---|
| Policy | GET/PUT `/policy` | supplier.read / config.manage |
| Categories | GET/POST `/categories` · PATCH `/categories/{id}` · POST `/categories/seed-defaults` | supplier.read / config.manage |
| Terms | GET/POST `/terms` · PATCH `/terms/{id}` · POST `/terms/seed-defaults` | supplier.read / config.manage |
| Tax codes | GET/POST `/tax-codes` · PATCH `/tax-codes/{id}` | supplier.read / config.manage |
| Exchange rates | GET/POST `/exchange-rates` | supplier.read / config.manage |
| Approval rules & authorities | GET/POST `/approval-rules` · PATCH `/approval-rules/{id}` · GET/POST `/approval-authorities` · PATCH `/approval-authorities/{id}` · GET `/approval-rules/resolve` | config.manage |
| Delegations | GET/POST `/delegations` · POST `/delegations/{id}/revoke` | approval.decide |
| Suppliers | GET/POST `/suppliers` · GET/PATCH `/suppliers/{id}` · POST `/suppliers/{id}/start-evaluation\|submit\|activate\|hold\|release-hold\|suspend\|requalify\|deactivate\|reactivate` · GET `/suppliers/{id}/history\|performance\|orders\|quality` | supplier.read / manage / (approval) |
| Supplier children | POST `/suppliers/{id}/contacts\|addresses\|categories\|items\|certifications\|qualifications\|communications` · PATCH `/supplier-contacts/{cid}`, `/supplier-addresses/{aid}`, `/supplier-items/{sid}`, `/supplier-certifications/{cid}` · POST `/supplier-categories/{id}/remove` · GET `/supplier-items?item_id=` | supplier.manage |
| Demand signals | GET `/demand-signals` · POST `/demand-signals/convert` · POST `/demand-signals/{id}/dismiss` | requisition.read / create / manage |
| Requisitions | GET/POST `/requisitions` · GET/PATCH `/requisitions/{id}` · PUT `/requisitions/{id}/lines` · POST `/requisitions/{id}/submit\|withdraw\|cancel\|close` · GET `/requisitions/{id}/history\|orders` · GET `/requisition-lines/open` | requisition.read / create / manage |
| RFQs | GET/POST `/rfqs` · GET/PATCH `/rfqs/{id}` · PUT `/rfqs/{id}/lines` · POST `/rfqs/{id}/invite-suppliers\|remove-supplier\|send\|close\|cancel` · POST `/rfqs/{id}/suppliers/{sid}/decline` · GET `/rfqs/{id}/comparison` | rfq.read / manage |
| Quotations | GET/POST `/rfqs/{id}/quotations` · GET `/quotations/{id}` · POST `/quotations/{id}/revise\|withdraw\|evaluate` | rfq.manage / evaluate |
| Awards | POST `/rfqs/{id}/select-supplier` · GET `/sourcing-decisions/{id}` · POST `/sourcing-decisions/{id}/cancel` | rfq.award |
| Approvals | GET `/approvals` · GET `/approvals/pending` · GET `/approvals/{id}` · POST `/approvals/{id}/approve\|reject\|request-revision\|cancel` | approval.decide (+ subject permission) |
| Purchase orders | GET/POST `/purchase-orders` · POST `/purchase-orders/from-requisitions` · POST `/purchase-orders/from-award` · GET/PATCH `/purchase-orders/{id}` · PUT `/purchase-orders/{id}/lines` · PUT `/purchase-orders/{id}/charges` · POST `/purchase-orders/{id}/submit\|issue\|acknowledge\|confirm\|amend\|cancel\|request-cancellation\|hold\|release-hold\|close` · GET `/purchase-orders/{id}/history\|revisions\|receipts\|deliveries` | po.read / create / approve / issue / amend / cancel |
| Deliveries | POST/GET `/purchase-orders/{id}/deliveries` · GET `/deliveries` · GET/PATCH `/deliveries/{id}` · POST `/deliveries/{id}/update-tracking\|record-milestone\|record-discrepancy\|cancel` | po.read / delivery.record |
| Discrepancies | GET `/discrepancies` · POST `/discrepancies/{id}/resolve\|cancel` | receipt.read / delivery.record |
| Communications | GET `/communications?supplier_id&related_id` · POST `/suppliers/{id}/communications` | supplier.read / delivery.record or supplier.manage |
| Goods receipts | GET/POST `/goods-receipts` · GET `/goods-receipts/{id}` · PUT `/goods-receipts/{id}/lines` · POST `/goods-receipts/{id}/validate\|reopen\|post\|resend\|cancel\|reverse` · GET `/purchase-orders/{id}/receipts` · GET `/receiving/open-lines` | receipt.read / create / validate / post / reverse |
| History | GET `/timeline?type&id` · GET `/price-history?item_id&supplier_id` | po.read |
| Reports | GET `/dashboard` · `/reports/purchase-history\|supplier-performance\|delivery-performance\|purchase-price-analysis\|procurement-expenditure\|requisition-cycle-time\|discrepancies` | report.read (spend: spend.read) |
| Platform | GET `/events` · GET `/audit` | event.read / audit.read |

Example — record a quotation:

```http
POST /api/v1/procurement/rfqs/{id}/quotations
Idempotency-Key: 4f…
{ "supplier_id": "…", "supplier_reference": "Q-8812", "currency_code": "EUR",
  "valid_until": "2027-01-31", "lead_time_days": 21, "payment_term_id": "…", "warranty_months": 12,
  "lines": [ { "rfq_line_id": "…", "unit_price": "4.20", "discount_percent": "5", "tax_rate_percent": "0",
               "compliance": "compliant" } ],
  "charges": [ { "charge_type": "freight", "amount": "150" } ] }
→ 201 { "id": "…", "quotation_number": "QT-000003", "revision_no": 1, "total": "4140.00",
        "exchange_rate": "1.08", "total_base": "4471.20", … }
```

Errors: 422 with `violations[]`; 409 `INVALID_STATE_TRANSITION`, `VERSION_CONFLICT`,
`SELF_APPROVAL`, `AUTHORITY_EXCEEDED`, `ALREADY_DECIDED_LEVEL`, `SUPPLIER_NOT_QUALIFIED`,
`SUPPLIER_BLOCKED`, `QUOTATION_EXPIRED`, `JUSTIFICATION_REQUIRED`, `SOURCING_REQUIRED`,
`EXCHANGE_RATE_MISSING`, `QUANTITY_EXCEEDS_OUTSTANDING`, `OVER_DELIVERY`, `AMENDMENT_PENDING`,
`QUANTITY_BELOW_RECEIVED`, `APPROVAL_PENDING`, `NOTHING_TO_ORDER`, `LOT_REQUIRED`,
`SERIALS_REQUIRED`, `LOCATION_REQUIRED`, `RECEIPT_NOT_POSTED`, `NO_CHANGE`; 404; 403.

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.procurement.<entity>.<event>.v1`, topic `mom.procurement.<entity>.events.v1`)

| Event (prompt name) | Trigger | Data |
|---|---|---|
| `requisition.created / submitted / approved / rejected / returned / cancelled / closed` | lifecycle | requisition id/number, site, type, priority, emergency, department, totals (estimate, base), source, lines (item, quantity, unit) |
| `supplier.state` (compacted) and `supplier.status_changed` | any supplier change | supplier id, code, legal name, status, risk, currency — for future projections in inventory / quality |
| `rfq.created / sent / closed / awarded / cancelled` | lifecycle | rfq, site, lines, invited suppliers |
| `quotation.received / revised / evaluated` | quotations | quotation, rfq, supplier, currency, totals, base total, validity |
| `supplier.selected` | award approved | decision, rfq, quotation, supplier, amount, basis, lowest cost flag |
| `purchase_order.created / approved / issued / acknowledged / confirmed / amended / cancelled / on_hold / closed / received` | lifecycle | PO id/number, revision, site, supplier code, currency, totals (incl. base), lines (item, quantities, prices, dates) |
| `delivery.created / updated / delayed / arrived` | deliveries | delivery, PO, supplier, dates, status |
| `goods_receipt.created / validated / posted / reversed / discrepancy_recorded` | receipts | receipt, PO, supplier, lines (item, quantities, lot), movement number |
| `goods_receipt.posting_requested` / `goods_receipt.reversal_requested` | post / reverse | **instruction** (§8.3) |
| `approval.requested / completed / escalated` | approvals | request, subject, amount, level, outcome |

Envelope (kit CloudEvents): `id`, `type`, `tenantid`, `siteid`, `correlationid` (command or
triggering event), `causationid`, `actor`, `aggregateid`, `aggregateversion`, `data`. Consumers
deduplicate by event id (inbox). Versioning: `.v1`; breaking changes publish `.v2` side by side.

### 8.2 Consumed

| Topic / event | Effect |
|---|---|
| organization `site.state`, `department.state`; product-definition `item.state`; workforce `employee.state` | projections |
| `mom.inventory.stock.below_reorder_level.v1` | demand signal `inventory_reorder` (one open per plant + item; repeats update quantity and count) |
| `mom.inventory.reservation.shortage_detected.v1` | one demand signal per line: `production_shortage` (reference production order), `maintenance_shortage` (maintenance work order), `other_shortage` |
| `mom.inventory.stock.procurement_receipt_processed.v1` | posting / reversal outcome (§8.3) |
| `mom.quality.inspection.completed.v1` (type `incoming`, with supplier code) | `supplier_quality_record`; the receipt line with the same lot gets the quality result |
| `mom.quality.non_conformance.created.v1` (with supplier code) | `supplier_quality_record` (`ncr`, severity) |

Not consumed (prompt list) and why: `inventory.material.reservation.failed` /
`replenishment.required` (do not exist; covered by `reservation.shortage_detected` and
`below_reorder_level`), `inventory.batch.created` / `stock.received` (procurement learns the lots
from the posting answer), `production.material_requirement.*` and `order.material_shortage` (do not
exist; production shortages surface as inventory reservation shortages), `maintenance.spare_parts.required`
and `work_order.created` (spare parts reserve stock; shortages arrive through inventory),
`quality.inspection.required` / `batch.on_hold` / `batch.released` (quality and inventory enforce
them; procurement shows the inspection result), `workforce.approver.updated` (approvers are users
with permissions; employees come from `employee.state`).

### 8.3 Procurement ↔ Inventory contract

```mermaid
sequenceDiagram
  participant P as procurement
  participant INV as inventory
  participant Q as quality
  P->>P: GR-1 validated (PO line locked, quantities checked)
  P->>P: post → GR-1 posting (attempt 1)
  P-->>INV: goods_receipt.posting_requested {request: GR-1 id, lines, location, lot, cost}
  INV->>INV: purchase_receipt MV-1 (external_source procurement, external_id GR-1) posted
  INV-->>P: stock.procurement_receipt_processed {posted, MV-1, lots}
  INV-->>Q: stock.received (lot L, status inspection)
  P->>P: GR-1 posted; PO line accepted +; PO partially_received
  Q->>Q: incoming inspection QI-7 …
  Q-->>P: inspection.completed {supplier, lot L, result}
  P->>P: supplier quality record; GR line quality result
```

| Rule | How |
|---|---|
| Procurement owns receipt documents, inventory owns stock | The instruction carries lines; inventory validates and posts its own movement |
| Posted only when confirmed | `posted` is set by the answer, never by the command |
| No duplicates | Inventory checks `external_source/external_id` (answers `already_posted` with the existing movement); procurement ignores answers for receipts not in `posting` |
| Partial / over / under deliveries | Quantities validated against outstanding with tolerance; PO lines keep accepted and rejected separately |
| Rejected / damaged goods | Not posted (default) or posted into `rejected` status (policy); discrepancies recorded |
| Inspection on receipt | Inventory puts inspection items into `inspection`; quality inspects; inventory enforces holds |
| Reversal | `reversal_requested` → inventory `reverseMovement` (refuses when stock is gone) → `reversed` answer |
| Failure | Retries with the same request id; `posting_failed` after N attempts or a business refusal (code shown, resend after fixing) |
| Currency | The instruction carries the base currency; inventory refuses `CURRENCY_MISMATCH` when it values stock in another currency |

---

## 9. Report 9 — Permission matrix and security

Organization migration `0009_procurement_permissions`. `site` = grantable per plant. New roles:
**Procurement Manager** (`procurement_manager`), **Buyer** (`buyer` — procurement officer,
purchasing specialist, supplier manager), **Receiving Officer** (`receiving_officer`).

| Code | Scope | Admin | Factory Mgr | Proc Mgr | Buyer | Receiving | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|---|
| procurement.requisition.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| procurement.requisition.create | site | ✓ | ✓ | ✓ | ✓ | | ✓ | ✓ | |
| procurement.requisition.manage (others', cancel, close, signals) | site | ✓ | | ✓ | ✓ | | | | |
| procurement.requisition.approve | site | ✓ | ✓ | ✓ | | | ✓ | | |
| procurement.supplier.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| procurement.supplier.manage | org | ✓ | | ✓ | ✓ | | | | |
| procurement.supplier.approve | org | ✓ | | ✓ | | | | | |
| procurement.rfq.read | site | ✓ | ✓ | ✓ | ✓ | | | | ✓ |
| procurement.rfq.manage (create, invite, send, record quotations) | site | ✓ | | ✓ | ✓ | | | | |
| procurement.rfq.evaluate | site | ✓ | | ✓ | ✓ | | | | |
| procurement.rfq.award | site | ✓ | | ✓ | ✓ | | | | |
| procurement.po.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| procurement.po.create | site | ✓ | | ✓ | ✓ | | | | |
| procurement.po.approve | site | ✓ | ✓ | ✓ | | | | | |
| procurement.po.issue (issue, confirmations) | site | ✓ | | ✓ | ✓ | | | | |
| procurement.po.amend | site | ✓ | | ✓ | ✓ | | | | |
| procurement.po.cancel (cancel, hold, close) | site | ✓ | | ✓ | ✓ | | | | |
| procurement.delivery.record | site | ✓ | | ✓ | ✓ | ✓ | | | |
| procurement.receipt.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| procurement.receipt.create | site | ✓ | | ✓ | | ✓ | | | |
| procurement.receipt.validate | site | ✓ | | ✓ | | ✓ | | | |
| procurement.receipt.post | site | ✓ | | ✓ | | ✓ | | | |
| procurement.receipt.over_receive | site | ✓ | | ✓ | | | | | |
| procurement.receipt.reverse | site | ✓ | | ✓ | | | | | |
| procurement.approval.decide | site | ✓ | ✓ | ✓ | | | ✓ | | |
| procurement.spend.read (expenditure, prices) | site | ✓ | ✓ | ✓ | ✓ | | | | ✓ |
| procurement.report.read | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | ✓ |
| procurement.config.manage | org | ✓ | | ✓ | | | | | |
| procurement.event.read | org | ✓ | | | | | | | |
| procurement.audit.read | org | ✓ | ✓ | ✓ | | | | | ✓ |

Buyers source and order but never approve purchases, approve suppliers or reverse receipts;
receiving officers receive and post but cannot over-receive beyond tolerance or reverse; approvers
need both `approval.decide` and the subject permission, an authority limit when configured, and can
never approve their own documents. Procurement roles also get base reads (organization, items,
employees, inventory items/stock/locations) and `organization.document.upload`. Inventory officers
keep their inventory roles and get `procurement.po.read` / `receipt.read` through `read_only`-style
grants on their roles only if the organization chooses.

Security: RBAC per command; plant RLS; separation of duties in commands; immutable history
(append-only tables, transition log, audit record per command incl. refused attempts, revision
snapshots); supplier documents through organization documents (signed URLs, permission-checked);
consumed events validated with Zod; agents cannot bypass approvals, authority limits, supplier
qualification or PO controls (same commands, same checks). A future supplier portal gets its own
principal kind with access limited to its supplier's RFQs, POs and deliveries (`rfq_supplier.external_reference`, quotation `source = portal`).

---

## 10. Report 10 — KPI definitions

Common rules: period `[from, to)` UTC (default 90 days); filters plant, supplier, category,
department; cancelled documents excluded unless stated; amounts in the base currency at the
document's frozen rate.

| KPI | Meaning | Formula | Source | Inclusion / exclusion; data quality |
|---|---|---|---|---|
| Procurement cycle time | Need → goods posted | mean(first posted receipt − requisition submitted) in days | requisition, po_line_requisition, goods_receipt | Requisition-based POs with a posted receipt in the period |
| Requisition processing time | Submit → approved | mean(approved_at − submitted_at) | requisition | Approved in period; rejected excluded |
| Approval cycle time | Request → final decision | mean(completed_at − requested_at) per subject | approval_request | Completed in period |
| PO processing time | Requisition approved → PO issued | mean(PO issued_at − requisition approved_at) | requisition, PO | First PO per requisition |
| Supplier on-time delivery rate | Share of received lines on time | lines whose **last posted receipt date ≤ baseline + tolerance** ÷ lines fully received | PO line, goods_receipt | Baseline = **original promised date** (default) or latest confirmed date (policy `on_time_baseline`), falls back to requested date; lines without any date excluded and counted separately |
| Supplier delivery lead time | Order → receipt | mean(first receipt − issued_at) days | PO, goods_receipt | Posted receipts |
| Lead time variability | Spread | standard deviation of the above | same | ≥ 2 observations |
| PO fulfilment rate | Delivered in full | lines with accepted ≥ quantity − cancelled ÷ issued lines due in period | PO line | Cancelled lines excluded |
| Partial delivery rate | | receipts that left the line outstanding ÷ receipts | goods_receipt_line, PO line | Posted receipts |
| Delivery discrepancy rate | | receipts with ≥ 1 discrepancy ÷ posted receipts | discrepancy, goods_receipt | Cancelled discrepancies excluded |
| Goods receipt processing time | Arrival → posted | mean(posted_at − received_at) hours | goods_receipt | Posted receipts |
| Supplier quality performance | Incoming acceptance | incoming inspections passed ÷ incoming inspections; NCR count | supplier_quality_record | From quality events; conditional counted separately |
| Quotation response rate | | invitations responded ÷ invitations sent | rfq_supplier | RFQs sent in period |
| Supplier selection rate | | decisions approved for the supplier ÷ RFQs the supplier quoted | sourcing_decision, quotation | |
| Purchase price variance | Price vs reference | Σ (PO unit price base − reference price base) × quantity, reference = previous PO price of the item (or quotation selected / estimated price) | price_history | Items with a reference |
| Historical price trend | | price_history by item, monthly average base price | price_history | |
| Spend by supplier / category / department / plant | | Σ PO total_base issued in period (committed) and Σ accepted quantity × net price (received) | PO, PO line | Cancelled quantities excluded |
| Emergency purchase ratio | | emergency POs ÷ issued POs (count and value) | PO | |
| PO amendment rate | | POs with ≥ 1 applied amendment ÷ issued POs | revision | |

The original promised date is stored once and never updated, so a supplier cannot improve its
on-time rate by moving dates after a delay; later confirmations only change the *confirmed* date.

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Implementation roadmap

| Milestone | Content | Depends on |
|---|---|---|
| M0 Prerequisites | inventory receipt consumer and answer event; organization 0009; role templates; infra wiring | — |
| M1 Foundations | contracts, service skeleton, migration, projections, configuration (policy, categories, terms, taxes, rates) | M0 |
| M2 Suppliers | supplier master, children, lifecycle, qualification | M1 |
| M3 Approvals | rules, authorities, delegations, requests, decisions, escalation | M1 |
| M4 Requisitions | requisitions, demand signals and consumers | M3 |
| M5 Sourcing | RFQs, quotations, comparison, evaluation, awards | M2–M4 |
| M6 Purchase orders | creation paths, approval, issue, confirmations, amendments, cancellation, close | M5 |
| M7 Deliveries & receipts | deliveries, events, discrepancies, goods receipts, inventory posting, reversal, retries | M6 |
| M8 Reports & history | timeline, price history, KPIs, dashboard | M4–M7 |
| M9 Web | navigation and all screens | M2–M8 |
| M10 Verification | unit, integration (real PostgreSQL), scenarios 1–4, inventory consumer test | all |
| M11 Next | supplier portal, supplier invoices and three-way match (costing/finance), contracts and blanket orders, notifications service, supplier projections in inventory/quality, e-mail sending of RFQs/POs (PDF), AI sourcing recommendations through the same commands | — |

### 11.2 Testing strategy

**Unit** (`test/domain.test.ts`): money arithmetic (line amounts, discounts, taxes, charges,
conversion), comparison scores and weights, lowest-cost marking, approval rule matching
(specificity, priority, amount ranges), quantity rules (outstanding, tolerance, receipt split),
state machines (requisition, supplier, RFQ, PO, receipt), on-time evaluation against baselines.

**Integration** (real PostgreSQL, `test/procurement.int.test.ts`): schema drift; Scenario 1 (reorder
signal → requisition → approval with SoD → RFQ → three quotations in two currencies → comparison →
award with justification and approval → PO → approval with authority → issue → confirmation →
delivery → receipt → posting instruction → inventory answer → PO received → quality result
recorded); Scenario 2 (partial delivery: two receipts, outstanding, close only when complete);
Scenario 3 (discrepancy: damaged / rejected quantities, discrepancies, accepted only posted, over-
delivery refused); Scenario 4 (emergency: emergency requisition with justification, expedited rule,
sourcing exception, emergency ratio); amendments (re-approval, revision snapshot, reissue);
cancellation; posting failure and retry; reversal; duplicate events and commands; plant isolation.

**Cross-service:** inventory consumer test (posted, already posted, rejected, reversed, refused
reversal); organization RBAC test; e2e shared database.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Contract | `packages/contracts/src/procurement.ts`: enums, request schemas, list queries, typed response views for every read (suppliers, demand, requisitions, RFQs / quotations / comparison / awards, approvals, purchase orders, deliveries, discrepancies, goods receipts, receiving lines, timeline, price history, reports, dashboard), the inventory posting contract (`GoodsReceiptPostingData`, `GoodsReceiptReversalData`, `ProcurementReceiptProcessedData`), `PROCUREMENT_EVENTS` / `PROCUREMENT_TOPICS`, `SupplierStateData` |
| Service | `services/procurement` (port 8109, schema `procurement`, 49 tables): migration, Drizzle model, 7 controllers (configuration, suppliers, requisitions and demand, sourcing, orders and approvals, receiving, reports), commands with audit, transition log and outbox, the rule-based approval engine (rules, authorities, delegations, escalation, separation of duties), consumers (`consumers.ts`: reference data, demand signals, inventory receipt answers, supplier quality), maintenance job (`maintain.ts`: posting retries, approval escalation, RFQ closing, delayed deliveries, certification expiry), relay |
| Domain | Exact decimal money (line amounts, discounts, taxes, charges, conversion at a frozen rate), PO line quantities (outstanding, over-delivery tolerance, receivable limit, line status), on-time against a baseline, quotation comparison (landed cost in base currency, renormalised weighted scores, lowest cost and best score marked separately), approval rule matching and resolution, state machines for supplier, requisition, RFQ, PO and receipt (`src/domain/*`) |
| Integrations | Inventory: posting and reversal instructions become a `purchase_receipt` movement through the new inventory consumer `inventory.procurement-receipts` (keyed by `external_source = 'procurement'` and receipt id, run in a savepoint, answered with `stock.procurement_receipt_processed`: `posted` / `already_posted` / `reversed` / `already_reversed` / `rejected`); reorder alerts and reservation shortages become demand signals. Quality: inspection outcomes and NCRs are recorded against the supplier of the received lot and on the receipt line. Reference data: plants, departments, items, employees |
| Other services (M0) | inventory `application/procurement.ts` and consumer; organization migration `0009-procurement-permissions` (permissions, roles Procurement Manager / Buyer / Receiving Officer, grants to existing system roles, §9 matrix); service-kit role templates |
| Infrastructure | Postgres init and Supabase bootstrap (`mom_procurement`), Kong route, Vite proxy, docker-compose (procurement migrate, api, relay, consumers, jobs), CI matrix, ESLint boundaries, e2e shared database, README |
| Web | `api/procurement.ts`, `components/ProcurementParts.tsx` (badges, document links, lifecycle action bar with reason and confirmation prompts, approval panel with approve / request changes / reject, document timeline, KPI tiles, supplier and category pickers, a field-spec form dialog), `pages/ProcurementPages.tsx` (overview dashboard with KPI tiles, weekly spend and top suppliers; supplier directory and register; supplier profile with lifecycle, approval, contacts and addresses, categories, catalog, certifications and qualification, performance, orders, communication log; requisition list and entry with lines (catalog item or description, needed-by, estimate, preferred supplier), save or save-and-submit, emergency justification; requisition detail with lines (ordered / outstanding, linked POs and RFQs), approval, edit lines, *Request quotations* and *Create purchase order*; demand signals with multi-select convert and dismiss; approvals inbox *Waiting for me* / *All*), `pages/ProcurementOpsPages.tsx` (RFQs with lines, invited suppliers, quotation entry per line with discount, tax, compliance and freight, quotation detail with evaluation and withdrawal, side-by-side comparison in base currency with the lowest price per line highlighted, landed cost, terms, supplier performance and weighted score, award with basis and justification, award approval and PO from the award; purchase orders with lines (all quantities), totals, approvals, issue, supplier acknowledgement / confirmation per line, amendments, cancellation request, hold, close, revisions, deliveries, receipts, timeline; deliveries with tracking, milestones, discrepancies and resolution, plus an open-discrepancies list; goods receipts with a receiving worklist per plant (open PO lines grouped by order), receipt entry (ordered, received before, outstanding, this receipt, rejected, damaged, location, lot and expiry, serials, rejection reason), validate with over-receipt reason, post, resend, cancel, reverse, posting status and inventory errors; history (document timeline across linked documents, price history by item or supplier); reports with CSV export; settings: policy, categories and terms (with defaults), tax codes, exchange rates, approval rules, authorities, delegations); 18 routes, 12 navigation entries |
| Web — second pass | Edit dialogs for requisition, RFQ and PO headers (PO: terms and delivery address), RFQ lines, PO lines and charges; quotation revision (reason required) and partial award (lines and quantities, lines already awarded locked, justification when needed); partial cancellation (everything outstanding or chosen quantities); amendments that change lines, add lines and replace charges; edit and deactivate / reactivate for supplier contacts, addresses, catalog items and certifications (revoke) and for categories, terms, tax codes, approval rules and authorities; policy editing of comparison weights, default approval levels, on-time baseline, posting retries and prospect invitations; *Try the rules* preview (`GET /approval-rules/resolve`); discrepancy cancel; receipt entry with packing list, carrier and *received by*; *Documents* tab (document store) on suppliers, requisitions, RFQs, POs, deliveries and receipts; communication log on deliveries and POs; supplier *History* tab; approval decision dialog with level, rule, amount, requester and decisions so far; dashboard tiles open the matching list pre-filtered (`?status`, `?tab`, `?view`); report filters for category, department and item; the approvals menu entry shows for any approval permission |

### 12.2 Decisions taken during implementation

- **API paths.** Some routes differ from the §7 table; the implemented ones are:
  `POST /rfqs/{id}/suppliers` and `DELETE /rfqs/{id}/suppliers/{supplierId}` (invite / remove),
  `POST /rfqs/{id}/select` (award), `POST /approvals/{id}/request-changes`,
  `POST /purchase-orders/{id}/confirmations | amendments | cancellation-requests`,
  `DELETE /suppliers/{id}/categories/{categoryId}`, `GET /supplier-communications`,
  `GET /receiving-lines`, `POST /config/seed` (default categories and terms). Acknowledgement is a
  confirmation of kind `acknowledgement`, not a separate action. The approvals inbox is
  `GET /approvals?mine=true` (no `/approvals/pending`). Supplier orders, PO revisions, deliveries
  and receipts are served by the detail views and filtered lists instead of `…/history`, `…/orders`,
  `…/revisions`, `…/receipts` sub-resources. The `/events` and `/audit` platform reads were not built.
  A supplier's history is `GET /timeline?type=supplier&id=…` (its own status changes only).
- **Over-receipt.** Receiving above the tolerance is refused with `OVER_RECEIPT` unless the user holds
  `procurement.receipt.over_receive`; with it, a reason is required (`OVER_RECEIPT_REASON_REQUIRED`)
  and stored on the receipt.
- **Inventory answer versioning.** Inventory keeps no receipt aggregate, so the answer event's
  version is derived from the instruction attempt (`attempt × 2`, `+1` for a reversal); procurement
  acts on an answer only in the matching receipt state, so redeliveries are harmless.
- **Unit cost.** Receipt costs are sent per receipt unit in the base currency, normalised
  (`'2'`, not `'2.000000'`); inventory refuses a priced posting in another currency
  (`CURRENCY_MISMATCH`) instead of converting.
- **Quality records** use the event's time, not the time the consumer processed it.
- **Plant authorization** is checked inside each command (the command bus has no plant
  permission); reads use row-level security per plant.
- **Fixes found while wiring the second-pass screens.** Quotation revision checked `If-Match`
  against the RFQ as well as the quotation, so almost every revision ended in `VERSION_CONFLICT`;
  it now checks the quotation only. Lines added by an amendment were validated only when the
  amendment was applied, so a bad line (e.g. `UOM_MISMATCH`) reached the approver and left the
  amendment pending; they are now checked when the amendment is requested (violations on
  `add_lines[i]`).
- **Award justification** is judged on the whole quotation: a line-level award from a supplier
  whose quotation is not the lowest landed cost overall needs a justification even when that
  supplier is cheapest for the awarded line.
- **Web response types.** Screens use the contract view interfaces without re-validating responses
  in the browser; the integration test *contract conformance* checks the runtime shape of every
  read the web uses.

### 12.3 Test results (local, PostgreSQL in Docker)

| Suite | Result |
|---|---|
| procurement — unit (`domain.test.ts`) | 14 / 14: money (rounding, totals, conversion, net prices), outstanding and receivable limits, line status, on-time with tolerance, comparison (currencies, charges, incomplete quotations, lowest cost vs best score, weight renormalisation, expiry), approval rule bands, priority and specificity, state machines |
| procurement — integration (`procurement.int.test.ts`) | 17 / 17: supplier contact edit and deactivate, supplier history; quotation revision, partial award to two suppliers (`QUANTITY_EXCEEDS_QUOTE`, `LINE_ALREADY_AWARDED`); partial cancellation (`QUANTITY_EXCEEDS_OUTSTANDING`) and amendment with an added line and new charges (bad added line refused at request time); schema drift; configuration seeding and policy validation; supplier lifecycle with qualification and approval; requisition approval with separation of duties (`SEGREGATION_OF_DUTIES`) through the inbox; emergency requisition without justification refused; sourcing (two suppliers, quotations, comparison, award with approval, PO from the award); receiving (delivery, receipt, over-receipt refused without permission and without reason, posting instruction, inventory answer, PO roll-up, reversal); rejected postings as exceptions, resend and the attempt limit; lots required for lot-tracked items, receiving against a draft PO refused; reorder alerts → one signal per plant and item → requisition; inspection outcome recorded against the supplier; dashboard and all seven reports, price history; plant isolation; contract conformance of every web read |
| inventory | 34 / 34 (new: procurement receipt posted, `already_posted` on resend, `LOT_REQUIRED` and `CURRENCY_MISMATCH` rejected without stock change, reversed, `already_reversed`) |
| organization | 43 / 43 (procurement roles and grants) |
| e2e shared database | 4 / 4 |
| web unit tests | 10 / 10 |
| Typecheck (all 14 packages), ESLint (whole repository), Prettier (all changed files), web production build | clean |

### 12.4 Not yet covered / known limitations

- **No browser test yet.** Unlike modules F and G, the screens have been typechecked, linted and
  built but not exercised in a browser against running services.
- **Integration gaps against §11.2:** amendment rejection and reissue after an amendment,
  approval authority limits (`AUTHORITY_EXCEEDED`), quotations in two
  currencies (covered by unit tests only), partial delivery with *close only when complete*
  (Scenario 2), the full emergency flow (Scenario 4), NCR outcomes and idempotency-key replay have
  no integration test yet.
- `scripts/seed/hmfm-demo.mjs` (not part of this module) fails `prettier --check`.
- RFQs have no communication log tab (an RFQ has several suppliers; log against the supplier
  instead). Report filters are offered for every report; each report applies those that fit it.
- When editing a saved receipt, *Received by* stays blank if that employee is not in the picker's first page of search results (the picker lists matches, not the saved value).
- Goods receipts reach inventory asynchronously: screens refresh once more ~2.5 s after a command;
  until inventory answers, the receipt shows *posting*.
- M11 items (supplier portal, invoices and three-way match, contracts and blanket orders,
  notifications, supplier projections in inventory and quality, e-mailed RFQs and POs, AI sourcing
  recommendations) remain open.

### 12.5 Purchase units (added 2026-12-10)

Requisition and order lines for catalog items were refused unless they used the item's base unit
(`UOM_MISMATCH` "Item BOLT is ordered in EA"). They may now use any unit inventory can convert.

- **Projection.** Consumer `procurement.units` projects `mom.inventory.uom_conversion.state.v1`
  into `uom_conversion_ref` (migration `0003_unit_conversions`). The lookup and precision rule is
  the shared one in `@mom/kernel` (`uom.ts`), the same as inventory and product definition use.
- **Fixed when saved.** Requisition and order lines store `base_uom` and `conversion_factor`
  (`numeric(24,12)`, default 1; NULL `base_uom` = the line's own unit, as for free-text lines and
  every line saved before). Views add `base_quantity`, `base_uom` and `conversion_factor`, and the
  requisition and order screens show "= 120 EA" under a line in another unit.
- **Refusals.** No conversion → `UOM_MISMATCH` ("No conversion from PAL to BOLT's base unit EA:
  define one in Inventory → Settings → Conversions"); a base quantity needing more than six
  decimals → `QUANTITY_PRECISION`. An order line linked to requisition lines takes their unit when
  none is given; a different unit is refused (`UOM_MISMATCH` "requested in BOX: order it in that
  unit"), because allocation compares quantities in the requisition line's unit.
- **Planning and inventory.** The supply feed to planning sends outstanding quantities in the base
  unit (`outstanding × factor`, `uom` = base unit), so planning nets them unchanged. Receipts are
  still posted in the order unit; inventory converts quantity and unit cost itself with its own
  current conversion. Demand signals converted to requisitions keep their unit, with its factor.
- **Tests.** `procurement.int.test.ts` "purchase units": a unit with no conversion is refused; 10
  BOX of bolts (1 BOX = 12 EA) are requested and ordered as 120 EA in base units; the supply feed
  publishes 120 EA, the posting instruction for a 2-box receipt carries 2 BOX, and after
  inventory's answer the feed publishes 96 EA. Procurement integration: 20 tests pass.
- **Limits.** Prices, price history and supplier catalog entries stay per order unit (prices in
  different units of one item are not compared). If inventory changes a factor between ordering
  and receiving, inventory posts with the new factor while the order keeps the old one.
