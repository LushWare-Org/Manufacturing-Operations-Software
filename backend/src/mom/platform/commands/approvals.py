"""Approval gate port.

The command pipeline asks the gate before executing any command that declares
an ``approval_point``. The configurable policy engine (conditions, approver
rules, SLAs, escalation) lands in Phase 1 sprint 4. Until then the
``NoApprovalGate`` lets every command through, but the seam is already part
of the pipeline, so the engine plugs in without touching any module.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from mom.platform.commands.bus import Command, CommandContext


@dataclass(frozen=True)
class ApprovalDecision:
    required: bool
    policy_id: str | None = None
    reason: str | None = None


class ApprovalGate(Protocol):
    def evaluate(self, command: Command, ctx: CommandContext) -> ApprovalDecision: ...


class NoApprovalGate:
    def evaluate(self, command: Command, ctx: CommandContext) -> ApprovalDecision:
        return ApprovalDecision(required=False)
