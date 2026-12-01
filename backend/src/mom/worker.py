"""Background worker: runs the outbox relay loop.

    uv run python -m mom.worker

Subscribers registered here are in-process reactions to events. Today there
is only a logging subscriber; webhook delivery and module reactions (e.g.
Quality creating inspection lots on OperationCompleted) register here later.
"""

from __future__ import annotations

import logging
import signal
import time
from types import FrameType
from typing import Any

from mom.platform.db.database import Database
from mom.platform.events.relay import OutboxRelay, SubscriberRegistry
from mom.settings import get_settings

log = logging.getLogger("mom.worker")


def build_registry() -> SubscriberRegistry:
    registry = SubscriberRegistry()

    def log_event(envelope: dict[str, Any]) -> None:
        log.info("event %s %s %s", envelope["sequence"], envelope["type"], envelope["subject"])

    registry.subscribe("event-log", "mom.*", log_event)
    return registry


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    db = Database.from_settings(get_settings())
    relay = OutboxRelay(db, build_registry())
    running = True

    def stop(_sig: int, _frame: FrameType | None) -> None:
        nonlocal running
        running = False

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    log.info("outbox relay started")
    while running:
        try:
            if relay.run_once() == 0:
                time.sleep(1.0)
        except Exception:
            log.exception("relay iteration failed; retrying")
            time.sleep(5.0)
    db.dispose()
    log.info("outbox relay stopped")


if __name__ == "__main__":
    main()
