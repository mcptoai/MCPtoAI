"""Kullanıcı ayarları için süreçler arası atomik güncelleme."""
from __future__ import annotations

import errno
import subprocess
import sys
import json
import os
import tempfile
import uuid
from datetime import datetime, timezone
import time
from pathlib import Path


class SettingsCorrupt(ValueError):
    """Mevcut ayar dosyası güvenli biçimde okunamadı."""


LOCK_TIMEOUT = 30.0
_WINDOWS = os.name == "nt"
# Windows'ta başka bir handle (ör. kilidi okuyan bekleyen yazıcı) açıkken silme
# PermissionError (WinError 32) verir. Silme bu süre boyunca kısa aralıklarla denenir.
UNLINK_RETRY_SECONDS = 2.0
# Bekleyen yazıcı, kayıt değişmedikçe kilit sahibini en fazla bu aralıkla kontrol eder (macOS'ta kimlik
# sorgusu bir `ps` süreci başlatır; her 50 ms'de bir çalıştırmak kilit el değiştirmesini yavaşlatır).
STALE_CHECK_INTERVAL = 1.0
_OWN_IDENTITY = None  # (pid, başlangıç kimliği); fork sonrası alt süreç kendi kimliğini yeniden hesaplar


def _own_identity():
    global _OWN_IDENTITY
    pid = os.getpid()
    if _OWN_IDENTITY is None or _OWN_IDENTITY[0] != pid:
        state, start = _process_identity(pid)
        if state != "live" or not start:
            raise OSError("settings_lock_identity_unknown")
        _OWN_IDENTITY = (pid, start)
    return _OWN_IDENTITY[1]


def _unlink_with_retry(path):
    """Dosyayı siler; Windows paylaşım ihlalinde sınırlı süre yeniden dener.
    Başarılıysa ya da dosya zaten yoksa True, süre dolarsa False döner."""
    deadline = time.monotonic() + UNLINK_RETRY_SECONDS
    while True:
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return True
        except PermissionError:
            if not _WINDOWS or time.monotonic() >= deadline:
                return False
            time.sleep(0.02)


def _mark_released(lock_path, record):
    """Silinemeyen kilidi "bırakıldı" kaydıyla işaretler (yalnızca hâlâ kendi kaydımızsa).

    Windows'ta başka bir handle (ör. antivirüs ya da kilidi okuyan bekleyen yazıcı) açıkken silme
    engellenir ama yazma genellikle mümkündür. Bekleyen yazıcılar bu kaydı bayat sayıp devralır;
    böylece yaşayan bir sürecin adına kalmış kilit tüm ayar yazımlarını süresiz durdurmaz."""
    token = json.loads(record)["token"]
    released = json.dumps({"pid": os.getpid(), "token": token, "released": True}).encode("utf-8")
    with open(lock_path, "r+b") as stream:
        if stream.read() != record:
            return
        stream.seek(0)
        stream.write(released)
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())


def _release_lock(lock_path, record):
    # Yalnızca kendi token'ımıza ait kilidi kaldır. Silinemezse "bırakıldı" olarak işaretle;
    # o da olmazsa sessizce bırakma: yaşayan sahibin kilidi devralınmaz, yazımlar durur.
    try:
        if lock_path.read_bytes() != record:
            return
    except FileNotFoundError:
        return
    if _unlink_with_retry(lock_path):
        return
    try:
        _mark_released(lock_path, record)
        return
    except (OSError, ValueError, KeyError):
        pass
    raise OSError("settings_lock_release_failed")


def _process_identity(pid):
    # Sonuç: (durum, başlangıç kimliği). Belirsizlik asla bayat sayılmaz.
    if type(pid) is not int or not 0 < pid <= 0x7fffffff:
        return "unknown", None
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k.OpenProcess.restype = wintypes.HANDLE
        k.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k.WaitForSingleObject.restype = wintypes.DWORD
        k.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
        k.GetProcessTimes.restype = wintypes.BOOL
        k.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = k.OpenProcess(0x101000, False, pid)
        if not handle:
            return ("dead" if ctypes.get_last_error() == 87 else "unknown"), None
        try:
            status = k.WaitForSingleObject(handle, 0)
            if status == 0:
                return "dead", None
            if status != 258:
                return "unknown", None
            created, exited, kernel, user = (wintypes.FILETIME() for _ in range(4))
            if not k.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited),
                                     ctypes.byref(kernel), ctypes.byref(user)):
                return "unknown", None
            return "live", str((created.dwHighDateTime << 32) | created.dwLowDateTime)
        finally:
            k.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return "dead", None
    except OSError:
        return "unknown", None
    try:
        if sys.platform.startswith("linux"):
            fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            return "live", fields[19]
        if sys.platform == "darwin":
            # Sabit C locale: Node tarafında aynı lstart metni kullanılmalıdır.
            result = subprocess.run(["/bin/ps", "-o", "lstart=", "-p", str(pid)],
                                    capture_output=True, text=True, timeout=2,
                                    env={**os.environ, "LC_ALL": "C", "TZ": "UTC"})
            if result.returncode == 0 and result.stdout.strip():
                return "live", " ".join(result.stdout.split())
    except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
        pass
    return "unknown", None


def _owner_stale(record):
    # Sahibi tarafından "bırakıldı" olarak işaretlenmiş (silinememiş) kilit devralınır.
    if record.get("released") is True:
        return True
    pid = record["pid"]
    # Kendi süreç kimliğimiz değişmez; aynı PID için tekrar ps başlatma.
    if type(pid) is int and pid == os.getpid():
        state, start = "live", _own_identity()
    else:
        state, start = _process_identity(pid)
    previous = record.get("start")
    return state == "dead" or (state == "live" and isinstance(previous, str)
                              and bool(previous) and start is not None and previous != start)


def _recover_dead_lock(lock):
    # Aynı eski kaydı yalnızca bir devralan silebilir; yeni sahibin kilidi korunur.
    try:
        raw = lock.read_bytes()
        record = json.loads(raw)
        pid, token = record["pid"], record["token"]
        if not isinstance(token, str) or not token.isalnum() or len(token) > 64:
            return
        if not _owner_stale(record):
            return
        claim = lock.with_name(lock.name + ".reap-" + token)
        fd = os.open(claim, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except (OSError, ValueError, TypeError, KeyError):
        return
    try:
        if lock.read_bytes() == raw and _owner_stale(record):
            # Silinemezse kilit yerinde kalır; bir sonraki deneme yeniden dener.
            _unlink_with_retry(lock)
    except FileNotFoundError:
        pass
    finally:
        os.close(fd)
        _unlink_with_retry(claim)


def update_user_settings(path, changes: dict) -> dict:
    """Node ile ortak protokol: settings.json.lock dosyasını O_CREAT|O_EXCL
    ile oluştur; UTF-8 JSON {pid,utc,token,start} yaz, fsync et ve kapat.
    start: Linux /proc stat alan 22 (ondalık metin), macOS C locale UTC
    ps lstart (boşluklar birleştirilir), Windows FILETIME 100 ns (ondalık metin).
    30 sn boyunca 50 ms aralıklarla bekle; aynı kilit kaydının sahibini en fazla saniyede bir
    kontrol et (yeni kayıt hemen kontrol edilir). Kendi başlangıç kimliğini süreç başına bir kez hesapla. Ölü PID veya farklı başlangıç
    kimliği kesinleşmiş PID'nin kilidini token'a özel .reap-<token> O_EXCL dosyası altında, kayıt değişmediyse
    sil. Aynı başlangıç kimliğini veya belirsiz sahibi süreye dayanarak silme; zaman aşımında
    hata ver. Geçersiz/yarım kayıt veya yarım devralma güvenli tarafta kalır.
    Kilit altında güncel JSON'u birleştir, geçici dosyayı fsync ve replace et.
    Finally içinde yalnızca kendi token'ına ait kilidi kaldır; Windows paylaşım
    ihlalinde UNLINK_RETRY_SECONDS boyunca 20 ms aralıklarla yeniden dene. Yine
    silinemezse kilidi aynı token'la {pid,token,released:true} olarak yeniden yaz
    (bekleyenler devralır); o da olmazsa settings_lock_release_failed hatası ver.
    """
    if not isinstance(changes, dict):
        raise TypeError("changes must be a dict")
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    token = uuid.uuid4().hex
    start = _own_identity()
    record = json.dumps({"pid": os.getpid(), "utc": datetime.now(timezone.utc).isoformat(),
                         "token": token, "start": start}).encode("utf-8")
    deadline = time.monotonic() + LOCK_TIMEOUT
    last_raw, last_check = None, 0.0
    while True:
        try:
            fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            # Yeni bir kayıt hemen, aynı kayıt en fazla STALE_CHECK_INTERVAL'da bir kontrol edilir.
            try:
                raw = lock_path.read_bytes()
            except OSError:
                raw = None
            now = time.monotonic()
            released = False
            if raw is not None:
                try:
                    released = json.loads(raw).get("released") is True
                except (ValueError, TypeError, AttributeError):
                    pass
            # Açıkça bırakılmış bir kilidin sahibi işi bitirmiştir; bu kayıt güvenle
            # devralınabilir ve Windows paylaşım ihlali kalkar kalkmaz yeniden denenmelidir.
            # Yaşayan/belirsiz sahipler için pahalı kimlik kontrolü yine throttle edilir.
            if raw is not None and (released or raw != last_raw or now - last_check >= STALE_CHECK_INTERVAL):
                last_raw, last_check = raw, now
                _recover_dead_lock(lock_path)
            if time.monotonic() >= deadline:
                raise TimeoutError("settings_lock_timeout")
            time.sleep(0.05)
            continue
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(record)
                stream.flush()
                os.fsync(stream.fileno())
        except BaseException:
            _unlink_with_retry(lock_path)
            raise
        break
    temporary = None
    try:
        # Kilit alındıktan sonra güncel dosyayı oku; eski bellek kopyasına güvenme.
        def reject_constant(_):
            raise ValueError("invalid JSON constant")
        try:
            current = json.loads(path.read_text(encoding="utf-8"), parse_constant=reject_constant)
            if not isinstance(current, dict):
                raise ValueError("settings must be an object")
        except FileNotFoundError as exc:
            # Kırık bağlantı veya okunamayan mevcut dosya yeni dosya sayılmaz.
            try:
                path.lstat()
            except FileNotFoundError:
                current = {}
            except OSError as error:
                raise SettingsCorrupt("settings_corrupt") from error
            else:
                raise SettingsCorrupt("settings_corrupt") from exc
        except (OSError, ValueError) as exc:
            raise SettingsCorrupt("settings_corrupt") from exc
        current.update(changes)
        # Serileştirme başarısızsa mevcut dosyaya hiç dokunulmaz.
        payload = json.dumps(current, indent=2, allow_nan=False).encode("utf-8")
        tmp_fd, temporary = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
        with os.fdopen(tmp_fd, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        # Windows'ta kısa süreli paylaşım ihlallerine sınırlı tolerans.
        for attempt in range(6 if _WINDOWS else 1):
            try:
                os.replace(temporary, path)
                break
            except PermissionError:
                if not _WINDOWS or attempt == 5:
                    raise
                time.sleep(0.05)
        temporary = None
        return current
    finally:
        try:
            if temporary is not None:
                Path(temporary).unlink(missing_ok=True)
        finally:
            _release_lock(lock_path, record)
