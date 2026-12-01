"""Identifier generation.

All entity IDs are UUIDv7 (RFC 9562): time-ordered, so they index well and sort
by creation time, and safe to generate on offline devices (ADR-011).
"""

from __future__ import annotations

import os
import time
import uuid

_RAND_B_MASK = (1 << 62) - 1


def uuid7() -> uuid.UUID:
    """Generate an RFC 9562 version-7 UUID.

    Layout: 48-bit unix ms timestamp | 4-bit version (7) | 12 random bits |
    2-bit variant (10) | 62 random bits.
    """
    ts_ms = time.time_ns() // 1_000_000
    rand = int.from_bytes(os.urandom(10), "big")
    rand_a = (rand >> 62) & 0xFFF
    rand_b = rand & _RAND_B_MASK
    value = (ts_ms & ((1 << 48) - 1)) << 80 | 0x7 << 76 | rand_a << 64 | 0b10 << 62 | rand_b
    return uuid.UUID(int=value)


def uuid7_timestamp_ms(value: uuid.UUID) -> int:
    """Extract the unix-millisecond timestamp embedded in a UUIDv7."""
    if value.version != 7:
        raise ValueError(f"not a UUIDv7: {value}")
    return value.int >> 80
