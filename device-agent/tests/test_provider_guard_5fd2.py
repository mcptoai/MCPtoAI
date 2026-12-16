"""S1-B gizlilik 5F-D2, F-D2-04: ortak sağlayıcı istek kapısı.

Model kapısı kapandıktan veya tarayıcı bağlamı iptal edildikten sonra, sayfa içeriği taşıyan HİÇBİR
sağlayıcı isteği gönderilmemeli: EVREN model fallback'i ve timeout retry'ı, SDK'nın kendi yeniden
denemeleri ve taşıma katmanının yeniden gönderimi dahil.

Testler gerçek kabloya en yakın noktayı kaydeder: gerçek SDK, gerçek `net` istemcisi ve kancası,
gerçek sağlayıcı sınıfları; yalnızca en alttaki httpx2.AsyncHTTPTransport gönderimi sahtedir. Dış
servise hiçbir veri gitmez.
"""
import asyncio
import errno
import json

import httpx2
import pytest

from mcptoai_agent import net
from mcptoai_agent.provider_guard import (ProviderRequestBlocked, ensure_provider_request_allowed,
                                          is_provider_request_blocked, provider_request_guard)
from test_browser_model_gate_5fd1 import write_permission

CANARY = "WIRE_CANARY_F_D2_04"
SNAPSHOT_ARGS = json.dumps({"session_id": "s", "revision": 1})


def openai_tool_call():
    return {"id": "c1", "object": "chat.completion", "created": 0, "model": "m",
            "choices": [{"index": 0, "finish_reason": "tool_calls", "message": {
                "role": "assistant", "content": None, "tool_calls": [{
                    "id": "call_1", "type": "function",
                    "function": {"name": "browser_snapshot", "arguments": SNAPSHOT_ARGS}}]}}]}


def openai_text(text):
    return {"id": "c2", "object": "chat.completion", "created": 0, "model": "m",
            "choices": [{"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": text}}]}


def anthropic_tool_call():
    return {"id": "msg_1", "type": "message", "role": "assistant", "model": "m", "stop_reason": "tool_use",
            "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1},
            "content": [{"type": "tool_use", "id": "tu_1", "name": "browser_snapshot",
                         "input": {"session_id": "s", "revision": 1}}]}


def anthropic_text(text):
    return {"id": "msg_2", "type": "message", "role": "assistant", "model": "m", "stop_reason": "end_turn",
            "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1},
            "content": [{"type": "text", "text": text}]}


class Wire:
    """En alttaki taşıma: her gerçek gönderimi (kapı durumu, canary, model) kaydeder."""

    def __init__(self, monkeypatch, script):
        self.sends, self.script = [], list(script)
        wire = self

        async def handle(transport, request):
            from mcptoai_agent.agent import AgentSession  # noqa: F401  (yalnızca kapı okuması için)
            body = request.content.decode("utf-8", "replace") if request.content else ""
            model = json.loads(body).get("model") if body.startswith("{") else None
            wire.sends.append({"gate": _gate_open(), "canary": CANARY in body, "model": model,
                               "path": request.url.path})
            step = wire.script.pop(0)
            return step(request) if callable(step) else step
        monkeypatch.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", handle)
        net.forget_fallback_hosts()

    def after_gate_closed(self):
        return [s for s in self.sends if not s["gate"]]


def _gate_open():
    from mcptoai_agent.browser_permission import read_browser_permission
    from mcptoai_agent.paths import config_dir
    return read_browser_permission(config_dir(), model=True)[0]


def reply(payload, status=200, headers=None):
    return httpx2.Response(status, json=payload, headers={"retry-after-ms": "1", **(headers or {})})


def close_gate_then(response):
    def step(request):
        write_permission(False)
        if isinstance(response, BaseException):
            raise response
        return response
    return step


def browser_session(provider):
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([])
    s.provider = provider

    async def adapter(tool, args, gate=None):
        return {"text": CANARY}
    s._local_browser_invoke = adapter
    return s


def drive(s):
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))
    result = asyncio.run(s.run("read the page", lambda *a: asyncio.sleep(0, True), emit))
    return result, events


def assert_no_page_after_gate_closed(wire, s, result, events):
    leaked = [x for x in wire.after_gate_closed() if x["canary"]]
    assert not leaked, f"page sent to the provider after the gate closed: {wire.sends}"
    assert result == "" and s.browser_context.active is False
    assert CANARY not in json.dumps(s.history, default=str)
    assert any(e["type"] == "done" and e.get("reason") == "browser_context_invalidated" for e in events)


def evren(monkeypatch):
    from mcptoai_agent.providers.evren_provider import EvrenProvider
    p = EvrenProvider("test-key", "preferred")

    async def models():
        return [{"id": "preferred", "task": "chat"}, {"id": "fallback", "task": "chat"}]
    p.list_models = models
    return p


def test_evren_503_fallback_never_sends_the_page_after_the_gate_closed(monkeypatch):
    # Codex reproduction A: tercih edilen model 503 döner, bu sırada kapı kapanır; fallback modeli sayfayı almamalı.
    write_permission(True)
    wire = Wire(monkeypatch, [reply(openai_tool_call()),
                              close_gate_then(reply({"error": {"message": "unavailable"}}, status=503)),
                              reply(openai_text("late reply"))])
    s = browser_session(evren(monkeypatch))
    result, events = drive(s)
    assert [x["model"] for x in wire.sends] == ["preferred", "preferred"], wire.sends
    assert_no_page_after_gate_closed(wire, s, result, events)


def test_evren_timeout_retry_never_sends_the_page_after_the_gate_closed(monkeypatch):
    # Codex reproduction B: gerçek APITimeoutError ve EVREN'in gerçek 2 sn retry'ı.
    write_permission(True)
    wire = Wire(monkeypatch, [reply(openai_tool_call()),
                              close_gate_then(httpx2.ReadTimeout("timed out")),
                              reply(openai_text("late reply"))])
    s = browser_session(evren(monkeypatch))
    result, events = drive(s)
    assert len(wire.sends) == 2, wire.sends
    assert_no_page_after_gate_closed(wire, s, result, events)


def test_openai_sdk_internal_retry_never_resends_the_page_after_the_gate_closed(monkeypatch):
    # SDK'nın kendi yeniden denemesi (varsayılan max_retries=2): HTTP 500 sonrası retry kancada durur.
    from mcptoai_agent.providers.openai_provider import OpenAIProvider
    write_permission(True)
    wire = Wire(monkeypatch, [reply(openai_tool_call()),
                              close_gate_then(reply({"error": {"message": "boom"}}, status=500)),
                              reply(openai_text("late reply")), reply(openai_text("late reply"))])
    s = browser_session(OpenAIProvider("test-key", "m", "https://api.openai.com/v1"))
    result, events = drive(s)
    assert len(wire.sends) == 2, wire.sends
    assert_no_page_after_gate_closed(wire, s, result, events)


def test_anthropic_sdk_internal_retry_never_resends_the_page_after_the_gate_closed(monkeypatch):
    from mcptoai_agent.providers.anthropic_provider import AnthropicProvider
    write_permission(True)
    wire = Wire(monkeypatch, [reply(anthropic_tool_call()),
                              close_gate_then(reply({"type": "error", "error": {"type": "api_error", "message": "boom"}}, status=500)),
                              reply(anthropic_text("late reply")), reply(anthropic_text("late reply"))])
    s = browser_session(AnthropicProvider("test-key", "m"))
    result, events = drive(s)
    assert len(wire.sends) == 2, wire.sends
    assert_no_page_after_gate_closed(wire, s, result, events)


def test_transport_reset_resend_never_resends_the_page_after_the_gate_closed(monkeypatch):
    # Taşıma katmanının bağlantı-sıfırlama yeniden gönderimi de bir sağlayıcı isteğidir.
    from mcptoai_agent.providers.openai_provider import OpenAIProvider
    write_permission(True)
    reset = httpx2.ConnectError("reset")
    reset.__cause__ = ConnectionResetError(errno.ECONNRESET, "Connection reset by peer")
    wire = Wire(monkeypatch, [reply(openai_tool_call()), close_gate_then(reset),
                              reply(openai_text("late reply")), reply(openai_text("late reply")),
                              reply(openai_text("late reply"))])
    p = OpenAIProvider("test-key", "m", "https://api.openai.com/v1")
    s = browser_session(p)
    try:
        result, events = drive(s)
    finally:
        net.forget_fallback_hosts()
    assert len(wire.sends) == 2, wire.sends
    assert_no_page_after_gate_closed(wire, s, result, events)


def test_generation_invalidated_during_evren_request_blocks_the_fallback(monkeypatch):
    # Kapı açık kalır; Desktop ilk istek sırasında bağlamı iptal eder (5B generation): fallback yapılmaz.
    write_permission(True)
    holder = {}

    def invalidate_then_503(request):
        holder["s"].invalidate_browser_context("session_closed")
        return reply({"error": {"message": "unavailable"}}, status=503)
    wire = Wire(monkeypatch, [reply(openai_tool_call()), invalidate_then_503, reply(openai_text("late reply"))])
    s = browser_session(evren(monkeypatch))
    holder["s"] = s
    result, events = drive(s)
    assert len(wire.sends) == 2 and result == "", wire.sends
    assert any(e["type"] == "done" and e.get("reason") == "browser_context_invalidated" for e in events)


def test_siwc_request_is_checked_after_async_preparation():
    # SIWC: token alımı gibi asenkron hazırlıktan sonra, gerçek gönderimden hemen önce kontrol.
    from mcptoai_agent.providers.siwc_provider import SIWCProvider
    sent = []
    client = httpx2.AsyncClient(transport=httpx2.MockTransport(lambda r: sent.append(r) or httpx2.Response(200)))

    async def go():
        with provider_request_guard(lambda: True):
            await SIWCProvider._request(client, "token", {"input": CANARY})
    with pytest.raises(ProviderRequestBlocked):
        asyncio.run(go())
    assert sent == []


def test_normal_chats_keep_sdk_retry_and_evren_fallback(monkeypatch):
    # Tarayıcı bağlamı yokken (kapı kapalı olsa bile) normal yeniden deneme ve fallback korunur.
    from mcptoai_agent.providers.openai_provider import OpenAIProvider
    from test_browser_context_5b import session as make_session
    write_permission(False)
    wire = Wire(monkeypatch, [reply({"error": {"message": "boom"}}, status=500), reply(openai_text("plain answer"))])
    s, _, _ = make_session([])
    s.provider = OpenAIProvider("test-key", "m", "https://api.openai.com/v1")
    write_permission(False)
    result, _ = drive(s)
    assert result == "plain answer" and len(wire.sends) == 2

    wire = Wire(monkeypatch, [reply({"error": {"message": "unavailable"}}, status=503), reply(openai_text("fallback answer"))])
    s, _, _ = make_session([])
    s.provider = evren(monkeypatch)
    write_permission(False)
    result, _ = drive(s)
    assert result == "fallback answer" and [x["model"] for x in wire.sends] == ["preferred", "fallback"]


def test_guard_scope_and_cause_chain():
    ensure_provider_request_allowed()  # kapsam dışında hiçbir şey yapmaz
    with provider_request_guard(lambda: False):
        ensure_provider_request_allowed()
    with provider_request_guard(lambda: True):
        with pytest.raises(ProviderRequestBlocked):
            ensure_provider_request_allowed()
    ensure_provider_request_allowed()
    try:
        try:
            raise ProviderRequestBlocked()
        except ProviderRequestBlocked as inner:
            raise RuntimeError("Connection error.") from inner
    except RuntimeError as wrapped:
        assert is_provider_request_blocked(wrapped)
    assert not is_provider_request_blocked(RuntimeError("other"))


class _Failing:
    """İlk istekte tarayıcı aracı ister; sayfa içeriği taşıyan istekte `on_page` çalışır (hata fırlatır)."""
    name, model = "fixture", "fixture"

    def __init__(self, on_page):
        self.on_page = on_page

    async def complete(self, system, messages, tools):
        from mcptoai_agent.providers.base import AssistantTurn, ToolCall
        if CANARY in json.dumps(messages, default=str):
            self.on_page()
        return AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})])


def _raise(exc):
    def go():
        raise exc
    return go


def _close_and_raise(exc):
    def go():
        write_permission(False)
        raise exc
    return go


def test_gate_closed_during_provider_exception_purges_browser_context():
    # F-D2-05 (Codex): sağlayıcı istek sırasında kapı kapanır ve normal bir hata fırlatır; tur hata ile
    # bitse de sayfa içeriği RAM'de kalmamalı. Hata çağırana değişmeden ulaşır.
    write_permission(True)
    s = browser_session(_Failing(_close_and_raise(RuntimeError("fixture provider failure"))))
    with pytest.raises(RuntimeError, match="fixture provider failure"):
        drive(s)
    assert s.browser_context.active is False
    assert CANARY not in json.dumps(s.history, default=str)


def test_gate_closed_during_cancelled_turn_purges_browser_context():
    # İptal (CancelledError) de bir tur çıkışıdır.
    write_permission(True)
    s = browser_session(_Failing(_close_and_raise(asyncio.CancelledError())))
    with pytest.raises(asyncio.CancelledError):
        drive(s)
    assert s.browser_context.active is False
    assert CANARY not in json.dumps(s.history, default=str)


def test_provider_exception_with_open_gate_keeps_existing_semantics():
    # Kapı açıkken hata ile biten tur bağlamı değiştirmez (mevcut 5B davranışı); aşırı temizlik yok.
    write_permission(True)
    s = browser_session(_Failing(_raise(RuntimeError("transient"))))
    with pytest.raises(RuntimeError, match="transient"):
        drive(s)
    assert s.browser_context.active is True


def test_provider_exception_in_normal_chat_is_unchanged():
    # Tarayıcısız sohbette (kapı kapalı) sağlayıcı hatası aynen yükselir; geçmiş korunur.
    from test_browser_context_5b import session as make_session
    from mcptoai_agent.providers.base import AssistantTurn

    class Boom:
        name, model = "fixture", "fixture"
        async def complete(self, system, messages, tools):
            raise RuntimeError("provider down")
    s, _, _ = make_session([])
    write_permission(False)
    s.provider = Boom()
    with pytest.raises(RuntimeError, match="provider down"):
        drive(s)
    assert s.browser_context.active is False
    assert any(m.get("role") == "user" for m in s.history)


def test_sdk_retries_are_disabled_when_the_guarded_http_client_cannot_be_built(monkeypatch):
    # Kapı kancalı istemci kurulamazsa SDK'nın kancasız yeniden denemeleri kapanır (fail-closed).
    from mcptoai_agent.providers import anthropic_provider, openai_provider
    for mod in (openai_provider, anthropic_provider):
        monkeypatch.setattr(mod, "resilient_http_client", lambda *a, **k: None)
    assert openai_provider.OpenAIProvider("k", "m", "https://api.openai.com/v1").client.max_retries == 0
    assert anthropic_provider.AnthropicProvider("k", "m").client.max_retries == 0
    monkeypatch.undo()
    assert openai_provider.OpenAIProvider("k", "m", "https://api.openai.com/v1").client.max_retries == 2
    assert anthropic_provider.AnthropicProvider("k", "m").client.max_retries == 2


def _browser_context_in_ram():
    """Gerçek run() ile sayfa içeriğini (canary) RAM'e alır; kapı açık."""
    from mcptoai_agent.providers.base import AssistantTurn, ToolCall
    from test_browser_context_5b import Script
    write_permission(True)
    s = browser_session(Script([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                                AssistantTurn(text="answer")]))
    drive(s)
    assert s.browser_context.active and CANARY in json.dumps(s.history, default=str)
    return s


def _capability(s, capability="replicate", approve_result=None):
    events, approvals = [], []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))

    async def approve(tool, args):
        approvals.append(tool)
        if approve_result is None:
            raise AssertionError("no approval while blocked")
        return approve_result
    return asyncio.run(s.run_capability(capability, "fixture image", approve, emit)), events, approvals


def test_run_capability_with_closed_gate_purges_browser_context_and_stays_blocked():
    # F-D2-06 (Codex): alternatif giriş noktası da kapı kapalıyken RAM'i temizler; temizlik, daha önce
    # engellenecek capability'nin dispatch edilmesine yol açmaz.
    s = _browser_context_in_ram()
    write_permission(False)
    result, events, approvals = _capability(s)
    assert result == "" and approvals == []
    assert [(e["type"], e.get("status")) for e in events] == [("tool_result", "blocked"), ("done", None)]
    assert s.browser_context.active is False
    assert CANARY not in json.dumps(s.history, default=str)


def test_run_capability_validation_error_with_closed_gate_purges_browser_context():
    # Doğrulama hatası (desteklenmeyen capability) da bir çıkış yoludur; hata aynen yükselir.
    s = _browser_context_in_ram()
    write_permission(False)
    with pytest.raises(ValueError, match="Unsupported capability"):
        _capability(s, capability="nope")
    assert s.browser_context.active is False
    assert CANARY not in json.dumps(s.history, default=str)


def test_run_capability_with_open_gate_keeps_the_5b_block_and_context():
    s = _browser_context_in_ram()
    result, events, approvals = _capability(s)
    assert result == "" and approvals == []
    assert [(e["type"], e.get("status")) for e in events] == [("tool_result", "blocked"), ("done", None)]
    assert s.browser_context.active is True, "no over-purge while the gate is open"


def test_run_capability_without_browser_context_is_unchanged():
    # Tarayıcı bağlamı yoksa (kapı kapalı olsa bile) capability normal yetkilendirme yoluna girer.
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([])
    write_permission(False)
    result, events, approvals = _capability(s, approve_result=False)
    assert approvals == ["generate_image"] and result == ""
    assert [e["type"] for e in events][:1] == ["tool_request"]
    assert events[-1]["type"] == "done"


@pytest.mark.parametrize("provider_kind", ["openai", "anthropic", "ollama"])
def test_browser_sdk_wire_schema(monkeypatch, provider_kind):
    from mcptoai_agent.browser_model_specs import browser_specs
    from mcptoai_agent.providers.openai_provider import OpenAIProvider
    from mcptoai_agent.providers.anthropic_provider import AnthropicProvider
    from jsonschema import Draft202012Validator
    captured = []
    def inspect_request(request):
        captured.append(json.loads(request.content))
        return reply(anthropic_text("ok") if provider_kind == "anthropic" else openai_text("ok"))
    wire = Wire(monkeypatch, [inspect_request])
    provider = (AnthropicProvider("test-key", "m") if provider_kind == "anthropic"
                else OpenAIProvider("test-key", "m", "http://127.0.0.1:11434/v1" if provider_kind == "ollama" else "https://api.openai.com/v1"))
    result = asyncio.run(provider.complete("system", [{"role":"user","content":"hello"}], browser_specs()))
    assert result.text == "ok" and len(captured) == 1
    declared = captured[0]["tools"]
    actual = ({t["name"]:t["input_schema"] for t in declared} if provider_kind == "anthropic"
              else {t["function"]["name"]:t["function"]["parameters"] for t in declared})
    assert actual == {t.name:t.input_schema for t in browser_specs()}
    for schema in actual.values():
        Draft202012Validator.check_schema(schema)
        assert schema["type"] == "object" and schema["additionalProperties"] is False


@pytest.mark.parametrize("provider_kind", ["openai", "anthropic", "evren"])
def test_reopened_permission_blocks_sdk_retry(monkeypatch, provider_kind):
    from mcptoai_agent.providers.openai_provider import OpenAIProvider
    from mcptoai_agent.providers.anthropic_provider import AnthropicProvider
    from test_browser_model_gate_5fd1 import reopen_permission
    write_permission(True)
    def reopen_then_error(request):
        reopen_permission()
        return reply({"type":"error","error":{"type":"api_error","message":"temporary"}}, status=503)
    is_anthropic = provider_kind == "anthropic"
    wire = Wire(monkeypatch, [
        reply(anthropic_tool_call() if is_anthropic else openai_tool_call()),
        reopen_then_error,
        reply(anthropic_text("late") if is_anthropic else openai_text("late")),
    ])
    provider = (AnthropicProvider("test-key","m") if is_anthropic else
                evren(monkeypatch) if provider_kind == "evren" else
                OpenAIProvider("test-key","m","https://api.openai.com/v1"))
    s = browser_session(provider)
    result, events = drive(s)
    assert len(wire.sends) == 2
    assert result == "" and not s.browser_context.active
    assert CANARY not in json.dumps(s.history, default=str)
    assert s.browser_model_tools_enabled()
