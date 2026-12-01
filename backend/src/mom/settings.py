"""Runtime configuration (environment variables prefixed ``MOM_``)."""

from __future__ import annotations

from enum import StrEnum
from functools import lru_cache

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class AuthMode(StrEnum):
    DEV = "dev"
    OIDC = "oidc"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="MOM_", env_file=".env", extra="ignore")

    environment: str = "development"

    # API runtime role: row-level security enforced.
    database_url: str = "postgresql+psycopg://mom_app:mom_app@localhost:5433/mom"
    # Background workers (outbox relay, cross-tenant jobs): BYPASSRLS role.
    database_system_url: str = "postgresql+psycopg://mom_system:mom_system@localhost:5433/mom"
    # Schema owner, used only by migrations and admin bootstrap.
    database_owner_url: str = "postgresql+psycopg://postgres:postgres@localhost:5433/mom"

    auth_mode: AuthMode = AuthMode.DEV
    oidc_issuer: str | None = None
    oidc_audience: str | None = None
    oidc_tenant_claim: str = "mom_tenant_id"

    idempotency_ttl_hours: int = 24 * 7
    cors_origins: list[str] = ["http://localhost:5173"]

    @model_validator(mode="after")
    def _guard_dev_auth(self) -> Settings:
        if self.environment == "production" and self.auth_mode == AuthMode.DEV:
            raise ValueError("MOM_AUTH_MODE=dev is not allowed when MOM_ENVIRONMENT=production")
        if self.auth_mode == AuthMode.OIDC and not (self.oidc_issuer and self.oidc_audience):
            raise ValueError("OIDC auth requires MOM_OIDC_ISSUER and MOM_OIDC_AUDIENCE")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
