"""Deterministic Windows retry timing; no native pipe or credentials."""
import asyncio
import sys
import types
import unittest
from unittest.mock import Mock, patch

from mcptoai_agent import browser_liveness as bl
from mcptoai_agent import browser_windows_boundary as boundary


class WindowsBackoffTests(unittest.IsolatedAsyncioTestCase):
    async def simulate(self, read, duration=10, session=None):
        now = 0.0
        attempts, sleeps, connections = [], [], []
        server = bl.WindowsHeartbeatServer(root="unused")
        async def sleep(delay):
            nonlocal now
            sleeps.append(delay)
            now += delay
            if now >= duration:
                raise asyncio.CancelledError
        def read_record(root):
            attempts.append(now)
            return read(now)
        async def connect(record):
            connections.append(now)
        async def run_session():
            if session:
                session(now)
        server._connect = connect
        server._session = run_session
        pipe = types.SimpleNamespace(DisconnectNamedPipe=Mock())
        with patch.dict(sys.modules, {"win32pipe": pipe}), \
             patch.object(boundary, "create_private_pipe", return_value=Mock()), \
             patch.object(bl, "read_session", side_effect=read_record), \
             patch.object(bl.asyncio, "sleep", side_effect=sleep), \
             patch.object(bl.LOG, "info") as log:
            with self.assertRaises(asyncio.CancelledError):
                await server._serve()
            return attempts, sleeps, connections, log.call_args_list

    async def test_missing_session_bounded(self):
        def missing(now):
            raise FileNotFoundError("synthetic private path")
        attempts, sleeps, _, logs = await self.simulate(missing)
        print("MISSING_10S", len(attempts), "LOGS", len(logs))
        self.assertLessEqual(len(attempts), 20)
        self.assertLessEqual(len(logs), 2)
        self.assertEqual(sleeps[:6], [.05, .1, .2, .4, .8, 1.0])
        self.assertTrue(all(delay <= 1 for delay in sleeps))
        self.assertEqual(logs[0].args, ("browser_local_channel_state=%s", "UNAVAILABLE"))

    async def test_recovery_and_reset(self):
        def read(now):
            if now < 5 or now >= 5.9:
                raise FileNotFoundError("synthetic private path")
            return (b"x"*32, "synthetic", "synthetic")
        attempts, sleeps, connections, logs = await self.simulate(read, 7)
        self.assertTrue(connections)
        self.assertLessEqual(connections[0]-5, 1)
        self.assertEqual(sleeps[attempts.index(connections[0])], .05)
        print("RECOVERY_LATENCY", round(connections[0]-5, 3), "RESET", sleeps[attempts.index(connections[0])])
        self.assertEqual([entry.args[1] for entry in logs], ["UNAVAILABLE", "AVAILABLE", "UNAVAILABLE"])

    async def test_reason_transition(self):
        def read(now):
            if now < 5:
                raise FileNotFoundError("synthetic private path")
            raise bl.ChannelRejected("BROWSER_KEY_ROTATED")
        _, _, _, logs = await self.simulate(read)
        self.assertEqual(len(logs), 2)
        self.assertEqual([entry.args[1] for entry in logs], ["UNAVAILABLE", "BROWSER_KEY_ROTATED"])
        self.assertNotIn("synthetic private path", str(logs))

    async def test_authenticated_heartbeat_resets_live_retry_state(self):
        key, channel_id, endpoint = b"x"*32, "a"*32, "synthetic"
        record = (key, channel_id, endpoint)
        client_nonce, server_nonce = "b"*64, "c"*64
        challenge = client_nonce + ":" + server_nonce + ":" + channel_id
        frames = [
            (0, f"hello {client_nonce} {channel_id}\n".encode("ascii")),
            (0, f"client {bl.tag(key, 'client-proof', challenge, 0)}\n".encode("ascii")),
            (0, f"1 {bl.tag(key, 'heartbeat', challenge, 1)}\n".encode("ascii")),
            bl.ChannelRejected("BROWSER_LIVENESS"),
        ]
        server = bl.WindowsHeartbeatServer(root="unused", name=endpoint)
        server.handle = Mock()
        server._retry_delay = 1.0
        server._retry_state = "UNAVAILABLE"
        server._write = Mock()
        class PipeError(Exception):
            pass
        modules = {"pywintypes": types.SimpleNamespace(error=PipeError),
                   "win32file": types.SimpleNamespace(ReadFile=Mock(side_effect=frames))}
        with patch.dict(sys.modules, modules), \
             patch.object(boundary, "verify_pipe_client"), \
             patch.object(bl, "read_session", return_value=record), \
             patch.object(bl.secrets, "token_hex", return_value=server_nonce), \
             patch.object(bl.LOG, "info") as log:
            with self.assertRaisesRegex(bl.ChannelRejected, "BROWSER_LIVENESS"):
                await server._session()
            self.assertEqual(server._retry_delay, .05)
            self.assertEqual(server._retry_state, "AVAILABLE")
            log.assert_called_once_with("browser_local_channel_state=%s", "AVAILABLE")
            server._write.assert_any_call(f"1 {bl.tag(key, 'ack', challenge, 1)}\n")

    async def test_connect_idle_poll_count(self):
        class PipeError(Exception):
            winerror = 536
        server = bl.WindowsHeartbeatServer(root="unused")
        record = (b"x"*32, "synthetic", "synthetic")
        now = 0.0
        async def sleep(delay):
            nonlocal now
            now += delay
            if now >= 10:
                raise asyncio.CancelledError
        connect = Mock(side_effect=PipeError())
        modules = {"pywintypes": types.SimpleNamespace(error=PipeError),
                   "win32pipe": types.SimpleNamespace(ConnectNamedPipe=connect)}
        with patch.dict(sys.modules, modules), patch.object(bl, "read_session", return_value=record), patch.object(bl.asyncio, "sleep", side_effect=sleep):
            with self.assertRaises(asyncio.CancelledError):
                await server._connect(record)
        print("CONNECT_IDLE_10S", connect.call_count)
        self.assertLessEqual(connect.call_count, 201)
