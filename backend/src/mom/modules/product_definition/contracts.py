"""Read-only facade other modules use to query item master data.

Other modules must import only this file and ``events.py`` from this module
(docs/03 §3.3 rule 1). Inventory, production and procurement will call
``ItemQueries`` instead of touching ``product_definition`` tables.
"""

from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from mom.modules.product_definition.infrastructure.tables import item


@dataclass(frozen=True)
class ItemRef:
    id: UUID
    code: str
    name: str
    item_type: str
    base_uom: str
    tracking: str
    status: str

    @property
    def is_usable(self) -> bool:
        """Blocked/obsolete items must not be used on new orders or movements."""
        return self.status == "active"


class ItemQueries:
    def __init__(self, session: Session) -> None:
        self._s = session

    def get_refs(self, item_ids: list[UUID]) -> dict[UUID, ItemRef]:
        if not item_ids:
            return {}
        rows = self._s.execute(
            select(
                item.c.id,
                item.c.code,
                item.c.name,
                item.c.item_type,
                item.c.base_uom,
                item.c.tracking,
                item.c.status,
            ).where(item.c.id.in_(item_ids))
        ).all()
        return {
            r.id: ItemRef(
                id=r.id,
                code=r.code,
                name=r.name,
                item_type=str(r.item_type),
                base_uom=r.base_uom,
                tracking=str(r.tracking),
                status=str(r.status),
            )
            for r in rows
        }
