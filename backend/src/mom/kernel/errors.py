"""Error catalog.

Every error carries a stable, machine-readable ``code``. The API maps these to
RFC 9457 Problem Details. Integrations and future agents branch on ``code``,
never on message text, so codes are part of the public contract.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, ClassVar


@dataclass(frozen=True)
class Violation:
    """A single field-level or rule-level validation failure."""

    field: str
    message: str
    code: str = "INVALID"


class DomainError(Exception):
    code: ClassVar[str] = "DOMAIN_ERROR"
    status: ClassVar[int] = 422

    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        violations: list[Violation] | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.error_code = code or self.code
        self.violations = violations or []
        self.details = details or {}


class ValidationFailed(DomainError):
    code = "VALIDATION_FAILED"
    status = 422


class NotFound(DomainError):
    code = "NOT_FOUND"
    status = 404


class Conflict(DomainError):
    code = "CONFLICT"
    status = 409


class VersionConflict(Conflict):
    code = "VERSION_CONFLICT"


class InvalidStateTransition(Conflict):
    code = "INVALID_STATE_TRANSITION"


class AuthenticationRequired(DomainError):
    code = "AUTHENTICATION_REQUIRED"
    status = 401


class PermissionDenied(DomainError):
    code = "PERMISSION_DENIED"
    status = 403


class IdempotencyKeyReused(DomainError):
    """Same Idempotency-Key sent with a different request body."""

    code = "IDEMPOTENCY_KEY_REUSED"
    status = 422


class PreconditionRequired(DomainError):
    """A versioned mutation was sent without If-Match."""

    code = "PRECONDITION_REQUIRED"
    status = 428


@dataclass
class ErrorCollector:
    """Accumulates violations so validation reports all problems at once."""

    violations: list[Violation] = field(default_factory=list)

    def add(self, field_name: str, message: str, code: str = "INVALID") -> None:
        self.violations.append(Violation(field_name, message, code))

    def raise_if_any(self, message: str = "Validation failed") -> None:
        if self.violations:
            raise ValidationFailed(message, violations=list(self.violations))
