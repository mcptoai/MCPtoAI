"""S1-B gizlilik 5F-D1: Agent ↔ Desktop özel tarayıcı JSONL sözleşmesi (yalnızca şema).

Kanal: Desktop'ın başlattığı Local Chat alt sürecinin özel stdin/stdout borusu. Ağ dinleyicisi,
relay veya web yolu yoktur. Bu modül yalnızca zarfı ve argüman şemasını doğrular; köprünün
anlamsal doğrulaması (oturum, revision, referans çözümü, epoch, bilet) Desktop'ta kalır.
Desktop tarafındaki eşi: desktop/src/browser-jsonl-contract.js. İki taraf aynı vaka dosyasıyla
(device-agent/tests/fixtures/browser_jsonl_cases.json) sınanır.

İstek (Agent → Desktop, stdout):
    {"kind": "browser_request", "v": 1, "request_id": <32 hex>, "session_id": <sohbet>,
     "turn_id": <tur belirteci>, "tool": <7 araçtan biri>, "arguments": {...}}
Yanıt (Desktop → Agent, stdin):
    {"type": "browser_response", "v": 1, "request_id": <aynı>, "ok": true, "result": {...}}
    {"type": "browser_response", "v": 1, "request_id": <aynı>, "ok": false, "error": <kod>}
"""
from __future__ import annotations

import json
import re

from .browser_authorization import RESERVED_BROWSER_TOOLS as BROWSER_TOOLS
from .browser_semantic_contract import SEMANTIC_TOOLS, valid_semantic_arguments

VERSION = 1
REQUEST_KIND = "browser_request"
RESPONSE_TYPE = "browser_response"
MAX_REQUEST_BYTES = 8 * 1024
MAX_RESPONSE_BYTES = 1024 * 1024
_HEX32 = re.compile(r"[a-f0-9]{32}")
_HEX48 = re.compile(r"[a-f0-9]{48}")
_TURN = re.compile(r"[A-Za-z0-9_-]{16,64}")
# Sohbet kimliği ASCII'dir (UUID, 'new', 'local'): iki dilde uzunluk ölçümü aynıdır.
_CHAT = re.compile(r"[A-Za-z0-9._:-]{1,128}")
# Köprünün approvedOrigins biçimi (URL.origin): küçük harf, yalnızca https, yol/sorgu yok.
_ORIGIN = re.compile(r"https://(?:[a-z0-9-]{1,63}\.)*[a-z0-9-]{1,63}(?::[0-9]{1,5})?")
_ERROR = re.compile(r"[A-Za-z_]{3,64}")
_MAX_SAFE = 2 ** 53 - 1
_MAX_DEPTH = 32
# Navigasyon referansı türleri: kullanıcı URL referansı (32 hex), sayfa bağlantısı (48 hex),
# önceden onaylanmış origin (gerçek https origin). Anlamsal çözüm köprüdedir.
_NAV_REFS = {"user_url_ref": _HEX32, "link_id": _HEX48, "origin_root": _ORIGIN}


def _integral(v) -> bool:
    """JSON'daki tam sayı değeri, iki dilde aynı anlam: JS 1 ile 1.0'ı ayırt edemez. int ya da
    tam sayı değerli float kabul edilir; bool ve güvenli aralık dışı değerler reddedilir."""
    if isinstance(v, bool):
        return False
    if isinstance(v, int):
        return -_MAX_SAFE <= v <= _MAX_SAFE
    return isinstance(v, float) and v == v and v not in (float("inf"), float("-inf")) \
        and v.is_integer() and -_MAX_SAFE <= v <= _MAX_SAFE


def _rev(v) -> bool:
    return _integral(v) and v >= 0


def _sid(v) -> bool:
    return isinstance(v, str) and _HEX32.fullmatch(v) is not None


def valid_arguments(tool: str, args) -> bool:
    """Araç başına kapalı şema (köprünün invokeInternal şemasıyla uyumlu, daha katı)."""
    if not isinstance(tool, str) or tool not in BROWSER_TOOLS or not isinstance(args, dict):
        return False
    if tool in SEMANTIC_TOOLS:
        return valid_semantic_arguments(tool, args)
    keys = set(args)
    if tool == "browser_open":
        return keys == {"channel"} and args["channel"] in ("chrome", "msedge")
    if tool == "browser_close":
        return keys <= {"session_id", "revision"} and ("session_id" not in args or _sid(args["session_id"])) \
            and ("revision" not in args or _rev(args["revision"]))
    if tool == "browser_navigate":
        refs = keys & set(_NAV_REFS)
        if not (len(keys) == 3 and len(refs) == 1 and keys - refs == {"session_id", "revision"}):
            return False
        ref = next(iter(refs))
        return _sid(args["session_id"]) and _rev(args["revision"]) \
            and isinstance(args[ref], str) and len(args[ref]) <= 262 and _NAV_REFS[ref].fullmatch(args[ref]) is not None
    if tool == "browser_tabs":
        base = _sid(args.get("session_id")) and _rev(args.get("revision"))
        if args.get("action") == "list":
            return base and keys == {"action", "session_id", "revision"}
        if args.get("action") == "select":
            return base and keys == {"action", "session_id", "revision", "tab_id"} and _sid(args.get("tab_id"))
        return False
    # browser_snapshot, browser_read_text, browser_request_takeover
    return keys == {"session_id", "revision"} and _sid(args["session_id"]) and _rev(args["revision"])


def _well_formed(value, depth: int = 0) -> bool:
    """Standart JSON ve iki dilde aynı değer: düz nesne/dizi, sonlu sayı, güvenli tam sayı,
    iyi biçimli Unicode (yalnız surrogate yok), sınırlı derinlik."""
    if depth > _MAX_DEPTH:
        return False
    if value is None or isinstance(value, bool):
        return True
    if isinstance(value, int):
        return -_MAX_SAFE <= value <= _MAX_SAFE
    if isinstance(value, float):
        # Sonlu olmalı; tam sayı değerliyse güvenli aralıkta olmalı (JS Number.isSafeInteger eşi).
        if value != value or value in (float("inf"), float("-inf")):
            return False
        return not value.is_integer() or -_MAX_SAFE <= value <= _MAX_SAFE
    if isinstance(value, str):
        try:
            value.encode("utf-8")
            return True
        except UnicodeEncodeError:
            return False
    if isinstance(value, list):
        return all(_well_formed(v, depth + 1) for v in value)
    if isinstance(value, dict):
        return all(isinstance(k, str) and _well_formed(k, depth) and _well_formed(v, depth + 1) for k, v in value.items())
    return False


def _js_number(x) -> str:
    """ECMAScript Number::toString çıktısı (JSON.stringify sayı biçimi). Python repr'i en kısa
    gidiş-dönüş rakamlarını verir (JS ile aynı); yalnızca ondalık/üstel yazım kuralı farklıdır
    (Python 1.0/1e-07/1e+16, JS 1/1e-7/10000000000000000)."""
    from decimal import Decimal
    if x == 0:
        return "0"
    sign = "-" if x < 0 else ""
    t = Decimal(repr(abs(float(x))) if isinstance(x, float) else str(abs(x))).normalize().as_tuple()
    digits = "".join(map(str, t.digits))
    k = len(digits)
    n = k + t.exponent  # değer = 0.d1..dk × 10^n
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        body = (digits[0] + ("." + digits[1:] if k > 1 else "")) + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + body


def _js_json_len(value) -> int:
    """JS JSON.stringify(value) çıktısının UTF-8 bayt uzunluğu. Bayt sınırı iki tarafta aynı
    standart serileştirme üzerinden ölçülür (tel çerçevesini üreten Desktop JS'tir). Metin
    kaçışları iyi biçimli Unicode için iki dilde aynıdır."""
    if value is None:
        return 4
    if value is True:
        return 4
    if value is False:
        return 5
    if isinstance(value, (int, float)):
        return len(_js_number(value))
    if isinstance(value, str):
        return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
    if isinstance(value, list):
        return 2 + max(len(value) - 1, 0) + sum(_js_json_len(v) for v in value)
    if isinstance(value, dict):
        return 2 + max(len(value) - 1, 0) + sum(_js_json_len(k) + 1 + _js_json_len(v) for k, v in value.items())
    raise TypeError("not JSON")


def _size_ok(obj, limit: int) -> bool:
    try:
        return _js_json_len(obj) <= limit
    except (TypeError, ValueError):
        return False


def valid_request(obj) -> bool:
    # Geçersiz girdi hiçbir koşulda istisna fırlatmaz (F-D1-02): yalnızca False döner.
    try:
        return _valid_request(obj)
    except (TypeError, ValueError, AttributeError, KeyError):
        return False


def _valid_request(obj) -> bool:
    if not isinstance(obj, dict) or set(obj) != {"kind", "v", "request_id", "session_id", "turn_id", "tool", "arguments"}:
        return False
    return (obj["kind"] == REQUEST_KIND and _integral(obj["v"]) and obj["v"] == VERSION
            and isinstance(obj["request_id"], str) and _HEX32.fullmatch(obj["request_id"]) is not None
            and isinstance(obj["session_id"], str) and _CHAT.fullmatch(obj["session_id"]) is not None
            and isinstance(obj["turn_id"], str) and _TURN.fullmatch(obj["turn_id"]) is not None
            and valid_arguments(obj["tool"], obj["arguments"]) and _size_ok(obj, MAX_REQUEST_BYTES))


def build_request(request_id: str, session_id: str, turn_id: str, tool: str, arguments: dict) -> dict:
    obj = {"kind": REQUEST_KIND, "v": VERSION, "request_id": request_id, "session_id": session_id,
           "turn_id": turn_id, "tool": tool, "arguments": dict(arguments)}
    if not valid_request(obj):
        raise ValueError("BROWSER_INVALID_REQUEST")
    return obj


def parse_response(obj):
    """Geçerli yanıtsa sözlük, değilse None. Ek alan, yanlış tip veya aşırı boyut kabul edilmez."""
    try:
        return _parse_response(obj)
    except (TypeError, ValueError, AttributeError, KeyError):
        return None


def _parse_response(obj):
    if not isinstance(obj, dict) or obj.get("type") != RESPONSE_TYPE or not _integral(obj.get("v")) or obj.get("v") != VERSION:
        return None
    if not isinstance(obj.get("request_id"), str) or _HEX32.fullmatch(obj["request_id"]) is None:
        return None
    if obj.get("ok") is True:
        if set(obj) != {"type", "v", "request_id", "ok", "result"} or not isinstance(obj["result"], dict):
            return None
    elif obj.get("ok") is False:
        if set(obj) != {"type", "v", "request_id", "ok", "error"} or not isinstance(obj["error"], str) \
                or _ERROR.fullmatch(obj["error"]) is None:
            return None
    else:
        return None
    # Derinlik iki tarafta da result'tan ölçülür (JS wellFormed(result) eşi); zarf alanları
    # yukarıda tek tek doğrulandı.
    body = obj["result"] if obj["ok"] is True else obj["error"]
    return obj if _well_formed(body) and _size_ok(obj, MAX_RESPONSE_BYTES) else None
