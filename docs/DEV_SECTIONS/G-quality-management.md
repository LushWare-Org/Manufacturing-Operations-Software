# Module G — Quality Management: Plan, Design and Implementation Report

> Scope: versioned inspection plans with reusable, typed checkpoints and acceptance criteria;
> plan assignment to items, item types, operations, machines and suppliers; sampling rules;
> inspection execution with samples, multi-reading measurements, exact-decimal evaluation,
> retests that preserve the original results, and review; a configurable defect taxonomy;
> non-conformance reports (NCRs) with containment, investigation, disposition and verification;
> CAPA with root cause analysis (configurable methods), actions and effectiveness verification;
> batch (lot) quality status, holds, releases and disposition history with a reliable inventory
> integration; multi-level approvals with delegation and separation of duties; KPIs, reports and a
> dashboard. Built on Module A (Platform Core) and integrated with Modules B (Production),
> C (Machines), D (Workforce), E (Inventory) and F (Maintenance). No predictive quality and no AI
> agents: only the data foundation and interfaces for them.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Lifecycles and workflows (plans, inspections, evaluation, defects, NCR, CAPA,
   batch quality, approvals)
5. Report 5 — Database design (ERD, catalogue, tables, constraints, indexes, ownership)
6. Report 6 — Service architecture
7. Report 7 — API specification
8. Report 8 — Events and integrations (incl. the inventory contract)
9. Report 9 — Permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module G

| Area | What exists | Consequence for Module G |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling, no new technology |
| Architecture | **Microservices** (`organization`, `product-definition`, `resources`, `production`, `workforce`, `inventory`, `maintenance`), NestJS on Fastify, one database per service (one schema per service in a shared Supabase project). docs/09 §9.3 reserves **`quality-service`** ("inspection plans/lots/results, NCR, CAPA"; topics `mom.quality.*`; consumes inventory receipts and production completions) and describes the receipt → inspection → release saga | Module G is that **new service**: schema `quality`, database `mom_quality`, port **8108**. The nine logical services of the prompt are internal modules (§6) |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit, one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers with DLQ, problem+json, keyset pagination, forward-only TS migrations, schema drift check | Reused unchanged. Every state change is a command; lifecycle history = transition log; audit = audit record per command (also for refused attempts) |
| Inter-service calls | **None.** Services publish events and keep projections; multi-service user actions are orchestrated by the web in the user's name. Cross-service *reactions* are consumers in the owning service (resources reacts to maintenance downtime) | Quality never calls inventory, production or maintenance over HTTP. Quality decisions reach inventory as **instruction events** that an inventory consumer applies and acknowledges (§8.3) |
| Inventory | Lots (`inventory_lot`, org level) with `quality_status ∈ available, quarantine, inspection, blocked, rejected`; balances per plant/location/status; `POST /lots/{id}/status` (`inventory.quality.manage`) moves all balances of a lot through `status_change` movements; quarantined, blocked, inspection and rejected stock cannot be reserved or issued; receipts of items with `inspection_on_receipt` land in `inspection` and publish `stock.received`; lot genealogy and `GET /lots/{id}/traceability` (backward/forward) | **Inventory stays authoritative for lots, quantities, locations and genealogy.** Quality keeps a `lot_ref` projection, owns the *quality* status of a batch per plant, and sends authorized target statuses through the integration. Traceability = inventory genealogy + quality overlay (§4.8) |
| Production | Orders (`production_order.state`: item, status, quantities), operations (`operation.completed` with operation code and good/scrap/rework quantities), order holds | `production_order_ref`; in-process inspections from `operation.completed`, final inspections from order completion. Production holds stay a production command (the web offers it after a failed in-process inspection, §4.2) |
| Machines | `machine.state` projection pattern | `machine_ref` (equipment on plans, inspections, defects, NCRs; measuring instruments registered as equipment) |
| Workforce | Employees (`employee.state` with `user_id`), skills, qualification checks (`POST /qualified-employees`) | `employee_ref` for inspectors and owners. Inspector qualifications are skills in workforce; plans store required skills and the web filters inspectors through the workforce qualification API |
| Maintenance | Defects (`POST /maintenance/defects`, `maintenance.breakdown.report`) and work orders | Equipment-related quality problems are reported to maintenance by the web (*Report to maintenance*) and the maintenance defect id/number is linked on the quality defect or NCR |
| Procurement | **Not built** | Suppliers are `supplier_code` / `supplier_name` (as on inventory lots and item suppliers); purchase orders are the lot's `purchase_order_reference`. Supplier KPIs group by supplier code. When procurement exists it adds a `supplier_ref` projection without schema changes to quality records |
| Identity / permissions | Permission catalog in organization (`<module>.<resource>.<action>`, org or site scope); one migration per module adds permissions, system roles and grants; `SYSTEM_ROLES` for new organizations; role templates in the service kit | Organization migration `0008_quality_permissions` (§9) with three new system roles |
| Documents | Organization documents linked by `entity_type` / `entity_id`; shared `AttachedDocuments` web component; signed URLs | Evidence and photographs are organization documents (`quality_inspection`, `quality_defect`, `quality_ncr`, `quality_capa`). Checkpoint results keep `evidence_document_ids` so "evidence required" can be enforced. No attachment tables |
| Audit / approval / notification | Audit record per command; transition log; approval-gate seam in the bus (no policy engine); **no notification service** | Approvals are a quality-owned workflow (requests, levels, decisions, delegations) because they carry quality semantics (subject, SoD, effect). Notifications = domain events (`approval.requested`, …) for a future notification service |
| Background jobs | Per-service `maintain.ts` loop | `quality-maintenance`: inventory instruction retry/reconciliation, overdue NCR/CAPA flags |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, `FormModal`, pickers, lazy routes | New "Quality" navigation group; quality panel on the lot detail page |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Nine logical services (§5) | One service per bounded context; inspection completion, batch status, NCR creation and approval effects change together | **One deployable `quality-service`** with nine internal modules owning separate tables (§6), extractable later |
| "Communicate decisions through the inventory integration layer" with retry, reconciliation | No server-to-server HTTP | **Instruction events**: an authorized decision writes a `batch_decision` row and `mom.quality.batch.disposition_instructed.v1` (outbox). Inventory's new consumer applies it as a system change of the lot status and answers `mom.inventory.lot.quality_instruction_processed.v1` (`applied`, `already_applied`, `rejected` + code). Quality tracks the instruction (`pending → applied / rejected / failed`), retries, reconciles divergence (§8.3) |
| `quality_inspection_types`, `quality_inspection_stages` tables | — | Inspection type is a fixed enum (7 types: drives automation and KPIs). Stage is a label on checkpoints |
| `quality_inspection_sampling_rules` | — | Sampling rule columns on the plan version (method, size, percent, min/max, acceptance number) |
| `quality_checkpoint_types` | "configurable, not hardcoded numeric" | `checkpoint_type` catalog (org config): code, name, **evaluation kind** (`numeric, boolean, categorical, text, visual, document`), measurement kind and default unit. Eleven defaults seeded; organizations add their own |
| `…_specifications`, `…_acceptance_criteria`, `…_units`, `…_instructions`, `…_instruments` | — | Columns of `plan_checkpoint` (specification = target, LSL/USL, conditional limits, decimals, rounding, allowed values, expected boolean; unit; instructions; instrument type) and of the reusable `checkpoint_template` |
| `quality_inspection_items`, `…_checkpoint_results`, `…_measurements`, `…_retests` | — | `checkpoint_result` (one row per checkpoint × sample × **attempt**; retests are new attempts, originals kept) and `measurement` (individual readings, append-only, raw text kept) |
| `quality_inspection_status_history`, `quality_ncr_status_history`, `quality_capa_status_history`, `quality_batch_quality_status_history`, `quality_audit_logs` | Platform transition log + audit record | Not created; history endpoints read the transition log. Batch decisions are business records (`batch_decision`, append-only) |
| `quality_defect_categories`, `…_codes`, `…_locations` | — | One hierarchical `quality_code` taxonomy (`defect_category → defect`, `defect_location`, `root_cause`), configurable per organization, defaults seeded |
| `quality_defect_severities` | — | Fixed four-level severity scale (`critical, major, minor, cosmetic`) — automation, acceptance (critical = zero tolerance) and KPIs depend on it. Criticality of a *checkpoint* is a separate field |
| `quality_defect_dispositions`, `quality_ncr_dispositions`, `quality_batch_disposition_history` | — | Disposition fields on `defect` and `non_conformance`; batch-level history in `batch_decision` |
| `quality_ncr_items` | — | `ncr_lot` (affected batches with quantities) |
| `quality_ncr_containment_actions` | — | `ncr_action` (`containment` or `correction`) |
| `quality_ncr_investigations`, `quality_root_cause_analyses`, `quality_root_cause_findings` | — | One `root_cause_analysis` table for NCRs and CAPAs; method is configurable (policy list); findings are structured JSON per method (whys, fishbone categories, factors) plus `root_cause` text and a `root_cause` code |
| `quality_capa_milestones`, `quality_capa_action_assignments` | — | Actions have an owner, due date and progress; CAPA has phase due dates (investigation, implementation, verification). One owner per action (assignment table adds nothing) |
| `quality_batch_inspection_links`, `quality_batch_ncr_links`, `quality_traceability_links` | Inventory genealogy | Inspections and NCRs carry `lot_id`; NCRs list affected lots in `ncr_lot`. Genealogy is **not** duplicated: the batch screen combines inventory traceability with quality summaries (§4.8) |
| `quality_release_records`, `quality_hold_records` | — | `batch_decision` (decision type `hold`, `release`, …) |
| `quality_approval_steps` | — | Levels are numbers on the request; each level's decision is an `approval_decision` row |
| `quality_deviation_approvals` | — | Approval subject `deviation` (conditional acceptance / use-as-is) |
| `quality_inspection_plan_approvals` | — | Plan version lifecycle (submit → approve by another person) |
| `quality_notifications`, `quality_event_outbox`, `quality_integration_logs`, `quality_document_references` | Platform outbox/inbox, documents | Reused. Instruction attempts are on `batch_decision` |
| `quality_custom_fields`, `quality_configuration_settings` | — | `attributes jsonb` on plans, inspections, defects, NCRs, CAPAs; `quality_policy` row per organization |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| inventory | `lot.created` event gains `supplier_code`, `supplier_name`, `supplier_lot_number`, `purchase_order_reference`, `production_order_id`; consumer `inventory.quality-instructions` applies `mom.quality.batch.disposition_instructed.v1` and publishes `mom.inventory.lot.quality_instruction_processed.v1`; `lot.status_changed` gains `quality_instruction_id` | Supplier traceability and the inventory side of the quality contract |
| organization | Migration `0008_quality_permissions`, roles, grants; `SYSTEM_ROLES` | Permissions |
| service-kit | Role templates `quality_manager`, `quality_engineer`, `quality_inspector` | Dev auth / tests |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose (migrate, api, relay, consumers, maintenance job), CI image, ESLint boundaries, e2e shared database | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability (prompt §3) | Main entities |
|---|---|---|
| Q1 | Inspection plan management (A) | `inspection_plan`, `inspection_plan_version`, `plan_assignment` |
| Q2 | Checkpoint management (B) | `checkpoint_type`, `checkpoint_template`, `plan_checkpoint` |
| Q3 | Measurement management (C) | `inspection`, `inspection_sample`, `checkpoint_result`, `measurement` |
| Q4 | Defect management (D) | `quality_code`, `defect` |
| Q5 | Non-conformance management (E) | `non_conformance`, `ncr_lot`, `ncr_action`, `root_cause_analysis` |
| Q6 | CAPA (F) | `capa`, `capa_link`, `capa_action`, `root_cause_analysis`, `effectiveness_check` |
| Q7 | Batch quality history (G) | `lot_ref`, `batch_quality`, `batch_decision` + queries |
| Q8 | Approval and release (H) | `approval_request`, `approval_decision`, `approval_delegation` |
| Q9 | Reports, KPIs, dashboard | SQL read models (§10) |

### 2.2 Actors

| Actor | Role | Does |
|---|---|---|
| Quality administrator | `admin` | Everything incl. configuration |
| Quality manager | `quality_manager` (new) | Plans approval, approvals, release/reject, dispositions, NCR closure, CAPA verification, reports, configuration |
| Quality engineer | `quality_engineer` (new) | Plans and checkpoints, NCR investigation, CAPA, defect disposition, approvals |
| Quality inspector | `quality_inspector` (new) | Executes inspections, records measurements, registers defects, raises NCRs, places holds |
| Quality supervisor | `supervisor` | Reviews inspections, assigns investigations, holds, defect disposition |
| Production manager | `factory_manager` | Reads quality, raises NCRs, approves dispositions; releases where granted |
| Production supervisor / operator | `supervisor` / `employee` | Register defects; operators read inspections |
| Inventory officer | inventory roles | Read batch quality status; inventory enforces holds |
| Procurement officer | `read_only` (no procurement module) | Reads supplier quality |
| Management viewer | `read_only` | Reads, reports, KPIs |
| AI agent (future) | agent principal with explicit grants | Same commands, audited as `actor.type = agent`; cannot approve or release |

### 2.3 Workflows (summary; details in Report 4)

**W1 — Configure.** Policy (automation switches, approval levels per subject, SoD rules, RCA
methods, repeat-defect rule, instruction retry), checkpoint types, defect taxonomy (categories,
codes, locations, root-cause codes), checkpoint library, approval delegations.

**W2 — Plan.** Create a plan (code, name, inspection type) → draft version 1: sampling, frequency,
instructions, required skills, checkpoints (from the library or new) → assign the plan to items,
item types, operations, machines or suppliers (optionally per plant) → submit → another person
approves → the version becomes active from its effective date. Changes = a new draft version
(copied from the active one); the old version is superseded but stays attached to its inspections.

**W3 — Inspect.** An inspection is created by an event (receipt in inspection status, operation
completed, order completed) or by hand. The applicable plan version is resolved and frozen on the
inspection; samples are created from the sampling rule. The inspector starts, records readings and
judgements per checkpoint and sample (with instruments, calibration references and evidence), the
system evaluates each result, retests add attempts, and submission computes the result. Review by
someone else (when the policy requires it for the inspection type) completes it.

**W4 — Defects.** Defects are registered from a failed checkpoint (pre-filled) or independently,
classified with the taxonomy and severity, linked to item, lot, order, operation, machine and
supplier, evidenced, and dispositioned by an authorized person.

**W5 — NCR.** From a failed inspection, from defects, or by hand → review → containment (when
needed) → investigation (RCA) → disposition (approval by severity) → CAPA if required →
verification → resolved → closed.

**W6 — CAPA.** From NCRs (corrective) or trends/risks (preventive) → root cause analysis →
actions (containment, correction, corrective, preventive) with owners and due dates → all done →
effectiveness verification → closed, or reopened when not effective.

**W7 — Batch quality.** Every lot that quality touches has a batch record per plant with a quality
status. Holds and quarantines act immediately; release, rejection, rework and conditional
acceptance need approval; each authorized decision is sent to inventory and confirmed back.

**W8 — Approvals.** Pending approvals per approver (including delegated), multi-level, with
evidence links, approve / reject / request changes with comments, immutable history.

**W9 — Analyse.** Dashboard, KPIs (first-pass yield, defect rates, NCR/CAPA performance, supplier
and production quality, cost of poor quality), drill-down lists and CSV export.

### 2.4 Business rules (summary)

1. A plan version can be submitted only when it is valid (§4.1); approver ≠ submitter
   (`SELF_APPROVAL`). Approved versions are immutable (`VERSION_LOCKED`).
2. An inspection references exactly one plan version, frozen at creation; later plan changes never
   alter it. Every checkpoint result also stores the criteria it was evaluated with.
3. Missing mandatory results block submission (`INSPECTION_INCOMPLETE`); a missing measurement is
   never a pass. Optional checkpoints without a result are reported as *not measured*.
4. Numeric results are rounded with the checkpoint's decimals and rounding mode, then compared
   inclusively with the limits using exact decimals (no floats).
5. Retests add a new attempt and keep the earlier attempts; first-pass results are computed from
   attempt 1 only.
6. A critical checkpoint failure fails the inspection regardless of the acceptance number.
7. Defect disposition needs `quality.defect.disposition`; *use as is* for a critical defect needs
   an NCR with an approved deviation (`DEVIATION_REQUIRED`).
8. NCR closure needs resolution text, a disposition, completed or cancelled containment actions
   and verification (`CLOSURE_INCOMPLETE`).
9. A CAPA closes only after an *effective* verification by someone other than the owner (policy);
   a *not effective* verification reopens it.
10. Holds and quarantines are immediate; release, rejection, rework and conditional acceptance
    need the configured approval levels; releasing is refused while the lot has an open critical
    or major NCR or a failed inspection without disposition (`RELEASE_BLOCKED`). Automated
    processes never release.
11. Approver ≠ requester; one person approves at most one level of a request; optionally approver
    ≠ the inspector of the triggering inspection.
12. Quality never writes stock: inventory applies status instructions and reports the outcome.

### 2.5 Edge cases handled

Duplicate API calls (Idempotency-Key); duplicate events (inbox + natural source keys: receipt
movement + lot, operation id, order id); two receipts of the same lot (one inspection per
receipt); no applicable plan (batch *awaiting inspection*, flagged `plan_missing`); plan changed
while an inspection is in progress (unaffected); concurrent result recording (optimistic version
on the inspection); a retest after submission (refused — re-inspection instead); a hold while a
release approval is pending (approval cancelled); inventory refusing a change (instruction
`rejected` with the inventory code, batch flagged for exception handling); inventory unreachable
(retries, then `failed`, resend); a lot changed directly in inventory (`diverged` flag); a lot with
reserved stock (inventory refuses with `LOT_RESERVED`; shown on the batch); an inspection without a
lot (results only, no inventory instruction); cancelled inspections excluded from KPIs.

---

## 3. Report 3 — Module structure and navigation

Navigation group **Quality**:

| Screen | Route | Contents |
|---|---|---|
| Quality overview | /quality | KPIs (inspections planned / in progress / completed, pass and failure rate, first-pass yield, open and critical defects, open and overdue NCRs, open CAPAs and overdue actions, batches on hold and awaiting release, instruction exceptions), 12-week trend |
| Inspection plans | /quality/plans | Plans with type, active version, assignments; create |
| Plan builder | /quality/plans/$planId | Versions (status, effective dates, approval), sampling, checkpoints editor (add from library), assignments, history |
| Inspections | /quality/inspections | Filters (plant, status, type, result, item, lot, order); create |
| Inspection execution | /quality/inspections/$inspectionId | Header (plan version, lot, order, sampling), checkpoint × sample entry grid with live evaluation, retest, defects, evidence, submit / review, history |
| Checkpoint library | /quality/checkpoints | Templates and checkpoint types |
| Defects | /quality/defects | List, register, disposition, report to maintenance, raise NCR |
| Non-conformances | /quality/ncrs, /quality/ncrs/$ncrId | Register; detail: lifecycle, affected lots, containment, investigation (RCA), disposition, CAPA links, verification |
| CAPA | /quality/capa, /quality/capa/$capaId | Register; detail: RCA, actions, effectiveness verifications, history |
| Batch quality | /quality/batches, /quality/batches/$lotId | Batches by status; detail: status timeline, inspections, defects, NCRs, decisions and inventory sync, backward/forward traceability with quality overlay, hold / release / reject |
| Approvals | /quality/approvals | Pending for me (incl. delegated), all requests, decision dialog, history |
| Reports | /quality/reports | Inspection performance, defects (Pareto), NCR, CAPA, batch, supplier, production quality; CSV |
| Configuration | /quality/settings | Policy, checkpoint types, defect taxonomy, delegations |
| Lot detail | /inventory/lots/$lotId → Quality panel | Batch quality status and links |

Every screen has loading, empty and error states, confirmation for irreversible actions, and hides
actions the user cannot perform (`useAccess().can(permission, siteId)`). The execution screen is a
dense grid with large inputs, keyboard-friendly (enter moves to the next field), and works on
tablets.

---

## 4. Report 4 — Lifecycles and workflows

### 4.1 Inspection plans and versions

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> pending_approval: submit (valid)
  pending_approval --> draft: reject (reason)
  pending_approval --> active: approve (≠ submitter)
  active --> superseded: newer version approved
  active --> retired: retire
  draft --> [*]: discard
```

- Plan header: `plan_code`, name, `inspection_type` ∈ `incoming, in_process, first_article,
  final, pre_dispatch, equipment_process, supplier`, status `active | inactive | archived`.
- Version: `version_no`, sampling (`method` ∈ `full, fixed, percent, sqrt`; `sample_size`,
  `sample_percent`, `min_sample`, `max_sample`; `acceptance_number` Ac — reject number = Ac + 1),
  frequency (`every_lot, every_nth_lot, every_operation, per_order, periodic`; `frequency_value`),
  instructions, `required_skills`, `effective_from`, `effective_to`, `change_note`.
- **Validation at submit:** ≥ 1 checkpoint; numeric checkpoints have LSL or USL, `LSL ≤ target ≤
  USL`, conditional limits outside the specification; categorical have ≥ 1 allowed value with
  outcome `pass`; boolean have an expected value; codes unique per version; sampling consistent
  (`fixed` → size; `percent` → percent; `min ≤ max`).
- **Versioning:** `POST /inspection-plans/{id}/versions` copies the latest version (or starts empty)
  as a new draft; one draft at a time per plan (DB-enforced). Approval sets `effective_from =
  max(now, requested)`; the previous active version gets `effective_to = effective_from` and
  becomes `superseded`. A version is *in effect* at time t if `effective_from ≤ t <
  coalesce(effective_to, ∞)` — inspections created at t use that version.
- **Assignments** (plan level, so they survive versions): `target_type` ∈ `item, item_type,
  operation, machine, supplier`, `target_id` / `target_code`, optional `site_id`, `priority`.
  **Resolution** for (type, item, item type, operation code, machine, supplier, plant, time): active
  plans of the type with an in-effect version and a matching active assignment; most specific
  wins (item+operation > item > operation > machine > supplier > item_type), plant-specific before
  organization-wide, then priority, then plan code. Plans are reusable across items and operations.

### 4.2 Inspection lifecycle

```mermaid
stateDiagram-v2
  [*] --> planned
  planned --> in_progress: start
  in_progress --> submitted: submit (complete; review required)
  in_progress --> completed: submit (no review)
  submitted --> completed: approve review (≠ inspector)
  submitted --> in_progress: request changes (reason)
  planned --> cancelled
  in_progress --> cancelled
```

Creation (`POST /inspections`, or automatically): type, plant, plan (or resolved), item, lot, order,
operation, machine, supplier, lot quantity. The plan version in effect is frozen; **sample size**
is computed (`full`: N; `fixed`: n; `percent`: ⌈N·p/100⌉; `sqrt`: ⌈√N⌉+1; clamped to
`[min_sample, max_sample]`, to N and to 500) and sample rows 1..n are created. Automatic creation is
idempotent by `source_key` (`receipt:{movement}:{lot}`, `operation:{operation}`,
`order:{order}:final`).

Recording (`POST /inspections/{id}/record-results`, version-guarded): a list of entries
`{checkpoint_id, sample_no?, readings[] | boolean_value | selected_value | text_value, outcome?
(judgement types), instrument, calibration_reference, evidence_document_ids, comment,
not_applicable}`. The current attempt is (re)written while it has no readings saved in a submitted
state; readings are appended to `measurement` (raw text kept). A recording starts a planned
inspection.

Retest (`POST /inspections/{id}/retest`, in_progress only): for the listed results a new attempt
(`attempt_no + 1`, `retest_reason`) becomes current; the earlier attempt keeps its values and
outcome (`is_current = false`). After submission, *re-inspection* creates a new inspection with
`reinspection_of_id` (e.g. after rework).

Submit: mandatory results present (per sample for `per_sample` checkpoints), evidence present where
required, judgement types have an outcome → result computed (§4.3) → `submitted` or `completed`
(policy `review_required_types`). Completion effects (same transaction):

| Result | Effect (policy switch) |
|---|---|
| any | `inspection.completed` + `inspection.passed / failed`; batch record updated: last inspection, `awaiting_inspection` → `accepted` / `conditional_acceptance` (pending approval) / unchanged |
| passed, lot, `release_request_on_pass` | release **approval request** (never a release) — or nothing when approval levels = 0 (an authorized user releases) |
| failed, lot, `hold_on_failure` | batch **hold** decision (system actor, reason = inspection) → instruction to inventory (`blocked`) |
| failed, `ncr_on_failure` | NCR `reported` linked to the inspection, lot, item, order, supplier; affected quantity = lot quantity |
| failed, in-process | `inspection.failed` carries `production_order_id` and `production_hold_recommended = true`; the web offers *Hold production order* (production command in the user's name) |

### 4.3 Measurement evaluation

```
evaluate(checkpoint, entry):
  numeric (incl. dimensional, weight, temperature, pressure, percentage):
    readings r1..rk (k ≥ min_readings, else pending)
    value = aggregate = each → evaluate every reading, outcome = worst
                       average → mean(r) (exact decimal)
    v = round(value, decimals, rounding_mode)            # half_up | half_even | truncate
    pass        if (LSL is null or v ≥ LSL) and (USL is null or v ≤ USL)
    conditional if outside spec but within conditional limits (CL ≤ v ≤ CU)
    fail        otherwise
    deviation = v − target (null without target)
  boolean:     pass if value = expected_boolean else fail
  categorical: outcome of the selected allowed value (pass | conditional | fail); unknown → 422
  text, visual, document: inspector judgement (pass | conditional | fail) required;
    document additionally requires evidence when requires_evidence
  not_applicable: only for optional checkpoints (or mandatory with a reason and review)
sample result:     fail if any current result of the sample fails; conditional if any conditional;
                   pending if a mandatory result is missing; else pass
inspection result: critical checkpoint failed → failed
                   defectives = failed samples (+1 if any once-per-inspection checkpoint failed)
                   defectives > Ac → failed;  any conditional → conditional;  else passed
first_pass_result: the same computation over attempt 1 only
```

The result row stores the criteria snapshot (`target, lsl, usl, conditional limits, decimals,
rounding, expected, allowed values`), the rounded `evaluated_value`, `deviation` and `outcome`, so
history stays auditable independently of the plan.

### 4.4 Defects

Statuses `open → dispositioned → closed`, `open → cancelled`. Fields: source (`inspection,
production, incoming, customer, internal_audit, supplier, other`), taxonomy codes, severity,
location (code + free detail), quantity + unit, detected at/by, links (inspection, checkpoint
result, item, lot, order, operation, machine, supplier), NCR, maintenance defect reference.
Disposition (`use_as_is, rework, repair, scrap, return_to_supplier, regrade`) with quantity and
notes. Automation: a **critical** defect with `ncr_on_critical_defect` raises an NCR; ≥
`repeat_defect_threshold` defects with the same code and item within `repeat_defect_window_days`
open a **draft CAPA** (source `trend`) once per (code, item) while it is open (`trigger_key`
unique).

### 4.5 NCR lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> reported: submit
  reported --> under_review: review
  reported --> rejected: reject (not a non-conformance, reason)
  under_review --> containment_required: require containment (auto for policy severities)
  under_review --> under_investigation: investigate
  under_review --> rejected: reject
  containment_required --> under_investigation: investigate (containment actions done)
  under_investigation --> awaiting_disposition: root cause recorded
  awaiting_disposition --> corrective_action_required: disposition decided, CAPA required
  awaiting_disposition --> pending_verification: disposition decided
  corrective_action_required --> pending_verification: linked CAPA closed / actions done
  pending_verification --> resolved: verify (≠ owner)
  pending_verification --> under_investigation: verification failed (reason)
  resolved --> closed: close (resolution, actions done)
  closed --> under_investigation: reopen (reason)
```

Disposition needs approval when `approval_levels.ncr_disposition[severity] > 0` (deviations —
`use_as_is`, `conditional_acceptance` — use `approval_levels.deviation`); while pending, the NCR
stays `awaiting_disposition` with `disposition_status = pending_approval`; rejection returns it to
`not_decided`. An approved disposition on an NCR with affected lots creates the matching batch
decision (reject → `rejected`, rework → `rework_required`, use as is / conditional →
`conditional_acceptance`, scrap → `rejected`).

### 4.6 CAPA lifecycle

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> open: submit
  open --> investigating: start investigation
  investigating --> actions_in_progress: plan actions (corrective: RCA completed)
  actions_in_progress --> pending_verification: all actions done or cancelled (≥ 1 done)
  pending_verification --> closed: verification effective (≠ owner)
  pending_verification --> actions_in_progress: verification not effective (reopen_count + 1)
  closed --> actions_in_progress: reopen (reason)
  draft --> cancelled
  open --> cancelled
  investigating --> cancelled
  actions_in_progress --> cancelled
```

Action types distinguish **containment** (limit impact), **correction** (fix the detected
problem), **corrective** (remove the cause of an existing problem) and **preventive** (remove a
potential cause). Action statuses `open → in_progress → done | cancelled` with progress %,
completion notes and evidence. RCA methods are a policy list (default `five_whys, fishbone,
cause_effect, fmea, other`); the analysis JSON is method-specific. Closing a CAPA moves linked NCRs
in `corrective_action_required` to `pending_verification`.

### 4.7 Batch quality status and decisions

| Decision | From | To (quality) | Inventory target | Approval |
|---|---|---|---|---|
| `awaiting_inspection` | any but released/rejected | awaiting_inspection | inspection | no |
| `hold` | any | on_hold | blocked | no (immediate) |
| `quarantine` | any | quarantined | quarantine | no |
| `accept` (inspection passed) | awaiting_inspection | accepted | — (unchanged) | no |
| `release` | accepted, conditional_acceptance, on_hold, quarantined, awaiting_inspection | released | available | `batch_release` levels |
| `conditional_accept` | awaiting_inspection, on_hold, quarantined | conditional_acceptance | available | `deviation` levels |
| `rework` | any but released | rework_required | blocked | `batch_rework` levels |
| `reject` | any | rejected | rejected | `batch_reject` levels |

Each decision is an append-only `batch_decision` (from, to, reason, inspection, NCR, approval,
decided by, inventory target, instruction status). Duplicate decisions to the current status are
refused (`NO_CHANGE`), so duplicate events never create duplicate holds or releases. Placing a hold
cancels pending release/accept approvals of the batch.

### 4.8 Traceability

Backward and forward genealogy belongs to inventory. The batch screen calls inventory
`GET /lots/{id}/traceability` and quality `POST /batches/quality-summary {lot_ids}` and shows for
every related lot: quality status, inspections (failed / total), open defects, open NCRs. Quality
adds what it owns: incoming inspections of the raw-material lots, production orders and
operations, machines and suppliers of inspections, defects and NCRs. Forward impact of a
defective raw-material lot = its forward lots (inventory) with their quantities and quality
status, and the production orders that consumed it.

### 4.9 Approvals

`approval_request`: subject (`batch_release, batch_reject, batch_rework, deviation,
ncr_disposition, inspection_review`), payload (the decision to execute), `required_levels`,
`current_level`, optional `assigned_to_user_id`, status `pending → approved | rejected |
changes_requested | cancelled`. Decide (`approve`, `reject`, `request_changes`) needs
`quality.approval.decide` **and** the subject's own permission (release → `quality.batch.release`,
reject/rework → `quality.batch.reject`, deviation/disposition → `quality.ncr.disposition`).
Separation of duties: approver ≠ requester; one person per level; optional approver ≠ inspector.
Final approval executes the effect in the same transaction. Next steps: *rejected* → subject
unchanged (NCR disposition back to `not_decided`); *changes requested* → the requester revises and
requests again. Delegation: an active `approval_delegation` lets the delegate decide requests
assigned to the delegator (decision records `on_behalf_of`); the delegate still needs the
permissions — delegation never grants rights.

---

## 5. Report 5 — Database design

Conventions (as Modules C–F): UUIDv7 ids, `timestamptz`, `date`, `numeric(18,6)` quantities,
**`numeric(24,8)` measurement values and limits**, `numeric(20,6)` money, never floats; `varchar +
CHECK` for controlled values; `version` for optimistic locking; `created_by/updated_by`;
`pk_/uq_/fk_/ix_/ck_` prefixes; no `ON DELETE CASCADE`. Every table has `tenant_id` (tenant RLS);
plant-owned tables have `site_id` (restrictive plant RLS) and composite FKs `(tenant_id, site_id,
…)`.

### 5.1 ERD

```mermaid
erDiagram
  INSPECTION_PLAN ||--|{ INSPECTION_PLAN_VERSION : versions
  INSPECTION_PLAN ||--o{ PLAN_ASSIGNMENT : "applies to"
  INSPECTION_PLAN_VERSION ||--|{ PLAN_CHECKPOINT : checkpoints
  CHECKPOINT_TYPE ||--o{ PLAN_CHECKPOINT : typed
  CHECKPOINT_TEMPLATE |o--o{ PLAN_CHECKPOINT : "copied from"
  CHECKPOINT_TYPE ||--o{ CHECKPOINT_TEMPLATE : typed
  INSPECTION_PLAN_VERSION ||--o{ INSPECTION : "frozen version"
  INSPECTION ||--o{ INSPECTION_SAMPLE : samples
  INSPECTION ||--o{ CHECKPOINT_RESULT : results
  PLAN_CHECKPOINT ||--o{ CHECKPOINT_RESULT : evaluated
  INSPECTION_SAMPLE |o--o{ CHECKPOINT_RESULT : "per sample"
  CHECKPOINT_RESULT ||--o{ MEASUREMENT : readings
  CHECKPOINT_RESULT |o--o| CHECKPOINT_RESULT : "retest of"
  INSPECTION |o--o| INSPECTION : "re-inspection of"
  INSPECTION ||--o{ DEFECT : detected
  CHECKPOINT_RESULT |o--o{ DEFECT : ""
  QUALITY_CODE ||--o{ DEFECT : "category / code / location"
  QUALITY_CODE |o--o{ QUALITY_CODE : parent
  NON_CONFORMANCE ||--o{ DEFECT : groups
  INSPECTION |o--o{ NON_CONFORMANCE : raises
  NON_CONFORMANCE ||--o{ NCR_LOT : "affected lots"
  NON_CONFORMANCE ||--o{ NCR_ACTION : "containment / correction"
  NON_CONFORMANCE |o--o{ ROOT_CAUSE_ANALYSIS : investigation
  CAPA ||--o{ CAPA_LINK : ""
  NON_CONFORMANCE ||--o{ CAPA_LINK : ""
  CAPA |o--o{ ROOT_CAUSE_ANALYSIS : ""
  CAPA ||--o{ CAPA_ACTION : actions
  CAPA ||--o{ EFFECTIVENESS_CHECK : verifications
  LOT_REF ||--o{ BATCH_QUALITY : "per plant"
  BATCH_QUALITY ||--o{ BATCH_DECISION : decisions
  LOT_REF |o--o{ INSPECTION : ""
  LOT_REF |o--o{ DEFECT : ""
  LOT_REF ||--o{ NCR_LOT : ""
  APPROVAL_REQUEST ||--o{ APPROVAL_DECISION : levels
  APPROVAL_REQUEST |o--o| BATCH_DECISION : authorizes
  ITEM_REF ||--o{ INSPECTION : ""
  PRODUCTION_ORDER_REF |o--o{ INSPECTION : ""
  MACHINE_REF |o--o{ INSPECTION : ""
  EMPLOYEE_REF |o--o{ INSPECTION : inspector
```

### 5.2 Table catalogue and ownership

| Group (module) | Table | Scope | Authoritative here? |
|---|---|---|---|
| Projections | `site_ref`, `item_ref`, `machine_ref`, `employee_ref`, `production_order_ref`, `lot_ref` | org | No — organization, product-definition, resources, workforce, production, inventory |
| Configuration | `number_sequence`, `quality_policy`, `checkpoint_type`, `quality_code`, `checkpoint_template`, `approval_delegation` | org | Yes |
| Planning | `inspection_plan`, `inspection_plan_version`, `plan_checkpoint`, `plan_assignment` | org (assignment optionally per plant) | Yes |
| Execution | `inspection`, `inspection_sample`, `checkpoint_result`, `measurement` | plant | Yes |
| Defects | `defect` | plant | Yes |
| NCR | `non_conformance`, `ncr_lot`, `ncr_action` | plant | Yes |
| CAPA | `capa`, `capa_link`, `capa_action`, `root_cause_analysis`, `effectiveness_check` | plant | Yes |
| Batch | `batch_quality`, `batch_decision` | plant | Quality status yes; stock no |
| Approvals | `approval_request`, `approval_decision` | plant | Yes |
| Platform | `outbox_event`, `inbox_event`, `audit_record`, `state_transition_log`, `idempotency_record` | org | service kit |

### 5.3 Projections

| Table | Source | Columns |
|---|---|---|
| `site_ref` | `mom.organization.site.state.v1` | code, name, time_zone, status |
| `item_ref` | `mom.product_definition.item.state.v1` | code, name, item_type, base_uom, tracking, status |
| `machine_ref` | `mom.resources.machine.state.v1` | site_id, machine_code, name, category_id, work_center_id, lifecycle_status |
| `employee_ref` | `mom.workforce.employee.state.v1` | employee_number, display_name, employment_status, primary_site_id, site_ids, user_id |
| `production_order_ref` | `mom.production.production_order.state.v1` | site_id, order_number, item_id, uom, status, planned/finished/scrap quantity |
| `lot_ref` | `mom.inventory.lot.created/status_changed.v1`, `stock.received` | item_id, lot_number, origin, supplier_code/name, supplier_lot_number, purchase_order_reference, production_order_id, inventory_status, status_changed_at |

### 5.4 Configuration and planning

| Table | Columns | Constraints / rules |
|---|---|---|
| `number_sequence` | tenant_id, sequence_key, next_value | PK (tenant_id, sequence_key). `QI-`, `DEF-`, `NCR-`, `CAPA-`, `QA-` |
| `quality_policy` | tenant_id (PK), automation flags (`inspection_on_receipt`, `inspection_on_operation`, `inspection_on_order_completion`, `release_request_on_pass`, `hold_on_failure`, `ncr_on_failure`, `ncr_on_critical_defect`, `capa_on_repeat_defects`), `repeat_defect_threshold`, `repeat_defect_window_days`, `review_required_types text[]`, `containment_required_severities text[]`, `approval_levels jsonb`, `sod_inspector_cannot_approve`, `sod_capa_owner_cannot_verify`, `rca_methods text[]`, `instruction_retry_minutes`, `instruction_max_attempts`, `ncr_due_days jsonb`, `currency_code`, version | Missing row = defaults (§12) |
| `checkpoint_type` | id, code, name, evaluation (`numeric, boolean, categorical, text, visual, document`), measurement_kind (`dimensional, weight, temperature, pressure, percentage, count, other`) null, default_unit, status, version, audit | `uq (tenant_id, code)`; seeded |
| `quality_code` | id, code_type (`defect_category, defect, defect_location, root_cause`), code, name, description, parent_id, default_severity null, status, version, audit | `uq (tenant_id, code_type, code)`; parent of a `defect` is a `defect_category` |
| `checkpoint_template` | id, code, name, checkpoint_type_id, spec columns as `plan_checkpoint`, status, version, audit | `uq (tenant_id, code)` |
| `approval_delegation` | id, delegator_user_id, delegate_user_id, site_id null, subject_types text[], valid_from, valid_to, reason, status (`active, revoked`), audit | `ck delegate ≠ delegator`, `ck valid_to > valid_from` |
| `inspection_plan` | id, plan_code, name, description, inspection_type, status (`active, inactive, archived`), attributes, audit | `uq (tenant_id, plan_code)` |
| `inspection_plan_version` | id, plan_id, version_no, status (`draft, pending_approval, active, superseded, retired`), sampling_method, sample_size, sample_percent numeric(9,4), min_sample, max_sample, acceptance_number, frequency, frequency_value, instructions, required_skills jsonb, effective_from, effective_to, change_note, submitted_by/at, approved_by/at, rejection_reason, audit | `uq (plan_id, version_no)`; **partial `uq (plan_id) WHERE status IN ('draft','pending_approval')`** (one open draft); **partial `uq (plan_id) WHERE status = 'active'`**; `ck effective_to > effective_from`; sampling CHECKs |
| `plan_checkpoint` | id, plan_version_id, seq, code, name, checkpoint_type_id, evaluation (snapshot), stage, description, instructions, measurement_method, unit, target_value, lower_limit, upper_limit, lower_conditional_limit, upper_conditional_limit (all `numeric(24,8)`), decimals 0..8, rounding_mode, aggregate (`each, average`), min_readings, expected_boolean, allowed_values jsonb [{value, outcome}], criticality (`critical, major, minor`), is_mandatory, requires_evidence, sample_scope (`per_sample, once`), instrument_type, defect_code_id, template_id | `uq (plan_version_id, seq)`, `uq (plan_version_id, code)`; `ck lower ≤ upper`, `ck conditional outside spec`; no updates once the version left `draft` (command rule; `VERSION_LOCKED`) |
| `plan_assignment` | id, plan_id, site_id null, target_type, target_id null, target_code null, priority, status, audit | **`uq (plan_id, COALESCE(site_id), target_type, COALESCE(target_id), COALESCE(target_code))`**; `ck target_id or target_code` |

### 5.5 Execution

| Table | Columns | Constraints / rules |
|---|---|---|
| `inspection` | id, site_id, inspection_number, inspection_type, plan_id, plan_version_id, status (`planned, in_progress, submitted, completed, cancelled`), result (`pending, passed, failed, conditional`), first_pass_result, source_type (`manual, inventory_receipt, production_operation, production_order, reinspection`), source_key, item_id, lot_id, lot_number, production_order_id, operation_id, operation_code, machine_id, supplier_code, supplier_name, purchase_order_reference, lot_quantity, uom, sample_size, acceptance_number, inspected_quantity, defective_samples, retest_count, inspector_employee_id, scheduled_for, started_by/at, submitted_by/at, completed_at, reviewed_by/at, review_notes, reinspection_of_id, cancel_reason, attributes, version, audit | `uq (tenant_id, inspection_number)`; **partial `uq (tenant_id, source_key, plan_id) WHERE source_key IS NOT NULL`** (idempotent automation); FK plan version; `ix (site_id, status)`, `ix (lot_id)`, `ix (item_id, completed_at)`, `ix (production_order_id)` |
| `inspection_sample` | id, site_id, inspection_id, sample_no, sample_reference, result (`pending, pass, fail, conditional`) | `uq (inspection_id, sample_no)` |
| `checkpoint_result` | id, site_id, inspection_id, checkpoint_id, sample_id null, attempt_no, is_current, status (`pending, recorded, not_applicable`), outcome (`pass, fail, conditional`) null, value numeric(24,8), evaluated_value, deviation, boolean_value, selected_value, text_value, criteria jsonb, instrument_machine_id, instrument_code, calibration_reference, evidence_document_ids uuid[], comment, retest_reason, recorded_by/at, version | **`uq (inspection_id, checkpoint_id, COALESCE(sample_id), attempt_no)`**, **partial `uq (inspection_id, checkpoint_id, COALESCE(sample_id)) WHERE is_current`**; `ix (inspection_id)` |
| `measurement` | id, site_id, checkpoint_result_id, reading_no, raw_value text, numeric_value numeric(24,8), unit, measured_at, measured_by | append-only; `uq (checkpoint_result_id, reading_no)` |

### 5.6 Defects, NCR, CAPA

| Table | Columns | Constraints / rules |
|---|---|---|
| `defect` | id, site_id, defect_number, source, inspection_id, checkpoint_result_id, item_id, lot_id, production_order_id, operation_code, machine_id, supplier_code, supplier_name, category_code_id, defect_code_id, location_code_id, location_detail, severity, title, description, quantity, uom, detected_at, detected_by, detected_by_employee_id, status, disposition, disposition_quantity, disposition_notes, dispositioned_by/at, ncr_id, maintenance_reference, cancel_reason, attributes, version, audit | `uq (tenant_id, defect_number)`; `ck quantity > 0`; `ix (defect_code_id, detected_at)`, `ix (lot_id)`, `ix (ncr_id)`, `ix (site_id, status)` |
| `non_conformance` | id, site_id, ncr_number, title, description, source_type, inspection_id, item_id, lot_id, production_order_id, operation_code, machine_id, supplier_code, supplier_name, purchase_order_reference, severity, priority 1..5, affected_quantity, uom, department_name, owner_employee_id, due_on, status (11), containment_summary, root_cause, root_cause_code_id, disposition, disposition_quantity, disposition_notes, disposition_status (`not_decided, pending_approval, approved, decided`), disposition_by/at, requires_capa, cost_amount numeric(20,6), resolution, verification_notes, verified_by/at, closed_by/at, rejection_reason, reopen_count, maintenance_reference, attributes, version, audit | `uq (tenant_id, ncr_number)`; `ck priority 1..5`; `ix (site_id, status)`, `ix (lot_id)`, `ix (supplier_code)` |
| `ncr_lot` | id, site_id, ncr_id, lot_id, item_id, lot_number, quantity, uom | `uq (ncr_id, lot_id)` |
| `ncr_action` | id, site_id, ncr_id, action_type (`containment, correction`), description, owner_employee_id, due_on, status (`open, done, cancelled`), result_notes, completed_by/at, version, audit | |
| `capa` | id, site_id, capa_number, capa_type (`corrective, preventive`), source (`ncr, trend, audit, customer, risk, other`), title, problem_statement, priority, owner_employee_id, item_id, supplier_code, machine_id, defect_code_id, trigger_key, status (§4.6), investigation_due_on, implementation_due_on, verification_due_on, effectiveness_criteria, closed_by/at, reopen_count, cancel_reason, attributes, version, audit | `uq (tenant_id, capa_number)`; **partial `uq (tenant_id, trigger_key) WHERE trigger_key IS NOT NULL AND status NOT IN ('closed','cancelled')`** |
| `capa_link` | id, site_id, capa_id, ncr_id, created_by/at | `uq (capa_id, ncr_id)` |
| `capa_action` | id, site_id, capa_id, action_type (`containment, correction, corrective, preventive`), description, owner_employee_id, due_on, status (`open, in_progress, done, cancelled`), progress_percent, completion_notes, evidence_document_ids uuid[], completed_by/at, version, audit | `ck progress 0..100` |
| `root_cause_analysis` | id, site_id, ncr_id null, capa_id null, method, problem_statement, analysis jsonb, root_cause, root_cause_code_id, contributing_factors, status (`draft, completed`), completed_by/at, version, audit | `ck ncr_id IS NOT NULL OR capa_id IS NOT NULL` |
| `effectiveness_check` | id, site_id, capa_id, check_no, method, criteria, result (`effective, partially_effective, not_effective`), evidence, data jsonb, verified_by, verified_at | append-only; `uq (capa_id, check_no)` |

### 5.7 Batch and approvals

| Table | Columns | Constraints / rules |
|---|---|---|
| `batch_quality` | id, site_id, lot_id, item_id, lot_number, quality_status (8), status_reason, plan_missing, last_inspection_id, last_decision_id, inventory_status, sync_status (`in_sync, pending, failed, diverged`), version, audit | **`uq (tenant_id, site_id, lot_id)`**; `ix (site_id, quality_status)` |
| `batch_decision` | id, site_id, batch_id, lot_id, decision, from_status, to_status, reason, inspection_id, ncr_id, approval_request_id, decided_by, decided_at, inventory_target, instruction_status (`not_required, pending, applied, rejected, failed, superseded`), instruction_attempts, instruction_sent_at, instruction_completed_at, instruction_error_code, instruction_error, inventory_movement_ids uuid[], version | `ix (batch_id, decided_at)`, `ix (instruction_status) WHERE pending` |
| `approval_request` | id, site_id, request_number, subject_type, subject_id, lot_id, summary, payload jsonb, required_levels, current_level, status, assigned_to_user_id, requested_by/at, completed_at, inspection_id, version | `ck required_levels BETWEEN 1 AND 3`; **partial `uq (tenant_id, subject_type, subject_id) WHERE status = 'pending'`** (no duplicate open requests) |
| `approval_decision` | id, site_id, request_id, level, decision (`approved, rejected, changes_requested`), decided_by, on_behalf_of, comments, decided_at | append-only; **`uq (request_id, level, decision) `** for approvals; one person per request checked in the command |

### 5.8 Tenant isolation, RLS and grants

All tables: `tenant_isolation` + `system_access`. Plant tables (execution, defects, NCR, CAPA,
batch, approvals): restrictive `site_scope`. Append-only for the app role: `measurement`,
`effectiveness_check`, `approval_decision`, `batch_decision` is update-only for instruction
tracking columns (command rule). DELETE only on `plan_checkpoint` and `plan_assignment` of draft /
configuration data (audited). Nothing operational is deleted: cancel / void with reasons.

### 5.9 Indexing and migration

Lists by `(tenant_id, site_id, status)` + keyset on uuid7; history by `lot_id`, `item_id`,
`supplier_code`, `defect_code_id` with time; the instruction job uses the partial pending index.
Forward-only TypeScript migration `0001_initial`; seeds are explicit idempotent API calls
(`POST /checkpoint-types/seed-defaults`, `POST /codes/seed-defaults`). The Drizzle model
(`QUALITY_TABLES`) is verified against the database in the integration tests.

---

## 6. Report 6 — Service architecture

One deployable `quality-service`; the prompt's logical services are modules with their own tables,
calling each other in-process in one transaction.

| Logical service | Module (`services/quality/src/application/…`) | Owns | APIs | Publishes | Consumes |
|---|---|---|---|---|---|
| A Planning | `plans.ts`, `catalog.ts` | plan, version, checkpoint, assignment, template, types, codes | /inspection-plans, /checkpoints, /checkpoint-types, /codes | plan.version_activated | item, machine refs |
| B Execution | `inspections.ts`, `domain/evaluation.ts`, `domain/sampling.ts` | inspection, sample, result, measurement | /inspections | inspection.*, measurement.recorded | inventory receipts, production operations/orders |
| C Defects | `defects.ts` | defect | /defects | defect.detected, defect.dispositioned | — |
| D NCR | `ncrs.ts` | non_conformance, ncr_lot, ncr_action, RCA (NCR) | /non-conformances | non_conformance.* | — |
| E CAPA | `capa.ts` | capa, link, action, RCA, effectiveness | /capa | capa.* | — |
| F Batch & traceability | `batches.ts` | batch_quality, batch_decision, lot_ref | /batches | batch.*, batch.disposition_instructed | inventory lot events, instruction outcomes |
| G Approvals | `approvals.ts` | approval request/decision/delegation | /approvals, /delegations | approval.requested/completed | — |
| H Reporting | `reports.ts` | — | /dashboard, /reports/* | — | — |
| I Integration | `consumers.ts`, `events.ts`, `maintain.ts` | projections, instruction retries | /events, /audit | outbox | site, item, machine, employee, order, operation, lot, stock, instruction outcome |

Processes: `quality-api` (:8108), `quality-relay` (outbox → Kafka), `quality-consumers`,
`quality-maintenance` (`maintain.ts`: instruction retry and reconciliation every
`QUALITY_JOB_INTERVAL_SECONDS`, default 60).

**Failure handling.** Commands: one transaction, Idempotency-Key replay, If-Match versions.
Events: transactional outbox; relay retries with backoff; consumers idempotent (inbox + natural
source keys) with DLQ. Inventory instructions: `pending` → outcome event; no outcome within
`instruction_retry_minutes` → re-sent (same instruction id, inventory treats an already-applied
status as `already_applied`) up to `instruction_max_attempts`, then `failed` (dashboard exception,
manual *resend*). Business refusal (`LOT_RESERVED`, lot unknown) → `rejected` with the code; the
batch shows the exception and the user resolves it (release reservations, then resend). A direct
status change in inventory that contradicts quality → `sync_status = diverged`. No distributed
transactions; nothing to compensate because quality records decisions, not stock.

**Security boundaries.** Every route requires a principal and a permission; plant scope by RLS;
cross-module steps (production hold, maintenance defect) run in the owning service with the user's
own permissions; consumers run as the system role and never release a batch.

---

## 7. Report 7 — API specification

All endpoints under **`/api/v1/quality`**. JSON, RFC 9457 problems with stable codes,
`Idempotency-Key` on commands, `If-Match` on versioned updates and lifecycle actions, keyset
pagination (`cursor`, `limit` ≤ 200), filters as query parameters, newest first unless stated.
Measurements, quantities and money are decimal strings; timestamps ISO-8601 UTC.

| Area | Method & path | Permission |
|---|---|---|
| Policy | GET/PUT `/policy` | plan.read / config.manage |
| Checkpoint types | GET/POST `/checkpoint-types` · PATCH `/checkpoint-types/{id}` · POST `/checkpoint-types/{id}/activate\|deactivate` · POST `/checkpoint-types/seed-defaults` | plan.read / config.manage |
| Codes (taxonomy) | GET/POST `/codes` · PATCH `/codes/{id}` · POST `/codes/{id}/activate\|deactivate` · POST `/codes/seed-defaults` | plan.read / config.manage |
| Checkpoint library | GET/POST `/checkpoints` · GET/PATCH `/checkpoints/{id}` · POST `/checkpoints/{id}/activate\|deactivate` | plan.read / plan.manage |
| Plans | GET/POST `/inspection-plans` · GET/PATCH `/inspection-plans/{id}` · POST `/inspection-plans/{id}/activate\|deactivate\|archive` · GET `/inspection-plans/{id}/checkpoints` (in-effect version) · GET `/inspection-plans/{id}/history` | plan.read / plan.manage |
| Versions | POST `/inspection-plans/{id}/versions` · GET/PATCH `/plan-versions/{vid}` · PUT `/plan-versions/{vid}/checkpoints` · POST `/plan-versions/{vid}/submit\|approve\|reject\|retire` | plan.manage / plan.approve |
| Assignments | POST `/inspection-plans/{id}/assignments` · POST `/plan-assignments/{aid}/remove` · GET `/plan-resolution?type&item_id&operation_code&machine_id&supplier_code&site_id` | plan.manage / plan.read |
| Inspections | GET/POST `/inspections` · GET `/inspections/{id}` · POST `/inspections/{id}/start\|record-results\|retest\|submit\|review\|cancel\|reinspect` · GET `/inspections/{id}/history` | inspection.read / create / execute / review |
| Defects | GET/POST `/defects` · GET/PATCH `/defects/{id}` · POST `/defects/{id}/disposition\|cancel\|link-maintenance` | defect.read / report / disposition |
| NCR | GET/POST `/non-conformances` · GET/PATCH `/non-conformances/{id}` · POST `/{id}/submit\|review\|reject\|require-containment\|investigate\|root-cause\|disposition\|ready-for-verification\|verify\|close\|reopen` · POST `/{id}/containment` (action) · PATCH `/ncr-actions/{aid}` · POST `/ncr-actions/{aid}/complete\|cancel` · POST `/{id}/lots` · POST `/{id}/defects` (link) · POST `/{id}/link-maintenance` | ncr.read / create / manage / disposition / close |
| CAPA | GET/POST `/capa` · GET/PATCH `/capa/{id}` · POST `/capa/{id}/submit\|start-investigation\|plan-actions\|cancel\|reopen` · POST `/capa/{id}/actions` · PATCH `/capa-actions/{aid}` · POST `/capa-actions/{aid}/complete\|cancel` · POST `/capa/{id}/verify-effectiveness` · POST `/capa/{id}/close` (= verify effective) · POST `/capa/{id}/links` | capa.read / manage / verify |
| RCA | POST `/rca` · GET/PATCH `/rca/{id}` · POST `/rca/{id}/complete` | ncr.manage or capa.manage |
| Batches | GET `/batches` · GET `/batches/{lotId}/status\|history\|inspections\|defects\|non-conformances` · POST `/batches/quality-summary` · POST `/batches/{lotId}/hold\|quarantine\|release\|reject\|rework\|conditional-accept\|resend` | batch.read / hold / release / reject |
| Approvals | GET `/approvals` (status, mine) · GET `/approvals/pending` · GET `/approvals/{id}` · POST `/approvals/{id}/approve\|reject\|request-changes\|cancel` · GET/POST `/delegations` · POST `/delegations/{id}/revoke` | approval.decide |
| Reports | GET `/dashboard` · `/reports/inspection-performance\|defect-analysis\|non-conformance\|capa-performance\|batch-quality\|supplier-quality\|production-quality` | report.read |
| Platform | GET `/events` · GET `/audit` | event.read / audit.read |

Batch actions answer `200` with the batch and, when approval is needed, `202`-style body
`{ approval_request }` (status code 200, `pending_approval: true`).

Example — record results:

```http
POST /api/v1/quality/inspections/{id}/record-results
Idempotency-Key: 9b…   If-Match: "4"
{ "entries": [
  { "checkpoint_id": "…", "sample_no": 1, "readings": ["10.02", "10.04"], "instrument_code": "CAL-07",
    "calibration_reference": "CAL-07/2026-11" },
  { "checkpoint_id": "…", "sample_no": 1, "outcome": "pass", "comment": "No scratches" } ] }
→ 200 { "id": "…", "status": "in_progress", "version": 5, "results": [ { "outcome": "pass", "evaluated_value": "10.03", … } ], … }
```

Errors: 422 with `violations[]`; 409 `INVALID_STATE_TRANSITION`, `VERSION_CONFLICT`,
`SELF_APPROVAL`, `VERSION_LOCKED`, `PLAN_INVALID`, `PLAN_NOT_FOUND_FOR_CONTEXT`,
`INSPECTION_INCOMPLETE`, `EVIDENCE_REQUIRED`, `RETEST_NOT_ALLOWED`, `NO_CHANGE`,
`RELEASE_BLOCKED`, `APPROVAL_REQUIRED`, `ALREADY_DECIDED_LEVEL`, `CLOSURE_INCOMPLETE`,
`DEVIATION_REQUIRED`, `RCA_REQUIRED`, `ACTIONS_OPEN`, `VERIFIER_IS_OWNER`; 404; 403.

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.quality.<entity>.<event>.v1`, topic `mom.quality.<entity>.events.v1`)

| Event (prompt name) | Trigger | Data |
|---|---|---|
| `inspection.created / started / submitted / completed / passed / failed / cancelled` | lifecycle | inspection id/number, type, site, plan + version, item, lot, order, operation, machine, supplier, result, first-pass result, defective samples, sample size |
| `measurement.recorded` | record-results | inspection, entries (checkpoint, sample, attempt, value, outcome) |
| `defect.detected`, `defect.dispositioned` | register / disposition | defect, severity, codes, item, lot, order, machine, supplier, quantity, disposition |
| `non_conformance.created`, `status_changed`, `containment_required`, `resolved`, `closed` | lifecycle | NCR, severity, links, status from/to |
| `capa.created`, `status_changed`, `action.completed` (`capa.action_completed`), `effectiveness_verified`, `closed`, `reopened` | lifecycle | CAPA, type, result |
| `batch.on_hold`, `batch.released`, `batch.rejected`, `batch.status_changed` | batch decision | lot, item, site, from/to, decision id, reason |
| `batch.disposition_instructed` | authorized decision with an inventory target | instruction_id (= decision id), lot_id, site_id, target_status, decision, reason, references |
| `approval.requested`, `approval.completed` | approvals | request, subject, level, outcome |
| `plan.version_activated` | approval | plan, version, effective_from |

Envelope (kit CloudEvents): `id`, `type`, `tenantid`, `siteid`, `correlationid` (command or
triggering event), `causationid`, `actor`, `aggregateid`, `aggregateversion`, `data`. Consumers
deduplicate by event id (inbox). Versioning: `.v1`; breaking changes publish `.v2` side by side.

### 8.2 Consumed

| Topic / event | Effect |
|---|---|
| organization `site.state`, product-definition `item.state`, resources `machine.state`, workforce `employee.state`, production `production_order.state` | projections; an order reaching `completed` → final inspection when a `final` plan resolves (policy) |
| `mom.production.operation.completed.v1` | in-process inspection for the operation's code and the order's item (policy, `source_key = operation:{id}`) |
| `mom.inventory.lot.created.v1`, `lot.status_changed.v1` | `lot_ref`; a status change not caused by a quality instruction that contradicts the batch → `diverged` |
| `mom.inventory.stock.received.v1` | lines with a lot and `to_status = inspection` → batch `awaiting_inspection` and an incoming inspection (policy; `source_key = receipt:{movement}:{lot}`); no plan → `plan_missing` |
| `mom.inventory.lot.quality_instruction_processed.v1` | instruction outcome → `applied` / `rejected`; batch `inventory_status`, `sync_status` |

Not consumed (prompt list) and why: `inventory.batch.transferred / dispatched / material.consumed`
(genealogy and usage are read from inventory on demand, §4.8), `equipment.created/updated`
(covered by machine state), `equipment.status.changed`, `maintenance.*` (no automatic quality
reaction in this phase; equipment links are references), `workforce.skills/shift.updated`
(qualifications are checked in workforce at inspector selection), `procurement.*` (no procurement
service).

### 8.3 Quality ↔ Inventory contract

```mermaid
sequenceDiagram
  participant INV as inventory
  participant Q as quality
  INV-->>Q: stock.received (lot L, to_status inspection)
  Q->>Q: batch L awaiting_inspection; inspection QI-1 (plan version frozen)
  Q->>Q: inspector records, submits → passed
  Q->>Q: release approval request QA-1 (→ approved by manager ≠ inspector)
  Q->>Q: batch_decision release (instruction pending, target available)
  Q-->>INV: batch.disposition_instructed {instruction_id, lot L, target available}
  INV->>INV: system status_change movements; lot available
  INV-->>Q: lot.quality_instruction_processed {instruction_id, applied, movement ids}
  INV-->>Q: lot.status_changed {quality_instruction_id}
  Q->>Q: instruction applied; batch in_sync
```

| Rule | How |
|---|---|
| Quality owns decisions, inventory owns stock | Instruction = target status; inventory performs the movements |
| Holds block allocation, consumption and dispatch | Target `blocked` / `quarantine` / `inspection` / `rejected`: inventory refuses reservations and issues for these statuses |
| Release authorized and communicated | Only `release` / `conditional_accept` decisions (after approval) target `available` |
| Rejection never deletes stock | Target `rejected`; scrap / return happens in inventory as separate movements |
| Rework controlled | Target `blocked`; rework runs as a production order or inventory movements, then re-inspection |
| Traceable | Decision ↔ instruction id ↔ inventory movement ids (in the outcome event and `lot.status_changed`) |
| No duplicates | `NO_CHANGE` refusal for the same target; inventory answers `already_applied`; inbox |
| Failure handling | Retry, `failed` after N attempts, manual resend, `rejected` with inventory's code, `diverged` detection |

Lot status is organization-wide in inventory: a quality decision on a lot changes the lot in every
plant that holds it (a defective lot is defective everywhere). Lots without lot tracking are
inspected but get no instruction (`not_required`); their stock status changes stay an inventory
action.

---

## 9. Report 9 — Permission matrix and security

Organization migration `0008_quality_permissions`. `site` = grantable per plant. New roles:
**Quality Manager** (`quality_manager`), **Quality Engineer** (`quality_engineer`),
**Quality Inspector** (`quality_inspector`).

| Code | Scope | Admin | Factory Mgr | Q Mgr | Q Eng | Inspector | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|---|
| quality.plan.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| quality.plan.manage | org | ✓ | | ✓ | ✓ | | | | |
| quality.plan.approve | org | ✓ | | ✓ | | | | | |
| quality.inspection.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| quality.inspection.create | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| quality.inspection.execute | site | ✓ | | ✓ | ✓ | ✓ | ✓ | | |
| quality.inspection.review | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | |
| quality.defect.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| quality.defect.report | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | |
| quality.defect.disposition | site | ✓ | | ✓ | ✓ | | ✓ | | |
| quality.ncr.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| quality.ncr.create | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| quality.ncr.manage (review, containment, investigation, assignment) | site | ✓ | | ✓ | ✓ | | ✓ | | |
| quality.ncr.disposition | site | ✓ | ✓ | ✓ | ✓ | | | | |
| quality.ncr.close (verify, close, reopen) | site | ✓ | | ✓ | | | | | |
| quality.capa.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| quality.capa.manage | site | ✓ | | ✓ | ✓ | | | | |
| quality.capa.complete_action (own actions) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| quality.capa.verify | site | ✓ | | ✓ | | | | | |
| quality.batch.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| quality.batch.hold (hold, quarantine) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| quality.batch.release (release, conditional) | site | ✓ | | ✓ | | | | | |
| quality.batch.reject (reject, rework) | site | ✓ | | ✓ | ✓ | | | | |
| quality.approval.decide | site | ✓ | ✓ | ✓ | ✓ | | | | |
| quality.report.read | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | ✓ |
| quality.config.manage | org | ✓ | | ✓ | | | | | |
| quality.event.read | org | ✓ | | | | | | | |
| quality.audit.read | org | ✓ | ✓ | ✓ | | | | | ✓ |

Inspectors execute and hold but never release, approve or verify; engineers investigate and reject
but cannot release; releasing needs both `quality.approval.decide` (at each level) and
`quality.batch.release`. Quality roles also get base reads (organization, items, machines,
employees/skills, inventory items/stock/lots, production orders) and `organization.document.upload`
for evidence; quality managers and engineers get `maintenance.breakdown.report` (report to
maintenance). Inventory officers keep inventory roles; procurement officers and management viewers
are `read_only`. Organizations that run quality should restrict `inventory.quality.manage` to
quality managers.

Security: RBAC per command; plant RLS; separation of duties in commands; immutable history
(append-only tables, transition log, audit record per command incl. refused attempts); evidence
through organization documents (signed URLs, permission-checked); consumed events validated with
Zod; agents cannot bypass approvals (same commands, same SoD).

---

## 10. Report 10 — KPI definitions

Common rules: period `[from, to)` UTC by inspection `completed_at` (default 30 days); filters
plant, inspection type, item, supplier; cancelled inspections excluded; re-inspections excluded
from first-pass figures; sample-level figures and batch-level acceptance reported separately.

| KPI | Meaning | Formula | Source | Inclusion / exclusion; data quality |
|---|---|---|---|---|
| First Pass Yield | Share passing without retest or re-inspection | inspections with `first_pass_result = passed` ÷ completed inspections (not re-inspections) | inspection | Retests never inflate it (attempt 1 only) |
| Overall pass rate | Final acceptance | `result ∈ passed, conditional` ÷ completed | inspection | Includes results after retest; re-inspections counted separately |
| Inspection failure rate | | `result = failed` ÷ completed | inspection | by type: incoming rejection, in-process, final failure rate |
| Sample defective rate | Sample level | failed samples ÷ inspected samples | inspection_sample | Sample-level; never mixed with lot acceptance |
| Defect rate | Defective units | Σ defect quantity ÷ Σ inspected quantity | defect, inspection | Defects linked to completed inspections |
| Defects per unit (DPU) | | defects ÷ units inspected | defect, inspection | |
| DPMO | Defects per million opportunities | defects × 10⁶ ÷ (units inspected × checkpoints per unit) | defect, inspection, plan_checkpoint | Opportunities = per-sample checkpoints of the frozen version |
| Non-conformance rate | | NCRs created ÷ completed inspections (and per 1 000 units) | non_conformance | Rejected NCRs excluded |
| Rework rate / scrap rate | | Σ disposition quantity (rework / scrap) ÷ Σ inspected quantity | defect, non_conformance | Disposition quantities required |
| Supplier defect rate | | incoming failed inspections ÷ incoming inspections per supplier; defect qty ÷ received qty | inspection, defect | Supplier = lot / inspection supplier code |
| CAPA closure rate | | closed ÷ (closed + open) created in period | capa | Cancelled excluded |
| CAPA effectiveness rate | | effective verifications ÷ all verifications in period | effectiveness_check | Partially effective counted as not effective |
| Average NCR resolution time | | mean(resolved_at − created_at) in days of NCRs resolved in period | non_conformance + transition log | |
| Inspection completion rate | | completed ÷ (completed + open planned before `to`) | inspection | |
| Overdue NCRs / actions | | due_on < today and not closed | ncr, ncr_action, capa_action | |
| Cost of poor quality | | Σ NCR `cost_amount` in period | non_conformance | Only where costs are recorded (no costing service yet) |

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Implementation roadmap

| Milestone | Content | Depends on |
|---|---|---|
| M0 Prerequisites | inventory lot event fields + quality instruction consumer and outcome event; organization 0008; role templates; infra wiring | — |
| M1 Foundations | contracts, service skeleton, migration, projections, configuration (policy, types, codes, library) | M0 |
| M2 Planning | plans, versions, checkpoints, validation, approval, assignments, resolution | M1 |
| M3 Execution | inspections, sampling, evaluation, retests, submit/review, automation from events | M2 |
| M4 Defects & NCR | defects, taxonomy, dispositions, NCR lifecycle, containment, RCA | M3 |
| M5 CAPA | CAPA lifecycle, actions, effectiveness, repeat-defect trigger | M4 |
| M6 Batch & approvals | batch status, decisions, instructions, retry/reconciliation, approvals, delegation | M3 |
| M7 Reports | KPIs, dashboard, reports | M3–M6 |
| M8 Web | navigation and all screens, lot panel | M2–M7 |
| M9 Verification | unit, integration (real PostgreSQL), scenarios 1–4, inventory consumer test | all |
| M10 Next | AQL tables (ISO 2859-1) and switching rules, SPC charts (X̄-R, Cp/Cpk), instrument calibration register, supplier portal, notifications, costing-service COPQ, offline tablet mode | — |

### 11.2 Testing strategy

**Unit** (`test/domain.test.ts`): rounding modes and exact comparison, numeric/boolean/categorical
evaluation, conditional limits, multi-reading aggregation, sample and inspection results with
acceptance numbers and critical override, first-pass vs final, sample size per method, plan
validation, NCR/CAPA/inspection/batch state machines, KPI arithmetic.

**Integration** (real PostgreSQL, `test/quality.int.test.ts`): schema drift; plan versioning and
four-eyes approval, frozen version on running inspections; Scenario 1 (receipt event → inspection →
pass → release approval → instruction → applied), Scenario 2 (in-process failure → defect → NCR →
containment → RCA → disposition → CAPA → verification), Scenario 3 (repeat defects → draft CAPA →
actions → not effective → reopened → effective → closed), Scenario 4 (critical failure → hold →
instruction rejected / retried → disposition rework → approvals); duplicate events and commands;
separation of duties; plant isolation; reports.

**Cross-service:** inventory consumer test (instruction applied, already applied, rejected for
reserved stock, lot event fields); organization RBAC test; e2e shared database.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Contract | `packages/contracts/src/quality.ts`: enums, request/response schemas, list queries, dashboard and report shapes, instruction contract (`BatchInstructionData`, `QualityInstructionProcessedData`), `QUALITY_EVENTS` / `QUALITY_TOPICS`; inventory contract extended with the lot fields quality needs |
| Service | `services/quality` (port 8108, schema `quality`): migration `0001-initial`, Drizzle model, 5 controllers (configuration, plans, inspections, defects / NCR / CAPA / RCA, batches / approvals / reports), commands with audit, transition log and outbox, projections and reactions (`consumers.ts`: reference data, production, inventory), instruction retry job (`maintain.ts`), relay |
| Domain | Exact decimal evaluation with rounding modes, conditional limits and multi-reading aggregation; sample and inspection outcome with acceptance number and critical override; sample sizes per method; plan validation; inspection / NCR / CAPA / batch state machines (`src/domain/*`) |
| Integrations | Inventory: receipts into *inspection* status create incoming inspections; quality decisions are sent as `batch.disposition_instructed` and applied by the new inventory consumer `inventory.quality-instructions` (`applied` / `already_applied` / `rejected`, answered with `lot.quality_instruction_processed`); lot status changes made elsewhere mark the batch `diverged`. Production: completed operations and orders create in-process and final inspections when a plan matches. Reference data: plants, items (tracking), machines, employees |
| Other services (M0) | inventory `setLotStatus` + `applyQualityInstruction`, lot events carry supplier / PO / production order fields and movement lines carry `lot_number`; organization migration `0008-quality-permissions` (28 permissions, roles Quality Manager / Engineer / Inspector, grants to existing system roles); service-kit role templates |
| Infrastructure | Postgres init, Supabase bootstrap, Kong route, Vite proxy, docker-compose (migrate, api, relay, consumers, jobs), CI matrix, ESLint boundaries, e2e shared database |
| Web | `api/quality.ts`, `components/QualityParts.tsx`, `pages/QualityPages.tsx` (overview dashboard, inspections with the results grid — readings, yes/no, categorical, judgement, n/a, instrument, evidence from attached documents, retest selection, live pass / fail preview while typing (`lib/qualityEvaluation.ts`, same exact-decimal rules as the service), Enter moves to the next field, defects raised from the inspection — submit / review / cancel / re-inspect; inspection list filters by plant, status, type, item, lot and production order; inspection plans with versions, sampling settings, checkpoint editor incl. library and ordering, submit / approve / reject / retire, assignments; batch quality list and lot detail with decisions, instruction status and resend, backward / forward traceability with each related lot's quality status, inspections, open defects and open NCRs), `pages/QualityOpsPages.tsx` (defects incl. *Report to maintenance* for defects on a machine — creates a maintenance breakdown and links it back, NCR list / detail with containment and correction actions, root cause, disposition, verification, close, affected lots; CAPA list / detail with action plan, progress, RCA (five why, fishbone, free form), effectiveness checks; approval queue with decide / assign; reports with CSV export; checkpoint library page; settings: policy, checkpoint types, defect and cause codes, checkpoint library, delegations); 17 routes, 11 navigation entries, *Quality* tab on the inventory lot page |

### 12.2 Decisions taken during implementation

- **Policy storage.** §5.4 lists the policy as columns; it is stored as one validated `settings jsonb`
  per organization (`quality_policy.settings`) with `DEFAULT_POLICY_SETTINGS` filling missing keys.
  New settings need no migration; the API shape is the one in §5.4.
- **Plan resolution.** A plan matches when *every* assignment kind it has matches the context
  (an item assignment and a supplier assignment both have to match); lower priority wins, then
  plant-specific over global. `PLAN_NOT_FOUND_FOR_CONTEXT` when nothing matches; receipts without a
  plan mark the batch `plan_missing` instead of failing.
- **Acceptance number.** Ac counts defective *samples*; any failed critical checkpoint fails the
  inspection regardless of Ac; otherwise any conditional result makes the inspection conditional.
- **Result timing.** An inspection's `result` stays `pending` until it is submitted; the detail view
  lists the mandatory results still `missing`.
- **Decimal output.** Quantities and percentages are returned trimmed (`'100'`, `'50.0'` with one
  decimal for rates) rather than at column scale.

### 12.3 Test results (local, PostgreSQL in Docker)

| Suite | Result |
|---|---|
| quality — unit (`domain.test.ts`) | 17 / 17: rounding, numeric / boolean / categorical evaluation, outcome with Ac and critical override, sample sizes, plan validation, state machines, approval checks |
| quality — integration (`quality.int.test.ts`) | 9 / 9: schema drift; plan versioning (`CHECKPOINT_INVALID`, `PLAN_INVALID`, `SELF_APPROVAL`, v2 does not alter running v1, resolution, `PLAN_NOT_FOUND_FOR_CONTEXT`); scenario 1 receipt → inspection (idempotent) → pass → release approval with separation of duties → instruction → applied → in sync → diverged, lot quality summary; `plan_missing`; scenario 2 operation completed (idempotent) → failure → major NCR → defect → containment → investigation → root cause → rework with approval → CAPA → `VERIFIER_IS_OWNER` → verification → close; scenario 3 repeat defects → draft trend CAPA → `RCA_REQUIRED` / `ROOT_CAUSE_REQUIRED` → not effective (reopened) → effective; scenario 4 critical failure → hold → instruction rejected `LOT_RESERVED` → resend and retry job → rework approval → release refused; plant isolation, `PERMISSION_DENIED`, idempotency-key replay; dashboard KPIs |
| inventory | 33 / 33 (new: quality instructions applied / already applied / rejected, lot event supplier fields) |
| organization | 42 / 42 (roles list and separation-of-duties grants for the quality roles) |
| service-kit | 28 / 28 |
| e2e shared database | 4 / 4 (quality schema, migrations table, denied cross-schema access) |
| Typecheck (quality, inventory, organization, contracts, service-kit, web), ESLint, Prettier, web production build | clean |
| Browser smoke test (headless Chrome via playwright-core against the local services, dev auth, HMFM demo organization) | 10 / 10 steps, no console errors or failed API calls: dashboard; settings (default checkpoint types and codes, library, delegations); new plan → numeric checkpoint (LSL 10, USL 14) → item assignment → submit; self-approval refused, second member approves → v1 active; inventory receipt into *inspection* → incoming inspection created by the consumer (~1 s); readings entered in the results grid → saved → submit → *passed*; batch *accepted* → release approved by the second member → *released*, inventory applies the instruction → *in sync* (~3 s); defect reported and NCR raised from the inspection → review → *containment required* (major, default policy) and all NCR tabs; CAPA list and new-CAPA dialog, approvals (all) and request dialog, reports (switch report), defect detail; inventory lot page *Quality* tab |
| Browser test of the later UI parts (same set-up) | 7 / 7 steps, no console errors or failed API calls: inspection list filtered by item, lot and production order (only the chosen lot listed); live preview while typing (`12.5` → *pass · 12.5*, `15` → *fail · 15*, `abc` → *not a number*), Enter moves focus to the next input; inspection *Defects* tab lists the defect; *Report to maintenance* opens the breakdown form pre-filled from the defect, creates breakdown `BD-…` in maintenance and links it back (button then hidden, reference shown); checkpoint library page and menu entry; CSV download of the inspection-performance report (header + rows, CRLF); batch *Traceability* both ways for a production order (sugar and flour lots issued → biscuit lot received), with the flour lot showing *released*, 1 inspection, 1 open defect, 1 open NCR |

Found and fixed by the browser test:
- **Local Kafka could not take the quality topics.** Redpanda ran with `--memory 512M`, which at
  4 MiB per partition allows about 128 partitions; the existing services already used them, so the
  relay failed with `INVALID_PARTITIONS … hardware constraints` and no quality event left the outbox
  (inventory never received instructions). `docker-compose.yml` now starts Redpanda with
  `--memory 1G`. For an existing local broker, either recreate the container or run
  `rpk cluster config set topic_memory_per_partition 2097152`.
- The inspection page showed the "mandatory results still to record" hint only once the inspection
  was in progress, although results can already be recorded while it is planned; it now shows for
  both. The save button read "Save  result(s)" with nothing entered; it now reads "Save results".

### 12.4 Not yet covered / known limitations

- The browser tests are manual runs, not part of CI. *Report to maintenance* needs the machine to
  have reached the maintenance service (resources relay and maintenance consumers running);
  otherwise the breakdown form shows "Machine not found (not yet synchronised from resources?)".
- In the traceability tab the quality columns fill in a moment after the tree (second request);
  until then they show the inventory status and "–".
- More test data from the second browser run: machine category `QA-SMK`, machine `QA-MIX-1`,
  breakdowns `BD-000001…`, sugar lots `TRS-…` and biscuit lots `TRF-…` with issues and receipts
  against MO-2026-00001 (which also consumed flour lot `SMK-UBXKL`), flour lots `SMN-…` and their
  inspections and defects.
- The web app now depends on `decimal.js` (already used by the quality service) for the live preview.
- Test data left in the local HMFM organization: plans `QP-SMK-…`, lots `SMK-…` (receipts of
  RM-FLOUR into plant CMB-PLT), their inspections, defects and NCRs, default checkpoint types and
  codes, and a second member `qa.approver@example.test` (Quality Manager) used for four-eyes
  approvals. Postings are append-only; remove them only by resetting the local database.
- Batch decisions reach inventory asynchronously: screens refresh once more ~2.5 s after a
  decision; the instruction status on the lot shows `pending` until inventory answers.
- Evidence for checkpoint results is chosen from documents attached to the inspection (upload
  first under *Evidence*, then pick it in the results grid).
- M10 items (AQL tables and switching rules, SPC charts and Cp/Cpk, calibration register, supplier
  portal, notifications, costing export, offline tablet mode) remain open.
