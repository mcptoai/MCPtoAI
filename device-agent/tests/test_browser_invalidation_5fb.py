"""S1-B gizlilik 5F-A/B: iptal sözleşmesi ve Agent alıcısı. Gerçek AgentSession'lar."""
import asyncio
import json
from pathlib import Path

from mcptoai_agent.browser_invalidation import ACK_KIND, handle, invalidate_sessions, parse_request
from mcptoai_agent.providers.base import AssistantTurn
from test_browser_context_5b import HOOKS, run, session as make_session, snap

RID = "0123456789abcdef0123456789abcdef"


def browsed(text="The page says CANARY"):
    s, _, _ = make_session([snap(), AssistantTurn(text=text), AssistantTurn(text="after")])
    run(s)
    assert s.browser_context.active and "CANARY_PAGE_TEXT" in json.dumps(s.history, default=str)
    return s


def plain():
    s, _, _ = make_session([AssistantTurn(text="normal answer"), AssistantTurn(text="again")])
    run(s, "hello")
    return s


def test_invalidate_clears_every_session_including_older_model_sessions_and_acks():
    a_model1, a_model2, other_chat, normal = browsed(), browsed(), browsed(), plain()
    sessions = {"chat:openai:m1:fp": a_model1, "chat:openai:m2:fp": a_model2, "x:openai:m1:fp": other_chat, "n:openai:m1:fp": normal}
    normal_before = json.dumps(normal.history, default=str)
    ack = handle({"type": "browser_context_invalidate", "reason": "takeover", "scope": "all", "request_id": RID}, sessions)
    assert ack["kind"] == ACK_KIND and ack["request_id"] == RID and ack["reason"] == "takeover" and ack["sessions"] == 4
    assert ack["cleared"] > 0
    for s in (a_model1, a_model2, other_chat):
        assert "CANARY" not in json.dumps(s.history, default=str) and s.browser_context.active is False
    assert json.dumps(normal.history, default=str) == normal_before, "normal chat content untouched"
    assert "chat" not in json.dumps(ack) and "CANARY" not in json.dumps(ack), "ack carries no chat id or content"


def test_invalid_fields_fail_closed_and_still_invalidate():
    for msg in ({"reason": "evil"}, {"reason": 7, "scope": "chat:x", "request_id": "ZZ"}, {}, {"reason": "takeover", "request_id": RID.upper()}):
        s = browsed()
        ack = handle({"type": "browser_context_invalidate", **msg}, {"k": s})
        assert ack["sessions"] == 1 and "CANARY" not in json.dumps(s.history, default=str)
        assert ack["reason"] in {"user_cleared", "takeover"}
        assert ack["request_id"] is None
    assert parse_request({"reason": "liveness_lost", "request_id": RID}) == ("liveness_lost", RID)


def test_after_invalidation_the_next_turn_runs_unguarded_and_persistable():
    s = browsed()
    handle({"type": "browser_context_invalidate", "reason": "browser_off", "request_id": RID}, {"k": s})
    _, events, _ = run(s, "normal question")
    finals = [e for e in events if e["type"] in {"text", "done"}]
    assert finals and not any(e.get("ephemeral") for e in finals), "turn after invalidation is a normal, persistable turn"
    assert "CANARY" not in json.dumps(events)


def test_invalidation_during_a_running_browser_turn_discards_the_late_result():
    s, _, _ = make_session([snap(), AssistantTurn(text="never")])
    HOOKS["during_snapshot"] = lambda: handle({"type": "browser_context_invalidate", "reason": "takeover", "request_id": RID}, {"k": s})
    result, events, _ = run(s)
    assert result == "" and "CANARY" not in json.dumps(events) and "CANARY" not in json.dumps(s.history, default=str)


def test_relay_client_receiver_covers_all_relay_sessions(tmp_path):
    from mcptoai_agent.config import Settings
    from mcptoai_agent.relay_client import RelayClient
    c = RelayClient(Settings())
    c.sessions = {"a:openai:m:fp": browsed(), "b:openai:m:fp": plain()}
    count, cleared = c.invalidate_browser_contexts("liveness_lost")
    assert count == 2 and cleared > 0
    assert all("CANARY" not in json.dumps(s.history, default=str) for s in c.sessions.values())
    del c.sessions
    assert c.invalidate_browser_contexts("liveness_lost") == (0, 0), "safe when sessions are absent"


def test_desktop_jsonl_loop_routes_invalidation_before_messages_and_tags_sessions():
    src = (Path(__file__).resolve().parents[1] / "mcptoai_agent" / "__main__.py").read_text()
    idx = src.index('elif args.cmd == "desktop-chat-jsonl":')
    loop = src[idx:src.index('elif args.cmd == "chat-once-json":', idx)]
    inv = loop.index("if typ=='browser_context_invalidate':")
    assert inv < loop.index("if typ=='approval':") < loop.index("if typ=='message':")
    block = loop[inv:loop.index("if typ=='approval':")]
    assert "_write_json_stdout(_invalidate(d, sessions))" in block and "await" not in block, "synchronous barrier, ack after work"
    assert "session.chat_session_id=sid" in loop and "session.chat_provider=requested_provider" in loop
