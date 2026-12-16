"""S1-B gizlilik 5F-F: son yazıcı ve geri yükleme sınırları (Codex 5F keşfi statik gözlemleri,
gerçek zincirde başarısız testle doğrulandı). Üst katmanlar (renderer, Desktop main) geçici kayıtları
zaten göndermez; bu sınırlar savunma derinliğidir ve Desktop dışındaki çağıranları da kapsar."""
import asyncio
import json

from mcptoai_agent.browser_context import is_ephemeral_record
from mcptoai_agent.config import settings
from mcptoai_agent.history import handle_history_request
from mcptoai_agent.providers.base import AssistantTurn

CANARY = "WRITER_CANARY_5FF"


def test_is_ephemeral_record_matches_the_desktop_rule():
    for marked in ({"ephemeral": True}, {"persist": False}, {"tool_data": {"ephemeral": True}},
                   {"tool_data": {"persist": False}}, {"role": "assistant", "content": "x", "ephemeral": True}):
        assert is_ephemeral_record(marked), marked
    for normal in ({}, {"ephemeral": False}, {"persist": True}, {"tool_data": None}, {"tool_data": {"browser_notice": True}},
                   {"tool_data": "ephemeral"}, None, "x", [], {"tool_data": {"ephemeral": "true"}}):
        assert not is_ephemeral_record(normal), normal


def _local_history(tmp_path, monkeypatch):
    monkeypatch.setenv("MCPTOAI_HISTORY_PROVIDER", "local")
    created = asyncio.run(handle_history_request(settings, {"action": "cloud_chat_create", "title": "t"}))
    assert created["ok"], created
    return created["data"]["id"]


def test_history_writer_refuses_ephemeral_marked_messages(tmp_path, monkeypatch):
    sid = _local_history(tmp_path, monkeypatch)
    for extra in ({"tool_data": {"ephemeral": True}}, {"tool_data": {"persist": False}}, {"ephemeral": True}, {"persist": False}):
        r = asyncio.run(handle_history_request(settings, {"action": "cloud_chat_add_message", "session_id": sid,
                                                          "role": "assistant", "content": CANARY, **extra}))
        assert r == {"ok": False, "error": "browser_ephemeral_not_persisted"}, extra
    ok = asyncio.run(handle_history_request(settings, {"action": "cloud_chat_add_message", "session_id": sid,
                                                       "role": "assistant", "content": "normal",
                                                       "tool_data": {"browser_notice": True}}))
    assert ok["ok"], ok
    chat = asyncio.run(handle_history_request(settings, {"action": "cloud_chat_get", "session_id": sid}))
    assert CANARY not in json.dumps(chat) and "normal" in json.dumps(chat)


def test_restored_context_drops_ephemeral_marked_entries():
    from test_browser_context_5b import Script, session as make_session
    seen = []

    class Recording(Script):
        async def complete(self, system, messages, tools):
            seen.append(json.dumps(messages, default=str))
            return await super().complete(system, messages, tools)
    s, _, _ = make_session([])
    s.provider = Recording([AssistantTurn(text="ok")])
    context = [{"role": "user", "content": "earlier question"},
               {"role": "assistant", "content": CANARY + "_A", "ephemeral": True},
               {"role": "assistant", "content": CANARY + "_B", "tool_data": {"persist": False}},
               {"role": "assistant", "content": "earlier normal answer"}]
    asyncio.run(s.run("continue", lambda *a: asyncio.sleep(0, True), lambda e: asyncio.sleep(0), context=context))
    assert seen and CANARY not in seen[0]
    assert "earlier question" in seen[0] and "earlier normal answer" in seen[0]
