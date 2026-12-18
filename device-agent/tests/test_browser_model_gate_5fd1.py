"""S1-B gizlilik 5F-D1: model araç kaydı kapısı (browser_model_tools) kapalıyken modelin tarayıcı
aracı çağrısı onaydan ve yürütmeden ÖNCE reddedilir. Listede olmamak tek başına engel değildir
(5F-D keşfi: kayıtlı ama listelenmemiş araç çağrılabiliyordu)."""
import asyncio
import json
from dataclasses import replace
from pathlib import Path

from mcptoai_agent.agent import AgentSession
from mcptoai_agent.browser_authorization import BROWSER_TOOLS
from mcptoai_agent.browser_context import BROWSER_MODEL_TOOLS_DISABLED
from mcptoai_agent.config import settings
from mcptoai_agent.policy import Decision, ToolPolicy
from mcptoai_agent.providers.base import AssistantTurn, ToolCall
from test_browser_context_5b import HOOKS, Script, server, fixture_root_path

ARGS = {"session_id": "a" * 32, "revision": 1, "user_url_ref": "b" * 32, "confirmed": True,
        "_mcptoai_native_action": True, "tab_id": "c" * 32, "channel": "chrome"}


def write_permission(value):
    """Test-only writer for the native store, inside isolated HOME."""
    from mcptoai_agent.paths import config_dir
    from datetime import datetime, timezone
    import os
    root = config_dir()
    if os.name == 'nt':
        import win32file
        import win32con
        from mcptoai_agent.browser_windows_boundary import user_security_attributes, verify_user_acl
        root.mkdir(parents=True, exist_ok=True)
        root = root / 'browser-private'
        if not root.exists():
            win32file.CreateDirectory(str(root), user_security_attributes())
        assert verify_user_acl(root, directory=True)
    else:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = root / 'browser-model-permission.json'
    generation = json.loads(path.read_text(encoding='utf-8'))['generation'] + 1 if path.exists() else 1
    data = json.dumps({'enabled': value, 'generation': generation, 'updated_by': 'desktop',
                       'updated_at': datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z')}, separators=(',', ':'))
    if os.name == 'nt':
        if path.exists():
            assert verify_user_acl(path)
            path.unlink()
        handle = win32file.CreateFile(str(path), win32con.GENERIC_WRITE, 0,
                                     user_security_attributes(), win32con.CREATE_NEW, 0, None)
        try:
            win32file.WriteFile(handle, data.encode('utf-8'))
        finally:
            handle.Close()
        assert verify_user_acl(path)
    else:
        path.write_text(data, encoding='utf-8')
        path.chmod(0o600)


def gated_session(turns, permission=None, writes=None, user_settings=None):
    writes = [] if writes is None else writes
    if permission is not None:
        write_permission(permission)
    policy = ToolPolicy()
    for name in [*BROWSER_TOOLS, "list_dir"]:
        policy.rules[name] = Decision.AUTO
    root = fixture_root_path("t5fd1")
    cfg = replace(settings, allowed_roots=[root.resolve()], user_settings=dict(user_settings or {}))
    return AgentSession(cfg, Script(turns), server(writes), policy=policy), writes


def drive(s, approver_log):
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))

    async def approve(tool, args):
        approver_log.append(tool)
        return True
    result = asyncio.run(s.run("go", approve, emit))
    return result, events


def test_gate_closed_by_default_every_browser_tool_is_refused_before_approval_and_dispatch():
    for tool in sorted(BROWSER_TOOLS):
        dispatched, approvals = [], []
        HOOKS["during_snapshot"] = lambda: dispatched.append(1)
        s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", tool, dict(ARGS))]), AssistantTurn(text="normal answer")])
        assert s.browser_model_tools_enabled() is False
        result, events = drive(s, approvals)
        HOOKS.pop("during_snapshot", None)
        assert approvals == [], f"{tool}: no approval prompt"
        assert dispatched == [], f"{tool}: no dispatch"
        res = next(e for e in events if e["type"] == "tool_result")
        assert res["status"] == "blocked" and res["is_error"] is True, tool
        tool_entry = next(m for m in s.history if m.get("role") == "tool")
        assert tool_entry["content"] == BROWSER_MODEL_TOOLS_DISABLED and tool_entry["is_error"] is True
        assert result == "normal answer"
        assert s.browser_context.active is False and s.last_turn_ephemeral is False, \
            f"{tool}: a refused model call does not turn the reply into an ephemeral browser turn"
        finals = [e for e in events if e["type"] in {"text", "done"}]
        assert finals and not any(e.get("ephemeral") for e in finals)
        assert "a" * 32 not in json.dumps(events) and "b" * 32 not in json.dumps(events), "browser args never shown"


def test_only_a_literal_true_opens_the_gate():
    for value in ("true", 1, "1", "yes", {}, [], None, False):
        dispatched, approvals = [], []
        HOOKS["during_snapshot"] = lambda: dispatched.append(1)
        s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="x")],
                             permission=value)
        drive(s, approvals)
        HOOKS.pop("during_snapshot", None)
        assert s.browser_model_tools_enabled() is False and dispatched == [] and approvals == [], repr(value)


def test_positive_control_open_gate_reaches_the_local_adapter_only():
    # 5F-D2: kapı açıkken çağrı yalnızca Local Chat'in özel adapter'ına gider (FastMCP'ye değil).
    dispatched, approvals, fastmcp = [], [], []
    HOOKS["during_snapshot"] = lambda: fastmcp.append(1)

    async def adapter(tool, args, gate=None):
        dispatched.append((tool, dict(args)))
        return {"untrusted_web_content": True, "nodes": []}
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="x")],
                         permission=True)
    s._local_browser_invoke = adapter
    drive(s, approvals)
    HOOKS.pop("during_snapshot", None)
    assert dispatched == [("browser_snapshot", {"session_id": "s", "revision": 1})] and fastmcp == []
    assert approvals == [], "the single approval lives in the adapter (native), not in chat"
    assert s.browser_context.active is True


def test_open_gate_without_local_adapter_refuses_before_approval_and_stays_normal():
    # Relay/web, terminal ve chat-once oturumlarının adapter'ı yoktur.
    from mcptoai_agent.browser_context import BROWSER_UNAVAILABLE
    dispatched, approvals = [], []
    HOOKS["during_snapshot"] = lambda: dispatched.append(1)
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="normal")],
                         permission=True)
    result, events = drive(s, approvals)
    HOOKS.pop("during_snapshot", None)
    assert dispatched == [] and approvals == [] and result == "normal"
    assert next(m for m in s.history if m.get("role") == "tool")["content"] == BROWSER_UNAVAILABLE
    assert not any(e.get("persist") is False or e.get("ephemeral") is True for e in events)
    assert s.browser_context.active is False and s.last_turn_ephemeral is False


def test_explicit_deny_rule_refuses_before_the_adapter():
    called = []

    async def adapter(tool, args, gate=None):
        called.append(tool)
        return {}
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="x")],
                         permission=True)
    s.policy.rules["browser_snapshot"] = Decision.DENY
    s._local_browser_invoke = adapter
    _, events = drive(s, [])
    assert called == [] and next(e for e in events if e["type"] == "tool_result")["status"] in ("denied", "blocked")


def test_normal_registered_tools_are_unchanged_while_the_gate_is_closed():
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "list_dir", {"path": str(fixture_root_path("t5fd1"))})]), AssistantTurn(text="done")])
    result, events = drive(s, [])
    res = next(e for e in events if e["type"] == "tool_result")
    assert res["status"] == "completed" and result == "done"


def test_production_tool_server_registers_no_browser_tool():
    from fastmcp import Client
    from mcptoai_agent.tools import build_server

    async def names():
        async with Client(build_server(settings)) as client:
            return {t.name for t in await client.list_tools()}
    registered = asyncio.run(names())
    assert registered and not (registered & BROWSER_TOOLS), "browser tools must never be in the model-facing registry"


def test_settings_json_cannot_open_the_gate():
    # settings.json'a relay yolları da yazar (eski snapshot geri yazımı): kapı orada değildir.
    from mcptoai_agent.config import config_dir
    (config_dir()).mkdir(parents=True, exist_ok=True)
    (config_dir() / "settings.json").write_text(json.dumps({"browser_model_tools": True}))
    dispatched, approvals = [], []
    HOOKS["during_snapshot"] = lambda: dispatched.append(1)
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="x")],
                         user_settings={"browser_model_tools": True})
    drive(s, approvals)
    HOOKS.pop("during_snapshot", None)
    assert s.browser_model_tools_enabled() is False and dispatched == [] and approvals == []


def test_closing_the_gate_takes_effect_immediately():
    write_permission(True)
    s, _ = gated_session([AssistantTurn(text="x")])
    assert s.browser_model_tools_enabled() is True
    write_permission(False)
    assert s.browser_model_tools_enabled() is False, "the permission file is re-read on every call"


def test_blocked_browser_model_call_preserves_normal_chat_persistence():
    # F-D1-01: Desktop planTurn bir olay geçiciyse (persist===false || ephemeral===true) tüm turu
    # geçici sayar (chat-browser-persistence.js isEphemeralEvent). Engellenen çağrının hiçbir
    # olayı bu işareti taşımamalı; normal cevap kaydedilir.
    for tool in sorted(BROWSER_TOOLS):
        s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", tool, dict(ARGS))]), AssistantTurn(text="normal answer")])
        _, events = drive(s, [])
        assert events and not any(e.get("persist") is False or e.get("ephemeral") is True for e in events), \
            f"{tool}: blocked browser call must not suppress normal answer persistence"
        req = next(e for e in events if e["type"] == "tool_request")
        assert req["arguments"] == {}, "arguments are still hidden"


def test_no_generic_or_relay_writer_can_set_the_gate():
    root = Path(__file__).resolve().parents[2]
    main_js = (root / "desktop" / "src" / "main.js").read_text(encoding="utf-8")
    relay = (root / "device-agent" / "mcptoai_agent" / "relay_client.py").read_text(encoding="utf-8")
    assert "browser_model_tools" not in main_js, "no Desktop IPC writes the model registration gate"
    assert "browser_model_tools" not in relay, "no relay/web path writes the model registration gate"
    main_py = (root / "device-agent" / "mcptoai_agent" / "__main__.py").read_text(encoding="utf-8")
    assert "browser_model_tools" not in main_py, "no CLI command writes it either (opening needs owner approval)"


# --- F-D2-01: kapı her sınırda yeniden okunur ---------------------------------------------
def _revoking_session(revoke_on):
    calls, approvals = [], []
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="normal")],
                         permission=True)
    return s, calls, approvals


def test_browser_model_gate_revoked_before_dispatch_never_reaches_adapter():
    s, calls, approvals = _revoking_session(None)

    async def adapter(tool, args, gate=None):
        calls.append(tool)
        return {"text": "SYNTHETIC_CANARY"}
    s._local_browser_invoke = adapter
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))
        if e["type"] == "tool_request":
            write_permission(False)          # tur içindeki await sırasında kapı kapanır

    async def approve(tool, args):
        approvals.append(tool)
        return True
    result = asyncio.run(s.run("go", approve, emit))
    assert calls == [], "closed model gate must veto dispatch after awaited event delivery"
    assert approvals == [] and "SYNTHETIC_CANARY" not in json.dumps(s.history, default=str)
    assert next(m for m in s.history if m.get("role") == "tool")["content"] == BROWSER_MODEL_TOOLS_DISABLED
    assert result == "normal"


def test_gate_revoked_while_the_adapter_runs_discards_the_result():
    s, calls, _ = _revoking_session(None)

    async def adapter(tool, args, gate=None):
        calls.append(tool)
        write_permission(False)              # yetkilendirme/yürütme sırasında kapı kapanır
        assert gate is not None and gate() is False, "the adapter receives a live gate check"
        return {"text": "SYNTHETIC_CANARY"}
    s._local_browser_invoke = adapter
    asyncio.run(s.run("go", lambda *a: asyncio.sleep(0, True), lambda e: asyncio.sleep(0)))
    assert calls == ["browser_snapshot"]
    assert "SYNTHETIC_CANARY" not in json.dumps(s.history, default=str), "a result delivered after revocation never enters history"
    # Ret metni ya da (aynı turda kapı uygulandığında) temizlenmiş yer tutucu; içerik asla.
    from mcptoai_agent.browser_context import REMOVED_TOOL
    assert next(m for m in s.history if m.get("role") == "tool")["content"] in (BROWSER_MODEL_TOOLS_DISABLED, REMOVED_TOOL)


def test_gate_revoked_during_activity_completion_discards_browser_result(monkeypatch):
    # F-D2-02: adapter dönüşü ile history kaydı arasındaki son await (activity.mark) sırasında
    # kapı kapanırsa sonuç RAM'e girmez.
    import mcptoai_agent.activity_recorder as ar
    cls = next(c for c in vars(ar).values() if isinstance(c, type) and "mark" in vars(c))
    original = cls.mark

    async def wrapped(self, state, *a, **k):
        if state == "completed":
            write_permission(False)
        return await original(self, state, *a, **k)
    monkeypatch.setattr(cls, "mark", wrapped)
    s, _ = gated_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]), AssistantTurn(text="normal")],
                         permission=True)

    async def adapter(tool, args, gate=None):
        return {"text": "REVIEW_CANARY_AFTER_ADAPTER"}
    s._local_browser_invoke = adapter
    asyncio.run(s.run("go", lambda *a: asyncio.sleep(0, True), lambda e: asyncio.sleep(0)))
    assert not any("REVIEW_CANARY_AFTER_ADAPTER" in str(m.get("content")) for m in s.history), \
        "revoked browser result must not enter history after activity await"
    # Ret metni ya da (aynı turda kapı uygulandığında) temizlenmiş yer tutucu; içerik asla.
    from mcptoai_agent.browser_context import REMOVED_TOOL
    assert next(m for m in s.history if m.get("role") == "tool")["content"] in (BROWSER_MODEL_TOOLS_DISABLED, REMOVED_TOOL)


def test_closing_the_gate_purges_browser_content_already_in_ram_before_the_next_model_request():
    # Kapı açıkken RAM'e girmiş sayfa içeriği, kapı kapandıktan sonra modele gönderilmez.
    seen = []

    class Recording(Script):
        async def complete(self, system, messages, tools):
            seen.append(json.dumps(messages, default=lambda o: getattr(o, "__dict__", str(o))))
            return await super().complete(system, messages, tools)

    async def adapter(tool, args, gate=None):
        return {"text": "RAM_CANARY_ADMITTED_WHILE_OPEN"}
    write_permission(True)
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                            AssistantTurn(text="first answer"), AssistantTurn(text="second answer")])
    s.provider = Recording(list(s.provider.turns))
    s._local_browser_invoke = adapter

    async def go(text):
        events = []
        async def emit(e):
            events.append(json.loads(json.dumps(e, default=str)))
        return await s.run(text, lambda *a: asyncio.sleep(0, True), emit), events
    asyncio.run(go("read the page"))
    assert s.browser_context.active and "RAM_CANARY_ADMITTED_WHILE_OPEN" in json.dumps(s.history, default=str)
    write_permission(False)
    seen.clear()
    result, events = asyncio.run(go("next question"))
    assert seen and not any("RAM_CANARY_ADMITTED_WHILE_OPEN" in m for m in seen), "purged before the next model request"
    assert "RAM_CANARY_ADMITTED_WHILE_OPEN" not in json.dumps(s.history, default=str)
    assert s.browser_context.active is False and result == "second answer"
    assert not any(e.get("ephemeral") for e in events if e["type"] in ("text", "done")), "the next turn is a normal turn"


def test_gate_closed_mid_turn_purges_and_ends_the_turn_before_the_next_model_request():
    seen = []

    class Recording(Script):
        async def complete(self, system, messages, tools):
            seen.append(json.dumps(messages, default=lambda o: getattr(o, "__dict__", str(o))))
            return await super().complete(system, messages, tools)

    async def adapter(tool, args, gate=None):
        return {"text": "MID_TURN_CANARY"}
    write_permission(True)
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                            AssistantTurn(text="never")])
    s.provider = Recording(list(s.provider.turns))
    s._local_browser_invoke = adapter
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))
        if e["type"] == "tool_result":
            write_permission(False)          # sonuç RAM'e girdikten sonra, sonraki istekten önce
    result = asyncio.run(s.run("go", lambda *a: asyncio.sleep(0, True), emit))
    assert result == "" and len(seen) == 1, "no further model request carried the page"
    assert "MID_TURN_CANARY" not in json.dumps(s.history, default=str)
    assert any(e["type"] == "done" and e.get("reason") == "browser_context_invalidated" for e in events)


def _retry_session(on_page_request):
    """Tarayıcı sonucu taşıyan ilk sağlayıcı isteğinde `on_page_request(s)` çalışır; çağrılar kaydedilir."""
    calls = []
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                            AssistantTurn(text="late reply")])
    turns = list(s.provider.turns)

    class Provider(Script):
        async def complete(self, system, messages, tools):
            blob = json.dumps(messages, default=lambda o: getattr(o, "__dict__", str(o)))
            carries = "RETRY_CANARY" in blob
            calls.append((carries, blob))
            if carries and sum(1 for c, _ in calls if c) == 1:
                on_page_request(s)
            return await super().complete(system, messages, tools)
    s.provider = Provider(turns)

    async def adapter(tool, args, gate=None):
        return {"text": "RETRY_CANARY"}
    s._local_browser_invoke = adapter
    return s, calls


def _run(s):
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))
    result = asyncio.run(s.run("read", lambda *a: asyncio.sleep(0, True), emit))
    return result, events


def test_context_retry_never_resends_browser_content_after_the_gate_closed():
    # F-D2-03: ilk istek sırasında kapı kapanır ve sağlayıcı context-limit hatası verir; otomatik retry
    # kapalı kapıyla sayfa içeriğini yeniden göndermemeli.
    write_permission(True)

    def close_and_overflow(s):
        write_permission(False)
        raise RuntimeError("maximum context length exceeded")
    s, calls = _retry_session(close_and_overflow)
    result, events = _run(s)
    assert [c for c, _ in calls].count(True) == 1, "retry sent browser content after gate closed"
    assert len(calls) == 2 and result == ""
    assert s.browser_context.active is False
    assert "RETRY_CANARY" not in json.dumps(s.history, default=str)
    assert not any(e["type"] == "text" and "late reply" in (e.get("text") or "") for e in events)
    assert any(e["type"] == "done" and e.get("reason") == "browser_context_invalidated" for e in events)


def test_context_retry_never_resends_browser_content_after_the_context_was_invalidated():
    # Kapı açık kalır, ama ilk istek sırasında Desktop bağlamı iptal eder (5B generation): retry yapılmaz.
    write_permission(True)

    def invalidate_and_overflow(s):
        s.invalidate_browser_context("session_closed")
        raise RuntimeError("maximum context length exceeded")
    s, calls = _retry_session(invalidate_and_overflow)
    result, events = _run(s)
    assert [c for c, _ in calls].count(True) == 1 and len(calls) == 2 and result == ""
    assert any(e["type"] == "done" and e.get("reason") == "browser_context_invalidated" for e in events)


def test_gate_closed_while_the_provider_answers_discards_the_late_reply():
    # Kapı istek sürerken kapanır (hata yok): sayfadan türetilmiş geç cevap teslim edilmez, bağlam temizlenir.
    write_permission(True)
    s, calls = _retry_session(lambda s: write_permission(False))
    result, events = _run(s)
    assert result == "" and s.browser_context.active is False
    assert "RETRY_CANARY" not in json.dumps(s.history, default=str)
    assert not any(e["type"] == "text" and "late reply" in (e.get("text") or "") for e in events)


def test_context_retry_still_works_for_chats_without_browser_context():
    # Tarayıcı bağlamı olmayan sohbetlerde normal context overflow retry korunur (kapı kapalı olsa bile).
    write_permission(False)
    from mcptoai_agent.context_budget import complete_with_context_retry
    seen = []

    class Overflowing:
        name, model = "fake", "fake"
        async def complete(self, system, messages, tools):
            seen.append(len(messages))
            if len(seen) == 1:
                raise RuntimeError("maximum context length exceeded")
            return AssistantTurn(text="ok")
    checks = []
    turn, truncated = asyncio.run(complete_with_context_retry(
        Overflowing(), "system", [{"role": "user", "content": "hello"}], [],
        before_request=lambda: checks.append(1) or False))
    assert turn.text == "ok" and truncated is True and len(seen) == 2
    assert len(checks) == 2, "the check runs before the first request and before the retry"
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([AssistantTurn(text="plain answer")])
    assert asyncio.run(s.run("hi", lambda *a: asyncio.sleep(0, True), lambda e: asyncio.sleep(0))) == "plain answer"


def reopen_permission():
    write_permission(False)
    write_permission(True)


def test_reopened_permission_cannot_dispatch_old_turn():
    s, calls, _ = _revoking_session(None)
    async def adapter(tool, args, gate=None):
        calls.append(tool)
        return {"text": "STALE_CANARY"}
    s._local_browser_invoke = adapter
    async def emit(e):
        if e["type"] == "tool_request":
            reopen_permission()
    asyncio.run(s.run("go", lambda *a: asyncio.sleep(0, True), emit))
    assert calls == []
    assert s.browser_model_tools_enabled()


def test_reopened_permission_discards_inflight_adapter_result():
    s, calls, _ = _revoking_session(None)
    async def adapter(tool, args, gate=None):
        calls.append(tool)
        reopen_permission()
        assert not gate()
        return {"text": "STALE_CANARY"}
    s._local_browser_invoke = adapter
    _run(s)
    assert calls == ["browser_snapshot"]
    assert "STALE_CANARY" not in json.dumps(s.history, default=str)
    assert not s.browser_context.active


def test_reopened_permission_purges_previous_ram_context():
    from test_browser_context_5b import session as make_session
    s, _, _ = make_session([AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})]),
                            AssistantTurn(text="first"), AssistantTurn(text="second")])
    async def adapter(tool, args, gate=None):
        return {"text": "OLD_EPOCH_CANARY"}
    s._local_browser_invoke = adapter
    _run(s)
    assert s.browser_context.active
    assert "OLD_EPOCH_CANARY" in json.dumps(s.history, default=str)
    reopen_permission()
    result, events = _run(s)
    assert result == "second"
    assert not s.browser_context.active
    assert "OLD_EPOCH_CANARY" not in json.dumps(s.history, default=str)
    assert "OLD_EPOCH_CANARY" not in s.provider.seen[-1]


def test_reopened_permission_blocks_context_retry():
    def reopen_and_overflow(s):
        reopen_permission()
        raise RuntimeError("maximum context length exceeded")
    s, calls = _retry_session(reopen_and_overflow)
    result, events = _run(s)
    assert len(calls) == 2 and sum(c for c, _ in calls) == 1
    assert result == "" and not s.browser_context.active
    assert "RETRY_CANARY" not in json.dumps(s.history, default=str)


def test_reopened_permission_discards_late_provider_reply():
    s, calls = _retry_session(lambda s: reopen_permission())
    result, events = _run(s)
    assert result == "" and not s.browser_context.active
    assert "RETRY_CANARY" not in json.dumps(s.history, default=str)
    assert not any(e["type"] == "text" and "late reply" in e.get("text", "") for e in events)
