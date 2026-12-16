"""Private Local Chat browser client. Never registered as a model/MCP tool.

Desktop owns the actual operation ticket and calls back for ToolPolicy.authorize.
The native consent decision travels only on the same private child pipe. No
approval or browser result is routed through general chat events.
"""
from __future__ import annotations

import asyncio
import secrets
from dataclasses import dataclass
from typing import Any

from .browser_jsonl import build_request, parse_response
from .browser_authorization import BrowserBoundaryError
from .policy import Decision, ToolPolicy


@dataclass
class _Pending:
    request: dict
    policy: ToolPolicy
    generation: Any
    result: asyncio.Future
    approval: asyncio.Future | None = None
    authorization: asyncio.Task | None = None
    authorized: bool = False
    invalidated: bool = False
    # F-D2-01: model araç kaydı kapısı; yetkilendirme ve sonuç teslimi anında yeniden okunur.
    gate: Any = None


class LocalBrowserClient:
    """One instance per desktop-chat-jsonl process, bound calls per trusted turn."""

    def __init__(self, send, *, timeout=180):
        self._send = send
        self._timeout = timeout
        self._pending: dict[str, _Pending] = {}

    def bind(self, session_id: str, turn_id: str, policy: ToolPolicy):
        async def invoke(tool: str, arguments: dict, gate=None):
            return await self.invoke(session_id, turn_id, policy, tool, arguments, gate=gate)
        return invoke

    @staticmethod
    def _gate_open(item) -> bool:
        try:
            return item.gate is None or item.gate() is True
        except Exception:
            return False

    async def invoke(self, session_id, turn_id, policy, tool, arguments, gate=None):
        rid = secrets.token_hex(16)
        request = build_request(rid, session_id, turn_id, tool, arguments)
        if policy.current_rule(tool) is Decision.DENY:
            raise BrowserBoundaryError("policy_denied")
        item = _Pending(request, policy, policy.current_generation(), asyncio.get_running_loop().create_future(), gate=gate)
        if not self._gate_open(item):
            raise BrowserBoundaryError("browser_model_tools_disabled")
        self._pending[rid] = item
        try:
            try:
                self._send(request)
            except Exception:
                raise BrowserBoundaryError("BROWSER_DESKTOP_CLOSED") from None
            response = await asyncio.wait_for(item.result, self._timeout)
            if item.invalidated:
                raise BrowserBoundaryError("BROWSER_CONTEXT_INVALIDATED")
            if not response["ok"]:
                raise BrowserBoundaryError(response["error"])
            if not item.authorized or policy.current_rule(tool) is Decision.DENY or policy.current_generation() != item.generation:
                raise BrowserBoundaryError("permission_generation_changed")
            if not self._gate_open(item):
                raise BrowserBoundaryError("browser_model_tools_disabled")
            return response["result"]
        except asyncio.TimeoutError:
            raise BrowserBoundaryError("BROWSER_REQUEST_TIMEOUT") from None
        finally:
            self._pending.pop(rid, None)
            if item.authorization and not item.authorization.done():
                item.authorization.cancel()
            # Also retires Desktop-side work if this call was cancelled/timed out.
            try:
                self._send({"kind": "browser_request_finished", "v": 1, "request_id": rid})
            except Exception:
                pass

    async def _authorize(self, rid, item):
        async def approve(_tool, _args):
            item.approval = asyncio.get_running_loop().create_future()
            self._send({"kind": "browser_approval_required", "v": 1, "request_id": rid})
            return await item.approval

        try:
            allowed = False
            if item.policy.current_generation() == item.generation:
                allowed, _ = await item.policy.authorize(item.request["tool"], item.request["arguments"], approve)
            # Kapı yetkilendirme anında kapalıysa yetki verilmez: Desktop işlemi hiç çalıştırmaz.
            item.authorized = allowed is True and item.policy.current_generation() == item.generation and item.policy.current_rule(item.request["tool"]) is not Decision.DENY and self._gate_open(item)
        except Exception:
            item.authorized = False
        if self._pending.get(rid) is item:
            try:
                self._send({"kind": "browser_authorized", "v": 1, "request_id": rid, "allowed": item.authorized})
            except Exception:
                if not item.result.done():
                    item.result.set_result({"ok": False, "error": "BROWSER_DESKTOP_CLOSED"})

    def handle(self, message):
        """Consume only the private Desktop protocol; never emit chat events."""
        if not isinstance(message, dict):
            return False
        typ = message.get("type")
        if typ not in ("browser_response", "browser_authorize", "browser_approval_decision"):
            return False
        rid = message.get("request_id")
        item = self._pending.get(rid) if isinstance(rid, str) else None
        if item is None:
            return True
        if typ == "browser_response":
            response = parse_response(message)
            if response is not None and not item.result.done():
                if not response["ok"] or item.authorized:
                    item.result.set_result(response)
            return True
        expected = {"type", "v", "request_id"} | ({"approved"} if typ == "browser_approval_decision" else set())
        if set(message) != expected or type(message.get("v")) is not int or message["v"] != 1:
            return True
        if typ == "browser_authorize" and item.authorization is None and not item.result.done():
            item.authorization = asyncio.create_task(self._authorize(rid, item))
        elif typ == "browser_approval_decision" and type(message.get("approved")) is bool and item.approval is not None and not item.approval.done():
            item.approval.set_result(message["approved"])
        return True

    def invalidate(self):
        for item in tuple(self._pending.values()):
            item.invalidated = True
            if not item.result.done():
                item.result.set_result({"ok": False, "error": "BROWSER_CONTEXT_INVALIDATED"})
            if item.authorization and not item.authorization.done():
                item.authorization.cancel()
