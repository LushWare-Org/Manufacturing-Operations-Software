"""Platform endpoints: health, sites, event feed, audit."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel
from sqlalchemy import select, text

from mom.kernel.errors import NotFound
from mom.platform.api.deps import (
    Bus,
    CmdRequest,
    CurrentPrincipal,
    TenantSession,
    get_db,
    require,
    run_command,
)
from mom.platform.api.pagination import Page, decode_cursor, encode_cursor
from mom.platform.audit.tables import audit_record
from mom.platform.db.database import Database
from mom.platform.events.relay import row_to_cloudevent
from mom.platform.events.tables import outbox_event
from mom.platform.org.commands import CreateSite, site_view
from mom.platform.org.domain import Site, SiteStatus
from mom.platform.org.tables import site as site_table

health_router = APIRouter(tags=["health"])
router = APIRouter(prefix="/api/v1")


@health_router.get("/health/live")
def live() -> dict[str, str]:
    return {"status": "ok"}


@health_router.get("/health/ready")
def ready(db: Annotated[Database, Depends(get_db)]) -> dict[str, str]:
    with db.app_engine.connect() as conn:
        conn.execute(text("SELECT 1"))
    return {"status": "ready"}


# -- sites -----------------------------------------------------------------------------


class SiteOut(BaseModel):
    id: UUID
    code: str
    name: str
    time_zone: str
    status: SiteStatus
    address: dict[str, str]
    version: int
    created_at: datetime
    updated_at: datetime


@router.get("/sites", response_model=list[SiteOut], tags=["sites"])
def list_sites(principal: CurrentPrincipal, session: TenantSession) -> list[dict[str, Any]]:
    require(principal, "platform.site.read")
    sites = session.scalars(select(Site).order_by(site_table.c.code)).all()
    return [site_view(s) for s in sites]


@router.post("/sites", response_model=SiteOut, status_code=201, tags=["sites"])
def create_site(
    body: CreateSite,
    principal: CurrentPrincipal,
    bus: Bus,
    cmd: CmdRequest,
    response: Response,
) -> dict[str, Any]:
    return run_command(bus, body, principal, cmd, response)


# -- event feed (pull) ---------------------------------------------------------------------


@router.get("/events", tags=["events"])
def list_events(
    principal: CurrentPrincipal,
    session: TenantSession,
    after_seq: Annotated[int, Query(ge=0)] = 0,
    type_prefix: str | None = None,
    aggregate_id: UUID | None = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> dict[str, Any]:
    """Durable, ordered event feed for this tenant (CloudEvents JSON).

    Poll with ``after_seq`` = last ``sequence`` received. Push delivery
    (webhooks, NATS) uses the same envelopes.
    """
    require(principal, "platform.event.read")
    stmt = select(outbox_event).where(outbox_event.c.seq > after_seq)
    if type_prefix:
        stmt = stmt.where(outbox_event.c.type.startswith(type_prefix))
    if aggregate_id:
        stmt = stmt.where(outbox_event.c.aggregate_id == aggregate_id)
    rows = session.execute(stmt.order_by(outbox_event.c.seq).limit(limit)).all()
    events = [row_to_cloudevent(r) for r in rows]
    return {"items": events, "last_seq": rows[-1].seq if rows else after_seq}


# -- audit ---------------------------------------------------------------------------------


class AuditOut(BaseModel):
    id: UUID
    command_id: UUID
    command_type: str
    status: str
    actor: dict[str, Any]
    payload: dict[str, Any]
    error: dict[str, Any] | None
    reason: str | None
    correlation_id: UUID
    recorded_at: datetime


@router.get("/audit", response_model=Page[AuditOut], tags=["audit"])
def list_audit(
    principal: CurrentPrincipal,
    session: TenantSession,
    command_type: str | None = None,
    status: str | None = None,
    cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    require(principal, "platform.audit.read")
    stmt = select(audit_record)
    if command_type:
        stmt = stmt.where(audit_record.c.command_type == command_type)
    if status:
        stmt = stmt.where(audit_record.c.status == status)
    after = decode_cursor(cursor)
    if after:
        stmt = stmt.where(audit_record.c.id < after)
    rows = session.execute(stmt.order_by(audit_record.c.id.desc()).limit(limit + 1)).all()
    items = [dict(r._mapping) for r in rows[:limit]]
    next_cursor = encode_cursor(rows[limit - 1].id) if len(rows) > limit else None
    return {"items": items, "next_cursor": next_cursor}


@router.get("/audit/{record_id}", response_model=AuditOut, tags=["audit"])
def get_audit(record_id: UUID, principal: CurrentPrincipal, session: TenantSession) -> Any:
    require(principal, "platform.audit.read")
    row = session.execute(select(audit_record).where(audit_record.c.id == record_id)).first()
    if row is None:
        raise NotFound("Audit record not found")
    return dict(row._mapping)
