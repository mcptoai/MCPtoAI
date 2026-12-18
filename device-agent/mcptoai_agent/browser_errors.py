"""S1-B gizlilik 5E: tarayıcı kaynaklı turda hata olayı ve log güvenliği.

Tarayıcı bağlamı aktifken (veya tur tarayıcı kaynaklıyken) istisna metni sayfa verisi,
URL veya model çıktısı taşıyabilir. Bu durumda kullanıcıya/relay'e giden hata olayı sabit
koddur ve geçicidir; loga yalnızca istisna türü ve çerçeve konumları (dosya/satır/fonksiyon)
yazılır, istisna mesajı ve yerel değişkenler yazılmaz. Tarayıcı kullanılmayan oturumlarda
mevcut davranış değişmez.
"""
from __future__ import annotations

import traceback

BROWSER_ERROR_CODE = "BROWSER_CONTEXT_ERROR"
BROWSER_ERROR_MESSAGE = "The request using the local browser failed. Details are not recorded."


def browser_sensitive(session) -> bool:
    guard = getattr(session, "browser_context", None)
    return bool(getattr(guard, "active", False) or getattr(session, "last_turn_ephemeral", False))


def safe_error_event(session, normal_event: dict) -> dict:
    if not browser_sensitive(session):
        return normal_event
    return {"type": "error", "code": BROWSER_ERROR_CODE, "message": BROWSER_ERROR_MESSAGE,
            "ephemeral": True, "persist": False}


def ephemeral_if_sensitive(session, event: dict) -> dict:
    # İçeriği sabit olan olaylar (iptal, bütçe hatası) değişmeden kalır; yalnızca tarayıcı
    # kaynaklı turda geçici işaret alır ki 5C kalıcı kanalları onları saklamasın.
    if browser_sensitive(session):
        return {**event, "ephemeral": True, "persist": False}
    return event


def safe_frames(exc: BaseException) -> str:
    # Yalnızca konum bilgisi: FrameSummary'den dosya, satır ve fonksiyon adı (kaynak satırı ve
    # yerel değişken yok).
    frames = traceback.extract_tb(exc.__traceback__)
    return "".join(f'  File "{f.filename}", line {f.lineno}, in {f.name}\n' for f in frames)


def log_exception(logger, message: str, exc: BaseException, session) -> None:
    if browser_sensitive(session):
        logger.error("%s: %s (browser context; exception message withheld)\n%s",
                     message, type(exc).__name__, safe_frames(exc))
    else:
        logger.exception(message)
