"""Run before any websocket connection or other test can load exceptions."""
import os
import subprocess
import sys
import unittest
from pathlib import Path


class ColdRelayTests(unittest.TestCase):
    def test_auth_failure_reconnects_in_fresh_process(self):
        code = r"""
import asyncio, sys, types
from unittest.mock import AsyncMock, patch
import websockets
assert 'websockets.exceptions' not in sys.modules
from mcptoai_agent import relay_client as r
obj = types.SimpleNamespace(
    cfg=types.SimpleNamespace(reconnect_max_seconds=30),
    ws=None, _interrupt_inbound_uploads=AsyncMock(), _start_local_ipc=AsyncMock())
async def run():
    with patch.object(r, 'get_access_token', side_effect=RuntimeError('synthetic offline')), patch.object(r.asyncio, 'sleep', side_effect=asyncio.CancelledError) as sleep, patch.object(r.logger, 'warning') as warning:
        try:
            await r.RelayClient._relay_loop(obj, 1)
        except asyncio.CancelledError:
            assert sleep.call_count == 1
            assert sleep.call_args.args[0] > 0
            assert warning.call_count == 1
            assert obj.ws is None
        else:
            raise AssertionError('reconnect did not reach sleep')
asyncio.run(run())
"""
        repo = Path(__file__).resolve().parents[2]
        env = dict(os.environ, PYTHONPATH=os.pathsep.join(map(str, (repo / 'device-agent', repo / 'shared-core'))))
        result = subprocess.run([sys.executable, '-c', code], env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
