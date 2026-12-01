"""Item: the single master for everything stocked or made (docs/02 Module 1).

Raw materials, components, semi-finished and finished goods, spares,
consumables, packaging and tools are all Items, distinguished by
``item_type``. Variants (template + attributes) arrive with BOMs in Phase 2.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from typing import Any, ClassVar
from uuid import UUID

from mom.kernel.domain import AggregateRoot
from mom.kernel.errors import ErrorCollector, InvalidStateTransition
from mom.kernel.ids import uuid7
from mom.kernel.state_machine import StateMachine, Transition

CODE_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9._/-]{0,39}$")
UOM_PATTERN = re.compile(r"^[A-Z0-9]{1,10}$")
MAX_ATTRIBUTES = 50


class ItemType(StrEnum):
    RAW = "raw"
    COMPONENT = "component"
    SEMI_FINISHED = "semi_finished"
    FINISHED = "finished"
    SPARE = "spare"
    CONSUMABLE = "consumable"
    PACKAGING = "packaging"
    TOOL = "tool"


class TrackingMode(StrEnum):
    NONE = "none"
    LOT = "lot"
    SERIAL = "serial"


class ProcurementType(StrEnum):
    MAKE = "make"
    BUY = "buy"
    BOTH = "both"


class ItemStatus(StrEnum):
    ACTIVE = "active"
    BLOCKED = "blocked"
    OBSOLETE = "obsolete"


ITEM_LIFECYCLE: StateMachine[ItemStatus] = StateMachine(
    "Item",
    [
        Transition("block", frozenset({ItemStatus.ACTIVE}), ItemStatus.BLOCKED),
        Transition("unblock", frozenset({ItemStatus.BLOCKED}), ItemStatus.ACTIVE),
        Transition(
            "obsolete", frozenset({ItemStatus.ACTIVE, ItemStatus.BLOCKED}), ItemStatus.OBSOLETE
        ),
    ],
)

# Item types that are normally manufactured in-house versus purchased; used to
# default procurement and to reject contradictory combinations.
_MAKE_TYPES = {ItemType.SEMI_FINISHED, ItemType.FINISHED}
_BUY_ONLY_TYPES = {ItemType.RAW, ItemType.SPARE, ItemType.CONSUMABLE}


@dataclass(eq=False)
class Item(AggregateRoot):
    aggregate_type: ClassVar[str] = "Item"
    event_prefix: ClassVar[str] = "mom.product_definition.item"

    id: UUID
    tenant_id: UUID
    code: str
    name: str
    item_type: ItemType
    base_uom: str
    tracking: TrackingMode
    procurement: ProcurementType
    status: ItemStatus
    created_at: datetime
    updated_at: datetime
    description: str | None = None
    shelf_life_days: int | None = None
    attributes: dict[str, Any] = field(default_factory=dict)
    version: int = 1

    # -- creation ------------------------------------------------------------------------

    @classmethod
    def create(
        cls,
        *,
        tenant_id: UUID,
        code: str,
        name: str,
        item_type: ItemType,
        base_uom: str,
        now: datetime,
        tracking: TrackingMode = TrackingMode.NONE,
        procurement: ProcurementType | None = None,
        description: str | None = None,
        shelf_life_days: int | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> Item:
        code = code.strip().upper()
        base_uom = base_uom.strip().upper()
        procurement = procurement or (
            ProcurementType.MAKE if item_type in _MAKE_TYPES else ProcurementType.BUY
        )
        attributes = attributes or {}

        errors = ErrorCollector()
        if not CODE_PATTERN.match(code):
            errors.add("code", "1-40 chars: A-Z, 0-9, '.', '_', '/', '-'", "INVALID_CODE")
        _validate_common(errors, name, procurement, item_type, shelf_life_days, attributes)
        if not UOM_PATTERN.match(base_uom):
            errors.add("base_uom", "Unit of measure code: 1-10 chars A-Z/0-9", "INVALID_UOM")
        if shelf_life_days is not None and tracking == TrackingMode.NONE:
            errors.add(
                "shelf_life_days",
                "Shelf life requires lot or serial tracking (expiry is tracked per lot)",
                "SHELF_LIFE_REQUIRES_TRACKING",
            )
        errors.raise_if_any("Invalid item")

        item = cls(
            id=uuid7(),
            tenant_id=tenant_id,
            code=code,
            name=name.strip(),
            item_type=item_type,
            base_uom=base_uom,
            tracking=tracking,
            procurement=procurement,
            status=ItemStatus.ACTIVE,
            created_at=now,
            updated_at=now,
            description=description,
            shelf_life_days=shelf_life_days,
            attributes=dict(attributes),
        )
        item.mark_new()
        item.record_transition("create", None, item.status, now)
        item.record_event("created", now, item.snapshot())
        return item

    # -- behaviour -----------------------------------------------------------------------

    def update_details(
        self,
        *,
        now: datetime,
        name: str | None = None,
        description: str | None = None,
        procurement: ProcurementType | None = None,
        shelf_life_days: int | None = None,
        attributes: dict[str, Any] | None = None,
        clear: frozenset[str] = frozenset(),
    ) -> None:
        """Change descriptive/planning attributes.

        ``code``, ``base_uom``, ``item_type`` and ``tracking`` are deliberately
        immutable here: once stock or BOMs reference an item, changing them would
        corrupt history. Those changes will go through a dedicated, guarded
        command when inventory exists.
        """
        if self.status == ItemStatus.OBSOLETE:
            raise InvalidStateTransition("Obsolete items cannot be modified", code="ITEM_OBSOLETE")

        new_name = name.strip() if name is not None else self.name
        new_desc = (
            None
            if "description" in clear
            else (description if description is not None else self.description)
        )
        new_proc = procurement or self.procurement
        new_shelf = (
            None
            if "shelf_life_days" in clear
            else (shelf_life_days if shelf_life_days is not None else self.shelf_life_days)
        )
        new_attrs = dict(attributes) if attributes is not None else self.attributes

        errors = ErrorCollector()
        _validate_common(errors, new_name, new_proc, self.item_type, new_shelf, new_attrs)
        if new_shelf is not None and self.tracking == TrackingMode.NONE:
            errors.add(
                "shelf_life_days",
                "Shelf life requires lot or serial tracking",
                "SHELF_LIFE_REQUIRES_TRACKING",
            )
        errors.raise_if_any("Invalid item")

        changes: dict[str, Any] = {}
        for attr, value in (
            ("name", new_name),
            ("description", new_desc),
            ("procurement", new_proc),
            ("shelf_life_days", new_shelf),
            ("attributes", new_attrs),
        ):
            if getattr(self, attr) != value:
                changes[attr] = {"from": getattr(self, attr), "to": value}
                setattr(self, attr, value)

        if changes:
            self.updated_at = now
            self.record_event(
                "updated", now, {"item_id": self.id, "code": self.code, "changes": changes}
            )

    def apply(self, action: str, *, now: datetime, reason: str | None = None) -> None:
        """Lifecycle action: block | unblock | obsolete."""
        previous = self.status
        self.status = ITEM_LIFECYCLE.target(previous, action)
        self.updated_at = now
        self.record_transition(action, previous, self.status, now, reason)
        self.record_event(
            "status_changed",
            now,
            {
                "item_id": self.id,
                "code": self.code,
                "action": action,
                "from": previous,
                "to": self.status,
                "reason": reason,
            },
        )

    @property
    def allowed_actions(self) -> list[str]:
        return ITEM_LIFECYCLE.allowed_actions(self.status)

    def snapshot(self) -> dict[str, Any]:
        return {
            "item_id": self.id,
            "code": self.code,
            "name": self.name,
            "item_type": self.item_type,
            "base_uom": self.base_uom,
            "tracking": self.tracking,
            "procurement": self.procurement,
            "status": self.status,
            "shelf_life_days": self.shelf_life_days,
            "attributes": self.attributes,
        }


def _validate_common(
    errors: ErrorCollector,
    name: str,
    procurement: ProcurementType,
    item_type: ItemType,
    shelf_life_days: int | None,
    attributes: dict[str, Any],
) -> None:
    if not name.strip():
        errors.add("name", "Name is required", "REQUIRED")
    elif len(name.strip()) > 200:
        errors.add("name", "Name must be at most 200 characters", "TOO_LONG")
    if item_type in _BUY_ONLY_TYPES and procurement == ProcurementType.MAKE:
        errors.add(
            "procurement",
            f"Item type {item_type} cannot be make-only",
            "PROCUREMENT_TYPE_MISMATCH",
        )
    if shelf_life_days is not None and shelf_life_days <= 0:
        errors.add("shelf_life_days", "Shelf life must be positive", "OUT_OF_RANGE")
    if len(attributes) > MAX_ATTRIBUTES:
        errors.add("attributes", f"At most {MAX_ATTRIBUTES} custom attributes", "TOO_MANY")
