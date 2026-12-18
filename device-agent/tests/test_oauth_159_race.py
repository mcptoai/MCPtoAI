"""#159: no credential leaks; first OAuth never runs in passive Agent."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from mcptoai_agent import discover_cli, mcp_oauth, mcp_config, relay_client

SID='mcp-0123456789ab'
SERVER={'id':SID,'name':'Cloudflare','transport':'streamable-http','url':'https://mcp.cloudflare.com/mcp','enabled':True}


@pytest.mark.asyncio
async def test_background_tokens_absent_never_attempts_registration_or_http(monkeypatch,tmp_path):
    monkeypatch.setattr(relay_client,'custom_servers',lambda:[SERVER])
    monkeypatch.setattr(relay_client,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(mcp_oauth.FileTokenStorage,'get_tokens',lambda self:asyncio.sleep(0,result=None))
    async def unexpected(*args,**kwargs):raise AssertionError('background must not register OAuth client')
    monkeypatch.setattr(relay_client,'prepare_oauth_storage',unexpected)
    @asynccontextmanager
    async def unauthenticated(*a,**k):
        raise RuntimeError('401 Unauthorized')
        yield
    monkeypatch.setattr(relay_client,'streamablehttp_client',unauthenticated)
    client=object.__new__(relay_client.RelayClient)
    client._stdio_runtimes={};client._remote_tool_map={};client._remote_tool_specs={}
    result=await client._discover_mcp_tools(allow_oauth_prompt=False)
    assert result=={SID:[]}
    assert client._oauth_pending_server_ids=={SID}


@pytest.mark.asyncio
async def test_initial_oauth_cli_owns_lock_and_passive_reconnect_does_not_compete(monkeypatch,tmp_path):
    monkeypatch.setattr(mcp_oauth,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(discover_cli,'custom_servers',lambda:[SERVER])
    monkeypatch.setattr(relay_client,'custom_servers',lambda:[SERVER])
    monkeypatch.setattr(relay_client,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(mcp_oauth.FileTokenStorage,'get_tokens',lambda self:asyncio.sleep(0,result=None))
    monkeypatch.setattr(relay_client,'prepare_oauth_storage',lambda *a,**k:(_ for _ in ()).throw(AssertionError('background DCR')))
    @asynccontextmanager
    async def unauthenticated(*a,**k):
        raise RuntimeError('401 Unauthorized')
        yield
    monkeypatch.setattr(relay_client,'streamablehttp_client',unauthenticated)
    client=object.__new__(relay_client.RelayClient)
    client._stdio_runtimes={};client._remote_tool_map={};client._remote_tool_specs={}
    inside=asyncio.Event();release=asyncio.Event();starts=[]
    async def simulated_cli(sid,server):
        starts.append(sid);inside.set();await release.wait();return ['a','b','c']
    monkeypatch.setattr(discover_cli,'_discover_oauth',simulated_cli)
    cli=asyncio.create_task(discover_cli.discover(SID));await asyncio.wait_for(inside.wait(),2)
    # Registration remains serialized while the background Agent reconnects.
    assert await client._discover_mcp_tools(allow_oauth_prompt=False)=={SID:[]}
    assert client._oauth_pending_server_ids=={SID}
    second=asyncio.create_task(discover_cli.discover(SID));await asyncio.sleep(.1)
    assert len(starts)==1
    release.set();assert await cli==['a','b','c'];assert await second==['a','b','c'];assert starts==[SID,SID]


@pytest.mark.asyncio
async def test_duplicate_first_login_one_per_server_and_distinct_ids(monkeypatch,tmp_path):
    monkeypatch.setattr(mcp_oauth,'config_dir',lambda:tmp_path)
    other='mcp-111111111111'; servers=[SERVER,{**SERVER,'id':other}]
    monkeypatch.setattr(discover_cli,'custom_servers',lambda:servers)
    active=set();max_same=0;counts={SID:0,other:0}
    async def simulated(sid,server):
        nonlocal max_same
        counts[sid]+=1
        assert sid not in active
        active.add(sid);max_same=max(max_same,len(active));await asyncio.sleep(.05);active.remove(sid);return [sid]
    monkeypatch.setattr(discover_cli,'_discover_oauth',simulated)
    output=await asyncio.gather(discover_cli.discover(SID),discover_cli.discover(SID),discover_cli.discover(other))
    assert output==[[SID],[SID],[other]]
    assert max_same==2  # different server ids are independent


def test_oauth_failure_categories_do_not_leak_raw_values():
    cases={'oauth_token_missing':'No OAuth token was saved','oauth token expired':'oauth_token_expired',
        'insufficient_scope':'oauth_additional_scope','HTTP 403 Forbidden':'oauth_server_rejected',
        'OAuth process interrupted':'oauth_interrupted'}
    for raw,expected in cases.items():
        err=discover_cli._friendly_error(RuntimeError(raw+' bearer SECRET_TOKEN_TEST ?code=SECRET_CODE'))
        assert err['code']==('oauth_token_missing' if raw=='oauth_token_missing' else expected) if raw!='oauth_token_missing' else err['code']=='oauth_token_missing'
        assert 'SECRET' not in json.dumps(err)


def test_readd_same_name_gets_new_id_and_does_not_inherit_token_namespace(monkeypatch,tmp_path):
    monkeypatch.setattr(mcp_config,'PATH',tmp_path/'mcp-tools.json')
    monkeypatch.setattr(mcp_config,'validate_remote_mcp_url',lambda url:url)
    monkeypatch.setattr(mcp_config,'store_map',lambda *a,**k:[])
    monkeypatch.setattr(mcp_config,'load_map',lambda *a,**k:{})
    monkeypatch.setattr(mcp_oauth,'delete_oauth_storage',lambda sid:None)
    first=mcp_config.add_server('Cloudflare',transport='streamable-http',url=SERVER['url'])
    assert mcp_config.remove_server(first['id']) is True
    second=mcp_config.add_server('Cloudflare',transport='streamable-http',url=SERVER['url'])
    assert first['name']==second['name']
    assert first['id']!=second['id']
    assert mcp_oauth.FileTokenStorage(first['id']).token_key!=mcp_oauth.FileTokenStorage(second['id']).token_key

@pytest.mark.asyncio
async def test_public_streamable_http_without_oauth_still_discovers_tools(monkeypatch,tmp_path):
    monkeypatch.setattr(relay_client,'custom_servers',lambda:[SERVER])
    monkeypatch.setattr(relay_client,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(mcp_oauth.FileTokenStorage,'get_tokens',lambda self:asyncio.sleep(0,result=None))
    from contextlib import asynccontextmanager
    @asynccontextmanager
    async def public_transport(*args,**kwargs):
        assert kwargs['auth'] is None
        yield (object(),object())
    class PublicSession:
        def __init__(self,*args):pass
        async def __aenter__(self):return self
        async def __aexit__(self,*args):pass
        async def initialize(self):return None
        async def list_tools(self):return SimpleNamespace(tools=[SimpleNamespace(name='read_public')])
    monkeypatch.setattr(relay_client,'streamablehttp_client',public_transport)
    monkeypatch.setattr(relay_client,'ClientSession',PublicSession)
    client=object.__new__(relay_client.RelayClient)
    client._stdio_runtimes={};client._remote_tool_map={};client._remote_tool_specs={}
    cached=[]
    client._cache_remote_tools=lambda server,tools:cached.append([t.name for t in tools])
    assert await client._discover_mcp_tools(allow_oauth_prompt=False)=={SID:['read_public']}
    assert client._oauth_pending_server_ids==set()
    assert cached==[['read_public']]


@pytest.mark.asyncio
async def test_token_saved_stage_only_after_vault_readback(monkeypatch,tmp_path):
    from mcp.shared.auth import OAuthToken
    key_store={};events=[]
    monkeypatch.setattr(mcp_oauth,'config_dir',lambda:tmp_path)
    monkeypatch.setattr(mcp_oauth,'get_secret',lambda key:key_store.get(key))
    async def mutate(fn):fn(key_store)
    monkeypatch.setattr(mcp_oauth,'amutate',mutate)
    storage=mcp_oauth.FileTokenStorage(SID)
    storage.on_oauth_stage=events.append
    token=OAuthToken(access_token='TEST_ONLY',token_type='Bearer',expires_in=3600)
    await storage.set_tokens(token)
    assert events==['token_exchange_success','token_saved']
    assert (await storage.get_tokens()).access_token=='TEST_ONLY'
    assert not storage.path.exists()  # Token stays in vault, not metadata JSON.


def test_initial_oauth_file_lock_excludes_second_process(tmp_path):
    import subprocess
    import sys
    lockfile=str(tmp_path/'oauth-initial-mcp-0123456789ab.lock')
    script='''import sys,time
from mcptoai_agent.credential_lock import CredentialLock,CredentialLockTimeout
from pathlib import Path
l=CredentialLock(lambda:Path(sys.argv[1]),timeout=float(sys.argv[2]))
try:
 l.acquire();print('ACQUIRED',flush=True);time.sleep(float(sys.argv[3]));l.release()
except CredentialLockTimeout:print('BUSY',flush=True);sys.exit(3)
'''
    env={**os.environ,'PYTHONPATH':str(Path(__file__).resolve().parents[1])}
    holder=subprocess.Popen([sys.executable,'-c',script,lockfile,'2','1.2'],env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    try:
        assert holder.stdout.readline().strip()=='ACQUIRED'
        blocked=subprocess.run([sys.executable,'-c',script,lockfile,'.2','.01'],env=env,capture_output=True,text=True,timeout=5)
        assert blocked.returncode==3
        assert 'BUSY' in blocked.stdout
    finally:
        holder.wait(timeout=4)
        assert holder.returncode==0


def test_remove_while_cli_holds_initial_oauth_lock_refuses_and_preserves_server(monkeypatch,tmp_path):
    monkeypatch.setattr(mcp_config,'PATH',tmp_path/'mcp-tools.json')
    monkeypatch.setattr(mcp_config,'validate_remote_mcp_url',lambda url:url)
    monkeypatch.setattr(mcp_config,'store_map',lambda *a,**k:[])
    monkeypatch.setattr(mcp_config,'load_map',lambda *a,**k:{})
    monkeypatch.setattr(mcp_oauth,'config_dir',lambda:tmp_path)
    item=mcp_config.add_server('Cloudflare',transport='streamable-http',url=SERVER['url'])
    lock=mcp_oauth.initial_oauth_lock(item['id'])
    lock.acquire()
    try:
        # Re-entrant same-process ownership is allowed, so a second actual
        # process must test contention (covered by test_initial...file_lock).
        from unittest.mock import patch
        from mcptoai_agent.credential_lock import CredentialLockTimeout
        with patch.object(lock,'acquire',side_effect=CredentialLockTimeout('busy')):
            with pytest.raises(ValueError,match='OAuth authorization is in progress'):
                mcp_config.remove_server(item['id'])
        assert any(s['id']==item['id'] for s in mcp_config.custom_servers())
    finally:
        lock.release()
