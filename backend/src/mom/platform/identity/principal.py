"""Principals: who is acting.

Humans, integrations, shop-floor devices and (future) AI agents are all
principals and go through the same command pipeline (docs/05 §5.1).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from fnmatch import fnmatchcase
from typing import Any
from uuid import UUID


class PrincipalKind(StrEnum):
    USER = "user"
    INTEGRATION = "integration"
    DEVICE = "device"
    AGENT = "agent"  # reserved: agent gateway arrives in Phase 6


@dataclass(frozen=True)
class Principal:
    id: UUID
    kind: PrincipalKind
    tenant_id: UUID
    display_name: str
    roles: frozenset[str]
    # Resolved permission patterns, e.g. "product_definition.item.*" or "*".
    permissions: frozenset[str]
    # None = all sites in the tenant; otherwise the sites this principal may act on.
    site_scope: frozenset[UUID] | None = None
    on_behalf_of: UUID | None = None
    attributes: dict[str, Any] = field(default_factory=dict)

    def has_permission(self, permission: str) -> bool:
        return any(fnmatchcase(permission, pattern) for pattern in self.permissions)

    def in_scope(self, site_id: UUID | None) -> bool:
        return site_id is None or self.site_scope is None or site_id in self.site_scope

    def can(self, permission: str, site_id: UUID | None = None) -> bool:
        return self.has_permission(permission) and self.in_scope(site_id)

    def as_actor(self) -> dict[str, Any]:
        """Compact actor representation written to audit records and events."""
        return {
            "type": self.kind.value,
            "id": str(self.id),
            "name": self.display_name,
            "onbehalfof": str(self.on_behalf_of) if self.on_behalf_of else None,
        }
