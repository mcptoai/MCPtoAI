"""Locally requested Stop/OTA is distinct from unexpected SIGTERM.

Only the owning Desktop session can create the user-scoped marker. A marker is
consumed once and accepted only for the exact running PID within 30 seconds.
No remote network API can write it; it contains no credentials.
"""
from __future__ import annotations
import json
import os
import time
from .paths import config_dir

def consume_for_pid(pid: int, now: float | None = None) -> bool:
    marker = config_dir() / "agent-stop-intent.json"
    consumed = False
    try:
        stat = marker.stat()
        if not hasattr(os, "getuid") or stat.st_uid != os.getuid() or stat.st_mode & 0o077:
            return False
        data = json.loads(marker.read_text(encoding="utf-8"))
        age = (time.time() if now is None else now) - float(data["created_at"])
        belongs_to_pid = int(data["pid"]) == pid
        consumed = belongs_to_pid or age < 0 or age > 30
        return belongs_to_pid and 0 <= age <= 30
    except (OSError, ValueError, TypeError, KeyError, OverflowError):
        return False
    finally:
        # Stale intent must not affect a later signal or newly started PID.
        if consumed:
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                pass
