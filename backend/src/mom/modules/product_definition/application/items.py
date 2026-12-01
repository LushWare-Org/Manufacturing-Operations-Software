"""Item commands and handlers."""

from __future__ import annotations

from typing import Any, ClassVar, Literal
from uuid import UUID

from pydantic import Field

from mom.kernel.errors import Conflict
from mom.modules.product_definition.domain.item import (
    Item,
    ItemType,
    ProcurementType,
    TrackingMode,
)
from mom.modules.product_definition.infrastructure.repository import ItemRepository
from mom.platform.commands import Command, CommandBus, CommandContext


class CreateItem(Command):
    command_type: ClassVar[str] = "product_definition.CreateItem.v1"
    permission: ClassVar[str] = "product_definition.item.create"
    success_status: ClassVar[int] = 201

    code: str = Field(min_length=1, max_length=40, examples=["BRK-100"])
    name: str = Field(min_length=1, max_length=200, examples=["Steel bracket, powder coated"])
    item_type: ItemType
    base_uom: str = Field(min_length=1, max_length=10, examples=["EA"])
    tracking: TrackingMode = TrackingMode.NONE
    procurement: ProcurementType | None = None
    description: str | None = Field(default=None, max_length=4000)
    shelf_life_days: int | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)


class UpdateItem(Command):
    """Partial update. Fields omitted are unchanged; list fields in ``clear`` to null them."""

    command_type: ClassVar[str] = "product_definition.UpdateItem.v1"
    permission: ClassVar[str] = "product_definition.item.update"

    item_id: UUID
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    procurement: ProcurementType | None = None
    shelf_life_days: int | None = None
    attributes: dict[str, Any] | None = None
    clear: list[Literal["description", "shelf_life_days"]] = Field(default_factory=list)


class ChangeItemStatus(Command):
    command_type: ClassVar[str] = "product_definition.ChangeItemStatus.v1"
    permission: ClassVar[str] = "product_definition.item.change_status"

    item_id: UUID
    action: Literal["block", "unblock", "obsolete"]
    reason: str | None = Field(default=None, max_length=1000)


def item_view(item: Item) -> dict[str, Any]:
    return {
        "id": item.id,
        "code": item.code,
        "name": item.name,
        "description": item.description,
        "item_type": item.item_type,
        "base_uom": item.base_uom,
        "tracking": item.tracking,
        "procurement": item.procurement,
        "status": item.status,
        "shelf_life_days": item.shelf_life_days,
        "attributes": item.attributes,
        "allowed_actions": item.allowed_actions,
        "version": item.version,
        "created_at": item.created_at,
        "updated_at": item.updated_at,
    }


def handle_create_item(cmd: CreateItem, ctx: CommandContext) -> dict[str, Any]:
    repo = ItemRepository(ctx.session)
    new = Item.create(
        tenant_id=ctx.tenant_id,
        code=cmd.code,
        name=cmd.name,
        item_type=cmd.item_type,
        base_uom=cmd.base_uom,
        tracking=cmd.tracking,
        procurement=cmd.procurement,
        description=cmd.description,
        shelf_life_days=cmd.shelf_life_days,
        attributes=cmd.attributes,
        now=ctx.now,
    )
    if repo.code_exists(new.code):
        raise Conflict(f"Item code {new.code} already exists", code="ITEM_CODE_EXISTS")
    repo.add(new)
    ctx.track(new)
    ctx.flush()
    return item_view(new)


def handle_update_item(cmd: UpdateItem, ctx: CommandContext) -> dict[str, Any]:
    found = ItemRepository(ctx.session).get(cmd.item_id, for_update=True)
    ctx.require_version(found)
    found.update_details(
        now=ctx.now,
        name=cmd.name,
        description=cmd.description,
        procurement=cmd.procurement,
        shelf_life_days=cmd.shelf_life_days,
        attributes=cmd.attributes,
        clear=frozenset(cmd.clear),
    )
    ctx.track(found)
    ctx.flush()
    return item_view(found)


def handle_change_item_status(cmd: ChangeItemStatus, ctx: CommandContext) -> dict[str, Any]:
    found = ItemRepository(ctx.session).get(cmd.item_id, for_update=True)
    ctx.require_version(found)
    found.apply(cmd.action, now=ctx.now, reason=cmd.reason or ctx.meta.reason)
    ctx.track(found)
    ctx.flush()
    return item_view(found)


def register(bus: CommandBus) -> None:
    bus.register(CreateItem, handle_create_item)
    bus.register(UpdateItem, handle_update_item)
    bus.register(ChangeItemStatus, handle_change_item_status)
