"""Integration fixtures: a real PostgreSQL (docker compose) with RLS and roles.

Uses the ``mom_test`` database created by infra/postgres/init. Tests are
skipped (not failed) when PostgreSQL is unreachable, so unit tests still run
anywhere.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import Engine, create_engine, insert, text
from sqlalchemy.exc import OperationalError

from mom.main import create_app
from mom.platform.db.database import Database
from mom.platform.org.tables import tenant as tenant_table
from mom.settings import Settings

BACKEND = Path(__file__).resolve().parents[2]
HOST = os.environ.get("MOM_TEST_DB_HOST", "localhost:5433")
OWNER_URL = f"postgresql+psycopg://postgres:postgres@{HOST}/mom_test"
APP_URL = f"postgresql+psycopg://mom_app:mom_app@{HOST}/mom_test"
SYSTEM_URL = f"postgresql+psycopg://mom_system:mom_system@{HOST}/mom_test"

TRUNCATE = (
    "TRUNCATE product_definition.item, platform.site, platform.outbox_event, "
    "platform.audit_record, platform.state_transition_log, platform.idempotency_record, "
    "platform.tenant"
)


@pytest.fixture(scope="session")
def owner_engine() -> Iterator[Engine]:
    engine = create_engine(OWNER_URL)
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except OperationalError:
        pytest.skip("PostgreSQL not available (run: docker compose up -d)")

    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "migrations"))
    cfg.set_main_option("sqlalchemy.url", OWNER_URL)
    command.downgrade(cfg, "base")
    command.upgrade(cfg, "head")
    yield engine
    engine.dispose()


@pytest.fixture
def db(owner_engine: Engine) -> Iterator[Database]:
    database = Database(APP_URL, SYSTEM_URL)
    yield database
    database.dispose()
    with owner_engine.begin() as conn:
        conn.execute(text(TRUNCATE))


def _make_tenant(owner_engine: Engine, code: str) -> uuid.UUID:
    tenant_id = uuid.uuid4()
    with owner_engine.begin() as conn:
        conn.execute(
            insert(tenant_table).values(
                id=tenant_id, code=code, name=code, created_at=datetime.now(UTC)
            )
        )
    return tenant_id


@pytest.fixture
def tenant_a(db: Database, owner_engine: Engine) -> uuid.UUID:
    return _make_tenant(owner_engine, "TENANT-A")


@pytest.fixture
def tenant_b(db: Database, owner_engine: Engine) -> uuid.UUID:
    return _make_tenant(owner_engine, "TENANT-B")


@pytest.fixture
def client(db: Database) -> Iterator[TestClient]:
    settings = Settings(database_url=APP_URL, database_system_url=SYSTEM_URL)
    with TestClient(create_app(settings, db=db)) as test_client:
        yield test_client


def auth(
    tenant_id: uuid.UUID, *, user: str = "alice", roles: str = "tenant_admin", **extra: str
) -> dict[str, str]:
    headers = {
        "Authorization": "Bearer dev",
        "X-Tenant-Id": str(tenant_id),
        "X-Dev-User": user,
        "X-Dev-Roles": roles,
    }
    headers.update(extra)
    return headers


def cmd_headers(tenant_id: uuid.UUID, **extra: Any) -> dict[str, str]:
    """Auth headers plus a fresh Idempotency-Key."""
    return auth(tenant_id, **{"Idempotency-Key": str(uuid.uuid4()), **extra})
