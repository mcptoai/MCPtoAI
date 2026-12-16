"""S1-B gizlilik 5F-A/B: tarayıcı bağlamı iptal sözleşmesi ve Agent tarafı alıcı.

Desktop (güvenilir Electron main) tarayıcı yaşam döngüsü olaylarında (takeover, Off, liveness
kaybı, oturum kapanışı) bu süreçteki AgentSession'ların tarayıcı kaynaklı RAM bağlamını
temizletir. Kanal mevcut özel stdin/stdout JSONL kanalıdır; ağ dinleyicisi açılmaz.

Sözleşme (Desktop → Agent):
    {"type": "browser_context_invalidate", "reason": <INVALIDATION_REASONS>, "scope": "all",
     "request_id": <32 küçük hex>}
Yanıt (Agent → Desktop), işlem tamamlandıktan SONRA yazılır ve bariyer görevi görür:
    {"kind": "browser_context_invalidated", "request_id": <aynı ya da null>, "reason": <normalize>,
     "sessions": <iptal edilen oturum sayısı>, "cleared": <temizlenen girdi sayısı>}

İptal hiçbir zaman zarar vermez (yalnızca tarayıcı kaynaklı girdiler temizlenir), bu yüzden
alıcı fail-closed çalışır: bilinmeyen neden 'user_cleared'e, bilinmeyen kapsam 'all'a iner ve
iptal yine yapılır. Yanıtta sohbet kimliği, URL veya içerik yoktur.
"""
from __future__ import annotations

import re

from .browser_context import INVALIDATION_REASONS

INVALIDATE_TYPE = "browser_context_invalidate"
ACK_KIND = "browser_context_invalidated"
_REQUEST_ID = re.compile(r"[0-9a-f]{32}")


def parse_request(message: dict) -> tuple[str, str | None]:
    """(normalize neden, request_id ya da None). Kapsam şimdilik yalnızca 'all' (kapalı)."""
    reason = message.get("reason") if isinstance(message, dict) else None
    if not isinstance(reason, str) or reason not in INVALIDATION_REASONS:
        reason = "user_cleared"
    rid = message.get("request_id") if isinstance(message, dict) else None
    if not isinstance(rid, str) or not _REQUEST_ID.fullmatch(rid):
        rid = None
    return reason, rid


def invalidate_sessions(sessions, reason: str) -> tuple[int, int]:
    """Verilen oturumların tamamının tarayıcı bağlamını temizler: (oturum, girdi) sayısı.

    Aynı sohbetin farklı model/sağlayıcı oturumları da dahildir (model değişimi sonrası eski
    oturum RAM bağlamını korur). Çalışan bir turun geç sonucu 5B nesil bağıyla atılır.
    """
    count = cleared = 0
    for session in list(sessions.values() if hasattr(sessions, "values") else sessions):
        invalidate = getattr(session, "invalidate_browser_context", None)
        if invalidate is None:
            continue
        cleared += int(invalidate(reason) or 0)
        count += 1
    return count, cleared


def handle(message: dict, sessions) -> dict:
    """Tek bir iptal mesajını işler ve yazılacak onay nesnesini döndürür (senkron, await yok:
    olay döngüsünde bölünmeden çalışır, sonraki stdin satırı temizlenmiş bağlamı görür)."""
    reason, rid = parse_request(message)
    count, cleared = invalidate_sessions(sessions, reason)
    return {"kind": ACK_KIND, "request_id": rid, "reason": reason, "sessions": count, "cleared": cleared}
