"""RFC 9457 Problem Details mapping with stable machine-readable codes."""

from __future__ import annotations

from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic_core import to_jsonable_python

from mom.kernel.errors import DomainError

PROBLEM_JSON = "application/problem+json"


def problem(
    status: int,
    code: str,
    title: str,
    *,
    instance: str | None = None,
    violations: list[dict[str, Any]] | None = None,
    details: dict[str, Any] | None = None,
) -> JSONResponse:
    body: dict[str, Any] = {
        "type": f"https://errors.mom.dev/{code.lower().replace('_', '-')}",
        "title": title,
        "status": status,
        "code": code,
    }
    if instance:
        body["instance"] = instance
    if violations:
        body["violations"] = violations
    if details:
        body["details"] = to_jsonable_python(details)
    return JSONResponse(body, status_code=status, media_type=PROBLEM_JSON)


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(DomainError)
    async def _domain(request: Request, exc: DomainError) -> JSONResponse:
        headers = {"WWW-Authenticate": "Bearer"} if exc.status == 401 else None
        response = problem(
            exc.status,
            exc.error_code,
            exc.message,
            instance=request.url.path,
            violations=[
                {"field": v.field, "message": v.message, "code": v.code} for v in exc.violations
            ],
            details=exc.details,
        )
        if headers:
            response.headers.update(headers)
        return response

    @app.exception_handler(RequestValidationError)
    async def _validation(request: Request, exc: RequestValidationError) -> JSONResponse:
        violations = [
            {
                "field": ".".join(str(p) for p in err["loc"] if p != "body"),
                "message": err["msg"],
                "code": str(err["type"]).upper(),
            }
            for err in exc.errors()
        ]
        return problem(
            422,
            "VALIDATION_FAILED",
            "Request validation failed",
            instance=request.url.path,
            violations=violations,
        )
