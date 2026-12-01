"""End-to-end tests of the command pipeline through the Item API.

These are the Phase 1 architecture fitness tests from docs/06: idempotency,
optimistic concurrency, dry-run, audit coverage, event emission, tenant
isolation (RLS) and append-only ledgers.
"""

from __future__ import annotations

import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, select, text
from sqlalchemy.exc import ProgrammingError

from mom.platform.audit.tables import audit_record, state_transition_log
from mom.platform.db.database import Database
from mom.platform.events.relay import OutboxRelay, SubscriberRegistry
from mom.platform.events.tables import outbox_event
from tests.integration.conftest import auth, cmd_headers

pytestmark = pytest.mark.integration

BRACKET = {"code": "brk-100", "name": "Steel bracket", "item_type": "finished", "base_uom": "EA"}


def create_item(
    client: TestClient, tenant: uuid.UUID, body: dict[str, object] | None = None
) -> dict[str, object]:
    resp = client.post("/api/v1/items", json=body or BRACKET, headers=cmd_headers(tenant))
    assert resp.status_code == 201, resp.text
    return resp.json()  # type: ignore[no-any-return]


# -- happy path -----------------------------------------------------------------------------


def test_create_item_returns_resource_etag_and_location(
    client: TestClient, tenant_a: uuid.UUID
) -> None:
    resp = client.post("/api/v1/items", json=BRACKET, headers=cmd_headers(tenant_a))
    assert resp.status_code == 201
    body = resp.json()
    assert body["code"] == "BRK-100"
    assert body["version"] == 1
    assert body["allowed_actions"] == ["block", "obsolete"]
    assert resp.headers["ETag"] == '"1"'
    assert resp.headers["Location"] == f"/api/v1/items/{body['id']}"
    assert resp.headers["X-Command-Status"] == "executed"

    fetched = client.get(f"/api/v1/items/{body['id']}", headers=auth(tenant_a))
    assert fetched.json() == body


def test_command_writes_event_audit_and_transition_atomically(
    client: TestClient, tenant_a: uuid.UUID, db: Database
) -> None:
    resp = client.post("/api/v1/items", json=BRACKET, headers=cmd_headers(tenant_a))
    command_id = uuid.UUID(resp.headers["X-Command-Id"])

    with db.tenant_session(tenant_a) as s:
        events = s.execute(
            select(outbox_event).where(outbox_event.c.command_id == command_id)
        ).all()
        audits = s.execute(
            select(audit_record).where(audit_record.c.command_id == command_id)
        ).all()
        transitions = s.execute(
            select(state_transition_log).where(state_transition_log.c.command_id == command_id)
        ).all()

    assert [e.type for e in events] == ["mom.product_definition.item.created.v1"]
    assert events[0].actor["name"] == "alice"
    assert events[0].aggregate_version == 1
    assert audits[0].status == "executed"
    assert audits[0].payload["code"] == "brk-100"
    assert transitions[0].to_state == "active"

    feed = client.get("/api/v1/events", headers=auth(tenant_a)).json()
    assert feed["items"][0]["type"] == "mom.product_definition.item.created.v1"
    assert feed["items"][0]["data"]["code"] == "BRK-100"


# -- idempotency ----------------------------------------------------------------------------


def test_idempotent_replay_returns_original_result(client: TestClient, tenant_a: uuid.UUID) -> None:
    headers = cmd_headers(tenant_a)
    first = client.post("/api/v1/items", json=BRACKET, headers=headers)
    second = client.post("/api/v1/items", json=BRACKET, headers=headers)
    assert second.status_code == 201
    assert second.json()["id"] == first.json()["id"]
    assert second.headers["Idempotent-Replayed"] == "true"
    assert second.headers["X-Command-Id"] == first.headers["X-Command-Id"]

    listing = client.get("/api/v1/items", headers=auth(tenant_a)).json()
    assert len(listing["items"]) == 1


def test_idempotency_key_reuse_with_different_body_is_rejected(
    client: TestClient, tenant_a: uuid.UUID
) -> None:
    headers = cmd_headers(tenant_a)
    client.post("/api/v1/items", json=BRACKET, headers=headers)
    resp = client.post("/api/v1/items", json={**BRACKET, "code": "OTHER"}, headers=headers)
    assert resp.status_code == 422
    assert resp.json()["code"] == "IDEMPOTENCY_KEY_REUSED"


def test_commands_require_idempotency_key(client: TestClient, tenant_a: uuid.UUID) -> None:
    resp = client.post("/api/v1/items", json=BRACKET, headers=auth(tenant_a))
    assert resp.status_code == 428
    assert resp.json()["code"] == "IDEMPOTENCY_KEY_REQUIRED"


# -- validation & conflicts -----------------------------------------------------------------


def test_domain_validation_returns_problem_details(client: TestClient, tenant_a: uuid.UUID) -> None:
    resp = client.post(
        "/api/v1/items",
        json={**BRACKET, "item_type": "raw", "procurement": "make", "code": "bad code"},
        headers=cmd_headers(tenant_a),
    )
    assert resp.status_code == 422
    assert resp.headers["content-type"].startswith("application/problem+json")
    codes = {v["code"] for v in resp.json()["violations"]}
    assert codes == {"INVALID_CODE", "PROCUREMENT_TYPE_MISMATCH"}


def test_duplicate_code_conflict_is_audited_as_rejected(
    client: TestClient, tenant_a: uuid.UUID
) -> None:
    create_item(client, tenant_a)
    resp = client.post("/api/v1/items", json=BRACKET, headers=cmd_headers(tenant_a))
    assert resp.status_code == 409
    assert resp.json()["code"] == "ITEM_CODE_EXISTS"

    rejected = client.get("/api/v1/audit?status=rejected", headers=auth(tenant_a)).json()
    assert rejected["items"][0]["error"]["code"] == "ITEM_CODE_EXISTS"


# -- optimistic concurrency ----------------------------------------------------------------


def test_update_requires_if_match_and_detects_stale_version(
    client: TestClient, tenant_a: uuid.UUID
) -> None:
    item = create_item(client, tenant_a)
    url = f"/api/v1/items/{item['id']}"

    missing = client.patch(url, json={"name": "x"}, headers=cmd_headers(tenant_a))
    assert missing.status_code == 428

    ok = client.patch(
        url, json={"name": "Bracket v2"}, headers=cmd_headers(tenant_a, **{"If-Match": '"1"'})
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["version"] == 2
    assert ok.headers["ETag"] == '"2"'

    stale = client.patch(
        url, json={"name": "Bracket v3"}, headers=cmd_headers(tenant_a, **{"If-Match": '"1"'})
    )
    assert stale.status_code == 409
    assert stale.json()["code"] == "VERSION_CONFLICT"


# -- lifecycle ------------------------------------------------------------------------------


def test_lifecycle_actions_and_invalid_transition(client: TestClient, tenant_a: uuid.UUID) -> None:
    item = create_item(client, tenant_a)
    url = f"/api/v1/items/{item['id']}"

    blocked = client.post(
        f"{url}/block",
        json={"reason": "Supplier certificate expired"},
        headers=cmd_headers(tenant_a, **{"If-Match": '"1"'}),
    )
    assert blocked.status_code == 200, blocked.text
    assert blocked.json()["status"] == "blocked"

    invalid = client.post(f"{url}/block", headers=cmd_headers(tenant_a, **{"If-Match": '"2"'}))
    assert invalid.status_code == 409
    assert invalid.json()["code"] == "INVALID_STATE_TRANSITION"

    events = client.get(f"/api/v1/events?aggregate_id={item['id']}", headers=auth(tenant_a)).json()[
        "items"
    ]
    assert [e["type"].rsplit(".", 2)[-2] for e in events] == ["created", "status_changed"]
    assert events[1]["data"]["reason"] == "Supplier certificate expired"
    assert events[1]["aggregateversion"] == 2


# -- dry run --------------------------------------------------------------------------------


def test_dry_run_validates_without_side_effects(client: TestClient, tenant_a: uuid.UUID) -> None:
    resp = client.post("/api/v1/items?dry_run=true", json=BRACKET, headers=auth(tenant_a))
    assert resp.status_code == 200
    assert resp.headers["X-Command-Status"] == "dry_run"
    assert resp.json()["code"] == "BRK-100"

    assert client.get("/api/v1/items", headers=auth(tenant_a)).json()["items"] == []
    assert client.get("/api/v1/events", headers=auth(tenant_a)).json()["items"] == []


# -- authorization & tenant isolation -----------------------------------------------------


def test_permission_denied_is_audited(client: TestClient, tenant_a: uuid.UUID) -> None:
    resp = client.post("/api/v1/items", json=BRACKET, headers=cmd_headers(tenant_a, roles="viewer"))
    assert resp.status_code == 403
    assert resp.json()["code"] == "PERMISSION_DENIED"
    audit = client.get("/api/v1/audit?status=rejected", headers=auth(tenant_a)).json()
    assert audit["items"][0]["command_type"] == "product_definition.CreateItem.v1"


def test_unauthenticated_requests_are_rejected(client: TestClient) -> None:
    resp = client.get("/api/v1/items")
    assert resp.status_code == 401
    assert resp.headers["WWW-Authenticate"] == "Bearer"


def test_tenants_cannot_see_each_other(
    client: TestClient, tenant_a: uuid.UUID, tenant_b: uuid.UUID
) -> None:
    item = create_item(client, tenant_a)
    assert client.get(f"/api/v1/items/{item['id']}", headers=auth(tenant_b)).status_code == 404
    assert client.get("/api/v1/items", headers=auth(tenant_b)).json()["items"] == []
    assert client.get("/api/v1/events", headers=auth(tenant_b)).json()["items"] == []
    # Same code is allowed in another tenant.
    create_item(client, tenant_b)


def test_rls_blocks_cross_tenant_rows_even_without_filters(
    client: TestClient, tenant_a: uuid.UUID, tenant_b: uuid.UUID, db: Database
) -> None:
    create_item(client, tenant_a)
    with db.tenant_session(tenant_b) as s:
        assert s.execute(text("SELECT count(*) FROM product_definition.item")).scalar() == 0
        # And cannot insert rows for another tenant.
        with pytest.raises(ProgrammingError, match="row-level security"):
            s.execute(
                text(
                    "INSERT INTO platform.site (id, tenant_id, code, name, time_zone, status, "
                    "version, created_at, updated_at) VALUES (gen_random_uuid(), :t, 'X', 'X', "
                    "'UTC', 'active', 1, now(), now())"
                ),
                {"t": tenant_a},
            )


def test_app_role_cannot_rewrite_history(
    client: TestClient, tenant_a: uuid.UUID, db: Database
) -> None:
    create_item(client, tenant_a)
    for statement in (
        "UPDATE platform.audit_record SET status = 'executed'",
        "DELETE FROM platform.outbox_event",
        "DELETE FROM platform.state_transition_log",
    ):
        with (
            db.tenant_session(tenant_a) as s,
            pytest.raises(ProgrammingError, match="permission denied"),
        ):
            s.execute(text(statement))


# -- outbox relay ---------------------------------------------------------------------------


def test_relay_dispatches_in_order_and_holds_back_aggregate_on_failure(
    client: TestClient, tenant_a: uuid.UUID, db: Database, owner_engine: Engine
) -> None:
    first = create_item(client, tenant_a)
    second = create_item(client, tenant_a, {**BRACKET, "code": "BRK-200"})
    client.post(
        f"/api/v1/items/{first['id']}/block",
        headers=cmd_headers(tenant_a, **{"If-Match": '"1"'}),
    )

    received: list[str] = []
    fail_for = {str(first["id"])}

    def handler(envelope: dict[str, object]) -> None:
        if envelope["aggregateid"] in fail_for:
            raise RuntimeError("downstream unavailable")
        received.append(f"{envelope['subject']}:{envelope['type']}")

    registry = SubscriberRegistry()
    registry.subscribe("test", "mom.product_definition.*", handler)
    relay = OutboxRelay(db, registry, max_attempts=3)

    assert relay.run_once() == 1  # only the second item's event gets through
    assert received == [f"Item/{second['id']}:mom.product_definition.item.created.v1"]

    fail_for.clear()
    assert relay.run_once() == 2  # first item's events now flow, in order
    assert [r.split(":")[1].rsplit(".", 2)[-2] for r in received[1:]] == [
        "created",
        "status_changed",
    ]
    assert relay.run_once() == 0

    with owner_engine.connect() as conn:
        pending = conn.execute(
            text("SELECT count(*) FROM platform.outbox_event WHERE dispatched_at IS NULL")
        ).scalar()
    assert pending == 0


# -- sites ----------------------------------------------------------------------------------


def test_create_and_list_sites(client: TestClient, tenant_a: uuid.UUID) -> None:
    resp = client.post(
        "/api/v1/sites",
        json={"code": "plant-01", "name": "Plant 1", "time_zone": "Asia/Colombo"},
        headers=cmd_headers(tenant_a),
    )
    assert resp.status_code == 201, resp.text
    bad = client.post(
        "/api/v1/sites",
        json={"code": "plant-02", "name": "Plant 2", "time_zone": "Mars/Base"},
        headers=cmd_headers(tenant_a),
    )
    assert bad.json()["violations"][0]["code"] == "INVALID_TIME_ZONE"
    sites = client.get("/api/v1/sites", headers=auth(tenant_a)).json()
    assert [s["code"] for s in sites] == ["PLANT-01"]
