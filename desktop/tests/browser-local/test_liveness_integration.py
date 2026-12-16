"""Real independently launched Node client, native transport and Agent gates."""
import asyncio
import faulthandler
import functools
import sys
import os
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from mcptoai_agent.browser_authorization import BrowserAuthorization, BrowserBoundaryError, BrowserState
from mcptoai_agent.browser_channel import ChannelRejected, endpoint_path
from mcptoai_agent.browser_liveness import BrowserLiveness, UnixHeartbeatServer, WindowsHeartbeatServer
from mcptoai_agent.browser_permission import read_browser_permission

REPO = Path(__file__).resolve().parents[3]


class Harness:
    def state(self):
        return BrowserState(True, False, "test-device", "test-session", 1, 1)

    def capture(self, tool, args):
        return self.state()

    def validate(self, ticket):
        return self.state() == ticket

    async def dispatch(self, tool, args, ticket, guard):
        raise AssertionError("Revoked pending approval dispatched")


def bounded_test(method):
    @functools.wraps(method)
    async def run(self):
        task = asyncio.create_task(method(self))
        done, _ = await asyncio.wait({task}, timeout=30)
        if not done:
            faulthandler.dump_traceback()
            for pending in asyncio.all_tasks():
                pending.print_stack(file=sys.stderr)
            task.cancel()
            await asyncio.wait({task}, timeout=3)
            self.fail("Channel test exceeded 30-second deadline")
        return task.result()
    return run


class BrowserLivenessIntegrationTests(unittest.IsolatedAsyncioTestCase):
    @bounded_test
    async def test_real_node_agent_heartbeat_acl_and_sleep_revocation(self):
        with tempfile.TemporaryDirectory(dir=None if os.name == "nt" else "/tmp") as temp:
            root = Path(temp)
            liveness = BrowserLiveness()
            if os.name == "nt":
                server = WindowsHeartbeatServer(root / "browser-private", liveness=liveness)
            else:
                server = UnixHeartbeatServer(root / "b", liveness=liveness)
            await server.start()
            child = None
            try:
                child = await asyncio.create_subprocess_exec(
                    "node", str(REPO / "desktop/tests/browser-local/client.cjs"), str(root),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                async def line():
                    value = await asyncio.wait_for(child.stdout.readline(), 35)
                    self.assertTrue(value, "Node fixture exited before heartbeat")
                    return value.decode("ascii").strip()
                self.assertEqual(await line(), "heartbeat 1")
                self.assertTrue(liveness.live())
                self.assertEqual(read_browser_permission(root), (True, 1))
                if os.name == "nt":
                    from mcptoai_agent.browser_windows_boundary import verify_user_acl, read_private_bytes
                    private = root / "browser-private"
                    self.assertTrue(verify_user_acl(private, directory=True))
                    for filename in ("browser-session.json", "browser-permission.json"):
                        self.assertTrue(verify_user_acl(private / filename))
                    self.assertEqual(len(__import__("mcptoai_agent.browser_liveness", fromlist=["read_session"]).read_session(private)[0]), 32)
                    print("Actual Node-created permission and key: user-only Windows ACL verified")
                epoch = liveness.generation
                gate = BrowserAuthorization(liveness.policy, Harness(),
                    permission_reader=lambda: read_browser_permission(root), channel_liveness=liveness)
                entered, cancelled = asyncio.Event(), asyncio.Event()
                async def approve(*_):
                    entered.set()
                    try:
                        await asyncio.Event().wait()
                    finally:
                        cancelled.set()
                pending = asyncio.create_task(gate.invoke("browser_snapshot", {}, approve))
                await asyncio.wait_for(entered.wait(), 2)
                liveness.policy.session_grants.add("browser_tabs")
                self.assertEqual(await line(), "heartbeat 2")
                self.assertTrue(liveness.valid_ticket(epoch))
                child.stdin.write(b"suspend\n")
                await child.stdin.drain()
                self.assertEqual(await line(), "suspended")
                child.stdin.close()
                await child.stdin.wait_closed()
                with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
                    await asyncio.wait_for(pending, 3)
                self.assertTrue(cancelled.is_set())
                self.assertFalse(liveness.valid_ticket(epoch))
                self.assertEqual(liveness.policy.session_grants, set())
                self.assertEqual(await asyncio.wait_for(child.wait(), 15), 0)
                if os.name == "nt":
                    import win32security
                    import win32con
                    import win32file
                    from mcptoai_agent.browser_windows_boundary import user_security_attributes
                    def expand_acl(file):
                        descriptor = win32security.GetNamedSecurityInfo(
                            str(file), win32security.SE_FILE_OBJECT,
                            win32security.DACL_SECURITY_INFORMATION)
                        acl = descriptor.GetSecurityDescriptorDacl()
                        everyone = win32security.CreateWellKnownSid(win32security.WinWorldSid, None)
                        acl.AddAccessAllowedAce(win32security.ACL_REVISION, win32con.GENERIC_READ, everyone)
                        win32security.SetNamedSecurityInfo(
                            str(file), win32security.SE_FILE_OBJECT,
                            win32security.DACL_SECURITY_INFORMATION | win32security.PROTECTED_DACL_SECURITY_INFORMATION,
                            None, None, acl, None)
                    file = root / "browser-private" / "browser-permission.json"
                    expand_acl(file)
                    self.assertFalse(verify_user_acl(file))
                    self.assertEqual(read_browser_permission(root), (False, None))
                    print("Expanded Windows permission ACL rejected: Browser Off")
                    # Synthetic key, not the previous live launch key.
                    key_file = root / "browser-private" / "acl-test.key"
                    handle = win32file.CreateFile(str(key_file), win32con.GENERIC_WRITE,
                        0, user_security_attributes(), win32con.CREATE_NEW, 0, None)
                    try:
                        win32file.WriteFile(handle, b"x" * 32)
                    finally:
                        handle.Close()
                    self.assertEqual(len(read_private_bytes(key_file, 32)), 32)
                    expand_acl(key_file)
                    with self.assertRaises(ChannelRejected):
                        read_private_bytes(key_file, 32)
                    print("Expanded Windows key ACL rejected")
                print("Native Node-Agent channel: repeated authenticated heartbeat and sleep revocation PASS")
            finally:
                if child is not None and child.returncode is None:
                    child.kill()
                    await child.wait()
                await server.close()
                self.assert_closed(server)

    @bounded_test
    async def test_authenticated_policy_query_on_native_channel(self):
        with tempfile.TemporaryDirectory(dir=None if os.name == "nt" else "/tmp") as temp:
            root = Path(temp)
            server = (WindowsHeartbeatServer(root / "browser-private") if os.name == "nt"
                      else UnixHeartbeatServer(root / "b"))
            await server.start()
            child = None
            try:
                with patch("mcptoai_agent.browser_liveness.managed_proxy_policy", return_value="detected") as reader:
                    child = await asyncio.create_subprocess_exec(
                        "node", str(REPO / "desktop/tests/browser-local/client.cjs"), str(root),
                        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE)
                    self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 15), b"heartbeat 1\n")
                    child.stdin.write(b"policy\n")
                    await child.stdin.drain()
                    lines = []
                    while not any(line.startswith(b"policy ") for line in lines):
                        line = await asyncio.wait_for(child.stdout.readline(), 5)
                        self.assertTrue(line)
                        lines.append(line)
                    self.assertIn(b"policy detected\n", lines)
                    reader.assert_called_once_with("chrome")
                    self.assertTrue(server.liveness.live())
                    child.stdin.write(b"stop\n")
                    await child.stdin.drain()
                    child.stdin.close()
                    await child.stdin.wait_closed()
                    self.assertEqual(await asyncio.wait_for(child.wait(), 5), 0)
            finally:
                if child is not None and child.returncode is None:
                    child.kill()
                    await child.wait()
                await server.close()
                self.assert_closed(server)

    @bounded_test
    async def test_shutdown_retires_finished_tasks_and_rejects_late_accept(self):
        # Exercise Unix shutdown bookkeeping without binding an OS socket.
        from unittest.mock import Mock
        server = UnixHeartbeatServer(Path("unused-shutdown-fixture"))
        finished = asyncio.create_task(asyncio.sleep(0))
        await finished
        # Simulate a completed task whose discard callback has not yet run.
        server.tasks.add(finished)
        await server.close()
        self.assertFalse(server.tasks)
        writer = Mock()
        server._accept(None, writer)
        writer.transport.abort.assert_called_once_with()
        self.assertFalse(server.tasks)
        self.assertFalse(server.writers)

    def assert_closed(self, server):
        if isinstance(server, UnixHeartbeatServer):
            self.assertFalse(server.tasks)
            self.assertFalse(server.writers)
            self.assertIsNone(server.active)
            self.assertFalse((server.root / "browser.sock").exists())
        else:
            self.assertIsNone(server.handle)
            self.assertTrue(server.task is None or server.task.done())

    @bounded_test
    async def test_actual_deadline_invalidates_pending_approval_and_ticket(self):
        now = 0
        liveness = BrowserLiveness(clock=lambda: now)
        liveness.heartbeat()
        gate = BrowserAuthorization(liveness.policy, Harness(), channel_liveness=liveness)
        gate.set_local_enabled(True)
        epoch = liveness.generation
        started, cancelled = asyncio.Event(), asyncio.Event()
        async def approve(*_):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
        task = asyncio.create_task(gate.invoke("browser_snapshot", {}, approve))
        await asyncio.wait_for(started.wait(), 2)
        liveness.policy.session_grants.add("browser_tabs")
        now = 15
        self.assertFalse(liveness.valid_ticket(epoch))
        with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
            await asyncio.wait_for(task, 2)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(liveness.policy.session_grants, set())

    @bounded_test
    async def test_socket_path_limit_rejects_long_multibyte_home(self):
        with self.assertRaisesRegex(ChannelRejected, "BROWSER_SOCKET_PATH_TOO_LONG"):
            endpoint_path(Path("/home") / ("é" * 90))


    @bounded_test
    async def test_agent_restart_rotates_session_and_rejects_old_proof(self):
        import hmac
        from mcptoai_agent.browser_liveness import read_session, tag, check_tag
        with tempfile.TemporaryDirectory(dir=None if os.name == "nt" else "/tmp") as tmp:
            root = Path(tmp)
            private = root / ("browser-private" if os.name == "nt" else "b")
            factory = WindowsHeartbeatServer if os.name == "nt" else UnixHeartbeatServer
            server = factory(private)
            await server.start()
            child = None
            try:
                child = await asyncio.create_subprocess_exec("node", str(REPO / "desktop/tests/browser-local/client.cjs"), str(root), "reconnect", "controlled" if os.name != "nt" else "real", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
                self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 40), b"heartbeat 1\n")
                old = read_session(private)
                epoch = server.liveness.generation
                await server.close()
                self.assert_closed(server)
                self.assertFalse(server.liveness.valid_ticket(epoch))
                server = factory(private)
                await server.start()
                if os.name != "nt":
                    # Wait for the explicit disconnect event before driving backoff.
                    while True:
                        line = await asyncio.wait_for(child.stdout.readline(), 5)
                        if line == b"disconnected\n":
                            break
                    child.stdin.write(b"advance\n")
                    await child.stdin.drain()
                for _ in range(8):
                    line = await asyncio.wait_for(child.stdout.readline(), 40)
                    if line == b"heartbeat 1\n" and server.liveness.live():
                        break
                else:
                    self.fail("No fresh authenticated connection")
                new = read_session(private)
                self.assertFalse(hmac.compare_digest(old[0], new[0]))
                self.assertNotEqual(old[1], new[1])
                challenge = "a"*64 + ":" + "b"*64 + ":" + new[1]
                self.assertFalse(check_tag(tag(old[0], "client-proof", challenge, 0), tag(new[0], "client-proof", challenge, 0)))
                if os.name == "nt":
                    import win32file, win32con, pywintypes
                    self.assertNotEqual(old[2], new[2])
                    with self.assertRaises(pywintypes.error):
                        win32file.CreateFile(old[2], win32con.GENERIC_READ|win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
                child.stdin.write(b"stop\n")
                await child.stdin.drain()
                self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 3), b"stopped 0\n")
                child.stdin.close()
                await asyncio.wait_for(child.wait(), 3)
                self.assertEqual(child.returncode, 0)
                print("Agent restart: fresh key/channel, stale proof rejected")
            finally:
                if child is not None and child.returncode is None:
                    child.kill()
                    await child.wait()
                await server.close()
                self.assert_closed(server)

    @bounded_test
    async def test_unsafe_endpoint_or_first_instance_collision(self):
        if os.name == "nt":
            import uuid
            import pywintypes
            from mcptoai_agent.browser_windows_boundary import create_private_pipe
            name = chr(92)*2 + "." + chr(92) + "pipe" + chr(92) + "mcptoai-test-" + uuid.uuid4().hex
            first = create_private_pipe(name)
            try:
                with self.assertRaises(pywintypes.error):
                    create_private_pipe(name)
            finally:
                first.Close()
        else:
            with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
                root = Path(tmp)
                bad = root / "bad"
                bad.mkdir(mode=0o755)
                link = root / "link"
                link.symlink_to(bad)
                for target in (bad, link):
                    with self.assertRaisesRegex(ChannelRejected, "BROWSER_CHANNEL_UNTRUSTED"):
                        await UnixHeartbeatServer(target).start()
                self.assertEqual(bad.stat().st_mode & 0o777, 0o755)
                self.assertTrue(link.is_symlink())

    async def _replay_desktop(self, role, scope):
        with tempfile.TemporaryDirectory(dir=None if os.name == "nt" else "/tmp") as tmp:
            child = await asyncio.create_subprocess_exec("node", str(REPO / "desktop/tests/browser-local/replay-server.cjs"), tmp, role, scope, stdout=asyncio.subprocess.PIPE)
            try:
                out, _ = await asyncio.wait_for(child.communicate(), 45)
                self.assertEqual(child.returncode, 0)
                self.assertIn(b"WIRE_REPLAY_REJECTED", out)
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()

    async def _replay_agent(self, role, scope):
        import json, secrets, hashlib
        with tempfile.TemporaryDirectory(dir=None if os.name == "nt" else "/tmp") as tmp:
            root = Path(tmp) / "b"
            factory = WindowsHeartbeatServer if os.name == "nt" else UnixHeartbeatServer
            if os.name == "nt":
                import win32file, win32security, win32con
                from mcptoai_agent.browser_windows_boundary import current_sid, user_security_attributes
                win32file.CreateDirectory(str(root), user_security_attributes())
            else:
                root.mkdir(mode=0o700)
            def publish():
                if os.name == "nt":
                    sid = win32security.ConvertSidToStringSid(current_sid())
                    endpoint = chr(92)*2+"."+chr(92)+"pipe"+chr(92)+"mcptoai-browser-"+hashlib.sha256(sid.encode()).hexdigest()[:32]+"-"+secrets.token_hex(16)
                else:
                    endpoint = str(root / "browser.sock")
                data = json.dumps(dict(key=secrets.token_hex(32), channel_id=secrets.token_hex(16), endpoint=endpoint)).encode()
                file = root / "browser-session.json"
                file.unlink(missing_ok=True)
                if os.name == "nt":
                    handle = win32file.CreateFile(str(file), win32con.GENERIC_WRITE, 0, user_security_attributes(), win32con.CREATE_NEW, 0, None)
                    try:
                        win32file.WriteFile(handle, data)
                    finally:
                        handle.Close()
                else:
                    fd = os.open(file, os.O_WRONLY|os.O_CREAT|os.O_EXCL, 0o600)
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(data)
            publish()
            server = factory(root)
            await server.start()
            child = None
            try:
                await asyncio.sleep(.3)
                child = await asyncio.create_subprocess_exec("node", str(REPO / "desktop/tests/browser-local/replay-client.cjs"), str(root), role, scope, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
                if scope == "fresh":
                    self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 15), b"RECORDED\n")
                    await server.close()
                    self.assert_closed(server)
                    publish()
                    server = factory(root)
                    await server.start()
                    await asyncio.sleep(.3)
                    child.stdin.write(b"go\n")
                    await child.stdin.drain()
                child.stdin.close()
                out, _ = await asyncio.wait_for(child.communicate(), 20)
                self.assertEqual(child.returncode, 0)
                self.assertIn(b"WIRE_REPLAY_REJECTED", out)
                self.assertFalse(server.liveness.live())
            finally:
                if child is not None and child.returncode is None:
                    child.kill()
                    await child.wait()
                await server.close()
                self.assert_closed(server)

    @bounded_test
    async def test_wire_replay_desktop_server_proof_same(self):
        await self._replay_desktop("server-proof", "same")

    @bounded_test
    async def test_wire_replay_desktop_server_proof_fresh(self):
        await self._replay_desktop("server-proof", "fresh")

    @bounded_test
    async def test_wire_replay_desktop_ack_same(self):
        await self._replay_desktop("ack", "same")

    @bounded_test
    async def test_wire_replay_desktop_ack_fresh(self):
        await self._replay_desktop("ack", "fresh")

    @bounded_test
    async def test_wire_replay_agent_client_proof_same(self):
        await self._replay_agent("client-proof", "same")

    @bounded_test
    async def test_wire_replay_agent_client_proof_fresh(self):
        await self._replay_agent("client-proof", "fresh")

    @bounded_test
    async def test_wire_replay_agent_heartbeat_same(self):
        await self._replay_agent("heartbeat", "same")

    @bounded_test
    async def test_wire_replay_agent_heartbeat_fresh(self):
        await self._replay_agent("heartbeat", "fresh")

    @bounded_test
    async def test_os_endpoint_discovery_without_tmpdir(self):
        import subprocess, sys
        from mcptoai_agent.browser_channel import default_unix_root
        if os.name == "nt":
            # Windows has no Unix runtime path; assert the actual resolver uses
            # the config-root private directory independently of TMPDIR.
            with tempfile.TemporaryDirectory() as tmp:
                env = dict(os.environ)
                env.pop("TMPDIR", None)
                result = subprocess.check_output(["node", "-e",
                    "console.log(require('./desktop/src/browser-liveness').privateRoot(process.argv[1]))",
                    tmp], cwd=REPO, env=env, text=True).strip()
                self.assertEqual(Path(result), Path(tmp) / "browser-private")
            return
        env = dict(os.environ)
        env.pop("TMPDIR", None)
        env["PYTHONPATH"] = str(REPO / "device-agent")
        script = "import importlib.metadata; import unittest.mock as m; real=importlib.metadata.version; p=m.patch('importlib.metadata.version',side_effect=lambda n:'0.2.17rc2' if n=='mcptoai-agent' else real(n)); p.start(); from mcptoai_agent.browser_channel import default_unix_root; print(default_unix_root())"
        agent = subprocess.check_output([sys.executable, "-c", script], env=env, text=True).strip()
        desktop = subprocess.check_output(["node", "-e", "console.log(require('./desktop/src/browser-liveness').privateRoot(undefined,require('node:os').tmpdir()))"], cwd=REPO, text=True).strip()
        self.assertEqual(Path(agent), Path(desktop))
        self.assertEqual(Path(agent), default_unix_root())
        # Resolve independently in the actual listener process without TMPDIR.
        # Test-only private directory avoids touching the installed endpoint.
        with tempfile.TemporaryDirectory(prefix="b-", dir=str(Path(desktop).parent)) as tmp:
            root = Path(tmp)
            service = await asyncio.create_subprocess_exec(
                sys.executable, str(REPO / "desktop/tests/browser-local/endpoint-agent.py"), root.name,
                env=env, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
            child = None
            try:
                ready = await asyncio.wait_for(service.stdout.readline(), 10)
                self.assertEqual(ready.decode().strip(), "READY " + str(root))
                child = await asyncio.create_subprocess_exec("node", str(REPO / "desktop/tests/browser-local/client.cjs"), str(root), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
                self.assertEqual(await asyncio.wait_for(child.stdout.readline(), 25), b"heartbeat 1\n")
                self.assertEqual(await asyncio.wait_for(service.stdout.readline(), 5), b"AUTHENTICATED\n")
                print("Independent Agent without TMPDIR: OS endpoint matched and authenticated")
            finally:
                if child is not None and child.returncode is None:
                    child.stdin.close()
                    try:
                        await asyncio.wait_for(child.wait(), 5)
                    except asyncio.TimeoutError:
                        child.kill()
                        await child.wait()
                if service.returncode is None:
                    service.stdin.close()
                    try:
                        await asyncio.wait_for(service.wait(), 5)
                    except asyncio.TimeoutError:
                        service.kill()
                        await service.wait()
