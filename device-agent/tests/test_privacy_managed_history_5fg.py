"""S1-B gizlilik 5F-G (F07): yönetilen geçmiş (MCPtoAI API) yolu.

Gerçek zincir yerel SQLite ile çalışır; yönetilen arka uç burada süreç içinde, gerçek
MCPtoAIHistoryProvider ve gerçek handle_history_request ile sınanır. Yalnızca erişim token'ı ve HTTP
taşıması ikamedir (MockTransport her isteği kaydeder); dış servise hiçbir şey gitmez.
Geçici kayıt reddi sağlayıcı seçiminden ÖNCE çalışır: yönetilen arka uca HTTP isteği bile oluşmaz."""
import asyncio
import json
from dataclasses import replace

import httpx

from mcptoai_agent import history
from mcptoai_agent.config import settings

CHAT = "11111111-2222-3333-4444-555555555555"
CANARY = "MANAGED_CANARY_5FG"


def _managed(monkeypatch):
    sent = []

    def handler(request):
        sent.append({"method": request.method, "path": request.url.path,
                     "body": request.content.decode() if request.content else "",
                     "auth": request.headers.get("authorization")})
        if request.method == "POST" and request.url.path == "/api/chats/":
            return httpx.Response(201, json={"id": CHAT, "title": "t"})
        return httpx.Response(201, json={"ok": True})

    real = httpx.AsyncClient

    class Client(real):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, transport=httpx.MockTransport(handler), **kwargs)

    async def token(cfg):
        return "test-access-token"
    monkeypatch.setattr(history.httpx, "AsyncClient", Client)
    monkeypatch.setattr(history, "get_access_token", token)
    monkeypatch.setenv("MCPTOAI_HISTORY_PROVIDER", "mcptoai")
    return replace(settings, server_url="https://history.test"), sent


def _add(cfg, **message):
    return asyncio.run(history.handle_history_request(cfg, {"action": "cloud_chat_add_message", "session_id": CHAT,
                                                            "role": "assistant", "model": "fixture", **message}))


def test_managed_history_refuses_ephemeral_content_without_any_http_request(monkeypatch):
    cfg, sent = _managed(monkeypatch)
    assert isinstance(history.history_provider(cfg), history.MCPtoAIHistoryProvider)
    for extra in ({"tool_data": {"ephemeral": True}}, {"tool_data": {"persist": False}}, {"ephemeral": True}, {"persist": False}):
        assert _add(cfg, content=CANARY, **extra) == {"ok": False, "error": "browser_ephemeral_not_persisted"}, extra
    assert sent == [], "no request reaches the managed history service"


def test_managed_history_still_records_normal_messages_and_the_fixed_notice(monkeypatch):
    cfg, sent = _managed(monkeypatch)
    created = asyncio.run(history.handle_history_request(cfg, {"action": "cloud_chat_create", "title": "t"}))
    assert created["ok"], created
    assert _add(cfg, content="normal answer")["ok"]
    assert _add(cfg, content="Browser result shown only on this device and not saved.", tool_data={"browser_notice": True})["ok"]
    posts = [r for r in sent if r["path"] == f"/api/chats/{CHAT}/messages/"]
    assert [json.loads(r["body"])["content"] for r in posts] == ["normal answer", "Browser result shown only on this device and not saved."]
    assert all(r["auth"] == "Bearer test-access-token" for r in sent)
    assert CANARY not in json.dumps(sent)
