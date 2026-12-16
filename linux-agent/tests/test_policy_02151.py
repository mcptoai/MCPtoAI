"""#176: DENY has priority over stale grants and pending approvals."""
import asyncio
from mcptoai_linux.policy import ToolPolicy, Decision

def test_explicit_deny_outweighs_session_grant():
    p=ToolPolicy(rules={"read_file":Decision.DENY},session_grants={"read_file"})
    assert p.decide("read_file")==Decision.DENY
    assert "read_file" not in p.session_grants

def test_grant_for_confirm_does_not_override_new_deny():
    live={"read_file":Decision.CONFIRM}
    p=ToolPolicy(rules={"read_file":Decision.CONFIRM},session_grants={"read_file"},
                 rule_provider=lambda tool: live.get(tool))
    assert p.decide("read_file")==Decision.AUTO
    live["read_file"]=Decision.DENY
    assert p.decide("read_file")==Decision.DENY

def test_pending_approval_cannot_override_revocation():
    async def exercise():
        entered=asyncio.Event();release=asyncio.Event()
        live={"read_file":Decision.CONFIRM}
        policy=ToolPolicy(rules={"read_file":Decision.CONFIRM},rule_provider=lambda tool:live.get(tool))
        async def approve(_tool,_args):
            entered.set();await release.wait();return True
        running=asyncio.create_task(policy.authorize("read_file",{},approve))
        await entered.wait()
        live["read_file"]=Decision.DENY
        release.set()
        assert await running==(False,"policy_denied")
    asyncio.run(exercise())

def test_pending_relay_approvals_revoked_when_permissions_change():
    import ast
    from pathlib import Path
    from types import SimpleNamespace
    # Isolate the exact production method; no network stack or FastMCP import
    # is necessary to test revocation semantics.
    source=Path(__file__).resolve().parents[1] / "mcptoai_linux" / "relay_client.py"
    module=ast.parse(source.read_text(encoding="utf-8"))
    klass=next(x for x in module.body if isinstance(x,ast.ClassDef) and x.name=="RelayClient")
    method=next(x for x in klass.body if isinstance(x,ast.FunctionDef) and x.name=="_invalidate_pending_permissions")
    unit=ast.fix_missing_locations(ast.Module(body=[ast.ClassDef(
        name="PermissionHarness",bases=[],keywords=[],body=[method],decorator_list=[])],type_ignores=[]))
    namespace={}
    exec(compile(unit,str(source),"exec"),namespace)
    async def check():
        fut=asyncio.get_running_loop().create_future()
        policy=ToolPolicy(rules={"read_file":Decision.CONFIRM},session_grants={"read_file"})
        client=namespace["PermissionHarness"]()
        client.sessions={"sample":SimpleNamespace(policy=policy)}
        client.pending_approvals={"approval":(fut,"sample")}
        client._invalidate_pending_permissions()
        assert await fut is False
        assert policy.session_grants==set()
        assert client.pending_approvals=={}
    asyncio.run(check())
