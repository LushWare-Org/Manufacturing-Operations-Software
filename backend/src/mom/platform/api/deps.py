"""Shared FastAPI dependencies and the HTTP → command bridge."""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from typing import Annotated, Any

from fastapi import Depends, Header, Query, Request, Response
from sqlalchemy.orm import Session

from mom.kernel.errors import AuthenticationRequired, PermissionDenied, PreconditionRequired
from mom.platform.commands import Command, CommandBus, CommandMetadata, CommandResult
from mom.platform.db.database import Database
from mom.platform.identity.auth import AuthProvider
from mom.platform.identity.principal import Principal


def get_db(request: Request) -> Database:
    db: Database = request.app.state.db
    return db


def get_bus(request: Request) -> CommandBus:
    bus: CommandBus = request.app.state.bus
    return bus


def get_principal(request: Request) -> Principal:
    provider: AuthProvider = request.app.state.auth
    principal = provider.authenticate(request.headers)
    if principal is None:  # pragma: no cover - providers raise instead
        raise AuthenticationRequired("Not authenticated")
    request.state.principal = principal
    return principal


CurrentPrincipal = Annotated[Principal, Depends(get_principal)]


def tenant_session(
    principal: CurrentPrincipal, db: Annotated[Database, Depends(get_db)]
) -> Iterator[Session]:
    """Read-only request session scoped (and RLS-bound) to the caller's tenant."""
    with db.tenant_session(principal.tenant_id) as session:
        yield session


TenantSession = Annotated[Session, Depends(tenant_session)]


def require(principal: Principal, permission: str) -> None:
    if not principal.has_permission(permission):
        raise PermissionDenied(
            f"Missing permission {permission}", details={"permission": permission}
        )


def parse_if_match(value: str | None) -> int | None:
    if value is None:
        return None
    cleaned = value.strip().removeprefix("W/").strip('"')
    try:
        return int(cleaned)
    except ValueError as exc:
        raise PreconditionRequired("If-Match must be the resource version ETag") from exc


class CommandRequest:
    """Collects command metadata from standard headers.

    * ``Idempotency-Key``: required on every command (docs/03 §3.6)
    * ``If-Match``: expected aggregate version for mutations of existing aggregates
    * ``X-Correlation-Id``: optional, lets callers (e.g. agents) group causal chains
    * ``X-Change-Reason``: optional free-text reason recorded in audit/transition log
    * ``?dry_run=true``: validate and return projected result without committing
    """

    def __init__(
        self,
        request: Request,
        idempotency_key: Annotated[str | None, Header(alias="Idempotency-Key")] = None,
        if_match: Annotated[str | None, Header(alias="If-Match")] = None,
        correlation_id: Annotated[uuid.UUID | None, Header(alias="X-Correlation-Id")] = None,
        change_reason: Annotated[str | None, Header(alias="X-Change-Reason")] = None,
        dry_run: Annotated[bool, Query()] = False,
    ) -> None:
        self.request = request
        self.idempotency_key = idempotency_key
        self.if_match = if_match
        self.correlation_id = correlation_id
        self.reason = change_reason
        self.dry_run = dry_run

    def metadata(self, *, versioned: bool) -> CommandMetadata:
        if not self.idempotency_key and not self.dry_run:
            raise PreconditionRequired(
                "Idempotency-Key header is required for commands", code="IDEMPOTENCY_KEY_REQUIRED"
            )
        expected = parse_if_match(self.if_match)
        if versioned and expected is None:
            raise PreconditionRequired("If-Match header is required to modify this resource")
        client = self.request.client
        return CommandMetadata(
            idempotency_key=self.idempotency_key,
            correlation_id=self.correlation_id,
            expected_version=expected,
            reason=self.reason,
            dry_run=self.dry_run,
            client={
                "ip": client.host if client else None,
                "user_agent": self.request.headers.get("user-agent"),
            },
        )


def run_command(
    bus: CommandBus,
    command: Command,
    principal: Principal,
    cmd_request: CommandRequest,
    response: Response,
    *,
    versioned: bool = False,
) -> dict[str, Any]:
    result: CommandResult = bus.execute(
        command, principal, cmd_request.metadata(versioned=versioned)
    )
    response.status_code = result.status_code
    response.headers["X-Command-Id"] = str(result.command_id)
    response.headers["X-Command-Status"] = result.status
    if result.status == "replayed":
        response.headers["Idempotent-Replayed"] = "true"
    version = result.data.get("version")
    if isinstance(version, int):
        response.headers["ETag"] = f'"{version}"'
    return result.data


CmdRequest = Annotated[CommandRequest, Depends(CommandRequest)]
Bus = Annotated[CommandBus, Depends(get_bus)]
