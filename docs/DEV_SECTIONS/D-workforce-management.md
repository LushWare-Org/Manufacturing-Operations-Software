# Module D — Workforce Management: Plan, Design and Implementation Report

> Scope: employee and operator records, skills and certifications, shifts and shift patterns,
> dated shift instances and rosters, working hours, workforce availability, workstation
> assignments, production task assignments and attendance integration. Built on Module A
> (Platform Core), integrated with Module B (Production Management) and Module C (Machine &
> Asset Management). No payroll, no full HR (leave entitlements, recruitment, appraisal), no
> workforce optimisation engine, no AI agents.
>
> Status: see Report 8 (§9) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing project audit
2. Report 2 — Functional specification
3. Report 3 — PostgreSQL database design
4. Report 4 — Workforce business logic
5. Report 5 — Backend and API design
6. Report 6 — Frontend plan
7. Report 7 — Integration design
8. Implementation sequence and testing strategy
9. Report 8 — Implementation and testing report

---

## 1. Report 1 — Existing project audit

### 1.1 What exists and what it means for Module D

| Area | What exists | Consequence for Module D |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling |
| Services | `organization` (Platform Core), `product-definition`, `resources` (work centers, workstations, machines, sensors), `production` (orders, operations, work orders, records). NestJS on Fastify, hexagonal layout, one database per service (or one schema per service in a shared Supabase project) | docs/09 §9.3 already reserves a **`workforce-service`** ("workers, skills, certifications, shift instances, rosters, labor time logs; availability, assignment validation", topics `mom.workforce.*`). Module D is that **new service**, schema `workforce`, database `mom_workforce`, port 8105 |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + state snapshot + transition log + audit, one transaction), tenant RLS + restrictive plant RLS (`app.site_ids`), reference projections from compacted state topics, inbox consumers, problem+json, keyset pagination, forward-only TS migrations, drift check (`verifySchema`), test helpers | Reused unchanged. Every user mutation is a command |
| Tenancy naming | `tenant_id` (= organization) and `site_id` (= plant); composite foreign keys `(tenant_id, site_id, id)` | The prompt's `organization_id` / `plant_id` are `tenant_id` / `site_id` (Module A §1.4 decision) |
| Identity | Supabase Auth users; `organization.member` (tenant × user, status); principals carry `id` = auth user id; permissions are org-wide or per plant | **Employees are not users.** `employee.user_id` optionally links an employee to an auth user that is a member of the organization (validated against a `member_ref` projection of `mom.organization.member.events.v1`) |
| Plants | `site.state` topic with `time_zone` | Projected (`site_ref`); the plant time zone drives shift instance generation and local work dates |
| Departments | `department.state` topic | Projected (`department_ref`) |
| Documents | Organization documents with `entity_type` / `entity_id` links, Supabase Storage | **Employee documents and certificate scans are organization documents** (`entity_type = 'employee'` / `'employee_certification'`). No `employee_documents` table |
| Audit / history | Audit record per command (with field changes), state transition log | Lifecycle history comes from the transition log; employment history needs effective dates → its own append-only table |
| Production data | `production.work_order` (site, order, operation, work center, workstation, planned/actual times, status). Work orders publish **events only** (no state topic) | Module D needs work orders as references → **production publishes `mom.production.work_order.state.v1`** (small change: `publishesState: true` + snapshot). Production keeps ownership |
| Resources data | `work_center.state`, `workstation.state`, `machine.state` (category, workstation assignments) | Projected for workstation/task assignment validation and machine-related qualification requirements |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, `StatusBadge`, pickers, code-split routes | New "Workforce" navigation group, code-split pages |
| Runtime | Docker: Postgres 16 (:5433), Redpanda (:19092), Kong gateway, per-service migrate/api/relay/consumers containers | Same for workforce + a `workforce-maintenance` job container |

### 1.2 Missing capabilities (built by this module)

Employee registry with plant memberships, employment history, private details and attendance
identifiers; workforce catalogs (job titles, employee categories, skill categories, proficiency
scales, skills, certification types); skill assessments; certifications with verification,
renewal and expiry; workforce requirements; shifts, breaks, patterns, dated shift instances and
rosters; working-time policies, calculated working-time records and adjustments; availability
periods and the availability query; workstation and task assignments with qualification and
conflict checks; labour time logs; attendance integrations, devices, raw events,
reconciliation, corrections and sync logs; a self-service "my work" view; outbox events.

### 1.3 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| `organization_id`, `plant_id`, plural table names | `tenant_id`, `site_id`, singular names | Keep project conventions |
| Supabase migrations | Version-controlled, forward-only TypeScript migrations per service run by the kit (same SQL on local Postgres and Supabase) | Same mechanism (`services/workforce/src/migrations`) |
| `employee_documents` | Organization documents with entity links | Reuse (`entity_type = 'employee'`) |
| `employee_job_titles` | No job-title master in Platform Core | `job_title` catalog in workforce |
| `employee_plant_assignments` | Employees can work in several plants | `employee_site` (one row per employee × plant, start/end dates, status). All plant-owned workforce rows reference it through a composite key, so **an assignment to a plant the employee never belonged to is impossible at database level** |
| `employee_certification_history` | Certificates are renewed, not edited | **Renewal chain**: a renewal inserts a new certificate row (`renews_certification_id`) and supersedes the old one; plus transition log. No separate history table |
| `employee_skill_assessments` vs overwriting `employee_skills` | History must be preserved | Both: `employee_skill` holds the current level (written only by the assessment command), `employee_skill_assessment` is the append-only history |
| `employee_working_time_records` editable | Summaries must not drift from facts | `working_time_record` is **calculated** from attendance + approved adjustments and never edited directly; adjustments are an append-only, approved ledger |
| Leave management | No HR module | Workforce stores **availability periods** (leave, absence, training, …) with a simple request/approve flow and `source_type = 'hr_integration'` for imports. No leave entitlements or balances |
| Biometric data | Privacy | **No biometric templates are stored.** Devices send an identifier (badge/RFID/NFC number, device enrolment id, HR id) that is matched to `employee_identifier` |
| Production workforce requirements | Operation definitions belong to product-definition/production | **Shared requirement model owned by workforce** (`workforce_requirement`), keyed by target (work center, workstation, machine, machine category, production operation, work order). No production table is duplicated or changed |
| "Which employees worked on a work order" | Production owns execution records | Workforce owns **task assignments and labour time logs** that reference the work order; production records are not duplicated. Workforce consumes work-order events to close open labour logs |
| Routes `/work-orders/{id}/assignments`, `/workstations/{id}/employees` | `/work-orders` and `/workstations` are routed to production and resources | All workforce endpoints live under **`/api/v1/workforce/...`** (one gateway prefix) |

### 1.4 Dependencies

Platform Core (identity, memberships, permission catalog and roles, plants, departments,
documents), Production (work-order state and events — the state topic is added by this module),
Resources (work center, workstation and machine state topics). Kafka is required at runtime for
projections and the work-order consumer; tests feed handlers directly.

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability | Main entities |
|---|---|---|
| D1 | Employee and operator records | `employee`, `employee_site`, `employee_private`, `employee_employment_event`, `employee_identifier`, `job_title`, `employee_category`, documents |
| D2 | Skills and certifications | `skill_category`, `proficiency_scale`, `proficiency_level`, `skill`, `employee_skill`, `employee_skill_assessment`, `certification_type`, `employee_certification`, `workforce_requirement` |
| D3 | Shift management | `shift`, `shift_break`, `shift_pattern`, `shift_pattern_day`, `shift_instance`, `employee_shift_assignment`, `roster_entry` |
| D4 | Working hours | `working_time_policy`, `working_time_record`, `working_time_adjustment` |
| D5 | Availability | `employee_availability_period` + availability query (roster, attendance, assignments) |
| D6 | Workstation assignments | `employee_workstation_assignment` |
| D7 | Production task assignments | `employee_task_assignment`, `task_time_log` |
| D8 | Attendance integration | `attendance_integration`, `attendance_device`, `attendance_event`, `attendance_correction`, `attendance_record`, `attendance_sync_log` |

### 2.2 Actors

| Actor | Typical role | Does |
|---|---|---|
| Workforce administrator | Admin / Factory Manager | Registry, catalogs, private data, policies, integrations |
| Plant / production manager | Factory Manager | Dashboards, approvals, requirements, rosters |
| Production supervisor | Supervisor | Shift assignments, availability, workstation and task assignments, skill assessments, attendance corrections, working-time adjustment requests |
| Department manager | Department Manager | Reads, approves availability and working-time adjustments |
| Operator | Employee | Own profile, roster, tasks, attendance; starts/stops own task time; clocks in/out (kiosk/self) |
| Attendance device / HR system | API key of an `attendance_integration` | Pushes attendance events for its plant |
| Viewer | Read-Only | Non-private workforce data |

### 2.3 Workflows

**W1 — Register.** Employee number (generated `EMP-000001` or given), names, work contact, plant(s)
(one primary), department, job title, category, employment type, start date, manager, optional
platform user → status `onboarding` or `active`. Private details (personal contact, emergency
contact, national id reference, date of birth) are a separate, separately-permissioned record.

**W2 — Employment changes.** Job, department, category, manager, employment type, plants changes
are effective-dated employment events. Lifecycle: activate, deactivate (temporarily inactive),
terminate (end date, reason; ends future assignments), rehire, archive (terminated only). Employees
are never deleted.

**W3 — Qualifications.** Catalogs define skills (with a proficiency scale) and certification types
(validity months). Supervisors record skill assessments (level, result, method, validity); the
current skill level follows the latest *passed* assessment. Certificates are recorded, verified
(document attached), renewed (new row supersedes) or revoked. Expiring certificates are flagged
and published.

**W4 — Requirements.** Engineers attach requirements (skill ≥ level, valid certification, headcount
per role) to work centers, workstations, machines, machine categories, production operations or
single work orders. Any assignment validates against them.

**W5 — Shifts and rosters.** Define shifts (local start/end, breaks paid/unpaid, crossing midnight
allowed), patterns (cycle of N days, each day a shift or rest), assign employees to a shift or
pattern (regular) or temporarily override (temporary) for a date range. Generation creates
**dated shift instances** in the plant time zone and **roster entries** per employee for a
horizon (job: 14 days ahead; command: any range ≤ 62 days).

**W6 — Attendance.** Devices/integrations push events (clock in/out, break start/end) with an
identifier; supervisors record manual events. Events are validated, matched, deduplicated, stored
raw, and reconciled against roster entries into **attendance records** (late, early departure,
missing clock-out, absent, unscheduled). Corrections add or void events with a reason; the
record is recomputed. Working-time records follow automatically.

**W7 — Working hours.** For every attendance record a working-time record is calculated:
scheduled, attended, breaks, worked, regular, overtime, night minutes + approved adjustments.
Supervisors request adjustments, managers approve them; daily/weekly/monthly summaries are sums.

**W8 — Availability.** Leave/absence/training periods (requested → approved), plus roster, attendance
and assignments produce a time-based availability status per employee.

**W9 — Assignments.** Workstation assignments (default home or time-based) and task assignments
to production work orders (role, planned window) are checked for plant eligibility, employment
status, availability, overlaps and qualifications; an unqualified assignment needs the override
permission and a reason. Operators start/stop task time (labour logs); completion/cancellation of
the work order closes open logs.

### 2.4 Permission catalog (organization migration `0005_workforce_permissions`)

`site` = can be granted for one plant. Owner holds everything.

| Code | Scope | Admin | Factory Mgr | Dept Mgr | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|
| workforce.employee.read (directory, work contact, plants, job) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| workforce.employee.read_private (personal/emergency contact, identifiers, national id ref, birth date) | site | ✓ | ✓ | | | | |
| workforce.employee.create | site | ✓ | ✓ | | | | |
| workforce.employee.update (master data, plants, user link, identifiers) | site | ✓ | ✓ | | | | |
| workforce.employee.lifecycle (activate, deactivate, terminate, rehire, archive) | site | ✓ | ✓ | | | | |
| workforce.employment_history.read | site | ✓ | ✓ | ✓ | | | |
| workforce.catalog.manage (job titles, categories, scales, skills, certification types) | org | ✓ | ✓ | | | | |
| workforce.skill.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| workforce.skill.assess | site | ✓ | ✓ | | ✓ | | |
| workforce.certification.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| workforce.certification.manage (record, renew, revoke) | site | ✓ | ✓ | | ✓ | | |
| workforce.certification.verify | site | ✓ | ✓ | | | | |
| workforce.requirement.manage | site | ✓ | ✓ | | | | |
| workforce.shift.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| workforce.shift.manage (shifts, breaks, patterns, generation) | site | ✓ | ✓ | | | | |
| workforce.shift.assign | site | ✓ | ✓ | | ✓ | | |
| workforce.working_time.read | site | ✓ | ✓ | ✓ | ✓ | | |
| workforce.working_time.adjust (request) | site | ✓ | ✓ | | ✓ | | |
| workforce.working_time.approve | site | ✓ | ✓ | ✓ | | | |
| workforce.availability.read | site | ✓ | ✓ | ✓ | ✓ | | ✓ |
| workforce.availability.manage | site | ✓ | ✓ | ✓ | ✓ | | |
| workforce.availability.approve | site | ✓ | ✓ | ✓ | | | |
| workforce.assignment.manage (workstation assignments) | site | ✓ | ✓ | | ✓ | | |
| workforce.task_assignment.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| workforce.task_assignment.create | site | ✓ | ✓ | | ✓ | | |
| workforce.task_assignment.update (reschedule, reassign, start/stop for others) | site | ✓ | ✓ | | ✓ | | |
| workforce.task_assignment.cancel | site | ✓ | ✓ | | ✓ | | |
| workforce.task_assignment.override (assign without qualification, with reason) | site | ✓ | ✓ | | | | |
| workforce.attendance.read | site | ✓ | ✓ | ✓ | ✓ | | |
| workforce.attendance.record (manual/kiosk events for others) | site | ✓ | ✓ | | ✓ | | |
| workforce.attendance.correct | site | ✓ | ✓ | | ✓ | | |
| workforce.attendance.integration (devices, integrations, API keys) | site | ✓ | ✓ | | | | |
| workforce.attendance.ingest | site | — | — | — | — | — | — |
| workforce.event.read, workforce.audit.read | org | ✓ | ✓ (audit) | | | | ✓ (audit) |

**Self-service** (no permission needed beyond membership): an authenticated user linked to an
employee (`employee.user_id = principal id`) reads their own profile, roster, task assignments,
working time and attendance, starts/stops their own task time and (if the plant allows it via
policy `self_clock_allowed`) clocks in/out. `workforce.attendance.ingest` is held only by
integration principals built from an API key.

---

## 3. Report 3 — PostgreSQL database design

Conventions: UUIDv7 ids from the application, `timestamptz` for instants, `date` for calendar
dates, `time` for shift template times, **integer minutes** for all durations (no floats),
`varchar + CHECK` for controlled values, `version` for optimistic locking, `created_by`/`updated_by`,
`pk_/uq_/fk_/ix_/ck_/ex_` prefixes, no `ON DELETE CASCADE`, JSONB only for snapshots and external
payload metadata. Every table has `tenant_id` (tenant RLS); every plant-owned table has `site_id`
(restrictive `site_scope` RLS). Extension `btree_gist` for exclusion constraints.

### 3.1 ER overview

```mermaid
erDiagram
  SITE_REF ||--o{ EMPLOYEE_SITE : "eligible plant"
  EMPLOYEE ||--|{ EMPLOYEE_SITE : "works in"
  EMPLOYEE ||--o| EMPLOYEE_PRIVATE : "private details"
  EMPLOYEE ||--o{ EMPLOYEE_EMPLOYMENT_EVENT : history
  EMPLOYEE ||--o{ EMPLOYEE_IDENTIFIER : "badge / card / device id"
  EMPLOYEE |o--o{ EMPLOYEE : "reports to"
  MEMBER_REF |o--o| EMPLOYEE : "login (optional)"
  JOB_TITLE |o--o{ EMPLOYEE : ""
  EMPLOYEE_CATEGORY |o--o{ EMPLOYEE : ""
  DEPARTMENT_REF |o--o{ EMPLOYEE : ""
  SKILL_CATEGORY |o--o{ SKILL : ""
  PROFICIENCY_SCALE ||--|{ PROFICIENCY_LEVEL : levels
  PROFICIENCY_SCALE ||--o{ SKILL : "rated on"
  EMPLOYEE ||--o{ EMPLOYEE_SKILL : "current level"
  SKILL ||--o{ EMPLOYEE_SKILL : ""
  EMPLOYEE_SKILL ||--o{ EMPLOYEE_SKILL_ASSESSMENT : history
  CERTIFICATION_TYPE ||--o{ EMPLOYEE_CERTIFICATION : ""
  EMPLOYEE ||--o{ EMPLOYEE_CERTIFICATION : holds
  EMPLOYEE_CERTIFICATION |o--o| EMPLOYEE_CERTIFICATION : renews
  SKILL |o--o{ WORKFORCE_REQUIREMENT : requires
  CERTIFICATION_TYPE |o--o{ WORKFORCE_REQUIREMENT : requires
  SHIFT ||--o{ SHIFT_BREAK : breaks
  SHIFT_PATTERN ||--|{ SHIFT_PATTERN_DAY : cycle
  SHIFT |o--o{ SHIFT_PATTERN_DAY : ""
  SHIFT ||--o{ SHIFT_INSTANCE : "dated"
  EMPLOYEE_SITE ||--o{ EMPLOYEE_SHIFT_ASSIGNMENT : ""
  SHIFT |o--o{ EMPLOYEE_SHIFT_ASSIGNMENT : ""
  SHIFT_PATTERN |o--o{ EMPLOYEE_SHIFT_ASSIGNMENT : ""
  SHIFT_INSTANCE ||--o{ ROSTER_ENTRY : staffed
  EMPLOYEE_SHIFT_ASSIGNMENT ||--o{ ROSTER_ENTRY : generates
  ATTENDANCE_INTEGRATION |o--o{ ATTENDANCE_DEVICE : ""
  ATTENDANCE_DEVICE |o--o{ ATTENDANCE_EVENT : sends
  EMPLOYEE |o--o{ ATTENDANCE_EVENT : "matched"
  ATTENDANCE_EVENT ||--o{ ATTENDANCE_CORRECTION : "voided / added by"
  ROSTER_ENTRY |o--o| ATTENDANCE_RECORD : reconciled
  ATTENDANCE_RECORD ||--|| WORKING_TIME_RECORD : calculated
  WORKING_TIME_RECORD ||--o{ WORKING_TIME_ADJUSTMENT : adjusted
  EMPLOYEE ||--o{ EMPLOYEE_AVAILABILITY_PERIOD : ""
  WORKSTATION_REF ||--o{ EMPLOYEE_WORKSTATION_ASSIGNMENT : ""
  WORK_ORDER_REF |o--o{ EMPLOYEE_TASK_ASSIGNMENT : ""
  EMPLOYEE_TASK_ASSIGNMENT ||--o{ TASK_TIME_LOG : "labour time"
```

### 3.2 Projections (read-only copies, version-guarded upserts)

| Table | Source | Columns |
|---|---|---|
| `site_ref` | `mom.organization.site.state.v1` | code, name, **time_zone**, status |
| `department_ref` | `mom.organization.department.state.v1` | site_id, code, name, status |
| `member_ref` | `mom.organization.member.events.v1` (joined / status_changed) | user_id, status (`uq (tenant_id, user_id)`) |
| `work_center_ref` | `mom.resources.work_center.state.v1` | site_id, code, name, status |
| `workstation_ref` | `mom.resources.workstation.state.v1` | site_id, work_center_id, code, name, status, availability |
| `machine_ref` | `mom.resources.machine.state.v1` | site_id, code, name, category_id, lifecycle_status, workstations jsonb |
| `work_order_ref` | `mom.production.work_order.state.v1` (**new**) | site_id, order_id, order_number, operation_id, work_order_number, work_center_id, workstation_id, status, planned/actual start/end |

All carry `uq (tenant_id, id)`; plant-owned ones also `uq (tenant_id, site_id, id)` as FK targets.

### 3.3 Catalogs (organization-level)

| Table | Columns | Constraints |
|---|---|---|
| `job_title` | code, name, description, status, version, audit | `uq (tenant_id, code)`, `uq (tenant_id, id)` |
| `employee_category` | code, name, description, **category_kind** (`operator, technician, supervisor, manager, inspector, logistics, administrative, other`), status | same. Kind drives dashboard counts (operators, technicians); names are free |
| `skill_category` | code, name, description, status | same |
| `proficiency_scale` | code, name, description, status | same |
| `proficiency_level` | scale_id, rank (1..20), code, name, description | `uq (scale_id, rank)`, `uq (scale_id, code)`; FK scale. Ranks make levels of any scale comparable inside the scale (Beginner=1 … Expert=4, or 1..5) |
| `skill` | code, name, description, skill_category_id, proficiency_scale_id, reassessment_months null, status | `uq (tenant_id, code)`; FKs |
| `certification_type` | code, name, description, issuing_authority, validity_months null, renewal_warning_days (default 30), status | `uq (tenant_id, code)`; `ck validity_months > 0` |

Nothing is hard-coded: the prompt's lists are offered as suggestions in the UI only.

### 3.4 Employee registry

| Table | Columns | Constraints |
|---|---|---|
| `number_sequence` | tenant_id, sequence_key, next_value | PK (tenant_id, key) |
| `employee` | id, tenant_id, employee_number, first_name, last_name, preferred_name, work_email, work_phone, employment_type (`full_time, part_time, temporary, contractor, apprentice, seasonal, other`), employment_status (`onboarding, active, inactive, terminated, archived`), job_title_id, employee_category_id, department_id, **primary_site_id**, reporting_manager_id, employment_start_date, employment_end_date, user_id null, profile_photo_path, notes, version, audit | `uq (tenant_id, employee_number)`, `uq (tenant_id, id)`, **partial `uq (tenant_id, user_id)`** (one employee per login), FKs to catalogs and `department_ref` (tenant), **FK `(tenant_id, id, primary_site_id) → employee_site` DEFERRABLE** (primary plant must be a membership), FK manager `(tenant_id, reporting_manager_id) → employee`, `ck manager ≠ id`, `ck end ≥ start`, `ck terminated/archived ⇒ end date` |
| `employee_site` | id, tenant_id, site_id, employee_id, status (`active, ended`), start_date, end_date, created_at, created_by, ended_by | **`uq (tenant_id, employee_id, site_id)`** = FK target for every plant-owned row of an employee; FK site_ref, FK employee; `ck end ≥ start` |
| `employee_private` | employee_id (PK), tenant_id, site_id (= primary plant, kept in step), personal_email, personal_phone, address, date_of_birth, national_id_reference, emergency_contact_name, emergency_contact_phone, emergency_contact_relationship, version, updated_at, updated_by | FK employee; site RLS; read only with `read_private` |
| `employee_employment_event` | id, tenant_id, employee_id, event_type (`hired, activated, deactivated, terminated, rehired, archived, job_title_changed, department_changed, category_changed, employment_type_changed, manager_changed, site_added, site_ended, primary_site_changed, user_linked, user_unlinked`), effective_date, details jsonb (from/to ids and labels), reason, recorded_by, recorded_at | append-only; index (employee_id, effective_date) |
| `employee_identifier` | id, tenant_id, employee_id, identifier_type (`badge, rfid, nfc, biometric_enrollment, device_user, external_hr, other`), value, integration_id null, status (`active, revoked`), valid_from, revoked_at, created_by, created_at | **partial `uq (tenant_id, identifier_type, value, COALESCE(integration_id, nil)) WHERE status='active'`** (one active owner per badge); no biometric data — `biometric_enrollment` is the device's enrolment *number* |

**Employee ↔ user.** `employee.user_id` is the Supabase auth user id (= principal id). It is optional,
unique per organization, and must belong to an active member (`member_ref`) when linked. Admin
members without an employee record and badge-only operators without a login are both normal.
Profiles stay in Platform Core; workforce never stores credentials.

**Plant visibility.** `employee` is organization-level but visible only through plants: a custom
restrictive policy admits a row when `app.site_ids = '*'` or the employee has an `employee_site`
row in scope. Plant-owned children use the normal `site_scope` policy.

### 3.5 Skills, certifications, requirements

| Table | Columns | Constraints |
|---|---|---|
| `employee_skill` | id, tenant_id, employee_id, skill_id, level_rank, status (`active, lapsed, revoked`), last_assessed_at, last_result, valid_until date null, last_assessment_id, version, updated_at | `uq (employee_id, skill_id)`; FKs; written only by the assessment/revoke commands |
| `employee_skill_assessment` | id, tenant_id, site_id, employee_id, skill_id, level_rank, result (`passed, failed, provisional`), method (`observation, practical_test, written_test, training_completion, declaration, imported`), assessed_at, assessor_user_id, assessor_name, valid_until, training_reference, notes, recorded_by, created_at | append-only; FK `(tenant_id, site_id, employee_id) → employee_site`; level must exist in the skill's scale (checked in transaction) |
| `employee_certification` | id, tenant_id, site_id, employee_id, certification_type_id, certificate_number, issued_by, issued_on, expires_on, verification_status (`pending, verified, rejected`), verified_by, verified_at, document_id, status (`active, superseded, revoked`), renews_certification_id, revoked_reason, expiry_warned_at, expired_notified_at, notes, version, audit | FK employee_site, type; **partial `uq (renews_certification_id)`** (a certificate is renewed once); `ck expires_on ≥ issued_on`; validity is computed (§4.3) |
| `workforce_requirement` | id, tenant_id, site_id null, target_type (`work_center, workstation, machine, machine_category, production_operation, work_order`), target_id, requirement_type (`skill, certification, headcount`), skill_id, min_level_rank, certification_type_id, assignment_role null (null = any role), quantity, is_mandatory, notes, status, version, audit | `ck` shape per type (skill ⇒ skill_id + rank; certification ⇒ type; headcount ⇒ role + quantity ≥ 1); partial uniques per (target, skill/cert/role) when active |

### 3.6 Shifts, patterns, instances, rosters

| Table | Columns | Constraints |
|---|---|---|
| `shift` | id, tenant_id, site_id, code, name, start_time time, end_time time, crosses_midnight, duration_minutes, department_id null, color, status, version, audit | `uq (tenant_id, site_id, code)`; **`ck crosses_midnight = (end_time <= start_time)`**; `ck duration_minutes` matches times (1..1440) |
| `shift_break` | id, tenant_id, site_id, shift_id, name, start_offset_minutes, duration_minutes, is_paid, sequence | FK shift (same plant); `ck offset ≥ 0, duration > 0`; replaced as a set when the shift changes (template data; instances keep a snapshot) |
| `shift_pattern` | id, tenant_id, site_id, code, name, description, cycle_length_days (1..56), status, version, audit | `uq (tenant_id, site_id, code)` |
| `shift_pattern_day` | tenant_id, site_id, pattern_id, day_number, shift_id null | PK (pattern_id, day_number); `ck 1 ≤ day`; rest day = no shift; FK shift same plant |
| `shift_instance` | id, tenant_id, site_id, shift_id, work_date, starts_at, ends_at, time_zone, planned_minutes, paid_break_minutes, unpaid_break_minutes, breaks jsonb (snapshot with instants), status (`scheduled, cancelled`), created_at | **`uq (shift_id, work_date)`** (idempotent generation); `ck ends_at > starts_at` |
| `employee_shift_assignment` | id, tenant_id, site_id, employee_id, assignment_type (`regular, temporary`), shift_id null, shift_pattern_id null, pattern_anchor_date, effective_from, effective_to null, status (`active, cancelled`), reason, version, audit | exactly one of shift / pattern; FK employee_site; **`EXCLUDE USING gist (employee_id WITH =, daterange(effective_from, effective_to, '[]') WITH &&) WHERE (status='active' AND assignment_type='regular')`** and the same for temporary — a temporary assignment overrides regular ones on its dates |
| `roster_entry` | id, tenant_id, site_id, employee_id, shift_instance_id, work_date, starts_at, ends_at, source_assignment_id, status (`scheduled, cancelled`), created_at, updated_at | FK employee_site, instance, assignment; **partial `uq (employee_id, shift_instance_id) WHERE scheduled`**; **`EXCLUDE (employee_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE status='scheduled'`** — nobody is rostered on overlapping shifts, even across plants |

### 3.7 Working time

| Table | Columns | Constraints |
|---|---|---|
| `working_time_policy` | id, tenant_id, site_id null (null = organization default), code, name, overtime_basis (`none, shift, daily`), daily_regular_minutes, weekly_regular_minutes, night_start time, night_end time, late_grace_minutes, early_leave_grace_minutes, clock_in_window_minutes, clock_out_window_minutes, missing_clock_out_after_minutes, rounding_minutes, self_clock_allowed, status, version, audit | partial `uq (tenant_id, site_id) WHERE active` + one active organization default; `ck` ranges |
| `working_time_record` | id, tenant_id, site_id, employee_id, attendance_record_id, work_date, scheduled_minutes, attended_minutes, paid_break_minutes, unpaid_break_minutes, worked_minutes, regular_minutes, overtime_minutes, night_minutes, adjustment_minutes, status (`open, approved`), approved_by, approved_at, calculated_at, calculation_version, policy_id | **`uq (attendance_record_id)`** (no duplicates); `ck` non-negative and `worked = regular + overtime`; **written only by the calculation** (app role can update only those columns through the command path) |
| `working_time_adjustment` | id, tenant_id, site_id, employee_id, working_time_record_id, category (`regular, overtime, night, unpaid_break`), minutes (signed, ≠ 0, |m| ≤ 1440), reason, status (`requested, approved, rejected`), requested_by, requested_at, decided_by, decided_at, decision_note | append-only + UPDATE(status, decided_*) |

### 3.8 Availability

| Table | Columns | Constraints |
|---|---|---|
| `employee_availability_period` | id, tenant_id, site_id, employee_id, availability_type (`leave, absence, training, temporarily_unavailable, restricted, other`), start_at, end_at, is_planned, reason, source_type (`manual, hr_integration, attendance, system`), source_reference, approval_status (`requested, approved, rejected, cancelled`), decided_by, decided_at, version, audit | `ck end > start`; **`EXCLUDE (employee_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE approval_status='approved' AND availability_type <> 'restricted'`** |

### 3.9 Assignments

| Table | Columns | Constraints |
|---|---|---|
| `employee_workstation_assignment` | id, tenant_id, site_id, employee_id, workstation_id, work_center_id, assignment_type (`default, scheduled, training`), start_at, end_at null, status (`active, ended, cancelled`), qualification_status (`qualified, overridden, not_required`), qualification jsonb, override_reason, reason, assigned_by, ended_by, ended_at, version, created_at, updated_at | FK employee_site, `(tenant_id, site_id, workstation_id) → workstation_ref`; **partial `uq (employee_id) WHERE default AND active`** (one home workstation); **`EXCLUDE (employee_id WITH =, tstzrange(start_at, end_at) WITH &&) WHERE status='active' AND assignment_type <> 'default'`** |
| `employee_task_assignment` | id, tenant_id, site_id, employee_id, task_source (`production, maintenance, other`), work_order_id null, production_order_id, operation_id, workstation_id, external_reference, assignment_role (`operator, setup_technician, supervisor, inspector, technician, assistant, trainee, other`), responsibility, is_exclusive, planned_start_at, planned_end_at, actual_start_at, actual_end_at, worked_minutes, status (`planned, in_progress, paused, completed, cancelled`), qualification_status, qualification jsonb, override_reason, replaces_assignment_id, cancel_reason, assigned_by, version, audit | production ⇒ `FK (tenant_id, site_id, work_order_id) → work_order_ref`; other sources ⇒ external_reference; FK employee_site; `ck planned_end > planned_start`; **`EXCLUDE (employee_id WITH =, tstzrange(planned_start_at, planned_end_at) WITH &&) WHERE is_exclusive AND status IN ('planned','in_progress','paused')`**; partial `uq (employee_id, work_order_id, assignment_role)` while open |
| `task_time_log` | id, tenant_id, site_id, employee_id, task_assignment_id, started_at, ended_at null, minutes, source (`user, supervisor, production_event, system`), created_at, ended_by | **partial `uq (employee_id) WHERE ended_at IS NULL`** (one running log per person); `EXCLUDE (employee_id, tstzrange)`; append + UPDATE(ended_at, minutes, ended_by) |

### 3.10 Attendance

| Table | Columns | Constraints |
|---|---|---|
| `attendance_integration` | id, tenant_id, site_id, code, name, provider, integration_type (`rest_api, webhook, file_import, device_gateway, hr_system`), configuration jsonb (non-secret), key_hash, key_hint, status (`active, revoked`), last_used_at, last_sync_at, version, audit | `uq (tenant_id, code)`; the secret is never stored (SHA-256 hash, constant-time compare) |
| `attendance_device` | id, tenant_id, site_id, integration_id null, device_code, name, device_type (`biometric_fingerprint, facial_recognition, rfid_reader, nfc_reader, access_control, terminal, mobile, other`), manufacturer, model, serial_number, location_description, status (`active, inactive, retired`), last_seen_at, version, audit | `uq (tenant_id, device_code)`; FK integration same plant |
| `attendance_event` | id, tenant_id, site_id, employee_id null, integration_id null, device_id null, event_type (`clock_in, clock_out, break_start, break_end`), occurred_at, received_at, identifier_type, identifier_value, external_event_id, source_type (`device, integration, manual, self_service, correction, import`), match_status (`matched, unmatched`), validation_status (`valid, duplicate, invalid_time`), validation_note, recorded_by, created_at | **append-only**; **partial `uq (tenant_id, integration_id, external_event_id)`** (exact retransmissions are idempotent); index (employee_id, occurred_at) |
| `attendance_correction` | id, tenant_id, site_id, employee_id, correction_type (`add_event, void_event, match_event`), event_id, new_event_id, reason, corrected_by, corrected_at | append-only; `uq (event_id) WHERE void` |
| `attendance_record` | id, tenant_id, site_id, employee_id, roster_entry_id null, shift_instance_id null, work_date, scheduled_start_at, scheduled_end_at, clock_in_at, clock_out_at, clock_in_event_id, clock_out_event_id, status (`present, late, incomplete, absent, on_leave, unscheduled, pending`), late_minutes, early_departure_minutes, attended_minutes, break_minutes, exceptions text[], event_count, is_corrected, reconciled_at, version | **partial `uq (roster_entry_id)`**, **partial `uq (employee_id, work_date) WHERE roster_entry_id IS NULL`**; written only by reconciliation |
| `attendance_sync_log` | id, tenant_id, site_id, integration_id, started_at, finished_at, received, accepted, duplicates, invalid, unmatched, status (`completed, partial, failed`), error | append-only |

### 3.11 RLS and grants

All tables: `tenant_isolation` + `system_access`. Plant-owned tables (everything with `site_id`
except `workforce_requirement`, whose site is optional): restrictive `site_scope`. `employee`:
custom restrictive `employee_site_scope` (§3.4). Ledgers (`employee_employment_event`,
`employee_skill_assessment`, `attendance_event`, `attendance_correction`, `attendance_sync_log`)
are append-only; `working_time_adjustment`, `task_time_log`, `employee_identifier`,
`employee_site` get column-limited UPDATE. No DELETE grants except `shift_break` and
`shift_pattern_day` (template rows replaced as a set).

---

## 4. Report 4 — Workforce business logic

### 4.1 Employee lifecycle

| Action | From → To | Side effects |
|---|---|---|
| register | — → onboarding / active | employee_site rows, `hired` event, number generated if missing |
| activate | onboarding, inactive → active | `activated` |
| deactivate | active, onboarding → inactive | reason; future roster entries kept (supervisor decides) |
| terminate | onboarding, active, inactive → terminated | end date (default today) + reason; **ends** regular/temporary shift assignments after the end date (cancels future roster entries), ends workstation assignments, cancels planned task assignments, revokes identifiers, unlinks nothing else |
| rehire | terminated → active | new start date, clears end date, `rehired` event |
| archive | terminated → archived | read-only afterwards |

Only `active` employees can be assigned or rostered (`EMPLOYEE_NOT_ACTIVE`). Employees with history
are never deleted (no DELETE grant at all).

### 4.2 Skills and proficiency

- A skill belongs to one proficiency scale; levels are ordered by `rank`. Requirements specify
  `min_level_rank` in the same scale, so "Advanced" and "Level 3" never get compared across scales.
- `RecordSkillAssessment` inserts the history row; on `passed`/`provisional` the current
  `employee_skill` takes its level, date and validity; `failed` keeps the previous level (history
  shows the attempt). `RevokeSkill` sets status `revoked` (reason, transition log).
- A skill qualifies when status `active` and (`valid_until` is null or ≥ the check date).
  `reassessment_months` on the skill sets a default `valid_until`.

### 4.3 Certification validity

Valid on day *d* ⇔ `status = active` ∧ `verification_status = verified` ∧ `issued_on ≤ d` ∧
(`expires_on` null ∨ `expires_on ≥ d`). Pending or rejected verification, revoked, superseded and
expired certificates **never** qualify. Expiry default: `issued_on + validity_months`. Renewal:
new row, old row → `superseded`, chain via `renews_certification_id`. Derived display status:
`valid`, `expiring` (≤ warning days), `expired`, `pending_verification`, `rejected`, `revoked`,
`superseded`. The maintenance job publishes `certification.expiring` / `certification.expired`
once per certificate (flags `expiry_warned_at`, `expired_notified_at`).

### 4.4 Qualification validation

`qualify(employee, target, window, role)` collects active requirements of the target chain:

- work order → its `work_order`, `production_operation` (operation id), `workstation`,
  `work_center` requirements, plus `machine` and `machine_category` requirements of machines
  assigned (primary/secondary) to the workstation;
- workstation → `workstation`, its `work_center`, machines and machine categories.

Requirements with a role apply only to that role. For each mandatory skill/certification it
reports `met` / `missing` / `insufficient_level` / `expired` / `not_verified` evaluated at the
window start **and** end (a certificate expiring mid-task fails). Result: `qualified`,
`not_qualified` (with reasons), `not_required`. Assignment with `not_qualified` needs
`workforce.task_assignment.override` and `override_reason` (stored with the snapshot), otherwise
`NOT_QUALIFIED` (422). Headcount requirements are reported as coverage, not enforced.

### 4.5 Shift instance generation and rosters (time architecture)

- Shift templates hold **local** times; instances hold **instants**. For plant time zone *tz*,
  shift *s* and local date *D*: `starts_at = zoned(D, s.start_time, tz)`,
  `ends_at = zoned(D + (crosses_midnight ? 1 : 0), s.end_time, tz)`. Non-existent local times (DST
  gap) move forward by the gap; ambiguous ones (DST overlap) take the earlier instant. Actual
  duration therefore follows DST (an 8 h night shift may be 7 or 9 h on transition nights).
- Breaks are snapshot into the instance as instants (start offset from `starts_at`). Planned
  minutes = duration − unpaid breaks.
- `work_date` of an instance = local date on which it starts. Attendance and working time use the
  instance's `work_date`, so a night shift 22:00–06:00 belongs to the day it started.
- Generation (`GenerateShiftInstances {site_id, from, to}` ≤ 62 days, and the job for 14 days
  ahead) is idempotent (`ON CONFLICT (shift_id, work_date) DO NOTHING`) and then **rebuilds roster
  entries for future dates only** (past entries are history and never change).
- Roster resolution per employee and date: active temporary assignment covering the date, else
  active regular assignment; shift assignment → that shift every day; pattern assignment →
  `day = ((date − anchor) mod cycle) + 1`, rest day → no entry. Entries for an instance that is
  cancelled are cancelled.
- Changing assignments re-runs roster resolution from `max(today, effective_from)`; the roster
  exclusion constraint rejects overlapping shifts (`ROSTER_CONFLICT`).

### 4.6 Attendance reconciliation (repeatable)

Inputs per employee and work-date window: roster entries, *valid, matched, non-voided* events,
policy. Deterministic algorithm (same inputs → same records):

1. Each event is attached to the roster entry whose window
   `[starts_at − clock_in_window, ends_at + clock_out_window]` contains it (closest start if two).
   Remaining events form **unscheduled** groups by local date.
2. `clock_in` = earliest clock-in; `clock_out` = latest clock-out after it. Break pairs sum to
   `break_minutes`.
3. Status: no events and entry ended → `absent` (or `on_leave` if an approved leave/absence
   period covers the start); clock-in only and `ends_at + missing_clock_out_after` passed →
   `incomplete` (`missing_clock_out`); clock-out only → `incomplete` (`missing_clock_in`);
   late beyond grace → `late` (`late_arrival`); early beyond grace → exception `early_departure`;
   otherwise `present`; future/running → `pending`.
4. `attended_minutes` = clock_out − clock_in (0 when incomplete).
5. Upsert the attendance record (unique keys), then recalculate its working-time record.

Out-of-order events are fine (step 1 sorts). Duplicates: same employee + event type within 60 s
of a valid event → `duplicate`, ignored. Timestamps > 5 min in the future or > 31 days old →
`invalid_time`. Exact retransmission of an integration's `external_event_id` → no new row.
Reconciliation runs after ingestion, manual events, corrections, by command
(`POST /workforce/attendance/reconcile`) and in the job (last 2 days); it locks the employee row
(`FOR UPDATE`) so concurrent runs serialise.

### 4.7 Working-time calculation

From the attendance record and the active policy (site policy, else organization default, else
built-in: shift basis, 480 min/day, night 22:00–06:00, grace 5 min):

| Measure | Definition |
|---|---|
| scheduled | instance planned minutes (0 when unscheduled) |
| attended | clock_out − clock_in |
| unpaid break | recorded break minutes, else the instance's unpaid break minutes that fall inside the attended interval |
| paid break | instance paid break minutes inside the attended interval |
| worked | attended − unpaid break (≥ 0), rounded down to `rounding_minutes` |
| overtime | basis `shift`: worked − scheduled (unscheduled work = all overtime); `daily`: worked beyond `daily_regular_minutes` across the employee's records of that work date; `none`: 0 |
| regular | worked − overtime |
| night | worked minutes inside the local night window |
| adjustment | Σ approved adjustments (reported separately; totals = calculated + adjustments) |

Weekly overtime (`weekly_regular_minutes`) is reported in summaries, not split per record.
Productive task time = Σ `task_time_log` minutes — a separate measure. Approved records are not
recalculated (`approved` freezes; later corrections go through adjustments).

### 4.8 Availability

For employee *e* and window *W*: segments of `off_shift` (no roster entry), `on_leave`, `absent`,
`training`, `unavailable`, `restricted` (approved periods), `assigned` (exclusive task or
scheduled workstation assignment), `absent` (attendance record absent), else `available`.
Precedence: leave/absence/training/unavailable > absent (attendance) > assigned > restricted >
available > off_shift. "Now" status uses the current instant. Planned vs unexpected:
`is_planned` on periods; attendance absences are unexpected.

### 4.9 Assignment conflict prevention

Checks in the command transaction (employee row locked `FOR UPDATE`): employee `active`, plant
membership `active` (`EMPLOYEE_NOT_IN_PLANT`), target active and in the same plant, no approved
unavailability overlapping (`EMPLOYEE_UNAVAILABLE`), no overlapping exclusive assignment
(`ASSIGNMENT_CONFLICT`), qualification (§4.4). The exclusion constraints are the last line of
defence under concurrency (two supervisors assigning the same operator at the same time: one
commits, the other gets `ASSIGNMENT_CONFLICT`). Being off-shift is a **warning**
(`warnings: ['off_shift']`), not an error.

### 4.10 Task assignment lifecycle

`planned → in_progress ⇄ paused → completed`, `planned|paused → cancelled` (reason). Start opens a
`task_time_log` (closing any other running log of that employee — one running log per person),
pause/complete close it; `worked_minutes` = Σ logs. Reassign = cancel + new assignment with
`replaces_assignment_id`. Work-order events: `completed`, `cancelled`, `rejected` close running
logs at the event time and complete (or cancel never-started) assignments.

### 4.11 Corrections

- Attendance: add a missing event or void a wrong one (`attendance_correction`, reason required,
  `workforce.attendance.correct`); raw events never change; record is re-reconciled and flagged
  `is_corrected`.
- Working time: adjustment requested (reason) → approved/rejected by someone else
  (`SELF_APPROVAL`); only approved adjustments count.
- Employment data: effective-dated events; skills: new assessment; certificates: renew/revoke.

---

## 5. Report 5 — Backend and API design

All endpoints under **`/api/v1/workforce`** (gateway → workforce-service). JSON, `X-Organization-Id`,
RFC 9457 problems with stable codes, `Idempotency-Key` on every command, `If-Match` on mutations
of versioned records, keyset pagination, `?dry_run=true`. Reads run in a transaction scoped to the
plants where the caller holds the read permission.

### 5.1 Endpoints

| Area | Method & path | Permission |
|---|---|---|
| Catalogs | GET/POST `/job-titles`, `/employee-categories`, `/skill-categories`, `/proficiency-scales` (with levels), `/skills`, `/certification-types`; PATCH `/{kind}/{id}`; POST `/{kind}/{id}/activate\|deactivate` | employee.read (any plant) / catalog.manage |
| Employees | GET `/employees` (site, department, category, kind, job title, status, skill, q, cursor) · POST · GET/PATCH `/employees/{id}` · POST `/employees/{id}/activate\|deactivate\|terminate\|rehire\|archive` | employee.read / create / update / lifecycle |
| | GET/PUT `/employees/{id}/private` | read_private / update |
| | POST `/employees/{id}/sites` · POST `/employees/{id}/sites/{siteId}/end` · POST `/employees/{id}/primary-site` | update |
| | POST `/employees/{id}/user-link` · DELETE-like POST `/employees/{id}/user-link/remove` | update |
| | GET/POST `/employees/{id}/identifiers` · POST `/identifiers/{iid}/revoke` | read_private / update |
| | GET `/employees/{id}/employment-history` · GET `/employees/{id}/history` (transition log) | employment_history.read |
| Skills | GET `/employees/{id}/skills` · POST `/employees/{id}/skill-assessments` · GET `/employees/{id}/skill-assessments` · POST `/employees/{id}/skills/{skillId}/revoke` · GET `/skill-matrix` | skill.read / assess |
| Certifications | GET `/employees/{id}/certifications` · POST · POST `/certifications/{cid}/verify\|reject\|renew\|revoke` · GET `/certifications/expiring?days=` | certification.read / manage / verify |
| Qualification | GET `/employees/{id}/qualification-status` · POST `/qualification-check` {employee_ids?, target_type, target_id, role, from, to} · POST `/qualified-employees` (find qualified + available) | skill.read |
| Requirements | GET/POST `/requirements` · PATCH · POST `/{id}/activate\|deactivate` | skill.read / requirement.manage |
| Shifts | GET/POST `/shifts` · PATCH `/shifts/{id}` (incl. breaks) · POST `/shifts/{id}/activate\|deactivate` · GET/POST `/shift-patterns` · PATCH · POST actions | shift.read / manage |
| | GET `/shift-instances?site&from&to` · POST `/shift-instances/generate` · POST `/shift-instances/{id}/cancel` | shift.read / manage |
| | GET `/employees/{id}/shift-assignments` · POST · POST `/shift-assignments/{aid}/end\|cancel` · GET `/roster?site&from&to&shift_id&department` | shift.read / assign |
| Working time | GET `/working-hours?site&employee&from&to` · GET `/working-hours/summary?group=day\|week\|month` · POST `/working-hours/{id}/approve` · POST `/working-hours/adjustments` · POST `/adjustments/{id}/approve\|reject` · GET `/adjustments?status` | working_time.read / approve / adjust |
| Availability | GET `/availability?site&from&to&shift&department` · GET `/employees/{id}/availability` · GET/POST `/employees/{id}/availability-periods` · PATCH · POST `/availability-periods/{id}/approve\|reject\|cancel` | availability.read / manage / approve |
| Workstation assignments | GET `/workstations/{id}/employees` · GET `/employees/{id}/workstation-assignments` · POST · POST `/workstation-assignments/{id}/end\|cancel` | employee.read / assignment.manage |
| Task assignments | GET `/work-orders/{id}/assignments` · POST · GET `/work-orders/{id}/workforce` (requirements + coverage) · GET `/employees/{id}/task-assignments` · GET `/task-assignments?site&status&from&to` · PATCH `/task-assignments/{id}` · POST `/task-assignments/{id}/start\|pause\|complete\|cancel\|reassign` · GET `/task-assignments/{id}/time-logs` | task_assignment.* (self start/pause/complete allowed) |
| Attendance | GET `/attendance?site&date&status&exceptions` · GET `/employees/{id}/attendance` · GET `/attendance/events?…` · POST `/attendance/events` (manual) · POST `/attendance/clock` (self) · POST `/attendance/reconcile` · POST `/attendance/corrections` · GET `/attendance/exceptions` | attendance.read / record / correct |
| | GET/POST `/attendance/devices` · PATCH · actions · GET/POST `/attendance/integrations` (key once) · POST `/{id}/rotate-key\|revoke` · GET `/attendance/sync-logs` | attendance.integration |
| | **POST `/integrations/attendance`** (public, API key) | `X-Api-Key: <integration id>.<secret>` |
| Dashboard / self | GET `/dashboard?site&department&category` · GET `/me` (own employee, roster, tasks, attendance, hours) | employee.read / authenticated |

### 5.2 Transactions, concurrency, idempotency

Every command is one transaction (audit, transition log, outbox). Assignment, roster, attendance
reconciliation and labour-log commands lock the employee row (`SELECT … FOR UPDATE`), so per-person
operations serialise; exclusion constraints stop overlaps that slip through; `23P01` (exclusion
violation) maps to `409 ASSIGNMENT_CONFLICT` / `ROSTER_CONFLICT` / `AVAILABILITY_CONFLICT`.
Commands are idempotent by `Idempotency-Key`; attendance ingestion by
`(integration, external_event_id)`; generation by unique keys; consumers by inbox.

### 5.3 Attendance ingestion boundary

Devices and HR/T&A systems never talk to Supabase or Kafka. They (or an on-site gateway) call
`POST /api/v1/workforce/integrations/attendance` over HTTPS with `X-Api-Key` (256-bit secret,
stored as SHA-256, constant-time compare, rotatable, revocable) and `X-Organization-Id`. A batch
(≤ 500 events) carries `{external_event_id?, device_code?, identifier_type, identifier_value |
employee_number, event_type, occurred_at}`; the response lists accepted / duplicate / invalid /
unmatched per event. One sync-log row per batch. Scheduled pulls and file imports post the same
batches. Rate limit 10 req/s per integration.

### 5.4 Error codes (new)

`EMPLOYEE_NOT_FOUND`, `EMPLOYEE_NUMBER_EXISTS`, `EMPLOYEE_NOT_ACTIVE`, `EMPLOYEE_NOT_IN_PLANT`,
`USER_NOT_MEMBER`, `USER_ALREADY_LINKED`, `MANAGER_CYCLE`, `PRIMARY_SITE_REQUIRED`, `CODE_EXISTS`,
`INACTIVE`, `LEVEL_NOT_IN_SCALE`, `CERTIFICATION_NOT_ACTIVE`, `ALREADY_RENEWED`, `SHIFT_INVALID`,
`PATTERN_INVALID`, `RANGE_TOO_LARGE`, `ROSTER_CONFLICT`, `SHIFT_ASSIGNMENT_CONFLICT`,
`AVAILABILITY_CONFLICT`, `EMPLOYEE_UNAVAILABLE`, `ASSIGNMENT_CONFLICT`, `NOT_QUALIFIED`,
`WORK_ORDER_NOT_OPEN`, `WRONG_PLANT`, `TASK_NOT_STARTABLE`, `IDENTIFIER_IN_USE`,
`SELF_APPROVAL`, `RECORD_APPROVED`, `EVENT_ALREADY_VOIDED`, `INVALID_API_KEY`, `BATCH_TOO_LARGE`,
`RATE_LIMITED`, `SELF_SERVICE_NOT_LINKED`, `SELF_CLOCK_DISABLED`, `REASON_REQUIRED`.

### 5.5 Events (outbox → Kafka, `mom.workforce.<entity>.<event>.v1`)

| Event | Prompt name |
|---|---|
| employee.registered, updated, activated, deactivated, terminated, rehired, archived, **employee.state** (compacted: number, names, status, plants, category kind, job title, department, user id) | EmployeeRegistered, EmployeeActivated, EmployeeDeactivated |
| employee.skill_updated, certification_added, certification_renewed, certification_verified, certification_revoked, certification_expiring, certification_expired | EmployeeSkillUpdated, EmployeeCertificationAdded, EmployeeCertificationExpired |
| employee.shift_assigned, shift_assignment_changed | EmployeeShiftAssigned, EmployeeShiftChanged |
| employee.availability_changed | EmployeeAvailabilityChanged |
| attendance.events_received (per batch / manual), attendance.record_reconciled | AttendanceEventReceived, AttendanceRecordReconciled |
| working_time.recorded, working_time.approved, working_time.adjusted | WorkingHoursRecorded |
| workstation_assignment.assigned, ended | WorkstationAssigned |
| task_assignment.assigned, changed, started, paused, completed, cancelled | ProductionTaskAssigned, ProductionTaskAssignmentChanged, ProductionTaskAssignmentCompleted |

---

## 6. Report 6 — Frontend plan

Navigation group **Workforce**: Workforce dashboard, Employees, Qualifications, Shifts & roster,
Attendance, Working hours, Availability, Assignments, Workforce settings, My work.

| Screen | Route | Contents |
|---|---|---|
| Dashboard | /workforce | KPIs (total, active, operators, technicians, on shift now, available now, on tasks, absent today, on leave, expired certs, expiring certs), distribution by department / plant / shift, current allocation table; filters plant, department, category |
| Employee registry | /workforce/employees | Search, filters (plant, department, job title, category, status, skill), paged list, register modal |
| Employee detail | /workforce/employees/$employeeId | Header + lifecycle actions; tabs: Overview, Employment (plants, history, private details if permitted, identifiers, user link), Skills, Certifications, Shifts, Working hours, Availability, Workstations, Tasks, Attendance, Documents, History |
| Qualifications | /workforce/qualifications | Skill matrix (employees × skills, level), certification expiry monitor, requirements registry |
| Shifts & roster | /workforce/shifts | Shift registry (with breaks), patterns editor, instance generation, roster calendar (week view by shift), assignment dialogs |
| Attendance | /workforce/attendance | Daily attendance with exception chips (late, missing clock-out, absent), raw events, manual event / correction dialogs, devices and integrations (key shown once), sync logs |
| Working hours | /workforce/working-hours | Records with scheduled vs worked vs overtime, day/week/month summaries, adjustments queue (approve/reject) |
| Availability | /workforce/availability | Availability board (now / window, by shift and department), periods list with approvals |
| Assignments | /workforce/assignments | Workstation workforce view + assign; work-order workforce view (requirements, coverage, assigned people, qualified candidates) + assign/start/complete |
| Settings | /workforce/settings | Catalogs, proficiency scales, working-time policies |
| My work | /workforce/me | Operator view: today's shift, my tasks with Start/Pause/Complete, clock in/out, my hours |

Shop-floor rules: large actions, plain errors, statuses as colour + text, no administrative data
on "My work".

---

## 7. Report 7 — Integration design

### 7.1 Platform Core

| Need | Interface |
|---|---|
| Plants, time zones, departments | `site.state`, `department.state` → projections |
| Login link | `member.events` → `member_ref`; `employee.user_id` = auth user id; `/workforce/me` resolves the caller's employee |
| Permissions | Catalog + system-role grants by organization migration `0005` and `SYSTEM_ROLES` |
| Documents | `entity_type='employee'` / `'employee_certification'`, `document_id` on certificates |
| Audit | Command audit per service (`/api/v1/workforce/audit`) |

### 7.2 Production Management

| Need | Interface |
|---|---|
| Work orders as references | Production publishes **`mom.production.work_order.state.v1`** → `work_order_ref` |
| Workforce requirements of operations / work orders | `workforce_requirement` with `target_type = production_operation \| work_order \| workstation \| work_center` |
| Assign employees to work orders | `POST /workforce/work-orders/{id}/assignments` (qualification + availability + overlap checks) |
| Who worked on a work order | `GET /workforce/work-orders/{id}/assignments` (planned/actual, time logs); events `task_assignment.*` |
| Execution closes labour | Workforce consumes `mom.production.work_order.events.v1` (completed / cancelled / rejected) |
| Availability for planning | `GET /workforce/availability`, `POST /workforce/qualified-employees`, roster and capacity by shift (`GET /workforce/roster`, dashboard by shift) |
| Planning's crew bookings (added with module I) | Consumer `workforce.planning-reservations` keeps the crew of each published schedule (`mom.planning.schedule.{published,released}.v1`) in `planning_employee_reservation` (migration `0003_planning_reservations`); `GET /workforce/employees/{id}/planning-load` lists them with clashes against approved absences and exclusive tasks for other work. Bookings are not task assignments, but an exclusive task over a booking for another order needs an `override_reason` (409 `PLANNING_BOOKING_CONFLICT` otherwise); see I-planning-scheduling.md §12.2 |

### 7.3 Machine & Asset Management

`machine.state` → `machine_ref` (category, workstations). Machine and machine-category
requirements make "qualified to operate category X" a query (`POST /qualified-employees` with
`target_type = machine_category`). Responsible operator of a machine at a time = active
workstation/task assignments on the machine's workstation (`GET /workforce/workstations/{id}/employees`),
published via `workstation_assignment.*` events for a future resources consumer.

### 7.4 Maintenance Management (future)

Technicians = employees with category kind `technician`; skills, certifications, roster,
availability are queried through the same endpoints. Maintenance work orders are assigned with
`task_source = 'maintenance'` and `external_reference = MWO id` (later a `maintenance_work_order_ref`
projection and FK, like production). Labour logs feed MWO labour cost.

### 7.5 Future planning, costing and intelligence

Stable employee ids, ranked proficiency, dated certificate validity, timestamped instances and
rosters, raw attendance events, traceable working-time calculations with versions, time-based
availability, assignment history with qualification snapshots and labour logs, and outbox events
give scheduling, labour costing, skill-gap and forecasting tools clean inputs. Agents would act
through the same commands (audited principals).

---

## 8. Implementation sequence and testing strategy

1. Contracts `packages/contracts/src/workforce.ts`; production `WorkOrderStateData` + state topic.
2. `services/workforce`: settings, migration `0001_initial`, Drizzle model, domain (time zones,
   shift instances, roster resolution, qualification, reconciliation, working time, availability),
   repositories/queries, commands, controllers, ingestion endpoint, consumers, maintenance job.
3. Production: work orders publish state.
4. Organization migration `0005_workforce_permissions` + `SYSTEM_ROLES`; dev role templates.
5. Infra: Postgres init, Supabase bootstrap, Kong, Vite proxy, compose, CI image, ESLint boundaries,
   e2e shared-database test.
6. Web screens.
7. Tests and full checks; Report 8.

**Testing.** Unit: zoned time + DST, cross-midnight instances, pattern resolution, reconciliation
cases (late, early, missing clock-out/in, absent, unscheduled, out-of-order, duplicates), working
time (breaks, overtime bases, night minutes), certification validity, qualification evaluation,
availability precedence. Integration (real PostgreSQL): drift; registration, numbering, plant
membership FKs, user link; catalogs; assessments and history; certificates (verify, renew, expiry);
requirements and qualification on work orders; shifts/patterns/generation/rosters; overlapping
shift assignment and roster exclusion; availability periods and conflicts; workstation and task
assignments (qualification override, overlap, **concurrent assignment of one operator**), labour
logs and work-order consumer; attendance ingestion (API key, matching, duplicates, out-of-order,
invalid), reconciliation, corrections, working time and adjustments (self-approval refused);
plant scope and tenant isolation (HTTP and RLS); private-data permission; self-service.

---

## 9. Report 8 — Implementation and testing report

Status as of 2026-12-06. Nothing is committed yet; all changes are in the working tree.

### 9.1 What was built

| Area | Delivered |
|---|---|
| Contracts | `packages/contracts/src/workforce.ts`: bodies, views, queries, events and topics. Production gains `WorkOrderStateData` and the `mom.production.work_order.state.v1` topic. |
| Service | `services/workforce` (port 8105, schema `workforce`, database `mom_workforce`). It contains the migration `0001-initial` with RLS and grants, the Drizzle model, the domain logic, commands, queries and controllers. |
| Service processes | Alongside the API, the service runs a public attendance ingestion endpoint (API key, rate limit), consumers (reference data, members, work orders) and a maintenance job (instance and roster generation, reconciliation, certificate expiry, skill lapse). |
| Production | Work orders publish compacted state. The workforce consumer closes open task assignments when a work order completes or is cancelled. |
| Platform Core | Migration `0005-workforce-permissions` adds 35 permissions and role grants. Role templates gain workforce access, and there is a new `shift_supervisor` template. Attendance ingest is granted to no role, only to integration keys. |
| Infrastructure | Postgres init, Supabase bootstrap, Kong route, Vite proxy, docker-compose (migrate, api, relay, consumers, maintenance), CI image matrix, ESLint service boundaries and the e2e shared-database test. |
| Web | The pages are listed in §9.1.1. Navigation has eleven Workforce entries, each gated by permission. Routes are lazy-loaded. |

#### 9.1.1 Web pages

| Route | Page |
|---|---|
| `/workforce` | Dashboard |
| `/workforce/employees` | Registry, with a register dialog |
| `/workforce/employees/$employeeId` | Employee detail: overview, employment, skills, certifications, shifts, hours, availability, workstations, tasks, attendance, documents, history |
| `/workforce/qualifications` | Skill matrix, all certificates (type, validity, history filters), certificate expiry, requirements (create, edit, activate) |
| `/workforce/shifts` | Week roster, shifts with breaks, rotation patterns, instance generation |
| `/workforce/attendance` | Daily records, clock events with manual entry and correction (add, void, match), devices, integrations (key shown once), sync logs |
| `/workforce/working-hours` | Records, approval, a request for a four-eyes adjustment, day/week/month summary, adjustment queue |
| `/workforce/availability` | Board for now or a time window, filtered by department, shift and category; leave approvals and edits |
| `/workforce/assignments` | Work-order workforce (requirements, coverage, a qualification check of candidates, assign) and workstation assignments |
| `/workforce/tasks` | Plant-wide task assignments: status, employee and date filters, edit, reassign, time log |
| `/workforce/settings` | Catalogs, proficiency scales, working-time policies |
| `/workforce/me` | Operator view: today's shift, clock in/out (when the policy allows), tasks with Start/Pause/Complete, recent attendance, hours this week |

### 9.2 Testing

Typecheck passes (10 of 10 turbo tasks). ESLint is clean across the workspace. `prettier --check` is clean except `scripts/seed/hmfm-demo.mjs`, which was already unformatted at HEAD and is untouched. The web production build (`vite build`) succeeds, with each workforce page in its own lazy chunk.

| Suite | Result |
|---|---|
| workforce unit (`domain.test.ts`) | 16 passed |
| workforce integration (`workforce.int.test.ts`, real PostgreSQL) | 16 passed |
| organization | 39 passed (includes the new workforce permission test) |
| production | 10 passed |
| service-kit | 28 passed |
| e2e (shared database, schemas, cross-schema denial, Kafka reference and production flows) | 6 passed |
| web unit | 8 passed |
| resources | 35 passed |
| product-definition | 46 passed |

The integration tests cover:
- schema drift;
- employees: numbering, versioning, history, termination;
- private data behind `read_private`, and manager-cycle validation;
- plant isolation over HTTP and RLS;
- qualification: assessments, certificate verification, requirements, enforcement on assignment, override with a reason;
- shifts and rosters: shift generation, roster creation, overlapping shift assignment;
- attendance: late arrival, absence via maintenance, duplicate events, correction (void);
- working time: overtime and the four-eyes adjustment (self-approval refused);
- availability: approved leave blocks assignment, overlapping leave is refused;
- task assignments: start/pause/complete, one running log per employee, overlapping assignments refused, work-order completion closes assignments, outbox events;
- **concurrent assignment of one operator:** four overlapping work-order assignments sent in parallel; exactly one is created and the rest get `ASSIGNMENT_CONFLICT` (stable over repeated runs);
- ingestion: API key, deduplication, unmatched and invalid events, wrong key or tenant refused, revocation;
- self-service and the policy gate on self clock-in;
- the dashboard;
- idempotent replay;
- maintenance: certificate expiry published once, skill lapse.

A **contract-conformance test** parses every response the web reads (44 endpoints plus `/qualified-employees` and `/me`) with its `@mom/contracts` schema. It also fails if a fixture leaves an endpoint returning nothing, so every endpoint is checked with real data.

### 9.3 Defects found and fixed during testing

The conformance test found two problems:
- `GET /adjustments` returned 500 because it sorted on a column that does not exist (now `requested_at`).
- The roster query had an ambiguous `employee_id` column.

Other fixes:
- **Attendance ingestion:** checked the wrong permission scope. It now uses `scopePermission: workforce.attendance.ingest`.
- **Attendance correction:** tried to row-lock the append-only event table. It now locks the employee row and relies on the unique void index.
- **Approving working time and adjustments:** these records have no version column, so their approval no longer requires If-Match. They are guarded by status under a row lock instead.
- **Schema drift check:** the service-kit check now normalises `time without time zone`.

### 9.4 Follow-up changes

- **Documents tab** on the employee page. It uses a new shared `components/AttachedDocuments.tsx`, extracted from the machine page, which now uses the same component. Documents attach to `entity_type = employee`. The tab warns that anyone with document access in the plant can open them, so private HR papers should not be stored there.
- **Requirement targets:** every target type now has a picker. Machines and machine categories come from the resources service. Work orders and operations come from the plant's open work orders.

### 9.5 Completion pass

Every workforce feature the server offers now has a screen:

| Gap | Now |
|---|---|
| Edit a task assignment | Edit dialog on planned or paused tasks (role, responsibility, planned window) |
| Plant-wide task list | `/workforce/tasks`, with paging and counts |
| Task time logs | "Time log" dialog listing the start/pause segments and the total |
| Edit leave or absence | Edit on requested or approved periods (employee page and availability page) |
| Edit a requirement | Minimum level, quantity, role, mandatory flag, notes |
| Edit an attendance device | Name, type, manufacturer, model, serial number, location |
| Shift department | A field on the shift dialog |
| Integration configuration | A JSON field on create. It must be an object; the server refuses secrets. |
| Employee photo | Uploaded to the document store (type `image`, attached to the employee). The employee keeps `profile_photo_path = document:<id>`, and the avatar is shown through a signed link (`components/EmployeePhoto.tsx`). |
| Availability board filters | Department, shift and category |
| Personal availability timeline | A 7-day bar plus segment list on the employee's Availability tab. It is served by `GET /employees/:id/availability`, which has a new `EmployeeAvailabilityTimeline` contract. |
| Certificate list | An "All certificates" tab on Qualifications |
| Certificate scan | The record and renew dialogs pick a document attached to the employee; the certificates table links to it |

The conformance test now also covers the task list, the employee timeline and the certificate list. A new integration test, "edits used by the web", runs every edit these dialogs send:
- task, leave period, requirement and device changes;
- shift department set and cleared;
- integration configuration;
- the photo reference.

### 9.6 Known gaps

- **Browser testing:** the web screens are checked by the typecheck, the build and the conformance and edit tests. Nobody has clicked through them in a browser yet.
- **Photo visibility:** employee photos are documents, so the avatar only shows for users with document read access. Others see initials.
