"""S1-B gizlilik 5F-E: geçici olayların bıraktığı sıra boşluğu replay zinciriyle açıklanır.
Gerçek RelayClient._send_event + gerçek _handle_event_replay_request."""
import asyncio
import json

from test_browser_relay_5c import EPH, FakeWS, client


def test_relay_advertises_sparse_replay_capability(tmp_path):
    c = client(tmp_path)
    c.ws = FakeWS()
    asyncio.run(c._send_hello())
    hello = next(json.loads(x) for x in c.ws.sent if json.loads(x).get("type") == "hello")
    assert "sparse_replay_v1" in hello["capabilities"] and "replay_complete_v1" in hello["capabilities"]


def test_replay_after_ephemeral_gap_carries_a_chain_matching_the_client_cursor(tmp_path):
    c = client(tmp_path)
    c.ws = FakeWS()
    c._turn_state["s"] = {"id": "t", "active": True}
    asyncio.run(c._send_event("s", {"type": "text", "text": "before", "model": "m"}, "t"))          # seq 1
    asyncio.run(c._send_event("s", {"type": "text", "text": "eph", "model": "m", **EPH}, "t"))      # seq 2 (geçici)
    asyncio.run(c._send_event("s", {"type": "text", "text": "after", "model": "m"}, "t"))           # seq 3
    live = [json.loads(x) for x in c.ws.sent]
    assert [p["seq"] for p in live if p.get("type") == "event"] == [1, 2, 3], "ephemeral consumes a live seq"
    c.ws.sent.clear()
    import mcptoai_agent.relay_client as rc
    orig = rc._send_replay_events

    async def fast(*a, **k):
        k["interval"] = 0
        return await orig(*a, **k)
    rc._send_replay_events = fast
    try:
        asyncio.run(c._handle_event_replay_request({"type": "event_replay_request", "session_id": "s", "after_seq": 1}))
    finally:
        rc._send_replay_events = orig
    out = [json.loads(x) for x in c.ws.sent]
    replayed = [p for p in out if p.get("type") == "event"]
    assert [(p["seq"], p["replay_prev_seq"]) for p in replayed] == [(3, 1)], "seq 3 is chained to the client cursor 1"
    assert replayed[0]["event"]["text"] == "after"
    done = next(p for p in out if p.get("type") == "replay_complete")
    assert done["through_seq"] == 3
