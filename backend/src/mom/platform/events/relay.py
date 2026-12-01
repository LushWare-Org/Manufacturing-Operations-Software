"""Outbox relay: delivers committed events to subscribers (at-least-once).

* Reads pending rows in commit order with ``FOR UPDATE SKIP LOCKED``, so
  several relay workers can run in parallel safely.
* Preserves per-aggregate ordering: if delivery of an event fails, later
  events of the same aggregate in the batch are held back.
* After ``max_attempts`` failures an event is dead-lettered for manual
  reprocessing (UI arrives with the integration hub).
* Subscribers must be idempotent (dedupe by envelope ``id``).

Today subscribers are in-process. Webhooks (Phase 1) and NATS JetStream
(Phase 5) become additional subscribers without changing producers.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass
from fnmatch import fnmatchcase
from typing import Any
from uuid import UUID

from sqlalchemy import select, update

from mom.kernel.clock import Clock, SystemClock
from mom.platform.db.database import Database
from mom.platform.events.tables import outbox_event

log = logging.getLogger(__name__)

EventHandler = Callable[[dict[str, Any]], None]


@dataclass(frozen=True)
class Subscription:
    name: str
    pattern: str  # fnmatch on event type, e.g. "mom.product_definition.item.*"
    handler: EventHandler


class SubscriberRegistry:
    def __init__(self) -> None:
        self._subs: list[Subscription] = []

    def subscribe(self, name: str, pattern: str, handler: EventHandler) -> None:
        self._subs.append(Subscription(name, pattern, handler))

    def matching(self, event_type: str) -> list[Subscription]:
        return [s for s in self._subs if fnmatchcase(event_type, s.pattern)]


def row_to_cloudevent(row: Any) -> dict[str, Any]:
    return {
        "specversion": "1.0",
        "id": str(row.id),
        "source": row.source,
        "type": row.type,
        "subject": row.subject,
        "time": row.occurred_at.isoformat(),
        "datacontenttype": "application/json",
        "tenantid": str(row.tenant_id),
        "siteid": str(row.site_id) if row.site_id else None,
        "correlationid": str(row.correlation_id),
        "causationid": str(row.causation_id),
        "actor": row.actor,
        "aggregatetype": row.aggregate_type,
        "aggregateid": str(row.aggregate_id),
        "aggregateversion": row.aggregate_version,
        "sequence": row.seq,
        "data": row.data,
    }


class OutboxRelay:
    def __init__(
        self,
        db: Database,
        registry: SubscriberRegistry,
        *,
        clock: Clock | None = None,
        max_attempts: int = 10,
    ) -> None:
        self._db = db
        self._registry = registry
        self._clock = clock or SystemClock()
        self._max_attempts = max_attempts

    def run_once(self, batch_size: int = 100) -> int:
        """Process one batch. Returns the number of events successfully dispatched."""
        dispatched = 0
        with self._db.system_session() as session:
            rows = session.execute(
                select(outbox_event)
                .where(
                    outbox_event.c.dispatched_at.is_(None),
                    outbox_event.c.dead_lettered_at.is_(None),
                )
                .order_by(outbox_event.c.seq)
                .limit(batch_size)
                .with_for_update(skip_locked=True)
            ).all()

            blocked: set[UUID] = set()
            for row in rows:
                if row.aggregate_id in blocked:
                    continue
                envelope = row_to_cloudevent(row)
                try:
                    for sub in self._registry.matching(row.type):
                        sub.handler(envelope)
                except Exception as exc:
                    log.exception("event %s (%s) delivery failed", row.id, row.type)
                    blocked.add(row.aggregate_id)
                    attempts = row.attempts + 1
                    session.execute(
                        update(outbox_event)
                        .where(outbox_event.c.seq == row.seq)
                        .values(
                            attempts=attempts,
                            last_error=f"{type(exc).__name__}: {exc}"[:2000],
                            dead_lettered_at=(
                                self._clock.now() if attempts >= self._max_attempts else None
                            ),
                        )
                    )
                    continue
                session.execute(
                    update(outbox_event)
                    .where(outbox_event.c.seq == row.seq)
                    .values(dispatched_at=self._clock.now(), attempts=row.attempts + 1)
                )
                dispatched += 1
            session.commit()
        return dispatched
