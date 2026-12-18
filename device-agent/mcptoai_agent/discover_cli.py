from __future__ import annotations
from .user_agent import AGENT_USER_AGENT
import asyncio,json,os
from urllib.parse import urlparse,parse_qs
import httpx
from mcp import ClientSession,StdioServerParameters
from mcp.shared.auth import AuthorizationCodeResult
from mcp.client.stdio import stdio_client
from .mcp_streamable_compat import streamablehttp_client, _tool_result_is_error
from .oauth_diagnostics import oauth_exception_metadata
from .mcp_config import custom_servers
from .mcp_oauth import OAUTH_CALLBACK_URL, oauth_metadata_for, oauth_provider_for, prepare_oauth_storage, initial_oauth_lock

async def discover(server_id:str):
    server=next((s for s in custom_servers() if s.get('id')==server_id),None)
    if not server: raise RuntimeError('MCP server not found')
    if server.get('transport')=='stdio':
        params=StdioServerParameters(command=server['command'],args=server.get('args') or [],env={**os.environ,**(server.get('env') or {})})
        async with stdio_client(params) as streams:
            async with ClientSession(*streams) as session:
                await session.initialize(); result=await session.list_tools(); return [t.name for t in result.tools]
    lock=initial_oauth_lock(server_id)
    await lock.aacquire(timeout=15)
    try:
        return await _discover_oauth(server_id,server)
    finally:
        lock.release()

def _validated_callback_result(payload: dict) -> AuthorizationCodeResult:
    # SDK >=2.x expects a typed result (code/state/iss), not a positional tuple.
    if not isinstance(payload,dict) or not isinstance(payload.get('code'),str) or not payload['code']:
        raise ValueError('OAuth callback code missing')
    if not isinstance(payload.get('state'),str) or not payload['state']:
        raise ValueError('OAuth callback state missing')
    return AuthorizationCodeResult(code=payload['code'],state=payload['state'],iss=payload.get('iss'))


async def _discover_oauth(server_id,server):
    state={'value':None}
    def stage(name):
        # No code, token, client secret, state or PKCE value in the log.
        print('OAUTH_STAGE '+json.dumps({'step':name,'server_id':server_id}),flush=True)
    async def redirect(url):
        state['value']=(parse_qs(urlparse(url).query).get('state') or [None])[0]
        if not state['value']: raise RuntimeError('OAuth state missing')
        endpoint=OAUTH_CALLBACK_URL
        async with httpx.AsyncClient(headers={"User-Agent": AGENT_USER_AGENT}, timeout=10) as h:
            register=await h.post(endpoint,json={'state':state['value']})
            register.raise_for_status()
        # Log only non-secret OAuth request metadata for diagnostics.
        from urllib.parse import urlparse as _up, parse_qs as _pq
        _q=_pq(_up(url).query)
        print('AUTH_META '+json.dumps({'host':_up(url).netloc,'scope':(_q.get('scope') or [''])[0],'resource':(_q.get('resource') or [''])[0],'authorization_pending':True}),flush=True)
        print('AUTH_URL '+url,flush=True)
    async def callback():
        if not state['value']: raise RuntimeError('OAuth state missing')
        endpoint=OAUTH_CALLBACK_URL
        async with httpx.AsyncClient(headers={"User-Agent": AGENT_USER_AGENT}, timeout=10) as h:
            for _ in range(600):
                r=await h.get(endpoint,params={'state':state['value']})
                if r.status_code==200:
                    d=r.json()
                    if d.get('error'): raise RuntimeError(d['error'])
                    if d.get('code'):
                        stage('code_delivered')
                        return _validated_callback_result(d)
                await asyncio.sleep(1)
        raise TimeoutError('OAuth callback timed out')
    metadata=oauth_metadata_for(server)
    storage=await prepare_oauth_storage(server)
    storage.on_oauth_stage=stage
    auth=oauth_provider_for(server,metadata,storage,redirect,callback)
    async with streamablehttp_client(server['url'],headers=server.get('headers') or {},timeout=20,auth=auth) as streams:
        async with ClientSession(streams[0],streams[1]) as session:
            await session.initialize()
            result=await session.list_tools()
            # Google Drive exposes its tool catalogue before account authorization.
            # A tiny read-only probe forces the actual OAuth challenge so that
            # 'Connect' means an account was really authorized, not merely discovered.
            if server.get('managed_integration') == 'google-drive-official':
                probe=await session.call_tool('list_recent_files',{'pageSize':1,'excludeContentSnippets':True})
                if _tool_result_is_error(probe):
                    raise RuntimeError('Google Drive authorization was not completed')
            stage('tools_list_success')
            return [t.name for t in result.tools]

async def probe_stdio_tool(server_id: str, tool_name: str = "get_me") -> bool:
    server=next((s for s in custom_servers() if s.get('id')==server_id),None)
    if not server or server.get('transport')!='stdio':
        raise RuntimeError('STDIO MCP server not found')
    env=server.get('env') or {}
    # GitHub MCP exposes get_me even without a PAT and returns an OAuth instruction
    # as a successful tool result. Never treat that state as authenticated.
    if server.get('managed_integration') == 'github-official' and not str(env.get('GITHUB_PERSONAL_ACCESS_TOKEN') or '').strip():
        return False
    params=StdioServerParameters(command=server['command'],args=server.get('args') or [],env={**os.environ,**env})
    async with stdio_client(params) as streams:
        async with ClientSession(*streams) as session:
            await session.initialize()
            tools=await session.list_tools()
            if tool_name not in {t.name for t in tools.tools}:
                raise RuntimeError(f'MCP tool not available: {tool_name}')
            result=await session.call_tool(tool_name,{})
            text=' '.join(str(getattr(x,'text','')) for x in (getattr(result,'content',None) or [])).strip()
            if _tool_result_is_error(result):
                raise RuntimeError(text or f'{tool_name} failed')
            # Önce yapısal kontrol: get_me bir kullanıcı JSON'u döndürdüyse (login alanı
            # dolu) token kesin olarak geçerlidir. Profil metninde "to authorize" geçse
            # bile yanlışlıkla reddedilmez.
            try:
                data=json.loads(text)
            except ValueError:
                data=None
            if isinstance(data,dict) and str(data.get('login') or '').strip():
                return True
            # Yapısal olmayan yanıtlar için önceki kontrol: tokensız GitHub MCP, OAuth
            # talimatını başarılı bir araç sonucu olarak döndürür.
            low=text.casefold()
            if 'to authorize' in low or 'authorization' in low and ('http://localhost' in low or 'https://github.com/login' in low):
                return False
            return True

def _friendly_error(exc:BaseException)->dict:
    """User-visible cause classification, never expose raw OAuth URLs/tokens."""
    parts=[]
    def walk(e):
        parts.append(str(e)[:500])
        response=getattr(e,'response',None)
        if response is not None:
            try: parts.append('HTTP_STATUS '+str(response.status_code))
            except Exception: pass
            try:
                challenge=response.headers.get('www-authenticate','').lower()
                # Header content may contain user data; only classify markers.
                for marker in ('insufficient_scope','invalid_token'):
                    if marker in challenge:parts.append(marker)
            except Exception:pass
        for child in getattr(e,'exceptions',[]) or []:walk(child)
    walk(exc)
    low=' | '.join(parts).lower()
    code,title,message='connection_failed','MCP connection failed','The MCP server did not complete tool discovery.'
    if any(x in low for x in ('insufficient_scope','step-up','additional scope')):
        code,title,message='oauth_additional_scope','Additional authorization required','The MCP server requires additional permissions. Reconnect and approve the requested scope.'
    elif any(x in low for x in ('oauth token missing','oauth_token_missing','authorization pending','no oauth token')):
        code,title,message='oauth_token_missing','Authorization not completed','No OAuth token was saved. Start a new connection in MCP settings.'
    elif any(x in low for x in ('oauth token expired','invalid_token','refresh token expired','token has expired')):
        code,title,message='oauth_token_expired','Authorization expired','The saved OAuth token has expired. Reconnect this MCP server.'
    elif any(x in low for x in ('oauth process interrupted','cancelled during oauth','oauth session interrupted')):
        code,title,message='oauth_interrupted','Authorization interrupted','The OAuth connection process stopped before completion. Retry from MCP settings.'
    elif 'invalid_redirect_uri' in low or ('redirect uri' in low and 'not allowed' in low):
        code,title,message='oauth_invalid_redirect_uri','OAuth callback not allowed','This MCP server does not accept the MCPtoAI OAuth callback URL.'
    elif 'registration failed' in low or 'oauthregistrationerror' in low:
        code,title,message='oauth_registration_failed','OAuth registration failed','The MCP server refused OAuth client registration.'
    elif '401' in low or '403' in low or 'unauthorized' in low or 'forbidden' in low or 'access_denied' in low:
        code,title,message='oauth_server_rejected','Authorization refused','The MCP server rejected the authorization or access request.'
    elif 'timed out' in low or 'timeout' in low:
        code,title,message='oauth_timeout','Authorization timed out','The OAuth connection did not finish. Retry from MCP settings.'
    meta=oauth_exception_metadata(exc)
    if meta.get('oauth_error') in ('invalid_grant','invalid_client','unauthorized_client','invalid_redirect_uri'):
        code,title,message='oauth_token_exchange_failed','OAuth token exchange failed','The authorization server refused the OAuth token request. Review its error details and reconnect.'
    status=meta.get('http_status')
    error_type=','.join(meta.get('exception_types') or [])
    detail='category='+code+'; exception_types='+error_type+'; http_status='+(str(status) if status else 'none')+'; oauth_error='+(str(meta.get('oauth_error')) if meta.get('oauth_error') else 'none')
    if meta.get('oauth_error_description'):
        detail+='; oauth_error_description='+str(meta['oauth_error_description'])
    if meta.get('exception_message'):
        detail+='; exception_message='+str(meta['exception_message'])
    return {'code':code,'title':title,'message':message,'detail':detail,**meta}

def run(server_id:str):
    try:
        tools=asyncio.run(discover(server_id)); print('TOOLS '+json.dumps(tools),flush=True); return 0
    except BaseException as exc:
        print('MCP_ERROR '+json.dumps(_friendly_error(exc),ensure_ascii=False),flush=True)
        return 2
