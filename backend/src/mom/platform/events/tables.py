"""Transactional outbox, which doubles as the durable event log (docs/03 §3.8)."""

from __future__ import annotations

from sqlalchemy import BigInteger, Column, DateTime, Identity, Index, Integer, String, Table, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mom.platform.db.metadata import metadata

outbox_event = Table(
    "outbox_event",
    metadata,
    Column("seq", BigInteger, Identity(always=True), primary_key=True),
    Column("id", UUID(as_uuid=True), nullable=False, unique=True),
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("site_id", UUID(as_uuid=True), nullable=True),
    Column("type", String(200), nullable=False),
    Column("source", String(300), nullable=False),
    Column("subject", String(300), nullable=False),
    Column("aggregate_type", String(100), nullable=False),
    Column("aggregate_id", UUID(as_uuid=True), nullable=False),
    Column("aggregate_version", Integer, nullable=False),
    Column("command_id", UUID(as_uuid=True), nullable=False),
    Column("correlation_id", UUID(as_uuid=True), nullable=False),
    Column("causation_id", UUID(as_uuid=True), nullable=False),
    Column("actor", JSONB, nullable=False),
    Column("data", JSONB, nullable=False),
    Column("occurred_at", DateTime(timezone=True), nullable=False),
    Column("recorded_at", DateTime(timezone=True), nullable=False),
    # Relay bookkeeping (updated only by the mom_system role).
    Column("dispatched_at", DateTime(timezone=True), nullable=True),
    Column("attempts", Integer, nullable=False, server_default="0"),
    Column("last_error", Text, nullable=True),
    Column("dead_lettered_at", DateTime(timezone=True), nullable=True),
    Index("ix_outbox_event_pending", "seq", postgresql_where="dispatched_at IS NULL"),
    Index("ix_outbox_event_tenant_seq", "tenant_id", "seq"),
    Index("ix_outbox_event_aggregate", "aggregate_id", "seq"),
    schema="platform",
)
