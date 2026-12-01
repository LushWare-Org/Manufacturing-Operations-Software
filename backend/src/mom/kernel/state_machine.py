"""Declarative state machines for lifecycle entities.

Every lifecycle entity (production order, MWO, item, ...) declares its legal
transitions as data. State changes happen only through named actions, never
by assigning ``status`` directly (docs/04 §4.6).
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from enum import StrEnum

from mom.kernel.errors import InvalidStateTransition


@dataclass(frozen=True)
class Transition[S: StrEnum]:
    action: str
    sources: frozenset[S]
    target: S


class StateMachine[S: StrEnum]:
    def __init__(self, entity: str, transitions: Iterable[Transition[S]]) -> None:
        self.entity = entity
        self._by_action: dict[str, Transition[S]] = {}
        for t in transitions:
            if t.action in self._by_action:
                raise ValueError(f"duplicate action {t.action!r} in {entity} state machine")
            self._by_action[t.action] = t

    def target(self, current: S, action: str) -> S:
        """Return the target state for ``action`` from ``current``, or raise."""
        transition = self._by_action.get(action)
        if transition is None:
            raise InvalidStateTransition(
                f"{self.entity} has no action {action!r}",
                details={"entity": self.entity, "action": action, "from": str(current)},
            )
        if current not in transition.sources:
            raise InvalidStateTransition(
                f"Cannot {action} {self.entity} in state {current}",
                details={
                    "entity": self.entity,
                    "action": action,
                    "from": str(current),
                    "allowed_from": sorted(str(s) for s in transition.sources),
                },
            )
        return transition.target

    def allowed_actions(self, current: S) -> list[str]:
        return sorted(a for a, t in self._by_action.items() if current in t.sources)

    @property
    def actions(self) -> list[str]:
        return sorted(self._by_action)
