"""Safe OAuth diagnostic fields: no secrets, URLs, or raw exception text."""
from __future__ import annotations
import re
import json

_ERRORS = frozenset({"invalid_request","invalid_client","invalid_grant","unauthorized_client","unsupported_grant_type","invalid_scope","access_denied","server_error","temporarily_unavailable","invalid_redirect_uri","invalid_token","insufficient_scope","invalid_resource"})
_STATUS = re.compile(r"\b(?:Token exchange failed|HTTP|status)\s*\(?\s*([1-5][0-9]{2})\b",re.I)
_DESC = re.compile(r"^[A-Za-z0-9 ,.:;_()'/-]{1,140}$")

def safe_description(raw):
    if not isinstance(raw,str) or not _DESC.fullmatch(raw):return None
    if any(x in raw.lower() for x in ("token","secret","bearer","http","pkce","code_verifier","client_id","state=")):return None
    return raw

def oauth_exception_metadata(exc:BaseException)->dict:
    types=[];statuses=[];errors=[];descriptions=[];messages=[];visited=set()
    def walk(err,depth=0):
        if depth>6 or id(err) in visited:return
        visited.add(id(err))
        typ=type(err).__name__
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}",typ):types.append(typ)
        response=getattr(err,"response",None)
        if response is not None:
            code=getattr(response,"status_code",None)
            if isinstance(code,int) and 100<=code<=599:statuses.append(code)
            try:
                obj=response.json()
                if isinstance(obj,dict):
                    if obj.get("error") in _ERRORS:errors.append(obj["error"])
                    desc=safe_description(obj.get("error_description"))
                    if desc:descriptions.append(desc)
            except Exception:pass
        raw=str(err)[:4096]
        # Allowlisted RFC 9207 diagnostics only: NEVER log a mismatched issuer
        # URL, authorization code, state, token or raw exception text.
        if typ == "OAuthFlowError":
            if "Authorization response missing iss parameter advertised by the authorization server" in raw:
                messages.append("Authorization response missing iss parameter advertised by the authorization server")
            elif "Authorization response iss mismatch:" in raw:
                messages.append("Authorization response issuer mismatch (RFC 9207)")
        match=_STATUS.search(raw)
        if match:statuses.append(int(match.group(1)))
        match=re.search(r"\b(?:"+"|".join(sorted(_ERRORS))+r")\b",raw)
        if match:errors.append(match.group(0))
        # The MCP SDK may embed the error response JSON inside OAuthTokenError
        # instead of exposing a response object. Only keep two allowlisted fields.
        body_start=raw.find("{")
        if body_start>=0:
            try:
                payload=json.loads(raw[body_start:])
                if isinstance(payload,dict):
                    if payload.get("error") in _ERRORS:errors.append(payload["error"])
                    description=safe_description(payload.get("error_description"))
                    if description:descriptions.append(description)
            except (ValueError,TypeError):
                pass
        for child in getattr(err,"exceptions",()) or ():
            if isinstance(child,BaseException):walk(child,depth+1)
        for child in (getattr(err,"__cause__",None),getattr(err,"__context__",None)):
            if isinstance(child,BaseException):walk(child,depth+1)
    walk(exc)
    result={"exception_types":list(dict.fromkeys(types))[:8],"http_status":statuses[0] if statuses else None,"oauth_error":errors[0] if errors else None}
    if descriptions:result["oauth_error_description"]=descriptions[0]
    if messages:result["exception_message"]=messages[0]
    return result

def safe_token_request_metadata(request,*,callback_url:str)->dict:
    from urllib.parse import parse_qs
    try:form=parse_qs(request.content.decode("utf-8"),keep_blank_values=True)
    except Exception:form={}
    method="basic" if "authorization" in request.headers else ("client_secret_post" if form.get("client_secret") else "none")
    return {"event":"token_request","client_auth_method":method,"pkce_verifier_present":bool(form.get("code_verifier")),"redirect_uri_matches":form.get("redirect_uri")==[callback_url],"resource_parameter_present":bool(form.get("resource")),"code_present":bool(form.get("code"))}
