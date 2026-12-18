"""Read-only browser capability; independent of generic MCP configuration.

Windows is Off unless the native user-only ACL is verified. No
enable API, CLI, model registration or live transport is defined here.
"""
from __future__ import annotations

import json
import os
import stat
import re
from datetime import datetime
from pathlib import Path

OFF = (False, None)
SOURCES = {"desktop", "web", "relay", "cloud", "cli", "model"}
MAX_GENERATION = 2**53 - 1


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate permission field")
        result[key] = value
    return result


def read_browser_permission(root: Path, *, model: bool = False) -> tuple[bool, int | None]:
    windows = os.name == "nt"
    if windows:
        root = root / "browser-private"
    file = root / ("browser-model-permission.json" if model else "browser-permission.json")
    try:
        if os.path.lexists(str(file) + ".lock"):
            return OFF
        if windows:
            from .browser_windows_boundary import read_private_bytes
            raw = read_private_bytes(file, 4096)
        else:
            parent = root.lstat()
            if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o022:
                return OFF
            fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 4096:
                    return OFF
                raw = stream.read(4097)
        if len(raw) > 4096:
            return OFF
        data = json.loads(raw, object_pairs_hook=_unique)
        if not isinstance(data, dict) or set(data) != {"enabled", "generation", "updated_by", "updated_at"}:
            return OFF
        if json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8") != raw:
            return OFF
        enabled, generation, source = data["enabled"], data["generation"], data["updated_by"]
        if type(enabled) is not bool or type(generation) is not int or not 1 <= generation <= MAX_GENERATION:
            return OFF
        if source not in SOURCES or enabled and source != "desktop":
            return OFF
        timestamp = data["updated_at"]
        if not isinstance(timestamp, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", timestamp):
            return OFF
        datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if os.path.lexists(str(file) + ".lock"):
            return OFF
        return enabled, generation
    except FileNotFoundError:
        return False, 0
    except Exception:
        # Native ACL/API failures must never be interpreted as permission.
        return OFF
