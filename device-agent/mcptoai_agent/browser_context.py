"""S1-B gizlilik 5B: tarayıcı kaynaklı geçici bağlam (yalnızca RAM).

Sahip kararları (2 Ara 2026):
  1. Sayfa içeriği hiç saklanmaz; yalnızca geçici RAM bağlamı.
  2. Tarayıcı kaynaklı assistant cevabı geçici gösterilir: history, export, journal
     ve özet dışında.
  7. Aynı Desktop sohbet oturumunda çok turlu geçici bağlam korunur; asla diske,
     journal'a, history'ye veya özetlemeye girmez. Takeover, Off, liveness kaybı,
     oturum kapanışı ve uygulama yeniden başlatmasında anında iptal edilir.
  8. Tarayıcı verisi içeren bağlam aktifken dışarı veri aktarabilen diğer araçlara
     dispatch engellenir.

Bu modül araçları modele KAYDETMEZ; yalnızca AgentSession içindeki işaretleme,
olay projeksiyonu, dışa aktarım engeli ve iptal kurallarını uygular.
"""
from __future__ import annotations

import secrets

from .browser_authorization import RESERVED_BROWSER_TOOLS
from .providers.base import ToolCall

# History girdisindeki işaret. Sağlayıcılar mesajları alan alan kurduğu için modele gitmez.
MARK = "_browser"
# Dışa aktarım engelinde modele dönen sabit metin (sayfa verisi içermez).
EXPORT_BLOCKED = ("BROWSER_CONTEXT_EXPORT_BLOCKED: browser-derived content is in this conversation's temporary context; "
                  "other tools are unavailable until it is cleared. Answer the user directly.")
REMOVED_TOOL = "[Browser content removed]"
REMOVED_ASSISTANT = "[Browser-derived reply removed]"
REMOVED_USER = "[Message from a browser session removed]"
# Temizlenen girdide yalnızca sağlayıcının mesaj yapısı için gereken alanlar kalır.
KEEP_KEYS = frozenset({"role", "content", "tool_calls", "tool_call_id", "name", "is_error", MARK})
UNKNOWN_TOOL = "unknown_tool"
# 5F-D1: model araç kaydı kapalıyken modelin tarayıcı aracı çağrısına verilen sabit cevap.
BROWSER_MODEL_TOOLS_DISABLED = "Browser tools are not available to the model on this device."
# 5F-D2: kapı açık ama bu oturumda yerel tarayıcı adapter'ı yok (relay/web, terminal, chat-once).
BROWSER_UNAVAILABLE = "The local browser is only available in Desktop Local Chat."

INVALIDATION_REASONS = frozenset({"takeover", "browser_off", "liveness_lost", "session_closed", "user_cleared"})


def is_browser_tool(name: str) -> bool:
    return name in RESERVED_BROWSER_TOOLS


class BrowserContextGuard:
    """Oturum başına tek örnek. Durum yalnızca bellekte tutulur."""

    def __init__(self) -> None:
        self.active = False
        self.generation = 0

    def taint(self) -> None:
        self.active = True

    def blocks(self, tool: str) -> bool:
        # Fail-closed: tarayıcı bağlamı aktifken tarayıcı dışındaki HER araç (yerel, MCP,
        # uzak, skill) engellenir; onaylı aktarım sonraki aşamada ayrı tasarlanacak.
        return self.active and not is_browser_tool(tool)

    def display_args(self, tool: str, args: dict) -> dict:
        # Olay, onay penceresi, Activity ve denetim kaydı için: tarayıcı argümanları
        # (P2 referansları) hiçbir genel kanala çıkmaz. Bağlam aktifken model sayfa
        # verisini BAŞKA bir aracın argümanına koyabilir; bu yüzden o sürede tüm araçların
        # argümanları gizlenir. Gerçek dispatch argümanları değişmez.
        return {} if (is_browser_tool(tool) or self.active) else args

    def event_name(self, tool: str, known: set[str]) -> str:
        # Bağlam aktifken araç adı da model kontrollü metindir: yalnızca bilinen adlar çıkar.
        if is_browser_tool(tool) or not self.active or tool in known:
            return tool
        return UNKNOWN_TOOL

    def mark(self, entry: dict, force: bool = False) -> dict:
        # force: tarayıcı kaynaklı tur yapışkandır; bağlam tur ortasında iptal edilse bile
        # o turun girdileri işaretli kalır (iptal sonrası işaretsiz eski sonuç kalmaz).
        if self.active or force:
            entry[MARK] = True
        return entry

    @staticmethod
    def event_id() -> str:
        # Genel olaylar için uygulamanın ürettiği korelasyon kimliği (model/sağlayıcı kimliği değil).
        return "evt_" + secrets.token_hex(8)

    @staticmethod
    def summary_view(history: list[dict]) -> list[dict]:
        """Özetleyiciye giden güvenli projeksiyon. Bağlamın aktif olup olmamasından bağımsızdır:
        işaretli girdi ve tarayıcı aracı sonucu yer tutucuya, tarayıcı argümanları {}'ye iner.
        Uzunluk ve sıra korunur (özetleyicinin kapsam imleci bozulmaz); RAM history değişmez."""
        view: list[dict] = []
        for m in history:
            role = m.get("role")
            if m.get(MARK) or (role == "tool" and is_browser_tool(str(m.get("name") or ""))):
                safe = {"role": role, "content": REMOVED_TOOL if role == "tool" else REMOVED_USER if role == "user" else REMOVED_ASSISTANT}
                if role == "assistant" and m.get("tool_calls"):
                    safe["tool_calls"] = []
                if role == "tool":
                    safe.update(tool_call_id="redacted", name=UNKNOWN_TOOL, is_error=True)
                view.append(safe)
            elif role == "assistant" and any(is_browser_tool(getattr(c, "name", "")) for c in (m.get("tool_calls") or [])):
                view.append({**m, "tool_calls": [ToolCall(c.id, c.name, {}) if is_browser_tool(c.name) else c for c in m["tool_calls"]]})
            else:
                view.append(m)
        return view

    def invalidate(self, history: list[dict], reason: str) -> int:
        """Tarayıcı kaynaklı her girdiyi yerinde temizler; liste uzunluğu ve sırası korunur
        (özetleyicinin kapsam imleci bozulmaz). Temizlenen girdi sayısını döndürür."""
        if reason not in INVALIDATION_REASONS:
            reason = "user_cleared"
        cleared = 0
        # İşaretli girdilerdeki çağrı kimlikleri ve tarayıcı dışı araç adları da model/sağlayıcı
        # kontrollü olabilir: yeni rastgele kimlik ve sabit ad verilir. Eşleşme bozulmasın diye
        # aynı eşleme ilgili tool sonuçlarına da uygulanır (sonuçlar çağrıdan sonra gelir).
        remap: dict[str, str] = {}
        safe = lambda n: n if is_browser_tool(n) else UNKNOWN_TOOL
        for entry in history:
            role = entry.get("role")
            if role != "tool":
                # Eşleme yalnızca bir assistant çağrı grubu ile hemen ardından gelen sonuçları
                # kapsar: sağlayıcı aynı çağrı kimliğini sonraki turlarda yeniden kullanabilir ve
                # sonraki normal sonuç önceki tarayıcı çağrısına bağlanmamalıdır.
                remap = {}
            marked = bool(entry.get(MARK)) or (role == "tool" and is_browser_tool(str(entry.get("name") or "")))
            calls = entry.get("tool_calls") if role == "assistant" else None
            if calls:
                new_calls = []
                for c in calls:
                    if marked:
                        remap[c.id] = "call_" + secrets.token_hex(8)
                        new_calls.append(ToolCall(remap[c.id], safe(c.name), {}))
                    elif is_browser_tool(c.name):
                        new_calls.append(ToolCall(c.id, c.name, {}))
                    else:
                        new_calls.append(c)
                entry["tool_calls"] = new_calls
            if role == "tool" and entry.get("tool_call_id") in remap:
                entry["tool_call_id"] = remap[entry["tool_call_id"]]
                entry["name"] = safe(str(entry.get("name") or ""))
                marked = True
            if marked:
                entry["content"] = REMOVED_TOOL if role == "tool" else REMOVED_USER if role == "user" else REMOVED_ASSISTANT
                for key in [k for k in entry if k not in KEEP_KEYS]:
                    del entry[key]
                entry[MARK] = True
                cleared += 1
        self.active = False
        self.generation += 1
        return cleared


def is_ephemeral_record(record) -> bool:
    """Desktop'taki isEphemeralMessage ile aynı kural: geçici (tarayıcı kaynaklı) işaretli kayıt.

    Son yazıcı (geçmiş) ve bağlam geri yükleme sınırlarında savunma derinliği olarak kullanılır;
    üst katmanlar (renderer, Desktop main) bu kayıtları zaten göndermez.
    """
    def marked(value) -> bool:
        return isinstance(value, dict) and (value.get("persist") is False or value.get("ephemeral") is True)
    return marked(record) or (isinstance(record, dict) and marked(record.get("tool_data")))
