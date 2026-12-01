from __future__ import annotations

import uuid

import pytest

from mom.kernel.errors import AuthenticationRequired
from mom.platform.api.pagination import decode_cursor, encode_cursor
from mom.platform.identity.auth import DevAuthProvider
from mom.platform.identity.principal import Principal, PrincipalKind
from mom.platform.identity.roles import resolve_permissions

TENANT = uuid.uuid4()


def principal(roles: set[str], sites: set[uuid.UUID] | None = None) -> Principal:
    return Principal(
        id=uuid.uuid4(),
        kind=PrincipalKind.USER,
        tenant_id=TENANT,
        display_name="t",
        roles=frozenset(roles),
        permissions=resolve_permissions(roles),
        site_scope=frozenset(sites) if sites is not None else None,
    )


def test_admin_wildcard() -> None:
    assert principal({"tenant_admin"}).can("anything.at.all")


def test_viewer_reads_only() -> None:
    viewer = principal({"viewer"})
    assert viewer.can("product_definition.item.read")
    assert not viewer.can("product_definition.item.create")


def test_process_engineer_scope() -> None:
    eng = principal({"process_engineer"})
    assert eng.can("product_definition.item.create")
    assert not eng.can("platform.site.create")


def test_site_scope_limits_actions() -> None:
    site_a, site_b = uuid.uuid4(), uuid.uuid4()
    scoped = principal({"tenant_admin"}, {site_a})
    assert scoped.can("x.y.z", site_a)
    assert not scoped.can("x.y.z", site_b)
    assert scoped.can("x.y.z")  # tenant-level resources


def test_unknown_role_grants_nothing() -> None:
    assert not principal({"made_up"}).can("product_definition.item.read")


def test_dev_auth_requires_tenant_header() -> None:
    provider = DevAuthProvider()
    with pytest.raises(AuthenticationRequired):
        provider.authenticate({"authorization": "Bearer dev"})
    with pytest.raises(AuthenticationRequired):
        provider.authenticate({"authorization": "Bearer nope", "x-tenant-id": str(TENANT)})


def test_dev_auth_builds_stable_principal() -> None:
    headers = {
        "authorization": "Bearer dev",
        "x-tenant-id": str(TENANT),
        "x-dev-user": "alice",
        "x-dev-roles": "viewer, operator",
    }
    p1 = DevAuthProvider().authenticate(headers)
    p2 = DevAuthProvider().authenticate(headers)
    assert p1.id == p2.id
    assert p1.roles == {"viewer", "operator"}
    assert p1.tenant_id == TENANT


def test_cursor_roundtrip() -> None:
    value = uuid.uuid4()
    assert decode_cursor(encode_cursor(value)) == value
    assert decode_cursor(None) is None
