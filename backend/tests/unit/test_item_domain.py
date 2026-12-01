from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from mom.kernel.errors import InvalidStateTransition, ValidationFailed
from mom.modules.product_definition.domain.item import (
    Item,
    ItemStatus,
    ItemType,
    ProcurementType,
    TrackingMode,
)

NOW = datetime(2026, 12, 1, 8, 0, tzinfo=UTC)
TENANT = uuid4()


def make_item(**overrides: object) -> Item:
    args: dict[str, object] = {
        "tenant_id": TENANT,
        "code": "brk-100",
        "name": " Steel bracket ",
        "item_type": ItemType.FINISHED,
        "base_uom": "ea",
        "now": NOW,
    }
    args.update(overrides)
    return Item.create(**args)  # type: ignore[arg-type]


def test_create_normalises_and_defaults() -> None:
    item = make_item()
    assert item.code == "BRK-100"
    assert item.name == "Steel bracket"
    assert item.base_uom == "EA"
    assert item.status == ItemStatus.ACTIVE
    assert item.procurement == ProcurementType.MAKE  # finished goods default to make
    assert make_item(item_type=ItemType.RAW).procurement == ProcurementType.BUY


def test_create_records_event_and_transition() -> None:
    item = make_item()
    events = item.pull_events()
    assert [e.type for e in events] == ["mom.product_definition.item.created.v1"]
    assert events[0].aggregate_version == 1
    assert events[0].data["code"] == "BRK-100"
    transitions = item.pull_transitions()
    assert transitions[0].from_state is None
    assert transitions[0].to_state == ItemStatus.ACTIVE
    assert item.pull_events() == []  # pulled once


def test_create_collects_all_violations() -> None:
    with pytest.raises(ValidationFailed) as exc:
        make_item(code="bad code!", name="  ", base_uom="kilograms-long")
    fields = {v.field for v in exc.value.violations}
    assert fields == {"code", "name", "base_uom"}


def test_raw_material_cannot_be_make_only() -> None:
    with pytest.raises(ValidationFailed) as exc:
        make_item(item_type=ItemType.RAW, procurement=ProcurementType.MAKE)
    assert exc.value.violations[0].code == "PROCUREMENT_TYPE_MISMATCH"


def test_shelf_life_requires_tracking() -> None:
    with pytest.raises(ValidationFailed) as exc:
        make_item(shelf_life_days=30)
    assert exc.value.violations[0].code == "SHELF_LIFE_REQUIRES_TRACKING"
    assert make_item(shelf_life_days=30, tracking=TrackingMode.LOT).shelf_life_days == 30


def test_update_records_only_real_changes() -> None:
    item = make_item()
    item.pull_events()
    item.update_details(now=NOW, name="Steel bracket")  # unchanged after strip
    assert item.pull_events() == []

    item.update_details(now=NOW, name="Bracket v2", attributes={"finish": "RAL9005"})
    (event,) = item.pull_events()
    assert event.type == "mom.product_definition.item.updated.v1"
    assert set(event.data["changes"]) == {"name", "attributes"}
    assert event.aggregate_version == 2


def test_update_can_clear_optional_fields() -> None:
    item = make_item(description="old")
    item.update_details(now=NOW, clear=frozenset({"description"}))
    assert item.description is None


def test_lifecycle_block_unblock_obsolete() -> None:
    item = make_item()
    item.apply("block", now=NOW, reason="supplier issue")
    assert item.status == ItemStatus.BLOCKED
    assert item.allowed_actions == ["obsolete", "unblock"]
    item.apply("unblock", now=NOW)
    item.apply("obsolete", now=NOW)
    assert item.status == ItemStatus.OBSOLETE
    assert item.allowed_actions == []


def test_obsolete_item_is_frozen() -> None:
    item = make_item()
    item.apply("obsolete", now=NOW)
    with pytest.raises(InvalidStateTransition) as exc:
        item.update_details(now=NOW, name="x")
    assert exc.value.error_code == "ITEM_OBSOLETE"
    with pytest.raises(InvalidStateTransition):
        item.apply("unblock", now=NOW)
