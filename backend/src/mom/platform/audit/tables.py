"""Audit log and uniform state-transition history (append-only)."""

from __future__ import annotations

from sqlalchemy import Column, DateTime, Index, String, Table, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mom.platform.db.metadata import metadata

audit_record = Table(
    "audit_record",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("command_id", UUID(as_uuid=True), nullable=False),
    Column("command_type", String(150), nullable=False),
    Column("status", String(20), nullable=False),  # executed | rejected
    Column("actor", JSONB, nullable=False),
    Column("payload", JSONB, nullable=False),
    Column("result", JSONB, nullable=True),
    Column("error", JSONB, nullable=True),
    Column("reason", Text, nullable=True),
    Column("correlation_id", UUID(as_uuid=True), nullable=False),
    Column("idempotency_key", String(200), nullable=True),
    Column("client", JSONB, nullable=True),
    Column("recorded_at", DateTime(timezone=True), nullable=False),
    Index("ix_audit_record_tenant_recorded", "tenant_id", "recorded_at"),
    Index("ix_audit_record_command", "command_id"),
    schema="platform",
)

state_transition_log = Table(
    "state_transition_log",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("tenant_id", UUID(as_uuid=True), nullable=False),
    Column("entity_type", String(100), nullable=False),
    Column("entity_id", UUID(as_uuid=True), nullable=False),
    Column("action", String(100), nullable=False),
    Column("from_state", String(50), nullable=True),
    Column("to_state", String(50), nullable=False),
    Column("reason", Text, nullable=True),
    Column("command_id", UUID(as_uuid=True), nullable=False),
    Column("actor_id", UUID(as_uuid=True), nullable=False),
    Column("occurred_at", DateTime(timezone=True), nullable=False),
    Index("ix_state_transition_log_entity", "entity_id", "occurred_at"),
    schema="platform",
)
