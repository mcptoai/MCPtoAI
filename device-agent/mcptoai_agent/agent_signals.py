"""PID-scoped intentional Stop exits 0; unexpected SIGTERM exits 143.

SIGTERM is not intrinsically a deliberate user stop: launchd/kickstart/repair
can also issue it. Do not convert those signals to successful exits.
"""
import logging
import os
import signal
import sys

log=logging.getLogger("mcptoai.lifecycle")

def classify_sigterm(pid: int, consume_intent=None) -> int:
    if consume_intent is None:
        from .agent_stop_intent import consume_for_pid
        consume_intent=consume_for_pid
    return 0 if consume_intent(pid) else 143

def install_connect_sigterm_handler():
    def _stop(signum, _frame):
        # Only macOS SMAppService uses exit-143 launchd recovery. Do not
        # change the legacy Linux/Windows SIGTERM handling in this module.
        if sys.platform != "darwin":
            raise KeyboardInterrupt
        status=classify_sigterm(os.getpid())
        log.warning("agent_exit pid=%s ppid=%s signal=%s reason=%s exit_code=%s sender=unavailable",
                    os.getpid(),os.getppid(),signum,"explicit_stop" if status==0 else "unexpected_sigterm",status)
        # SystemExit unwinds Python cleanup but cannot be swallowed by the
        # legacy KeyboardInterrupt catch in __main__.
        raise SystemExit(status)
    signal.signal(signal.SIGTERM,_stop)
