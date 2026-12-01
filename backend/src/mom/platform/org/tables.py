from __future__ import annotations

from sqlalchemy import Column, DateTime, Enum, Integer, String, Table, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mom.platform.db.metadata import mapper_registry, metadata
from mom.platform.org.domain import Site, SiteStatus

tenant = Table(
    "tenant",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("code", String(40), nullable=False, unique=True),
    Column("name", String(200), nullable=False),
    Column("status", String(20), nullable=False, server_default="active"),
    Column("created_at", DateTime(timezone=True), nullable=False),
    schema="platform",
)

site = Table(
    "site",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("code", String(40), nullable=False),
    Column("name", String(200), nullable=False),
    Column("time_zone", String(64), nullable=False),
    Column(
        "status",
        Enum(
            SiteStatus, native_enum=False, length=20, values_callable=lambda e: [m.value for m in e]
        ),
        nullable=False,
    ),
    Column("address", JSONB, nullable=False, server_default="{}"),
    Column("version", Integer, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    UniqueConstraint("tenant_id", "code"),
    schema="platform",
)


def map_org() -> None:
    if not hasattr(Site, "__mapper__"):
        mapper_registry.map_imperatively(
            Site, site, version_id_col=site.c.version, version_id_generator=False
        )
