"""Sağlayıcı istek kapısı (5F-D2, F-D2-04).

Tarayıcı içeriği taşıyabilen bir model turu sürerken Agent, o tura ait bir kontrol fonksiyonu kurar.
Bu kontrol, sağlayıcıya giden HER gerçek istekten hemen önce çalışır: Agent'ın context retry'ı,
sağlayıcı içi model fallback'i ve timeout retry'ı, SDK'nın kendi yeniden denemeleri ve taşıma
katmanının yeniden gönderimi dahil. Kontrol True dönerse istek gönderilmez.

Kontrol bir ContextVar ile taşınır: yalnızca o turu yürüten asyncio görevi (ve ondan türeyen
çağrılar) etkilenir; kapsam dışındaki istekler (ör. tur sonrası arka plan özeti) etkilenmez.
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Callable, Optional

_CHECK: ContextVar[Optional[Callable[[], bool]]] = ContextVar("mcptoai_provider_request_check", default=None)


class ProviderRequestBlocked(Exception):
    """Tur kontrolü sağlayıcı isteğini durdurdu (ör. model kapısı kapandı, tarayıcı bağlamı iptal edildi)."""


@contextmanager
def provider_request_guard(check: Callable[[], bool]):
    """`check` True döndüğü sürece bu kapsamdaki hiçbir sağlayıcı isteği gönderilmez."""
    token = _CHECK.set(check)
    try:
        yield
    finally:
        _CHECK.reset(token)


def ensure_provider_request_allowed() -> None:
    """Gerçek gönderimden hemen önce çağrılır; kapsamda kontrol yoksa hiçbir şey yapmaz."""
    check = _CHECK.get()
    if check is not None and check():
        raise ProviderRequestBlocked()


def is_provider_request_blocked(exc: BaseException | None) -> bool:
    """SDK'lar gönderim hatasını kendi tiplerine sarar (`raise ... from err`); neden zinciri taranır."""
    seen = set()
    while exc is not None and id(exc) not in seen:
        if isinstance(exc, ProviderRequestBlocked):
            return True
        seen.add(id(exc))
        exc = exc.__cause__ or exc.__context__
    return False


async def _request_hook(request) -> None:
    ensure_provider_request_allowed()


def guarded_event_hooks() -> dict:
    """httpx/httpx2 istemcisi için: her `send` öncesi (SDK yeniden denemeleri dahil) kapı kontrolü."""
    return {"request": [_request_hook]}
