"""Authentication providers.

* ``DevAuthProvider``: local development and tests only. It is refused when
  MOM_ENVIRONMENT=production (see settings).
  ``Authorization: Bearer dev`` + ``X-Tenant-Id`` [+ ``X-Dev-User``,
  ``X-Dev-Roles``, ``X-Dev-Kind``].
* ``OidcAuthProvider``: validates Keycloak (or any OIDC) access tokens via
  JWKS. The tenant comes from a token claim, never from a client header.
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any, Protocol

import jwt

from mom.kernel.errors import AuthenticationRequired
from mom.platform.identity.principal import Principal, PrincipalKind
from mom.platform.identity.roles import resolve_permissions

_DEV_NAMESPACE = uuid.UUID("6f1c1c39-7d0e-4c7b-9b2a-4b8f1a1d2e3f")


class AuthProvider(Protocol):
    def authenticate(self, headers: Mapping[str, str]) -> Principal: ...


def _bearer(headers: Mapping[str, str]) -> str:
    value = headers.get("authorization", "")
    scheme, _, token = value.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise AuthenticationRequired("Missing bearer token")
    return token.strip()


class DevAuthProvider:
    def authenticate(self, headers: Mapping[str, str]) -> Principal:
        if _bearer(headers) != "dev":
            raise AuthenticationRequired("Dev auth expects 'Authorization: Bearer dev'")
        try:
            tenant_id = uuid.UUID(headers.get("x-tenant-id", ""))
        except ValueError as exc:
            raise AuthenticationRequired("Dev auth requires a valid X-Tenant-Id header") from exc
        user = headers.get("x-dev-user", "dev-admin")
        try:
            user_id = uuid.UUID(user)
        except ValueError:
            user_id = uuid.uuid5(_DEV_NAMESPACE, user)
        roles = frozenset(
            r.strip() for r in headers.get("x-dev-roles", "tenant_admin").split(",") if r.strip()
        )
        kind = PrincipalKind(headers.get("x-dev-kind", PrincipalKind.USER.value))
        return Principal(
            id=user_id,
            kind=kind,
            tenant_id=tenant_id,
            display_name=user,
            roles=roles,
            permissions=resolve_permissions(roles),
        )


class OidcAuthProvider:
    def __init__(self, issuer: str, audience: str, tenant_claim: str) -> None:
        self._issuer = issuer.rstrip("/")
        self._audience = audience
        self._tenant_claim = tenant_claim
        self._jwks = jwt.PyJWKClient(f"{self._issuer}/protocol/openid-connect/certs")

    def authenticate(self, headers: Mapping[str, str]) -> Principal:
        token = _bearer(headers)
        try:
            key = self._jwks.get_signing_key_from_jwt(token)
            claims: dict[str, Any] = jwt.decode(
                token,
                key.key,
                algorithms=["RS256", "ES256"],
                audience=self._audience,
                issuer=self._issuer,
            )
        except jwt.PyJWTError as exc:
            raise AuthenticationRequired("Invalid access token") from exc

        try:
            tenant_id = uuid.UUID(str(claims[self._tenant_claim]))
            subject = uuid.UUID(str(claims["sub"]))
        except (KeyError, ValueError) as exc:
            raise AuthenticationRequired("Token lacks tenant or subject claims") from exc

        roles = frozenset(claims.get("realm_access", {}).get("roles", []))
        kind = PrincipalKind(claims.get("mom_principal_kind", PrincipalKind.USER.value))
        return Principal(
            id=subject,
            kind=kind,
            tenant_id=tenant_id,
            display_name=str(claims.get("preferred_username", subject)),
            roles=roles,
            permissions=resolve_permissions(roles),
        )
