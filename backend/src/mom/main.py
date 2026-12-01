"""Composition root: wires platform + modules into one deployable (modular monolith)."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from mom.kernel.clock import Clock, SystemClock
from mom.modules.product_definition.api.router import router as items_router
from mom.modules.product_definition.application import items as item_commands
from mom.modules.product_definition.infrastructure.tables import map_product_definition
from mom.platform.api.errors import install_error_handlers
from mom.platform.api.routes import health_router
from mom.platform.api.routes import router as platform_router
from mom.platform.commands import CommandBus
from mom.platform.db.database import Database
from mom.platform.identity.auth import AuthProvider, DevAuthProvider, OidcAuthProvider
from mom.platform.org import commands as org_commands
from mom.platform.org.tables import map_org
from mom.settings import AuthMode, Settings, get_settings


def configure_mappers() -> None:
    """Imperatively map domain classes to tables (idempotent)."""
    map_org()
    map_product_definition()


def build_bus(db: Database, clock: Clock) -> CommandBus:
    bus = CommandBus(db, clock=clock)
    org_commands.register(bus)
    item_commands.register(bus)
    return bus


def build_auth(settings: Settings) -> AuthProvider:
    if settings.auth_mode == AuthMode.OIDC:
        assert settings.oidc_issuer  # guaranteed by Settings validation
        assert settings.oidc_audience
        return OidcAuthProvider(
            settings.oidc_issuer, settings.oidc_audience, settings.oidc_tenant_claim
        )
    return DevAuthProvider()


def create_app(
    settings: Settings | None = None,
    *,
    db: Database | None = None,
    clock: Clock | None = None,
) -> FastAPI:
    settings = settings or get_settings()
    configure_mappers()
    database = db or Database.from_settings(settings)
    clock = clock or SystemClock()

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        if db is None:
            database.dispose()

    app = FastAPI(
        title="MOM Platform API",
        version="0.1.0",
        description=(
            "Manufacturing Operations Management, Layer 1 operational infrastructure. "
            "All state changes are commands: send `Idempotency-Key` on every POST/PATCH, "
            "`If-Match` when modifying versioned resources, and `?dry_run=true` to validate "
            "without committing. Errors are RFC 9457 problem+json with a stable `code`."
        ),
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.db = database
    app.state.bus = build_bus(database, clock)
    app.state.auth = build_auth(settings)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=[
            "ETag",
            "Location",
            "X-Command-Id",
            "X-Command-Status",
            "Idempotent-Replayed",
        ],
    )
    install_error_handlers(app)
    app.include_router(health_router)
    app.include_router(platform_router)
    app.include_router(items_router)
    return app
