"""Alembic environment. Runs as the schema owner (MOM_DATABASE_OWNER_URL)."""

from __future__ import annotations

from typing import Any

from alembic import context
from sqlalchemy import create_engine

# Importing table modules registers their tables on the shared metadata.
import mom.modules.product_definition.infrastructure.tables
import mom.platform.audit.tables
import mom.platform.commands.tables
import mom.platform.events.tables
import mom.platform.org.tables
from mom.platform.db.metadata import metadata
from mom.settings import get_settings

MANAGED_SCHEMAS = {"platform", "product_definition"}

config = context.config
url = config.get_main_option("sqlalchemy.url") or get_settings().database_owner_url


def include_object(
    obj: Any, name: str | None, type_: str, reflected: bool, compare_to: Any
) -> bool:
    if type_ == "table":
        return getattr(obj, "schema", None) in MANAGED_SCHEMAS
    return True


def include_name(name: str | None, type_: str, parent_names: dict[str, Any]) -> bool:
    if type_ == "schema":
        return name in MANAGED_SCHEMAS
    return True


def run_migrations_offline() -> None:
    context.configure(
        url=url,
        target_metadata=metadata,
        literal_binds=True,
        include_schemas=True,
        include_object=include_object,
        include_name=include_name,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    engine = create_engine(url)
    with engine.connect() as connection:
        context.configure(
            connection=connection,
            target_metadata=metadata,
            include_schemas=True,
            include_object=include_object,
            include_name=include_name,
            compare_type=True,
        )
        with context.begin_transaction():
            context.run_migrations()
    engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
