from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from typing import ClassVar
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from mom.kernel.domain import AggregateRoot
from mom.kernel.errors import ErrorCollector
from mom.kernel.ids import uuid7
from mom.kernel.state_machine import StateMachine, Transition

CODE_PATTERN = re.compile(r"^[A-Z0-9][A-Z0-9._-]{0,39}$")


class SiteStatus(StrEnum):
    ACTIVE = "active"
    INACTIVE = "inactive"


SITE_LIFECYCLE: StateMachine[SiteStatus] = StateMachine(
    "Site",
    [
        Transition("deactivate", frozenset({SiteStatus.ACTIVE}), SiteStatus.INACTIVE),
        Transition("activate", frozenset({SiteStatus.INACTIVE}), SiteStatus.ACTIVE),
    ],
)


@dataclass(eq=False)
class Site(AggregateRoot):
    """A plant / factory. Every operational record is scoped to a site."""

    aggregate_type: ClassVar[str] = "Site"
    event_prefix: ClassVar[str] = "mom.platform.site"

    id: UUID
    tenant_id: UUID
    code: str
    name: str
    time_zone: str
    status: SiteStatus
    created_at: datetime
    updated_at: datetime
    version: int = 1
    address: dict[str, str] = field(default_factory=dict)

    @classmethod
    def create(
        cls,
        *,
        tenant_id: UUID,
        code: str,
        name: str,
        time_zone: str,
        now: datetime,
        address: dict[str, str] | None = None,
    ) -> Site:
        errors = ErrorCollector()
        code = code.strip().upper()
        if not CODE_PATTERN.match(code):
            errors.add("code", "1-40 chars: A-Z, 0-9, '.', '_', '-'", "INVALID_CODE")
        if not name.strip():
            errors.add("name", "Name is required", "REQUIRED")
        try:
            ZoneInfo(time_zone)
        except (ZoneInfoNotFoundError, ValueError):
            errors.add("time_zone", f"Unknown IANA time zone {time_zone!r}", "INVALID_TIME_ZONE")
        errors.raise_if_any("Invalid site")

        site = cls(
            id=uuid7(),
            tenant_id=tenant_id,
            code=code,
            name=name.strip(),
            time_zone=time_zone,
            status=SiteStatus.ACTIVE,
            created_at=now,
            updated_at=now,
            address=address or {},
        )
        site.mark_new()
        site.record_transition("create", None, site.status, now)
        site.record_event(
            "created",
            now,
            {"site_id": site.id, "code": site.code, "name": site.name, "time_zone": time_zone},
            site_id=site.id,
        )
        return site
