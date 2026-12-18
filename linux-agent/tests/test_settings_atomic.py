import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from mcptoai_linux import config
from mcptoai_linux.relay_client import RelayClient


@pytest.fixture
def settings_file(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "config_dir", lambda: tmp_path)
    return tmp_path / "settings.json"


@pytest.mark.parametrize("raw", [b"{broken", b"[]", b"\xff", b'{"bad": NaN}'])
def test_corrupt_file_preserved(settings_file, raw):
    settings_file.write_bytes(raw)
    with pytest.raises(ValueError, match="settings_corrupt"):
        config.save_user_settings({"model": "new"})
    assert settings_file.read_bytes() == raw


def test_unreadable_file_preserved(settings_file, monkeypatch):
    settings_file.write_bytes(b'{"model":"original"}')
    cls = type(settings_file)
    original = cls.read_text
    def denied(self, *args, **kwargs):
        if self == settings_file:
            raise PermissionError("fixture")
        return original(self, *args, **kwargs)
    monkeypatch.setattr(cls, "read_text", denied)
    with pytest.raises(ValueError, match="settings_corrupt"):
        config.save_user_settings({"model": "new"})
    assert settings_file.read_bytes() == b'{"model":"original"}'


def test_patch_preserves_other_keys(settings_file):
    settings_file.write_text('{"history_provider":"local","model":"old"}')
    config.save_user_settings({"model": "new"})
    assert json.loads(settings_file.read_text()) == {"history_provider": "local", "model": "new"}


def test_two_writers_merge(settings_file):
    settings_file.write_text('{"original":true}')
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda i: config.save_user_settings({f"writer_{i}": i}), range(16)))
    assert json.loads(settings_file.read_text()) == {"original": True, **{f"writer_{i}": i for i in range(16)}}


@pytest.mark.parametrize("kind", ["activity", "media"])
def test_relay_stale_snapshot_cannot_overwrite(settings_file, monkeypatch, kind):
    settings_file.write_text('{"history_provider":"local","model":"fresh"}')
    calls = []
    real = config.save_user_settings
    def capture(changes):
        calls.append(dict(changes))
        return real(changes)
    monkeypatch.setattr(config, "save_user_settings", capture)
    client = SimpleNamespace(cfg=config.Settings(user_settings={"history_provider":"mcptoai","model":"stale"}),
                             sessions={}, _send=AsyncMock(), _send_media_settings=AsyncMock())
    if kind == "activity":
        asyncio.run(RelayClient._handle_activity_settings(client, {"request_id":"test","action":"set_recording","enabled":False}))
        expected = {"activity_recording_enabled":False}
    else:
        asyncio.run(RelayClient._update_media_settings(client, {"replicate_image_model":"fixture/model"}))
        expected = {"replicate_image_model":"fixture/model"}
    assert calls == [expected]
    assert json.loads(settings_file.read_text()) == {"history_provider":"local","model":"fresh",**expected}
