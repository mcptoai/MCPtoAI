"""Harness only: no model registration, browser launch, local socket or server."""
import asyncio
import unittest
from dataclasses import replace

from mcptoai_agent.browser_authorization import (
    BROWSER_TOOLS, BrowserAuthorization, BrowserBoundaryError, BrowserState,
)
from mcptoai_agent.policy import Decision, ToolPolicy


class Harness:
    def __init__(self):
        self.current = BrowserState(True, False, "device-test", "session-test", 1, 1)
        self.calls = []
        self.before_dispatch = None
        self.captures = []

    def state(self):
        return self.current

    def capture(self, tool, args):
        self.captures.append(self.current)
        return self.current

    def validate(self, ticket):
        return self.current == ticket and self.current.live

    async def dispatch(self, tool, args, ticket, guard):
        if self.before_dispatch:
            await self.before_dispatch()
        guard()
        self.calls.append(tool)
        return "synthetic-result"


class RecordingPolicy(ToolPolicy):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.authorizations = []

    async def authorize(self, tool, args, approver, **kwargs):
        self.authorizations.append(tool)
        return await super().authorize(tool, args, approver, **kwargs)


class BrowserAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.desktop = Harness()
        self.rules = {}
        self.generation = 0
        self.policy = RecordingPolicy(
            rule_provider=self.rules.get,
            generation_provider=lambda: self.generation,
        )
        self.gate = BrowserAuthorization(self.policy, self.desktop)
        self.prompts = []

    async def approve(self, tool, args):
        self.prompts.append(tool)
        return True

    async def invoke(self, tool="browser_snapshot"):
        return await self.gate.invoke(tool, {}, self.approve)

    async def test_browser_off_denies_authority_increasing_tools_without_prompt(self):
        for tool in BROWSER_TOOLS - {"browser_close"}:
            with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_OFF"):
                await self.invoke(tool)
        self.assertEqual(self.prompts, [])
        self.assertEqual(self.policy.authorizations, [])
        self.assertEqual(self.desktop.calls, [])

    async def test_takeover_precedes_off_policy_and_prompt_for_all_seven(self):
        self.desktop.current = replace(self.desktop.current, takeover=True)
        for tool in BROWSER_TOOLS:
            with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_TAKEOVER_ACTIVE"):
                await self.invoke(tool)
        self.gate.set_local_enabled(True)
        for tool in BROWSER_TOOLS:
            with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_TAKEOVER_ACTIVE"):
                await self.invoke(tool)
        self.assertEqual(self.prompts, [])
        self.assertEqual(self.policy.authorizations, [])

    async def test_enabled_default_ask_all_seven_use_existing_authorize(self):
        self.gate.set_local_enabled(True)
        for tool in sorted(BROWSER_TOOLS):
            self.assertEqual(await self.invoke(tool), "synthetic-result")
        self.assertEqual(self.policy.authorizations, sorted(BROWSER_TOOLS))
        self.assertEqual(self.prompts, sorted(BROWSER_TOOLS))
        self.assertEqual(self.desktop.calls, sorted(BROWSER_TOOLS))

    async def test_live_deny_over_session_grant(self):
        self.gate.set_local_enabled(True)
        for tool in BROWSER_TOOLS:
            self.policy.session_grants.add(tool)
            self.rules[tool] = Decision.DENY
            with self.assertRaisesRegex(BrowserBoundaryError, "policy_denied"):
                await self.invoke(tool)
            self.assertNotIn(tool, self.policy.session_grants)
        self.assertEqual(self.prompts, [])
        self.assertEqual(self.desktop.calls, [])

    async def pending(self):
        ready, finish, cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()
        async def approve(*_):
            ready.set()
            try:
                await finish.wait()
                return True
            finally:
                cancelled.set()
        task = asyncio.create_task(self.gate.invoke("browser_snapshot", {}, approve))
        await asyncio.wait_for(ready.wait(), 2)
        return task, finish, cancelled

    async def test_revoke_cancels_pending_approval_and_prevents_dispatch(self):
        self.gate.set_local_enabled(True)
        task, finish, cancelled = await self.pending()
        self.gate.revoke("browser_snapshot")
        with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
            await asyncio.wait_for(task, 2)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(self.desktop.calls, [])

    async def test_live_generation_change_rejects_old_approval(self):
        self.gate.set_local_enabled(True)
        task, finish, _ = await self.pending()
        self.generation += 1
        finish.set()
        with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
            await task
        self.assertEqual(self.desktop.calls, [])

    async def test_desktop_shutdown_invalidates_session_and_pending_reference(self):
        self.gate.set_local_enabled(True)
        task, finish, cancelled = await self.pending()
        old = self.desktop.current
        self.desktop.current = replace(old, live=False, session_id=None,
                                       revision=2, generation=2)
        self.gate.desktop_closed()
        with self.assertRaises(BrowserBoundaryError):
            await asyncio.wait_for(task, 2)
        self.assertTrue(cancelled.is_set())
        self.assertFalse(self.desktop.validate(old))
        self.assertEqual(self.desktop.calls, [])
        with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_OFF"):
            await self.invoke()

    async def test_revision_change_at_dispatch_rejects_old_ticket(self):
        self.gate.set_local_enabled(True)
        async def change():
            self.desktop.current = replace(self.desktop.current, revision=2)
        self.desktop.before_dispatch = change
        with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_STALE_REVISION"):
            await self.invoke()
        self.assertEqual(self.desktop.calls, [])

    async def test_takeover_during_approval_rejects_before_dispatch(self):
        self.gate.set_local_enabled(True)
        task, finish, _ = await self.pending()
        self.desktop.current = replace(self.desktop.current, takeover=True, revision=2)
        finish.set()
        with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_TAKEOVER_ACTIVE"):
            await task
        self.assertEqual(self.desktop.calls, [])

    async def test_generation_change_after_authorize_before_actual_dispatch(self):
        self.gate.set_local_enabled(True)
        async def change():
            self.generation += 1
        self.desktop.before_dispatch = change
        with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
            await self.invoke()
        self.assertEqual(self.desktop.calls, [])

    async def test_persistent_disable_cancels_approval_and_clears_grants(self):
        from pathlib import Path
        import tempfile, json, os
        from mcptoai_agent.browser_permission import read_browser_permission
        if os.name == "nt":
            self.assertEqual(read_browser_permission(Path("unused")), (False, None))
            return
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            file = root / "browser-permission.json"
            def write(enabled, generation, source):
                tmp = root / "next"
                tmp.write_text(json.dumps(dict(enabled=enabled, generation=generation,
                    updated_by=source, updated_at="2026-11-30T00:00:00.000Z"), separators=(",", ":")))
                tmp.chmod(0o600)
                tmp.replace(file)
            write(True, 1, "desktop")
            self.gate = BrowserAuthorization(self.policy, self.desktop,
                permission_reader=lambda: read_browser_permission(root))
            task, finish, cancelled = await self.pending()
            self.policy.session_grants.add("browser_tabs")
            write(False, 2, "relay")
            with self.assertRaisesRegex(BrowserBoundaryError, "permission_generation_changed"):
                await asyncio.wait_for(task, 2)
            self.assertTrue(cancelled.is_set())
            self.assertEqual(self.policy.session_grants, set())
            self.assertEqual(self.desktop.calls, [])
            with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_OFF"):
                await self.invoke()

    async def test_persistent_reader_fail_closed_and_no_direct_enable(self):
        from pathlib import Path
        import tempfile
        from mcptoai_agent.browser_permission import read_browser_permission
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            file = root / "browser-permission.json"
            self.gate = BrowserAuthorization(self.policy, self.desktop,
                permission_reader=lambda: read_browser_permission(root))
            for raw in [None, "{", "{}", '{"enabled":true}']:
                if raw is not None:
                    file.write_text(raw)
                    file.chmod(0o600)
                with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_OFF"):
                    await self.invoke()
            with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_PERMISSION_DENIED"):
                self.gate.set_local_enabled(True)
            self.assertEqual(self.prompts, [])

    async def test_pending_revision_change_rejected_before_ticket(self):
        self.gate.set_local_enabled(True)
        task, finish, _ = await self.pending()
        self.assertEqual(self.desktop.captures, [])
        self.desktop.current = replace(self.desktop.current, revision=2)
        finish.set()
        with self.assertRaisesRegex(BrowserBoundaryError, "BROWSER_STALE_REVISION"):
            await task
        self.assertEqual(self.desktop.captures, [])
        self.assertEqual(self.desktop.calls, [])

    async def test_approval_binds_session_tab_revision_and_normal_dispatch(self):
        self.gate.set_local_enabled(True)
        self.desktop.current = replace(self.desktop.current, tab_id="tab-1")
        async def approve(tool, args):
            self.assertEqual(self.desktop.captures, [])
            self.assertEqual(args["browser_approval_state"], {
                "session_id": "session-test", "tab_id": "tab-1",
                "revision": 1, "generation": 1})
            return True
        self.assertEqual(await self.gate.invoke("browser_snapshot", {}, approve), "synthetic-result")
        self.assertEqual(self.desktop.captures, [self.desktop.current])

    async def test_auto_captures_only_after_policy(self):
        self.gate.set_local_enabled(True)
        self.rules["browser_open"] = Decision.AUTO
        self.assertEqual(await self.invoke("browser_open"), "synthetic-result")
        self.assertEqual(self.prompts, [])
        self.assertEqual(self.policy.authorizations, ["browser_open"])
        self.assertEqual(len(self.desktop.captures), 1)

    async def test_close_off_and_stale_revision_without_ticket(self):
        async def approve(*_):
            self.desktop.current = replace(self.desktop.current, revision=2)
            return True
        self.assertEqual(await self.gate.invoke("browser_close", {}, approve), "synthetic-result")
        self.assertEqual(self.desktop.captures, [])
        self.rules["browser_close"] = Decision.DENY
        with self.assertRaisesRegex(BrowserBoundaryError, "policy_denied"):
            await self.invoke("browser_close")
