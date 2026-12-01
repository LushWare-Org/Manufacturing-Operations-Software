"""Platform foundation: tenancy, sites, command/event/audit infrastructure, item master.

Revision ID: 0001
Revises:
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql as pg

revision: str = "0001"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

UUID = pg.UUID(as_uuid=True)
TS = sa.DateTime(timezone=True)

# Every tenant-owned table gets the same RLS policy (docs/03 §3.5).
TENANT_TABLES = [
    "platform.site",
    "platform.outbox_event",
    "platform.audit_record",
    "platform.state_transition_log",
    "platform.idempotency_record",
    "product_definition.item",
]
TENANT_PREDICATE = "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid"


def upgrade() -> None:
    # Runtime roles. Created NOLOGIN if missing so grants never fail; environments
    # set LOGIN + passwords out of band (infra/postgres/init for local dev).
    op.execute(
        """
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mom_app') THEN
            CREATE ROLE mom_app NOLOGIN;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mom_system') THEN
            CREATE ROLE mom_system NOLOGIN BYPASSRLS;
          END IF;
        END $$;
        """
    )
    op.execute("CREATE SCHEMA IF NOT EXISTS platform")
    op.execute("CREATE SCHEMA IF NOT EXISTS product_definition")

    # -- platform: tenancy -------------------------------------------------------------
    op.create_table(
        "tenant",
        sa.Column("id", UUID, primary_key=True),
        sa.Column("code", sa.String(40), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="active"),
        sa.Column("created_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_tenant"),
        sa.UniqueConstraint("code", name="uq_tenant_code"),
        schema="platform",
    )
    op.create_table(
        "site",
        sa.Column("id", UUID, nullable=False),
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("code", sa.String(40), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("time_zone", sa.String(64), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("address", pg.JSONB, nullable=False, server_default="{}"),
        sa.Column("version", sa.Integer, nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_site"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_site_tenant_id_code"),
        schema="platform",
    )

    # -- platform: outbox / event log --------------------------------------------------
    op.create_table(
        "outbox_event",
        sa.Column("seq", sa.BigInteger, sa.Identity(always=True), nullable=False),
        sa.Column("id", UUID, nullable=False),
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("site_id", UUID, nullable=True),
        sa.Column("type", sa.String(200), nullable=False),
        sa.Column("source", sa.String(300), nullable=False),
        sa.Column("subject", sa.String(300), nullable=False),
        sa.Column("aggregate_type", sa.String(100), nullable=False),
        sa.Column("aggregate_id", UUID, nullable=False),
        sa.Column("aggregate_version", sa.Integer, nullable=False),
        sa.Column("command_id", UUID, nullable=False),
        sa.Column("correlation_id", UUID, nullable=False),
        sa.Column("causation_id", UUID, nullable=False),
        sa.Column("actor", pg.JSONB, nullable=False),
        sa.Column("data", pg.JSONB, nullable=False),
        sa.Column("occurred_at", TS, nullable=False),
        sa.Column("recorded_at", TS, nullable=False),
        sa.Column("dispatched_at", TS, nullable=True),
        sa.Column("attempts", sa.Integer, nullable=False, server_default="0"),
        sa.Column("last_error", sa.Text, nullable=True),
        sa.Column("dead_lettered_at", TS, nullable=True),
        sa.PrimaryKeyConstraint("seq", name="pk_outbox_event"),
        sa.UniqueConstraint("id", name="uq_outbox_event_id"),
        schema="platform",
    )
    op.create_index(
        "ix_outbox_event_pending",
        "outbox_event",
        ["seq"],
        schema="platform",
        postgresql_where=sa.text("dispatched_at IS NULL"),
    )
    op.create_index(
        "ix_outbox_event_tenant_seq", "outbox_event", ["tenant_id", "seq"], schema="platform"
    )
    op.create_index(
        "ix_outbox_event_aggregate", "outbox_event", ["aggregate_id", "seq"], schema="platform"
    )

    # -- platform: audit & transitions -------------------------------------------------
    op.create_table(
        "audit_record",
        sa.Column("id", UUID, nullable=False),
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("command_id", UUID, nullable=False),
        sa.Column("command_type", sa.String(150), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("actor", pg.JSONB, nullable=False),
        sa.Column("payload", pg.JSONB, nullable=False),
        sa.Column("result", pg.JSONB, nullable=True),
        sa.Column("error", pg.JSONB, nullable=True),
        sa.Column("reason", sa.Text, nullable=True),
        sa.Column("correlation_id", UUID, nullable=False),
        sa.Column("idempotency_key", sa.String(200), nullable=True),
        sa.Column("client", pg.JSONB, nullable=True),
        sa.Column("recorded_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_audit_record"),
        schema="platform",
    )
    op.create_index(
        "ix_audit_record_tenant_recorded",
        "audit_record",
        ["tenant_id", "recorded_at"],
        schema="platform",
    )
    op.create_index("ix_audit_record_command", "audit_record", ["command_id"], schema="platform")

    op.create_table(
        "state_transition_log",
        sa.Column("id", UUID, nullable=False),
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("entity_type", sa.String(100), nullable=False),
        sa.Column("entity_id", UUID, nullable=False),
        sa.Column("action", sa.String(100), nullable=False),
        sa.Column("from_state", sa.String(50), nullable=True),
        sa.Column("to_state", sa.String(50), nullable=False),
        sa.Column("reason", sa.Text, nullable=True),
        sa.Column("command_id", UUID, nullable=False),
        sa.Column("actor_id", UUID, nullable=False),
        sa.Column("occurred_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_state_transition_log"),
        schema="platform",
    )
    op.create_index(
        "ix_state_transition_log_entity",
        "state_transition_log",
        ["entity_id", "occurred_at"],
        schema="platform",
    )

    op.create_table(
        "idempotency_record",
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("principal_id", UUID, nullable=False),
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("command_type", sa.String(150), nullable=False),
        sa.Column("request_hash", sa.String(64), nullable=False),
        sa.Column("command_id", UUID, nullable=False),
        sa.Column("status_code", sa.Integer, nullable=False),
        sa.Column("response", pg.JSONB, nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("expires_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("tenant_id", "principal_id", "key", name="pk_idempotency_record"),
        schema="platform",
    )

    # -- product_definition --------------------------------------------------------------
    op.create_table(
        "item",
        sa.Column("id", UUID, nullable=False),
        sa.Column("tenant_id", UUID, nullable=False),
        sa.Column("code", sa.String(40), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("description", sa.Text, nullable=True),
        sa.Column("item_type", sa.String(20), nullable=False),
        sa.Column("base_uom", sa.String(10), nullable=False),
        sa.Column("tracking", sa.String(20), nullable=False),
        sa.Column("procurement", sa.String(20), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("shelf_life_days", sa.Integer, nullable=True),
        sa.Column("attributes", pg.JSONB, nullable=False, server_default="{}"),
        sa.Column("version", sa.Integer, nullable=False),
        sa.Column("created_at", TS, nullable=False),
        sa.Column("updated_at", TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_item"),
        sa.UniqueConstraint("tenant_id", "code", name="uq_item_tenant_id_code"),
        schema="product_definition",
    )
    op.create_index(
        "ix_item_tenant_type_status",
        "item",
        ["tenant_id", "item_type", "status"],
        schema="product_definition",
    )

    # -- row-level security --------------------------------------------------------------
    for table in TENANT_TABLES:
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(
            f"CREATE POLICY tenant_isolation ON {table} "
            f"USING ({TENANT_PREDICATE}) WITH CHECK ({TENANT_PREDICATE})"
        )
    op.execute("ALTER TABLE platform.tenant ENABLE ROW LEVEL SECURITY")
    op.execute(
        "CREATE POLICY tenant_self ON platform.tenant "
        "USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)"
    )

    # -- least-privilege grants ----------------------------------------------------------
    op.execute("GRANT USAGE ON SCHEMA platform, product_definition TO mom_app, mom_system")
    op.execute("GRANT SELECT ON platform.tenant TO mom_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON platform.site, product_definition.item TO mom_app")
    # Append-only ledgers: the API role can never UPDATE or DELETE history.
    op.execute(
        "GRANT SELECT, INSERT ON platform.outbox_event, platform.audit_record, "
        "platform.state_transition_log, platform.idempotency_record TO mom_app"
    )
    op.execute("GRANT SELECT ON ALL TABLES IN SCHEMA platform, product_definition TO mom_system")
    op.execute(
        "GRANT UPDATE (dispatched_at, attempts, last_error, dead_lettered_at) "
        "ON platform.outbox_event TO mom_system"
    )
    op.execute("GRANT DELETE ON platform.idempotency_record TO mom_system")


def downgrade() -> None:
    op.drop_table("item", schema="product_definition")
    for name in (
        "idempotency_record",
        "state_transition_log",
        "audit_record",
        "outbox_event",
        "site",
        "tenant",
    ):
        op.drop_table(name, schema="platform")
    op.execute("DROP SCHEMA IF EXISTS product_definition")
    op.execute("DROP SCHEMA IF EXISTS platform")
