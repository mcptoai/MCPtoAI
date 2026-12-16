"""S1-B gizlilik 5F-G F11 sahip kararı: Local Chat'te model değişince tarayıcı bağlamı yeni modele
taşınır (kopyalanmaz). Gerçek AgentSession + gerçek BrowserContextGuard."""
import asyncio
import json

from mcptoai_agent.providers.base import AssistantTurn, ToolCall
from mcptoai_agent.session_context import move_local_browser_context

PAGE = "MOVE_CANARY_PAGE"


def _session(chat="chat-1"):
    from test_browser_context_5b import Script, session as make_session
    s, _, _ = make_session([])
    s.chat_session_id = chat
    return s


def _browse(s, answer="ok"):
    from test_browser_context_5b import Script

    async def adapter(tool, args, gate=None):
        return {"text": PAGE}
    s._local_browser_invoke = adapter
    seen = []

    class Recording(Script):
        async def complete(self, system, messages, tools):
            seen.append(json.dumps(messages, default=str))
            return await super().complete(system, messages, tools)
    s.provider = Recording([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                            AssistantTurn(text=answer)])
    asyncio.run(s.run("read", lambda *a: asyncio.sleep(0, True), lambda e: asyncio.sleep(0)))
    return seen


def _ask(s, answer="next"):
    from test_browser_context_5b import Script
    seen, events = [], []

    class Recording(Script):
        async def complete(self, system, messages, tools):
            seen.append(json.dumps(messages, default=str))
            return await super().complete(system, messages, tools)
    s.provider = Recording([AssistantTurn(text=answer)])

    async def emit(e):
        events.append(e)
    asyncio.run(s.run("continue", lambda *a: asyncio.sleep(0, True), emit))
    return seen, events


def test_model_switch_moves_the_browser_context_and_keeps_it_transient():
    a, b = _session(), _session()
    _browse(a)
    assert a.browser_context.active
    sessions = {"chat-1:p:a:k": a, "chat-1:p:b:k": b}
    assert move_local_browser_context(b, sessions, "chat-1") is True
    assert b.browser_context.active and not a.browser_context.active
    assert a.history == [] and PAGE not in json.dumps(a.history, default=str)
    seen, events = _ask(b)
    assert PAGE in seen[0], "the new model continues with the page from RAM"
    assert all(e.get("ephemeral") is True for e in events if e["type"] in ("text", "done")), "still transient"


def test_switching_back_moves_it_again_single_copy():
    a, b = _session(), _session()
    _browse(a)
    sessions = {"chat-1:p:a:k": a, "chat-1:p:b:k": b}
    move_local_browser_context(b, sessions, "chat-1")
    assert move_local_browser_context(a, sessions, "chat-1") is True
    assert a.browser_context.active and not b.browser_context.active and b.history == []
    holders = [s for s in sessions.values() if PAGE in json.dumps(s.history, default=str)]
    assert holders == [a], "exactly one session holds the browser RAM"


def test_no_move_across_chats_or_without_an_active_context():
    a, other = _session("chat-1"), _session("chat-2")
    _browse(a)
    assert move_local_browser_context(other, {"x": a, "y": other}, "chat-2") is False
    assert a.browser_context.active and other.history == []
    c, d = _session(), _session()
    assert move_local_browser_context(d, {"x": c, "y": d}, "chat-1") is False


def test_invalidation_after_a_move_clears_the_only_copy():
    a, b = _session(), _session()
    _browse(a)
    move_local_browser_context(b, {"x": a, "y": b}, "chat-1")
    for s in (a, b):
        s.invalidate_browser_context("takeover")
    assert all(PAGE not in json.dumps(s.history, default=str) for s in (a, b))
    assert not a.browser_context.active and not b.browser_context.active


def test_reopened_permission_cannot_move_old_browser_context():
    from test_browser_model_gate_5fd1 import reopen_permission
    a, b = _session(), _session()
    _browse(a)
    assert a.browser_context.active
    reopen_permission()
    assert not move_local_browser_context(b, {"x": a, "y": b}, "chat-1")
    assert not a.browser_context.active and not b.browser_context.active
    assert PAGE not in json.dumps(a.history, default=str)
    assert PAGE not in json.dumps(b.history, default=str)


def test_reopened_permission_after_move_purges_new_owner_context():
    from test_browser_model_gate_5fd1 import reopen_permission
    a, b = _session(), _session()
    _browse(a)
    assert move_local_browser_context(b, {"x": a, "y": b}, "chat-1")
    assert b._browser_permission_epoch == b.browser_model_permission_epoch()
    assert a._browser_permission_epoch is None
    reopen_permission()
    seen, events = _ask(b)
    assert PAGE not in seen[0]
    assert not b.browser_context.active
    assert PAGE not in json.dumps(b.history, default=str)
