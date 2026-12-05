# Module A — Platform Core: Plan, Design and Implementation Report

> Scope: organizations, plants, user profiles, memberships, invitations, RBAC, departments,
> documents, audit, notifications and the shared API/security conventions every later
> manufacturing module builds on. No manufacturing modules and no AI in this phase.
>
> Status: **implemented** (see Report 7 at the end for what was built, tested and what remains).

Contents

1. Report 1 — Existing project audit
2. Report 2 — Functional specification
3. Report 3 — PostgreSQL database design
4. Report 4 — Supabase architecture and security
5. Report 5 — API and backend design
6. Report 6 — Frontend plan
7. Implementation sequence
8. Report 7 — Implementation and testing report

---

## 1. Report 1 — Existing project audit

### 1.1 Architecture found

| Area | What exists | Consequence for Platform Core |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service-boundary rules, Vitest, Prettier | Follow it; no new tooling |
| Services | `services/organization` (tenants, sites) and `services/product-definition` (items), NestJS on Fastify, hexagonal layout (domain / application / infrastructure / api) | Platform Core is built **inside organization-service**, which docs/09 §9.3 already assigns tenants, sites, role→permission templates and reference data to |
| Shared libs | `@mom/kernel` (ids, errors, AggregateRoot, StateMachine), `@mom/contracts` (Zod, shared with browser), `@mom/service-kit` (command bus, RLS sessions, outbox→Kafka, audit, problem+json, pagination, migrations, auth) | Reuse every piece. Extend the kit where a capability is cross-cutting (auth, audit fields, user-aware RLS session) |
| Write path | Every state change is a **command** through the bus: Zod validation → permission → idempotency → handler → outbox events + state snapshot + transition log + audit, one transaction | All Platform Core mutations are commands, so audit, idempotency and events come for free |
| Database | PostgreSQL via Drizzle; forward-only TS migrations per service; schema `organization` + platform schema (`outbox_event`, `inbox_event`, `audit_record`, `state_transition_log`, `idempotency_record`); RLS `tenant_isolation` on `tenant_id = current_setting('app.tenant_id')`; roles `<svc>_app` (RLS) and `<svc>_system` | Keep the model. Add user-aware session settings and permission-aware policies |
| Supabase | Runbook + `infra/supabase/bootstrap.sql`: shared project per environment, **schema-per-service**, MOM schemas **not exposed** through the Data API, services connect through Supavisor | Keep. Supabase **Auth** and **Storage** are now used; the Data API stays off for MOM schemas |
| Auth | `DevAuthProvider` (Bearer dev + headers) and `OidcAuthProvider` (Keycloak, tenant from a token claim); roles → code templates (`ROLE_TEMPLATES`) | Replace "roles from the token" with **database-backed memberships and roles**; add a Supabase JWT provider |
| Web | React 19 + Vite + Mantine + TanStack Router/Query + RHF; pages Items, Sites, Settings (dev session) | Add the Platform Core screens with the same components and patterns |
| Tests | Unit tests; integration tests against docker Postgres (`*_test` DBs, migrate-fresh), schema drift check; e2e site→product-definition over Kafka | Add cross-tenant/RBAC/RLS integration tests in the same style |

### 1.2 Existing database (organization-service)

| Table | Columns | Notes |
|---|---|---|
| `organization.tenant` | id, tenant_id (=id), code (unique), name, status, version, created_at | Provisioned by CLI only; API role read-only |
| `organization.site` | id, tenant_id, code (unique per tenant), name, time_zone, status, address jsonb, version, created_at, updated_at | Plants. Publishes `mom.organization.site.state.v1`, consumed by product-definition (`site_ref`) |
| platform tables | outbox, inbox, audit_record, state_transition_log, idempotency_record | Per service |

No profiles, memberships, roles, permissions, departments, documents or notifications exist. No storage integration exists.

### 1.3 Reusable functionality

Command bus, outbox/relay, audit, idempotency, optimistic locking (ETag/If-Match), problem+json errors, keyset pagination, Zod contracts + OpenAPI, migrations runner, schema drift check, test helpers, `LifecycleActions`/`QueryState`/`StatusBadge` UI components, `applyServerErrors` form glue.

### 1.4 Conflicts and how they are resolved

| Prompt asks for | Existing convention | Decision |
|---|---|---|
| `organizations`, `plants` tables | `organization.tenant`, `organization.site` (+ Kafka topics `mom.organization.site.*`, product-definition `site_ref` projection, CloudEvents `tenantid`/`siteid`) | **Extend** `tenant` and `site` instead of creating duplicates. UI and API say "organization" and "plant"; the API resource for plants stays `/sites` (already consumed by the web app and documented in docs/07) |
| `organization_id` column | `tenant_id` everywhere (RLS helper, outbox, audit, events) | Keep `tenant_id` as the physical tenant key (tenant ≡ organization). API payloads expose `organization_id` where an org id is returned |
| Plural table names | Singular (`tenant`, `site`, `item`, docs/04) | Keep singular for consistency |
| Keycloak (docs/09) | Planned, not deployed | **Supabase Auth** is the identity provider. The OIDC provider stays in the kit as an option |
| Separate document-, notification-, audit-services (docs/09 §9.3) | Not built | Prompt rule 11/12: no new microservices now. Documents and notifications live in organization-service behind ports, so they can be extracted later without API changes. Audit stays per-service (kit `audit_record`, now with resource and change fields) |
| `audit_logs` table | `platform.audit_record` written by the bus in the command transaction | Extend `audit_record` (resource_type, resource_id, changes). No second audit table |
| `permissions.code` UUID PK | — | `permission.code` is the natural primary key (stable string referenced by code, policies and role grants) — justified exception |
| `profiles.id → auth.users.id` FK | MOM schemas are separate from Supabase's `auth` schema; local/CI Postgres has no `auth` schema | No physical FK. `profile.id` **is** the Supabase user id (JWT `sub`); created just-in-time by the service (no signup trigger) |
| `gen_random_uuid()` defaults | IDs are UUIDv7 generated by the application (time-ordered, offline-safe, ADR-011) | Keep UUIDv7 from the application |

### 1.5 Recommended strategy

1. Extend the kit: identity vs. access resolution, Supabase JWT, user-aware RLS session, audit resource/changes, commands without a pre-existing tenant.
2. Migration `0002_platform_core` in organization-service: new tables, constraints, helper functions, policies, grants, permission catalog seed; migrate site address jsonb to columns.
3. Domain + commands + controllers per capability; storage behind a port (Supabase Storage implementation + in-memory fake for tests).
4. Product-definition: migration for the extended audit table; access resolution from organization-service in Supabase mode.
5. Web app: Supabase sign-in (dev sign-in kept for local work), organization/plant context, Platform Core screens.
6. Tests: domain unit tests; integration tests for RLS, cross-tenant isolation, privilege escalation, invitations, documents.

---

## 2. Report 2 — Functional specification

### 2.1 Actors

| Actor | Description |
|---|---|
| Visitor | Not signed in. Can sign up, sign in, recover a password |
| Authenticated user | Signed in, maybe without an organization. Can create an organization, see and answer own invitations, edit own profile, read own notifications |
| Member | Active membership in an organization; permissions come from assigned roles (organization-wide or per plant) |
| Platform operator | Runs the `organization-admin` CLI (provision, suspend/reactivate organizations, deactivate users). Not an API principal |
| Service principal | Relay/consumers (system role); future integrations and agents are principals with their own roles |

### 2.2 Capabilities and workflows

**A1 Organizations.** Any authenticated user can create an organization: code (unique platform-wide), name, legal name, industry, size, contact, tax number, address, time zone, default currency. The creator becomes the **owner** (membership + Owner role) in the same transaction, and the system roles are seeded. Members with `organization.org.update` edit the profile, logo and settings. Status `active`/`suspended` is an operator action; a suspended organization rejects every organization-scoped request (`ORGANIZATION_SUSPENDED`) but stays visible in the user's organization list.

**A2 Plants (sites).** Create (code unique per organization, type `plant|warehouse|office|other`), edit (name, description, contact, address, time zone), activate/deactivate. Plants are the scope for future operational records (`site_id`) and for plant-scoped role assignments. Changes publish `mom.organization.site.*` events and state snapshots (existing contract, extended).

**A3 Profiles.** Created on first authenticated request from JWT claims (`sub`, `email`, `user_metadata.full_name`); the email is refreshed on every sign-in. User edits full name, phone, locale, time zone, preferences, avatar. Status `active`/`deactivated` (operator action after an account is closed in Supabase). `last_seen_at` is updated at most once per 5 minutes.

**A4 Memberships and invitations.**
- Invite: a member with `organization.member.invite` invites an email with one initial role (optionally plant-scoped), valid 7 days. One pending invitation per email per organization. If Supabase admin access is configured and the email has no account, Supabase sends its invite email; otherwise the invitee signs up normally. Existing users get an in-app notification.
- Accept/decline: only the signed-in user **whose verified email equals the invitation email** can act on it. Knowing an invitation or organization id grants nothing. Acceptance creates (or reactivates) the membership and assigns the invited role.
- Revoke: inviter-side cancellation of pending invitations.
- Member lifecycle: `active ⇄ suspended`, `active|suspended → removed` (keeps history; roles are removed). Re-inviting a removed user reactivates the same membership row.
- Guards: nobody changes their own membership status or roles; the last active owner cannot be suspended, removed or lose the Owner role.

**A5 RBAC.**
- Permissions are a platform catalog named `<module>.<resource>.<action>` (e.g. `organization.site.create`, later `production.order.release`). Each permission states whether it can be plant-scoped.
- Roles are per organization. System roles (seeded, read-only): Owner (all permissions, including future ones), Administrator, Factory Manager, Department Manager, Supervisor, Employee, Read-Only. Custom roles: create, rename, set permissions, delete when unassigned. Tenants customise by cloning a system role.
- Assignments: a member holds any number of roles, each either organization-wide or scoped to one plant (`site_id`).
- Escalation guards: (1) you can only grant a role, or add a permission to a role, if you hold every permission it contains (organization-wide) — or hold Owner; (2) only an Owner can grant or remove the Owner role; (3) no self-assignment; (4) last-owner protection.
- Resolution: user → active membership in the requested organization → role assignments → permissions; organization-wide grants apply everywhere, plant grants only to that plant.

**A6 Departments.** Code (unique per organization), name, description, optional plant, optional parent. Hierarchy rules: parent in the same organization; an organization-wide department may only have organization-wide parents; a plant department's parent is organization-wide or in the same plant; no cycles; depth ≤ 6. Activate/deactivate (an inactive department cannot receive new children).

**A7 Documents.** Upload (two-step: register metadata → signed upload URL → client uploads to Supabase Storage → confirm, which verifies the stored object's size and type), list/filter/search, metadata view and edit, download (60-second signed URL, issued only after a permission check), new versions, archive/restore (no hard delete through the API). Optional plant scope and optional link to any future entity (`entity_type`, `entity_id`). Allowed types: PDF, images, Office documents, text/CSV, CAD-neutral (DXF/STEP/IGES), ZIP; max 50 MB.

**Audit.** Every command (executed or rejected) is recorded with actor, client IP/user agent, payload, result, reason, **resource type/id and field-level changes**. Read-only for members with `organization.audit.read`; nobody can update or delete audit rows through the application roles.

**Notifications.** In-app only: created inside the command transaction (invitation received, role assignments changed, membership status changed). Recipient-only access; mark read / mark all read; unread count in the header.

**Context switching.** The web app keeps the active organization and plant client-side and sends `X-Organization-Id` on each request. The server **never trusts it**: it resolves the caller's active membership for that organization on every request (403 `NOT_A_MEMBER` otherwise) and RLS rechecks membership/permission in the database. Plant selection is a UI filter/default; plant-scoped permissions are enforced server-side per record.

### 2.3 Permission catalog (initial)

| Code | Scope | Owner | Admin | Factory Mgr | Dept Mgr | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|
| organization.org.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| organization.org.update | org | ✓ | ✓ | | | | | |
| organization.site.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| organization.site.create | org | ✓ | ✓ | | | | | |
| organization.site.update | site | ✓ | ✓ | ✓ | | | | |
| organization.site.change_status | site | ✓ | ✓ | ✓ | | | | |
| organization.department.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| organization.department.create | site | ✓ | ✓ | ✓ | | | | |
| organization.department.update | site | ✓ | ✓ | ✓ | ✓ | | | |
| organization.department.change_status | site | ✓ | ✓ | ✓ | | | | |
| organization.member.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| organization.member.invite | org | ✓ | ✓ | | | | | |
| organization.member.update | org | ✓ | ✓ | | | | | |
| organization.member.remove | org | ✓ | ✓ | | | | | |
| organization.role.read | org | ✓ | ✓ | ✓ | ✓ | | | ✓ |
| organization.role.manage | org | ✓ | ✓ | | | | | |
| organization.role.assign | org | ✓ | ✓ | | | | | |
| organization.document.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| organization.document.upload | site | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| organization.document.archive | site | ✓ | ✓ | ✓ | ✓ | | | |
| organization.audit.read | org | ✓ | ✓ | ✓ | | | | ✓ |
| organization.event.read | org | ✓ | ✓ | | | | | |
| product_definition.item.read | org | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| product_definition.item.create / update / change_status | org | ✓ | ✓ | | | | | |
| product_definition.event.read / audit.read | org | ✓ | ✓ | | | | | ✓ (audit) |

Future modules add rows to `organization.permission` (migration in organization-service, or later a catalog registration event) and to the system roles in the same migration. Owner holds `all_permissions`, so it never needs updating.

---

## 3. Report 3 — PostgreSQL database design

Schema `organization` (organization-service). Conventions: UUIDv7 ids from the application, `timestamptz` audit timestamps, `version integer` for optimistic locking on aggregates, `created_by`/`updated_by` = acting user id, `snake_case`, `pk_/uq_/fk_/ix_/ck_` constraint prefixes, status columns are `varchar(20)` + `CHECK`, all tenant-owned tables carry `tenant_id`. **No `ON DELETE CASCADE` from tenants or plants**: business history is never deleted by deleting a parent; the API exposes no hard deletes except for join rows (role permissions, role assignments) and unused custom roles.

### 3.1 ER diagram

```mermaid
erDiagram
  TENANT ||--o{ SITE : has
  TENANT ||--o{ MEMBER : has
  PROFILE ||--o{ MEMBER : "is"
  TENANT ||--o{ ROLE : defines
  ROLE ||--o{ ROLE_PERMISSION : grants
  PERMISSION ||--o{ ROLE_PERMISSION : "granted by"
  MEMBER ||--o{ MEMBER_ROLE : holds
  ROLE ||--o{ MEMBER_ROLE : "assigned as"
  SITE |o--o{ MEMBER_ROLE : "scopes"
  TENANT ||--o{ INVITATION : sends
  ROLE ||--o{ INVITATION : "initial role"
  SITE |o--o{ INVITATION : "scopes"
  TENANT ||--o{ DEPARTMENT : has
  SITE |o--o{ DEPARTMENT : hosts
  DEPARTMENT |o--o{ DEPARTMENT : parent
  TENANT ||--o{ DOCUMENT : owns
  SITE |o--o{ DOCUMENT : scopes
  DOCUMENT ||--|{ DOCUMENT_VERSION : versions
  TENANT ||--o{ NOTIFICATION : "context of"
  PROFILE ||--o{ NOTIFICATION : receives
```

Composite foreign keys `(tenant_id, x_id) → x(tenant_id, id)` make cross-organization references impossible at the database level (a role assignment can't point to another organization's role, plant or member; a department can't have another organization's parent or plant; a document version can't belong to another organization's document).

### 3.2 Tables

**`tenant`** (organizations; extended)

| Column | Type | Null | Default / check |
|---|---|---|---|
| id | uuid | PK | |
| tenant_id | uuid | no | `ck_tenant_self`: tenant_id = id |
| code | varchar(40) | no | unique `uq_tenant_code`; `^[A-Z0-9][A-Z0-9._-]{0,39}$` |
| name | varchar(200) | no | |
| legal_name | varchar(200) | yes | |
| industry | varchar(40) | yes | app-validated catalog |
| company_size | varchar(20) | yes | check in ('1-10','11-50','51-200','201-500','501-1000','1000+') |
| email / phone / website | varchar(254/40/300) | yes | |
| tax_registration_number | varchar(50) | yes | |
| logo_path | varchar(500) | yes | storage path under `<tenant>/org/` |
| address_line_1, address_line_2, city, state_or_province, postal_code | varchar | yes | |
| country_code | char(2) | yes | `^[A-Z]{2}$` |
| time_zone | varchar(64) | no | 'UTC' |
| default_currency | char(3) | no | 'USD', `^[A-Z]{3}$` |
| status | varchar(20) | no | ('active','suspended') |
| settings | jsonb | no | '{}', must be an object |
| version, created_at, updated_at, created_by, updated_by | | | |

**`site`** (plants; extended): + site_type (`plant|warehouse|office|other`, default `plant`), description, email, phone, address columns (as tenant), created_by, updated_by; the old `address jsonb` is migrated into the columns and dropped; `uq_site_tenant_id_id (tenant_id, id)` for composite FKs; status check ('active','inactive').

**`profile`** (no tenant): id (= Supabase user id) PK, email varchar(254) not null, full_name varchar(200) not null default '', phone, avatar_path, locale varchar(10) default 'en', time_zone varchar(64) null, preferences jsonb default '{}', status ('active','deactivated'), last_seen_at, created_at, updated_at. `ix_profile_email (lower(email))`. `first_name`/`last_name` are intentionally not split (name formats differ by culture; nothing in the platform needs the parts). Passwords, tokens, MFA factors, and provider identities stay in Supabase Auth only.

**`member`**: id PK, tenant_id → tenant, user_id → profile, status ('active','suspended','removed'), joined_at, invited_by, version, created/updated at/by. `uq_member_tenant_id_user_id`, `uq_member_tenant_id_id`, `ix_member_user_id`.

**`permission`** (global catalog): code varchar(100) PK, module, resource, action (varchar(50)), description, scope ('org','site'); check code = module.resource.action.

**`role`**: id PK, tenant_id → tenant, code varchar(50) (`^[a-z][a-z0-9_]{1,49}$`), name varchar(100), description, is_system bool, all_permissions bool (`ck_role_all_permissions_system`: only system roles), version, created/updated at/by. `uq_role_tenant_id_code`, `uq_role_tenant_id_id`.

**`role_permission`**: tenant_id, role_id, permission_code; PK (role_id, permission_code); FK (tenant_id, role_id) → role ON DELETE CASCADE (join rows only); FK permission_code → permission.

**`member_role`**: id PK, tenant_id, member_id, role_id, site_id null, assigned_at, assigned_by. FKs (tenant_id, member_id) → member, (tenant_id, role_id) → role (RESTRICT: assigned roles cannot be deleted), (tenant_id, site_id) → site. `uq_member_role_assignment UNIQUE NULLS NOT DISTINCT (member_id, role_id, site_id)`, `ix_member_role_tenant_id_role_id`.

**`invitation`**: id PK, tenant_id, email (lower-case, check), role_id, site_id null, status ('pending','accepted','declined','revoked','expired'), message, expires_at, invited_by, responded_at, responded_by, version, created_at, updated_at. `uq_invitation_pending_email (tenant_id, email) WHERE status='pending'`, `ix_invitation_email_pending (email) WHERE status='pending'`. Composite FKs to role and site. **No token column**: acceptance is bound to the authenticated, verified email; there is no bearer secret to leak.

**`department`**: id PK, tenant_id, site_id null, parent_id null, code, name, description, status ('active','inactive'), version, created/updated at/by. `uq_department_tenant_id_code`, `uq_department_tenant_id_id`, composite FKs to site and parent department, `ck_department_not_own_parent`, `ix_department_tenant_id_site_id`, `ix_department_parent_id`. Trigger `trg_department_hierarchy` enforces scope compatibility, active parent, no cycles, depth ≤ 6.

**`document`**: id PK, tenant_id, site_id null, title, description, document_type, status ('pending','active','archived'), current_version_id null, current_version_no, entity_type null, entity_id null (`ck_document_entity_pair`: both or neither), metadata jsonb (object), archived_at, archived_by, version, created/updated at/by. Indexes `(tenant_id, site_id)`, `(tenant_id, entity_type, entity_id)`, `(tenant_id, status)`.

**`document_version`**: id PK, tenant_id, document_id, version_no, file_name (sanitised), original_file_name, storage_bucket, storage_path (unique), mime_type, size_bytes bigint (> 0), status ('pending','uploaded'), uploaded_by, created_at, uploaded_at. FK (tenant_id, document_id) → document; `uq_document_version_document_id_version_no`. A separate version table is justified: every upload is immutable, and a document keeps a stable id across revisions.

**`notification`**: id PK, tenant_id → tenant, recipient_user_id → profile, notification_type, title, body, resource_type, resource_id, read_at, created_at. `ix_notification_recipient (recipient_user_id, id DESC)`, partial `ix_notification_recipient_unread … WHERE read_at IS NULL`.

**`platform.audit_record`** (kit, extended in both services): + resource_type varchar(100), resource_id uuid, changes jsonb (`{field: {from, to}}`), index `(tenant_id, resource_type, resource_id)`.

### 3.3 Index strategy

Every FK used for lookups has an index (the unique constraints cover `(tenant_id, …)` prefixes). Authorization lookups — `member(tenant_id, user_id)`, `member_role(member_id)`, `role_permission(role_id, permission_code)` PK — are all index-only paths. Lists use keyset pagination on UUIDv7 `id` (creation order), so no `created_at` indexes are needed besides the existing audit index. No speculative indexes.

---

## 4. Report 4 — Supabase architecture and security

### 4.1 Topology

```mermaid
flowchart LR
  B[Browser] -- "sign-in / sign-up / recovery (anon key)" --> SA[Supabase Auth]
  B -- "Bearer JWT + X-Organization-Id" --> GW[Gateway] --> ORG[organization-service]
  GW --> PD[product-definition-service]
  PD -- "GET /me/access (cached 30 s)" --> ORG
  ORG -- "organization_app (RLS)\nSupavisor 6543" --> DB[(Supabase Postgres\nschema organization)]
  ORG -- "service-role key (server only)\nsigned URLs" --> ST[Supabase Storage\nprivate buckets]
  B -- "PUT/GET signed URL" --> ST
```

- The browser only ever holds the **anon/publishable key** and its own session. The **service-role key** exists only in organization-service's environment.
- MOM schemas remain **unexposed** to PostgREST. RLS is still enforced for the service roles (defence in depth against application bugs).

### 4.2 Authentication

- `MOM_AUTH_MODE=supabase`: the kit verifies the access token (`MOM_SUPABASE_JWT_SECRET` for HS256 projects, otherwise the project's JWKS at `<MOM_SUPABASE_URL>/auth/v1/.well-known/jwks.json`), issuer `<url>/auth/v1`, audience `authenticated`, rejects anonymous users and tokens without `sub`/`email`.
- Identity ≠ access. Providers return an **identity** (user id, email, name). An **access resolver** turns identity + requested organization into a `Principal` with permissions:
  - organization-service: `MembershipAccessResolver` (database: membership, roles, plant scopes, organization status).
  - other services: `RemoteAccessResolver` (calls organization-service `GET /api/v1/me/access`, 30-second cache) or, in local dev only, code templates from headers.
- Account lifecycle: sign-up, email verification and password recovery are Supabase Auth flows in the browser. **Enable "Confirm email"** in Supabase so only verified emails get sessions — invitation acceptance relies on it. Profiles are created just-in-time on the first API call (no trigger on `auth.users`, so profile problems can never block sign-in). Deactivation: operator CLI `deactivate-user` marks the profile deactivated and suspends all memberships; deleting the Supabase account afterwards revokes sign-in, and the profile row stays as an audit reference.

### 4.3 Database session and RLS

Every request transaction sets (transaction-local, pooler-safe): `app.tenant_id`, `app.user_id`, `app.user_email`.

Helper functions (schema `organization`; `SECURITY DEFINER` only where they must read RLS-protected tables; `SET search_path = ''`; fully qualified names; `EXECUTE` revoked from `PUBLIC` and granted to the service roles only; no dynamic SQL):

| Function | Purpose |
|---|---|
| `current_tenant_id()`, `current_user_id()`, `current_user_email()` | Read session settings (invoker) |
| `is_member(tenant)` | Caller has an active membership in an active organization |
| `has_permission(code, site default null)` | Caller's roles grant `code` organization-wide, or for `site` |
| `in_org_bootstrap()` | The current organization row was inserted **by this transaction** (`xmin = pg_current_xact_id()`) by the caller — lets the creator seed roles and their own owner membership, nothing else |
| `invited_to(role, site)` | A pending, unexpired invitation in the current organization for the caller's email with that role/plant — lets an invitee create their own membership and role |
| `shares_tenant(user)` | Profile visibility between members of the current organization |

Policies (app role; the system role keeps `system_access` on every table):

| Table | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| tenant | member of it, or bootstrapping it | id = current tenant and created_by = caller | `org.update` | — |
| site | current tenant and member | `site.create` | `site.update` or `site.change_status` for that plant | — |
| profile | self, or shares current tenant | self | self | — |
| member | own memberships, or member of current tenant | `member.invite`, bootstrap (self), or invited (self) | `member.update`/`member.remove`, or invited (self, reactivation) | — |
| member_role | member of current tenant, or own | `role.assign`, bootstrap, invited | — | `role.assign` or `member.remove` |
| role / role_permission | member of current tenant | `role.manage` or bootstrap | `role.manage` | `role.manage` |
| permission | everyone | — | — | — |
| invitation | `member.read`, or addressed to caller | `member.invite` | `member.invite`; invitee only to accepted/declined | — |
| department | member | `department.create` (plant-aware) | `department.update`/`change_status` | — |
| document / document_version | `document.read` (plant-aware) | `document.upload` | `document.upload`/`archive` | — |
| notification | recipient | current tenant | recipient (column `read_at` only) | — |
| platform tables | tenant (unchanged) | tenant | relay columns (system) | idempotency (system) |

Grants are least-privilege: no `DELETE` except join tables and roles; `audit_record`, `state_transition_log`, `outbox_event` are insert-only for the app role (tamper-proof audit). Performance: permission helpers are called as `(SELECT organization.has_permission(...))` where row-independent, so Postgres evaluates them once per statement (initPlan); per-row calls only occur for plant-scoped rows and use primary/unique indexes.

### 4.4 Storage

- Private bucket `mom-documents` (50 MB, MIME allow-list) and `mom-images` (5 MB, images) created by `infra/supabase/storage.sql`. No `storage.objects` policies for `anon`/`authenticated`: the browser cannot list, read or write objects except through short-lived signed URLs.
- Paths: `<tenant_id>/documents/<document_id>/v<n>/<sanitised name>`, `<tenant_id>/org/logo-<uuid>.<ext>`, `users/<user_id>/avatar-<uuid>.<ext>`. Paths are generated by the server; client-supplied names are sanitised and never used for authorization.
- Upload: the service checks permission, MIME type and declared size, creates the metadata row (`pending`), and returns a signed upload URL (not stored in the audit log or idempotency record). Confirm checks the object really exists with the declared size before marking the version `uploaded` (the bucket's MIME allow-list restricts types).
- Download: permission check, then a 60-second signed URL.

### 4.5 Security test plan

Unauthenticated access (401), cross-organization reads and writes (RLS returns nothing / denies; API 403/404), forged `X-Organization-Id` (403 `NOT_A_MEMBER`), plant-scoped user acting on another plant (403), invitation accepted by a different email (403), self-escalation (self role assignment, granting a role with permissions you lack, non-owner granting Owner, editing system roles: 403/422), last-owner protection (409), audit tampering (UPDATE/DELETE on `audit_record` by app role: `42501`), direct SQL under RLS for each table with another tenant's context, storage paths never accepted from clients.

---

## 5. Report 5 — API and backend design

All endpoints are under `/api/v1`, JSON, RFC 9457 problems with stable `code`s, `Idempotency-Key` on every command, `If-Match` on updates and lifecycle actions of versioned resources, keyset pagination (`cursor`, `limit`, `next_cursor`), filters as query parameters. Organization-scoped routes need `X-Organization-Id`; the server verifies membership on every request.

| Method & path | Auth | Permission | Notes |
|---|---|---|---|
| GET /me | user | — | Profile (created on first call) |
| PATCH /me | user | self | full_name, phone, locale, time_zone, preferences, avatar_path |
| POST /me/avatar/upload-url | user | self | Signed upload URL for the avatar |
| GET /me/organizations | user | — | Active and suspended memberships with role names |
| GET /me/access | org | member | Roles, org-wide permissions, plant permissions (UI + other services) |
| GET /me/invitations | user | — | Pending invitations for the caller's email |
| POST /me/invitations/{id}/accept \| decline | user | email match | Creates/reactivates membership |
| GET /me/notifications, POST /me/notifications/{id}/read, POST /me/notifications/read | user | recipient | `unread_count` in list |
| POST /organizations | user | — | Creates organization, system roles, owner membership |
| GET /organizations/{id}, PATCH /organizations/{id} | org | org.read / org.update | `{id}` must equal the active organization |
| POST /organizations/{id}/logo/upload-url | org | org.update | |
| GET /sites, GET /sites/{id}, POST /sites, PATCH /sites/{id}, POST /sites/{id}/activate \| deactivate | org | site.* | Plants |
| GET /departments, GET /departments/{id}, POST /departments, PATCH /departments/{id}, POST /departments/{id}/activate \| deactivate | org | department.* | `site_id` filter |
| GET /members, GET /members/{id}, POST /members/{id}/suspend \| reactivate \| remove, PUT /members/{id}/roles | org | member.* / role.assign | Escalation guards |
| GET /invitations, POST /invitations, POST /invitations/{id}/revoke | org | member.read / member.invite | |
| GET /roles, GET /roles/{id}, POST /roles, PATCH /roles/{id}, PUT /roles/{id}/permissions, DELETE /roles/{id} | org | role.read / role.manage | System roles read-only |
| GET /permissions | org | role.read | Catalog |
| GET /documents, GET /documents/{id}, POST /documents, PATCH /documents/{id}, POST /documents/{id}/versions, POST /documents/{id}/versions/{versionId}/complete, GET /documents/{id}/download, POST /documents/{id}/archive \| restore | org | document.* | Two-step upload |
| GET /organization/audit (+ resource_type, resource_id, actor_id filters), GET /organization/events | org | audit.read / event.read | Existing kit endpoints, extended |

Backend layering (unchanged pattern): `domain/` (aggregates, invariants, framework-free) → `application/` (commands via `defineCommand`; queries) → `infrastructure/` (Drizzle tables, repositories, storage and Supabase admin adapters, access resolver) → `api/` (NestJS controllers; Zod pipes). Authorization is enforced three times: the bus/controller permission check, domain guards (escalation, last owner), and RLS.

Error codes added: `NOT_A_MEMBER`, `ORGANIZATION_SUSPENDED`, `ORGANIZATION_REQUIRED`, `ORGANIZATION_CODE_EXISTS`, `SITE_CODE_EXISTS`, `DEPARTMENT_CODE_EXISTS`, `ROLE_CODE_EXISTS`, `INVALID_HIERARCHY`, `ROLE_IN_USE`, `SYSTEM_ROLE_READ_ONLY`, `ESCALATION_DENIED`, `LAST_OWNER`, `SELF_MODIFICATION`, `INVITATION_PENDING`, `INVITATION_NOT_PENDING`, `INVITATION_EXPIRED`, `ALREADY_MEMBER`, `STORAGE_NOT_CONFIGURED`, `UPLOAD_NOT_FOUND`, `UPLOAD_SIZE_MISMATCH`, `UNSUPPORTED_FILE_TYPE`, `FILE_TOO_LARGE`.

Events published (outbox → Kafka): `mom.organization.tenant.{created,updated}.v1` + state, `mom.organization.site.{created,updated,status_changed}.v1` + state (contract extended compatibly), `mom.organization.department.*` + state, `mom.organization.member.*`, `mom.organization.role.*`, `mom.organization.invitation.*`, `mom.organization.document.*`.

---

## 6. Report 6 — Frontend plan

Navigation (left): **Organization** (Overview), **Plants**, **Departments**, **Members**, **Roles**, **Documents**, **Audit**; **Items** (existing module). Header: organization switcher, plant context selector, notifications bell with unread count, user menu (Profile, Sign out).

| Screen | Route | Contents |
|---|---|---|
| Sign in / sign up / forgot / reset password | /sign-in, /reset-password | Supabase Auth; dev sign-in (name + email) when `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY` are not set |
| Organization selection | /organizations | My organizations, pending invitations (accept/decline), create organization |
| Organization overview + settings | /organization | Profile view, edit form (contact, legal, address, locale/currency), logo upload |
| Plants | /sites | List with filters, create, edit drawer, activate/deactivate |
| Departments | /departments | Hierarchy tree grouped by plant, create/edit, activate/deactivate |
| Members | /members | Members table, invite, invitations tab (revoke), member drawer: status actions and role assignments (org-wide or per plant) |
| Roles | /roles | Role list, create/edit/delete, permission matrix grouped by module/resource |
| Documents | /documents | List with filters, upload (with progress), metadata drawer, versions, download, archive/restore |
| Audit | /audit | Filterable audit log with change details |
| Notifications | /notifications | Inbox with mark read |
| Profile | /profile | Profile details, avatar, preferences |

Permission-aware UI uses `GET /me/access` (`useAccess().can(code, siteId?)`); actions the user can't perform are hidden, and the server stays authoritative. Every screen has loading, empty and error states, inline form validation from the shared Zod contracts plus server violations, success notifications, and confirmation dialogs for destructive actions.

---

## 7. Implementation sequence

1. Kit: identity/access split, Supabase JWT, session settings, audit fields, user-scoped commands, test helpers.
2. Contracts for every resource and command.
3. organization-service migration `0002_platform_core` and Drizzle model (drift-checked).
4. Domain aggregates and unit tests.
5. Commands, queries, controllers, storage and Supabase admin adapters, access resolver, CLI.
6. product-definition: audit migration, access resolution wiring.
7. Infra: Supabase storage SQL, bootstrap updates, gateway and dev proxy routes, env examples, runbook.
8. Web app.
9. Integration and security tests; full check run.
10. Report 7.

---

## 8. Report 7 — Implementation and testing report

Status as of 2026-12-04. "Implemented" means the code exists and compiles. "Verified" means an automated test ran and passed. Anything that has not run is marked as not verified.

### 8.1 What was built

| Area | Where | What it does |
|---|---|---|
| Identity / access split | `packages/service-kit/src/identity/*` | Identity comes from Dev, Supabase (HS256 secret or JWKS) or OIDC. Access comes from role templates, from organization-service memberships (`MembershipAccessResolver`), or from a remote lookup (`RemoteAccessResolver` → `GET /me/access`, 30 s cache keyed per user + token + organization). The principal carries organization-wide and plant-scoped permissions. |
| Command bus | `packages/service-kit/src/commands/bus.ts` | User-scoped commands (`permission: null`) and an organization override (create organization, answer invitation). Audit records carry `resource_type`, `resource_id` and field-level `changes`. PostgreSQL 42501 maps to 403. |
| Session / RLS context | `packages/service-kit/src/db/database.ts` | `app.tenant_id`, `app.user_id` and `app.user_email` are set transaction-locally for every request. |
| Contracts | `packages/contracts/src/organization.ts` | Zod schemas for organizations, profiles, plants, departments, roles, permissions, members, invitations, documents, notifications and upload tickets. |
| Database | `services/organization/src/migrations/0002-platform-core.ts` | Extends `tenant` and `site`. Adds `profile`, `member`, `permission` (seeded catalog), `role`, `role_permission`, `member_role`, `invitation`, `department` (hierarchy trigger), `document`, `document_version` and `notification`. Adds composite tenant FKs, per-command RLS policies, SECURITY DEFINER helpers (`is_member`, `has_permission`, `in_org_bootstrap`, `invited_to`, `my_access`, `my_organizations`, `my_invitations`) and least-privilege grants. |
| Domain | `services/organization/src/domain/*` | Organization (with suspend/activate), Site, Department, Member, Invitation (email-bound, 7-day expiry), Role and Document aggregates. RBAC guards: you can only grant what you hold, only an Owner can touch the Owner role or another owner, no self-modification, at least one owner must remain, system roles are read-only. |
| Commands and API | `services/organization/src/application/*`, `src/api/*` | Every endpoint in §5. Plant-scoped permissions are checked against the loaded record. Two-step document upload; downloads use 60-second signed URLs. |
| Storage / Auth admin | `services/organization/src/infrastructure/storage.ts` | Supabase Storage signing and HEAD checks, plus Supabase invite emails. Both use the service-role key on the server only. Without configuration the service answers 503 `STORAGE_NOT_CONFIGURED`. Tests use in-memory storage. |
| Operator CLI | `services/organization/src/cli.ts` | `create-tenant` (with an optional first owner), `grant-owner` (recovery), `suspend-tenant`, `activate-tenant`. Each runs through the outbox and writes an audit record. |
| product-definition | `services/product-definition/src/migrations/0002-audit-resources.ts` | Adds the audit columns. Takes permissions from memberships when `MOM_ACCESS_MODE=remote` (set in docker-compose). |
| Infra | `infra/supabase/storage.sql`, `deploy/gateway/kong.yml`, `apps/web/vite.config.ts`, `docker-compose.yml`, `docs/runbooks/supabase.md` | Private buckets with no client policies, new gateway and dev-proxy routes, auth/storage/access environment variables, and a runbook covering email confirmation, redirect URLs and the go-live checklist. |
| Web app | `apps/web/src/*` | Supabase sign-in, sign-up, password reset and invitation/recovery links using the public anon key only (dev sign-in when Supabase is not configured). Organization switcher, plant selector, notifications bell and user menu. Screens: Organizations, Organization settings and logo, Plants (search, type and status filters), Departments (tree), People (members, plant-scoped roles, invitations), Roles (permission matrix), Documents (upload with a progress bar, versions, download, archive), Audit log, Notifications, Profile (avatar, language for date/number formats, appearance saved to the profile and applied on load). The UI hides actions the user can't take via `useAccess()`; the server still enforces every check. |

### 8.2 Verification

| Check | Result |
|---|---|
| `pnpm typecheck` (7 packages, including tests and e2e) | Passed |
| `pnpm lint` (`--max-warnings 0`) and `pnpm format:check` | Passed |
| `pnpm test:unit` | Passed: 81 tests (kernel 16, service-kit 28, organization 20, product-definition 9, web 8) |
| `vite build` of the web app | Passed. A grep of the source and the bundle finds no service-role key reference. |
| Browser test (2026-12-05), headless Chrome driven by Playwright against the real organization-service and a fresh migrated database; storage replaced by a local stand-in that accepts the signed PUT | Passed, no console errors or failed API calls: dev sign-in → create organization → create 3 plants → deactivate one → plant search, type and status filters, combined filters, "no match" message, clear filters; document upload showing intermediate progress then "Verifying upload…", new version from the drawer with progress, download opens the v2 signed URL; profile language `de` changes audit-log dates to `05.12.2026, 12:04`, dark appearance applied, both survive a reload with the local colour-scheme setting cleared; header toggle saved to the profile |
| Integration tests against PostgreSQL 16 and Redpanda (`docker compose`), run 2026-12-05 | Passed: organization 17, product-definition, service-kit and e2e 4 (`pnpm test`: organization 37, product-definition 46, service-kit 28, e2e 4 in total) |

The organization unit tests cover the RBAC guard rails, role catalog validation and read-only system roles, the invitation email binding, expiry and events without email, member lifecycle, department cycle/plant/depth rules, document paths, file checks and activation, and access folding (Owner becomes `*`, plant permissions stay separate). The service-kit tests cover plant-scoped principals, Supabase/dev identity, remote access caching (including the per-user key fix), 403 mapping and audit diffs. The web tests cover headers per session mode, user versus organization scope, Supabase sessions never sending dev headers, and `can`/`canAny`.

**Integration coverage.** `sites.int.test.ts` covers these against real PostgreSQL:
- self-service creation and idempotency;
- non-member, missing-organization and suspended-organization access;
- the organization update audit diff and operator provisioning;
- plant CRUD with ETag/If-Match and outbox events;
- the department cycle rule;
- invitation email binding and plant-scoped access;
- the escalation cases (self, owner, Owner-role invite, system-role edit);
- immediate loss of access after removal;
- direct-SQL RLS checks (cross-tenant reads, self-granted role, audit UPDATE/DELETE → 42501, tenant INSERT);
- the document two-step upload and plant/tenant isolation;
- the migration ↔ Drizzle drift check.

`0002_platform_core` migrates cleanly from scratch, and the Drizzle model matches it (drift check). The e2e suite needed one update: provisioning with an owner now also publishes `mom.organization.member.events.v1`, so the relay test expects 5 events and that topic.

Unrelated to this module: `pnpm test:unit` (and so `pnpm check`) fails in `services/production` and `services/resources`. Those services, added in later commits, have no unit test files, and Vitest exits with code 1 when it finds none (fix: add unit tests or `passWithNoTests`).

### 8.3 To do before calling the module complete

1. Against a Supabase project, run `bootstrap.sql`, the migrations and `storage.sql`, then smoke-test sign-up, email confirmation, invitation emails, a real signed upload/download and a JWKS-verified token.
2. Click through the screens the browser test did not cover (Departments, People and invitations with a second user, Roles, Notifications, Organization settings and logo) with a real Supabase project. The browser test found and fixed one issue: a profile with an empty name (dev sign-in, or a Supabase invitee who never entered one) could not save any other setting.

### 8.4 Known limitations and deviations from the plan

- Member details use a modal, not a drawer. Plant filters run in the browser over the cached plant list (plants are few); the API's `status`, `site_type` and `q` parameters are available if that changes.
- Upload progress comes from the browser's upload events. On a fast local network it may jump in large steps.
- The profile language sets date and number formats only. The UI text is English.
- The upload "complete" step checks size only; the bucket's MIME allow-list restricts types.
- Stale pending uploads (registered but never completed) are not cleaned up.
- Signed upload URLs are re-issued on an idempotent replay of the register call. This is harmless: the same path is used, and an object can't be overwritten.
- Invitation emails are best effort. The invitation always exists in the database and appears in `/me/invitations` after sign-up.
- Profiles are created on first API use (no `auth.users` trigger). A user who has never called the API has no profile row, so they can't be found by email for `ALREADY_MEMBER` checks; the invitation flow still works.
- The web bundle is about 920 kB (278 kB gzipped). Route-level code splitting is a follow-up.

### 8.5 How the next module builds on this

- **Identity and permissions are already solved for new services.** Configure `MOM_AUTH_MODE=supabase` and `MOM_ACCESS_MODE=remote`, then guard handlers with `requirePermission(principal, '<module>.<resource>.<action>', { siteId })` or `defineCommand({ permission })`. Add the new permission codes to the catalog with a forward migration of organization-service (`INSERT INTO organization.permission`), and assign them to system roles if appropriate. The Owner gets them automatically.
- **Tenant and plant data:** carry `tenant_id` (plus `site_id` for plant-owned data) with composite FKs to your own copies or references. Copy the RLS pattern from `0002_platform_core`: per-command policies using `has_permission(code, site_id)`. Reference plants via the `mom.organization.site.state.v1` stream, as product-definition already does.
- **Audit and events:** commands get audit records with resource and field changes for free (`ctx.audit({...})`). Call `extendAuditRecord()` in the service's next migration.
- **Documents for module records:** attach with `entity_type`/`entity_id` on `POST /documents`, and list with `GET /documents?entity_type=&entity_id=`. No new storage code is needed.
- **Notifications:** for now, only organization-service writes them. Cross-service notifications should consume module events in organization-service (or a later notification service) rather than writing to its tables.
- **Not built, by design:** no manufacturing modules and no AI agents. When agents arrive, they act as `kind: 'agent'` principals through the same commands and permissions, never with direct database access.
