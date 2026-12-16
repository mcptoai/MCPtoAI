"""Test-only independently started Unix listener, using the real resolver."""
import asyncio
import importlib.metadata
import sys
from pathlib import Path
from unittest.mock import patch

real = importlib.metadata.version
with patch("importlib.metadata.version", side_effect=lambda n: "0.2.17rc2" if n == "mcptoai-agent" else real(n)):
    from mcptoai_agent.browser_channel import default_unix_root
    from mcptoai_agent.browser_liveness import UnixHeartbeatServer


async def main():
    if not sys.argv[1].startswith("b-") or "/" in sys.argv[1]:
        raise ValueError("Invalid fixture name")
    root = default_unix_root().parent / sys.argv[1]
    server = UnixHeartbeatServer(root / "b")
    await server.start()
    try:
        print("READY " + str(root), flush=True)
        while not server.liveness.live():
            await asyncio.sleep(.05)
        print("AUTHENTICATED", flush=True)
        await asyncio.to_thread(sys.stdin.readline)
    finally:
        await server.close()


asyncio.run(main())
