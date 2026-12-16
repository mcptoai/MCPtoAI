"""0.2.16-rc.2: local JSONL permission generation + live revocation."""
import asyncio
import json
from pathlib import Path

import pytest

from mcptoai_agent import mcp_config
from mcptoai_agent.policy import Decision, ToolPolicy


@pytest.fixture
def config_path(tmp_path, monkeypatch):
    file = tmp_path / "mcp-tools.json"
    monkeypatch.setattr(mcp_config, "PATH", file)
    return file


def local_policy():
    return ToolPolicy(
        rules=mcp_config.load_rules(),
        rule_provider=lambda tool: mcp_config.load_rules().get(tool),
        generation_provider=mcp_config.load_permission_generation,
    )


def desktop_write(config_path, changes):
    """Mirror Desktop main.js writeConfig: atomic write + increment epoch."""
    old = json.loads(config_path.read_text()) if config_path.exists() else {}
    old.setdefault("tools", {}).update(changes)
    old["permission_generation"] = old.get("permission_generation", 0) + 1
    tmp = config_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(old))
    tmp.replace(config_path)


def test_deny_outweighs_persisted_session_grant_without_agent_restart(config_path):
    policy = local_policy()
    policy.session_grants.add("read_file")
    assert policy.decide("read_file") is Decision.AUTO
    desktop_write(config_path, {"read_file": "deny"})
    assert policy.decide("read_file") is Decision.DENY
    assert "read_file" not in policy.session_grants


def test_live_jsonl_rule_provider_immediate_revoke(config_path):
    policy = local_policy()
    mcp_config.save_rules({"disk_usage": "auto"})
    assert policy.decide("disk_usage") is Decision.AUTO
    desktop_write(config_path, {"disk_usage": "deny"})
    assert policy.decide("disk_usage") is Decision.DENY
    desktop_write(config_path, {"disk_usage": "confirm"})
    assert policy.decide("disk_usage") is Decision.CONFIRM


@pytest.mark.parametrize("next_rule", ["deny", "auto", "confirm"])
def test_pending_approval_rejected_if_permission_generation_changes(config_path, next_rule):
    async def exercise():
        policy = local_policy()
        ready, finish = asyncio.Event(), asyncio.Event()
        async def approve(tool, args):
            ready.set()
            await finish.wait()
            return True
        task = asyncio.create_task(policy.authorize("read_file", {"path": "a"}, approve))
        await ready.wait()
        before = policy.current_generation()
        desktop_write(config_path, {"read_file": next_rule})
        assert policy.current_generation() != before
        finish.set()
        allowed, reason = await task
        assert allowed is False
        assert reason in {"policy_denied", "permission_generation_changed"}
    asyncio.run(exercise())


def test_same_rule_write_still_revokes_old_approval(config_path):
    async def exercise():
        policy = local_policy()
        ready, finish = asyncio.Event(), asyncio.Event()
        async def approve(*_):
            ready.set()
            await finish.wait()
            return True
        task = asyncio.create_task(policy.authorize("read_file", {}, approve))
        await ready.wait()
        desktop_write(config_path, {"read_file": "confirm"})
        finish.set()
        assert await task == (False, "permission_generation_changed")
    asyncio.run(exercise())


def test_config_writes_increment_persistent_permission_generation(config_path):
    assert mcp_config.load_permission_generation() == 0
    mcp_config.save_rules({"read_file": "deny"})
    assert mcp_config.load_permission_generation() == 1
    mcp_config.save_capability("files", "confirm")
    assert mcp_config.load_permission_generation() == 2
    assert json.loads(config_path.read_text())["permission_generation"] == 2


def test_invalid_generation_fails_closed(config_path):
    config_path.write_text(json.dumps({"permission_generation": -1}))
    policy = local_policy()
    with pytest.raises(ValueError, match="generation"):
        policy.current_generation()


def test_desktop_jsonl_wires_live_rules_and_counter_without_restart():
    source = (Path(__file__).resolve().parents[1] / "mcptoai_agent" / "__main__.py").read_text()
    assert "desktop-chat-jsonl" in source
    idx = source.index("elif args.cmd == \"desktop-chat-jsonl\":")
    snippet = source[idx:source.index("elif args.cmd == \"chat-once-json\":",idx)]
    assert "rule_provider=lambda tool: load_rules().get(tool)" in snippet
    assert "generation_provider=load_permission_generation" in snippet


def test_desktop_main_writes_generation_atomically():
    source = (Path(__file__).resolve().parents[2] / "desktop" / "src" / "main.js").read_text()
    assert "data.permission_generation=generation+1" in source
    assert "fs.renameSync(tmp,configPath)" in source


def test_agent_dispatch_checks_generation_again_after_approval():
    source = (Path(__file__).resolve().parents[1] / "mcptoai_agent" / "agent.py").read_text()
    assert "authorization_generation = self.policy.current_generation()" in source
    assert "self.policy.current_generation() != authorization_generation" in source
    assert source.index("self.policy.current_generation() != authorization_generation") < source.index("execution_started_ns = time.monotonic_ns()")


def test_explicit_policy_invalidation_rejects_pending_even_if_rule_same():
    async def exercise():
        policy = ToolPolicy(rules={"read_file": Decision.CONFIRM})
        pending, resume = asyncio.Event(), asyncio.Event()
        async def approve(*_):
            pending.set(); await resume.wait(); return True
        task=asyncio.create_task(policy.authorize("read_file", {}, approve))
        await pending.wait()
        policy.invalidate_permissions()
        resume.set()
        assert await task == (False, "permission_generation_changed")
    asyncio.run(exercise())

def test_live_desktop_jsonl_revocation_blocks_actual_agent_file_write(config_path, tmp_path):
    from dataclasses import replace
    from mcptoai_agent.agent import AgentSession
    from mcptoai_agent.config import settings
    from mcptoai_agent.providers.base import AssistantTurn, Provider, ToolCall
    from mcptoai_agent.tools import build_server

    target = tmp_path / "must-not-exist.txt"
    class OneWrite(Provider):
        name = "test"
        def __init__(self):
            super().__init__("x", "test")
            self.count = 0
        async def complete(self, system, messages, tools):
            self.count += 1
            if self.count == 1:
                return AssistantTurn(tool_calls=[ToolCall("call-1", "write_file", {
                    "path": str(target), "content": "forbidden"
                })])
            return AssistantTurn(text="done")

    cfg = replace(settings, allowed_roots=[tmp_path.resolve()])
    policy = local_policy()
    session = AgentSession(cfg, OneWrite(), build_server(cfg), policy=policy)
    emitted = []

    async def approve(tool, args):
        # The Desktop changes permission while the same agent process awaits.
        desktop_write(config_path, {"write_file": "deny"})
        return True

    async def emit(event):
        emitted.append(event)

    asyncio.run(session.run("write a file", approve, emit))
    assert not target.exists(), "The revoked tool must never execute"
    assert any(e.get("type") == "tool_result" and e.get("is_error") for e in emitted)


def test_generation_changed_to_auto_does_not_replay_approved_write(config_path, tmp_path):
    from dataclasses import replace
    from mcptoai_agent.agent import AgentSession
    from mcptoai_agent.config import settings
    from mcptoai_agent.providers.base import AssistantTurn, Provider, ToolCall
    from mcptoai_agent.tools import build_server

    target = tmp_path / "new-auto-must-not-execute.txt"
    class OneWrite(Provider):
        name = "test"
        def __init__(self):
            super().__init__("x", "test")
            self.called = 0
        async def complete(self, system, messages, tools):
            self.called += 1
            if self.called == 1:
                return AssistantTurn(tool_calls=[ToolCall("call-2", "write_file", {
                    "path": str(target), "content": "old-generation"
                })])
            return AssistantTurn(text="done")

    cfg = replace(settings, allowed_roots=[tmp_path.resolve()])
    session = AgentSession(cfg, OneWrite(), build_server(cfg), policy=local_policy())

    async def approve(*args):
        # Even a relaxation must not validate an earlier approval.
        desktop_write(config_path, {"write_file": "auto"})
        return True
    async def emit(*args):
        pass

    asyncio.run(session.run("write", approve, emit))
    assert not target.exists()
