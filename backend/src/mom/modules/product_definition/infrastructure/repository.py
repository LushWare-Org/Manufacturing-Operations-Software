from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from mom.kernel.errors import NotFound
from mom.modules.product_definition.domain.item import Item, ItemStatus, ItemType
from mom.modules.product_definition.infrastructure.tables import item as item_table


class ItemRepository:
    """Tenant isolation is enforced by RLS on the session; no tenant filter needed here."""

    def __init__(self, session: Session) -> None:
        self._s = session

    def get(self, item_id: UUID, *, for_update: bool = False) -> Item:
        stmt = select(Item).where(item_table.c.id == item_id)
        if for_update:
            stmt = stmt.with_for_update()
        found = self._s.scalars(stmt).first()
        if found is None:
            raise NotFound(f"Item {item_id} not found", code="ITEM_NOT_FOUND")
        return found

    def code_exists(self, code: str) -> bool:
        return self._s.scalar(select(item_table.c.id).where(item_table.c.code == code)) is not None

    def add(self, new_item: Item) -> None:
        self._s.add(new_item)

    def list(
        self,
        *,
        after: UUID | None = None,
        limit: int = 50,
        item_type: ItemType | None = None,
        status: ItemStatus | None = None,
        q: str | None = None,
    ) -> Sequence[Item]:
        stmt = select(Item)
        if after is not None:
            stmt = stmt.where(item_table.c.id > after)
        if item_type is not None:
            stmt = stmt.where(item_table.c.item_type == item_type)
        if status is not None:
            stmt = stmt.where(item_table.c.status == status)
        if q:
            pattern = f"%{q.strip()}%"
            stmt = stmt.where(
                or_(item_table.c.code.ilike(pattern), item_table.c.name.ilike(pattern))
            )
        return self._s.scalars(stmt.order_by(item_table.c.id).limit(limit)).all()
