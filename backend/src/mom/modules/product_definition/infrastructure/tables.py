from __future__ import annotations

from enum import StrEnum

from sqlalchemy import Column, DateTime, Enum, Index, Integer, String, Table, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mom.modules.product_definition.domain.item import (
    Item,
    ItemStatus,
    ItemType,
    ProcurementType,
    TrackingMode,
)
from mom.platform.db.metadata import mapper_registry, metadata

SCHEMA = "product_definition"


def _enum(cls: type[StrEnum]) -> Enum:
    return Enum(cls, native_enum=False, length=20, values_callable=lambda e: [m.value for m in e])


item = Table(
    "item",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("code", String(40), nullable=False),
    Column("name", String(200), nullable=False),
    Column("description", Text, nullable=True),
    Column("item_type", _enum(ItemType), nullable=False),
    Column("base_uom", String(10), nullable=False),
    Column("tracking", _enum(TrackingMode), nullable=False),
    Column("procurement", _enum(ProcurementType), nullable=False),
    Column("status", _enum(ItemStatus), nullable=False),
    Column("shelf_life_days", Integer, nullable=True),
    Column("attributes", JSONB, nullable=False, server_default="{}"),
    Column("version", Integer, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    UniqueConstraint("tenant_id", "code"),
    Index("ix_item_tenant_type_status", "tenant_id", "item_type", "status"),
    schema=SCHEMA,
)


def map_product_definition() -> None:
    if not hasattr(Item, "__mapper__"):
        mapper_registry.map_imperatively(
            Item, item, version_id_col=item.c.version, version_id_generator=False
        )
