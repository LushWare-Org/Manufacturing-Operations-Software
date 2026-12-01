"""Command bus: the single write path for every state change (ADR-004).

UI, integrations, edge connectors and future agents all execute named
commands through this pipeline:

    authorize (permission x site scope)
      → idempotency lookup (replay stored response)
      → approval gate (policy engine plugs in here)
      → handler (loads aggregates, enforces invariants, records events)
      → flush (optimistic version check)
      → [dry_run: roll back and return projected result]
      → outbox events + state-transition log + audit record + idempotency record
      → COMMIT (atomic)

Rejected commands (domain errors, permission denials) are audited too, in a
separate transaction. Rejected attempts matter for security reviews and, later,
for evaluating agent behaviour.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, ClassVar, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict
from pydantic_core import to_jsonable_python
from sqlalchemy import insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import StaleDataError

from mom.kernel.clock import Clock, SystemClock
from mom.kernel.domain import AggregateRoot
from mom.kernel.errors import (
    Conflict,
    DomainError,
    IdempotencyKeyReused,
    PermissionDenied,
    VersionConflict,
)
from mom.kernel.ids import uuid7
from mom.platform.audit.tables import audit_record, state_transition_log
from mom.platform.commands.approvals import ApprovalGate, NoApprovalGate
from mom.platform.commands.tables import idempotency_record
from mom.platform.db.database import Database
from mom.platform.events.envelope import EventEnvelope
from mom.platform.events.tables import outbox_event
from mom.platform.identity.principal import Principal

IDEMPOTENCY_PK = "pk_idempotency_record"


class Command(BaseModel):
    """Base class for all commands. Subclasses declare their contract as ClassVars."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    command_type: ClassVar[str]
    permission: ClassVar[str]
    approval_point: ClassVar[str | None] = None
    success_status: ClassVar[int] = 200

    def scope_site_id(self) -> UUID | None:
        site_id = getattr(self, "site_id", None)
        return site_id if isinstance(site_id, UUID) else None


@dataclass(frozen=True)
class CommandMetadata:
    command_id: UUID = field(default_factory=uuid7)
    idempotency_key: str | None = None
    correlation_id: UUID | None = None
    expected_version: int | None = None
    reason: str | None = None
    dry_run: bool = False
    client: dict[str, Any] | None = None


@dataclass
class CommandContext:
    principal: Principal
    meta: CommandMetadata
    session: Session
    now: datetime
    _tracked: list[AggregateRoot] = field(default_factory=list)

    @property
    def tenant_id(self) -> UUID:
        return self.principal.tenant_id

    def track(self, aggregate: AggregateRoot) -> None:
        """Register an aggregate whose events/transitions must be persisted."""
        if aggregate not in self._tracked:
            self._tracked.append(aggregate)

    def flush(self) -> None:
        """Write pending changes so DB-assigned values (e.g. ``version``) are current.

        Handlers call this before building their response view. Optimistic-lock
        failures surface here as StaleDataError → VERSION_CONFLICT.
        """
        self.session.flush()

    def require_version(self, aggregate: AggregateRoot) -> None:
        """Enforce If-Match / expected_version against the loaded aggregate."""
        expected = self.meta.expected_version
        if expected is not None and aggregate.version != expected:
            raise VersionConflict(
                f"{aggregate.aggregate_type} was modified (expected version {expected}, "
                f"current {aggregate.version})",
                details={"expected_version": expected, "current_version": aggregate.version},
            )


@dataclass(frozen=True)
class CommandResult:
    command_id: UUID
    command_type: str
    status: Literal["executed", "dry_run", "replayed"]
    status_code: int
    data: dict[str, Any]
    events: list[dict[str, Any]] = field(default_factory=list)


Handler = Callable[[Any, CommandContext], dict[str, Any]]


class CommandBus:
    def __init__(
        self,
        db: Database,
        *,
        clock: Clock | None = None,
        approval_gate: ApprovalGate | None = None,
        idempotency_ttl: timedelta = timedelta(days=7),
    ) -> None:
        self._db = db
        self._clock = clock or SystemClock()
        self._gate = approval_gate or NoApprovalGate()
        self._ttl = idempotency_ttl
        self._handlers: dict[type[Command], Handler] = {}

    # -- registration ------------------------------------------------------------------

    def register(self, command_cls: type[Command], handler: Handler) -> None:
        if command_cls in self._handlers:
            raise ValueError(f"handler already registered for {command_cls.command_type}")
        self._handlers[command_cls] = handler

    @property
    def registered(self) -> dict[str, type[Command]]:
        return {cls.command_type: cls for cls in self._handlers}

    # -- execution ---------------------------------------------------------------------

    def execute(
        self,
        command: Command,
        principal: Principal,
        meta: CommandMetadata | None = None,
    ) -> CommandResult:
        meta = meta or CommandMetadata()
        handler = self._handlers.get(type(command))
        if handler is None:
            raise LookupError(f"no handler registered for {type(command).__name__}")

        try:
            if not principal.can(command.permission, command.scope_site_id()):
                raise PermissionDenied(
                    f"Missing permission {command.permission}",
                    details={"permission": command.permission},
                )
            return self._execute(command, handler, principal, meta)
        except IntegrityError as exc:
            if _constraint_name(exc) == IDEMPOTENCY_PK and meta.idempotency_key:
                # A concurrent request with the same key won the race; replay its result.
                replay = self._lookup_replay(command, principal, meta)
                if replay is not None:
                    return replay
            error = Conflict(
                "The change conflicts with existing data",
                code="UNIQUE_VIOLATION",
                details={"constraint": _constraint_name(exc)},
            )
            self._audit_rejection(command, principal, meta, error)
            raise error from exc
        except StaleDataError as exc:
            error = VersionConflict("The record was modified concurrently; reload and retry")
            self._audit_rejection(command, principal, meta, error)
            raise error from exc
        except DomainError as error:
            self._audit_rejection(command, principal, meta, error)
            raise

    def _execute(
        self,
        command: Command,
        handler: Handler,
        principal: Principal,
        meta: CommandMetadata,
    ) -> CommandResult:
        request_hash = _request_hash(command)
        now = self._clock.now()

        with self._db.tenant_session(principal.tenant_id) as session:
            if meta.idempotency_key and not meta.dry_run:
                replay = _find_replay(session, command, principal, meta, request_hash)
                if replay is not None:
                    return replay

            ctx = CommandContext(principal=principal, meta=meta, session=session, now=now)

            decision = self._gate.evaluate(command, ctx)
            if decision.required:
                # Approval requests (202 Accepted + approval_request_id) arrive with
                # the policy engine in Phase 1 sprint 4.
                raise PermissionDenied(
                    "This action requires approval",
                    code="APPROVAL_REQUIRED",
                    details={
                        "approval_point": command.approval_point,
                        "policy": decision.policy_id,
                    },
                )

            data = to_jsonable_python(handler(command, ctx))
            session.flush()

            correlation_id = meta.correlation_id or meta.command_id
            actor = principal.as_actor()
            envelopes: list[EventEnvelope] = []
            transitions = []
            for aggregate in ctx._tracked:
                for event in aggregate.pull_events():
                    envelopes.append(
                        EventEnvelope.wrap(
                            event,
                            tenant_id=principal.tenant_id,
                            command_id=meta.command_id,
                            correlation_id=correlation_id,
                            actor=actor,
                        )
                    )
                transitions.extend(aggregate.pull_transitions())
            event_refs = [{"id": str(e.id), "type": e.type} for e in envelopes]

            if meta.dry_run:
                session.rollback()
                return CommandResult(
                    command_id=meta.command_id,
                    command_type=command.command_type,
                    status="dry_run",
                    status_code=200,
                    data=data,
                    events=event_refs,
                )

            if envelopes:
                session.execute(
                    insert(outbox_event),
                    [
                        {
                            "id": e.id,
                            "tenant_id": e.tenant_id,
                            "site_id": e.site_id,
                            "type": e.type,
                            "source": e.source,
                            "subject": e.subject,
                            "aggregate_type": e.aggregate_type,
                            "aggregate_id": e.aggregate_id,
                            "aggregate_version": e.aggregate_version,
                            "command_id": e.command_id,
                            "correlation_id": e.correlation_id,
                            "causation_id": e.causation_id,
                            "actor": e.actor,
                            "data": to_jsonable_python(e.data),
                            "occurred_at": e.time,
                            "recorded_at": now,
                        }
                        for e in envelopes
                    ],
                )
            if transitions:
                session.execute(
                    insert(state_transition_log),
                    [
                        {
                            "id": uuid7(),
                            "tenant_id": principal.tenant_id,
                            "entity_type": t.entity_type,
                            "entity_id": t.entity_id,
                            "action": t.action,
                            "from_state": t.from_state,
                            "to_state": t.to_state,
                            "reason": t.reason,
                            "command_id": meta.command_id,
                            "actor_id": principal.id,
                            "occurred_at": t.occurred_at,
                        }
                        for t in transitions
                    ],
                )
            session.execute(
                insert(audit_record).values(
                    _audit_values(command, principal, meta, now, "executed", result=data)
                )
            )
            if meta.idempotency_key:
                session.execute(
                    insert(idempotency_record).values(
                        tenant_id=principal.tenant_id,
                        principal_id=principal.id,
                        key=meta.idempotency_key,
                        command_type=command.command_type,
                        request_hash=request_hash,
                        command_id=meta.command_id,
                        status_code=command.success_status,
                        response={"data": data, "events": event_refs},
                        created_at=now,
                        expires_at=now + self._ttl,
                    )
                )
            session.commit()

        return CommandResult(
            command_id=meta.command_id,
            command_type=command.command_type,
            status="executed",
            status_code=command.success_status,
            data=data,
            events=event_refs,
        )

    def _lookup_replay(
        self, command: Command, principal: Principal, meta: CommandMetadata
    ) -> CommandResult | None:
        with self._db.tenant_session(principal.tenant_id) as session:
            return _find_replay(session, command, principal, meta, _request_hash(command))

    def _audit_rejection(
        self, command: Command, principal: Principal, meta: CommandMetadata, error: DomainError
    ) -> None:
        if meta.dry_run:
            return
        error_doc = {
            "code": error.error_code,
            "message": error.message,
            "violations": [v.__dict__ for v in error.violations],
            "details": to_jsonable_python(error.details),
        }
        with self._db.tenant_session(principal.tenant_id) as session:
            session.execute(
                insert(audit_record).values(
                    _audit_values(
                        command, principal, meta, self._clock.now(), "rejected", error=error_doc
                    )
                )
            )
            session.commit()


# -- helpers ------------------------------------------------------------------------------


def _request_hash(command: Command) -> str:
    raw = f"{command.command_type}:{command.model_dump_json()}".encode()
    return hashlib.sha256(raw).hexdigest()


def _find_replay(
    session: Session,
    command: Command,
    principal: Principal,
    meta: CommandMetadata,
    request_hash: str,
) -> CommandResult | None:
    row = session.execute(
        select(idempotency_record).where(
            idempotency_record.c.tenant_id == principal.tenant_id,
            idempotency_record.c.principal_id == principal.id,
            idempotency_record.c.key == meta.idempotency_key,
        )
    ).first()
    if row is None:
        return None
    if row.request_hash != request_hash or row.command_type != command.command_type:
        raise IdempotencyKeyReused(
            "Idempotency-Key was already used for a different request",
            details={"original_command_id": str(row.command_id)},
        )
    return CommandResult(
        command_id=row.command_id,
        command_type=row.command_type,
        status="replayed",
        status_code=row.status_code,
        data=row.response["data"],
        events=row.response.get("events", []),
    )


def _audit_values(
    command: Command,
    principal: Principal,
    meta: CommandMetadata,
    now: datetime,
    status: str,
    *,
    result: dict[str, Any] | None = None,
    error: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": uuid7(),
        "tenant_id": principal.tenant_id,
        "command_id": meta.command_id,
        "command_type": command.command_type,
        "status": status,
        "actor": principal.as_actor(),
        "payload": command.model_dump(mode="json"),
        "result": result,
        "error": error,
        "reason": meta.reason,
        "correlation_id": meta.correlation_id or meta.command_id,
        "idempotency_key": meta.idempotency_key,
        "client": meta.client,
        "recorded_at": now,
    }


def _constraint_name(exc: IntegrityError) -> str | None:
    diag = getattr(exc.orig, "diag", None)
    name = getattr(diag, "constraint_name", None)
    return name if isinstance(name, str) else None
