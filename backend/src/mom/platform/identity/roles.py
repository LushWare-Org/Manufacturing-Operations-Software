"""Role templates (docs/02 §2.6, docs/07 §7.3).

Permissions are named ``<module>.<resource>.<action>``. Templates are code
defaults for now. Tenant-customisable roles stored in the database arrive with
the admin console (Phase 1, sprint 3).
"""

from __future__ import annotations

from collections.abc import Iterable

ROLE_TEMPLATES: dict[str, frozenset[str]] = {
    "tenant_admin": frozenset({"*"}),
    "plant_manager": frozenset({"*.read", "*.approve", "platform.event.read"}),
    "process_engineer": frozenset({"product_definition.*", "platform.site.read"}),
    "production_planner": frozenset(
        {"product_definition.*.read", "platform.site.read", "production.*"}
    ),
    "storekeeper": frozenset({"product_definition.*.read", "platform.site.read", "inventory.*"}),
    "operator": frozenset({"product_definition.*.read", "platform.site.read"}),
    "viewer": frozenset({"*.read"}),
    # Integration principals get explicit grants; no wildcard by default.
    "integration": frozenset({"product_definition.*", "platform.event.read"}),
}


def resolve_permissions(roles: Iterable[str]) -> frozenset[str]:
    perms: set[str] = set()
    for role in roles:
        perms |= ROLE_TEMPLATES.get(role, frozenset())
    return frozenset(perms)
