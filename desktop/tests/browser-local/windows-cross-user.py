"""Hosted Windows CI only: alternate local account must be denied by pipe DACL.

No credentials in command line, environment or logs. Account cleanup is required.
A documented runner logon restriction defers this specific test to packaged QA.
"""
import ctypes
import os
import secrets
import subprocess
import uuid
from ctypes import wintypes

import pywintypes
import win32net
from mcptoai_agent.browser_windows_boundary import create_private_pipe


class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
    ]


class ProcessInfo(ctypes.Structure):
    _fields_ = [("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
                ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD)]


def main():
    if os.name != "nt" or os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or os.environ.get("CI") != "true":
        raise SystemExit("This test is restricted to ephemeral hosted Windows CI")
    name = "mcpqa" + uuid.uuid4().hex[:12]
    password = "Qa7!" + secrets.token_urlsafe(24)
    pipe = "mcptoai-cross-user-" + uuid.uuid4().hex
    full_pipe = chr(92)*2 + "." + chr(92) + "pipe" + chr(92) + pipe
    created = False
    handle = None
    pi = ProcessInfo()
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    advapi = ctypes.WinDLL("advapi32", use_last_error=True)
    create = advapi.CreateProcessWithLogonW
    create.argtypes = [
        wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, ctypes.c_void_p,
        wintypes.LPCWSTR, ctypes.POINTER(StartupInfo), ctypes.POINTER(ProcessInfo),
    ]
    create.restype = wintypes.BOOL
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.GetExitCodeProcess.restype = wintypes.BOOL
    kernel.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    try:
        try:
            win32net.NetUserAdd(None, 1, {"name": name, "password": password,
                                        "priv": 1, "flags": 0x0001 | 0x0200 | 0x10000})
            created = True
        except pywintypes.error as exc:
            if exc.winerror in (5, 1314):
                print("CROSS_USER_DEFERRED: hosted account creation denied; packaged qa-a/qa-b required")
                return
            raise
        handle = create_private_pipe(full_pipe)
        system = os.environ["SystemRoot"]
        executable = os.path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        # Fixed script plus synthetic random pipe name; no account password.
        script = (
            "$ErrorActionPreference='Stop';"
            f"$p=[IO.Pipes.NamedPipeClientStream]::new('.','{pipe}',[IO.Pipes.PipeDirection]::InOut);"
            "try{$p.Connect(3000);exit 44}catch{"
            "$e=$_.Exception;while($e.InnerException){$e=$e.InnerException};"
            "if($e -is [UnauthorizedAccessException] -or $e.HResult -eq -2147024891){exit 42};exit 43"
            "}finally{$p.Dispose()}"
        )
        cmd = ctypes.create_unicode_buffer(subprocess.list2cmdline(
            [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]))
        si = StartupInfo()
        si.cb = ctypes.sizeof(si)
        if not create(name, ".", password, 0, executable, cmd, 0x08000000,
                      None, os.path.join(system, "System32"), ctypes.byref(si), ctypes.byref(pi)):
            code = ctypes.get_last_error()
            if code in (5, 50, 1058, 1314, 1385):
                print(f"CROSS_USER_DEFERRED: hosted alternate logon unavailable (Win32 {code}); packaged qa-a/qa-b required")
                return
            raise RuntimeError(f"Alternate process launch failed (Win32 {code})")
        if kernel.WaitForSingleObject(pi.hProcess, 15000) != 0:
            kernel.TerminateProcess(pi.hProcess, 1)
            kernel.WaitForSingleObject(pi.hProcess, 5000)
            raise RuntimeError("Alternate client did not exit")
        code = wintypes.DWORD()
        if not kernel.GetExitCodeProcess(pi.hProcess, ctypes.byref(code)) or code.value != 42:
            raise RuntimeError(f"Expected explicit pipe access denied, got exit {code.value}")
        print("CROSS_USER_PASS: real alternate account process received pipe access denied")
    finally:
        try:
            if pi.hThread:
                kernel.CloseHandle(pi.hThread)
            if pi.hProcess:
                kernel.CloseHandle(pi.hProcess)
            if handle is not None:
                handle.Close()
        finally:
            if created:
                win32net.NetUserDel(None, name)
                print("Temporary test account removed")


if __name__ == "__main__":
    main()
