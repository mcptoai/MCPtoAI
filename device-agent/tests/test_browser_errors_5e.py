"""S1-B gizlilik 5E: tarayıcı kaynaklı turda hata olayı ve log güvenliği. Her test yasak
kanalda canary YOKLUĞUNU ve tarayıcısız turda mevcut davranışın korunduğunu (pozitif) kanıtlar."""
import asyncio
import json
import logging
import uuid

from mcptoai_core.documents import DocumentError
from mcptoai_agent.agent import AgentSession
from mcptoai_agent.browser_errors import BROWSER_ERROR_CODE, log_exception, safe_error_event, safe_frames
from mcptoai_agent.config import Settings
from mcptoai_agent.reliability import MessageReceiptStore
from mcptoai_agent.relay_client import RelayClient

CANARY = "CANARY_PAGE_TEXT_IN_EXCEPTION"


class S:
    def __init__(self, active=False, eph=False):
        from mcptoai_agent.browser_context import BrowserContextGuard
        self.browser_context = BrowserContextGuard()
        self.browser_context.active = active
        self.last_turn_ephemeral = eph


def test_safe_error_event_only_replaces_in_browser_context():
    normal = {"type": "error", "message": "ValueError: " + CANARY}
    assert safe_error_event(S(), normal) is normal
    for s in (S(active=True), S(eph=True)):
        ev = safe_error_event(s, normal)
        assert ev["code"] == BROWSER_ERROR_CODE and ev["ephemeral"] is True and ev["persist"] is False
        assert CANARY not in json.dumps(ev)


def _raise():
    try:
        raise RuntimeError(CANARY)
    except RuntimeError as exc:
        return exc


def test_log_exception_withholds_message_and_locals_in_browser_context(caplog):
    lg = logging.getLogger("t5e")
    exc = _raise()
    with caplog.at_level(logging.ERROR, logger="t5e"):
        log_exception(lg, "Agent session failed", exc, S(active=True))
    assert CANARY not in caplog.text and "RuntimeError" in caplog.text and "_raise" in caplog.text
    assert "browser context" in caplog.text
    caplog.clear()
    with caplog.at_level(logging.ERROR, logger="t5e"):
        try:
            raise RuntimeError(CANARY)
        except RuntimeError as e:
            log_exception(lg, "Agent session failed", e, S())
    assert CANARY in caplog.text, "positive: non-browser sessions keep full diagnostics"
    assert CANARY not in safe_frames(exc)


def relay(tmp_path, monkeypatch, behaviour):
    client = RelayClient(Settings(provider="ollama", model="test"), receipt_store=MessageReceiptStore(tmp_path / "r.json"))
    events = []

    async def send(sid, e, turn_id=None):
        events.append(json.loads(json.dumps(e, default=str)))
    client._send_event = send

    async def run(self, text, approver, emit, **kwargs):
        await behaviour(self, emit)
    monkeypatch.setattr(AgentSession, "run", run)
    client.ws = object()
    sid, turn = str(uuid.uuid4()), str(uuid.uuid4())
    asyncio.run(client._run_message({"type": "message", "session_id": sid, "message_id": turn, "message": "hi"}))
    return events


def test_relay_browser_turn_failure_emits_generic_ephemeral_error_and_clean_log(tmp_path, monkeypatch, caplog):
    async def browser_fail(self, emit):
        self.browser_context.taint(); self.last_turn_ephemeral = True
        raise RuntimeError(CANARY)
    with caplog.at_level(logging.DEBUG):
        events = relay(tmp_path, monkeypatch, browser_fail)
    errors = [e for e in events if e.get("type") == "error"]
    assert errors and all(e.get("code") == BROWSER_ERROR_CODE and e.get("ephemeral") is True for e in errors)
    assert CANARY not in json.dumps(events) and CANARY not in caplog.text
    assert "RuntimeError" in caplog.text


def test_relay_browser_turn_document_error_is_generic(tmp_path, monkeypatch, caplog):
    async def doc_fail(self, emit):
        self.browser_context.taint(); self.last_turn_ephemeral = True
        raise DocumentError("invalid_attachments", CANARY)
    with caplog.at_level(logging.DEBUG):
        events = relay(tmp_path, monkeypatch, doc_fail)
    assert CANARY not in json.dumps(events) and CANARY not in caplog.text
    assert any(e.get("code") == BROWSER_ERROR_CODE for e in events)


def test_relay_non_browser_failure_keeps_existing_behaviour(tmp_path, monkeypatch, caplog):
    async def plain_fail(self, emit):
        raise RuntimeError(CANARY)
    with caplog.at_level(logging.DEBUG):
        events = relay(tmp_path, monkeypatch, plain_fail)
    errors = [e for e in events if e.get("type") == "error"]
    assert errors and all(e.get("code") != BROWSER_ERROR_CODE and "ephemeral" not in e for e in errors)
    assert CANARY in caplog.text, "positive: full traceback kept outside the browser context"


# --- 5E inceleme bulguları E01/E02: gerçek AgentSession.run ile ---
def _real_session(turns):
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session(turns)
    return s


def _drive(s, text="go"):
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))

    async def approve(tool, args):
        return True
    error = None
    try:
        asyncio.run(s.run(text, approve, emit))
    except Exception as exc:  # gerçek turun dışarı fırlattığı istisna
        error = exc
    return events, error


def test_skill_summary_failure_log_withholds_message_while_browser_context_active(monkeypatch, caplog):
    from test_browser_context_5b import snap
    from mcptoai_agent import skills as skill_store
    from mcptoai_agent.providers.base import AssistantTurn
    s = _real_session([snap(), AssistantTurn(text="first"), AssistantTurn(text="second")])
    _drive(s)
    assert s.browser_context.active is True

    def boom():
        raise RuntimeError("CANARY_SKILL_SUMMARY_EXCEPTION")
    monkeypatch.setattr(skill_store, "prompt_summary", boom)
    with caplog.at_level(logging.DEBUG):
        events, error = _drive(s, "again")
    assert error is None and any(e.get("type") == "done" for e in events), "the turn still completes"
    assert "Skill özeti alınamadı" in caplog.text and "RuntimeError" in caplog.text
    assert "CANARY_SKILL_SUMMARY_EXCEPTION" not in caplog.text
    # Pozitif kontrol: tarayıcısız oturumda tam tanı korunur.
    plain = _real_session([AssistantTurn(text="plain")])
    caplog.clear()
    with caplog.at_level(logging.DEBUG):
        _drive(plain)
    assert "CANARY_SKILL_SUMMARY_EXCEPTION" in caplog.text


def test_first_browser_dispatch_failure_is_sensitive(monkeypatch, caplog):
    from test_browser_context_5b import snap
    import mcptoai_agent.agent as agent_mod
    from mcptoai_agent.providers.base import AssistantTurn
    # 5F-D2: tarayıcı çağrısı özel adapter'a gider; ilk dispatch'te adapter istisna fırlatır.
    async def failing(tool, args, gate=None):
        raise RuntimeError("CANARY_FIRST_BROWSER_EXCEPTION")
    s = _real_session([snap(), AssistantTurn(text="never")])
    s._local_browser_invoke = failing
    assert s.browser_context.active is False and s.last_turn_ephemeral is False
    events, error = _drive(s)
    assert isinstance(error, RuntimeError), "dispatch failure reaches the turn boundary"
    ev = safe_error_event(s, {"type": "error", "message": f"{type(error).__name__}: {error}"})
    assert ev["code"] == BROWSER_ERROR_CODE and ev["ephemeral"] is True and ev["persist"] is False
    lg = logging.getLogger("t5e.dispatch")
    with caplog.at_level(logging.DEBUG):
        log_exception(lg, "Agent session failed", error, s)
    assert "CANARY_FIRST_BROWSER_EXCEPTION" not in caplog.text and "CANARY" not in json.dumps(events + [ev])


def test_relay_session_has_no_browser_path_and_refuses_before_approval(tmp_path, monkeypatch, caplog):
    # 5F-D2: tarayıcının ilk kanalı yalnızca Desktop Local Chat'tir. Kapı açık olsa bile relay
    # oturumunun adapter'ı yoktur: çağrı onaydan önce reddedilir, tarayıcıya hiçbir şey ulaşmaz,
    # tur tarayıcı kaynaklı sayılmaz ve normal cevap geçici olmaz.
    import mcptoai_agent.relay_client as relay_mod
    from test_browser_context_5b import snap, server, Script
    from mcptoai_agent.browser_context import BROWSER_UNAVAILABLE
    from mcptoai_agent.providers.base import AssistantTurn
    monkeypatch.setattr(relay_mod, "make_provider", lambda *a, **k: Script([snap(), AssistantTurn(text="relay answer")]))
    monkeypatch.setattr(relay_mod, "build_server", lambda *a, **k: server([]))
    monkeypatch.setattr(relay_mod, "load_rules", lambda: {"browser_snapshot": "auto"})
    from test_browser_model_gate_5fd1 import write_permission
    write_permission(True)
    client = RelayClient(Settings(provider="ollama", model="test"), receipt_store=MessageReceiptStore(tmp_path / "r.json"))
    events = []

    async def send(sid, e, turn_id=None):
        events.append(json.loads(json.dumps(e, default=str)))
    client._send_event = send
    client.ws = object()
    with caplog.at_level(logging.DEBUG):
        asyncio.run(client._run_message({"type": "message", "session_id": str(uuid.uuid4()), "message_id": str(uuid.uuid4()), "message": "hi"}))
    assert not [e for e in events if e.get("type") in ("approval_required", "error")]
    res = next(e for e in events if e.get("type") == "tool_result")
    assert res["status"] == "blocked" and res["is_error"] is True
    assert not any(e.get("ephemeral") is True or e.get("persist") is False for e in events), "nothing reached the browser"
    session = next(iter(client.sessions.values()))
    assert any(m.get("role") == "tool" and m.get("content") == BROWSER_UNAVAILABLE for m in session.history)
    assert any(e.get("type") == "text" and e.get("text") == "relay answer" for e in events)

def test_cancel_and_budget_events_are_ephemeral_in_browser_turn():
    from mcptoai_agent.browser_errors import ephemeral_if_sensitive
    ev = {"type": "cancelled", "status": "cancelled"}
    assert ephemeral_if_sensitive(S(), ev) is ev
    out = ephemeral_if_sensitive(S(eph=True), ev)
    assert out["ephemeral"] is True and out["persist"] is False and out["type"] == "cancelled"


def test_relay_context_budget_error_in_browser_turn_is_ephemeral(tmp_path, monkeypatch):
    from mcptoai_agent.context_errors import ContextBudgetError

    async def budget(self, emit):
        self.browser_context.taint(); self.last_turn_ephemeral = True
        raise ContextBudgetError.__new__(ContextBudgetError)
    events = relay(tmp_path, monkeypatch, budget)
    err = next(e for e in events if e.get("type") == "error")
    assert err["code"] == "context_budget_exceeded" and err.get("ephemeral") is True and err.get("persist") is False


def test_relay_outer_turn_failure_for_browser_session_is_clean(tmp_path, monkeypatch, caplog):
    client = RelayClient(Settings(provider="ollama", model="test"), receipt_store=MessageReceiptStore(tmp_path / "r.json"))
    events = []

    async def send(sid, e, turn_id=None):
        events.append(json.loads(json.dumps(e, default=str)))
    client._send_event = send
    sid = str(uuid.uuid4())
    tainted = S(eph=True); tainted.activity_session_id = sid
    client.sessions[f"{sid}:ollama:test:fp"] = tainted

    async def inner(msg):
        raise RuntimeError(CANARY)
    client._run_message_inner = inner
    with caplog.at_level(logging.DEBUG):
        asyncio.run(client._run_message({"type": "message", "session_id": sid, "message_id": str(uuid.uuid4()), "message": "hi"}))
    err = next(e for e in events if e.get("type") == "error")
    assert err.get("ephemeral") is True and err.get("persist") is False
    assert CANARY not in caplog.text and CANARY not in json.dumps(events) and "RuntimeError" in caplog.text
    # Pozitif kontrol: başka sohbetin tarayıcı oturumu bu sohbeti etkilemez.
    other = str(uuid.uuid4()); events.clear(); caplog.clear()
    with caplog.at_level(logging.DEBUG):
        asyncio.run(client._run_message({"type": "message", "session_id": other, "message_id": str(uuid.uuid4()), "message": "hi"}))
    assert CANARY in caplog.text and "ephemeral" not in next(e for e in events if e.get("type") == "error")


def test_outer_sid_prefix_collision_does_not_cross_conversations(tmp_path, caplog):
    # E05: "review" sohbeti, "review:other" sohbetinin tarayıcı oturumundan etkilenmez.
    client = RelayClient(Settings(provider="ollama", model="test"), receipt_store=MessageReceiptStore(tmp_path / "r.json"))
    events = []

    async def send(sid, e, turn_id=None):
        events.append(json.loads(json.dumps(e, default=str)))
    client._send_event = send
    other = S(eph=True); other.activity_session_id = "review:other"
    client.sessions["review:other:ollama:test:fp"] = other

    async def inner(msg):
        raise RuntimeError(CANARY)
    client._run_message_inner = inner
    with caplog.at_level(logging.DEBUG):
        asyncio.run(client._run_message({"type": "message", "session_id": "review", "message_id": str(uuid.uuid4()), "message": "hi"}))
    err = next(e for e in events if e.get("type") == "error")
    assert "ephemeral" not in err, "another conversation must not taint this conversation"
    assert CANARY in caplog.text, "normal diagnostics are kept"
    # Pozitif kontrol: "review:other" sohbetinin kendisi korunur.
    events.clear(); caplog.clear()
    with caplog.at_level(logging.DEBUG):
        asyncio.run(client._run_message({"type": "message", "session_id": "review:other", "message_id": str(uuid.uuid4()), "message": "hi"}))
    err = next(e for e in events if e.get("type") == "error")
    assert err.get("ephemeral") is True and CANARY not in caplog.text
