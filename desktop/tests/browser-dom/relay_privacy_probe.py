"""S1-B gizlilik 5F-G F08–F09 probu (yalnızca test). İzole HOME'da gerçek RelayClient yazıcılarını,
gerçek zincirden yakalanmış olay akışıyla çalıştırır ve gözlemleri JSON olarak yazar.

Gerçek: RelayClient._send_event, kalıcı EventJournal (HOME altındaki dosya), bellek günlüğü, tur
deposu, outbox, _flush_outbox, _handle_event_replay_request, answer_sync.sync_answers (yerel SQLite
geçmişi). İkame: WebSocket (gönderilen her kareyi kaydeden sahte soket) ve replay hız sınırı (0 sn).
Ağ kullanılmaz. Girdi stdin'den: {"turns": [{"events": [...]}, ...]}.
"""
import asyncio
import json
import sys


class RecordingSocket:
    def __init__(self):
        self.sent = []

    async def send(self, data):
        self.sent.append(json.loads(data))


async def main():
    payload = json.load(sys.stdin)
    from mcptoai_agent import answer_sync
    import mcptoai_agent.relay_client as rc
    from mcptoai_agent.config import Settings
    from mcptoai_agent.history import history_provider

    cfg = Settings()
    chat = await history_provider(cfg).create_chat(title="relay probe", provider="custom-fixture", model="fixture")
    sid = chat["id"]
    c = rc.RelayClient(cfg)  # gerçek kalıcı journal: HOME altındaki varsayılan yol

    async def feed(prefix):
        for i, turn in enumerate(payload["turns"]):
            tid = f"{prefix}-{i}"
            c._turn_state[sid] = {"id": tid, "active": True}
            for ev in turn["events"]:
                await c._send_event(sid, ev, tid)

    # A) Bağlıyken canlı gönderim.
    c.ws = RecordingSocket()
    await feed("live")
    live = c.ws.sent
    # B) Bağlantı yokken: yalnızca kalıcı olaylar outbox'a girer.
    c.ws = None
    await feed("offline")
    outbox = [json.loads(x) for x in c._outbox]
    c._durable_events._save()
    # C) Cevap senkronu (gerçek; yerel SQLite geçmişine yazar).
    await answer_sync.sync_answers(cfg, c._durable_events)
    # D) Yeniden bağlanma: outbox boşaltılır, sonra baştan replay istenir.
    c.ws = RecordingSocket()
    await c._flush_outbox()
    flushed = list(c.ws.sent)
    c.ws.sent.clear()
    orig = rc._send_replay_events

    async def fast(*a, **k):
        k["interval"] = 0
        return await orig(*a, **k)
    rc._send_replay_events = fast
    try:
        await c._handle_event_replay_request({"type": "event_replay_request", "session_id": sid, "after_seq": 0})
    finally:
        rc._send_replay_events = orig
    replay = list(c.ws.sent)
    synced = (await history_provider(cfg).get_chat(sid)).get("messages", [])
    json.dump({"sid": sid, "epoch": c._event_epoch, "live": live, "outbox": outbox, "flushed": flushed,
               "replay": replay, "synced": synced, "journal": str(c._durable_events.path)}, sys.stdout)


asyncio.run(main())
