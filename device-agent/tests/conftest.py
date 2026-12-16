"""Tüm testler için izolasyon: gerçek Keychain'e erişim engellenir, HOME geçici dizine taşınır."""
from __future__ import annotations

import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from vault_backends import MemoryBackend, block_real_keyring  # noqa: E402


def pytest_configure(config):
    """Windows'ta pytest dosyalarını korumalı AppData dışında tutar."""
    if sys.platform == "win32":
        from mcptoai_agent.sensitive_paths import check_path
        root = Path(__file__).resolve().parents[1]
        try:
            check_path(root, write=True)
        except PermissionError:
            # A checkout in %TEMP% may itself be inside protected AppData.
            # Use a fresh, session-owned workspace outside that tree instead.
            parent = Path.home()
            check_path(parent, write=True)
            owned = tempfile.TemporaryDirectory(prefix="mcptoai-pytest-", dir=parent)
            config._mcptoai_owned_test_root = owned
            root = Path(owned.name)
            check_path(root, write=True)
        if config.option.basetemp is None:
            config.option.basetemp = str(root / ".pytest-tmp")
        unittest_root = root / ".pytest-unittest-tmp"
        unittest_root.mkdir(exist_ok=True)
        config._mcptoai_previous_tempdir = tempfile.tempdir
        tempfile.tempdir = str(unittest_root)


def pytest_unconfigure(config):
    if hasattr(config, "_mcptoai_previous_tempdir"):
        tempfile.tempdir = config._mcptoai_previous_tempdir
    owned = getattr(config, "_mcptoai_owned_test_root", None)
    if owned is not None:
        owned.cleanup()



@pytest.fixture(autouse=True)
def isolated_vault(tmp_path, monkeypatch):
    from mcptoai_agent import secret_store
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    # Windows production config lives under %APPDATA%\MCPtoAI. Redirect it
    # into the per-test temporary home too, so tests never touch real user data.
    appdata = home / "AppData" / "Roaming"
    localappdata = home / "AppData" / "Local"
    appdata.mkdir(parents=True)
    localappdata.mkdir(parents=True)
    monkeypatch.setenv("APPDATA", str(appdata))
    monkeypatch.setenv("LOCALAPPDATA", str(localappdata))
    # The production singleton is process-wide; tests have distinct synthetic homes.
    # Start a real store afresh for each test and close its SQLite handle on teardown.
    from mcptoai_core import activity_recorder
    monkeypatch.setattr(activity_recorder, "_STORE", None)
    monkeypatch.setattr(activity_recorder, "_STORE_FAILED", False)
    block_real_keyring(monkeypatch)
    backend = MemoryBackend()
    previous = secret_store.set_backend(backend)
    try:
        yield backend
    finally:
        try:
            if activity_recorder._STORE is not None:
                activity_recorder._STORE.close()
                activity_recorder._STORE = None
        finally:
            secret_store.set_backend(previous)
