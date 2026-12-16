import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pytest
from mcptoai_core import user_settings as u


def test_dead_owner_recovered(tmp_path):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    child = subprocess.Popen([sys.executable, "-c", "pass"])
    pid = child.pid
    child.wait()
    lock.write_text(json.dumps({"pid": pid, "utc": "2000-01-01T00:00:00Z", "token": "dead"}))
    assert u.update_user_settings(path, {"ok": True}) == {"ok": True}
    assert not lock.exists()


def test_live_owner_times_out(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    lock.write_text(json.dumps({"pid": os.getpid(), "utc": "2000-01-01T00:00:00Z", "token": "live", "start": u._process_identity(os.getpid())[1]}))
    original = lock.read_bytes()
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 0.15, raising=False)
    with pytest.raises(TimeoutError, match="settings_lock_timeout"):
        u.update_user_settings(path, {"bad": True})
    assert lock.read_bytes() == original
    assert not path.exists()


def test_two_processes(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text('{"original":true}')
    script = """import sys,time
from pathlib import Path
from mcptoai_core.user_settings import update_user_settings
p=Path(sys.argv[1])
while not p.with_name('go').exists(): time.sleep(.01)
for i in range(12): update_user_settings(p,{sys.argv[2]+str(i):i})
"""
    children = [subprocess.Popen([sys.executable, "-c", script, str(path), k]) for k in ("a", "b")]
    try:
        path.with_name("go").touch()
        for child in children:
            assert child.wait(timeout=30) == 0
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait()
    assert json.loads(path.read_text()) == {"original": True, **{k+str(i):i for k in ("a","b") for i in range(12)}}
    assert not path.with_name("settings.json.lock").exists()


def test_replace_retry(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    real = os.replace
    calls = []
    def flaky(src, dst):
        calls.append(1)
        if len(calls) < 3:
            raise PermissionError("sharing violation")
        return real(src, dst)
    monkeypatch.setattr(u, "_WINDOWS", True, raising=False)
    monkeypatch.setattr(u.os, "replace", flaky)
    assert u.update_user_settings(path, {"ok": True}) == {"ok": True}
    assert len(calls) == 3


def test_reused_live_pid_recovered(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    # Gerçek yaşayan PID, fakat önceki süreç örneğine ait başlangıç kimliği.
    lock.write_text(json.dumps({"pid": os.getpid(), "utc": "2000-01-01T00:00:00Z",
                                "token": "reused", "start": "0"}))
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 0.3)
    assert u.update_user_settings(path, {"ok": True}) == {"ok": True}
    assert not lock.exists()


def _sharing_violation(monkeypatch, failures):
    # Windows'ta başka bir handle açıkken silme PermissionError (WinError 32) verir.
    real = Path.unlink
    left = {"n": failures}
    def flaky(self, *args, **kwargs):
        if self.name == "settings.json.lock" and left["n"] > 0:
            left["n"] -= 1
            raise PermissionError(32, "sharing violation (fixture)")
        return real(self, *args, **kwargs)
    monkeypatch.setattr(Path, "unlink", flaky)
    monkeypatch.setattr(u, "_WINDOWS", True)
    return left


def test_windows_release_survives_sharing_violation(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    left = _sharing_violation(monkeypatch, 3)
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 0.5, raising=False)
    assert u.update_user_settings(path, {"a": 1}) == {"a": 1}
    assert left["n"] == 0, "the fixture really blocked the release"
    assert not path.with_name("settings.json.lock").exists(), "lock is released, not orphaned"
    assert u.update_user_settings(path, {"b": 2}) == {"a": 1, "b": 2}, "the next writer does not time out"


def test_undeletable_lock_is_marked_released_and_taken_over(tmp_path, monkeypatch):
    # Silme uzun süre engellenirse (ör. antivirüs) kilit "bırakıldı" olarak işaretlenir; sonraki
    # yazıcı, sahibi yaşıyor olsa bile bu kaydı devralır. Yazımlar süresiz durmaz.
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    left = _sharing_violation(monkeypatch, 10_000)
    monkeypatch.setattr(u, "UNLINK_RETRY_SECONDS", 0.05, raising=False)
    assert u.update_user_settings(path, {"a": 1}) == {"a": 1}
    record = json.loads(lock.read_text())
    assert record["released"] is True and record["pid"] == os.getpid()
    left["n"] = 0  # engel kalktı
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 2, raising=False)
    assert u.update_user_settings(path, {"b": 2}) == {"a": 1, "b": 2}
    assert not lock.exists()


def test_release_failure_is_reported_when_lock_can_be_neither_deleted_nor_marked(tmp_path, monkeypatch):
    path = tmp_path / "settings.json"
    _sharing_violation(monkeypatch, 10_000)
    monkeypatch.setattr(u, "UNLINK_RETRY_SECONDS", 0.05, raising=False)
    def cannot_write(*_args):
        raise PermissionError(5, "access denied (fixture)")
    monkeypatch.setattr(u, "_mark_released", cannot_write)
    with pytest.raises(OSError, match="settings_lock_release_failed"):
        u.update_user_settings(path, {"a": 1})
    assert json.loads(path.read_text()) == {"a": 1}, "the write itself completed before the release failed"


def test_released_marker_never_hides_another_owners_lock(tmp_path):
    # İşaretleme yalnızca hâlâ kendi kaydımızsa yapılır.
    lock = tmp_path / "settings.json.lock"
    other = json.dumps({"pid": os.getpid(), "utc": "x", "token": "other", "start": "s"}).encode()
    lock.write_bytes(other)
    u._mark_released(lock, json.dumps({"pid": os.getpid(), "utc": "x", "token": "mine", "start": "s"}).encode())
    assert lock.read_bytes() == other


def test_threads_with_concurrent_reaper_reads_complete(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / "settings.json"
    path.write_text("{}")
    _sharing_violation(monkeypatch, 40)
    # Kısa yeniden deneme süresi: bazı bırakmalar "bırakıldı" işaretleme ve devralma yolundan geçer.
    monkeypatch.setattr(u, "UNLINK_RETRY_SECONDS", 0.05, raising=False)
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 10, raising=False)
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda i: u.update_user_settings(path, {f"w{i}": i}), range(16)))
    assert json.loads(path.read_text()) == {f"w{i}": i for i in range(16)}


def test_two_reapers_cannot_claim_the_same_released_lock(tmp_path, monkeypatch):
    # .reap-<token> O_CREAT|O_EXCL sahiplenmesi atomiktir: iki bekleyen aynı released
    # kaydı görse bile yalnızca biri claim dosyasını oluşturabilir. Kazanan, silmeden önce
    # lock bytes'ını tekrar okuyarak hâlâ aynı kaydı devraldığını doğrular.
    from concurrent.futures import ThreadPoolExecutor
    import threading

    lock = tmp_path / "settings.json.lock"
    token = "releasedrace"
    lock.write_text(json.dumps({"pid": os.getpid(), "token": token, "released": True}))
    claim_name = lock.name + ".reap-" + token
    real_open = os.open
    claim_created = threading.Event()
    release_first = threading.Event()
    successes = []
    guard = threading.Lock()

    def delayed_open(path, flags, mode=0o777):
        fd = real_open(path, flags, mode)
        if Path(path).name == claim_name:
            with guard:
                successes.append(1)
            claim_created.set()
            release_first.wait(timeout=2)
        return fd

    monkeypatch.setattr(u.os, "open", delayed_open)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(u._recover_dead_lock, lock)
        assert claim_created.wait(timeout=2)
        second = pool.submit(u._recover_dead_lock, lock)
        second.result(timeout=2)
        release_first.set()
        first.result(timeout=2)

    assert len(successes) == 1, "only one reaper may own the atomic claim"
    assert not lock.exists()
    assert not lock.with_name(claim_name).exists()


def test_waiting_writer_checks_a_live_owner_at_most_once_per_second(tmp_path, monkeypatch):
    # macOS'ta kimlik sorgusu (ps) pahalıdır: bekleyen yazıcı yaşayan sahibi her 50 ms'de değil,
    # kayıt değişmedikçe en fazla saniyede bir kontrol eder.
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    owner = os.getppid()
    real = u._process_identity
    assert real(owner)[0] == "live"
    lock.write_text(json.dumps({"pid": owner, "utc": "2000-01-01T00:00:00Z", "token": "liveparent", "start": real(owner)[1]}))
    calls = []
    monkeypatch.setattr(u, "_process_identity", lambda pid: (calls.append(pid), real(pid))[1])
    monkeypatch.setattr(u, "LOCK_TIMEOUT", 1.3, raising=False)
    with pytest.raises(TimeoutError, match="settings_lock_timeout"):
        u.update_user_settings(path, {"a": 1})
    assert 1 <= calls.count(owner) <= 3, calls.count(owner)


def test_own_identity_is_computed_once_per_process(tmp_path, monkeypatch):
    real = u._process_identity
    calls = []
    monkeypatch.setattr(u, "_process_identity", lambda pid: (calls.append(pid), real(pid))[1])
    for i in range(5):
        u.update_user_settings(tmp_path / "settings.json", {f"k{i}": i})
    assert calls.count(os.getpid()) <= 1, calls


def test_same_process_lock_owner_uses_verified_cached_identity(tmp_path, monkeypatch):
    start = u._own_identity()
    calls = []
    real = u._process_identity
    monkeypatch.setattr(u, "_process_identity", lambda pid: (calls.append(pid), real(pid))[1])
    assert not u._owner_stale({"pid": os.getpid(), "start": start})
    assert u._owner_stale({"pid": os.getpid(), "start": "different-process"})
    assert calls == []
