"""Browser-only local transport primitives; no tool registration or live listener.

An independently launched service must establish OS peer identity before
reading frames. HMAC authenticates the current Desktop launch, not an OS user
different from the account owning the private key file.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import socket
import stat
import struct
import sys
import tempfile
import time
from pathlib import Path

KEY_BYTES = 32
MAX_FRAME = 4096
DOMAIN = b"MCPtoAI/browser-channel/v1\0"


class ChannelRejected(PermissionError):
    pass


def peer_uid(conn: socket.socket) -> int:
    if conn.family != socket.AF_UNIX:
        raise ChannelRejected("BROWSER_PEER_TRANSPORT")
    if sys.platform == "linux":
        _, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
        return uid
    if sys.platform == "darwin":
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        func = libc.getpeereid
        func.argtypes = [ctypes.c_int, ctypes.POINTER(ctypes.c_uint32), ctypes.POINTER(ctypes.c_uint32)]
        func.restype = ctypes.c_int
        uid, gid = ctypes.c_uint32(), ctypes.c_uint32()
        if func(conn.fileno(), ctypes.byref(uid), ctypes.byref(gid)) != 0:
            raise ChannelRejected("BROWSER_PEER_UNVERIFIED")
        return uid.value
    raise ChannelRejected("BROWSER_PEER_UNVERIFIED")


def verify_unix_peer(conn: socket.socket) -> int:
    try:
        uid = peer_uid(conn)
        if uid != os.getuid():
            raise ChannelRejected("BROWSER_PEER_MISMATCH")
        return uid
    except Exception:
        close = getattr(conn, "close", None)
        if close is not None:
            close()
        raise ChannelRejected("BROWSER_PEER_REJECTED") from None


def private_directory(root: Path) -> None:
    try:
        root.mkdir(mode=0o700, parents=False, exist_ok=True)
    except FileExistsError:
        pass
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")


def endpoint_path(root: Path) -> Path:
    endpoint = root / "browser.sock"
    limit = 104 if sys.platform == "darwin" else 108
    if len(os.fsencode(endpoint)) >= limit:
        raise ChannelRejected("BROWSER_SOCKET_PATH_TOO_LONG")
    return endpoint


def darwin_user_temp_dir() -> str:
    """Resolve the OS per-user temp directory without launching a process."""
    import ctypes
    try:
        confstr = ctypes.CDLL(None, use_errno=True).confstr
        confstr.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_size_t]
        confstr.restype = ctypes.c_size_t
        name = 65537  # _CS_DARWIN_USER_TEMP_DIR
        size = confstr(name, None, 0)
        if not 1 < size <= 4096:
            raise ValueError("invalid confstr size")
        buf = ctypes.create_string_buffer(size)
        actual = confstr(name, buf, size)
        if actual != size or buf.raw[-1:] != b"\0" or not buf.value:
            raise ValueError("invalid confstr result")
        base = os.fsdecode(buf.value)
        if not os.path.isabs(base) or base == "/tmp":
            raise ValueError("invalid OS temp directory")
        return base
    except Exception:
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED") from None


def default_unix_root() -> Path:
    if sys.platform == "darwin":
        base = darwin_user_temp_dir()
    else:
        base = os.environ.get("XDG_RUNTIME_DIR")
        if not base:
            candidate = Path("/run/user") / str(os.getuid())
            try:
                info = candidate.lstat()
            except FileNotFoundError:
                base = "/tmp"
            else:
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                    raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
                base = str(candidate)
    if not os.path.isabs(base):
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    if base != "/tmp":
        info = Path(base).lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    return Path(base) / ("mcptoai-browser-" + str(os.getuid()))


def verify_endpoint(root: Path) -> Path:
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    endpoint = endpoint_path(root)
    info = endpoint.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    return endpoint


def bind_unix(root: Path) -> socket.socket:
    endpoint = endpoint_path(root)
    private_directory(root)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    bound = False
    try:
        # Never unlink an existing endpoint automatically.
        server.bind(str(endpoint))
        bound = True
        os.chmod(endpoint, 0o600)
        verify_endpoint(root)
        server.listen(4)
        return server
    except Exception:
        server.close()
        if bound:
            endpoint.unlink(missing_ok=True)
        raise


def rotate_posix_key(root: Path) -> bytes:
    private_directory(root)
    key = secrets.token_bytes(KEY_BYTES)
    fd, name = tempfile.mkstemp(prefix=".key-", dir=root)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(key)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, root / "browser.key")
    finally:
        Path(name).unlink(missing_ok=True)
    return key


def read_posix_key(root: Path) -> bytes:
    private_directory(root)
    fd = os.open(root / "browser.key", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != KEY_BYTES:
            raise ChannelRejected("BROWSER_KEY_UNVERIFIED")
        key = f.read(KEY_BYTES + 1)
    if len(key) != KEY_BYTES:
        raise ChannelRejected("BROWSER_KEY_UNVERIFIED")
    return key


def _body(seq: int, kind: str, payload: str) -> bytes:
    if type(seq) is not int or not 1 <= seq <= 2**53 - 1:
        raise ChannelRejected("BROWSER_SEQUENCE")
    if kind not in {"heartbeat", "command"} or not isinstance(payload, str) or len(payload.encode("utf-8")) > 2048:
        raise ChannelRejected("BROWSER_FRAME")
    return json.dumps([seq, kind, payload], ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def sign_frame(key: bytes, seq: int, kind: str, payload: str = "") -> bytes:
    if type(key) is not bytes or len(key) != KEY_BYTES:
        raise ChannelRejected("BROWSER_KEY_UNVERIFIED")
    body = _body(seq, kind, payload)
    mac = hmac.new(key, DOMAIN + body, hashlib.sha256).hexdigest()
    return json.dumps({"seq": seq, "kind": kind, "payload": payload, "mac": mac}, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _unique(pairs):
    result = {}
    for k, v in pairs:
        if k in result:
            raise ChannelRejected("BROWSER_FRAME")
        result[k] = v
    return result


class ChannelState:
    """One state per independently launched Agent, not per connection.

    Caller must serialize access. The service must drive expire() even when no
    frames arrive; the callback invalidates real tickets and pending approvals.
    """
    def __init__(self, read_key, invalidate, *, interval=5, clock=time.monotonic):
        if interval <= 0:
            raise ValueError("heartbeat interval")
        self.read_key = read_key
        self.invalidate = invalidate
        self.interval = interval
        self.clock = clock
        self.key = None
        self.last_seq = 0
        self.last_heartbeat = None
        self.expired = False

    def _reset(self):
        self.last_heartbeat = None
        self.invalidate()

    def _refresh_key(self):
        try:
            key = self.read_key()
            if type(key) is not bytes or len(key) != KEY_BYTES:
                raise ValueError()
        except Exception:
            if self.key is not None and not self.expired:
                self.expired = True
                self._reset()
            # Do not reset sequence on temporary key read failure. A previously
            # observed key may not regain replay authority after a transient error.
            raise ChannelRejected("BROWSER_KEY_UNVERIFIED") from None
        if self.key is None or not hmac.compare_digest(self.key, key):
            self._reset()
            self.key = key
            self.last_seq = 0
            self.expired = False
        return key

    def expire(self):
        self._refresh_key()
        if self.last_heartbeat is not None and self.clock() - self.last_heartbeat >= 3 * self.interval:
            self.expired = True
            self._reset()
        return self.last_heartbeat is not None and not self.expired

    def accept(self, frame: bytes):
        key = self._refresh_key()
        if len(frame) > MAX_FRAME:
            raise ChannelRejected("BROWSER_FRAME")
        try:
            data = json.loads(frame, object_pairs_hook=_unique)
            if not isinstance(data, dict) or set(data) != {"seq", "kind", "payload", "mac"}:
                raise ValueError()
            seq, kind, payload, mac = (data[k] for k in ("seq", "kind", "payload", "mac"))
            if not isinstance(mac, str) or len(mac) != 64 or not mac.isascii():
                raise ValueError()
            expected = hmac.new(key, DOMAIN + _body(seq, kind, payload), hashlib.sha256).hexdigest()
            if not hmac.compare_digest(mac, expected) or seq <= self.last_seq:
                raise ValueError()
        except (ValueError, TypeError, UnicodeError):
            raise ChannelRejected("BROWSER_AUTH_REJECTED") from None
        live = self.expire()
        # Recheck key after expiry, before accepting the authenticated message.
        if self.expired or not hmac.compare_digest(key, self.key):
            raise ChannelRejected("BROWSER_AUTH_REJECTED")
        if kind == "heartbeat" and payload == "":
            self.last_heartbeat = self.clock()
        elif kind != "command" or not live:
            raise ChannelRejected("BROWSER_LIVENESS")
        self.last_seq = seq
        return kind, payload
