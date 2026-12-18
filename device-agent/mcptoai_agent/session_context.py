"""Safe canonical-history transfer across model changes in a relay session."""


def inherit_model_context(session, sessions, last_used, *, session_key, sid, provider, fingerprint):
    """Inherit only from the latest same-provider, same-credential session.

    Credentials, providers, and mutable history lists are never transferred.
    """
    prefix = f'{sid}:{provider}:'
    suffix = f':{fingerprint}'
    matches = [(last_used.get(key, 0), key, old)
               for key, old in sessions.items()
               if key != session_key and key.startswith(prefix)
               and key.endswith(suffix)
               # Birleşik anahtar öneki başka bir sohbetin ("x" ve "x:openai:y") oturumunu da
               # yakalayabilir: sohbet kimliği ve sağlayıcı oturumun kendi etiketiyle tam eşleşmeli.
               and getattr(old, 'activity_session_id', None) == sid
               and getattr(old, 'activity_provider', None) == provider
               and getattr(old, 'context_layers', None) is not None]
    if not matches:
        return False
    _, _, prior = max(matches, key=lambda item: (item[0], item[1]))
    # S1-B 5E: tarayıcı kaynaklı RAM bağlamı yeni model oturumuna taşınmaz. Yeni oturumun
    # koruması pasif başlar; içerik taşınsaydı dışa aktarım engeli ve geçici cevap kuralı
    # devre dışı kalırdı. Kopya üzerinde temizleme yapılır (çağrı/sonuç eşleşmesi korunur);
    # önceki oturumun kendi RAM bağlamı değişmez.
    from .browser_context import BrowserContextGuard
    history = [dict(m) for m in prior.history]
    BrowserContextGuard().invalidate(history, 'user_cleared')
    session.history = history
    session.context_layers = prior.context_layers
    session.context_summarizer = prior.context_summarizer
    return True


def move_local_browser_context(session, sessions, sid) -> bool:
    """Local Chat (5F-G F11 sahip kararı, 5E'nin Local Chat için yerini alır): aynı sohbetin
    başka bir model/sağlayıcı oturumunda etkin tarayıcı bağlamı varsa bu oturuma TAŞINIR.

    Kullanıcı işini başka modelle (ör. kota bittiğinde) kaldığı yerden sürdürebilir. Taşıma
    kopyalama değildir: RAM geçmişi, bağlam katmanları ve koruma durumu tek sahibe geçer, eski
    oturum boşaltılır. Böylece bağlam her zaman sohbetin son kullanılan oturumunda tek kopyadır.
    Geçicilik kuralları aynen sürer (koruma etkin taşınır). Kapı kapalıysa tur başındaki
    kapı denetimi taşınan bağlamı da temizler. Relay yolu (inherit_model_context) değişmez.
    """
    if session.browser_context.active:
        return False
    donors = [s for s in sessions.values()
              if s is not session and getattr(s, 'chat_session_id', None) == sid
              and s.browser_context.active]
    if not donors:
        return False
    from .browser_context import BrowserContextGuard
    from .context_layers import ContextLayers
    from .context_summary import IncrementalSummarizer
    prior = donors[0]
    prior._enforce_browser_model_gate()
    if not prior.browser_context.active:
        return False
    session.history, prior.history = prior.history, []
    session.context_layers, session.context_summarizer = prior.context_layers, prior.context_summarizer
    prior.context_layers = ContextLayers()
    prior.context_summarizer = IncrementalSummarizer(prior.context_layers)
    prior.browser_context = BrowserContextGuard()
    session._browser_permission_epoch = prior._browser_permission_epoch
    prior._browser_permission_epoch = None
    session.browser_context.taint()
    return True
