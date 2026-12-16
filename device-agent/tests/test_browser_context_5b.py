"""S1-B gizlilik 5B: tarayıcı kaynaklı geçici bağlam. Model kaydı yok; sahte araç sunucusu."""
import asyncio
import json
from dataclasses import replace
from pathlib import Path

from fastmcp import FastMCP

from mcptoai_agent.agent import AgentSession
from mcptoai_agent.browser_context import EXPORT_BLOCKED, MARK
from mcptoai_agent.config import settings
from mcptoai_agent.policy import Decision, ToolPolicy
from mcptoai_agent.providers.base import AssistantTurn, Provider, ToolCall

PAGE = "CANARY_PAGE_TEXT Account holder CANARY_FORM_VALUE"
REF = "a" * 32


HOOKS = {}


def fixture_root_path(name="t5b"):
    import os
    from mcptoai_agent.sensitive_paths import check_path
    # HOME is the per-test synthetic home set by isolated_vault, even on Windows.
    root = Path(os.environ["HOME"]).parent / "browser-test-roots" / name
    check_path(root, write=True)
    root.mkdir(parents=True, exist_ok=True)
    return root


def server(writes):
    s = FastMCP("t5b")

    @s.tool
    def browser_snapshot(session_id: str, revision: int) -> str:
        if HOOKS.get("during_snapshot"):
            HOOKS.pop("during_snapshot")()
        return json.dumps({"untrusted_web_content": True, "nodes": [{"role": "text", "text": PAGE}]})

    @s.tool
    def list_dir(path: str) -> str:
        return "a.txt"

    @s.tool
    def run_skill_script(skill: str, script: str) -> str:
        writes.append("skill:" + skill)
        return "ran"

    @s.tool
    def browser_navigate(session_id: str, revision: int, user_url_ref: str) -> str:
        return json.dumps({"ok": True, "origin": "https://example.com"})

    @s.tool
    def write_file(path: str, content: str) -> str:
        writes.append(content)
        return "written"

    return s


class Script(Provider):
    name = "fake"

    def __init__(self, turns):
        super().__init__("x", "fake")
        self.turns = list(turns)
        self.seen = []

    async def complete(self, system, messages, tools):
        self.seen.append(json.dumps(messages, default=lambda o: getattr(o, "__dict__", str(o))))
        nxt = self.turns.pop(0)
        return nxt() if callable(nxt) else nxt


async def fake_desktop_browser(tool, args, gate=None):
    if tool == "browser_snapshot":
        if HOOKS.get("during_snapshot"):
            HOOKS.pop("during_snapshot")()
        return {"untrusted_web_content": True, "nodes": [{"role": "text", "text": PAGE}]}
    if tool == "browser_navigate":
        return {"ok": True, "origin": "https://example.com"}
    return {"ok": True}


def session(turns, writes=None, rules=None):
    writes = [] if writes is None else writes
    policy = ToolPolicy()
    for name, d in (rules or {"browser_snapshot": Decision.AUTO, "browser_navigate": Decision.AUTO, "write_file": Decision.AUTO,
                              "list_dir": Decision.AUTO, "run_skill_script": Decision.AUTO}).items():
        policy.rules[name] = d
    root = fixture_root_path()
    # 5F-D1: gizlilik senaryoları modelin tarayıcı çağrısıyla kurulur; bu yüzden model araç
    # kaydı kapısı native izin deposunun test yazıcısıyla (izole HOME)
    # açılır. Kapalı durum test_browser_model_gate_5fd1.py'de sınanır.
    from test_browser_model_gate_5fd1 import write_permission
    write_permission(True)
    s = AgentSession(replace(settings, allowed_roots=[root.resolve()]), Script(turns), server(writes), policy=policy)
    # 5F-D2: tarayıcı çağrıları FastMCP'ye değil, Local Chat'in özel adapter'ına gider. Üretimde
    # __main__ bu noktaya gerçek JSONL adapter'ını bağlar; burada aynı sayfa içeriğini dönen sahte
    # Desktop tarafı bağlanır (aynı HOOKS kancalarıyla).
    s._local_browser_invoke = fake_desktop_browser
    summaries = []

    async def fake_after_turn(*a, **k):
        summaries.append(a[2] if len(a) > 2 else k.get("history"))
        return False
    s.context_summarizer.after_turn = fake_after_turn
    return s, summaries, writes


def run(s, text="go", approver=None):
    events, approvals = [], []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))

    async def approve(tool, args):
        approvals.append((tool, dict(args)))
        return True
    result = asyncio.run(s.run(text, approver or approve, emit))
    asyncio.run(asyncio.sleep(0))
    return result, events, approvals


def snap(i="1"):
    return AssistantTurn(tool_calls=[ToolCall(i, "browser_snapshot", {"session_id": "s", "revision": 1})])


def non_final(events):
    return [e for e in events if e.get("type") not in {"text", "done"}]


def test_browser_result_stays_in_ram_events_are_metadata_only():
    s, summaries, _ = session([snap(), AssistantTurn(text="The page says " + PAGE)])
    result, events, _ = run(s)
    assert "CANARY_PAGE_TEXT" in result
    assert "CANARY" not in json.dumps(non_final(events))
    req = next(e for e in events if e["type"] == "tool_request")
    res = next(e for e in events if e["type"] == "tool_result")
    assert req["arguments"] == {} and res["preview"] == ""
    final = [e for e in events if e["type"] in {"text", "done"}]
    assert final and all(e.get("ephemeral") is True and e.get("persist") is False for e in final)
    assert s.last_turn_ephemeral is True and s.browser_context.active is True
    tool_entry = next(m for m in s.history if m.get("role") == "tool")
    assert tool_entry.get(MARK) is True and "CANARY_PAGE_TEXT" in tool_entry["content"]
    assert s.history[-1].get(MARK) is True
    assert summaries == [], "summarizer must not run while browser context is active"
    assert "CANARY" not in json.dumps(s.audit)


def test_browser_args_never_reach_approval_or_events():
    nav = AssistantTurn(tool_calls=[ToolCall("1", "browser_navigate", {"session_id": "s", "revision": 1, "user_url_ref": REF})])
    s, _, _ = session([nav, AssistantTurn(text="done")], rules={"browser_navigate": Decision.CONFIRM})
    _, events, approvals = run(s)
    # 5F-D2 (sahip kararı 2): tarayıcı için tek onay adapter'daki native onaydır; sohbet katmanı
    # hiç onay istemez. Argümanlar onaya hiç ulaşmaz (önceki {} gizlemesinden daha güçlü).
    assert approvals == []
    assert REF not in json.dumps(events) and REF not in json.dumps(s.audit)


def test_export_to_other_tools_is_blocked_without_prompt_or_dispatch():
    exfil = AssistantTurn(tool_calls=[ToolCall("2", "write_file", {"path": str(fixture_root_path() / 'out.txt'), "content": PAGE})])
    s, _, writes = session([snap(), exfil, AssistantTurn(text="ok")], rules={"browser_snapshot": Decision.AUTO, "write_file": Decision.CONFIRM})
    _, events, approvals = run(s)
    assert writes == [] and approvals == []
    blocked = [m for m in s.history if m.get("role") == "tool" and m.get("name") == "write_file"]
    assert blocked and blocked[0]["content"] == EXPORT_BLOCKED and blocked[0]["is_error"] is True
    assert "CANARY" not in json.dumps(non_final(events))
    wr = next(e for e in events if e["type"] == "tool_request" and e["name"] == "write_file")
    assert wr["arguments"] == {}


def test_same_batch_browser_then_other_tool_is_blocked():
    batch = AssistantTurn(tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1}),
                                      ToolCall("2", "write_file", {"path": str(fixture_root_path() / 'x.txt'), "content": "x"})])
    s, _, writes = session([batch, AssistantTurn(text="ok")])
    run(s)
    assert writes == []


def test_multi_turn_context_kept_in_ram_and_replies_stay_ephemeral():
    s, summaries, _ = session([snap(), AssistantTurn(text="first"), AssistantTurn(text="second " + PAGE)])
    run(s)
    _, events2, _ = run(s, "and then?")
    assert "CANARY_PAGE_TEXT" in s.provider.seen[-1], "second turn still sees the RAM browser context"
    assert all(e.get("ephemeral") is True for e in events2 if e["type"] in {"text", "done"})
    assert summaries == []


def test_invalidation_scrubs_context_and_restores_normal_behaviour():
    s, summaries, writes = session([snap(), AssistantTurn(text="echo " + PAGE),
                                    AssistantTurn(tool_calls=[ToolCall("3", "write_file", {"path": str(fixture_root_path() / 'y.txt'), "content": "fine"})]),
                                    AssistantTurn(text="normal")])
    run(s)
    cleared = s.invalidate_browser_context("takeover")
    assert cleared >= 2 and s.browser_context.active is False
    dump = json.dumps(s.history, default=lambda o: getattr(o, "__dict__", str(o)))
    assert "CANARY" not in dump
    for m in s.history:
        for c in m.get("tool_calls") or []:
            if c.name.startswith("browser_"):
                assert c.arguments == {}
    assert len(s.history) >= 4, "entries are scrubbed in place, not removed"
    _, events, _ = run(s, "write it")
    assert writes == ["fine"], "other tools work again after invalidation"
    assert all("ephemeral" not in e for e in events)
    assert summaries and "CANARY" not in json.dumps(summaries[-1], default=str)
    assert "CANARY" not in s.provider.seen[-1]


def test_no_browser_use_keeps_existing_behaviour():
    s, summaries, writes = session([AssistantTurn(tool_calls=[ToolCall("1", "write_file", {"path": str(fixture_root_path() / 'z.txt'), "content": "plain"})]),
                                    AssistantTurn(text="done")])
    _, events, _ = run(s)
    assert writes == ["plain"] and summaries
    req = next(e for e in events if e["type"] == "tool_request")
    assert req["arguments"]["content"] == "plain"
    assert all("ephemeral" not in e for e in events) and s.last_turn_ephemeral is False


def test_unknown_invalidation_reason_is_normalised_and_still_clears():
    s, _, _ = session([snap(), AssistantTurn(text=PAGE)])
    run(s)
    assert s.invalidate_browser_context("CANARY_REASON https://x") >= 1
    assert "CANARY" not in json.dumps(s.history, default=lambda o: getattr(o, "__dict__", str(o)))


def dump(x):
    return json.dumps(x, default=lambda o: getattr(o, "__dict__", str(o)))


# --- Codex 5B bulguları ---
def test_invalidation_clears_other_tool_args_in_marked_entries():
    exfil = AssistantTurn(tool_calls=[ToolCall("2", "write_file", {"path": str(fixture_root_path() / 'o.txt'), "content": PAGE})])
    s, _, writes = session([snap(), exfil, AssistantTurn(text="ok")])
    run(s)
    assert "CANARY" in dump(s.history)
    s.invalidate_browser_context("takeover")
    assert "CANARY" not in dump(s.history) and writes == []
    for m in s.history:
        if m.get("_browser"):
            assert set(m) <= {"role", "content", "tool_calls", "tool_call_id", "name", "is_error", "_browser"}


def test_skill_name_and_unknown_tool_name_never_reach_events_or_audit():
    calls = AssistantTurn(tool_calls=[ToolCall("2", "run_skill_script", {"skill": "CANARY_SKILL", "script": "x"}),
                                      ToolCall("3", "CANARY_TOOL_NAME", {"q": PAGE})])
    s, _, writes = session([snap(), calls, AssistantTurn(text="ok")])
    _, events, approvals = run(s)
    assert writes == [] and approvals == []
    blob = dump(non_final(events)) + dump(s.audit)
    assert "CANARY" not in blob
    names = [e["name"] for e in events if e["type"] == "tool_request"]
    assert "unknown_tool" in names and all(e.get("skill") is None for e in events if e["type"] == "tool_request")


def test_remote_mcp_tool_is_blocked_without_prompt_or_dispatch():
    from mcptoai_agent.providers.base import ToolSpec
    called = []

    async def remote(name, args):
        called.append((name, args))
        return "remote ok", False
    turns = [snap(), AssistantTurn(tool_calls=[ToolCall("2", "mcp__srv__send", {"body": PAGE})]), AssistantTurn(text="ok")]
    s, _, _ = session(turns, rules={"browser_snapshot": Decision.AUTO, "mcp__srv__send": Decision.CONFIRM})
    s.remote_tools = [ToolSpec("mcp__srv__send", "send", {"type": "object"})]
    s.remote_caller = remote
    _, events, approvals = run(s)
    assert called == [] and approvals == []
    assert "CANARY" not in dump(non_final(events))


def test_run_capability_is_blocked_while_context_active():
    s, _, _ = session([snap(), AssistantTurn(text="ok")])
    run(s)
    events = []

    async def emit(e):
        events.append(e)

    async def approve(tool, args):
        raise AssertionError("no approval while blocked")
    assert asyncio.run(s.run_capability("replicate", "CANARY_PROMPT", approve, emit)) == ""
    assert "CANARY" not in dump(events) and all(e["type"] != "tool_request" for e in events)


def test_successful_reads_shortcut_sits_behind_the_export_block():
    ld = lambda i: AssistantTurn(tool_calls=[ToolCall(i, "list_dir", {"path": str(fixture_root_path())})])
    s, _, _ = session([ld("1"), snap("2"), ld("3"), AssistantTurn(text="ok")])
    run(s)
    third = [m for m in s.history if m.get("role") == "tool" and m.get("tool_call_id") == "3"][0]
    assert third["content"] == EXPORT_BLOCKED


def test_invalidation_during_model_request_discards_the_late_reply():
    holder = {}

    def late():
        holder["s"].invalidate_browser_context("takeover")
        return AssistantTurn(text="late " + PAGE)
    s, summaries, _ = session([snap(), late, AssistantTurn(text="normal later")])
    holder["s"] = s
    result, events, _ = run(s)
    assert result == ""
    assert "CANARY" not in dump(events) and "CANARY" not in dump(s.history)
    done = [e for e in events if e["type"] == "done"][-1]
    assert done.get("ephemeral") is True and done.get("persist") is False and done.get("reason") == "browser_context_invalidated"
    assert summaries == []
    result2, events2, _ = run(s, "hello")
    assert result2 == "normal later" and all("ephemeral" not in e for e in events2)


def test_invalidation_during_tool_dispatch_discards_the_late_result():
    s, _, _ = session([snap(), AssistantTurn(text="never")])
    HOOKS["during_snapshot"] = lambda: s.invalidate_browser_context("liveness_lost")
    result, events, _ = run(s)
    assert result == "" and "CANARY" not in dump(s.history) and "CANARY" not in dump(events)
    tools = [m for m in s.history if m.get("role") == "tool"]
    assert tools and all(t["is_error"] for t in tools), "no orphan tool_use: a placeholder result is recorded"
    assert s.browser_context.active is False


def test_second_turn_user_input_is_marked_and_scrubbed():
    s, summaries, _ = session([snap(), AssistantTurn(text="first"), AssistantTurn(text="second")])
    run(s)
    run(s, "my follow-up mentions CANARY_USER_FOLLOWUP")
    user = [m for m in s.history if m.get("role") == "user"][-1]
    assert user.get("_browser") is True
    for reason in ("browser_off",):
        s.invalidate_browser_context(reason)
    assert "CANARY" not in dump(s.history) and summaries == []


def test_every_invalidation_reason_gives_the_same_guarantee():
    for reason in ("takeover", "browser_off", "liveness_lost", "session_closed", "user_cleared"):
        s, _, _ = session([snap(), AssistantTurn(text=PAGE)])
        run(s)
        s.invalidate_browser_context(reason)
        assert "CANARY" not in dump(s.history) and s.browser_context.active is False, reason


def test_a_new_session_never_inherits_browser_context():
    s, _, _ = session([snap(), AssistantTurn(text=PAGE)])
    run(s)
    fresh, _, _ = session([AssistantTurn(text="hi")])
    assert fresh.browser_context.active is False and fresh.browser_context is not s.browser_context
    _, events, _ = run(fresh)
    assert all("ephemeral" not in e for e in events)


# --- Codex 5B ikinci tur bulguları ---
def test_model_controlled_call_ids_never_reach_events_and_are_remapped_on_invalidation():
    t1 = AssistantTurn(tool_calls=[ToolCall("CANARY_ID_1", "browser_snapshot", {"session_id": "s", "revision": 1})])
    t2 = AssistantTurn(tool_calls=[ToolCall("CANARY_ID_2", "write_file", {"path": str(fixture_root_path() / 'i.txt'), "content": "x"})])
    s, _, _ = session([t1, t2, AssistantTurn(text="ok")])
    _, events, _ = run(s)
    tool_events = [e for e in events if e["type"] in {"tool_request", "tool_result"}]
    assert tool_events and all(e["id"].startswith("evt_") for e in tool_events)
    assert "CANARY_ID" not in dump(events)
    s.invalidate_browser_context("takeover")
    assert "CANARY_ID" not in dump(s.history)
    calls = [c.id for m in s.history for c in (m.get("tool_calls") or [])]
    results = [m["tool_call_id"] for m in s.history if m.get("role") == "tool"]
    assert sorted(calls) == sorted(results), "tool_use/tool_result pairing preserved after remap"


def test_unknown_tool_name_never_reaches_timing_log(caplog):
    import logging
    calls = AssistantTurn(tool_calls=[ToolCall("2", "CANARYTOOLNAME", {"q": "x"})])
    s, _, _ = session([snap(), calls, AssistantTurn(text="ok")])
    with caplog.at_level(logging.INFO):
        run(s)
    assert "CANARYTOOLNAME" not in caplog.text


def test_invalidation_during_tool_result_delivery_does_not_readd_the_stale_result():
    s, _, _ = session([snap(), AssistantTurn(text="never " + PAGE)])
    events = []

    async def emit(e):
        events.append(json.loads(json.dumps(e, default=str)))
        if e.get("type") == "tool_result" and e.get("name") == "browser_snapshot":
            s.invalidate_browser_context("browser_off")

    async def approve(tool, args):
        return True
    result = asyncio.run(s.run("go", approve, emit))
    assert result == "" and "CANARY" not in dump(s.history)
    assert len(s.provider.seen) == 1, "no further provider request with cancelled content"
    calls = [c.id for m in s.history for c in (m.get("tool_calls") or [])]
    results = [m["tool_call_id"] for m in s.history if m.get("role") == "tool"]
    assert sorted(calls) == sorted(results)


def test_audit_keeps_the_initial_hidden_view_even_if_invalidated_mid_call():
    exfil = AssistantTurn(tool_calls=[ToolCall("2", "write_file", {"path": str(fixture_root_path() / 'a.txt'), "content": PAGE})])
    s, _, writes = session([snap(), exfil, AssistantTurn(text="ok")])

    async def emit(e):
        if e.get("type") == "tool_request" and e.get("name") == "write_file":
            s.invalidate_browser_context("liveness_lost")

    async def approve(tool, args):
        return True
    asyncio.run(s.run("go", approve, emit))
    assert writes == [] and "CANARY" not in dump(s.audit) and "CANARY" not in dump(s.history)


def test_assistant_message_carrying_the_first_browser_call_is_scrubbed():
    first = AssistantTurn(text="CANARY_PRE_REASONING", tool_calls=[ToolCall("1", "browser_snapshot", {"session_id": "s", "revision": 1})])
    s, _, _ = session([first, AssistantTurn(text="ok")])
    run(s)
    carrier = [m for m in s.history if m.get("role") == "assistant" and m.get("tool_calls")][0]
    assert carrier.get("_browser") is True
    s.invalidate_browser_context("session_closed")
    assert "CANARY_PRE" not in dump(s.history)


# --- Codex 5B üçüncü tur ---
def test_first_call_carrier_is_scrubbed_when_invalidated_during_its_own_dispatch():
    first = AssistantTurn(text="CANARY_PRE_DISPATCH", tool_calls=[ToolCall("CANARY_CARRIER_ID", "browser_snapshot", {"session_id": "s", "revision": 1})])
    s, _, _ = session([first, AssistantTurn(text="never")])
    HOOKS["during_snapshot"] = lambda: s.invalidate_browser_context("takeover")
    result, events, _ = run(s)
    assert result == "" and "CANARY" not in dump(s.history) and "CANARY" not in dump(events)
    calls = [c.id for m in s.history for c in (m.get("tool_calls") or [])]
    results = [m["tool_call_id"] for m in s.history if m.get("role") == "tool"]
    assert sorted(calls) == sorted(results)


def test_invalidation_during_final_text_delivery_returns_nothing():
    s, _, _ = session([snap(), AssistantTurn(text="final " + PAGE)])

    async def emit(e):
        if e.get("type") == "text":
            s.invalidate_browser_context("browser_off")

    async def approve(tool, args):
        return True
    assert asyncio.run(s.run("go", approve, emit)) == ""
    assert "CANARY" not in dump(s.history)


# --- Codex 5B dördüncü tur: özetleme sınırında işaretli girdiler ---
def test_marked_entries_never_reach_the_summarizer_even_if_the_context_never_became_active():
    first = AssistantTurn(text="CANARY_DENIED_CARRIER", tool_calls=[ToolCall("CANARY_DENIED_ID", "browser_snapshot", {"session_id": "s", "revision": 1})])
    s, summaries, _ = session([first, AssistantTurn(text="next turn ok")], rules={"browser_snapshot": Decision.DENY})
    run(s)
    run(s, "something else")
    assert s.browser_context.active is False and s.last_turn_ephemeral is False
    assert summaries, "summarizer runs normally when the context never became active"
    assert "CANARY" not in dump(summaries[-1])
    assert len(summaries[-1]) == len(s.history), "projection keeps length/order for the summarizer cursor"
    assert any("CANARY" in dump(m) for m in s.history), "RAM history itself is unchanged"
