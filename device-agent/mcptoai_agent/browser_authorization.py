"""S1-B authorization boundary. Not registered with any model or transport.

The trusted Desktop adapter must implement capture/validate/dispatch with an
atomic last gate at the actual browser operation, not a relay-supplied boolean.
This source slice is exercised only by the test harness.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from dataclasses import dataclass
from typing import Any, Protocol

from .policy import Approver, Decision, ToolPolicy
from .browser_semantic_contract import SEMANTIC_TOOLS

BROWSER_TOOLS = frozenset({
    "browser_open", "browser_navigate", "browser_snapshot", "browser_read_text",
    "browser_tabs", "browser_request_takeover", "browser_close",
})

RESERVED_BROWSER_TOOLS = BROWSER_TOOLS | SEMANTIC_TOOLS


@dataclass(frozen=True)
class BrowserState:
    live: bool
    takeover: bool
    identity: str
    session_id: str | None
    revision: int
    generation: int
    tab_id: str | None = None


class BrowserBoundaryError(Exception):
    pass


class DesktopBoundary(Protocol):
    def state(self) -> BrowserState: ...
    def capture(self, tool: str, args: dict) -> Any: ...
    def validate(self, ticket: Any) -> bool: ...
    async def dispatch(self, tool: str, args: dict, ticket: Any, guard) -> Any: ...


class BrowserAuthorization:
    """Narrow existing ToolPolicy; never grant authority independently of it."""

    def __init__(self, policy: ToolPolicy, desktop: DesktopBoundary, *, permission_reader=None, channel_liveness=None):
        if channel_liveness is not None and channel_liveness.policy is not policy:
            raise ValueError("Browser liveness and authorization must share ToolPolicy")
        self.policy = policy
        self._channel_liveness = channel_liveness
        self.desktop = desktop
        self._enabled = False
        self._permission_reader = permission_reader
        self._permission_state = None
        self._pending: set[asyncio.Task] = set()

    def _refresh_permission(self) -> None:
        if self._permission_reader is None:
            return
        try:
            state = self._permission_reader()
            if (not isinstance(state, tuple) or len(state) != 2
                    or type(state[0]) is not bool
                    or state[1] is not None and (type(state[1]) is not int or state[1] < 0)
                    or state[0] and not state[1]):
                state = (False, None)
        except Exception:
            state = (False, None)
        if state != self._permission_state:
            self._permission_state = state
            self._enabled = state[0]
            self.policy.invalidate_permissions()
            for task in tuple(self._pending):
                task.cancel()

    def set_local_enabled(self, enabled: bool) -> None:
        """Trusted local-only caller; no IPC/model registration in this slice."""
        if type(enabled) is not bool:
            raise ValueError("Invalid browser capability")
        if self._permission_reader is not None and enabled:
            raise BrowserBoundaryError("BROWSER_PERMISSION_DENIED")
        self._enabled = enabled
        self.policy.invalidate_permissions()
        for task in tuple(self._pending):
            task.cancel()

    def revoke(self, tool: str) -> None:
        if tool not in BROWSER_TOOLS:
            raise ValueError("Unknown browser tool")
        self.policy.revoke(tool)
        for task in tuple(self._pending):
            task.cancel()

    def desktop_closed(self) -> None:
        self.set_local_enabled(False)
        self._permission_reader = lambda: (False, None)

    async def invoke(self, tool: str, args: dict, approver: Approver) -> Any:
        if tool not in BROWSER_TOOLS:
            raise BrowserBoundaryError("BROWSER_TOOL_UNAVAILABLE")
        # These checks can only deny. Every eligible call uses ToolPolicy.
        initial = self.desktop.state()
        if initial.takeover:
            raise BrowserBoundaryError("BROWSER_TAKEOVER_ACTIVE")
        self._refresh_permission()
        if not self._enabled and tool != "browser_close":
            raise BrowserBoundaryError("BROWSER_OFF")
        if not initial.live or not initial.identity:
            raise BrowserBoundaryError("BROWSER_DESKTOP_CLOSED")
        channel = self._channel_liveness
        if channel is not None and not channel.live():
            raise BrowserBoundaryError("BROWSER_LIVENESS")
        channel_epoch = channel.generation if channel is not None else None
        request = deepcopy(args)
        approved_state = None
        ticket = None
        epoch = self.policy.current_generation()

        def guard(*, check_ticket=True) -> None:
            now = self.desktop.state()
            if now.takeover:
                raise BrowserBoundaryError("BROWSER_TAKEOVER_ACTIVE")
            self._refresh_permission()
            if not self._enabled and tool != "browser_close":
                raise BrowserBoundaryError("BROWSER_OFF")
            if not now.live or now.identity != initial.identity:
                raise BrowserBoundaryError("BROWSER_DESKTOP_CLOSED")
            if channel is not None and not channel.valid_ticket(channel_epoch):
                raise BrowserBoundaryError("BROWSER_LIVENESS")
            if self.policy.current_rule(tool) is Decision.DENY:
                raise BrowserBoundaryError("policy_denied")
            if self.policy.current_generation() != epoch:
                raise BrowserBoundaryError("permission_generation_changed")
            if tool == "browser_close":
                if now.session_id != initial.session_id:
                    raise BrowserBoundaryError("BROWSER_SESSION_INVALID")
                return
            # Onaylanan sekme ve belge değişirse yeni belgeye yetki taşınmaz.
            if approved_state is not None and now != approved_state:
                raise BrowserBoundaryError("BROWSER_STALE_REVISION")
            if check_ticket and not self.desktop.validate(ticket):
                raise BrowserBoundaryError("BROWSER_STALE_REVISION")

        async def approve(name, payload):
            nonlocal approved_state
            guard(check_ticket=False)
            approved_state = self.desktop.state()
            # Bu metadata yalnızca güvenilir onay istemine gider; işlem argümanı değildir.
            bound_payload = deepcopy(payload)
            bound_payload["browser_approval_state"] = {
                "session_id": approved_state.session_id,
                "tab_id": approved_state.tab_id,
                "revision": approved_state.revision,
                "generation": approved_state.generation,
            }
            # Cancellation is scoped to the approval task. No stale user
            # response can turn a revoked authorization into a dispatch.
            task = asyncio.create_task(approver(name, bound_payload))
            self._pending.add(task)
            if channel is not None:
                channel.pending.add(task)
            try:
                if self._permission_reader is not None or channel is not None:
                    while not task.done():
                        await asyncio.wait({task}, timeout=0.05)
                        self._refresh_permission()
                        if channel is not None:
                            channel.live()
                return (await task) is True
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
                return False
            finally:
                if not task.done():
                    task.cancel()
                self._pending.discard(task)
                if channel is not None:
                    channel.pending.discard(task)

        allowed, reason = await self.policy.authorize(tool, request, approve)
        if not allowed:
            raise BrowserBoundaryError(reason)
        guard(check_ticket=False)
        # Allow dahil, işlem bileti yalnızca yetkilendirmeden sonra oluşturulur.
        if tool != "browser_close":
            ticket = self.desktop.capture(tool, request)
        guard()
        # The adapter MUST call guard again after any await and immediately
        # before browser access; no production adapter is connected yet.
        return await self.desktop.dispatch(tool, request, ticket, guard)
