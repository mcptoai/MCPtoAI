"""Process-wide TLS trust: native OS validation, no verification bypass.

Install before importing urllib/websockets/httpx/MCP SDK. truststore on Windows
uses CryptoAPI (including permitted automatic-root updates), on macOS Security
framework and on Linux the system certificate store. If truststore cannot load,
the stdlib/certifi verification paths remain enabled; never CERT_NONE.
"""
from __future__ import annotations
import logging

_INSTALLED = False
_MODE = "uninitialized"

def install_tls_policy() -> str:
    global _INSTALLED, _MODE
    if _INSTALLED:
        return _MODE
    try:
        import truststore
        truststore.inject_into_ssl()
    except (ImportError, OSError, RuntimeError, ValueError, AttributeError, TypeError) as exc:
        # Keep hostname/chain verification ON. For a missing/unsupported native
        # backend, use certifi on urllib and websockets as well as httpx.
        import ssl
        import certifi
        original=ssl.create_default_context
        def verified_fallback(*args, **kwargs):
            if not kwargs.get("cafile") and not kwargs.get("capath") and not kwargs.get("cadata"):
                kwargs["cafile"]=certifi.where()
            return original(*args, **kwargs)
        ssl.create_default_context=verified_fallback
        ssl._create_default_https_context=verified_fallback
        logging.getLogger("mcptoai.tls").warning(
            "Native OS trust unavailable; using verified certifi CA bundle (%s)", type(exc).__name__
        )
        _MODE="certifi_fallback"
        _INSTALLED=True
        return _MODE
    _INSTALLED = True
    _MODE = "os_truststore"
    return _MODE
