from __future__ import annotations

from sqlalchemy import Column, DateTime, Integer, PrimaryKeyConstraint, String, Table
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mom.platform.db.metadata import metadata

idempotency_record = Table(
    "idempotency_record",
    metadata,
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("principal_id", UUID(as_uuid=True), nullable=False),
    Column("key", String(200), nullable=False),
    Column("command_type", String(150), nullable=False),
    Column("request_hash", String(64), nullable=False),
    Column("command_id", UUID(as_uuid=True), nullable=False),
    Column("status_code", Integer, nullable=False),
    Column("response", JSONB, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("expires_at", DateTime(timezone=True), nullable=False),
    PrimaryKeyConstraint("tenant_id", "principal_id", "key"),
    schema="platform",
)
