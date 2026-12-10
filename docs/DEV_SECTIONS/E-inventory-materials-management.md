# Module E — Inventory & Materials Management: Plan, Design and Implementation Report

> Scope: inventory settings on top of the item master (raw materials, components, semi-finished
> and finished goods, spare parts, consumables, packaging), units of measure and conversions,
> warehouses and a hierarchical location model, an immutable inventory ledger with
> transactionally consistent balances, stock movements (receipts, issues, transfers, returns,
> dispatch, scrap, write-off, quality status changes) with reversals, material reservations with
> FIFO/FEFO allocation, lots and serial numbers with forward/backward traceability, material
> consumption with planned-vs-actual variance, controlled stock adjustments with approval, moving
> average valuation, reports and an overview dashboard. Built on Module A (Platform Core),
> integrated with Module B (Production), Module C (Machines) and prepared for Maintenance,
> Quality, Procurement and Costing, which do not exist yet. No purchasing, no sales orders, no
> MRP engine, no AI logic.
>
> Status: see Report 9 (§10) at the end for what was built, what was tested and what remains.

Contents

1. Report 1 — Existing architecture assessment
2. Report 2 — Functional specification
3. Report 3 — Module structure and navigation
4. Report 4 — Database design (ERD, catalogue, schemas, indexes, transactions)
5. Report 5 — Inventory business logic (ledger, balances, allocation, valuation, variance)
6. Report 6 — Service architecture
7. Report 7 — API specification
8. Report 8 — Events, integrations and AI readiness
9. Permission matrix, roadmap and testing strategy
10. Report 9 — Implementation and testing report

---

## 1. Report 1 — Existing architecture assessment

### 1.1 What exists and what it means for Module E

| Area | What exists | Consequence for Module E |
|---|---|---|
| Repo | pnpm + Turborepo monorepo, TypeScript strict, ESLint service boundaries, Vitest, Prettier | Same tooling |
| Services | `organization`, `product-definition`, `resources`, `production`, `workforce`. NestJS on Fastify, hexagonal layout, one database per service (or one schema per service in a shared Supabase project) | docs/09 §9.3 reserves **`inventory-service`** ("locations, lots, serials, inventory ledger, balances, reservations, genealogy"; topics `mom.inventory.*`). Module E is that **new service**: schema `inventory`, database `mom_inventory`, port 8106 |
| Service kit | Command bus (Zod → permission → idempotency → handler → outbox + transition log + audit in one transaction), tenant RLS + restrictive plant RLS (`app.site_ids`), reference projections, inbox consumers, problem+json, keyset pagination, forward-only TS migrations, drift check | Reused unchanged. Every stock-changing action is a command. The bus's `Idempotency-Key` gives exactly-once API retries |
| Tenancy | `tenant_id` (= organization), `site_id` (= plant), composite FKs `(tenant_id, site_id, id)` | The prompt's `organization_id` / facility are `tenant_id` / `site_id` |
| Item master | **product-definition** owns items: code (SKU), name, description, `item_type` (raw, component, semi_finished, finished, spare, consumable, packaging, tool), `base_uom`, `tracking` (none/lot/serial), procurement, `shelf_life_days`, free `attributes` JSON, status (active/blocked/obsolete). Compacted `item.state` topic | **Inventory does not duplicate the item master.** It projects `item_ref` and owns only inventory data per item (`item_setting`, identifiers, suppliers, compatibility, stock policies). Registering an item in the inventory UI calls product-definition first. Technical specifications stay in product-definition `attributes` |
| BOMs | product-definition BOMs; production snapshots them per order (`GET /production-orders/{id}/materials` with required quantity, issue method, alternatives) | Material requirements of an order come from that endpoint; inventory never re-explodes BOMs |
| Production | Production orders publish `production_order.state` (status, item, quantities); production records (good/scrap) per work order | Projected as `production_order_ref`. A cancelled or closed order releases its reservations; a closed order closes its consumption record |
| Machines | `machine.state` topic (code, name, category, plant) | Projected as `machine_ref` for spare-part compatibility |
| Maintenance, quality, procurement, costing | Not built | References by number now (`reference_type` + `reference_number`); events and stable APIs ready for them (§8) |
| Identity / permissions | Permission catalog in organization (`<module>.<resource>.<action>`, org or site scope), seven system roles, migration per module adds permissions and grants. Dev role template `storekeeper` already grants `inventory.*` | Organization migration `0006_inventory_permissions` adds the catalog and three new system roles (§9.1) |
| Documents | Organization documents linked by `entity_type` / `entity_id` | Supporting documents of adjustments, movements and lots are organization documents (`entity_type = stock_adjustment / stock_movement / inventory_lot / inventory_item`). No inventory document table |
| Audit | Audit record per command with field changes + state transition log (platform tables) | Approvals and lifecycle changes are in the transition log; no separate approval history table |
| Background jobs | Per-service `maintain.ts` loop (workforce, resources) | `inventory-maintenance`: reservation expiry, lot expiry warnings and auto-block, balance/ledger reconciliation |
| Web | React 19 + Vite + Mantine + TanStack Router/Query; `useAccess().can()`, `QueryState`, pickers, lazy routes | New "Inventory" navigation group, code-split pages |
| Runtime | Docker: Postgres 16 (:5433), Redpanda (:19092), Kong gateway, migrate/api/relay/consumers containers per service | Same for inventory + `inventory-maintenance` |

### 1.2 Conflicts and decisions

| Prompt asks for | Existing convention / constraint | Decision |
|---|---|---|
| `inventory_items` table, `POST /inventory/items` | Item master owned by product-definition | `item_ref` projection + `item_setting`. `GET /inventory/items` is the inventory view of items; creation is product-definition's `POST /api/v1/items`, then `PUT /inventory/items/{id}/settings`. The web does both in one dialog |
| `inventory_item_attributes` (structured specs) | Item `attributes` JSON in product-definition | Specifications stay in the item master. Inventory adds what logistics needs: typed identifiers (barcode, QR, GTIN, manufacturer part no.), manufacturer, brand, storage/handling/hazard data |
| `inventory_units`, `inventory_unit_conversions` | `base_uom` is a free code on the item | `uom` catalog (dimension, decimals) + `uom_conversion` (global or item-specific). Quantities are always posted in the item's base unit; the entered unit and factor are kept on the line |
| Ten microservices (§6 of the prompt) | One service per bounded context (docs/09); ledger, balances and reservations must commit in **one** database transaction | **One deployable `inventory-service`** with ten internal modules (§6). Splitting the ledger from balances or reservations would need distributed transactions for every issue — exactly what the prompt says to avoid |
| `warehouse_zones`, `aisles`, `racks`, `shelves`, `bins` tables | — | One self-referencing `storage_location` table with `location_type` (zone → aisle → rack → shelf → bin); any level may be skipped. Stock is held at storable locations. Each warehouse gets a `DEFAULT` bin |
| `inventory_balances` and `batch_location_balances` | — | One `inventory_balance` row per **(item, location, lot, stock status)**; batch balances are the same rows with `lot_id` set |
| Supplier master | Procurement does not exist | Supplier **references** (code + name) on item suppliers and lots. Procurement will publish `supplier.state` later; then `supplier_id` columns are added |
| `material_returns`, `material_scrap_records` | Movements already carry type and reference | Returns and scrap are **movements** (`material_return`, `scrap`) referencing the order; consumption actuals are derived from the ledger. Only *planned* quantities and *wastage notes* get their own tables |
| `stock_adjustment_approvals` | Transition log records who approved when | Decision fields on the adjustment + transition log |
| `inventory_import_jobs` | No import framework yet | Deferred. ERP/WMS integrations post movements through the API with `external_source` + `external_id` (idempotent) |
| In-transit quantity, inter-plant transfers | Plant RLS: a movement belongs to one plant | Transfers are **within one plant** in this phase. Inter-plant transfer with an in-transit status is planned (§10.6) |
| Negative stock "where permitted by policy" | Ledger integrity | **Negative stock is never permitted.** A database CHECK enforces it; there is no policy switch |
| `organization_id` | `tenant_id` | Project convention |

### 1.3 Dependencies

Platform Core (identity, plants, permissions, documents, audit), Product Definition (`item.state`;
`ItemStateData` gains the optional `shelf_life_days` it already publishes), Production
(`production_order.state`, order materials API), Resources (`machine.state`). Kafka is needed at
runtime for projections; tests feed handlers directly.

---

## 2. Report 2 — Functional specification

### 2.1 Capabilities

| ID | Capability | Main entities |
|---|---|---|
| E1 | Inventory item management (settings, identifiers, units, classification, tracking, suppliers) | `item_ref`, `item_setting`, `item_identifier`, `item_supplier`, `uom`, `uom_conversion` |
| E2 | Raw materials, components, finished goods, spare parts, consumables, packaging | Same entities filtered by `item_type`; spare parts add `item_compatibility` |
| E3 | Warehouses and locations | `warehouse`, `storage_location` |
| E4 | Stock movements and the ledger | `stock_movement`, `stock_movement_line`, `inventory_ledger_entry`, `inventory_balance` |
| E5 | Material reservations | `material_reservation`, `material_reservation_line`, `material_reservation_allocation` |
| E6 | Lots, serials and traceability | `inventory_lot`, `serial_number`, `serial_movement`, `lot_genealogy` |
| E7 | Material consumption | `consumption_record`, `consumption_plan_line`, `consumption_wastage` + ledger |
| E8 | Stock adjustments and physical counts | `stock_adjustment`, `stock_adjustment_line` |
| E9 | Planning parameters and replenishment signals | `item_stock_policy` (min, max, reorder point, safety stock, lead time) |
| E10 | Valuation | `item_valuation` (moving average per plant) |
| E11 | Reports and dashboard | SQL read models over balances, ledger, lots, valuation |

### 2.2 Actors

| Actor | Typical role | Does |
|---|---|---|
| Inventory manager | `inventory_manager` (new) | Everything in inventory incl. approvals, reversals, policy |
| Warehouse manager | `inventory_manager` limited to plants | Warehouses, locations, approvals for their plant |
| Inventory controller | `inventory_controller` (new) | Counts and adjustments (create/submit), lot data, reports, valuation |
| Warehouse operator / storekeeper | `warehouse_operator` (new) | Receipts, issues, transfers, returns, issue against reservations, drafts |
| Production manager / planner | `factory_manager`, `supervisor` | Availability, reservations for orders, issues to production, consumption |
| Maintenance manager | `supervisor` | Spare-part reservations and issues to work orders |
| Quality manager | `factory_manager` (quality permission) | Quarantine, release, reject lots and stock |
| Procurement | `read_only` + reorder report | Reorder and expiry reports |
| Auditor | `read_only` | Read everything incl. ledger and audit log |
| AI agent (future) | agent principal with explicit grants | The same commands, audited as `actor.type = agent` |

### 2.3 Workflows

**W1 — Set up.** Seed default units (`POST /uoms/seed-defaults`), define conversions, set the
organization policy (allocation strategy, approval rules, expiry warning days), create
warehouses (a `DEFAULT` bin is created) and the location tree.

**W2 — Register an item for inventory.** Create the item in the item master (type, base unit,
tracking, shelf life) → inventory settings (material group, product family, storage/handling
requirements, hazard class, allocation strategy override, inspection on receipt, purchase/
storage/consumption units, manufacturer, brand, standard cost) → identifiers (barcode, QR,
manufacturer part number…) → suppliers (lead time, preferred) → per plant: min, max, reorder
point, reorder quantity, safety stock → for spare parts: compatible machines or machine categories.

**W3 — Receive.** Purchase receipt (supplier, PO reference, lines with quantity in any convertible
unit, unit cost, lot number + supplier lot + expiry for lot items, serials for serial items) into
a location. Status: `inspection` when the item requires inspection, `quarantine` when the target
warehouse is a quarantine warehouse, otherwise `available`. Posting creates the lot, ledger
entries, balances, valuation and events.

**W4 — Quality decision.** A lot (or untracked stock at a location) is released (`available`),
quarantined, blocked or rejected. Each change is a `status_change` movement that moves balances
between status buckets. Only `available` stock can be reserved or issued to production.

**W5 — Reserve.** For a production order the planner loads the order's materials (from
production), checks availability, and creates a reservation. Allocation picks balances by FIFO
or FEFO, respects warehouse/location/lot restrictions and expiry dates, and reserves what exists
(partial reservations allowed; shortages are reported and published). Maintenance work orders
reserve spare parts the same way; compatibility with the machine is checked. Reservations may
need approval by policy (per reference type).

**W6 — Issue and consume.** Issue against the reservation (all or part, by line) → a
`production_issue` (or `material_issue`) movement consumes the allocations. Unused material is
returned (`material_return`). Wastage is recorded with a reason. Planned vs actual vs returned vs
wasted, net consumption and variance are shown per order and item.

**W7 — Produce.** Finished goods are received with a `production_receipt` against the order
(lot created for lot-tracked products). Genealogy links connect the output lot to every input lot
issued to the order.

**W8 — Move and dispatch.** Bin transfer (same warehouse), warehouse transfer (same plant),
sales dispatch, supplier return, customer return, scrap, write-off.

**W9 — Correct.** Posted movements are never edited or deleted. A reversal posts the exact
opposite entries (with a reason); stock must still allow it. Drafts may be cancelled.

**W10 — Count and adjust.** Create a count (populate from a warehouse/location: expected
quantities), enter counted quantities, or a delta adjustment (damage, loss, expiry, found
stock…). Submit → approval decided by policy (always / value or quantity threshold / item
types) → approve or reject by a different person → post (ledger entries, valuation, discrepancy
events).

**W11 — Monitor.** Dashboard, reorder report (below reorder point), expiry report, stock aging,
turnover, valuation, movement and variance reports, lot traceability for recalls.

### 2.4 Business rules (summary)

1. All stock changes are ledger entries from posted movements; balances change only in the same
   transaction. No API updates a balance directly.
2. Quantities are `numeric(18,6)` in the base unit. A quantity whose base value needs more than six
   decimals, or a fraction of a unit with zero decimals (e.g. EA), is refused (`QUANTITY_PRECISION`).
3. `on_hand ≥ 0`, `reserved ≥ 0`, `reserved ≤ on_hand` per balance — database CHECKs.
4. Unreserved outbound stock is limited to `on_hand − reserved` of the bucket.
5. Only `available` stock is reservable or issuable to production/maintenance; scrap, write-off,
   supplier return and status changes may take stock in any status.
6. Lot-tracked items always have a lot on every entry; all balances of a lot share the lot's
   quality status. Serial items carry exactly one serial per unit (integer quantities).
7. Expired lots are never allocated; the maintenance job blocks them when the policy says so.
8. A posted movement is reversed at most once; the reversal of a reversal is refused.
9. Approvals are four-eyes: the approver of an adjustment or reservation is never its creator or
   submitter (`SELF_APPROVAL`).
10. Transfers stay within one plant; movement locations must belong to the movement's plant.

### 2.5 Edge cases handled

Concurrent reservations of the last units (row locks + CHECK), duplicate API calls (Idempotency
-Key), duplicate integration postings (`external_source`, `external_id`), duplicate events
(inbox), reversing a receipt whose stock was already issued (refused), receipt into a blocked or
inactive location (refused), issuing more than reserved (refused), reserving expired or
quarantined lots (skipped), stale count (posting recomputes the delta against the current
balance and records the drift), unit without conversion (`NO_CONVERSION`), item blocked or
obsolete in the master (no receipts/reservations), order cancelled after reservation (released
by consumer).

---

## 3. Report 3 — Module structure and navigation

Navigation group **Inventory**:

| Screen | Route | Contents |
|---|---|---|
| Overview | /inventory | KPIs (items, stock value, raw/component/finished/spare value, low stock, out of stock, reserved, quarantined, expiring lots), movements per day chart, value by warehouse, recent movements |
| Items | /inventory/items | Search, item type, stock state (low/out/in stock), plant; register item dialog |
| Item detail | /inventory/items/$itemId | Header (type, tracking, base unit, status, totals); tabs: Overview & settings, Stock (by location/lot/status), Lots & serials, Movements (ledger), Reservations, Suppliers, Planning (per plant), Compatibility (spare parts), Documents |
| Warehouses | /inventory/warehouses | Warehouse list, create/edit, activate |
| Warehouse detail | /inventory/warehouses/$warehouseId | Location tree (create, edit, block), stock in the warehouse |
| Movements | /inventory/movements | Ledger documents with filters; new receipt, issue, transfer, return, scrap, status change |
| Movement detail | /inventory/movements/$movementId | Lines, ledger entries, post/cancel draft, reverse |
| Reservations | /inventory/reservations | List, create (production order prefill, maintenance work order, internal), availability check |
| Reservation detail | /inventory/reservations/$reservationId | Lines with required/reserved/issued/remaining, allocations, issue, allocate, release, approve |
| Lots & serials | /inventory/lots | Lot list (expiry, status), serial search, register lot |
| Lot detail | /inventory/lots/$lotId | Balances, quality status change, movements, forward/backward traceability |
| Consumption | /inventory/consumption | Records with planned / actual / variance |
| Consumption detail | /inventory/consumption/$recordId | Lines, wastage, returns, close |
| Adjustments | /inventory/adjustments | List, create (count or delta, populate) |
| Adjustment detail | /inventory/adjustments/$adjustmentId | Lines (edit in draft), submit, approve/reject, post |
| Reports | /inventory/reports | Stock summary, valuation, movements, consumption, aging, expiry, turnover, reorder, variance |
| Settings | /inventory/settings | Units, conversions, policy |

All screens have loading, empty and error states, confirmation dialogs for posting/reversal/
approval, and hide actions the user cannot perform (`useAccess().can(permission, siteId)`).

---

## 4. Report 4 — Database design

Conventions (as Modules C/D): UUIDv7 ids from the application, `timestamptz`, `date` for
calendar dates, **`numeric(18,6)` for quantities, `numeric(18,6)` for unit costs,
`numeric(20,6)` for values, `numeric(24,12)` for conversion factors — never floats**, `varchar +
CHECK` for controlled values, `version` for optimistic locking, `created_by`/`updated_by`,
`pk_/uq_/fk_/ix_/ck_` prefixes, no `ON DELETE CASCADE`. Every table has `tenant_id` (tenant RLS);
plant-owned tables have `site_id` (restrictive plant RLS).

### 4.1 ERD

```mermaid
erDiagram
  ITEM_REF ||--o| ITEM_SETTING : "inventory settings"
  ITEM_REF ||--o{ ITEM_IDENTIFIER : "barcode / QR / MPN"
  ITEM_REF ||--o{ ITEM_SUPPLIER : "sourced from"
  ITEM_REF ||--o{ ITEM_COMPATIBILITY : "fits"
  MACHINE_REF |o--o{ ITEM_COMPATIBILITY : ""
  ITEM_REF ||--o{ ITEM_STOCK_POLICY : "per plant"
  SITE_REF ||--o{ ITEM_STOCK_POLICY : ""
  UOM ||--o{ UOM_CONVERSION : "from / to"
  ITEM_REF |o--o{ UOM_CONVERSION : "item-specific"
  SITE_REF ||--o{ WAREHOUSE : ""
  WAREHOUSE ||--|{ STORAGE_LOCATION : "location tree"
  STORAGE_LOCATION |o--o{ STORAGE_LOCATION : parent
  ITEM_REF ||--o{ INVENTORY_LOT : ""
  INVENTORY_LOT ||--o{ LOT_GENEALOGY : "parent"
  INVENTORY_LOT ||--o{ LOT_GENEALOGY : "child"
  ITEM_REF ||--o{ SERIAL_NUMBER : ""
  SERIAL_NUMBER ||--o{ SERIAL_MOVEMENT : history
  STOCK_MOVEMENT ||--|{ STOCK_MOVEMENT_LINE : lines
  STOCK_MOVEMENT |o--o| STOCK_MOVEMENT : "reversal of"
  STOCK_MOVEMENT_LINE ||--|{ INVENTORY_LEDGER_ENTRY : posts
  INVENTORY_LEDGER_ENTRY }o--|| INVENTORY_BALANCE : "changes"
  STORAGE_LOCATION ||--o{ INVENTORY_BALANCE : holds
  INVENTORY_LOT |o--o{ INVENTORY_BALANCE : ""
  ITEM_REF ||--o{ ITEM_VALUATION : "per plant"
  MATERIAL_RESERVATION ||--|{ MATERIAL_RESERVATION_LINE : lines
  MATERIAL_RESERVATION_LINE ||--o{ MATERIAL_RESERVATION_ALLOCATION : allocated
  INVENTORY_BALANCE ||--o{ MATERIAL_RESERVATION_ALLOCATION : reserves
  PRODUCTION_ORDER_REF |o--o{ MATERIAL_RESERVATION : ""
  CONSUMPTION_RECORD ||--o{ CONSUMPTION_PLAN_LINE : planned
  CONSUMPTION_RECORD ||--o{ CONSUMPTION_WASTAGE : wastage
  STOCK_ADJUSTMENT ||--|{ STOCK_ADJUSTMENT_LINE : lines
  STOCK_ADJUSTMENT |o--o| STOCK_MOVEMENT : "posted as"
```

### 4.2 Table catalogue

| Group | Table | Owner module | Scope |
|---|---|---|---|
| Projections | `site_ref`, `item_ref`, `machine_ref`, `production_order_ref` | Integration | org (`production_order_ref`, `machine_ref` carry site) |
| Configuration | `number_sequence`, `inventory_policy`, `uom`, `uom_conversion` | Catalog | org |
| Item data | `item_setting`, `item_identifier`, `item_supplier`, `item_compatibility` | Catalog | org |
| Planning | `item_stock_policy` | Catalog | plant |
| Locations | `warehouse`, `storage_location` | Warehouse | plant |
| Lots/serials | `inventory_lot`, `serial_number`, `lot_genealogy` | Batch & traceability | org |
| | `serial_movement` | Batch & traceability | plant |
| Ledger | `stock_movement`, `stock_movement_line`, `inventory_ledger_entry` | Transactions | plant |
| Balances | `inventory_balance`, `item_valuation` | Balances | plant |
| Reservations | `material_reservation`, `material_reservation_line`, `material_reservation_allocation` | Reservations | plant |
| Consumption | `consumption_record`, `consumption_plan_line`, `consumption_wastage` | Consumption | plant |
| Adjustments | `stock_adjustment`, `stock_adjustment_line` | Adjustments | plant |
| Platform | `outbox_event`, `inbox_event`, `audit_record`, `state_transition_log`, `idempotency_record` | service kit | org |

Lots and serials are organization-level: the same lot number identifies material wherever it is;
quantities per plant live in balances (plant RLS).

### 4.3 Projections (read-only copies, version-guarded upserts)

| Table | Source | Columns |
|---|---|---|
| `site_ref` | `mom.organization.site.state.v1` | code, name, time_zone, status |
| `item_ref` | `mom.product_definition.item.state.v1` | code, name, item_type, base_uom, tracking, procurement, status, shelf_life_days |
| `machine_ref` | `mom.resources.machine.state.v1` | site_id, machine_code, name, category_id, lifecycle_status |
| `production_order_ref` | `mom.production.production_order.state.v1` | site_id, order_number, item_id, uom, status, planned_quantity, finished_good_quantity |

All have `uq (tenant_id, id)` as FK target.

### 4.4 Configuration and item data (organization level)

| Table | Columns | Constraints / business rules |
|---|---|---|
| `number_sequence` | tenant_id, sequence_key, next_value | PK (tenant_id, sequence_key). `MV-`, `RS-`, `ADJ-`, `LOT-`, `CR-` numbers |
| `inventory_policy` | tenant_id (PK), default_allocation_strategy (`fifo, fefo`), expiry_warning_days, auto_block_expired, reservation_approval_types text[], adjustment_approval_mode (`always, threshold, never`), adjustment_value_threshold, adjustment_quantity_threshold, adjustment_approval_item_types text[], currency_code, version, updated_at, updated_by | Defaults: `fefo`, 30 days, auto-block on, no reservation approval, adjustments **always** need approval, currency `USD`. Missing row = defaults |
| `uom` | id, code, name, dimension (`count, mass, volume, length, area, time, other`), decimals (0..6), status, version, audit | `uq (tenant_id, code)`; code `^[A-Z0-9][A-Z0-9_]*$` |
| `uom_conversion` | id, item_id null, from_uom, to_uom, factor numeric(24,12), status, version, audit | `1 from_uom = factor × to_uom`; `ck factor > 0`, `ck from ≠ to`; **`uq (tenant_id, COALESCE(item_id, nil), from_uom, to_uom)`**; FK item_ref. Item-specific rows win over global rows; direct or inverse lookup, no chaining (deterministic) |
| `item_setting` | item_id (PK, FK item_ref), material_group, product_family, storage_requirements, handling_requirements, hazard_class, allocation_strategy null, inspection_on_receipt, shelf_life_days null (override), purchase_uom, storage_uom, consumption_uom, manufacturer, brand, standard_cost, notes, version, audit | Units must be convertible to the base unit (checked in the command) |
| `item_identifier` | id, item_id, identifier_type (`barcode, qr_code, gtin, manufacturer_part_number, supplier_part_number, internal_reference, other`), value, created_at, created_by | **`uq (tenant_id, identifier_type, value)`** (a scanned code identifies one item); add/remove only |
| `item_supplier` | id, item_id, supplier_code, supplier_name, supplier_item_code, lead_time_days, minimum_order_quantity, purchase_uom, last_unit_price, currency_code, is_preferred, status, version, audit | `uq (item_id, supplier_code)`; **partial `uq (item_id) WHERE is_preferred AND status='active'`** |
| `item_compatibility` | id, item_id, target_type (`machine, machine_category`), target_id, notes, created_at, created_by | `uq (item_id, target_type, target_id)`; delete allowed (template data) |

### 4.5 Planning and locations (plant level)

| Table | Columns | Constraints / business rules |
|---|---|---|
| `item_stock_policy` | id, site_id, item_id, min_quantity, max_quantity, reorder_point, reorder_quantity, safety_stock, lead_time_days, default_warehouse_id, below_reorder_since, version, audit | `uq (tenant_id, site_id, item_id)`; `ck ≥ 0`; `ck max ≥ min`, `ck max ≥ reorder_point` when set; `below_reorder_since` makes the reorder event fire once per crossing |
| `warehouse` | id, site_id, code, name, warehouse_type (`raw_material, component, finished_goods, spare_parts, production_floor, quarantine, scrap, general`), address, description, status (`active, inactive`), version, audit | `uq (tenant_id, code)`, `uq (tenant_id, site_id, id)` |
| `storage_location` | id, site_id, warehouse_id, parent_id null, location_type (`zone, aisle, rack, shelf, bin`), code, full_code, name, is_storable, capacity_quantity, capacity_uom, max_weight_kg, storage_conditions, allowed_item_types text[], status (`active, inactive, blocked`), version, audit | **FK `(tenant_id, site_id, warehouse_id)` → warehouse** (same plant); **FK `(tenant_id, warehouse_id, parent_id)` → storage_location** (parent in the same warehouse); `uq (warehouse_id, full_code)`; child type ranks below parent (checked in command) |

### 4.6 Lots, serials, genealogy

| Table | Columns | Constraints / business rules |
|---|---|---|
| `inventory_lot` | id, item_id, lot_number, origin (`purchase, production, return, adjustment, manual`), supplier_code, supplier_name, supplier_lot_number, manufacturer_lot_number, manufactured_on, expires_on, received_on, quality_status (`available, quarantine, inspection, blocked, rejected`), status_reason, purchase_order_reference, production_order_id, notes, expiry_warned_at, expired_at, version, audit | **`uq (tenant_id, item_id, lot_number)`**; `ck expires_on ≥ manufactured_on`; remaining quantity = Σ balances |
| `serial_number` | id, item_id, serial_number, lot_id null, status (`in_stock, issued, dispatched, scrapped, returned_to_supplier, written_off`), site_id, location_id, stock_status, last_movement_id, version, created_at, updated_at | **`uq (tenant_id, item_id, serial_number)`**; `ck in_stock ⇔ location_id IS NOT NULL` |
| `serial_movement` | id, site_id, serial_id, movement_id, movement_line_id, from_location_id, to_location_id, from_status, to_status, occurred_at | append-only lifecycle history |
| `lot_genealogy` | id, parent_lot_id, child_lot_id, production_order_id, movement_id, quantity, created_at | `uq (parent_lot_id, child_lot_id, production_order_id)`, `ck parent ≠ child`; append-only |

### 4.7 Ledger and balances (plant level)

| Table | Columns | Constraints / business rules |
|---|---|---|
| `stock_movement` | id, site_id, movement_number, movement_type (§5.2), status (`draft, posted, cancelled`), reference_type (`purchase_order, production_order, maintenance_work_order, sales_order, customer, supplier, internal, project, adjustment, other`), reference_id, reference_number, production_order_id, reservation_id, adjustment_id, machine_id, reversal_of_id, is_reversal, external_source, external_id, occurred_at, posted_at, posted_by, reason, notes, version, audit | `uq (tenant_id, movement_number)`; **partial `uq (reversal_of_id)`** (reversed once); **partial `uq (tenant_id, external_source, external_id)`** (integration idempotency); `ck posted ⇔ posted_at` |
| `stock_movement_line` | id, site_id, movement_id, line_no, item_id, quantity, uom, conversion_factor, base_quantity, base_uom, from_location_id, to_location_id, from_status, to_status, lot_id, lot_number, lot_details jsonb, serial_numbers text[], unit_cost, reservation_line_id, reason_code, notes | `uq (movement_id, line_no)`; `ck quantity > 0, base_quantity > 0`; FK locations (same plant) |
| `inventory_ledger_entry` | id, seq bigint identity, site_id, movement_id, movement_line_id, movement_type, item_id, warehouse_id, location_id, lot_id, stock_status, quantity (signed), unit_cost, value (signed), balance_after, posted_at, posted_by | **append-only** (app role: SELECT, INSERT); `ck quantity ≠ 0`; `ix (tenant_id, item_id, posted_at)`, `ix (location_id)`, `ix (lot_id)`, `ix (movement_id)` |
| `inventory_balance` | id, site_id, warehouse_id, location_id, item_id, lot_id, lot_key (generated `COALESCE(lot_id, nil)`), stock_status, on_hand, reserved, last_receipt_at, last_movement_at, updated_at | **`uq (tenant_id, item_id, location_id, lot_key, stock_status)`**; **`ck on_hand ≥ 0`, `ck reserved ≥ 0`, `ck reserved ≤ on_hand`, `ck reserved = 0 OR stock_status = 'available'`**; `ix (tenant_id, site_id, item_id)`, `ix (lot_id)`, `ix (location_id)` |
| `item_valuation` | id, site_id, item_id, quantity, value, average_unit_cost, updated_at | `uq (tenant_id, site_id, item_id)`; written only by posting |

### 4.8 Reservations, consumption, adjustments (plant level)

| Table | Columns | Constraints / business rules |
|---|---|---|
| `material_reservation` | id, site_id, reservation_number, reference_type (`production_order, maintenance_work_order, internal, project, other`), reference_id, reference_number, production_order_id, machine_id, priority (1..5), required_date, expires_at, warehouse_id, status (`draft, pending_approval, reserved, partially_issued, fully_issued, released, cancelled, expired`), requested_by, decided_by, decided_at, decision_note, release_reason, notes, version, audit | `uq (tenant_id, reservation_number)`; FK warehouse same plant |
| `material_reservation_line` | id, site_id, reservation_id, line_no, item_id, uom (base), required_quantity, reserved_quantity, issued_quantity, location_id, lot_id, expiry_not_before, compatibility_override_reason, version | `uq (reservation_id, line_no)`; **`ck issued ≤ required`, `ck reserved + issued ≤ required`**, `ck ≥ 0` |
| `material_reservation_allocation` | id, site_id, reservation_line_id, balance_id, item_id, location_id, lot_id, allocated_quantity, open_quantity, issued_quantity, status (`open, closed`), allocated_at, closed_at | FK balance; `ck 0 ≤ open ≤ allocated`; `Σ open` per balance = `balance.reserved` (same transaction; checked by the reconciliation job) |
| `consumption_record` | id, site_id, record_number, reference_type (`production_order, maintenance_work_order, other`), reference_id, reference_number, production_order_id, status (`open, closed`), closed_at, closed_by, notes, version, audit | **`uq (tenant_id, reference_type, reference_key)`** with `reference_key = COALESCE(reference_id::text, reference_number)` (one record per order) |
| `consumption_plan_line` | id, site_id, record_id, item_id, planned_quantity, uom, source (`reservation, production_order, manual`), updated_at | `uq (record_id, item_id)` |
| `consumption_wastage` | id, site_id, record_id, item_id, quantity, reason_code (`process_loss, spillage, setup, quality_defect, damage, other`), notes, recorded_by, recorded_at | append-only; `ck quantity > 0` |
| `stock_adjustment` | id, site_id, adjustment_number, adjustment_type (`count, delta`), reason_code (`physical_count, damaged, lost, expired, discrepancy, data_correction, scrap, found, other`), warehouse_id, status (`draft, pending_approval, approved, rejected, posted, cancelled`), requires_approval, approval_rule, total_quantity_delta, total_value, submitted_by/at, decided_by/at, decision_note, posted_by/at, movement_id, notes, version, audit | `uq (tenant_id, adjustment_number)` |
| `stock_adjustment_line` | id, site_id, adjustment_id, line_no, item_id, location_id, lot_id, lot_number, stock_status, expected_quantity, counted_quantity, quantity_delta, posted_delta, unit_cost, value, serial_numbers text[], notes | `uq (adjustment_id, line_no)`; count lines need `counted ≥ 0`; delta lines need `delta ≠ 0` |

### 4.9 RLS and grants

All tables: `tenant_isolation` + `system_access`. Plant tables: restrictive `site_scope`.
`inventory_ledger_entry`, `serial_movement`, `lot_genealogy`, `consumption_wastage`,
`item_identifier` are **append-only** for the app role (no UPDATE, no DELETE). `item_identifier` and
`item_compatibility` additionally get DELETE (mapping data, audited by the command). No other
DELETE grants: movements, reservations and adjustments are cancelled, never deleted.

### 4.10 Indexing strategy

- Availability: `inventory_balance (tenant_id, site_id, item_id)` + the unique bucket key; partial
  index `WHERE on_hand > 0` for allocation candidates.
- Ledger history: `(tenant_id, item_id, posted_at)`, `(movement_id)`, `(lot_id)`, `(location_id)`;
  `seq` gives a strict posting order.
- Documents: `stock_movement (tenant_id, site_id, posted_at)`, `(production_order_id)`,
  `(reference_type, reference_id)`; reservations `(site_id, status)`, `(production_order_id)`.
- Lots: `(tenant_id, expires_on)` for the expiry job and report.
- Keyset pagination on uuid7 ids (time-ordered) for every list.

### 4.11 Transaction management

Every command is one PostgreSQL transaction (bus): validation, row locks, ledger inserts, balance
updates, valuation, reservation counters, serial updates, outbox events, audit, idempotency
record — all or nothing. Lock order is deterministic to avoid deadlocks: movement header →
reservation header → balance rows (sorted by id, `FOR UPDATE`) → valuation rows (sorted by item).
CHECK violations on balances (`23514`) become `409 INSUFFICIENT_STOCK`, never a 500.

### 4.12 Migration and seed strategy

Forward-only TypeScript migrations in `services/inventory/src/migrations` (same SQL for local
Postgres and Supabase, run by the kit with an advisory lock). `0001_initial` creates everything
above. Seed data is explicit, not implicit: `POST /uoms/seed-defaults` inserts the standard units
(EA, PCS, SET, BOX, PAL, ROLL, KG, G, T, L, ML, M, CM, MM, M2, H) and global conversions
(KG→G 1000, T→KG 1000, L→ML 1000, M→CM 100, M→MM 1000, CM→MM 10); idempotent. Opening stock is
loaded with `delta` adjustments (reason `found`/`data_correction`) or purchase receipts with
`reference_type = other` — never by SQL. The demo seed script gains warehouses and stock through
the same API.

### 4.13 Sample migration (excerpt)

```sql
CREATE TABLE inventory.inventory_balance (
  id uuid NOT NULL, tenant_id uuid NOT NULL, site_id uuid NOT NULL,
  warehouse_id uuid NOT NULL, location_id uuid NOT NULL, item_id uuid NOT NULL,
  lot_id uuid,
  lot_key uuid GENERATED ALWAYS AS (COALESCE(lot_id, '00000000-0000-0000-0000-000000000000'::uuid)) STORED,
  stock_status varchar(20) NOT NULL,
  on_hand numeric(18,6) NOT NULL DEFAULT 0,
  reserved numeric(18,6) NOT NULL DEFAULT 0,
  last_receipt_at timestamptz, last_movement_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
  CONSTRAINT pk_inventory_balance PRIMARY KEY (id),
  CONSTRAINT uq_inventory_balance_bucket UNIQUE (tenant_id, item_id, location_id, lot_key, stock_status),
  CONSTRAINT ck_inventory_balance_on_hand CHECK (on_hand >= 0),
  CONSTRAINT ck_inventory_balance_reserved CHECK (reserved >= 0 AND reserved <= on_hand),
  CONSTRAINT ck_inventory_balance_reserved_status CHECK (reserved = 0 OR stock_status = 'available'),
  CONSTRAINT fk_inventory_balance_location FOREIGN KEY (tenant_id, site_id, location_id)
    REFERENCES inventory.storage_location (tenant_id, site_id, id)
);
```

---

## 5. Report 5 — Inventory business logic

### 5.1 Units and quantities

`toBase(item, qty, uom)`: same unit → factor 1; else item-specific conversion (direct, then
inverse), else global (direct, then inverse); none → `NO_CONVERSION`. `base = qty × factor` must
have ≤ 6 decimals and respect the base unit's decimals (EA = 0) → else `QUANTITY_PRECISION`.
Serial items need integer base quantities equal to the number of serials.

### 5.2 Movement types and ledger effects

| Type | From | To | Default reference | Ledger |
|---|---|---|---|---|
| `purchase_receipt` | — | location | purchase_order / supplier | +to |
| `production_receipt` | — | location | production_order (required) | +to; genealogy |
| `customer_return` | — | location | customer / sales_order | +to |
| `material_return` | — | location | production_order / maintenance_work_order | +to |
| `production_issue` | location | — | production_order (required) | −from |
| `material_issue` | location | — | maintenance_work_order / internal / project | −from |
| `sales_dispatch` | location | — | sales_order / customer | −from |
| `supplier_return` | location | — | supplier / purchase_order | −from |
| `scrap`, `write_off` | location | — | any | −from (any status) |
| `bin_transfer` | location | location (same warehouse) | internal | −from, +to |
| `warehouse_transfer` | location | location (other warehouse, same plant) | internal | −from, +to |
| `status_change` | location+status | same location, new status | quality | −old status, +new status |
| `adjustment` | location (delta < 0) | location (delta > 0) | adjustment | ± |

Receipt status default: `inspection` if the item requires inspection on receipt; `quarantine` if
the target warehouse is a quarantine warehouse; else `available`. For lot items the lot's status
wins (an existing quarantined lot stays quarantined). An explicit `to_status` needs
`inventory.quality.manage`.

### 5.3 Posting algorithm

1. Lock the movement (`draft`), load lines, check items (active in the master; inbound refused for
   blocked/obsolete items), locations (active, storable, same plant, allowed item types), lots
   and serials.
2. Expand lines into **ledger deltas** `(item, location, lot, status, ±qty)`. Outbound lines of lot
   items without a lot are **auto-picked** by the item's allocation strategy from free available
   stock at the source location (split across lots).
3. Lock affected balance rows in id order; insert missing buckets (`ON CONFLICT DO NOTHING`).
4. Check free stock for unreserved outbound deltas: `qty ≤ on_hand − reserved`
   (`INSUFFICIENT_STOCK` with available quantity in the details).
5. Update balances, insert ledger entries with `balance_after`, update valuation (§5.6), serials,
   reservation counters, lots (status, received date).
6. Mark the movement `posted`; emit events; re-evaluate reorder points of touched items (§5.8).

### 5.4 Reversal

Allowed for `posted`, non-reversal movements not already reversed (`ALREADY_REVERSED`). Creates a
movement of the same type with `is_reversal = true`, `reversal_of_id`, negated deltas with the
original unit costs, and runs the same checks (a receipt whose stock was consumed cannot be
reversed). Reservation issues: the issued quantity returns to free stock and the line's
`issued_quantity` decreases. Serials go back to their previous location/status. Lot genealogy is
kept (conservative for recalls).

### 5.5 Allocation (FIFO / FEFO)

Candidates: `available` buckets of the item in the plant with `free = on_hand − reserved > 0`,
filtered by warehouse, location, lot restrictions and lot expiry: lots with `expires_on < max(today,
required_date)` or `< expiry_not_before` are excluded. Order:

- **FEFO**: `expires_on` ascending (no expiry last), then lot received date, then bucket age;
- **FIFO**: lot received date (or bucket `last_receipt_at` for untracked stock) ascending, then
  expiry.

Ties break on location code and id (deterministic). The strategy is the item's setting, else the
policy default. Allocation takes what exists: `reserved < required` is a partial reservation.

### 5.6 Valuation (moving average per plant)

Inbound with unit cost *c*: `value += q × c`, `quantity += q`, `avg = value / quantity`. Inbound
without cost uses the current average (or the item's standard cost when there is none). Outbound:
`value −= q × avg`; when quantity reaches 0 the value is 0. Transfers and status changes keep
value. Ledger entries carry unit cost and signed value, so valuation at any date is a sum.

### 5.7 Reservation lifecycle

`draft → submit → pending_approval | reserved`; `pending_approval → approve → reserved`,
`→ reject → cancelled`; `reserved|partially_issued → issue → partially_issued | fully_issued`;
`draft|pending_approval|reserved → cancel → cancelled` (nothing issued); `reserved|partially_issued
→ release → released` (frees allocations); `reserved|partially_issued → expire → expired` (job,
`expires_at` passed). `allocate` (re-run for unallocated remaining quantity) is allowed in
`reserved` and `partially_issued`. Approval is required when the policy lists the reference type;
the approver is not the requester. Allocation status (derived): `full`, `partial`, `none`.

Issue: per line, quantity ≤ open allocated quantity (`ISSUE_EXCEEDS_RESERVATION`); allocations are
consumed in allocation order; a movement (`production_issue` for production orders, else
`material_issue`) references the reservation and order.

Maintenance: with `machine_id`, a spare part that has compatibility entries must match the machine
or its category (`PART_NOT_COMPATIBLE`) unless `compatibility_override_reason` is given.

### 5.8 Replenishment signals

After posting, for each touched (plant, item) with a stock policy: `available = Σ on_hand − reserved`
of `available` buckets. If `available ≤ reorder_point` and `below_reorder_since` is null → set it,
publish `stock.below_reorder_level` (suggested quantity = `reorder_quantity` or
`max − available`). If above → clear. The reorder report lists items at or below the point with
preferred supplier and lead time.

### 5.9 Consumption and variance

Per consumption record (one per order): planned (plan lines), issued (Σ issue movements
referencing the order), returned (Σ `material_return`), net = issued − returned, wasted (Σ
wastage entries; part of net), variance = net − planned, variance % = variance ÷ planned × 100
(null when nothing was planned). Plan lines come from the reservation (required quantities) or are
set explicitly (the web loads the production order's materials). Records are created by the first
reservation, issue or plan for an order; closing freezes wastage entry; a closed production order
closes its record.

Example: planned 100 kg, issued 110 kg, returned 2 kg → net 108 kg, variance +8 kg, +8 %.

### 5.10 Adjustments

`draft → submit → pending_approval | approved` (no approval needed) → `post → posted`;
`pending_approval → approve | reject`; `draft|pending_approval|approved → cancel`. Submit snapshots
expected quantities and computes deltas and value (delta × average cost, or line cost for found
stock). Approval rule (policy): `always`; `never`; or `threshold` → needed when |Σ value| >
value threshold, or any |line delta| > quantity threshold, or any line's item type is listed.
Separation of duties: the approver is neither creator nor submitter. Posting a count recomputes
`delta = counted − current on_hand`; if the balance moved since submission the line records
`posted_delta ≠ quantity_delta` and the response lists the drift. Variance ≠ 0 on a count publishes
`stock.discrepancy_detected`.

### 5.11 Lot expiry and quality

The maintenance job: lots expiring within `expiry_warning_days` → `lot.expiring` once
(`expiry_warned_at`); expired lots → `lot.expired` once (`expired_at`) and, with `auto_block_expired`,
a system `status_change` movement moves their available stock to `blocked`. Quality changes on a
lot move all its balances in the plant(s) in scope and set the lot status.

### 5.12 Traceability

Backward (where did it come from): recursive over `lot_genealogy` parent links, with supplier,
supplier lot, receipt movements. Forward (where did it go): recursive over child links, plus every
outbound movement of the lots (production orders, dispatches with reference numbers). Depth ≤ 20.

---

## 6. Report 6 — Service architecture

One deployable service, ten internal modules with clear data ownership. Modules talk through
function calls inside a transaction; only the outside world sees events and APIs. Boundaries are
drawn so a module could be extracted later (no cross-module table writes except through the
posting engine).

| Logical service (prompt §6) | Module (`services/inventory/src/application/…`) | Owns | Notes |
|---|---|---|---|
| 6.1 Inventory Catalog | `catalog.ts` | uom, uom_conversion, item_setting, item_identifier, item_supplier, item_compatibility, item_stock_policy, inventory_policy | Item master stays in product-definition |
| 6.2 Warehouse Management | `warehouses.ts` | warehouse, storage_location | |
| 6.3 Inventory Transaction | `movements.ts` + `ledger.ts` (posting engine) | stock_movement(+line), inventory_ledger_entry, serial_movement | Only writer of ledger and balances |
| 6.4 Inventory Balance | `ledger.ts` (projection), `queries.ts` | inventory_balance, item_valuation | **Transactional projection** of the ledger (same transaction), not derived on read; reconciliation job verifies Σ ledger = balance |
| 6.5 Material Reservation | `reservations.ts` | material_reservation(+line, allocation) | Calls the posting engine for issues |
| 6.6 Batch & Traceability | `lots.ts` | inventory_lot, serial_number, lot_genealogy | |
| 6.7 Material Consumption | `consumption.ts` | consumption_record, plan lines, wastage | Actuals read from the ledger |
| 6.8 Stock Adjustment | `adjustments.ts` | stock_adjustment(+line) | Calls the posting engine |
| 6.9 Inventory Reporting | `reports.ts` | — (read models over the tables) | Synchronous SQL with limits; large exports later asynchronous |
| 6.10 Integration & Events | `consumers.ts`, `events.ts`, outbox | projections | Transactional outbox; idempotent inbox |

Process layout: `inventory-api` (HTTP), `inventory-relay` (outbox → Kafka), `inventory-consumers`
(projections + production order reactions), `inventory-maintenance` (expiry, reservation expiry,
reconciliation). No distributed transactions: production → inventory is a synchronous call from
the web/production to inventory's reservation API (owner of the data), and inventory → production
is events only.

Error and retry handling: commands are idempotent (`Idempotency-Key`; integrations also
`external_source` + `external_id`); consumers are idempotent (inbox) and dead-letter after retries;
the relay retries publishing with backoff. Compensation: cancelled/closed orders release
reservations (consumer).

---

## 7. Report 7 — API specification

All endpoints under **`/api/v1/inventory`** (gateway → inventory-service). JSON, organization header,
RFC 9457 problems with stable codes, `Idempotency-Key` on every command, `If-Match` on versioned
updates and lifecycle actions, keyset pagination (`cursor`, `limit` ≤ 200), `?dry_run=true` on
commands (validates and returns the projected result without committing). Reads run in a
transaction scoped to the plants where the caller holds the read permission. Quantities and money
are decimal strings.

### 7.1 Endpoints

| Area | Method & path | Permission |
|---|---|---|
| Units | GET/POST `/uoms` · PATCH `/uoms/{id}` · POST `/uoms/{id}/activate\|deactivate` · POST `/uoms/seed-defaults` | item.read / item.manage |
| Conversions | GET/POST `/uom-conversions` · PATCH `/uom-conversions/{id}` · POST `/uom-conversions/{id}/activate\|deactivate` · GET `/convert?item_id&quantity&from&to` | item.read / item.manage |
| Policy | GET `/policy` · PUT `/policy` | item.read / policy.manage |
| Items | GET `/items` (q, item_type, status, site_id, stock_state=`low\|out\|in_stock`, cursor) · GET `/items/{id}` · PUT `/items/{id}/settings` | item.read / item.manage |
| | GET `/items/{id}/stock` · GET `/items/{id}/movements` · GET `/items/{id}/lots` · GET `/items/{id}/reservations` | stock.read / movement.read / reservation.read |
| | POST `/items/{id}/identifiers` · POST `/item-identifiers/{iid}/remove` · GET `/lookup?code=` (barcode, SKU, lot, serial) | item.manage / item.read |
| | GET/POST `/items/{id}/suppliers` · PATCH `/item-suppliers/{sid}` · POST `/item-suppliers/{sid}/activate\|deactivate` | item.read / item.manage |
| | GET/POST `/items/{id}/compatibility` · POST `/item-compatibility/{cid}/remove` · GET `/compatible-parts?machine_id=` | item.read / item.manage |
| | GET `/items/{id}/stock-policies` · PUT `/items/{id}/stock-policies/{siteId}` | item.read / stock_policy.manage |
| Warehouses | GET/POST `/warehouses` · GET/PATCH `/warehouses/{id}` · POST `/warehouses/{id}/activate\|deactivate` · GET `/warehouses/{id}/stock` | warehouse.read / warehouse.manage |
| Locations | GET `/warehouses/{id}/locations` · POST `/warehouses/{id}/locations` · PATCH `/locations/{id}` · POST `/locations/{id}/activate\|deactivate\|block` | warehouse.read / warehouse.manage |
| Stock | GET `/stock` (site, warehouse, location, item, lot, status, positive_only) · GET `/availability?site_id&item_ids` · POST `/availability-check` · GET `/ledger` | stock.read |
| Movements | GET `/movements` · GET `/movements/{id}` · POST `/movements` (any type) · POST `/movements/receipts` · `/movements/production-receipts` · `/movements/issues` · `/movements/transfers` · `/movements/returns` · `/movements/scrap` · `/movements/status-changes` | movement.read / movement.create (+ movement.post when `post` is true, default) |
| | POST `/movements/{id}/post` · `/movements/{id}/cancel` · `/movements/{id}/reverse` | movement.post / movement.create / movement.reverse |
| Reservations | GET `/reservations` · POST `/reservations` · GET `/reservations/{id}` · POST `/reservations/{id}/submit\|approve\|reject\|allocate\|release\|cancel` · POST `/reservations/{id}/issue` | reservation.read / create / approve / release / issue |
| Lots | GET `/lots` · POST `/lots` · GET `/lots/{id}` · PATCH `/lots/{id}` · POST `/lots/{id}/status` · GET `/lots/{id}/traceability` · GET `/lots/{id}/movements` | stock.read / lot.manage / quality.manage |
| Serials | GET `/serials` · GET `/serials/{id}` (with history) | stock.read |
| Consumption | GET `/consumption` · POST `/consumption` (create with plan) · GET `/consumption/{id}` · PUT `/consumption/{id}/plan` · POST `/consumption/{id}/wastage` · POST `/consumption/{id}/return` · POST `/consumption/{id}/close\|reopen` | consumption.read / consumption.record (+ movement.post for return) |
| Adjustments | GET `/adjustments` · POST `/adjustments` · GET `/adjustments/{id}` · PATCH `/adjustments/{id}` (draft) · POST `/adjustments/{id}/submit\|approve\|reject\|post\|cancel` | adjustment.read / create / approve / post |
| Reports | GET `/reports/stock-summary` · `stock-movements` · `stock-valuation` · `material-consumption` · `expiry` · `stock-aging` · `turnover` · `reorder` · `variance` · GET `/dashboard` | report.read (valuation: valuation.read) |
| Platform | GET `/events` · GET `/audit` | event.read / audit.read |

Prompt mapping: `POST /inventory/items` → product-definition `POST /api/v1/items` + `PUT
/inventory/items/{id}/settings`; `PATCH /items/{id}/status` → product-definition
`POST /api/v1/items/{id}/block|unblock|obsolete`; `POST /warehouses/{id}/locations` as written;
everything else as written or more specific.

### 7.2 Example: issue against a reservation

```http
POST /api/v1/inventory/reservations/{id}/issue
Idempotency-Key: 6f…   If-Match: "3"
{ "lines": [ { "reservation_line_id": "…", "quantity": "40", "serial_numbers": [] } ],
  "occurred_at": "2026-12-06T08:00:00Z", "notes": "Shift A" }
→ 200 { "reservation": {…status: "partially_issued"…}, "movement": {…movement_number: "MV-000042", status: "posted"…} }
```

### 7.3 Error codes (new)

`ITEM_NOT_FOUND`, `ITEM_NOT_ACTIVE`, `NO_CONVERSION`, `QUANTITY_PRECISION`, `UOM_EXISTS`,
`CONVERSION_EXISTS`, `WAREHOUSE_CODE_EXISTS`, `LOCATION_CODE_EXISTS`, `LOCATION_HIERARCHY`,
`LOCATION_NOT_USABLE`, `LOCATION_ITEM_TYPE`, `WRONG_PLANT`, `LOT_REQUIRED`, `LOT_NOT_ALLOWED`,
`LOT_EXISTS`, `LOT_ITEM_MISMATCH`, `SERIALS_REQUIRED`, `SERIAL_COUNT_MISMATCH`, `SERIAL_EXISTS`,
`SERIAL_NOT_IN_STOCK`, `INSUFFICIENT_STOCK`, `STOCK_NOT_AVAILABLE`, `MOVEMENT_NOT_DRAFT`,
`ALREADY_REVERSED`, `CANNOT_REVERSE`, `INVALID_MOVEMENT`, `REFERENCE_REQUIRED`,
`ORDER_NOT_FOUND`, `ISSUE_EXCEEDS_RESERVATION`, `PART_NOT_COMPATIBLE`, `RESERVATION_ISSUED`,
`SELF_APPROVAL`, `ADJUSTMENT_EMPTY`, `CONSUMPTION_CLOSED`, `STATUS_PERMISSION`,
`EXTERNAL_ID_EXISTS`, `REASON_REQUIRED`.

---

## 8. Report 8 — Events, integrations and AI readiness

### 8.1 Events (outbox → Kafka, `mom.inventory.<entity>.<event>.v1`, topic `mom.inventory.<entity>.events.v1`)

| Event | Prompt name | Data (main fields) |
|---|---|---|
| `item.settings_updated` | InventoryItemCreated/Updated (inventory side; creation itself is product-definition's `item.created`) | item_id, changed fields |
| `stock.received` (purchase/production/customer/material return) | StockReceived | movement id/number/type, site, reference, lines (item, lot, location, status, base qty, unit cost) |
| `stock.issued` (production/material issue, dispatch, supplier return) | StockIssued | same |
| `stock.transferred` | StockTransferred | same with from/to |
| `stock.adjusted`, `stock.scrapped`, `stock.status_changed` | StockAdjusted | same |
| `stock.movement_reversed` | — | original + reversal ids |
| `stock.availability_changed` | InventoryAvailabilityChanged | site, item, on_hand, reserved, available, quarantined, blocked (one per item per movement) |
| `stock.below_reorder_level` | InventoryBelowReorderLevel | site, item, available, reorder_point, suggested quantity, preferred supplier |
| `stock.discrepancy_detected` | StockDiscrepancyDetected | adjustment, lines with expected/counted/delta |
| `reservation.created`, `reservation.allocated`, `reservation.shortage_detected`, `reservation.released`, `reservation.cancelled`, `reservation.expired`, `reservation.issued` | MaterialReserved, MaterialReservationReleased | reservation, reference, lines (required, reserved, issued, shortage) |
| `consumption.material_consumed`, `consumption.material_returned`, `consumption.wastage_recorded`, `consumption.closed` | MaterialConsumed, MaterialReturned | record, reference, item, quantities, variance |
| `lot.created`, `lot.status_changed`, `lot.expiring`, `lot.expired` | BatchCreated, BatchExpired | lot, item, status, dates |
| `adjustment.submitted`, `adjustment.approved`, `adjustment.rejected`, `adjustment.posted` | StockAdjusted | adjustment summary |
| `warehouse.state` (compacted), `warehouse.created/updated/status_changed` | — | for other services' projections |

### 8.2 Consumed

| Topic | Effect |
|---|---|
| `mom.organization.site.state.v1` | `site_ref` |
| `mom.product_definition.item.state.v1` | `item_ref` |
| `mom.resources.machine.state.v1` | `machine_ref` |
| `mom.production.production_order.state.v1` | `production_order_ref`; `cancelled` or `rejected` → release the order's open reservations; `closed` → release + close the consumption record (system actor, events published) |

### 8.3 Production

| Step (prompt §8) | Interface |
|---|---|
| 1–2 Receive requirements, check availability | Web/production reads `GET /api/v1/production-orders/{id}/materials`, calls `POST /inventory/availability-check` |
| 3–5 Reserve, shortages, inform planning | `POST /inventory/reservations` (`reference_type = production_order`); response and `reservation.shortage_detected` carry shortages |
| 6 Issue at start | `POST /reservations/{id}/issue` → `production_issue` + `consumption.material_consumed` |
| 7 Actual consumption | Consumption record: issued − returned, wastage, variance |
| 8 Unused returns | `POST /consumption/{id}/return` (`material_return`) |
| Finished goods | `POST /movements/production-receipts` (output lot + genealogy) |
| Order cancelled/closed | Consumer releases reservations, closes consumption |

### 8.4 Procurement (future service)

Reorder report and `stock.below_reorder_level` (with suggested quantity, preferred supplier and
lead time) are the replenishment signal. Open purchase orders are not known to inventory yet:
when procurement exists, it publishes `purchase_order.state` and inventory adds on-order quantity
to the projection; receipts reference POs already (`reference_type = purchase_order`).

### 8.5 Maintenance (future service)

Reservations with `reference_type = maintenance_work_order`, `reference_number`, `machine_id`;
compatible parts by machine (`GET /compatible-parts?machine_id=`); compatibility check on reserve;
issue → `material_issue`; returns; consumption record per work order. When maintenance-service
exists it calls the same API and consumes `reservation.*` and `consumption.*`.

### 8.6 Quality (future service)

Receipts of items with `inspection_on_receipt` land in `inspection` status and publish
`stock.received` with that status — the trigger for an inspection lot. The decision comes back
as `POST /lots/{id}/status` (or `/movements/status-changes` for untracked stock); `lot.status_changed`
is published. Quarantine and rejected stock cannot be reserved or issued.

### 8.7 AI readiness

Agents (principal kind `agent`) use the same commands with explicit grants; the bus audits them
like humans; no agent writes balances. Useful surfaces: `GET /availability`, `POST
/availability-check`, `GET /reports/reorder`, `GET /reports/expiry`, `GET /ledger` (complete
history with unit costs for forecasting), `GET /lots/{id}/traceability`, reservations with
`?dry_run=true` (what-if without committing), and the event stream above. Ledger + balances +
reservations + consumption variance + lot genealogy provide clean training data for demand
forecasting, safety-stock optimisation, shortage prediction and wastage anomaly detection.

---

## 9. Permission matrix, roadmap and testing strategy

### 9.1 Permissions (organization migration `0006_inventory_permissions`)

`site` = can be granted for one plant. Owner holds everything. New system roles:
**Inventory Manager** (`inventory_manager`), **Inventory Controller** (`inventory_controller`),
**Warehouse Operator** (`warehouse_operator`) are created for every organization.

| Code | Scope | Admin | Factory Mgr | Inv. Mgr | Inv. Controller | Wh. Operator | Supervisor | Employee | Read-only |
|---|---|---|---|---|---|---|---|---|---|
| inventory.item.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| inventory.item.manage (settings, units, conversions, identifiers, suppliers, compatibility) | org | ✓ | | ✓ | | | | | |
| inventory.stock_policy.manage (min/max/reorder per plant) | site | ✓ | ✓ | ✓ | ✓ | | | | |
| inventory.policy.manage | org | ✓ | | ✓ | | | | | |
| inventory.warehouse.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| inventory.warehouse.manage | site | ✓ | ✓ | ✓ | | | | | |
| inventory.stock.read (balances, availability, lots, serials, ledger) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| inventory.movement.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| inventory.movement.create (drafts) | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | |
| inventory.movement.post | site | ✓ | ✓ | ✓ | | ✓ | ✓ | | |
| inventory.movement.reverse | site | ✓ | | ✓ | | | | | |
| inventory.lot.manage | site | ✓ | ✓ | ✓ | ✓ | ✓ | | | |
| inventory.quality.manage (quarantine, release, block, reject) | site | ✓ | ✓ | ✓ | | | | | |
| inventory.reservation.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| inventory.reservation.create | site | ✓ | ✓ | ✓ | | | ✓ | | |
| inventory.reservation.approve | site | ✓ | ✓ | ✓ | | | | | |
| inventory.reservation.release | site | ✓ | ✓ | ✓ | | | ✓ | | |
| inventory.reservation.issue | site | ✓ | ✓ | ✓ | | ✓ | ✓ | | |
| inventory.consumption.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |
| inventory.consumption.record (plan, wastage, close) | site | ✓ | ✓ | ✓ | | | ✓ | | |
| inventory.adjustment.read | site | ✓ | ✓ | ✓ | ✓ | ✓ | | | ✓ |
| inventory.adjustment.create (create, edit, submit, cancel) | site | ✓ | ✓ | ✓ | ✓ | | | | |
| inventory.adjustment.approve | site | ✓ | ✓ | ✓ | | | | | |
| inventory.adjustment.post | site | ✓ | ✓ | ✓ | ✓ | | | | |
| inventory.report.read | site | ✓ | ✓ | ✓ | ✓ | | ✓ | | ✓ |
| inventory.valuation.read (costs, values) | site | ✓ | ✓ | ✓ | ✓ | | | | ✓ |
| inventory.event.read | org | ✓ | | | | | | | |
| inventory.audit.read | org | ✓ | ✓ | ✓ | | | | | ✓ |

Prompt roles map to: Inventory Manager / Warehouse Manager → `inventory_manager` (organization-wide
or per plant); Inventory Controller → `inventory_controller`; Warehouse Operator →
`warehouse_operator`; Production Manager → `factory_manager`; Production Operator / Maintenance
Manager → `supervisor`; Procurement Manager / Auditor → `read_only`; Quality Manager →
`factory_manager` (or a custom role with `inventory.quality.manage`); Administrator → `admin`.

**Separation of duties.** Adjustment approval: approver ≠ creator and ≠ submitter
(`SELF_APPROVAL`), enforced in the command, not just the UI. The controller who creates a count
cannot approve it (no permission) and an approval is required by default. Reservation approval: approver ≠
requester. Reversal needs a separate permission and a reason. Posting a movement needs `post`
in addition to `create`.

### 9.2 Roadmap and milestones

| Milestone | Content | Status |
|---|---|---|
| M1 Foundations | Contracts, service skeleton, migration, projections, permissions, infra wiring | done |
| M2 Ledger | UoM/conversions, warehouses/locations, posting engine, movements (all types), reversals, balances, valuation | done |
| M3 Lots & quality | Lots, serials, status changes, expiry job, traceability | done |
| M4 Reservations & consumption | Allocation, approvals, issue, returns, wastage, variance, production consumer | done |
| M5 Adjustments | Counts, deltas, approval rules, posting, discrepancies | done |
| M6 Reports & UI | Dashboard, reports, all screens | done |
| M7 Next | Inter-plant transfers with in-transit, procurement on-order, maintenance/quality services, async exports, import jobs, label printing/scanning UX, cycle-count scheduling, landed cost / FIFO costing layers | planned |

### 9.3 Testing strategy

**Unit** (`test/domain.test.ts`): unit conversion and precision, FIFO/FEFO ordering with expiry
exclusions, moving average, consumption variance, adjustment approval rules, movement type rules,
reservation lifecycle.

**Integration** (real PostgreSQL, `test/inventory.int.test.ts`): schema drift; units + seed; item
settings, identifiers and lookup; warehouses and location hierarchy; purchase receipt (lot,
inspection status), quality release, transfer, issue, scrap, reversal (and refused reversal);
negative stock refused; reservations (FEFO, partial, shortage, approval, issue, release) and
**concurrent reservations of the last stock**; **concurrent issues**; duplicate API request
(idempotent replay) and duplicate integration posting (`external_id`); production order consumer
(cancel releases); maintenance spare part with compatibility; consumption variance and returns;
production receipt + genealogy + traceability both ways; serial lifecycle; adjustments (count,
four-eyes, drift); expiry job; reports and dashboard; plant isolation; ledger = balances
reconciliation after every scenario.

**End-to-end**: one test walks registration → receipt → inspection release → reservation →
issue → return → production receipt → reports, in the integration suite (HTTP level). The shared
database e2e suite migrates the new service as a non-superuser alongside the others.

---

## 10. Report 9 — Implementation and testing report

Status as of 2026-12-07 (implementation 2026-12-06, browser testing and follow-up fixes 2026-12-07). Nothing is committed yet; all changes are in the working tree.

### 10.1 What was built

| Area | Delivered |
|---|---|
| Contracts | `packages/contracts/src/inventory.ts`: bodies, views, queries, report rows, events and topics. `manufacturing-definition.ts` and the index export the new types. |
| Service | `services/inventory` (port 8106, schema `inventory`, database `mom_inventory`). Migration `0001-initial` creates 32 tables with RLS and grants. The service has 48 commands and 80 HTTP routes across four controllers: catalog, stock, operations and reports. |
| Ledger | One posting engine handles every movement type: receipt, issue, transfer, status change, return, scrap, adjustment, opening balance and reversal. It converts units (item-specific first, then global), refuses negative stock, values stock at weighted average cost, reverses a posting once, and replays idempotently. External ids are unique, which gives `EXTERNAL_ID_EXISTS`. |
| Lots and serials | Lots carry quality status, expiry and FEFO order. Serials are tracked one per unit. Traceability runs in both directions. Maintenance expires lots and blocks them. |
| Reservations and consumption | FEFO allocation under a row lock. Approval follows the policy, and the requester cannot approve their own request (`SELF_APPROVAL`). Issue against a reservation, with a compatibility check for spare parts. The consumption record keeps the plan, actuals, wastage, returns and variance. |
| Adjustments | Counts and deltas, with four-eyes approval above the policy threshold. Posting goes through the ledger. |
| Reports | Dashboard plus nine reports: stock summary, valuation (needs `inventory.valuation.read`), movements, material consumption, expiry, aging, turnover, reorder and variance. |
| Integrations | Consumers project items, sites, machines and production orders. When an order is cancelled, rejected or closed, its open reservations are cancelled; partially issued ones are released. A closed order also closes its open consumption record. Events go through the outbox to `mom.inventory.<entity>.events.v1`. |
| Platform Core | Organization migration `0006-inventory-permissions` adds 28 permissions and three system roles: `inventory_manager`, `inventory_controller` and `warehouse_operator`. Grants follow §9.1. Existing roles gain inventory grants, and existing tenants are backfilled. The service-kit dev role templates gain inventory access. |
| Infrastructure | Postgres init, Supabase bootstrap (login roles and REVOKE lists, including the missing workforce roles), Kong route, Vite proxy, docker-compose (migrate, api, relay, consumers, maintenance), CI image matrix, ESLint service boundaries, the e2e shared-database test, and the README. |
| Web | The pages are listed in §10.1.1. Navigation has eleven Inventory entries, each gated by permission. Routes are lazy-loaded. |

#### 10.1.1 Web pages

| Route | Page |
|---|---|
| `/inventory` | Dashboard by plant: items in stock, stock value, low and out of stock, reserved lines, quarantined or blocked stock, expiring and expired lots, open reservations, adjustments to decide, draft movements |
| `/inventory/items` | Item list with type, plant and stock-state filters, and a register dialog that creates the item in product-definition first |
| `/inventory/items/$itemId` | Item detail with stock totals. Tabs: stock, settings, planning (stock policy per plant), movements, suppliers, identifiers, compatibility |
| `/inventory/stock` | Balances by location, lot and status, plus the ledger |
| `/inventory/warehouses`, `/inventory/warehouses/$warehouseId` | Warehouses (create, activate, deactivate). Warehouse detail: the location hierarchy (create, block, activate, deactivate) and stock |
| `/inventory/movements`, `/inventory/movements/$movementId` | Movement list. A new-movement dialog for each type. Movement detail: post or cancel a draft, reverse, and links between a movement and its reversal |
| `/inventory/reservations`, `/inventory/reservations/$reservationId` | Reservations: create (production orders and machines chosen from pickers), submit, approve or reject, allocate, issue, release, cancel |
| `/inventory/lots`, `/inventory/lots/$lotId` | Lots and serials. Lot detail: quality status and two-way traceability |
| `/inventory/consumption`, `/inventory/consumption/$recordId` | Consumption records: plan, wastage, returns, variance, close and reopen |
| `/inventory/adjustments`, `/inventory/adjustments/$adjustmentId` | Adjustments: create, edit counts, submit, approve or reject, post, cancel |
| `/inventory/reports` | The nine reports, with filters and CSV export |
| `/inventory/settings` | Policy, units of measure and conversions |

### 10.2 Testing

- **Typecheck:** passes across the repository with 0 errors.
- **ESLint:** clean across the workspace.
- **Prettier:** clean on the changed files.
- **Web build:** `vite build` succeeds, with each inventory page set in its own lazy chunk.
- **Service build:** `tsup` succeeds.
- **Real processes:** the built `migrate`, `main` and `maintain --once` were run against the dev database. `/ready` responded, an authenticated request returned 200 and an unauthenticated one returned 401.
- **Browser:** headless Chrome, driven by Playwright, ran against the dev stack: the organization, product-definition, resources, production and inventory APIs, the inventory relay and consumers, and the Vite app. It signed in with dev auth as the owner of the seeded HMFM demo organization. The consumers filled the projections from Kafka: 47 items, 24 plants and 13 production orders. Each run recorded console errors and every API response of 400 or above.
  - **Page crawl:** all 11 inventory list pages loaded with no console errors and no failed requests.
  - **Workflow** (14 steps, all passing on the final code):
    1. create a warehouse and a location;
    2. post a lot-tracked purchase receipt (500 kg at $1.25, ledger value $625.00);
    3. see the balance on the stock page;
    4. reserve 100 kg for a production order picked from the list;
    5. issue 60 kg (the reservation becomes partially issued);
    6. open the consumption record (planned against issued, with variance);
    7. record wastage;
    8. put the lot in quarantine with a reason;
    9. create and submit a stock adjustment, then try to approve it as the requester, which is refused with `SELF_APPROVAL` and one clear message;
    10. view the dashboard, the reports and every item-detail tab.
  - **Further checks:**
    - a consumption record created through the production-order picker;
    - a reversal blocked when the dialog's reason is left blank;
    - a reversal refused with `CANNOT_REVERSE` when the received stock was already issued or quarantined;
    - a fresh receipt reversed successfully.
  - **Figures:** the dashboard and the stock-summary report matched the postings (on hand 3,140 − reserved 240 − quarantine 1,500 = 1,400 available).

| Suite | Result |
|---|---|
| inventory unit (`domain.test.ts`) | 13 passed |
| inventory integration (`inventory.int.test.ts`, real PostgreSQL) | 19 passed (stable over repeated runs) |
| organization | 40 passed (includes the new inventory permission and separation-of-duties test) |
| e2e (shared database, schemas, cross-schema denial, Kafka flows) | 6 passed |
| product-definition | 46 passed |
| resources | 35 passed |
| workforce | 32 passed |
| production | 10 passed |
| service-kit | 28 passed |
| web unit | 10 passed (includes `qs` and `toCsv`) |

The unit tests cover unit conversion, FEFO allocation, weighted-average valuation, variance, approval rules, movement rules and status lifecycles.

The integration tests cover:
- **Setup and catalog:** schema drift, units and items, and the location hierarchy.
- **Posting rules:**
  - a valuation error returns 400;
  - negative stock is refused;
  - transfer and status change;
  - a movement can be reversed only once.
- **Idempotency and permissions:** idempotent replay; `EXTERNAL_ID_EXISTS`; drafts; the post permission.
- **Reservation and issue:** FEFO reservation, then issue into consumption.
- **Concurrent reservations:** parallel requests never reserve more than is on hand (total reserved = 10).
- **Concurrent issues:** parallel issues of the same stock; exactly one succeeds.
- **Approvals and order events:**
  - a requester cannot approve their own reservation (`SELF_APPROVAL`);
  - when the production order is cancelled, its reservation is cancelled.
- **Spare parts:** the machine compatibility check and its override with a reason; serials.
- **Consumption:** variance, wastage, and returns (`RETURN_EXCEEDS_ISSUE`).
- **Lots:** quarantine and release, and traceability in both directions (finished lot ↔ material lot).
- **Maintenance:** lot expiry and blocking.
- **Adjustments:** four-eyes approval; self-approval is refused.
- **Plants and reports:** plant isolation, and the reports.
- **Integrity:** after every test, the integrity drift check must be empty.

A **contract-conformance test** parses the responses of 45 endpoints the web reads, each with its `@mom/contracts` schema. It also fails if a list endpoint comes back empty, so every schema is checked against real data.

Migration `0006` was also run against a copy of the dev `mom_organization` database, which has 3 tenants and was at migration 0003. Migrations 0004–0006 applied cleanly, and per-role inventory grant counts matched the matrix:

| Role | Inventory grants |
|---|---|
| admin | 28 |
| inventory_manager | 27 |
| factory_manager | 24 |
| inventory_controller | 14 |
| supervisor | 13 |
| warehouse_operator | 11 |
| read_only | 10 |
| employee | 4 |

The copy was then dropped.

### 10.3 Defects found and fixed during testing

- **Report window:** the conformance test showed that reports left out entries posted at the moment of the request, because the default upper bound was exclusive. The default `to` now covers everything posted up to the request. An explicit `to` stays exclusive.
- **Status codes:** recording wastage and returning material now answer 201 instead of 200.
- **Type and dead-code cleanup:**
  - a local `Pick` interface shadowed TypeScript's `Pick` and was renamed `OutboundPick`;
  - an unneeded cast was removed;
  - unused helpers, a rule constant and a contract type were removed.

Browser testing found these further problems in the web app, all now fixed:

- **Reversing a movement always failed.** The server requires a reason, but the reverse button sent none, so every reversal returned 422. `reverse` now opens the reason dialog, and the reason is required there.
- **Required fields:** `FormModal` (shared with workforce) now refuses blank fields marked required before it sends anything. Before, the server answered "expected string, received null".
- **Raw ids:** reservations and consumption records asked for the production order and the machine as typed ids. They now use pickers. `ProductionOrderPicker` (new, in `components/Pickers.tsx`) lists the plant's orders that can still take material. The machine field uses the existing `MachinePicker`. `FormModal` custom fields now receive the whole form, so a picker can follow the chosen plant.
- **Errors shown twice:** a refused action (for example `SELF_APPROVAL`) showed its error toast twice, because `ActionBar` and `useInvRun().run` both reported it. Inventory pages now pass `submit`, as the workforce pages do.
- **Invalid HTML:** the movements list on the consumption detail page put a badge (`<div>`) inside a `<p>`, and React reported it.
- **Smaller fixes:**
  - success messages are in the past tense ("Movement reversed", not "Movement reverse");
  - on the stock tables, unreserved quantity in quarantined, inspection, blocked or rejected stock is dimmed, with a hint that it cannot be used;
  - the report column `site_id` is headed "plant".

### 10.4 Behaviour to note

- **Spare-part compatibility:** an item with no compatibility entries fits any machine. Once an item lists a machine or machine category, an issue to any other machine is refused with `PART_NOT_COMPATIBLE`, unless a user with the override permission gives a reason.
- **Error codes beyond §7.3:** the service also returns these codes:
  - lookup failures (`*_NOT_FOUND`);
  - duplicates (`SUPPLIER_EXISTS`, `STOCK_POLICY_EXISTS`, `COMPATIBILITY_EXISTS`, `SERIAL_DUPLICATE`);
  - stock and lot guards (`WAREHOUSE_HAS_STOCK`, `LOCATION_HAS_STOCK`, `LOT_EXPIRED`, `LOT_RESERVED`);
  - order and quantity checks (`ORDER_NOT_OPEN`, `RETURN_EXCEEDS_ISSUE`, `WASTAGE_EXCEEDS_CONSUMPTION`);
  - `COUNT_INCOMPLETE`;
  - the platform codes (`VERSION_CONFLICT`, `INVALID_STATE_TRANSITION`).

### 10.5 UI completion pass (2026-12-07)

A review of §3 and of every API route against the web app found screens the plan lists, and API features, with no UI. They are now built:

| Area | Added |
|---|---|
| Item detail | Tabs **Lots & serials** (for tracked items), **Reservations** and **Documents** (the shared attached-documents component, `entity_type = item`) |
| Warehouses | **Edit** a warehouse (name, type, address, description) and a location (name, storable, capacity, max weight, storage conditions, allowed item types) |
| Reservations | **Fill lines from the production order's materials**; **availability check** before reserving; for maintenance reservations, the **spare parts that fit the machine**, with free stock, to add as lines; a unit per line |
| Lots & serials | **Register a lot** ahead of its receipt; **edit lot details** (supplier data, dates, purchase order, notes); a new **serial number page** (`/inventory/serials/$serialId`) with its movement history; serial rows open it |
| Settings | **Edit and deactivate/activate** units and conversions; the conversion item is chosen with the item picker, not a typed id; a **unit converter** tab |
| Item suppliers | **Edit** a supplier (lead time, minimum order, purchase unit, price, currency, preferred) |
| Code lookup | **Find by code** on the dashboard and the items page: an item code, barcode/SKU, lot or serial number opens its page; several matches are listed |
| Confirmations | Posting a movement, approving a reservation, approving or posting an adjustment, and closing a consumption record now ask first (`ActionBar` `confirm` option) |
| Separation of duties | Approve/Reject are hidden from the requester of a reservation and from the creator or submitter of an adjustment, matching the server rule; the requester sees a "waiting for someone else" note |
| Polish | Action captions are capitalised in the shared `ActionBar` (workforce buttons too); `InventoryItemPicker` shows pre-filled items and no longer searches for a picked label |

Browser testing of these parts (headless Chrome, signed in as the generic owner of the local SMOKE12410 organization) passed 11 steps:
- edit a warehouse and a location (restricting a location to raw items then made a spare-part receipt fail with `LOCATION_ITEM_TYPE`, as it should);
- create, edit, deactivate and activate a unit; create an item conversion with the picker, edit its factor; the converter gave 2 trays = 48 EA at factor 24;
- add and edit an item supplier;
- save a draft receipt, then post it through the confirmation dialog;
- receive two serial numbers and open the serial page from the item's Lots & serials tab;
- register a lot and edit its expiry and notes;
- find by code: a serial number, a lot number and an item code each opened their page;
- a reservation filled from an order's materials (MOTOR 10, BOLT 42), with the availability check reporting the MOTOR shortage;
- the item's Reservations and Documents tabs;
- an adjustment the user submitted shows no Approve button and the four-eyes note;
- a crawl of all 11 list pages, an issue against the new reservation and the close confirmation on its consumption record. No console errors and no unexpected API errors.

The test found one more defect, now fixed: **the issue dialog pre-filled each line with its remaining requirement**, so a reservation with a shortage line could not be issued at all (`ISSUE_EXCEEDS_RESERVATION`). It now offers only lines with reserved stock, pre-filled with the reserved quantity in the base unit, and explains why shortage lines are missing.

Two test items were created in SMOKE12410 through the product-definition API for this test: `SP-TEST-SER` (serial-tracked spare) and `RM-TEST-LOT` (lot-tracked raw material).

A follow-up run (after the local resources database got its `0002_machine_asset` migration) covered what was left:

- **Compatibility:** the item's "Add compatibility" dialog asked for a typed machine or category id. It now offers a machine picker or a machine-category picker, depending on the target, and requires one. Adding machine `MC-CMP-1` to `SP-TEST-SER` worked; adding it twice gave a clear `COMPATIBILITY_EXISTS` error.
- **Compatible-parts panel:** a maintenance reservation for `MC-CMP-1` listed `SP-TEST-SER · 2 EA free`; one click added it as a line. Reserving 5 gave a partial reservation (2 reserved, 3 short).
- **Issue dialog:** on that reservation it offered 2 EA (the reserved quantity) with serial selection, and showed the shortage note.
- **Document upload:** without file storage configured (no Supabase keys locally) the upload fails with "File storage is not configured on the server" and the page stays usable. A real upload needs storage and was not tested.

Data added in SMOKE12410: machine category `CMP-TEST`, machine `MC-CMP-1`, its compatibility with `SP-TEST-SER`, and reservation RS-000002.

### 10.6 Known gaps

Closed since the first report:
- **Supabase bootstrap:** `infra/supabase/bootstrap.sql` now creates the `inventory_*` and `workforce_*` login roles. The earlier report was wrong to say resources and production were missing: they were already there.
- **Dev database:** the local dev `mom_organization` database has been migrated through 0006. Grants per tenant match §9.1 (for example 28 inventory permissions for admin).
- **Browser:** see §10.2.

Still open:
- **Browser test coverage:** the browser test is a script kept outside the repository, run once by hand. It is not in CI. It covered one user (the owner), so permission-gated hiding of buttons for the other roles was not checked in the browser; it is covered only by the API tests. Not covered in the browser: transfers, count-sheet adjustments, returns, lot traceability through production receipts, CSV export, and a document upload with real file storage.
- **Test data in the dev database:** the browser runs left test data in the local HMFM and SMOKE12410 organizations (in SMOKE12410: warehouses `WS-…`, units `T…`, the two test items, receipts, serials, lots, reservations and an adjustment). In HMFM: warehouses `WH-T…`, receipts, reservations `RS-…`, adjustments, a quarantined lot and a consumption record. Postings are append-only, so remove it only by resetting the local database.
- **M7:** the M7 items in §9.2 are not started: inter-plant transfers with in-transit stock, procurement on-order quantities, the maintenance and quality services, async exports, import jobs, label printing and scanning, cycle-count scheduling, and FIFO or landed costing.

### 10.7 Unit catalog published to other modules (added 2026-12-10)

Product definition (BOM lines) and procurement (requisition and order lines) now accept units
other than an item's base unit, converted with this module's catalog (Module B §8.8, Module H
§12.5). Inventory stays the owner:

- **State topics.** Every change to a unit or conversion (create, update, activate, deactivate,
  seed) publishes `mom.inventory.uom.state.v1` or `mom.inventory.uom_conversion.state.v1`
  (compacted). `factor` is sent as a string, `item_id` NULL for a global conversion.
- **Catch-up.** Migration `0002_unit_catalog_state` adds `state_published_version` to `uom` and
  `uom_conversion`. Maintenance step 5 (`publishUnitCatalog`, run first) publishes every row whose
  version was never published, which covers units and conversions created before this change; the
  result reports `unitStatesPublished`.
- **One rule.** The lookup order and the precision rule moved to `@mom/kernel` (`uom.ts`);
  `domain/quantities.ts` re-exports them, so inventory's own behaviour is unchanged.
- **Tests.** "publishes the unit catalog as state, and republishes what was never published":
  seeded units and conversions appear as state; an item conversion BOX → EA goes through versions
  1 (24), 2 (20) and 3 (inactive); maintenance publishes nothing when up to date, republishes a row
  marked unpublished with the same version, then nothing again. Inventory integration: 35 tests
  pass.
