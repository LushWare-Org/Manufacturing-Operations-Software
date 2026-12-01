"""CloudEvents 1.0 envelope with MOM extensions (docs/04 §4.8)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any
from uuid import UUID

from mom.kernel.domain import DomainEvent
from mom.kernel.ids import uuid7


@dataclass(frozen=True)
class EventEnvelope:
    id: UUID
    type: str
    source: str
    subject: str
    time: datetime
    tenant_id: UUID
    site_id: UUID | None
    aggregate_type: str
    aggregate_id: UUID
    aggregate_version: int
    command_id: UUID
    correlation_id: UUID
    causation_id: UUID
    actor: dict[str, Any]
    data: dict[str, Any]

    @classmethod
    def wrap(
        cls,
        event: DomainEvent,
        *,
        tenant_id: UUID,
        command_id: UUID,
        correlation_id: UUID,
        actor: dict[str, Any],
    ) -> EventEnvelope:
        module = event.type.split(".")[1] if event.type.count(".") >= 2 else "platform"
        return cls(
            id=uuid7(),
            type=event.type,
            source=f"mom://tenant/{tenant_id}/{module}",
            subject=f"{event.aggregate_type}/{event.aggregate_id}",
            time=event.occurred_at,
            tenant_id=tenant_id,
            site_id=event.site_id,
            aggregate_type=event.aggregate_type,
            aggregate_id=event.aggregate_id,
            aggregate_version=event.aggregate_version,
            command_id=command_id,
            correlation_id=correlation_id,
            causation_id=command_id,
            actor=actor,
            data=event.data,
        )

    def to_cloudevent(self) -> dict[str, Any]:
        return {
            "specversion": "1.0",
            "id": str(self.id),
            "source": self.source,
            "type": self.type,
            "subject": self.subject,
            "time": self.time.isoformat(),
            "datacontenttype": "application/json",
            "tenantid": str(self.tenant_id),
            "siteid": str(self.site_id) if self.site_id else None,
            "correlationid": str(self.correlation_id),
            "causationid": str(self.causation_id),
            "actor": self.actor,
            "aggregatetype": self.aggregate_type,
            "aggregateid": str(self.aggregate_id),
            "aggregateversion": self.aggregate_version,
            "data": self.data,
        }
