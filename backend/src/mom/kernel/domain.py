"""Aggregate and domain-event base types.

Aggregates record domain events and state transitions while they change. The
command pipeline collects them and writes them to the outbox, the transition
log and the audit log in the same database transaction as the state change.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, ClassVar
from uuid import UUID


@dataclass(frozen=True)
class DomainEvent:
    """A fact that happened inside an aggregate.

    ``type`` follows ``mom.<module>.<entity>.<event>.v<major>``, e.g.
    ``mom.product_definition.item.created.v1`` (docs/04 §4.8).
    """

    type: str
    aggregate_type: str
    aggregate_id: UUID
    aggregate_version: int
    occurred_at: datetime
    data: dict[str, Any] = field(default_factory=dict)
    site_id: UUID | None = None


@dataclass(frozen=True)
class StateTransitionRecord:
    entity_type: str
    entity_id: UUID
    action: str
    from_state: str | None
    to_state: str
    occurred_at: datetime
    reason: str | None = None


class AggregateRoot:
    """Base for aggregates.

    Persistence-ignorant: the ORM maps subclasses imperatively, and instances
    loaded by the ORM skip ``__init__``. That is why the pending lists are
    created lazily rather than in a constructor.
    """

    aggregate_type: ClassVar[str]
    event_prefix: ClassVar[str]

    id: UUID
    tenant_id: UUID
    version: int

    def _pending_events(self) -> list[DomainEvent]:
        return self.__dict__.setdefault("_mom_pending_events", [])  # type: ignore[no-any-return]

    def _pending_transitions(self) -> list[StateTransitionRecord]:
        return self.__dict__.setdefault("_mom_pending_transitions", [])  # type: ignore[no-any-return]

    def _touch(self) -> None:
        """Bump ``version`` once per unit of work (first change since load/commit).

        The aggregate owns its version; the ORM maps it with
        ``version_id_generator=False`` so the UPDATE is guarded by
        ``WHERE version = <loaded version>`` (optimistic locking).
        """
        if self.__dict__.get("_mom_touched"):
            return
        if not self._is_new():
            self.version += 1
        self.__dict__["_mom_touched"] = True

    def record_event(
        self,
        name: str,
        occurred_at: datetime,
        data: dict[str, Any] | None = None,
        *,
        site_id: UUID | None = None,
        major_version: int = 1,
    ) -> None:
        self._touch()
        self._pending_events().append(
            DomainEvent(
                type=f"{self.event_prefix}.{name}.v{major_version}",
                aggregate_type=self.aggregate_type,
                aggregate_id=self.id,
                aggregate_version=self.version,
                occurred_at=occurred_at,
                data=data or {},
                site_id=site_id,
            )
        )

    def record_transition(
        self,
        action: str,
        from_state: str | None,
        to_state: str,
        occurred_at: datetime,
        reason: str | None = None,
    ) -> None:
        self._pending_transitions().append(
            StateTransitionRecord(
                entity_type=self.aggregate_type,
                entity_id=self.id,
                action=action,
                from_state=from_state,
                to_state=to_state,
                occurred_at=occurred_at,
                reason=reason,
            )
        )

    def mark_new(self) -> None:
        self.__dict__["_mom_is_new"] = True

    def _is_new(self) -> bool:
        return bool(self.__dict__.get("_mom_is_new", False))

    def pull_events(self) -> list[DomainEvent]:
        """Hand pending events to the persistence pipeline and end the unit of work."""
        events = list(self._pending_events())
        self._pending_events().clear()
        self.__dict__.pop("_mom_touched", None)
        self.__dict__.pop("_mom_is_new", None)
        return events

    def pull_transitions(self) -> list[StateTransitionRecord]:
        transitions = list(self._pending_transitions())
        self._pending_transitions().clear()
        return transitions
