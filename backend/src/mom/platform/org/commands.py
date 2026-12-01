from __future__ import annotations

from typing import Any, ClassVar

from pydantic import Field
from sqlalchemy import select

from mom.kernel.errors import Conflict
from mom.platform.commands import Command, CommandBus, CommandContext
from mom.platform.org.domain import Site
from mom.platform.org.tables import site as site_table


class CreateSite(Command):
    command_type: ClassVar[str] = "platform.CreateSite.v1"
    permission: ClassVar[str] = "platform.site.create"
    success_status: ClassVar[int] = 201

    code: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=200)
    time_zone: str = Field(min_length=1, max_length=64, examples=["Asia/Colombo"])
    address: dict[str, str] = Field(default_factory=dict)


def site_view(s: Site) -> dict[str, Any]:
    return {
        "id": s.id,
        "code": s.code,
        "name": s.name,
        "time_zone": s.time_zone,
        "status": s.status,
        "address": s.address,
        "version": s.version,
        "created_at": s.created_at,
        "updated_at": s.updated_at,
    }


def handle_create_site(cmd: CreateSite, ctx: CommandContext) -> dict[str, Any]:
    new = Site.create(
        tenant_id=ctx.tenant_id,
        code=cmd.code,
        name=cmd.name,
        time_zone=cmd.time_zone,
        now=ctx.now,
        address=cmd.address,
    )
    exists = ctx.session.scalar(select(site_table.c.id).where(site_table.c.code == new.code))
    if exists:
        raise Conflict(f"Site code {new.code} already exists", code="SITE_CODE_EXISTS")
    ctx.session.add(new)
    ctx.track(new)
    ctx.flush()
    return site_view(new)


def register(bus: CommandBus) -> None:
    bus.register(CreateSite, handle_create_site)
