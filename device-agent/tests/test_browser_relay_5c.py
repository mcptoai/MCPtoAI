"""S1-B gizlilik 5C: geçici (tarayıcı kaynaklı) olaylar journal, replay, outbox, relay ve
answer sync kanallarında. Her test hem yasak kanalda canary YOKLUĞUNU hem de aynı kanalın
normal olayla gerçekten çalıştığını (pozitif kontrol) kanıtlar."""
import asyncio
import json
from types import SimpleNamespace

from mcptoai_core.journal_entry import safe_journal_event
from mcptoai_agent import answer_sync
from mcptoai_agent.config import Settings
from mcptoai_agent.event_journal import EventJournal
from mcptoai_agent.relay_client import EPHEMERAL_RELAY_NOTICE, RelayClient, _relay_projection

CANARY = "CANARY_PAGE_TEXT"
EPH = {"ephemeral": True, "persist": False}


def ephemeral_events():
    return [
        {"type": "text", "text": "summary " + CANARY, "model": "m", **EPH},
        {"type": "done", "model": "m", **EPH},
        {"type": "done", "reason": "browser_context_invalidated", **EPH},
        {"type": "error", "message": "boom " + CANARY, **EPH},
        {"type": "tool_request", "id": "evt_0123456789abcdef", "name": "browser_snapshot", "arguments": {"q": CANARY}, **EPH},
        {"type": "tool_result", "id": "CANARY_PROVIDER_ID", "name": "CANARY_TOOL", "status": "completed", "is_error": False,
         "preview": CANARY, "activity": {"x": CANARY}, **EPH},
        {"type": "image", "data_url": "data:image/png;base64," + CANARY, **EPH},
        {"type": "text", "text": CANARY, "persist": False},
        {"type": "text", "text": CANARY, "ephemeral": True},
    ]


def test_safe_journal_event_never_persists_ephemeral_but_keeps_normal_events():
    for ev in ephemeral_events():
        assert safe_journal_event(ev) is None, ev
    assert safe_journal_event({"type": "text", "text": "normal", "model": "m"})["text"] == "normal"
    assert safe_journal_event({"type": "done", "model": "m"}) == {"type": "done", "model": "m"}


def test_durable_journal_file_has_no_ephemeral_content_and_still_records_normal(tmp_path):
    path = tmp_path / "relay-events.json"
    j = EventJournal(path)
    for i, ev in enumerate(ephemeral_events(), 1):
        j.append("s", {"type": "event", "session_id": "s", "seq": i, "event_epoch": "e", "turn_id": "t", "event": ev})
    j.append("s", {"type": "event", "session_id": "s", "seq": 99, "event_epoch": "e", "turn_id": "t",
                   "event": {"type": "text", "text": "normal answer", "model": "m"}})
    j._save()
    disk = path.read_text()
    assert CANARY not in disk and "normal answer" in disk
    assert CANARY not in json.dumps(EventJournal(path).data)


def test_answer_sync_skips_ephemeral_even_if_a_legacy_entry_exists(tmp_path, monkeypatch):
    j = EventJournal(tmp_path / "j.json")
    j.append("s", {"type": "event", "session_id": "s", "seq": 1, "event_epoch": "e", "turn_id": "t",
                   "event": {"type": "text", "text": "normal", "model": "m"}})
    # Eski sürümden kalmış geçici bir kayıt doğrudan veriye eklenir (savunma katmanı testi).
    j.data["s"].append({"type": "event", "session_id": "s", "seq": 2, "event_epoch": "e", "turn_id": "t",
                        "event": {"type": "text", "text": CANARY, **EPH}})
    calls = []

    class Provider:
        async def _request(self, method, path, body=None):
            calls.append(body)
            return {"id": "ok"}
    monkeypatch.setattr(answer_sync, "history_provider", lambda cfg: Provider())
    monkeypatch.setattr(answer_sync, "selected_history_provider_name", lambda cfg: "mcptoai")
    asyncio.run(answer_sync.sync_answers(SimpleNamespace(), j))
    assert [c["content"] for c in calls] == ["normal"]
    assert CANARY not in json.dumps(calls)


def test_relay_projection_is_a_closed_allowlist():
    for ev in ephemeral_events():
        out = _relay_projection(ev)
        assert CANARY not in json.dumps(out)
        if out is not None:
            assert out["ephemeral"] is True and out["persist"] is False
    text = _relay_projection({"type": "text", "text": CANARY, **EPH})
    assert text["text"] == EPHEMERAL_RELAY_NOTICE
    tr = _relay_projection({"type": "tool_result", "id": "CANARY_ID", "name": "CANARY", "status": "weird", **EPH})
    assert tr["id"] == "" and tr["name"] == "unknown_tool" and tr["status"] == "failed"
    assert _relay_projection({"type": "image", **EPH}) is None


class FakeWS:
    def __init__(self, fail=False):
        self.sent, self.fail = [], fail

    async def send(self, data):
        if self.fail:
            raise ConnectionError("down")
        self.sent.append(data)


def client(tmp_path):
    c = RelayClient(Settings())
    c._durable_events = EventJournal(tmp_path / "relay-events.json")
    return c


def test_relay_send_event_ephemeral_skips_memory_journal_replay_durable_and_outbox(tmp_path):
    c = client(tmp_path)
    c.ws = FakeWS()
    c._turn_state["s"] = {"id": "t", "active": True}
    for ev in ephemeral_events():
        asyncio.run(c._send_event("s", ev, "t"))
    asyncio.run(c._send_event("s", {"type": "text", "text": "normal answer", "model": "m"}, "t"))
    wire = "\n".join(c.ws.sent)
    assert CANARY not in wire and EPHEMERAL_RELAY_NOTICE in wire and "normal answer" in wire
    stores = json.dumps([list(c._event_journal.get("s", [])), {k: list(v) for k, v in c._turn_events.get("s", {}).items()}], default=str)
    assert CANARY not in stores and EPHEMERAL_RELAY_NOTICE not in stores, "no replay/memory journal entry for ephemeral events"
    assert "normal answer" in stores, "positive: normal event is journaled for replay"
    c._durable_events._save()
    disk = (tmp_path / "relay-events.json").read_text()
    assert CANARY not in disk and "normal answer" in disk
    assert c._turn_state["s"]["active"] is False, "ephemeral done still closes the turn"
    assert len(c._outbox) == 0


def test_relay_ephemeral_events_are_dropped_not_queued_when_disconnected(tmp_path):
    for ws in (None, FakeWS(fail=True)):
        c = client(tmp_path)
        c.ws = ws
        for ev in ephemeral_events():
            asyncio.run(c._send_event("s", ev, "t"))
        assert len(c._outbox) == 0
        asyncio.run(c._send_event("s", {"type": "text", "text": "normal answer", "model": "m"}, "t"))
        assert len(c._outbox) == 1 and "normal answer" in c._outbox[0], "positive: normal events are still queued"


def test_send_guard_refuses_to_queue_an_ephemeral_envelope(tmp_path):
    c = client(tmp_path)
    c.ws = None
    asyncio.run(c._send({"type": "event", "session_id": "s", "event": {"type": "text", "text": CANARY, **EPH}}))
    assert len(c._outbox) == 0


def test_end_to_end_agent_browser_turn_through_real_relay_send_event(tmp_path):
    # Gerçek AgentSession turu → gerçek RelayClient._send_event → WS, bellek, replay, disk, outbox.
    from test_browser_context_5b import session, snap, PAGE
    from mcptoai_agent.providers.base import AssistantTurn
    s, _, _ = session([snap(), AssistantTurn(text="The page says " + PAGE)])
    c = client(tmp_path)
    c.ws = FakeWS()

    async def emit(e):
        await c._send_event("s", e, "t")

    async def approve(tool, args):
        return True
    result = asyncio.run(s.run("summarize", approve, emit))
    assert "CANARY_PAGE_TEXT" in result, "positive: the local caller still gets the answer"
    c._durable_events._save()
    wire = "\n".join(c.ws.sent)
    stores = json.dumps([list(c._event_journal.get("s", [])), {k: list(v) for k, v in c._turn_events.get("s", {}).items()}], default=str)
    disk = (tmp_path / "relay-events.json").read_text() if (tmp_path / "relay-events.json").exists() else ""
    for blob in (wire, stores, disk):
        assert "CANARY" not in blob
    assert EPHEMERAL_RELAY_NOTICE in wire and len(c._outbox) == 0


# --- Codex 5C bulguları (önce başarısız regresyon olarak yeniden üretildi) ---
def test_connected_send_guard_projects_ephemeral(tmp_path):
    c = client(tmp_path)
    c.ws = FakeWS()
    asyncio.run(c._send({"type": "event", "session_id": "s", "seq": 1, "event": {"type": "text", "text": CANARY, **EPH}}))
    asyncio.run(c._send({"type": "event", "session_id": "s", "seq": 2, "event": {"type": "image", "data_url": CANARY, **EPH}}))
    asyncio.run(c._send({"type": "event", "session_id": "s", "seq": 3, "event": {"type": "text", "text": "normal answer"}}))
    wire = "\n".join(c.ws.sent)
    assert CANARY not in wire and EPHEMERAL_RELAY_NOTICE in wire and "normal answer" in wire
    assert len(c.ws.sent) == 2, "unknown ephemeral type is dropped, not sent"
    assert len(c._outbox) == 0


def test_projection_rejects_noncanonical_event_id():
    from mcptoai_agent.browser_context import BrowserContextGuard
    good = BrowserContextGuard.event_id()
    assert _relay_projection({"type": "tool_result", "id": good, "name": "browser_snapshot", **EPH})["id"] == good
    for bad in ("evt_CANARY_PAGE_TEX", "evt_0123456789ABCDEF", "evt_0123456789abcde", "evt_0123456789abcdef0", "xevt_0123456789abcdef", "evt_0123456789abcdeg"):
        out = _relay_projection({"type": "tool_request", "id": bad, "name": "browser_snapshot", **EPH})
        assert out["id"] == "", bad


def test_all_six_semantic_tools_project_names_without_content(tmp_path):
    names = ("browser_focus", "browser_scroll", "browser_click",
             "browser_type", "browser_clear", "browser_select")
    canaries = ("SEMANTIC_TEXT_CANARY", "SEMANTIC_OPTION_CANARY", "a1" * 24)
    c = client(tmp_path)
    c.ws = FakeWS()
    for name in names:
        for typ in ("tool_request", "tool_result"):
            event = dict(type=typ, name=name, id="evt_0123456789abcdef",
                         arguments=dict(text=canaries[0], option_value=canaries[1],
                                        element_id=canaries[2]),
                         preview=canaries[0], activity={"target": canaries[1]},
                         status="completed", **EPH)
            projected = _relay_projection(event)
            assert projected["name"] == name
            assert set(projected) == ({"type", "ephemeral", "persist", "id", "name"} |
                                      ({"status", "is_error"} if typ == "tool_result" else set()))
            asyncio.run(c._send_event("s", event, "t"))
    wire = "\n".join(c.ws.sent)
    assert len(c.ws.sent) == 12
    for name in names:
        assert name in wire
    c._durable_events._save()
    disk = (tmp_path / "relay-events.json").read_text() if (tmp_path / "relay-events.json").exists() else ""
    for blob in (wire, disk, str(c._event_journal), str(c._turn_events), str(c._outbox)):
        assert all(value not in blob for value in canaries)
