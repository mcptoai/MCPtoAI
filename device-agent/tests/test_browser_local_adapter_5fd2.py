import asyncio
import pytest
from mcptoai_agent.browser_local_adapter import LocalBrowserClient
from mcptoai_agent.browser_authorization import BrowserBoundaryError
from mcptoai_agent.policy import ToolPolicy, Decision

TOOL='browser_open'
async def start(policy=None, timeout=1):
    sent=[]
    client=LocalBrowserClient(sent.append,timeout=timeout)
    task=asyncio.create_task(client.invoke('local','a'*32,policy or ToolPolicy(),TOOL,{'channel':'chrome'}))
    await asyncio.sleep(0)
    return client,task,sent,sent[0]['request_id']

def deliver(c,rid,typ,**extra):
    assert c.handle(dict(type=typ,v=1,request_id=rid,**extra))

@pytest.mark.asyncio
async def test_confirm_and_response():
    c,t,s,r=await start()
    deliver(c,r,'browser_response',ok=True,result={'premature':True})
    assert not t.done()
    deliver(c,r,'browser_authorize');await asyncio.sleep(0)
    assert s[-1]['kind']=='browser_approval_required'
    deliver(c,'b'*32,'browser_approval_decision',approved=True)
    assert not t.done()
    deliver(c,r,'browser_approval_decision',approved=True);await asyncio.sleep(0)
    assert s[-1]['allowed'] is True
    deliver(c,r,'browser_response',ok=True,result={'text':'synthetic'})
    assert await t=={'text':'synthetic'}
    assert not c._pending and s[-1]['kind']=='browser_request_finished'

@pytest.mark.asyncio
async def test_revocation_during_approval():
    p=ToolPolicy();c,t,s,r=await start(p)
    deliver(c,r,'browser_authorize');await asyncio.sleep(0)
    p.revoke(TOOL);deliver(c,r,'browser_approval_decision',approved=True);await asyncio.sleep(0)
    assert s[-1]['allowed'] is False
    deliver(c,r,'browser_response',ok=False,error='policy_denied')
    with pytest.raises(BrowserBoundaryError,match='policy_denied'):await t
    assert not c._pending

@pytest.mark.asyncio
async def test_invalidation_after_response_before_consumer():
    c,t,s,r=await start(ToolPolicy(rules={TOOL:Decision.AUTO}))
    deliver(c,r,'browser_authorize');await asyncio.sleep(0)
    assert s[-1]['allowed'] is True
    deliver(c,r,'browser_response',ok=True,result={'text':'CANARY'})
    c.invalidate()
    with pytest.raises(BrowserBoundaryError,match='BROWSER_CONTEXT_INVALIDATED'):await t
    assert not c._pending

@pytest.mark.asyncio
async def test_timeout_and_cancel_cleanup():
    c,t,s,r=await start(timeout=.02)
    deliver(c,r,'browser_authorize');await asyncio.sleep(0)
    with pytest.raises(BrowserBoundaryError,match='TIMEOUT'):await t
    assert not c._pending
    c,t,s,r=await start();t.cancel()
    with pytest.raises(asyncio.CancelledError):await t
    assert not c._pending and s[-1]['kind']=='browser_request_finished'

@pytest.mark.asyncio
async def test_deny_never_sends_request():
    sent=[];c=LocalBrowserClient(sent.append)
    with pytest.raises(BrowserBoundaryError,match='policy_denied'):
        await c.invoke('local','a'*32,ToolPolicy(rules={TOOL:Decision.DENY}),TOOL,{'channel':'chrome'})
    assert not sent


@pytest.mark.asyncio
async def test_gate_closed_during_authorization_denies_so_desktop_never_runs_the_operation():
    # F-D2-01: kapı yetkilendirme anında kapalıysa Desktop'a allowed:false gider.
    open_ = [True]
    sent = []
    client = LocalBrowserClient(sent.append, timeout=1)
    policy = ToolPolicy(); policy.rules[TOOL] = Decision.AUTO
    task = asyncio.create_task(client.invoke('local', 'a' * 32, policy, TOOL, {'channel': 'chrome'}, gate=lambda: open_[0]))
    await asyncio.sleep(0)
    rid = sent[0]['request_id']
    open_[0] = False
    deliver(client, rid, 'browser_authorize')
    for _ in range(5):
        await asyncio.sleep(0)
    auth = next(m for m in sent if m.get('kind') == 'browser_authorized')
    assert auth['allowed'] is False
    deliver(client, rid, 'browser_response', ok=True, result={'text': 'CANARY'})
    with pytest.raises(BrowserBoundaryError):
        await task


@pytest.mark.asyncio
async def test_gate_closed_before_invoke_sends_nothing():
    sent = []
    client = LocalBrowserClient(sent.append, timeout=1)
    with pytest.raises(BrowserBoundaryError, match="browser_model_tools_disabled"):
        await client.invoke('local', 'a' * 32, ToolPolicy(), TOOL, {'channel': 'chrome'}, gate=lambda: False)
    assert sent == []
