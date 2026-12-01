"""Item endpoints.

Reads are resource-oriented. Writes are commands: POST creates, PATCH edits
details (If-Match required), and lifecycle transitions are explicit action
endpoints (``POST /items/{id}/block``). There is no generic status PATCH (docs/03 §3.6).
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from mom.modules.product_definition.application.items import (
    ChangeItemStatus,
    CreateItem,
    UpdateItem,
    item_view,
)
from mom.modules.product_definition.domain.item import (
    ItemStatus,
    ItemType,
    ProcurementType,
    TrackingMode,
)
from mom.modules.product_definition.infrastructure.repository import ItemRepository
from mom.platform.api.deps import (
    Bus,
    CmdRequest,
    CurrentPrincipal,
    TenantSession,
    require,
    run_command,
)
from mom.platform.api.pagination import Page, decode_cursor, encode_cursor

router = APIRouter(prefix="/api/v1/items", tags=["items"])


class ItemOut(BaseModel):
    id: UUID
    code: str
    name: str
    description: str | None
    item_type: ItemType
    base_uom: str
    tracking: TrackingMode
    procurement: ProcurementType
    status: ItemStatus
    shelf_life_days: int | None
    attributes: dict[str, Any]
    allowed_actions: list[str] = Field(description="Lifecycle actions valid in the current status")
    version: int
    created_at: datetime
    updated_at: datetime


class UpdateItemBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    procurement: ProcurementType | None = None
    shelf_life_days: int | None = None
    attributes: dict[str, Any] | None = None
    clear: list[Literal["description", "shelf_life_days"]] = Field(default_factory=list)


class StatusActionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str | None = Field(default=None, max_length=1000)


@router.get("", response_model=Page[ItemOut])
def list_items(
    principal: CurrentPrincipal,
    session: TenantSession,
    item_type: ItemType | None = None,
    status: ItemStatus | None = None,
    q: Annotated[str | None, Query(max_length=100, description="Search code or name")] = None,
    cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    require(principal, "product_definition.item.read")
    rows = ItemRepository(session).list(
        after=decode_cursor(cursor), limit=limit + 1, item_type=item_type, status=status, q=q
    )
    items = [item_view(i) for i in rows[:limit]]
    return {
        "items": items,
        "next_cursor": encode_cursor(rows[limit - 1].id) if len(rows) > limit else None,
    }


@router.get("/{item_id}", response_model=ItemOut)
def get_item(
    item_id: UUID, principal: CurrentPrincipal, session: TenantSession, response: Response
) -> dict[str, Any]:
    require(principal, "product_definition.item.read")
    found = ItemRepository(session).get(item_id)
    response.headers["ETag"] = f'"{found.version}"'
    return item_view(found)


@router.post("", response_model=ItemOut, status_code=201)
def create_item(
    body: CreateItem, principal: CurrentPrincipal, bus: Bus, cmd: CmdRequest, response: Response
) -> dict[str, Any]:
    data = run_command(bus, body, principal, cmd, response)
    if response.status_code == 201:
        response.headers["Location"] = f"/api/v1/items/{data['id']}"
    return data


@router.patch("/{item_id}", response_model=ItemOut)
def update_item(
    item_id: UUID,
    body: UpdateItemBody,
    principal: CurrentPrincipal,
    bus: Bus,
    cmd: CmdRequest,
    response: Response,
) -> dict[str, Any]:
    command = UpdateItem(item_id=item_id, **body.model_dump(exclude_unset=True))
    return run_command(bus, command, principal, cmd, response, versioned=True)


def _status_action(action: Literal["block", "unblock", "obsolete"]) -> Any:
    def endpoint(
        item_id: UUID,
        principal: CurrentPrincipal,
        bus: Bus,
        cmd: CmdRequest,
        response: Response,
        body: StatusActionBody | None = None,
    ) -> dict[str, Any]:
        command = ChangeItemStatus(
            item_id=item_id, action=action, reason=body.reason if body else None
        )
        return run_command(bus, command, principal, cmd, response, versioned=True)

    endpoint.__name__ = f"{action}_item"
    return endpoint


for _action in ("block", "unblock", "obsolete"):
    router.add_api_route(
        f"/{{item_id}}/{_action}",
        _status_action(_action),
        methods=["POST"],
        response_model=ItemOut,
        summary=f"{_action.capitalize()} item",
    )
