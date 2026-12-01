"""Engines and tenant-scoped sessions.

Tenant isolation is defence in depth (docs/03 §3.5):
1. Repositories filter by tenant.
2. PostgreSQL row-level security: every tenant-owned table has a policy on
   ``tenant_id = current_setting('app.tenant_id')``. The API connects as the
   non-owner role ``mom_app``, so the policy always applies.

``app.tenant_id`` is set *transaction-locally* at the start of every
transaction, so a pooled connection can never leak a tenant into the next
request.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from uuid import UUID

from sqlalchemy import Engine, create_engine, event, text
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session, SessionTransaction

from mom.settings import Settings


class Database:
    def __init__(self, app_url: str, system_url: str, *, echo: bool = False) -> None:
        self.app_engine: Engine = create_engine(app_url, pool_pre_ping=True, echo=echo)
        self.system_engine: Engine = create_engine(system_url, pool_pre_ping=True, echo=echo)

    @classmethod
    def from_settings(cls, settings: Settings) -> Database:
        return cls(settings.database_url, settings.database_system_url)

    @contextmanager
    def tenant_session(self, tenant_id: UUID) -> Iterator[Session]:
        """Session bound to one tenant. Uncommitted work is rolled back on exit."""
        session = Session(self.app_engine, expire_on_commit=False, autoflush=False)
        tenant = str(tenant_id)

        @event.listens_for(session, "after_begin")
        def _set_tenant(_s: Session, _tx: SessionTransaction, conn: Connection) -> None:
            conn.execute(text("SELECT set_config('app.tenant_id', :t, true)"), {"t": tenant})

        try:
            yield session
        except BaseException:
            session.rollback()
            raise
        finally:
            session.close()

    @contextmanager
    def system_session(self) -> Iterator[Session]:
        """Cross-tenant session for workers. Never use it to serve API requests."""
        session = Session(self.system_engine, expire_on_commit=False, autoflush=False)
        try:
            yield session
        except BaseException:
            session.rollback()
            raise
        finally:
            session.close()

    def dispose(self) -> None:
        self.app_engine.dispose()
        self.system_engine.dispose()
