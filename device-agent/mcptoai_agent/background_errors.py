"""Record unexpected background startup failures without a GUI traceback."""
import logging
import os
from pathlib import Path
from logging.handlers import RotatingFileHandler


def is_background_executable(executable):
    return Path(executable).name.lower() == "mcptoai-agent-background.exe"


def run_background_entry(entry, *, logdir=None):
    try:
        return entry()
    except Exception as exc:
        # Do not log exception text, locals, paths or credentials.
        # Catch at the entry point so PyInstaller never receives the exception.
        try:
            directory = Path(logdir) if logdir is not None else (
                Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
                / "MCPtoAI" / "Logs")
            directory.mkdir(parents=True, exist_ok=True)
            handler = RotatingFileHandler(directory / "agent-error.log",
                                          maxBytes=2*1024*1024, backupCount=3,
                                          encoding="utf-8")
            try:
                handler.setFormatter(logging.Formatter(
                    "%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
                record = logging.LogRecord("mcptoai.lifecycle", logging.ERROR,
                                           "", 0, "background_unhandled_exception pid=%s type=%s exit_code=1",
                                           (os.getpid(), type(exc).__name__), None)
                handler.handle(record)
            finally:
                handler.close()
        finally:
            raise SystemExit(1) from None
