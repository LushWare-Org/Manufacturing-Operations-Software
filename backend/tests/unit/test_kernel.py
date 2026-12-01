from __future__ import annotations

import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from enum import StrEnum

import pytest
from hypothesis import given
from hypothesis import strategies as st

from mom.kernel.clock import FixedClock
from mom.kernel.errors import ErrorCollector, InvalidStateTransition, ValidationFailed
from mom.kernel.ids import uuid7, uuid7_timestamp_ms
from mom.kernel.quantity import Quantity
from mom.kernel.state_machine import StateMachine, Transition

# -- ids ----------------------------------------------------------------------------------


def test_uuid7_has_version_and_variant() -> None:
    value = uuid7()
    assert value.version == 7
    assert value.variant == "specified in RFC 4122"


def test_uuid7_embeds_current_timestamp() -> None:
    before = time.time_ns() // 1_000_000
    value = uuid7()
    after = time.time_ns() // 1_000_000
    assert before <= uuid7_timestamp_ms(value) <= after


def test_uuid7_sorts_by_creation_time_across_milliseconds() -> None:
    first = uuid7()
    time.sleep(0.002)
    second = uuid7()
    assert first < second


def test_uuid7_is_unique() -> None:
    assert len({uuid7() for _ in range(10_000)}) == 10_000


# -- clock --------------------------------------------------------------------------------


def test_fixed_clock_advances_and_rejects_naive() -> None:
    clock = FixedClock(datetime(2026, 1, 1, tzinfo=UTC))
    clock.advance(timedelta(hours=2))
    assert clock.now() == datetime(2026, 1, 1, 2, tzinfo=UTC)
    with pytest.raises(ValueError, match="timezone-aware"):
        FixedClock(datetime(2026, 1, 1))


# -- quantity -----------------------------------------------------------------------------


def test_quantity_arithmetic_is_exact() -> None:
    total = Quantity.of("0.1", "KG") + Quantity.of("0.2", "KG")
    assert total == Quantity.of("0.3", "KG")
    assert str(Quantity.of("12.500", "M")) == "12.5 M"


def test_quantity_rejects_unit_mismatch() -> None:
    with pytest.raises(ValueError, match="unit mismatch"):
        _ = Quantity.of(1, "KG") + Quantity.of(1, "EA")


@given(
    a=st.decimals(allow_nan=False, allow_infinity=False, places=4, min_value=-1e9, max_value=1e9),
    b=st.decimals(allow_nan=False, allow_infinity=False, places=4, min_value=-1e9, max_value=1e9),
)
def test_quantity_add_then_subtract_roundtrips(a: Decimal, b: Decimal) -> None:
    qa, qb = Quantity(a, "EA"), Quantity(b, "EA")
    assert (qa + qb) - qb == qa


# -- state machine ------------------------------------------------------------------------


class Light(StrEnum):
    OFF = "off"
    ON = "on"
    BROKEN = "broken"


MACHINE = StateMachine(
    "Light",
    [
        Transition("switch_on", frozenset({Light.OFF}), Light.ON),
        Transition("switch_off", frozenset({Light.ON}), Light.OFF),
        Transition("break", frozenset({Light.ON, Light.OFF}), Light.BROKEN),
    ],
)


def test_state_machine_valid_transition() -> None:
    assert MACHINE.target(Light.OFF, "switch_on") == Light.ON


def test_state_machine_rejects_invalid_source_with_details() -> None:
    with pytest.raises(InvalidStateTransition) as exc:
        MACHINE.target(Light.BROKEN, "switch_on")
    assert exc.value.error_code == "INVALID_STATE_TRANSITION"
    assert exc.value.details["allowed_from"] == ["off"]


def test_state_machine_rejects_unknown_action() -> None:
    with pytest.raises(InvalidStateTransition):
        MACHINE.target(Light.OFF, "explode")


def test_state_machine_allowed_actions() -> None:
    assert MACHINE.allowed_actions(Light.ON) == ["break", "switch_off"]
    assert MACHINE.allowed_actions(Light.BROKEN) == []


def test_state_machine_rejects_duplicate_actions() -> None:
    with pytest.raises(ValueError, match="duplicate"):
        StateMachine(
            "X",
            [
                Transition("a", frozenset({Light.OFF}), Light.ON),
                Transition("a", frozenset({Light.ON}), Light.OFF),
            ],
        )


# -- errors -------------------------------------------------------------------------------


def test_error_collector_reports_all_violations() -> None:
    errors = ErrorCollector()
    errors.add("code", "bad")
    errors.add("name", "missing", "REQUIRED")
    with pytest.raises(ValidationFailed) as exc:
        errors.raise_if_any()
    assert [v.field for v in exc.value.violations] == ["code", "name"]
