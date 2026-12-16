"""Windows native boundary primitives; imported only on Windows.

No production listener, CLI enable command, or model tool is registered.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes

from .browser_channel import ChannelRejected


def current_sid():
    import win32api
    import win32con
    import win32security
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    try:
        return win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    finally:
        token.Close()


def user_security_attributes():
    import pywintypes
    import win32security
    sid = current_sid()
    descriptor = win32security.ConvertStringSecurityDescriptorToSecurityDescriptor(
        "O:" + win32security.ConvertSidToStringSid(sid) + "D:P(A;;GA;;;" +
        win32security.ConvertSidToStringSid(sid) + ")", 1)
    attributes = pywintypes.SECURITY_ATTRIBUTES()
    attributes.SECURITY_DESCRIPTOR = descriptor
    attributes.bInheritHandle = False
    return attributes


def _descriptor_is_private(descriptor):
    sid = current_sid()
    if descriptor.GetSecurityDescriptorOwner() != sid:
        return False
    control, _ = descriptor.GetSecurityDescriptorControl()
    if not control & 0x1000:  # SE_DACL_PROTECTED
        return False
    acl = descriptor.GetSecurityDescriptorDacl()
    if acl is None or acl.GetAceCount() != 1:
        return False
    header, mask, trustee = acl.GetAce(0)
    return header == (0, 0) and trustee == sid and bool(mask)


def verify_user_acl(path, *, directory=False):
    """Conservative owner + protected, explicit user-only allow DACL."""
    import win32security
    import win32file
    try:
        attrs = win32file.GetFileAttributes(str(path))
        if attrs & 0x400 or bool(attrs & 0x10) != directory:
            return False
        descriptor = win32security.GetNamedSecurityInfo(
            str(path), win32security.SE_FILE_OBJECT,
            win32security.OWNER_SECURITY_INFORMATION | win32security.DACL_SECURITY_INFORMATION)
        return _descriptor_is_private(descriptor)
    except Exception:
        return False


def read_private_bytes(path, limit):
    """Verify ACL on the opened file handle before reading any content."""
    import win32security
    import win32file
    import win32con
    if not verify_user_acl(path.parent, directory=True):
        raise ChannelRejected("BROWSER_PERMISSION_ACL_UNVERIFIED")
    handle = win32file.CreateFile(
        str(path), win32con.GENERIC_READ | 0x20000,  # READ_CONTROL
        win32con.FILE_SHARE_READ | 0x4,  # FILE_SHARE_DELETE
        None, win32con.OPEN_EXISTING, 0x00200000, None)  # OPEN_REPARSE_POINT
    try:
        info = win32file.GetFileInformationByHandle(handle)
        if info[0] & (0x400 | 0x10):
            raise ChannelRejected("BROWSER_PERMISSION_ACL_UNVERIFIED")
        descriptor = win32security.GetSecurityInfo(
            handle, win32security.SE_FILE_OBJECT,
            win32security.OWNER_SECURITY_INFORMATION | win32security.DACL_SECURITY_INFORMATION)
        if not _descriptor_is_private(descriptor):
            raise ChannelRejected("BROWSER_PERMISSION_ACL_UNVERIFIED")
        if win32file.GetFileSize(handle) > limit:
            raise ChannelRejected("BROWSER_FILE_SIZE")
        _, data = win32file.ReadFile(handle, limit + 1)
        if len(data) > limit:
            raise ChannelRejected("BROWSER_FILE_SIZE")
        return data
    finally:
        handle.Close()


def private_pipe_name():
    import win32security
    return r"\\.\pipe\mcptoai-browser-" + win32security.ConvertSidToStringSid(current_sid())


def pipe_client_sid(handle):
    import win32api
    import win32con
    import win32security
    pid = wintypes.ULONG()
    api = ctypes.WinDLL("kernel32", use_last_error=True).GetNamedPipeClientProcessId
    api.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
    api.restype = wintypes.BOOL
    if not api(int(handle), ctypes.byref(pid)):
        raise ChannelRejected("BROWSER_PEER_UNVERIFIED")
    process = win32api.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
    try:
        token = win32security.OpenProcessToken(process, win32con.TOKEN_QUERY)
        try:
            return win32security.GetTokenInformation(token, win32security.TokenUser)[0]
        finally:
            token.Close()
    finally:
        process.Close()


def verify_pipe_client(handle):
    import win32pipe
    try:
        sid = pipe_client_sid(handle)
        if sid != current_sid():
            raise ChannelRejected("BROWSER_PEER_MISMATCH")
        return sid
    except Exception:
        import contextlib
        with contextlib.suppress(Exception):
            win32pipe.DisconnectNamedPipe(handle)
        with contextlib.suppress(Exception):
            handle.Close()
        raise ChannelRejected("BROWSER_PEER_REJECTED") from None


def create_private_pipe(name, *, nonblocking=False):
    import win32pipe
    return win32pipe.CreateNamedPipe(
        name, win32pipe.PIPE_ACCESS_DUPLEX | 0x00080000,  # FILE_FLAG_FIRST_PIPE_INSTANCE
        (win32pipe.PIPE_TYPE_BYTE | win32pipe.PIPE_READMODE_BYTE | win32pipe.PIPE_NOWAIT if nonblocking else
         win32pipe.PIPE_TYPE_MESSAGE | win32pipe.PIPE_READMODE_MESSAGE | win32pipe.PIPE_WAIT) | 0x8,
        1, 4096, 4096, 5000, user_security_attributes())
