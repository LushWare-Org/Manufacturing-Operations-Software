# Module J — Workflow & Approval Management: Plan, Design and Implementation Report

> Scope: one centralized, configurable workflow and approval engine for every operational module.
> Versioned workflow definitions (a validated graph of start, approval, review, condition, parallel
> split / join, automatic action, notification, wait, escalation, exception-handling and end nodes);
> a durable execution engine; approval requests, workflow instances, approval tasks, decisions and
> outcomes as separate records; sequential, parallel, threshold and unanimous approval; role, user
> and context-based routing; authority limits, separation of duties and delegation checked on the
> server when a decision is made; production change requests whose approved changes are executed
> by Production, not by Workflow; operational exceptions raised from other modules' events or by
> hand; SLA, reminder and escalation policies with business calendars; notifications delivered
> through the platform's existing notification inbox; full history. Built on Module A (Platform
> Core) and integrated with Modules B–I through events. No AI decisions: agents may create requests
> and exceptions, comment and recommend, but never decide an approval.
>
> Status: see Report 12 (§12) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Lifecycles and the workflow model
5. Report 5 — Database design
6. Report 6 — Service architecture and the workflow engine
7. Report 7 — API specification
8. Report 8 — Events and integrations
9. Report 9 — Authorization model, permission matrix and security
10. Report 10 — KPI definitions
11. Report 11 — Roadmap and testing strategy
12. Report 12 — Implementation and testing report
13. Report 13 — Phase 2b: module adoption, more automatic changes, role mapping, visual designer

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module J

| Area | What exists | Consequence for Module J |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling, no new technology |
| Architecture | **Microservices**, NestJS on Fastify, one schema per service. docs/09 §9.3 reserves **`workflow-service`** ("approval policies, approval requests / decisions, escalation timers, pending commands", topics `mom.workflow.approval.*`) and describes *Saga 4 — Approval for any command* | Module J is that **new service**: schema `workflow`, database `mom_workflow`, port **8111**, API base `/api/v1/workflow`. The nine logical services of the prompt (§6) are internal modules with their own tables (§6.1) |
| Service kit | Command bus (Zod → permission → idempotency → **approval gate seam (no-op)** → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS, reference projections, inbox consumers with DLQ, problem+json, forward-only migrations, schema drift check | Reused unchanged. Every state change is a command; the transition log is the status history; rejected commands (permission and authority denials) are audited by the bus. The `ApprovalGate` seam stays as it is: modules adopt the engine through the integration contract (§8.3), a later step can plug a gate client into it |
| Inter-service calls | **None.** Services publish events and keep projections; cross-service effects are instruction events answered by the owner | Workflow never calls another service. It **projects** plants, members (with role assignments) and production orders, consumes module events, and publishes outcomes and execution *instructions*; the owning module executes and reports back |
| Organization (A) | Tenants, plants (time zone), departments, members, roles and **plant-scoped role assignments**, permission catalog, documents (attachments), **per-user in-app notification inbox** (`/me/notifications`, bell in the shell). Member events carry role *ids* only; organization has no consumers | Missing dependency, built first (§1.3): a **member access feed** (`mom.organization.member.access_changed.v1`: user, name, email, status, role codes per plant) so Workflow can resolve "who holds role X at plant Y"; and a **notification consumer** so workflow notifications land in the existing inbox (no second notification system) |
| Production (B) | Orders: `UpdateProductionOrder` (quantity while draft, planned dates, priority, notes), lifecycle `ChangeOrderStatus` (incl. cancel); state topic `production_order.state` | **Production stays authoritative for orders.** Workflow owns change requests and their approval; on approval it publishes an *execution request*; production applies it through its own domain rules and publishes the result (built in this module, §1.3) |
| Procurement (H), Quality (G), Planning (I), Inventory (E), Maintenance (F) | Each has a working **local** approval mechanism (procurement: rule engine with thresholds and escalation; quality: approval requests; planning: single-level approval with SoD). They publish domain events (breakdowns, NCRs, failed inspections, rejected batches, planning exceptions, shortages, discrepancies, delivery delays) | Replacing four working approval engines in one step would be a large, risky structural change to modules that are not part of this section. Decision (§1.2): Workflow ships the **central engine plus a generic integration contract**; Production is integrated end to end now; the other modules' existing approvals keep working and move to the contract one by one (roadmap §11, phase 2b). Their events **are** consumed now to raise operational exceptions |
| Notifications | `organization.notification` rows, read through `/me/notifications` | Reused via the new consumer; Workflow keeps a delivery record per notification |
| Audit | `audit_record` per command (actor, payload, result, field changes), `state_transition_log` | Reused. A workflow-specific, append-only **activity timeline** is added because the prompt asks for one chronological history across requests, tasks, escalations and executions (§5) |
| Documents | `organization.document` (versioned, access-controlled) | Attachments are **document references** (`document_id` + label) on requests, decisions, exceptions and change requests. No second storage |
| Background jobs | Per-service `maintain.ts` loop | `workflow-maintenance`: durable job table (`FOR UPDATE SKIP LOCKED`) for due dates, reminders, escalations, wait nodes, instance recovery, delegation expiry |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, lazy routes; dependency-free SVG diagrams (`RoutingFlow`) | New "Workflow" navigation group; a form-and-diagram workflow designer with live validation |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| Nine logical services (§6) | One service per bounded context; a decision, the next stage's tasks and the request outcome must change in **one** transaction | **One deployable `workflow-service`** with internal modules owning separate tables (§6.1). Notifications are delivered by the existing organization inbox, not a new service |
| "Integrate with all operational modules" | Procurement, quality and planning already run their own approvals; rewriting them is outside this section | Generic, versioned **integration contract** (§8.3) + Production integrated now; others keep their local approvals until migrated (documented, not silently omitted) |
| User / employee / role records | Organization owns them | Not duplicated: `member_directory` and `member_role` are **projections** of the new access feed, never edited by Workflow |
| `workflow_nodes`, `workflow_transitions` | — | Normalized tables per **definition version** (drafts editable, published rows immutable via trigger) |
| `workflow_node_conditions`, `approval_rule_sets`, `approval_rules`, `approval_conditions`, `approval_thresholds`, `approval_hierarchy_rules`, `workflow_trigger_rules` | Rules must be versioned with the process they route, or old requests become irreproducible | Conditions live **on the version**: structured condition JSON on transitions and trigger conditions (validated by Zod, evaluated by a closed operator set; no scripting). Thresholds are conditions on `amount`; hierarchy is the order of approval nodes |
| `workflow_templates` | — | Templates are **code** (`domain/templates.ts`, one per prompt workflow A–G); "create from template" copies one into a new draft definition |
| `workflow_publication_history` | Transition log + audit | Not created; every publish / activate / deactivate is a command with transition log and audit |
| `workflow_execution_history`, `workflow_activity_logs`, `approval_status_history`, `exception_status_history`, `escalation_history`, `production_change_request_status_history`, `…_execution_logs`, `authorization_history`, `workflow_audit_logs`, `workflow_communication_logs` | Transition log + audit record | One append-only **`workflow_activity`** timeline (subject, type, actor, on-behalf-of, details) + platform transition log + audit |
| `workflow_execution_context` | — | `context jsonb` on the instance (the immutable facts the request was submitted with) |
| `workflow_execution_jobs`, `workflow_reminder_jobs`, `escalation_sla_records` | — | One durable **`workflow_job`** table (task due, reminder, escalation step, wait timer, exception SLA, instance retry) |
| `workflow_instance_errors`, `workflow_instance_cancellations` | — | `error` / `cancel_reason` columns on the instance + activity entries |
| `approval_workflows`, `approval_stages` | — | A stage is an **approval node instance** (`workflow_instance_node`, with its rule: mode, minimum approvals); tasks reference it |
| `approval_assignments`, `approval_reassignments`, `approval_delegations` (per task) | — | `approval_task` (assignee user or role + resolved candidates, `delegated_from`, `replaces_task_id`); delegate / reassign are **decision records** of their own type |
| `approval_request_items`, `production_change_request_items` | — | Not needed now: a request carries `context`; a change request carries current / proposed values per field (jsonb, validated per category) |
| `approval_authority_limits`, `approval_role_assignments`, `workflow_role_mappings`, `workflow_user_assignments`, `workflow_permission_requirements` | Roles and permissions belong to organization | `approval_authority_limit` (role or user, category, plant, amount, currency) + assignee specs and `required_permission` on approval nodes |
| `approval_separation_of_duties_rules`, `authorization_exceptions` | — | `sod_rule` (configurable per tenant, optionally overridable with permission + reason; overrides recorded as activity) |
| `authorization_delegations` | — | `delegation` (period, category, plant, maximum amount; revocable) |
| `exception_categories`, `exception_types` | — | One `exception_type` table (category = module, defaults, escalation policy) |
| `exception_comments`, `exception_investigations`, `exception_root_causes`, `exception_resolution_records` | — | `exception_note` (comment / investigation / root cause / resolution, append-only) + root cause and resolution columns on the exception |
| `exception_relationships` | — | `exception_link` (typed: approval request, change request, exception, module record) |
| `escalation_rules`, `escalation_recipients`, `escalation_actions` | — | `escalation_policy` + `escalation_policy_level` (recipient, action); triggered escalations in `escalation` |
| `workflow_notifications`, `…_templates`, `…_deliveries` | Organization inbox | `workflow_notification` (delivery record); templates are code (title / body per notification type) |
| `workflow_event_outbox`, `workflow_integration_logs` | Platform outbox / inbox / DLQ | Reused |
| `workflow_external_references`, `workflow_document_references` | — | Typed source columns (`source_module`, `source_type`, `source_id`, `source_reference`) + document reference arrays. No unvalidated polymorphic foreign keys: module, type and allowed actions are checked against a registry (§8.3) |
| `organization_id`, facility | `tenant_id`, `site_id` (plant) | Project convention |
| Departments | Organization departments (projected id only) | `department_id` (optional) on requests and exceptions |

### 1.3 Missing dependencies built first (additive changes in other services)

| Service | Change | Why |
|---|---|---|
| organization | `Member.accessChanged` event `mom.organization.member.access_changed.v1` (user id, name, email, status, every role assignment with role code / name / plant), recorded wherever a membership or its roles change (create organization, provisioning, invitation accepted, roles set, suspended / reactivated, removed) | Approver resolution by role and plant without duplicating users or roles |
| organization | New consumer process `organization-consumers` (`organization.workflow-notifications`): `mom.workflow.notification.requested.v1` → `organization.notification` | Workflow notifications appear in the existing bell / inbox |
| organization | Migration `0011_workflow_permissions`, role *Workflow Administrator*, grants; `SYSTEM_ROLES` | Permissions (§9) |
| production | Consumer `production.workflow`: `mom.workflow.production_change.execution_requested.v1` → applies quantity / dates / priority through `ProductionOrder.update`, cancellation through the order lifecycle; publishes `mom.production.production_order.change_executed.v1` or `…change_execution_failed.v1` | Approval and execution are separate; production stays authoritative |
| service-kit | Role template `workflow_administrator`; `plant_manager` and module manager templates get `workflow.task.decide` | Dev auth / tests |
| infra | Postgres init, Supabase bootstrap, Kong route, Vite proxy, compose (workflow + organization consumers), CI image, ESLint boundaries, README | Same as every service |

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities (prompt §3)

| # | Capability | How |
|---|---|---|
| 3.1 | Workflow definition and configuration | Definitions (code, name, category, trigger, subject type, plant filter) with **versions**: draft → published → retired. A draft holds nodes and transitions; *validate* reports every problem; *simulate* runs the graph against sample facts without writing anything; *publish* freezes it and makes it current; activate / deactivate the definition. Templates A–G |
| 3.2 | Centralized approvals | Approval request (what is asked) → workflow instance (how it is processed) → approval tasks (who must act) → decisions (what each person did) → outcome (the authoritative result). Sequential, parallel (any / all / minimum N), unanimous; delegate, reassign, withdraw, cancel, comment, request information, attachments, due dates, reminders, history, bulk approval only where the stage allows it |
| 3.3 | Production approvals | Template *Production order approval* (A) + change requests (3.7). Order release approval by Production adopting the contract: roadmap |
| 3.4 | Purchase approvals | Template *Purchase approval* (B): department → procurement, finance above a configurable amount, executive above a second amount; authority limits by category `procurement`. Requests created through the API / contract; procurement keeps its local engine until migrated |
| 3.5 | Maintenance approvals | Template *Maintenance approval* (C) incl. operations manager when production impact is high; **emergency authorization**: a request with `emergency: true` can follow an `emergency` branch (single approver, shorter SLA) and gets a *post-review* stage; never blocked by an unavailable chain (escalation to the emergency role) |
| 3.6 | Quality approvals | Template *Quality deviation / disposition* (D): parallel quality + production review, plant manager above a severity. Workflow records the authorization; Quality decides compliance |
| 3.7 | Production change requests | Numbered change requests with current vs proposed values, reason, impacts (production, material, capacity, cost, quality), risk, attachments; impact assessment from projections; approval workflow; **execution by Production**; execution confirmation; close |
| 3.8 | Exception management | Exceptions raised automatically from module events (deduplicated) or by hand; types with default severity, priority, owner role and escalation policy; assignment, acknowledgement, investigation notes, root cause, corrective actions, resolution, closure, reopening, links to approval and change requests |
| 3.9 | Escalation | Policies with response SLA, reminder interval, escalation interval, levels (recipient role / user, action notify / add approver / reassign), maximum attempts, business calendar (working days, hours, holidays, plant time zone). **Never approves**; optional *expire on final level* |
| 3.10 | Authorization | Permissions + plant scope (platform RBAC), assignee checks, authority limits, separation of duties, delegation, agent restrictions — all evaluated server-side at decision time |

### 2.2 Actors

| Actor | Typical role | Main actions |
|---|---|---|
| Requester | any employee / module integration / agent | Create, submit, withdraw requests and change requests; raise exceptions; answer information requests |
| Approver | department / production / procurement / maintenance / quality / finance / operations manager, supervisor | Decide tasks in the inbox; delegate; comment |
| Workflow administrator | new system role *Workflow Administrator* | Definitions, versions, templates, rules, authority limits, SoD rules, escalation policies, exception types; reassign tasks; cancel instances; retry failed instances |
| Exception owner | supervisors, managers | Acknowledge, investigate, add corrective actions, resolve, close |
| Production (service) | — | Executes approved change requests, reports the result |
| Agent (future) | `principal.kind = agent` | Create requests / exceptions / change requests, comment, add **recommendations**. Cannot approve, reject, return, delegate or reassign |

### 2.3 Business rules (summary)

1. Request, instance, task, decision and outcome are separate records; a request's outcome is set only by the engine (end node / rejection), never written directly.
2. A published version is immutable; instances keep the version they started with (§4.4).
3. An approval decision is accepted only when **all** hold at the moment of the decision: the principal is authenticated, holds `workflow.task.decide` in the request's plant, the task is open and assigned to them (user, role pool, or an active delegation of an assignee), the node's `required_permission` (if any) is held, separation-of-duties rules pass, the authority limit covers the amount (approve only), and the principal is not an agent.
4. One final decision per task (unique index + row lock + version check); the same transition cannot run twice (unique active node per instance + guarded updates).
5. Escalation never approves. Overdue tasks are reminded, escalated (notify / add approver / reassign) and, only when the policy says so, the request expires.
6. Returning for revision suspends the instance; resubmission restarts it from the start node (new round, previous tasks kept as history).
7. Approval ≠ execution: approved requests whose source needs execution get `execution_status = pending` until the owning module (or an authorized user) confirms `executed` or `failed`.
8. Emergency requests may run on an emergency path and get a mandatory post-review; the emergency authorization is recorded.
9. Delegation never widens authority: the delegate acts with the delegator's limits, capped by the delegation's maximum amount; a delegate cannot approve their own request.
10. Exceptions are deduplicated per source (`dedupe_key`); a closed exception reopens only by command (with reason).

### 2.4 Edge cases handled

| Case | Behaviour |
|---|---|
| No candidate holds the role | Task stays open on the role; stage marked *unassigned*; immediate escalation to the policy's first level (or workflow administrators); activity entry |
| Only candidate is the requester (SoD) | Same as above (requester excluded from the pool) |
| Delegate is also a direct candidate | Acts as themselves (no on-behalf-of) |
| Two approvers decide the same task concurrently | Second gets `TASK_ALREADY_DECIDED` / version conflict |
| Parallel *any* stage: first approval completes the stage | Remaining tasks are cancelled (`stage_completed`) |
| Threshold stage can no longer reach N | Stage outcome `rejected` (rejection policy) |
| Definition deactivated while instances run | Running instances continue; new requests cannot use it |
| New version published while instances run | Running instances stay on their version (test 21) |
| Module executes an approved change and fails | Change request `execution_failed` with the module's reason; can be retried or closed (test 14) |
| Duplicate module event | Inbox dedupes; additionally `source_request_key` / `dedupe_key` uniqueness |
| Worker dies mid-job | Job lock expires (`locked_until`), next worker retries; jobs are idempotent per target state |
| Notification delivery fails | Delivery record stays `requested`; outbox retries; the organization consumer DLQs poison messages; workflow state is unaffected (test 22) |

---

## 3. Report 3 — Module structure and navigation

Navigation group **Workflow** (each entry shown when the user holds its permission somewhere):

| Route | Page | Permission |
|---|---|---|
| `/workflow` | Overview dashboard (pending, overdue, escalated, outcomes, exceptions, turnaround) with plant / module / category filters | `workflow.report.read` or `workflow.request.read` |
| `/workflow/tasks` | **My approval tasks** (unified inbox): request summary, source record, facts, attachments, previous decisions, actions | `workflow.task.decide` |
| `/workflow/requests`, `/workflow/requests/$id` | Approval requests list and detail (stages, tasks, decisions, timeline, execution) + "new request" | `workflow.request.read` |
| `/workflow/definitions`, `/workflow/definitions/$id` | Definitions, versions, **designer** (nodes, transitions, conditions, assignees, escalation) with live diagram, validation warnings, simulation, publication | `workflow.definition.read` |
| `/workflow/changes`, `/workflow/changes/$id` | Production change requests: current vs proposed, impact, risk, approval timeline, execution | `workflow.change.read` |
| `/workflow/exceptions`, `/workflow/exceptions/$id` | Exceptions dashboard / list / detail (assignment, notes, root cause, corrective actions, escalations, links) | `workflow.exception.read` |
| `/workflow/escalations` | Active and past escalations; acknowledge / resolve | `workflow.escalation.read` |
| `/workflow/rules` | Authority limits, separation-of-duties rules | `workflow.rule.read` |
| `/workflow/delegations` | My delegations (+ all, for administrators) | `workflow.delegation.manage` |
| `/workflow/history` | Workflow activity timeline (filterable) | `workflow.audit.read` |
| `/workflow/reports` | KPIs (§10) | `workflow.report.read` |
| `/workflow/settings` | Escalation policies, exception types | `workflow.config.manage` |

---

## 4. Report 4 — Lifecycles and the workflow model

### 4.1 Definition and version

```
definition:  active ⇄ inactive              (current_version_id = the published version in use)
version:     draft ──publish──► published ──(next publish)──► retired
                └──discard──► (deleted; drafts only)
```

Publishing validates the graph (§6.3). A definition has at most one draft and at most one
published version; publishing a draft retires the previous published version (instances keep it).

### 4.2 Approval request

```
draft ─submit─► submitted ─(engine)─► in_progress ⇄ escalated
  ▲                                        │
  └──── resubmit ◄── returned ◄─ return ───┤
                                           ├─► approved ─► execution: pending → executed | failed
                                           ├─► rejected
                                           └─► expired (policy)
draft | submitted | in_progress | escalated | returned ─► withdrawn (requester) | cancelled (admin / source)
```

`pending` (prompt) = submitted and waiting for the engine (milliseconds with synchronous
execution; visible when a wait node is first). Statuses are stored as listed in the prompt:
`draft, submitted, pending, in_progress, approved, rejected, returned, escalated, cancelled,
withdrawn, expired`.

### 4.3 Workflow instance, stage and task

```
instance: running ─► waiting (wait node / returned) ─► running ─► completed | cancelled | failed
stage (approval node instance): active ─► completed (outcome approved | rejected | returned) | cancelled
task: waiting (sequential, not yet its turn) ─► pending ─► completed (approve | reject | return | abstain)
                                                   ├─► delegated (replaced by a task for the delegate)
                                                   ├─► reassigned (replaced)
                                                   ├─► cancelled (stage completed / request withdrawn)
                                                   └─► expired
```

Stage rules (`mode`): `sequential` (assignees in order, each must approve), `all` (parallel,
unanimous), `any` (parallel, first approval), `threshold` (parallel, `min_approvals`).
Rejection: in `sequential` / `all` any reject rejects the stage; in `any` / `threshold` the stage is
rejected when the minimum can no longer be reached. Return: any return returns the stage (and the
request). Abstain counts as neither (allowed only when the node has `allow_abstain`).

### 4.4 Versioning rule

Instances store `version_id`; nodes and transitions of a published version cannot change
(database trigger refuses UPDATE / DELETE of rows whose version is not `draft`). A controlled
migration of running instances is not implemented (documented limitation); cancel and resubmit is
the supported path.

### 4.5 Exception

```
detected ─► open ─► acknowledged ─► under_investigation ─► action_required ─► resolved ─► closed
                         │                    │                  │               │
                         └──────── pending_approval ◄────────────┘           reopen ─► reopened ─► (as open)
any open state ─► escalated (flag + status while an escalation is active) ; open states ─► cancelled
```

Automatic exceptions start `detected` and become `open` when assigned (owner role / user from the
type). Manual ones start `open`.

### 4.6 Production change request

```
draft ─submit─► under_review ─► approved ─(automatic)─► executing ─► executed ─► closed
  ▲                  │             └─(manual)── record execution ──┘     └─► execution_failed ─► (retry | close)
  └── returned ◄─────┤
                     └─► rejected ;  draft | under_review | returned ─► cancelled
```

### 4.7 Escalation

```
active ─► acknowledged ─► resolved ; active ─► cancelled (target decided / resolved)
```

### 4.8 Workflows A–G (prompt §9) as templates

| | Template code | Graph |
|---|---|---|
| A | `PRODUCTION_ORDER_APPROVAL` | start → approval *Production manager* (role `production_manager`… configurable) → condition `amount > 50 000 OR context.risk = high` → approval *Operations manager* → end approved |
| B | `PURCHASE_APPROVAL` | start → approval *Department manager* → approval *Procurement* (authority `procurement`) → condition `amount ≥ 10 000` → approval *Finance* → condition `amount ≥ 100 000` → approval *Executive* → end |
| C | `MAINTENANCE_APPROVAL` | start → condition `context.emergency = true` → (emergency approval, 1 h SLA) → end; else approval *Maintenance manager* → condition `context.production_impact in (high, critical)` → approval *Operations manager* → end |
| D | `QUALITY_DISPOSITION` | start → parallel split → approval *Quality* ∥ review *Production* → join → condition `context.severity = critical` → approval *Plant manager* → end |
| E | `PRODUCTION_CHANGE` | start → approval *Production manager* → condition `context.risk in (high, critical)` → approval *Operations manager* → end |
| F | `EXCEPTION_ESCALATION` | an escalation policy + exception type defaults (no approval graph) |
| G | delegation | a delegation, applied by every template |

Role codes in templates are editable assignee specs, not code constants (§9.2).

---

## 5. Report 5 — Database design

Schema `workflow`. UUID v7 keys, `tenant_id` on every row with tenant RLS; plant-owned rows also
restrictive plant RLS. Audit columns (`version, created_at, updated_at, created_by, updated_by`)
on mutable rows; append-only tables are granted SELECT / INSERT only.

### 5.1 ERD (core)

```mermaid
erDiagram
  workflow_definition ||--o{ workflow_definition_version : has
  workflow_definition_version ||--o{ workflow_node : contains
  workflow_definition_version ||--o{ workflow_transition : contains
  approval_request }o--|| workflow_definition_version : "runs on"
  approval_request ||--o| workflow_instance : "processed by"
  workflow_instance ||--o{ workflow_instance_node : "stages / steps"
  workflow_instance_node ||--o{ approval_task : "assigns"
  approval_task ||--o{ approval_decision : "decided by"
  approval_request ||--o{ approval_comment : has
  approval_request ||--o{ escalation : "may escalate"
  approval_task ||--o{ escalation : "may escalate"
  escalation }o--|| escalation_policy : "follows"
  escalation_policy ||--o{ escalation_policy_level : has
  operational_exception }o--|| exception_type : "typed by"
  operational_exception ||--o{ exception_note : has
  operational_exception ||--o{ exception_action : "corrective actions"
  operational_exception ||--o{ exception_link : "related to"
  production_change_request ||--o| approval_request : "approved through"
  production_change_request }o--|| production_order_ref : "changes"
  delegation }o--|| member_directory : "delegator / delegate"
  member_directory ||--o{ member_role : holds
  workflow_job }o--|| approval_task : "timers"
  workflow_activity }o--|| approval_request : "timeline"
```

### 5.2 Table catalogue

| Group | Table | Purpose | Lifecycle / retention |
|---|---|---|---|
| Projections | `site_ref` | Plants (time zone for calendars) | Replaced by state topic |
| | `member_directory` | Members: user id, name, email, status | Replaced by access feed |
| | `member_role` | Role assignments (role code / name, plant or org-wide) | Replaced per member |
| | `production_order_ref` | Orders: number, plant, status, quantity, dates | Replaced by state topic |
| Definitions | `workflow_definition` | Code, name, category, trigger, subject type, plant filter, active, current version | Kept; deactivated, never deleted |
| | `workflow_definition_version` | Version no., status draft / published / retired, settings, trigger conditions, validation, change note, published by / at | Kept forever (instances reference) |
| | `workflow_node` | Node key, type, name, config (validated per type) | Immutable after publish |
| | `workflow_transition` | From / to node, `on` outcome, condition, priority | Immutable after publish |
| Authority | `approval_authority_limit` | Role or user, category, plant, max amount, currency, validity | Versioned rows; deactivate |
| | `sod_rule` | Rule type, category, overridable, active | Config |
| | `delegation` | Delegator, delegate, period, category, plant, max amount, status | Kept (audit) |
| Runtime | `approval_request` | The ask: number, source, requester, facts, amount, attachments, status, outcome, execution | Kept forever |
| | `workflow_instance` | Version, status, round, context, error | Kept |
| | `workflow_instance_node` | Node activations: stage rule, counters, outcome | Kept |
| | `approval_task` | Assignment: user / role, candidates, delegated from, due, status, decision | Kept |
| | `approval_decision` | Append-only decisions incl. delegate / reassign / request-information, authority basis, on-behalf-of | **Append-only** |
| | `approval_comment` | Comments, information requests / answers, agent recommendations | **Append-only** |
| | `workflow_job` | Durable timers (due, reminder, escalation, wait, exception SLA, retry) | Done jobs purged after 90 days (job) |
| | `workflow_activity` | Unified chronological timeline | **Append-only** |
| Exceptions | `exception_type` | Code, category, defaults, escalation policy | Config |
| | `operational_exception` | Number, type, severity, priority, status, source, owner, due, root cause, resolution | Kept |
| | `exception_note` | Comments, investigation, root cause, resolution notes | **Append-only** |
| | `exception_action` | Corrective actions | Kept |
| | `exception_link` | Related approval / change requests, exceptions, module records | Kept |
| Escalation | `escalation_policy`, `escalation_policy_level` | SLA, reminder, interval, levels, calendar | Config |
| | `escalation` | Triggered escalation: target, level, recipients, status | Kept |
| Changes | `production_change_request` | Number, order, category, current / proposed values, impacts, risk, status, approval request, execution | Kept |
| Notifications | `workflow_notification` | Requested notifications (recipient, type, subject) | Purged after 180 days |
| Utility | `number_sequence` | Per-tenant numbering (AR-, EX-, PCR-, ESC-) | — |

### 5.3 Key tables (columns abbreviated; full DDL in `services/workflow/src/migrations/0001-initial.ts`)

**workflow_definition** — `id, tenant_id, code (uq per tenant, ^[A-Z][A-Z0-9_]{1,49}$), name, description, category (production | procurement | maintenance | quality | production_change | exception | general), trigger_type (manual | api | event), subject_type, site_id (null = all plants), status (active | inactive), current_version_id, template_code`, audit.

**workflow_definition_version** — `id, tenant_id, definition_id (FK), version_no (uq per definition), status (draft | published | retired), trigger_conditions jsonb, settings jsonb (default_due_hours, escalation_policy_code, allow_bulk, require_execution), validation jsonb, change_note, published_at, published_by`, audit. Partial unique: one draft and one published per definition. CHECK `status <> 'published' OR published_at IS NOT NULL`.

**workflow_node** — `id, tenant_id, version_id (FK cascade for drafts), node_key (uq per version, ^[a-z][a-z0-9_]{0,39}$), node_type (start | end | approval | review | condition | parallel_split | parallel_join | action | notification | wait | escalation | exception), name, config jsonb, position jsonb`. Trigger `workflow.forbid_published_change` refuses UPDATE / DELETE when the version is not a draft.

**workflow_transition** — `id, tenant_id, version_id, from_key, to_key, on_outcome (null | approved | rejected | returned | default), condition jsonb, priority`. FK (version_id, from_key) and (version_id, to_key) → workflow_node (version_id, node_key).

**approval_request** — `id, tenant_id, site_id, request_number (uq), title, description, category, request_type, priority (low | normal | high | urgent), source_module, source_type, source_id, source_reference, source_request_key (uq per tenant + module when not null), requester_id, requester_kind (user | agent | integration | system), on_behalf_of, department_id, amount numeric(18,4), currency char(3), context jsonb, attachments jsonb, emergency bool, definition_id, version_id, instance_id, status, outcome (approved | rejected | cancelled | withdrawn | expired), outcome_at, outcome_reason, submitted_at, due_at, escalation_level, execution_required, execution_status (not_required | pending | executed | failed), execution_reference, execution_details, executed_at`, audit. CHECKs on status / outcome consistency (`outcome IS NULL` while open).

**workflow_instance** — `id, tenant_id, site_id, request_id (uq), definition_id, version_id, status (running | waiting | completed | cancelled | failed), round, context jsonb, started_at, completed_at, error jsonb, retry_count`, audit.

**workflow_instance_node** — `id, tenant_id, site_id, instance_id, round, node_key, node_type, name, status (active | completed | cancelled | failed), outcome, mode, min_approvals, approvals, rejections, branch_arrivals, entered_at, completed_at, due_at`. Partial unique `(instance_id, node_key) WHERE status = 'active'` — a node cannot be activated twice concurrently.

**approval_task** — `id, tenant_id, site_id, request_id, instance_id, instance_node_id, stage_name, sequence, assignee_type (user | role), assignee_user_id, assignee_role_code, candidate_user_ids uuid[], delegated_from_user_id, delegation_id, replaces_task_id, required_permission, allow_abstain, allow_bulk, authority_category, status (waiting | pending | completed | delegated | reassigned | cancelled | expired), decision (approve | reject | return | abstain), decided_by, decided_at, due_at, reminders_sent, escalation_level`, audit. CHECK user / role exclusivity.

**approval_decision** — `id, tenant_id, site_id, request_id, task_id, instance_id, version_id, decision_type (approve | reject | return | request_information | delegate | reassign | abstain), decided_by, actor_kind, on_behalf_of, delegation_id, target_user_id, comment, reason, attachments jsonb, authority jsonb, sod_override jsonb, decided_at`. Partial unique `(task_id) WHERE decision_type IN ('approve','reject','return','abstain')`.

**approval_authority_limit** — `id, tenant_id, site_id null, role_code | user_id (exactly one), category, max_amount, currency, valid_from, valid_to, status`, audit.

**sod_rule** — `id, tenant_id, rule_type (requester_cannot_approve | approver_once_per_request | creator_cannot_approve | delegate_cannot_approve_own), category null, overridable, active`, audit; unique (tenant, rule_type, category).

**delegation** — `id, tenant_id, delegator_id, delegate_id, category null, site_id null, starts_at, ends_at, max_amount, reason, status (active | revoked)`, audit; CHECK delegator ≠ delegate, ends > starts.

**operational_exception** — `id, tenant_id, site_id, exception_number, type_code, category, title, description, severity (critical | high | medium | low), priority (urgent | high | normal | low), status, source_module, source_event_type, source_event_id, source_type, source_id, source_reference, dedupe_key (uq when not null), owner_user_id, owner_role_code, department_id, detected_at, acknowledged_at, due_at, response_due_at, resolved_at, closed_at, root_cause_category, root_cause, resolution, escalation_level, reopen_count`, audit.

**escalation_policy / _level** — `code (uq), name, applies_to (approval | exception), response_minutes, reminder_minutes, escalation_minutes, max_levels, expire_on_final, use_business_hours, calendar jsonb (days, start, end, holidays)`; level: `level, recipient_type (role | user | requester_manager_role), role_code, user_id, action (notify | add_approver | reassign)`.

**escalation** — `id, tenant_id, site_id, escalation_number, policy_id, target_kind (approval_task | exception), target_id, request_id, exception_id, level, status, reason, recipient_user_ids, recipient_role_code, action, triggered_at, acknowledged_by / at, resolved_at`.

**production_change_request** — `id, tenant_id, site_id, change_number, production_order_id, order_number, change_category (quantity | schedule | priority | dates | routing | machine | workforce | material_substitution | bom | method | operation_sequence | cancellation | other), title, description, reason, current_values jsonb, proposed_values jsonb, impact jsonb, business_impact, risk (low | medium | high | critical), attachments, status, approval_request_id, execution_mode (automatic | manual), execution_status (not_started | requested | executed | failed), execution_requested_at, executed_at, execution_result jsonb, requested_by`, audit.

**workflow_job** — `id, tenant_id, job_type (task_due | task_reminder | escalate | wait_timer | exception_sla | instance_retry | delegation_expiry), target_id, run_at, status (pending | done | cancelled | failed), attempts, locked_until, last_error, payload jsonb, dedupe_key (uq)`. Index `(status, run_at)`.

**workflow_activity** — `id, tenant_id, site_id, subject_kind (request | instance | task | exception | change_request | escalation | definition | delegation), subject_id, request_id, activity_type, actor_id, actor_kind, on_behalf_of, summary, details jsonb, occurred_at`. Index `(tenant_id, request_id, occurred_at)`, `(subject_id, occurred_at)`.

### 5.4 Integrity, indexing and retention

- Tenant isolation everywhere; plant RLS on requests, instances, nodes, tasks, decisions, comments, exceptions (+ notes, actions, links), escalations, change requests, activity.
- Published workflow structure protected by a trigger; decisions, comments, exception notes and the activity timeline are append-only by grant (the app role has no UPDATE / DELETE).
- Concurrency: row locks (`FOR UPDATE`) on task and instance when deciding; version checks (If-Match); partial unique indexes on active node and final decision; job claiming with `SKIP LOCKED`.
- Indexes: open tasks by assignee (`assignee_user_id, status`), role tasks (`assignee_role_code, status`), GIN on `candidate_user_ids`; requests by status / plant / source; exceptions by status / plant / dedupe key; jobs by `(status, run_at)`.
- Migration strategy: forward-only TS migration `0001_initial`; additive later migrations.

### 5.5 Sample data

Seeded per tenant on first use (idempotent, by command `EnsureDefaults`): SoD rules
`requester_cannot_approve` (on) and `delegate_cannot_approve_own` (on); escalation policies
`STANDARD_APPROVAL` (24 h response, reminder after 8 h, escalate every 24 h, 3 levels,
business hours Mon–Fri 08–17) and `CRITICAL_EXCEPTION` (1 h, 24×7); exception types for every
consumed event (§8.2). Example definition (template B, published):

```json
{ "code": "PURCHASE_APPROVAL", "category": "procurement", "nodes": [
  { "key": "start", "type": "start" },
  { "key": "dept", "type": "approval", "name": "Department manager",
    "config": { "mode": "any", "assignees": [{ "type": "role", "role_code": "department_manager", "scope": "site" }],
                "due_hours": 24, "escalation_policy": "STANDARD_APPROVAL" } },
  { "key": "proc", "type": "approval", "name": "Procurement",
    "config": { "mode": "any", "assignees": [{ "type": "role", "role_code": "procurement_manager" }],
                "authority_category": "procurement" } },
  { "key": "big", "type": "condition" },
  { "key": "finance", "type": "approval", "name": "Finance",
    "config": { "mode": "any", "assignees": [{ "type": "role", "role_code": "finance_manager" }] } },
  { "key": "approved", "type": "end", "config": { "outcome": "approved" } },
  { "key": "rejected", "type": "end", "config": { "outcome": "rejected" } } ],
  "transitions": [
  { "from": "start", "to": "dept" },
  { "from": "dept", "to": "proc", "on": "approved" }, { "from": "dept", "to": "rejected", "on": "rejected" },
  { "from": "proc", "to": "big", "on": "approved" }, { "from": "proc", "to": "rejected", "on": "rejected" },
  { "from": "big", "to": "finance", "condition": { "field": "amount", "op": "gte", "value": 10000 }, "priority": 1 },
  { "from": "big", "to": "approved", "on": "default" },
  { "from": "finance", "to": "approved", "on": "approved" }, { "from": "finance", "to": "rejected", "on": "rejected" } ] }
```

Example execution (amount 25 000): request AR-000007 `in_progress` → task 1 (role
department_manager, candidates [u1, u2]) approved by u2 → task 2 (procurement_manager, authority
checked: limit 50 000) approved → condition `amount ≥ 10 000` true → task 3 (finance) approved →
end `approved` → `mom.workflow.approval_request.approved.v1` → procurement executes →
`POST /approval-requests/{id}/execution {status: executed}` → `execution_status = executed`.

---

## 6. Report 6 — Service architecture and the workflow engine

### 6.1 Internal modules (prompt §6 → files in `services/workflow/src`)

| Logical service | Files | Tables |
|---|---|---|
| 6.1 Definition | `application/definitions.ts`, `domain/graph.ts`, `domain/templates.ts` | definition, version, node, transition |
| 6.2 Execution engine | `application/engine.ts`, `domain/conditions.ts`, `domain/stage.ts` | instance, instance_node, job |
| 6.3 Approval management | `application/approvals.ts`, `application/tasks.ts` | request, task, decision, comment |
| 6.4 Rules & authorization | `application/authority.ts`, `application/directory.ts`, `application/delegations.ts`, `domain/authority.ts` | authority_limit, sod_rule, delegation, member projections |
| 6.5 Exceptions | `application/exceptions.ts`, `application/exception-sources.ts` | exception_* |
| 6.6 Escalation | `application/escalations.ts`, `domain/calendar.ts`, `application/maintenance.ts` | escalation_*, job |
| 6.7 Production change requests | `application/changes.ts` | production_change_request, order projection |
| 6.8 Notifications | `application/notifications.ts` | workflow_notification (+ organization inbox) |
| 6.9 Integration & events | `consumers.ts`, `application/integration.ts`, `application/events.ts` | platform outbox / inbox |

### 6.2 Definition model

A version is a directed graph. Node configs are discriminated by type and validated by Zod:

| Node | Config | Outgoing |
|---|---|---|
| start | — | exactly 1 |
| end | `outcome`: approved / rejected / cancelled / completed | none |
| approval / review | `mode`, `min_approvals`, `assignees[]`, `required_permission`, `authority_category`, `due_hours`, `escalation_policy`, `allow_abstain`, `allow_bulk`, `allow_delegate` | `on: approved` (required), `rejected`, `returned` (optional; default rejection → request rejected, return → request returned) |
| condition | — | ≥ 1 conditional + exactly 1 `default` |
| parallel_split | — | ≥ 2 |
| parallel_join | — | exactly 1; waits for all incoming |
| action | `action`: `set_priority` / `require_execution` / `emit_signal` (registry) + params | exactly 1 |
| notification | `recipients[]` (role / user / requester), `message` | exactly 1 |
| wait | `minutes` | exactly 1 |
| escalation | `role_code`, `message` | exactly 1 |
| exception | `type_code`, `severity`, `title` | exactly 1 |

Assignee specs: `{type:'user', user_id}`, `{type:'role', role_code, scope:'site'|'organization'}`,
`{type:'context_user', field}` (e.g. the requisition's department manager passed in the facts),
`{type:'requester'}` (review / acknowledgement only).

**Conditions** (no scripting): `{all:[…]}`, `{any:[…]}`, `{not:…}`, or a comparison
`{field, op, value}` with `op ∈ eq, neq, gt, gte, lt, lte, in, not_in, exists, contains`. Fields:
`amount, currency, priority, category, request_type, emergency, site_id, source_module,
department_id, context.<path>`. Numbers compare numerically (amount strings are decimals).

### 6.3 Validation (publish is refused while any *error* remains)

Errors: missing / multiple start; no end; unknown node in a transition; unreachable node; a node
that cannot reach an end; approval node without assignees or without an `approved` transition;
condition without default; split with < 2 branches; join with < 2 incoming; a condition node
between a split and its join; cycles that do not pass through an approval / wait node (no
controlled exit); invalid config per type; unknown role codes are **warnings** (roles may be
created later), unknown escalation policy codes are errors.

### 6.4 Execution

`advance(env, instance)` runs inside the caller's transaction (a decision command, a consumer,
or a job), so a decision, the next stage's tasks, the request outcome, outbox events and
activity commit atomically — the engine state is in PostgreSQL and survives restarts.

1. **Start**: request submitted → instance created (round 1) → start node completed → follow.
2. **Follow transitions** from a completed node with outcome *o*: approval → the transition with
   `on = o`; condition → first condition true by priority else default; split → all; others → the
   single transition. Max 200 steps per advance (loop guard).
3. **Activate node**: approval / review → resolve assignees (directory projection, excluding the
   requester under SoD; adding active delegates as candidates) → create tasks (sequential: first
   `pending`, others `waiting`) → schedule due / reminder jobs → notify; wait → job; join →
   increment arrivals and complete when all incoming arrived; action / notification / escalation /
   exception → execute and complete immediately; end → set the request outcome, cancel open
   tasks and jobs, complete the instance, publish outcome events.
4. **Decision** completes a task and re-evaluates its stage (`domain/stage.ts`); a completed stage
   follows its transitions.
5. **Failure**: an error inside a job / consumer advance marks the instance `failed` with the
   error (separate transaction), schedules `instance_retry` with backoff (3 attempts), and raises an
   operational exception of type `WORKFLOW_FAILURE`. `POST /workflow-instances/{id}/retry` re-runs.

### 6.5 Calendars and SLA

`domain/calendar.ts`: add working minutes to an instant in a plant time zone given working days,
start / end time and holidays (`Intl` based, no dependency). Policies without business hours use
wall-clock minutes. Due dates are stored as instants.

---

## 7. Report 7 — API specification

Base `/api/v1/workflow`. Commands need `Idempotency-Key`; updates and lifecycle actions accept
`If-Match`. Lists are cursor-paged (`?cursor=&limit=`), filterable as listed. Errors are RFC 9457
problem documents with stable codes (e.g. `TASK_NOT_ASSIGNED`, `AUTHORITY_LIMIT_EXCEEDED`,
`SOD_VIOLATION`, `AGENT_CANNOT_DECIDE`, `TASK_ALREADY_DECIDED`, `DEFINITION_INVALID`,
`NO_ACTIVE_DEFINITION`, `INVALID_STATE_TRANSITION`).

| Group | Endpoints |
|---|---|
| Definitions | `GET /definitions?category=&status=&q=` · `POST /definitions` · `POST /definitions/from-template` · `GET /templates` · `GET /definitions/{id}` · `PATCH /definitions/{id}` · `POST /definitions/{id}/activate` · `…/deactivate` · `GET /definitions/{id}/versions` · `POST /definitions/{id}/versions` (new draft from current) · `GET /versions/{id}` · `PUT /versions/{id}/graph` · `POST /versions/{id}/validate` · `POST /versions/{id}/simulate` · `POST /versions/{id}/publish` · `POST /versions/{id}/discard` |
| Instances | `GET /instances?status=&definition_id=` · `GET /instances/{id}` · `GET /instances/{id}/history` · `POST /instances/{id}/cancel` · `POST /instances/{id}/retry` |
| Requests | `POST /approval-requests` (draft or `submit: true`) · `GET /approval-requests?status=&site_id=&category=&source_module=&mine=&q=` · `GET /approval-requests/{id}` · `PATCH /approval-requests/{id}` (draft / returned) · `POST /approval-requests/{id}/submit` · `…/withdraw` · `…/cancel` · `…/comments` · `…/execution` (record execution outcome) · `GET /approval-requests/{id}/history` |
| Tasks | `GET /tasks/mine?status=open` · `GET /tasks?…` · `GET /tasks/{id}` · `POST /tasks/{id}/approve` · `…/reject` · `…/return` · `…/request-information` · `…/abstain` · `…/delegate` · `…/reassign` · `…/recommend` (agents) · `POST /tasks/bulk-approve` |
| Rules & authority | `GET/POST /authority-limits`, `PATCH /authority-limits/{id}` · `GET/PUT /sod-rules` · `GET/POST /delegations`, `POST /delegations/{id}/revoke` |
| Authorization | `POST /authorization/check` (may *I* decide this task? → allowed + reasons) · `GET /authorization/approval-authority` (my limits by category) · `GET /authorization/effective` (my permissions, roles, active delegations) |
| Change requests | `GET /change-requests` · `POST /change-requests` · `GET /change-requests/{id}` · `PATCH …/{id}` · `POST …/{id}/impact-assessment` · `…/submit` · `…/cancel` · `…/execute` (retry automatic / record manual) · `…/close` · `GET …/{id}/history` |
| Exceptions | `GET /exceptions` · `POST /exceptions` · `GET /exceptions/{id}` · `POST /exceptions/{id}/acknowledge` · `…/assign` · `…/investigate` · `…/notes` · `…/actions` · `PATCH /exception-actions/{id}` · `…/request-approval` · `…/resolve` · `…/close` · `…/reopen` · `…/cancel` · `…/links` · `GET …/{id}/history` · `GET/POST /exception-types`, `PATCH /exception-types/{code}` |
| Escalations | `GET/POST /escalation-policies`, `PUT /escalation-policies/{id}` · `GET /escalations` · `GET /escalations/{id}` · `POST /escalations/{id}/acknowledge` · `…/resolve` |
| Overview | `GET /dashboard?site_id=&category=&module=` · `GET /reports/kpis?from=&to=&site_id=` · `GET /activity?subject_id=&request_id=&type=` · `GET /directory?q=&role=` · `GET /notifications/mine` |

---

## 8. Report 8 — Events and integrations

### 8.1 Published (`mom.workflow.<entity>.<event>.v1`, partition key = aggregate id, transactional outbox, at-least-once)

| Entity / topic | Events | Key payload |
|---|---|---|
| `definition` | `published`, `activated`, `deactivated` | definition, version no., category |
| `instance` | `created`, `completed`, `failed`, `cancelled`, `signal` | instance, request, version, outcome / error / signal name |
| `approval_request` | `created`, `submitted`, `approved`, `rejected`, `returned`, `withdrawn`, `cancelled`, `expired`, `escalated`, `execution_recorded` | request id / number, **source_module, source_type, source_id, source_request_key**, outcome, reason, decided_at, execution status. **The outcome events are the integration contract**: a module filters its own `source_module` |
| `approval_task` | `assigned`, `decided`, `overdue`, `delegated`, `reassigned` | task, request, assignee / candidates, decision, on-behalf-of |
| `exception` | `created`, `assigned`, `escalated`, `resolved`, `closed`, `reopened` | exception, type, severity, source |
| `production_change` | `submitted`, `approved`, `rejected`, `execution_requested`, `executed`, `execution_failed`, `closed` | change request, order, category, **proposed values** (execution request) |
| `escalation` | `triggered`, `resolved` | escalation, target, level, recipients |
| `notification` | `requested` | recipient user, type, title, body, subject, link |
| `authorization` | `denied` (security relevant denials of approval decisions, e.g. SoD / authority — written in a separate transaction) , `granted` (SoD override) | task, user, rule, reason |

Versioning: the `.vN` suffix; additive fields only within a major version; consumers parse
leniently. Event delivery is **not** proof of execution (§2.3 rule 7).

### 8.2 Consumed

| Topic / event | Consumer | Effect |
|---|---|---|
| `mom.organization.site.state.v1` | `workflow.reference-data` | `site_ref` |
| `mom.organization.member.access_changed.v1` (new) | `workflow.reference-data` | `member_directory`, `member_role` |
| `mom.production.production_order.state.v1` | `workflow.reference-data` | `production_order_ref` |
| `mom.production.production_order.change_executed.v1` / `change_execution_failed.v1` (new) | `workflow.executions` | change request executed / failed; request `execution_status` |
| `mom.maintenance.breakdown.reported.v1` / `resolved.v1` | `workflow.exceptions` | exception `MACHINE_BREAKDOWN` (critical) / auto-resolve |
| `mom.quality.non_conformance.created.v1`, `mom.quality.inspection.failed.v1`, `mom.quality.batch.rejected.v1` | `workflow.exceptions` | `QUALITY_NCR`, `INSPECTION_FAILED`, `BATCH_REJECTED` |
| `mom.planning.exception.raised.v1` | `workflow.exceptions` | `SCHEDULE_DISRUPTION` (severity from the event) |
| `mom.inventory.reservation.shortage_detected.v1`, `mom.inventory.stock.discrepancy_detected.v1` | `workflow.exceptions` | `MATERIAL_SHORTAGE`, `INVENTORY_DISCREPANCY` |
| `mom.procurement.delivery.delayed.v1`, `mom.procurement.goods_receipt.discrepancy_recorded.v1` | `workflow.exceptions` | `SUPPLIER_DELAY`, `RECEIPT_DISCREPANCY` |
| `mom.<module>.workflow_request.submitted.v1` / `withdrawn.v1` for module ∈ production, procurement, maintenance, quality, inventory, planning (**generic contract**, §8.3) | `workflow.integration` | create + submit / withdraw an approval request (idempotent by `source_request_key`) |

### 8.3 Integration contract for modules (adoption path)

```
module ──mom.<module>.workflow_request.submitted.v1──► workflow   (WorkflowSubmissionData)
module ◄──mom.workflow.approval_request.{approved|rejected|…}.v1── workflow   (filter source_module)
module executes with its own business service
module ──mom.<module>.workflow_request.executed.v1 (or API POST …/execution)──► workflow
```

`WorkflowSubmissionData` (in `@mom/contracts`): `source_module, source_type, source_id,
source_reference, source_request_key, site_id, request_type, category, title, description,
requester_id, amount, currency, priority, emergency, department_id, context, attachments,
definition_code?`. Definition selection: explicit `definition_code`, else the active definition
whose `category` / `subject_type` matches and whose trigger conditions match the facts (most
specific plant first). Source modules / types are validated against a registry
(`domain/sources.ts`), so references are typed, not free-form polymorphic keys.

### 8.4 Reliability

Outbox in the same transaction as the state; inbox dedupe per consumer; DLQ after 5 attempts;
`source_request_key` and `dedupe_key` uniqueness as second line; jobs are idempotent (they check
the target is still in the state that scheduled them); reconciliation job re-requests execution for
change requests stuck in `requested` for more than 1 hour (compensation = retry / manual close).

---

## 9. Report 9 — Authorization model, permission matrix and security

### 9.1 Permissions (organization migration `0011_workflow_permissions`)

| Permission | Scope | Meaning |
|---|---|---|
| `workflow.definition.read` | org | View definitions, versions, templates |
| `workflow.definition.manage` | org | Create / edit drafts, validate, simulate |
| `workflow.definition.publish` | org | Publish versions, activate / deactivate definitions |
| `workflow.request.read` | site | View approval requests, instances, history |
| `workflow.request.create` | site | Create, submit, withdraw own requests; comment |
| `workflow.request.manage` | site | Cancel any request, record execution, cancel / retry instances |
| `workflow.task.decide` | site | Decide approval tasks assigned to you (plus all server checks) |
| `workflow.task.reassign` | site | Reassign other people's tasks |
| `workflow.sod.override` | site | Override an overridable SoD rule (with reason) |
| `workflow.rule.read` / `workflow.rule.manage` | org | Authority limits and SoD rules |
| `workflow.delegation.manage` | org | Manage your own delegations |
| `workflow.delegation.admin` | org | Manage everybody's delegations |
| `workflow.exception.read` / `.create` / `.manage` | site | Exceptions |
| `workflow.escalation.read` | site | Escalations |
| `workflow.change.read` / `.create` / `.execute` | site | Production change requests; record manual execution |
| `workflow.config.manage` | org | Escalation policies, exception types |
| `workflow.report.read` | site | Dashboard and KPIs |
| `workflow.audit.read` | org | Activity timeline across subjects |

### 9.2 Role matrix (system roles; prompt roles mapped to existing ones)

| Prompt role | System role | Grants (besides read) |
|---|---|---|
| System Administrator | `owner`, `admin` | all |
| Workflow Administrator | **`workflow_administrator`** (new) | definition.*, rule.*, config.manage, request.manage, task.reassign, delegation.admin, audit.read |
| Operations / Facility Manager | `factory_manager` | task.decide, task.reassign, sod.override, exception.manage, change.execute, request.manage, report.read |
| Department Manager | `department_manager` | task.decide, request.create, exception.create, change.create |
| Production Manager / Supervisor | `supervisor`, `planner`, `scheduling_supervisor` | task.decide, exception.manage, change.create |
| Procurement Manager / Officer | `procurement_manager`, `buyer` | task.decide (manager), request.create |
| Maintenance Manager / Supervisor | `maintenance_manager`, `maintenance_supervisor` | task.decide, exception.manage |
| Quality Manager / Inspector | `quality_manager`, `quality_inspector` | task.decide (manager), exception.create |
| Finance Manager | (tenant-defined role) | — role codes are configuration: create role `finance_manager` and use it in definitions / limits |
| Employee / Requester | `employee` | request.create, exception.create, change.create, delegation.manage |
| Management Viewer | `read_only` | reads + report.read + audit.read |

Approval hierarchy, amounts and role codes are **data** (definitions, limits), never code.

### 9.3 Security rules (prompt §12) → implementation

1. Identity from the verified token only (service-kit auth); request bodies never carry the actor.
2–3. Authority, assignment and SoD evaluated inside the decision transaction (`application/authority.ts`).
4. Delegations validated at creation (dates, no self, no chains: a delegate cannot re-delegate a delegated task) and again at decision time (active now).
5. Published versions immutable (trigger + guard).
6. Decisions, comments, notes, activity append-only by grant.
7. Tenant + plant RLS on every runtime table.
8. Attachments are organization document references; access stays with organization's document permissions.
9. Every command audited; refused commands (permission, SoD, authority, agent) are recorded by the command bus's rejected-command audit. `authorization.granted` is published only when a holder of `workflow.sod.override` overrides separation of duties, with the stated reason.
10. Agents: cannot decide (hard rule, `AGENT_CANNOT_DECIDE`), their actions carry `actor_kind = agent`, recommendations are stored and displayed separately from decisions.

---

## 10. Report 10 — KPI definitions

All over a period `[from, to)` (default last 30 days), optionally per plant / category / module.

| KPI | Formula | Source | Interpretation |
|---|---|---|---|
| Requests | count(submitted_at in period) | approval_request | Volume |
| Pending | count(status in open set) now | approval_request | Backlog |
| Completion rate | decided / submitted (decided = outcome approved or rejected) | approval_request | Throughput |
| Approval rate / rejection rate | approved / decided ; rejected / decided | approval_request | Quality of submissions |
| Average turnaround (h) | avg(outcome_at − submitted_at) of decided | approval_request | Speed |
| Average time per stage (h) | avg(completed_at − entered_at) per node name | workflow_instance_node | Bottleneck stage |
| Overdue % | tasks completed after due_at or open past due / tasks with due_at | approval_task | SLA health |
| Workload by approver / department | open tasks per candidate user / per request department | approval_task | Balance |
| Active / completed / failed instances, failure rate | counts; failed / started | workflow_instance | Engine health |
| Abandonment rate | (withdrawn + cancelled + expired) / submitted | approval_request | Wasted effort |
| Exceptions: total, open, critical, overdue | counts | operational_exception | Operational risk |
| Exception resolution time (h) | avg(resolved_at − detected_at) | operational_exception | Responsiveness |
| Recurrence rate | exceptions whose `dedupe_key` source recurred or reopened / total | operational_exception | Root cause effectiveness |
| Corrective action completion | done / (all − cancelled) | exception_action | Follow-through |
| Escalations: total, per level, resolution time | counts; avg(resolved_at − triggered_at) | escalation | Escalation pressure |
| SLA compliance | tasks decided ≤ due_at / tasks decided with due_at | approval_task | Policy adherence |

---

## 11. Report 11 — Roadmap and testing strategy

### 11.1 Roadmap

| Phase | Content | In this delivery |
|---|---|---|
| 1 Core | Schema, definitions + versions + validation, instances, requests, tasks, decisions, sequential engine, RBAC integration, activity timeline, directory feed | ✅ |
| 2 Integrations | Integration contract + consumer; Production change execution; module events → exceptions; templates for production / procurement / maintenance / quality | ✅ |
| 2b Module migration | Procurement, Quality, Planning and Maintenance publish `workflow_request.submitted` and consume outcomes instead of their local engines; Production order release approval (pending command, docs/09 Saga 4) | ⏭ next (per module, behind a module policy switch) |
| 3 Advanced rules | Conditions, parallel / threshold / unanimous, authority limits, SoD, delegation, reassignment, simulation | ✅ |
| 4 Changes + exceptions | Change requests, exceptions with investigation, root cause, corrective actions | ✅ |
| 5 Escalation + notifications | SLA, reminders, policies, business calendars, organization inbox delivery | ✅ |
| 6 Analytics + AI readiness | KPIs, bottlenecks, activity API, agent restrictions and recommendations | ✅ basic; ML routing / prediction later |

### 11.2 Testing strategy

- **Unit** (`test/domain.test.ts`): conditions, graph validation (each error), stage outcomes for every mode, business-hours arithmetic (weekends, holidays, time zones), assignee resolution with SoD and delegation, templates validate.
- **Integration** (`test/workflow.int.test.ts`, real PostgreSQL, FixedClock): scenarios 1–22 of the prompt (§14) — single level; sequential; parallel; conditional routing; rejection; return and resubmit; delegation (decision records on-behalf-of); reassignment; expiration; automatic escalation via the maintenance job; exception from an event; reopening; change request approval + execution event; failed execution; duplicate event; worker failure + recovery (job lock expiry); concurrent approvals; self-approval refused; authority limit exceeded; cross-tenant and cross-plant access; version change with running instances; notification events present even when not consumed. Schema drift check against the Drizzle model.
- **Organization**: access feed event content; notification consumer; permissions / SYSTEM_ROLES in step.
- **Production**: execution consumer applies / refuses changes and publishes the result.
- **Web**: typecheck + build.

---

## 12. Report 12 — Implementation and testing report

### 12.1 What was built

| Area | Delivered |
|---|---|
| Workflow service (`services/workflow`) | New NestJS service: schema `workflow` (migration 0001, Drizzle drift model), API, outbox relay, inbox consumers, maintenance jobs (SLA, reminders, escalation, expiry, lock recovery). |
| Definitions | Versioned definitions with draft / publish / discard, graph validation (errors + warnings), simulation, 7 templates incl. `EXCEPTION_RESPONSE`. Published versions are immutable; running instances keep their version. |
| Engine | Approval / condition / parallel / end nodes; stage modes sequential, all, any, threshold; return-and-resubmit; reject reason carried to the request outcome. |
| Rules | Authority limits, SoD rules (with audited override), delegations (no chains), reassignment; agents can never decide. |
| Changes | Production change requests (quantity, schedule, dates, priority, cancellation): approval publishes `change.execution_requested`; Production executes and reports back. |
| Exceptions & escalation | Exception types, intake from module events (deduplicated), assignment, investigation notes, corrective actions (close blocked while open: `ACTIONS_OPEN`), reopening, escalation policies over business calendars. |
| Organization | Workflow permissions + roles (migration 0011), access-changed directory feed, notification consumer delivering to members only. |
| Production | `production.workflow` consumer executing approved changes inside a savepoint, site check, `ORDER_CHANGE_EXECUTED` / `ORDER_CHANGE_EXECUTION_FAILED`. |
| Web | 16 routes under `/workflow`: overview, my tasks (bulk approve), requests, request detail with flow diagram, change requests, history, reports/KPIs, definitions designer + simulation, exceptions, escalations, rules, delegations, settings. |
| Platform | docker-compose services, Kong route, Vite proxy, CI image, Postgres init + Supabase bootstrap roles/schemas, ESLint boundaries, README. |

### 12.2 Defects found and fixed during testing

- Create commands answered 200: now 201.
- Currency columns `char(3)` drifted from the Drizzle model: changed to `varchar(3)`.
- Rejection through an `end` node lost the reason: the engine now copies the latest reject decision's reason to `outcome_reason`.
- Change "current values" showed `100.000000`: decimals are trimmed.
- Organization notification consumer delivered nothing under RLS: it now sets `app.user_id` to the recipient for the delivery.
- `If-Match` was wrongly required on upsert-style commands (exception type, escalation policy, save draft): removed.
- Web: status `failed` corrected to `execution_failed`; SoD detection reads the server's reason sentence; list endpoints unwrap `{items}`.

### 12.3 Test results

| Suite | Result |
|---|---|
| Workflow unit (`domain.test.ts`) | 38 passed |
| Workflow integration (`workflow.int.test.ts`, scenarios 1–22 + threshold, agent refusal, rejected change, no approvers, KPIs, drift) | 30 passed |
| Organization | 47 passed |
| Production (incl. 4 change-execution tests) | 21 passed, 1 skipped (pre-existing) |
| `pnpm typecheck` / `pnpm lint` / `pnpm test:unit` | 16/16, clean, 14/14 |
| Web build | passes |

Integration suites ran against the local Docker PostgreSQL (`MOM_TEST_DB_HOST=[::1]:5433`).

### 12.4 Known limits / next steps

All four are addressed by phase 2b (§13).

- Module migration (Procurement, Quality, Planning, Maintenance onto the central engine) and Production release approval remain phase 2b.
- Template role codes such as `factory_manager` are not system roles; they surface as validation warnings until a tenant maps them.
- Change categories other than quantity / schedule / dates / priority / cancellation return `MANUAL_EXECUTION_REQUIRED`.
- The definition designer edits node configuration as JSON; a visual editor is a later step.

---

## 13. Report 13 — Phase 2b: module adoption, more automatic changes, role mapping, visual designer

The four limits of §12.4, planned and then built.

### 13.1 Modules decide through the central engine (switch per module)

Every module keeps its own approval *records* (so documents stay locked while pending, and the
module's screens keep working), but where the decision is made becomes a policy choice:

| Module | Policy field | Subjects routed | `category` / `request_type` |
|---|---|---|---|
| Procurement | `approval_engine` (settings JSON) | requisition, supplier, sourcing decision, purchase order, PO amendment, PO cancellation | `procurement` / the subject |
| Quality | `approval_engine` (settings JSON) | batch release / reject / rework, deviation, NCR disposition | `quality` / the subject |
| Planning | `approval_engine` (settings JSON) | production plan, schedule revision | `planning` (new) / `production_plan`, `schedule_revision` |
| Maintenance | `approval_engine` (new column, migration) | work order, cost adjustment | `maintenance` / `work_order`, `cost_adjustment` |
| Production | `release_requires_approval` + `approval_engine` (new `production_policy`) | order release (Saga 4 pending command) | `production` / `order_release` |

`approval_engine = 'module'` (default) keeps today's behaviour. The module's own settings still decide
*whether* a document needs approval (approval rules and levels, `require_plan_approval`, a work
order type's `requires_approval`, `release_requires_approval`); the switch decides *who and how*.
With `'workflow'`:

1. Where the module would open its approval, it still records it (status pending, `engine = workflow`)
   and publishes `mom.<module>.workflow_request.submitted.v1` with `source_request_key` = the
   module's approval id (or `<subject>:<id>:<submitted-at ms>` where the module has no approval
   record: planning plans and revisions, maintenance work orders and cost adjustments),
   the amount, the plant, and context facts (department, emergency, severity, risk, supplier risk, …)
   for workflow conditions.
2. The module's own approve / reject / request-changes commands refuse with
   `APPROVAL_IN_WORKFLOW` (409) and the detail views say "Decided in Workflow & Approval".
   Module escalation jobs skip these requests: Workflow escalates.
3. A new consumer `<module>.workflow-outcomes` reads `mom.workflow.approval_request.events.v1`,
   keeps only its own `source_module`, and applies the outcome through the module's existing effect
   code: approved → the same effect as a final local approval, in the name of the final approver
   (`decided_by`, added to the outcome contract); rejected → rejection; returned → "changes
   requested" (and the module withdraws the workflow request, since resubmission opens a new one);
   cancelled / withdrawn / expired → the local approval is cancelled and the document goes back to
   its owner as on "changes requested". Stale outcomes (local approval no longer pending) are
   ignored. When applying an approval fails a module rule (the document changed meanwhile), the
   effect is rolled back, the local approval stays pending and the failure is reported to
   Workflow as a failed execution, where it is visible on the request.
4. After applying an approval the module reports execution (`…workflow_request.executed.v1`,
   `executed` or `failed` with the rule's message), so the workflow request shows whether the
   module carried it out.
5. Cancelling / withdrawing the document publishes `…workflow_request.withdrawn.v1`.

Workflow side: category `planning`; `decided_by` in outcome events; a `PLAN_APPROVAL` template
(supervisor, then the plant manager for urgent / priority revisions or plans touching 10+ orders)
next to the existing purchase, maintenance, quality and production-order templates, which serve
order release as well.

**The engine is stamped on each document at submission** (`approval_request.engine`,
`production_plan.approval_engine`, `work_order.approval_engine`, …). Switching the policy affects
documents submitted afterwards; approvals already pending finish where they started, so nothing
is stranded by the switch.

**Supplier approvals stay in Procurement** even with `workflow`: a supplier has no plant, and
workflow requests are plant-scoped.

**Production order release (Saga 4).** With `release_requires_approval`, `release` on a planned
order runs every release check, then stores a pending command (`production.release_request`,
status `awaiting_approval`) instead of releasing. The approval comes from Workflow (engine
`workflow`) or from a Production approver (`POST /production-orders/{id}/release-request/approve`,
permission `production.order.release`, not the requester) when the engine is `module`. On approval
Production re-validates and releases in the approver's name; when the re-check fails the request
becomes `failed` with the reason. Unrelease / cancel of the order cancels the pending request.

### 13.2 More change categories executed by Production

| Category | Proposed values | Production rule |
|---|---|---|
| `bom` | `bom_id` | draft orders only; revision must be for the item and plant and approved / active |
| `routing` | `routing_id` | same as BOM |
| `machine` | `assignments: [{work_order_id, workstation_id}]` | work order open and not running; workstation in the operation's work center and active |

Still manual, with the reason shown in the change form: `workforce` (crews live in Workforce),
`material_substitution` (changes inventory reservations of a confirmed snapshot), `method`,
`operation_sequence` (change a confirmed snapshot), `other`.

### 13.3 Role mapping

`workflow.role_mapping (role_code → maps_to[])`, organization-wide, managed with
`workflow.definition.manage`. Anyone holding a mapped role counts as holding the template role,
everywhere a role is resolved: assignee resolution, task eligibility ("my tasks"), escalation
recipients, exception owners, authority-limit holders and simulation (one SQL helper,
`roleMatches`). Mappings are one level deep: a mapped code cannot itself be a target
(`MAPPING_CHAIN`) and a code cannot map to itself. Saving or removing a mapping re-validates the
draft and published versions, so `UNKNOWN_ROLE` warnings follow at once. Settings → Role mapping
lists the role codes used by definitions that nobody holds, with a "Map" shortcut.

### 13.4 Visual step editor

The designer gets a form per node type (approval / review: name, mode, threshold, assignees list
with role / user / requester / context-user pickers, due hours, escalation policy, authority
category, delegation / return options; end: outcome; notification, wait, escalation, exception and
action nodes: their fields) and a condition builder on transitions (all / any groups of field /
operator / value rows; the same builder edits "use this workflow only when"). Clicking a step in
the flow diagram selects it. A Form / JSON switch on each step and condition keeps JSON as the
fallback for anything the forms do not cover (nested conditions, hand-written settings); invalid
JSON keeps the editor in JSON mode until fixed. The server validates either way.

### 13.5 Implementation and test report

**Built (backend).** Migrations: procurement `0004`, quality `0002`, planning `0003`, maintenance
`0002` (engine columns), production `0004` (`production_policy`, `release_request`), workflow
`0002` (`role_mapping`, category `planning`), organization `0012` (`production.config.manage`
for admin and factory manager). Each module has a `<module>.workflow-outcomes` consumer;
Production's handles release outcomes. Plan, revision, maintenance work order and cost entry
views now carry `approval_engine`.

**Built (web).**
- An "Approvals decided in" setting in the Procurement, Quality, Planning and Maintenance
  policies, and a "Release approval" dialog on Production orders.
- A "Decided in Workflow & Approval" note, with a link to my tasks, replaces the decide buttons
  on module approvals the engine owns.
- A release approval panel on the production order (approve and release, reject with a reason,
  withdraw).
- Change request form: BOM and routing revision pickers, workstation moves, and the reason a
  category stays manual.
- A role mapping card in Workflow settings, and the visual step editor (§13.4).

**Defects found by the new tests and fixed.**
- Planning and Maintenance records take short event names; the workflow-request events were
  built with full types, so a submission failed with 500.
- `PutProductionPolicy`, `ReleaseRequestAction`, `PutRoleMapping` and `DeleteRoleMapping` were
  not registered with their service's command bus, so they returned 500.
- Role mappings did not refresh the stored draft validation, so warnings persisted until the next
  save. Now handled by `revalidateVersions`.

**New integration tests.**
- One workflow-mode test each in Procurement (requisition), Quality (batch release), Planning
  (production plan) and Maintenance (work order). Each test covers:
  - the submission event;
  - refusal of the local decision (`APPROVAL_IN_WORKFLOW`);
  - an approved outcome applied once, with redelivery ignored and a single `executed` report;
  - a rejected or returned outcome (the planning return also withdraws the request).
- Production:
  - release with module approval (`RELEASE_PENDING`, `SELF_APPROVAL`, `REASON_REQUIRED`, then
    approve and release);
  - release through Workflow (approved, then released, then executed once; rejected, then the
    order stays planned);
  - a machine change (wrong work center refused, then moved);
  - a BOM change (applied to a draft, refused on a released order).
- Workflow role mapping:
  - warning before mapping, unresolved list, self and chain refusals;
  - warning gone after mapping;
  - routing to plant A supervisors only;
  - warning back after removal.

**Results.**

| Suite | Result |
|---|---|
| workflow | 70 passed |
| organization | 47 passed |
| production | 25 passed, 1 skipped |
| procurement | 35 passed |
| quality | 27 passed |
| planning | 47 passed, 2 skipped |
| maintenance | 36 passed |

`pnpm typecheck` (16/16) and `pnpm lint` are clean, the code is Prettier-formatted, the web app
builds and its unit tests pass (14). The web screens are covered by typecheck and build only;
they have not been exercised in a browser yet.

