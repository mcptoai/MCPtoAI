"""Actual OS endpoint/peer calls, not simulated identity values."""
import os
import hmac
import subprocess
import socket
import stat
import tempfile
import unittest
from pathlib import Path

from mcptoai_agent.browser_channel import (
    ChannelRejected, ChannelState, bind_unix, read_posix_key,
    rotate_posix_key, sign_frame, verify_unix_peer,
)


class BrowserChannelTests(unittest.TestCase):
    def test_hmac_missing_wrong_replay_rotation_and_three_missed_heartbeats(self):
        key = b"x" * 32
        now = 0
        invalidations = []
        state = ChannelState(lambda: key, lambda: invalidations.append(True),
                             interval=5, clock=lambda: now)
        with self.assertRaises(ChannelRejected):
            state.accept(b"{}")
        with self.assertRaises(ChannelRejected):
            state.accept(sign_frame(b"z" * 32, 1, "heartbeat"))
        state.accept(sign_frame(key, 1, "heartbeat"))
        state.accept(sign_frame(key, 2, "command", "synthetic"))
        with self.assertRaises(ChannelRejected):
            state.accept(sign_frame(key, 2, "command", "synthetic"))
        before = len(invalidations)
        now = 15
        self.assertFalse(state.expire())
        self.assertEqual(len(invalidations), before + 1)
        with self.assertRaises(ChannelRejected):
            state.accept(sign_frame(key, 3, "command"))
        with self.assertRaises(ChannelRejected):
            state.accept(sign_frame(key, 4, "heartbeat"))
        old = key
        key = b"y" * 32
        with self.assertRaises(ChannelRejected):
            state.accept(sign_frame(old, 4, "heartbeat"))
        state.accept(sign_frame(key, 1, "heartbeat"))

    def test_real_os_peer_and_private_storage(self):
        if os.name == "nt":
            self.windows_boundary()
        else:
            self.posix_boundary()

    def posix_boundary(self):
        # /tmp keeps the AF_UNIX path below macOS sockaddr_un limit.
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp:
            root = Path(tmp) / "b"
            first = rotate_posix_key(root)
            self.assertTrue(hmac.compare_digest(read_posix_key(root), first))
            second = rotate_posix_key(root)
            self.assertFalse(hmac.compare_digest(first, second))
            self.assertTrue(hmac.compare_digest(read_posix_key(root), second))
            server = bind_unix(root)
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                    client.connect(str(root / "browser.sock"))
                    conn, _ = server.accept()
                    with conn:
                        self.assertEqual(verify_unix_peer(conn), os.getuid())
                        print("Real POSIX peer UID matched current user")
                        self.assertEqual(verify_unix_peer(client), os.getuid())
                        client.sendall(sign_frame(second, 1, "heartbeat"))
                        frame = conn.recv(4096)
                        state = ChannelState(lambda: read_posix_key(root), lambda: None)
                        self.assertEqual(state.accept(frame), ("heartbeat", ""))
                self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
                self.assertEqual(stat.S_IMODE((root / "browser.sock").stat().st_mode), 0o600)
                self.assertEqual(stat.S_IMODE((root / "browser.key").stat().st_mode), 0o600)
                (root / "browser.key").chmod(0o644)
                with self.assertRaises(ChannelRejected):
                    read_posix_key(root)
            finally:
                server.close()

    def windows_boundary(self):
        import uuid
        import win32file
        import win32pipe
        import win32con
        import pywintypes
        from mcptoai_agent.browser_windows_boundary import (
            create_private_pipe, current_sid, verify_pipe_client,
            user_security_attributes, verify_user_acl,
        )
        name = r"\\.\pipe\mcptoai-browser-test-" + uuid.uuid4().hex
        handle = create_private_pipe(name)
        try:
            client = win32file.CreateFile(name, win32con.GENERIC_READ | win32con.GENERIC_WRITE,
                                          0, None, win32con.OPEN_EXISTING, 0, None)
            try:
                try:
                    win32pipe.ConnectNamedPipe(handle, None)
                except pywintypes.error as exc:
                    if exc.winerror != 535:  # ERROR_PIPE_CONNECTED
                        raise
                self.assertEqual(verify_pipe_client(handle), current_sid())
                print("Real Windows named pipe client SID matched current user")
                key = os.urandom(32)
                frame = sign_frame(key, 1, "heartbeat")
                win32file.WriteFile(client, frame)
                _, received = win32file.ReadFile(handle, 4096)
                self.assertEqual(ChannelState(lambda: key, lambda: None).accept(received), ("heartbeat", ""))
            finally:
                client.Close()
        finally:
            handle.Close()
        with tempfile.TemporaryDirectory() as tmp:
            for filename in ("browser.key", "browser-permission.json"):
                path = Path(tmp) / filename
                file = win32file.CreateFile(str(path), win32con.GENERIC_WRITE, 0,
                                            user_security_attributes(), win32con.CREATE_NEW, 0, None)
                file.Close()
                self.assertTrue(verify_user_acl(path))
                print("Verified protected user-only ACL:", filename)

    def test_permission_reader_real_os_boundary(self):
        from mcptoai_agent.browser_permission import read_browser_permission, OFF
        # Exercise the real Desktop writer, not a fabricated permission record.
        desktop = Path(__file__).resolve().parents[2] / "desktop" / "src"
        script = """
const {BrowserPermissionStore}=require(process.argv[1]);
(async()=>{
 const root=process.argv[2];
 for(const model of [false,true]){
  const s=new BrowserPermissionStore(root,{model});
  await s.requestLocalEnable({trusted:()=>true,confirm:async()=>true});
 }
})().catch(e=>{console.error(e.message);process.exitCode=1});
"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "config"
            root.mkdir(mode=0o700)
            subprocess.run(["node", "-e", script, str(desktop / "browser-permission.js"), str(root)],
                           check=True, timeout=90, capture_output=True, text=True)
            for model in (False, True):
                self.assertEqual(read_browser_permission(root, model=model), (True, 1))
            private = root / "browser-private" if os.name == "nt" else root
            normal = private / "browser-permission.json"
            model = private / "browser-model-permission.json"
            if os.name == "nt":
                import win32security as ws
                from mcptoai_agent.browser_windows_boundary import verify_user_acl, current_sid
                self.assertTrue(verify_user_acl(private, directory=True))
                for target in (normal, model):
                    self.assertTrue(verify_user_acl(target))
                    desc = ws.GetNamedSecurityInfo(str(target), ws.SE_FILE_OBJECT,
                                                  ws.OWNER_SECURITY_INFORMATION | ws.DACL_SECURITY_INFORMATION)
                    self.assertEqual(desc.GetSecurityDescriptorOwner(), current_sid())
                    self.assertTrue(desc.GetSecurityDescriptorControl()[0] & 0x1000)
                # Add a second trustee only to the isolated synthetic model file.
                acl = ws.GetNamedSecurityInfo(str(model), ws.SE_FILE_OBJECT,
                                              ws.DACL_SECURITY_INFORMATION).GetSecurityDescriptorDacl()
                acl.AddAccessAllowedAce(ws.ACL_REVISION, 0x20089, ws.CreateWellKnownSid(ws.WinWorldSid, None))
                ws.SetNamedSecurityInfo(str(model), ws.SE_FILE_OBJECT,
                                       ws.DACL_SECURITY_INFORMATION | ws.PROTECTED_DACL_SECURITY_INFORMATION, None, None, acl, None)
                self.assertFalse(verify_user_acl(model))
                self.assertEqual(read_browser_permission(root, model=True), OFF)
                self.assertEqual(read_browser_permission(root), (True, 1))
                # Unprotected DACL must fail even if all explicit trustees are private.
                normal_acl = ws.GetNamedSecurityInfo(str(normal), ws.SE_FILE_OBJECT,
                                                    ws.DACL_SECURITY_INFORMATION).GetSecurityDescriptorDacl()
                ws.SetNamedSecurityInfo(str(normal), ws.SE_FILE_OBJECT,
                                       ws.DACL_SECURITY_INFORMATION | ws.UNPROTECTED_DACL_SECURITY_INFORMATION, None, None, normal_acl, None)
                self.assertFalse(verify_user_acl(normal))
                self.assertEqual(read_browser_permission(root), OFF)
            else:
                model.chmod(0o644)
                self.assertEqual(read_browser_permission(root, model=True), OFF)
                self.assertEqual(read_browser_permission(root), (True, 1))
                model.unlink()
                model.symlink_to(normal)
                self.assertEqual(read_browser_permission(root, model=True), OFF)

    @unittest.skipUnless(os.name == "nt", "Windows native junction")
    def test_windows_permission_junction_rejected_by_both_readers(self):
        import win32file
        from mcptoai_agent.browser_windows_boundary import verify_user_acl
        from mcptoai_agent.browser_permission import read_browser_permission, OFF
        desktop = Path(__file__).resolve().parents[2] / "desktop" / "src"
        module = str(desktop / "browser-permission.js")
        writer = """const {BrowserPermissionStore}=require(process.argv[1]);
(async()=>{await new BrowserPermissionStore(process.argv[2],{model:true})
.requestLocalEnable({trusted:()=>true,confirm:async()=>true})})()
.catch(e=>{console.error(e.message);process.exitCode=1});"""
        reader = """const {BrowserPermissionStore}=require(process.argv[1]);
const s=new BrowserPermissionStore(process.argv[2],{model:true});
if(s.read().enabled)process.exitCode=1;"""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "config"
            root.mkdir()
            subprocess.run(["node", "-e", writer, module, str(root)], check=True, timeout=90)
            self.assertEqual(read_browser_permission(root, model=True), (True, 1))
            original = root / "browser-private"
            target = root / "private-target"
            original.rename(target)
            try:
                subprocess.run(["cmd", "/c", "mklink", "/J", str(original), str(target)],
                               check=True, capture_output=True, timeout=30)
                self.assertTrue(win32file.GetFileAttributes(str(original)) & 0x400)
                self.assertTrue(verify_user_acl(target, directory=True))
                self.assertFalse(verify_user_acl(original, directory=True))
                self.assertEqual(read_browser_permission(root, model=True), OFF)
                subprocess.run(["node", "-e", reader, module, str(root)], check=True, timeout=90)
            finally:
                if original.exists():
                    original.rmdir()
            # Target is intact: no read through the alias, no removal of target bytes.
            target.rename(original)
            self.assertEqual(read_browser_permission(root, model=True), (True, 1))
