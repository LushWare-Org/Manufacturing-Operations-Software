# Report 5 — Agentic Intelligence Readiness

## 5.1 Principle

> Agents are **just another kind of principal** using the **same commands, queries and events** as humans and integrations, **with tighter governance**. Nothing in Layer 1 is agent-specific except the governance layer.

This means agent readiness is not a Phase 6 bolt-on. It is a consequence of decisions taken in Phase 1:

| Phase 1 foundation | Why agents need it |
|-------------------|-------------------|
| Command bus with idempotency, expected version, actor, reason | Safe retries; no lost updates; accountability |
| Approval-policy middleware | Human-in-the-loop for agent proposals is the *same* mechanism as for humans |
| Outbox + event catalog | Agents react to the factory without polling |
| Machine-readable error codes, `dry_run` | Agents can reason about failures and test actions |
| Principal kinds (user / integration / agent / device) | Agent identity and permissions exist from the start |
| `recommendation` table reserved | No schema migration later |
| Ledgers + `occurred_at`/`recorded_at` | Training data with correct time semantics |

## 5.2 Future integration architecture

```mermaid
flowchart TB
  subgraph L2["Layer 2 — Agentic Intelligence (separate system, future)"]
    COORD[Manufacturing Operations<br/>Coordinator Agent]
    PA[Production Agent]
    MA[Maintenance Agent]
    PIA[Procurement & Inventory Agent]
    WA[Workforce & Operations Agent]
    OPT[Optimisation engines<br/>CP-SAT / MILP]
    ML[ML/DL models<br/>forecasting, PdM, anomaly]
    KG[Knowledge graph / LLM]
    FS[(Feature store /<br/>analytical lake)]
    COORD --> PA & MA & PIA & WA
    PA & MA & PIA & WA --> OPT & ML & KG
    ML --> FS
  end

  subgraph GW["Agent Gateway (Layer 1 boundary, Phase 6)"]
    AUTH[Agent authN<br/>client credentials, per-agent identity]
    POL[Autonomy policy engine]
    TOOLS[Tool catalog<br/>REST + MCP facade]
    RL[Rate limits, budgets,<br/>kill switch]
    TRACE[Agent action trace]
  end

  subgraph L1["Layer 1 — MOM Platform"]
    Q[Query API + Snapshot views]
    C[Command API]
    R[Recommendation API]
    A[Approval engine]
    E[Event streams]
    AUD[Audit log]
  end

  L2 -- "queries, commands, recommendations" --> GW
  GW --> Q & C & R
  C --> A
  E -- "subscriptions (NATS / webhooks)" --> L2
  FS -. "CDC / Parquet exports (read-only)" .- L1
  C --> AUD
```

**Hard rules:**

1. No agent has database credentials. Analytical/ML access is through **read-only exports** (the lake), never the OLTP DB.
2. Every agent action is a **command** through the gateway, attributed to the agent principal, and optionally `on_behalf_of` a human who delegated the task.
3. The MOM **validates every command with the same domain rules** regardless of the caller. Agents cannot bypass invariants.
4. A per-tenant and per-agent **kill switch** instantly downgrades all agents to read-only.

## 5.3 Agent-facing API capabilities

### Read / observe

| Capability | Endpoint(s) | Notes |
|-----------|-------------|-------|
| Factory status snapshot | `GET /v1/sites/{id}/snapshot` | One call: machine states, running operations, WIP by work center, open holds, active downtime, today's shift staffing, open breakdowns, KPIs so far. Designed for LLM context windows (compact, with links) |
| Machine availability | `GET /v1/machines/availability?from=&to=&work_center=` | Calendar − planned stops − maintenance windows − current downtime |
| Production order info | `GET /v1/production-orders/{id}?expand=operations,materials,confirmations` | Plus `GET /v1/production-orders?status=&due_before=&at_risk=true` |
| Material availability | `GET /v1/stock/availability?items=&site=&horizon=` | On-hand, reserved, available, quarantined, incoming (POs, orders) by date (time-phased) |
| Workforce availability | `GET /v1/workforce/availability?site=&from=&to=&skill=` | By shift, with skill/certification match |
| Scheduling problem | `GET /v1/planning/scheduling-problem?site=&horizon=` | Full structured problem (orders, operations, precedence, resources, calendars, capabilities, current state, frozen zone) for optimisers |
| History | Ledger endpoints with time filters + `as_of` param on key resources | Point-in-time views for reasoning ("what was the stock at 06:00") |
| Execution outcome | `GET /v1/commands/{command_id}` and `GET /v1/recommendations/{id}` | Status, resulting events, errors |

### Act

| Capability | Mechanism |
|-----------|-----------|
| **Create recommendations** | `POST /v1/recommendations`: a structured proposal containing one or more *proposed commands*, rationale, evidence links, confidence, expected impact and expiry. Humans see these in an inbox and accept them (which executes the commands as the agent, approved by the human) or reject them with a reason. **The default mode for all agents.** |
| **Submit operational requests** | `POST /v1/maintenance-requests`, `POST /v1/purchase-requisitions`, `POST /v1/material-substitution-requests`. These are naturally reviewed objects |
| **Create/update work orders** | Standard command endpoints (`POST /v1/maintenance-work-orders`, `.../schedule`, `.../assign`) subject to autonomy policy |
| **Initiate workflows / request approvals** | Any command that hits an approval point returns `202` + `approval_request_id`. Agents can also explicitly `POST /v1/approval-requests` for a bundle |
| **Execute authorized actions** | Command endpoints with `Idempotency-Key`, `If-Match`, `X-Agent-Run-Id`, optional `dry_run=true` |
| **Monitor outcomes** | Subscribe to events filtered by `correlationid` (the agent sets the correlation ID on its commands) |

### Example: agent proposes rescheduling after a breakdown

```http
POST /api/v1/recommendations
Idempotency-Key: 01934a...
Authorization: Bearer <production-agent token>

{
  "type": "reschedule_operations",
  "title": "Move 3 operations from Press-03 to Press-05 during repair",
  "rationale": "Press-03 UNPLANNED_STOP since 09:12 (MWO-2026-0881, est. 4h). Press-05 idle 10:00–15:00 and capability-compatible. Avoids late delivery of MO-4211 (due 16:00).",
  "evidence": [
    {"type": "event", "id": "01934a1c-..."},
    {"type": "mwo", "id": "mwo-0881"}
  ],
  "confidence": 0.86,
  "expected_impact": {"tardiness_reduction_min": 210, "added_setup_min": 25},
  "expires_at": "2026-12-01T10:30:00Z",
  "proposed_commands": [
    {
      "type": "ReassignOperation",
      "target": {"operation_id": "op-4211-30"},
      "expected_version": 9,
      "payload": {"machine_id": "m-press-05", "sched_start_at": "2026-12-01T10:05:00Z"}
    }
  ]
}
```

The MOM **dry-runs** the proposed commands on creation and stores the validation result. A recommendation whose commands would fail is marked `invalid` immediately. On acceptance, the commands are re-validated, because state may have changed; version conflicts expire the recommendation.

## 5.4 Event contracts for agent workflows

| Event | Possible future agent workflow |
|-------|-------------------------------|
| `machine.breakdown_reported` | Maintenance Agent: diagnose from failure history and suggest likely cause plus spare parts. Production Agent: re-plan affected operations. Coordinator: balance both |
| `machine.status_changed` (frequent micro-stops) | Anomaly detection → maintenance request recommendation |
| `production_order.released` | Inventory Agent: verify kitting and stage materials |
| `operation.completed` | Production Agent: update ETA, detect yield drift |
| `inventory.below_threshold` / `material.shortage_detected` | Procurement Agent: draft requisition with supplier choice; or propose a substitution |
| `quality.inspection.failed` | Quality reasoning: correlate with machine, operator, lot genealogy; recommend containment |
| `mwo.completed` | PdM model retraining label; production re-plan |
| `purchase_order.approved` / `delivery.late` | Re-plan dependent orders |
| `schedule.changed` | Workforce Agent: adjust assignments |
| `approval.expired` | Coordinator: escalate or re-propose |

**Event-to-agent trigger pattern:** event stream → agent runtime subscription (filtered by type and site) → agent reasoning → query APIs for context → recommendation or command → MOM validation and policy → outcome events with the same `correlationid` → the agent closes the loop.

## 5.5 Decision and execution boundaries

### Autonomy levels (configured per tenant × agent × action type × scope)

| Level | Name | Behaviour | Typical initial use |
|-------|------|-----------|-------------------|
| **L0** | Observe | Read-only queries and events | Default for every new agent |
| **L1** | Recommend | Can create recommendations only | Rescheduling, procurement proposals |
| **L2** | Propose-with-approval | Commands always become approval requests | Release orders, create POs |
| **L3** | Act-within-limits | Executes directly if the policy's **limit conditions** hold (e.g. PO value < $2,000; reschedule within the same shift; not touching frozen zone; priority ≤ 3); otherwise falls back to L2 | Create maintenance requests, reserve stock, re-sequence within a work center |
| **L4** | Act-and-notify | Executes, notifies owners, reversible within a window | Low-risk housekeeping (e.g. tag downtime reasons from edge patterns, with human override) |

**Policy example (stored as data, evaluated by the policy engine):**

```yaml
policy: production-agent-resequence
principal: agent:production-agent
action: production.operation.resequence
scope: { site: plant-01 }
autonomy: L3
limits:
  - expr: "cmd.payload.sched_start_at >= now() + duration('2h')"   # frozen zone
  - expr: "target.order.priority >= 3"
  - expr: "rate.count_last_hour(principal, action) < 20"
fallback: L2
approvers: { role: production_supervisor, scope: same_site }
notify: [ role:planner ]
```

### Mechanisms

| Requirement | Implementation |
|-------------|----------------|
| Human-in-the-loop | Recommendations inbox; approval requests; L-levels |
| Configurable approval policies | Same `approval_policy` engine as for humans, with principal-kind conditions |
| Role-based + agent-specific permissions | Agents get dedicated roles (e.g. `agent.production.planner`) that are *narrower* than human roles. Certain permissions are **non-delegable to agents** (user admin, policy edit, safety-related holds release, period close) |
| Action validation | Domain invariants + `dry_run` + policy limits |
| Execution logs | `audit_record` + **agent action trace** (agent run ID, model/version, prompt/tool-call hash, input snapshot references, decision rationale) |
| Reversible actions | Commands declare `reversibility: reversible | compensatable | irreversible`. Reversible ones have a paired compensating command (`ReassignOperation` ↔ `ReassignOperation(previous)`; `ReserveStock` ↔ `ReleaseReservation`). The gateway can offer `POST /commands/{id}/revert` within a window. Irreversible commands (posting a goods issue, sending a PO to a supplier) **always require L2 or lower** for agents |
| Idempotent commands | Mandatory `Idempotency-Key` |
| Auditability | Every effect is traceable: event → command → principal → (approval) → recommendation → agent run |
| Safety | Rate limits, budgets (max commands/hour, max PO value/day), kill switch, frozen-zone rules, anomaly alerts on agent behaviour |

## 5.6 Command interface catalog (agent-relevant subset)

| Command | Module | Reversibility | Max autonomy (suggested default) |
|---------|--------|--------------|---------------------------------|
| `CreateProductionOrder` (draft) | Production | reversible (cancel) | L3 |
| `ReleaseProductionOrder` | Production | reversible (unrelease if no activity) | L2 |
| `ResequenceOperations` / `ReassignOperation` | Production / Planning | reversible | L3 |
| `HoldProductionOrder` / `ResumeProductionOrder` | Production | reversible | L2 (hold), L2 (resume) |
| `PublishSchedule` | Planning | compensatable (republish previous) | L2 |
| `CreateMaintenanceRequest` | Maintenance | reversible | L4 |
| `CreateMaintenanceWorkOrder` / `ScheduleMWO` / `AssignMWO` | Maintenance | reversible | L3 |
| `ReserveStock` / `ReleaseReservation` | Inventory | reversible | L3 |
| `TransferStock` | Inventory | compensatable | L2 |
| `CreatePurchaseRequisition` | Procurement | reversible | L3 |
| `ApprovePurchaseOrder` / `SendPurchaseOrder` | Procurement | irreversible (external) | **L1 only** |
| `AssignWorker` | Workforce | reversible | L3 |
| `AssignDowntimeReason` | Resources | reversible | L4 |
| `RequestMaterialSubstitution` | Production | reversible | L2 |

## 5.7 Operational data requirements for AI

| Future capability | Data that must be captured **from day one** | Quality requirements |
|------------------|-------------------------------------------|---------------------|
| **Predictive maintenance** | Machine state intervals with reasons; MWOs with problem/cause/remedy codes; meter readings; parts replaced; PM history; (Phase 5) sensor telemetry | Consistent failure code taxonomy; MWO start/end times precise; breakdowns linked to MWOs |
| **Production forecasting** | Demand lines with dates; completions; historical order quantities | Demand history not overwritten; `occurred_at` accurate |
| **Scheduling optimisation** | Planned vs. actual setup and run times per operation × machine × item × operator; sequence-dependent setups (previous item on the machine); queue times | Start/stop captured at the terminal (not back-entered at shift end); setup separated from run |
| **Inventory optimisation** | Full movement ledger; lead times (PO date → receipt); stockouts (shortage events) | Every movement has a source doc; counts recorded |
| **Quality prediction** | Inspection measurements (variable data, not just pass/fail); genealogy; machine/operator/lot context; scrap reasons | Measurements with units; links to operations |
| **Machine anomaly detection** | Telemetry with tag metadata; state intervals as labels | Time synchronisation (NTP at edge); tag-to-machine mapping versioned |
| **Workforce optimisation** | Skills matrix, attendance, labor logs per operation, certifications | Labor logs from real clock-on/off |
| **Digital twin** | Equipment hierarchy, capabilities, routings, current state snapshot, event history | Consistent IDs across all sources |

### Data quality principles (enforced in design)

1. **Stable identifiers:** UUIDv7 for everything, plus `external_ref` mappings. IDs never get reused.
2. **Two timestamps:** `occurred_at` (when it happened) and `recorded_at` (when the system learned it). Models must train on what was *knowable* at decision time.
3. **Reason codes over free text:** mandatory hierarchical reason codes for downtime, scrap, pause, hold and rework. Free text is optional additional context.
4. **Immutability:** facts are never edited, only reversed, so history is trustworthy.
5. **Event consistency:** events emitted atomically with state (outbox), so the event stream equals the database history.
6. **Traceability chain:** every fact links to its source document, command and actor.
7. **Snapshots of plans:** keep published schedules and order snapshots, so planned-vs-actual can be computed for any past day.
8. **Data-readiness score (Phase 6 deliverable):** per site, a dashboard measuring % downtime with reason, % confirmations entered in real time (`recorded_at − occurred_at < 5 min`), % issues lot-tracked, % MWOs with failure codes, sensor coverage, and clock-drift checks. This tells a customer whether they are "AI-ready".

## 5.8 Interfaces for LLM-based agents

- An **MCP (Model Context Protocol) server facade** over the Agent Gateway (Phase 6). It exposes curated *tools* (`get_site_snapshot`, `find_orders_at_risk`, `propose_reschedule`, `create_maintenance_request`) generated from the OpenAPI command catalog with rich descriptions, plus *resources* (site snapshot, event feed). The same governance applies.
- **Semantic descriptions:** the OpenAPI and event schemas include descriptions, units and examples written for both developers and LLMs. They are maintained as part of the contract and linted in CI.
- **Reason-code and entity glossaries** are exposed as API resources, which helps grounding.
