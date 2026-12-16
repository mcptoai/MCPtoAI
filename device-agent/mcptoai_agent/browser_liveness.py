"""Dedicated local heartbeat transport. No browser commands are dispatched.

Agent challenge prevents replay across Agent restarts. The Desktop signs every
heartbeat, and receives a signed acknowledgment. No secrets or frames logged.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import json
import re
import os
import secrets
import stat
import time
from pathlib import Path

from .browser_channel import (ChannelRejected, bind_unix, default_unix_root,
                              endpoint_path, verify_endpoint, verify_unix_peer)
from .policy import ToolPolicy
from .browser_managed_policy import managed_proxy_policy, CHANNELS, STATES

LOG = logging.getLogger(__name__)
INTERVAL = 5
TIMEOUT = 15
DOMAIN = b"MCPtoAI/browser-liveness/v2\0"


def tag(key: bytes, role: str, challenge: str, seq: int) -> str:
    if len(key) != 32 or role not in {"server-proof", "client-proof", "ready", "heartbeat", "ack", "policy-query-chrome", "policy-query-msedge", *("policy-result-" + c + "-" + v for c in CHANNELS for v in STATES)}:
        raise ChannelRejected("BROWSER_AUTH_REJECTED")
    return hmac.new(key, DOMAIN + f"{role}:{challenge}:{seq}".encode("ascii"), hashlib.sha256).hexdigest()


def check_tag(actual: str, expected: str) -> bool:
    return isinstance(actual, str) and len(actual) == 64 and actual.isascii() and hmac.compare_digest(actual, expected)


async def policy_reply(parts, key, challenge, seq):
    """Only a fixed channel enum, never commands, paths or registry values."""
    if len(parts) != 4 or parts[0] != "policy" or parts[1] != str(seq):
        raise ChannelRejected("BROWSER_AUTH_REJECTED")
    channel = parts[2]
    if channel not in CHANNELS or not check_tag(parts[3], tag(key, "policy-query-" + channel, challenge, seq)):
        raise ChannelRejected("BROWSER_AUTH_REJECTED")
    try:
        state = await asyncio.wait_for(asyncio.to_thread(managed_proxy_policy, channel), 2)
    except Exception:
        state = "unknown"
    if state not in STATES:
        state = "unknown"
    role = "policy-result-" + channel + "-" + state
    return f"policy {seq} {channel} {state} {tag(key, role, challenge, seq)}\n"


def read_session(root):
    file = root / "browser-session.json"
    if os.name == "nt":
        from .browser_windows_boundary import read_private_bytes, current_sid
        import win32security
        raw = read_private_bytes(file, 1024)
        sid = win32security.ConvertSidToStringSid(current_sid())
        prefix = chr(92)*2 + "." + chr(92) + "pipe" + chr(92) + "mcptoai-browser-" + hashlib.sha256(sid.encode("ascii")).hexdigest()[:32] + "-"
    else:
        verify_endpoint(root)
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > 1024:
                raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
            raw = f.read(1025)
    d = json.loads(raw)
    if not isinstance(d, dict) or set(d) != {"key", "channel_id", "endpoint"} or any(not isinstance(d[k], str) for k in ("key", "channel_id", "endpoint")) or not re.fullmatch("[0-9a-f]{64}", d["key"]) or not re.fullmatch("[0-9a-f]{32}", d["channel_id"]):
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    if os.name == "nt":
        if not d["endpoint"].startswith(prefix) or not re.fullmatch("[0-9a-f]{32}", d["endpoint"][len(prefix):]):
            raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    elif d["endpoint"] != str(endpoint_path(root)):
        raise ChannelRejected("BROWSER_CHANNEL_UNTRUSTED")
    return bytes.fromhex(d["key"]), d["channel_id"], d["endpoint"]


def transcript(line, channel_id):
    parts = line.decode("ascii").rstrip("\n").split(" ")
    if len(parts) != 3 or parts[0] != "hello" or not re.fullmatch("[0-9a-f]{64}", parts[1]) or parts[2] != channel_id:
        raise ChannelRejected("BROWSER_AUTH_REJECTED")
    nonce = secrets.token_hex(32)
    return nonce, parts[1] + ":" + nonce + ":" + channel_id


class BrowserLiveness:
    """Agent-side epoch; consumers must validate tickets against this epoch."""
    def __init__(self, policy=None, *, clock=time.monotonic):
        self.policy = policy if policy is not None else ToolPolicy()
        self.clock = clock
        self.generation = 0
        self.deadline = None
        self.pending = set()

    def invalidate(self):
        self.generation += 1
        self.deadline = None
        self.policy.invalidate_permissions()
        for task in tuple(self.pending):
            task.cancel()

    def heartbeat(self):
        if self.deadline is not None and not self.live():
            raise ChannelRejected("BROWSER_LIVENESS")
        self.deadline = self.clock() + TIMEOUT

    def live(self):
        if self.deadline is not None and self.clock() >= self.deadline:
            self.invalidate()
        return self.deadline is not None

    def valid_ticket(self, generation):
        return self.live() and generation == self.generation


class UnixHeartbeatServer:
    def __init__(self, root=None, *, liveness=None):
        self.root = Path(root) if root is not None else default_unix_root()
        self.liveness = liveness if liveness is not None else BrowserLiveness()
        self.server = None
        self.endpoint_identity = None
        self.active = None
        self.tasks = set()
        self.writers = set()
        self.closing = False

    async def start(self):
        sock = bind_unix(self.root)
        endpoint = endpoint_path(self.root)
        LOG.info("browser_local_endpoint=%s", json.dumps(str(endpoint)))
        info = endpoint.lstat()
        self.endpoint_identity = (info.st_dev, info.st_ino)
        try:
            self.server = await asyncio.start_unix_server(self._accept, sock=sock, limit=512)
        except BaseException:
            sock.close()
            self._unlink_own()
            raise

    def _unlink_own(self):
        if self.endpoint_identity is None:
            return
        try:
            endpoint = endpoint_path(self.root)
            info = endpoint.lstat()
            if stat.S_ISSOCK(info.st_mode) and (info.st_dev, info.st_ino) == self.endpoint_identity:
                endpoint.unlink()
        except OSError:
            pass
        self.endpoint_identity = None

    def _accept(self, reader, writer):
        # A queued accept callback may run after Server.close(). Never create
        # another handler once shutdown has begun.
        if self.closing:
            writer.transport.abort()
            return
        # Track synchronously, before a handler can be scheduled.
        self.writers.add(writer)
        task = asyncio.create_task(self._handle(reader, writer))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    async def _close_writer(self, writer):
        writer.close()
        try:
            await asyncio.wait_for(writer.wait_closed(), 2)
        except (OSError, asyncio.TimeoutError):
            writer.transport.abort()
        finally:
            self.writers.discard(writer)

    async def _handle(self, reader, writer):
        accepted = False
        try:
            if self.closing:
                return
            # asyncio wraps socket; native credential API accepts its fileno.
            verify_unix_peer(writer.get_extra_info("socket"))
            if self.active is not None:
                raise ChannelRejected("BROWSER_CHANNEL_BUSY")
            key, channel_id, endpoint = read_session(self.root)
            self.active = writer
            accepted = True
            self.liveness.invalidate()
            nonce, challenge = transcript(await asyncio.wait_for(reader.readline(), TIMEOUT), channel_id)
            writer.write(f"server {nonce} {tag(key, 'server-proof', challenge, 0)}\n".encode("ascii"))
            await asyncio.wait_for(writer.drain(), TIMEOUT)
            proof = (await asyncio.wait_for(reader.readline(), TIMEOUT)).decode("ascii").rstrip("\n").split(" ")
            if len(proof) != 2 or proof[0] != "client" or not check_tag(proof[1], tag(key, "client-proof", challenge, 0)) or not hmac.compare_digest(key, read_session(self.root)[0]):
                raise ChannelRejected("BROWSER_AUTH_REJECTED")
            writer.write(f"ready {tag(key, 'ready', challenge, 0)}\n".encode("ascii"))
            await asyncio.wait_for(writer.drain(), TIMEOUT)
            seq = 0
            while True:
                remaining = TIMEOUT if seq == 0 else max(0, self.liveness.deadline - self.liveness.clock())
                if remaining <= 0:
                    raise ChannelRejected("BROWSER_LIVENESS")
                line = await asyncio.wait_for(reader.readline(), remaining)
                if not line:
                    break
                # Check deadline BEFORE updating it, including delayed timer callbacks.
                if seq and not self.liveness.live():
                    raise ChannelRejected("BROWSER_LIVENESS")
                if not hmac.compare_digest(key, read_session(self.root)[0]):
                    raise ChannelRejected("BROWSER_KEY_ROTATED")
                parts = line.decode("ascii").strip().split(" ")
                if parts[0] == "policy":
                    if not seq or not self.liveness.live():
                        raise ChannelRejected("BROWSER_LIVENESS")
                    reply = await policy_reply(parts, key, challenge, seq + 1)
                    if not self.liveness.live() or not hmac.compare_digest(key, read_session(self.root)[0]):
                        raise ChannelRejected("BROWSER_LIVENESS")
                    seq += 1
                    writer.write(reply.encode("ascii"))
                    await asyncio.wait_for(writer.drain(), INTERVAL)
                    continue
                if len(parts) != 2 or parts[0] != str(seq + 1):
                    raise ChannelRejected("BROWSER_SEQUENCE")
                seq += 1
                if not check_tag(parts[1], tag(key, "heartbeat", challenge, seq)):
                    raise ChannelRejected("BROWSER_AUTH_REJECTED")
                self.liveness.heartbeat()
                writer.write(f"{seq} {tag(key, 'ack', challenge, seq)}\n".encode("ascii"))
                await asyncio.wait_for(writer.drain(), INTERVAL)
        except (OSError, ValueError, UnicodeError, asyncio.TimeoutError, ChannelRejected, AttributeError) as exc:
            LOG.info("BROWSER_CHANNEL_UNTRUSTED" if str(exc) == "BROWSER_CHANNEL_UNTRUSTED" else "browser_local_channel_rejected_or_expired")
        finally:
            if accepted:
                self.active = None
                self.liveness.invalidate()
            await self._close_writer(writer)

    async def close(self):
        self.closing = True
        self.liveness.invalidate()
        # Server.close stops accepts synchronously; never await wait_closed
        # before closing tracked clients (Python >=3.12 waits for clients).
        if self.server:
            self.server.close()
        try:
            await asyncio.gather(*(self._close_writer(w) for w in tuple(self.writers)))
            tasks = tuple(self.tasks)
            for task in tasks:
                task.cancel()
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 3)
            # Completion callbacks are scheduled, not synchronous. Explicitly
            # retire only completed tasks before returning from shutdown.
            self.tasks.difference_update(task for task in tasks if task.done())
            if self.server:
                await asyncio.wait_for(self.server.wait_closed(), 3)
        finally:
            for writer in tuple(self.writers):
                writer.transport.abort()
            self._unlink_own()




class WindowsHeartbeatServer:
    """User-only native named pipe; nonblocking I/O to preserve relay loop."""
    def __init__(self, root=None, *, liveness=None, name=None):
        from .paths import config_dir
        self.root = Path(root) if root is not None else config_dir() / "browser-private"
        self.name = name
        self.liveness = liveness if liveness is not None else BrowserLiveness()
        self.task = None
        self.handle = None
        self._retry_delay = .05
        self._retry_state = None

    def _retry_transition(self, state):
        if state != self._retry_state:
            self._retry_state = state
            LOG.info("browser_local_channel_state=%s", state)

    def _retry_recovered(self):
        self._retry_delay = .05
        if self._retry_state is not None:
            self._retry_transition("AVAILABLE")

    @staticmethod
    def _retry_reason(exc):
        # Never include arbitrary exception text, endpoints or key material.
        if isinstance(exc, ChannelRejected):
            reason = str(exc)
            if reason in {
                "BROWSER_KEY_ROTATED", "BROWSER_LIVENESS",
                "BROWSER_CHANNEL_UNTRUSTED", "BROWSER_PERMISSION_ACL_UNVERIFIED",
                "BROWSER_AUTH_REJECTED", "BROWSER_SEQUENCE", "BROWSER_FRAME",
                "BROWSER_FILE_SIZE",
            }:
                return reason
        return "UNAVAILABLE"

    async def start(self):
        self.task = asyncio.create_task(self._serve())

    def _read_key(self):
        return read_session(self.root)[0]

    async def _connect(self, record):
        import pywintypes
        import win32pipe
        while True:
            current = read_session(self.root)
            if current[1:] != record[1:] or not hmac.compare_digest(current[0], record[0]):
                raise ChannelRejected("BROWSER_KEY_ROTATED")
            try:
                win32pipe.ConnectNamedPipe(self.handle, None)
                return
            except pywintypes.error as exc:
                if exc.winerror == 535:
                    return
                if exc.winerror != 536:
                    raise
                await asyncio.sleep(.05)

    def _write(self, line):
        import win32file
        raw = line.encode("ascii")
        err, count = win32file.WriteFile(self.handle, raw)
        if err or count != len(raw):
            raise ChannelRejected("BROWSER_FRAME")

    async def _session(self):
        import pywintypes
        import win32file
        from .browser_windows_boundary import verify_pipe_client
        try:
            verify_pipe_client(self.handle)
        except Exception:
            self.handle = None  # verifier closes rejected connection
            raise
        key, channel_id, endpoint = read_session(self.root)
        if endpoint != self.name:
            raise ChannelRejected("BROWSER_KEY_ROTATED")
        self.liveness.invalidate()
        first_deadline = self.liveness.clock() + TIMEOUT
        seq = 0
        challenge = None
        proved = False
        buffer = b""
        while True:
            if (seq and not self.liveness.live()) or (not seq and self.liveness.clock() >= first_deadline):
                raise ChannelRejected("BROWSER_LIVENESS")
            if not hmac.compare_digest(key, self._read_key()):
                raise ChannelRejected("BROWSER_KEY_ROTATED")
            try:
                err, raw = win32file.ReadFile(self.handle, 512)
                if err:
                    raise ChannelRejected("BROWSER_FRAME")
            except pywintypes.error as exc:
                if exc.winerror == 232:
                    await asyncio.sleep(.05)
                    continue
                raise
            if not raw:
                await asyncio.sleep(.05)
                continue
            buffer += raw
            if len(buffer) > 512:
                raise ChannelRejected("BROWSER_FRAME")
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                if not challenge:
                    nonce, challenge = transcript(line, channel_id)
                    self._write(f"server {nonce} {tag(key, 'server-proof', challenge, 0)}\n")
                    continue
                parts = line.decode("ascii").split(" ")
                if not proved:
                    if len(parts) != 2 or parts[0] != "client" or not check_tag(parts[1], tag(key, "client-proof", challenge, 0)):
                        raise ChannelRejected("BROWSER_AUTH_REJECTED")
                    proved = True
                    self._write(f"ready {tag(key, 'ready', challenge, 0)}\n")
                    continue
                if (seq and not self.liveness.live()) or not hmac.compare_digest(key, self._read_key()):
                    raise ChannelRejected("BROWSER_LIVENESS")
                if parts[0] == "policy":
                    if not seq or not self.liveness.live():
                        raise ChannelRejected("BROWSER_LIVENESS")
                    reply = await policy_reply(parts, key, challenge, seq + 1)
                    if not self.liveness.live() or not hmac.compare_digest(key, self._read_key()):
                        raise ChannelRejected("BROWSER_LIVENESS")
                    seq += 1
                    self._write(reply)
                    continue
                if len(parts) != 2 or parts[0] != str(seq + 1):
                    raise ChannelRejected("BROWSER_SEQUENCE")
                seq += 1
                if not check_tag(parts[1], tag(key, "heartbeat", challenge, seq)):
                    raise ChannelRejected("BROWSER_AUTH_REJECTED")
                self.liveness.heartbeat()
                self._retry_recovered()
                self._write(f"{seq} {tag(key, 'ack', challenge, seq)}\n")
            await asyncio.sleep(0)

    async def _serve(self):
        import contextlib
        import win32pipe
        from .browser_windows_boundary import create_private_pipe
        try:
            while True:
                try:
                    record = read_session(self.root)
                    self.name = record[2]
                    self.handle = create_private_pipe(self.name, nonblocking=True)
                    await self._connect(record)
                    await self._session()
                    self._retry_recovered()
                except Exception as exc:
                    self._retry_transition(self._retry_reason(exc))
                finally:
                    self.liveness.invalidate()
                    if self.handle is not None:
                        with contextlib.suppress(Exception):
                            win32pipe.DisconnectNamedPipe(self.handle)
                        self.handle.Close()
                        self.handle = None
                delay = self._retry_delay
                if self._retry_state != "AVAILABLE":
                    self._retry_delay = min(1.0, delay * 2)
                await asyncio.sleep(delay)
        finally:
            if self.handle is not None:
                self.handle.Close()
                self.handle = None
            self.liveness.invalidate()

    async def close(self):
        if self.task:
            self.task.cancel()
            await asyncio.gather(self.task, return_exceptions=True)
        if self.handle is not None:
            self.handle.Close()
            self.handle = None
        self.liveness.invalidate()

async def run_with_browser_liveness(awaitable):
    """Independent service wrapper; a browser failure cannot stop the relay."""
    server = None
    try:
        try:
            from .mcp_config import load_rules, load_permission_generation
            policy = ToolPolicy(rule_provider=lambda tool: load_rules().get(tool),
                                generation_provider=load_permission_generation)
            liveness = BrowserLiveness(policy)
            server = (WindowsHeartbeatServer(liveness=liveness) if os.name == "nt"
                      else UnixHeartbeatServer(liveness=liveness))
            await server.start()
        except Exception as exc:
            LOG.info("BROWSER_CHANNEL_UNTRUSTED" if str(exc) == "BROWSER_CHANNEL_UNTRUSTED" else "browser_local_channel_unavailable")
        return await awaitable
    finally:
        if server is not None:
            try:
                await server.close()
            except Exception:
                LOG.info("browser_local_channel_cleanup_failed")
