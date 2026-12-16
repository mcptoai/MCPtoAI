"""0.2.15rc4: TLS trust + sensitive-free OAuth diagnostics."""
import os, subprocess, sys, unittest
from pathlib import Path
import httpx2
from mcp.shared.auth import AuthorizationCodeResult
from mcptoai_agent.oauth_diagnostics import oauth_exception_metadata, safe_token_request_metadata
from mcptoai_agent.discover_cli import _validated_callback_result

class TlsOAuthRc4(unittest.TestCase):
    def test_callback_is_sdk_model_not_tuple(self):
        result=_validated_callback_result({"code":"FAKE_SECRET","state":"FAKE_STATE","iss":"https://issuer.example"})
        self.assertIsInstance(result,AuthorizationCodeResult)
        self.assertEqual(result.state,"FAKE_STATE")
        self.assertEqual(result.iss,"https://issuer.example")
        self.assertEqual(result.code,"FAKE_SECRET")
        with self.assertRaises(ValueError):
            _validated_callback_result({"code":"bad","state":""})

    def test_real_pinned_mcp_sdk_consumes_callback_object_not_tuple(self):
        # Invokes the actual mcp==2.3.0 SDK method; no network requests.
        import asyncio, types, importlib.metadata
        from urllib.parse import urlparse, parse_qs
        from mcp.client.auth import OAuthClientProvider
        self.assertEqual(importlib.metadata.version("mcp"),"2.3.0")
        def provider_with_callback(typed):
            query={"value":None}
            async def redirect(url):
                query["value"]=parse_qs(urlparse(url).query)["state"][0]
            async def callback():
                d={"code":"QA_ONLY_FAKE_CODE","state":query["value"]}
                return _validated_callback_result(d) if typed else (d["code"],d["state"])
            ctx=types.SimpleNamespace(
                client_metadata=types.SimpleNamespace(redirect_uris=["http://127.0.0.1:8873/callback"],scope=None),
                client_info=types.SimpleNamespace(client_id="qa-client"),
                oauth_metadata=None,server_url="https://qa.invalid",
                get_authorization_base_url=lambda url:url,
                should_include_resource_param=lambda version:False,
                protocol_version=None,redirect_handler=redirect,callback_handler=callback)
            return types.SimpleNamespace(context=ctx)
        method=OAuthClientProvider._perform_authorization_code_grant
        code,verifier=asyncio.run(method(provider_with_callback(True)))
        self.assertEqual(code,"QA_ONLY_FAKE_CODE")
        self.assertTrue(verifier)
        with self.assertRaises(AttributeError):
            asyncio.run(method(provider_with_callback(False)))

    def test_rfc9207_messages_are_safe_allowlisted_no_issuer_or_secret(self):
        from mcp.client.auth.oauth2 import OAuthFlowError
        missing=oauth_exception_metadata(OAuthFlowError(
            "Authorization response missing iss parameter advertised by the authorization server"))
        self.assertEqual(missing.get("exception_message"),
            "Authorization response missing iss parameter advertised by the authorization server")
        mismatch=oauth_exception_metadata(OAuthFlowError(
            "Authorization response iss mismatch: https://SECRET.example/path?state=TOKEN != https://expected.example/"))
        self.assertEqual(mismatch.get("exception_message"),
            "Authorization response issuer mismatch (RFC 9207)")
        self.assertNotIn("SECRET",str(mismatch))
        self.assertNotIn("https://",str(mismatch))
        other=oauth_exception_metadata(OAuthFlowError("unclassified SECRET bearer token"))
        self.assertNotIn("exception_message",other)

    def test_token_request_never_reveals_pkce_code_or_client_secret(self):
        request=httpx2.Request("POST","https://mcp.example/token",
            data={"grant_type":"authorization_code","code":"SENSITIVE_CODE","code_verifier":"SENSITIVE_PKCE",
                  "redirect_uri":"https://app.mcptoai.com/api/mcp/oauth/callback","client_id":"SENSITIVE_CLIENT",
                  "resource":"https://mcp.example/mcp"})
        meta=safe_token_request_metadata(request,callback_url="https://app.mcptoai.com/api/mcp/oauth/callback")
        self.assertTrue(meta["pkce_verifier_present"])
        self.assertTrue(meta["redirect_uri_matches"])
        self.assertTrue(meta["resource_parameter_present"])
        self.assertEqual(meta["client_auth_method"],"none")
        self.assertNotIn("SENSITIVE",str(meta))

    def test_exception_group_only_safe_metadata(self):
        class FakeResponse:
            status_code=400
            def json(self):
                return {"error":"invalid_grant","error_description":"PKCE token secret abcdefg","access_token":"SENSITIVE_ACCESS"}
        class Failure(Exception):
            pass
        err=Failure("https://mcp.example/token?code=SENSITIVE_CODE")
        err.response=FakeResponse()
        metadata=oauth_exception_metadata(ExceptionGroup("secret SENSITIVE_GROUP",[err]))
        self.assertIn("Failure",metadata["exception_types"])
        self.assertEqual(metadata["http_status"],400)
        self.assertEqual(metadata["oauth_error"],"invalid_grant")
        self.assertNotIn("SENSITIVE",str(metadata))
        self.assertNotIn("secret",str(metadata).lower())

    def test_sdk_oauth_token_error_body_redacted_and_described(self):
        error=RuntimeError('Token exchange failed (400): {"error":"invalid_grant","error_description":"Authorization code expired","access_token":"DO_NOT_LOG_THIS"}')
        metadata=oauth_exception_metadata(error)
        self.assertEqual(metadata["http_status"],400)
        self.assertEqual(metadata["oauth_error"],"invalid_grant")
        self.assertEqual(metadata["oauth_error_description"],"Authorization code expired")
        self.assertNotIn("DO_NOT_LOG_THIS",str(metadata))

    def test_certifi_verified_fallback_if_os_backend_unavailable(self):
        script=("import sys;sys.modules['truststore']=None;"
            "from mcptoai_agent.tls_policy import install_tls_policy;"
            "assert install_tls_policy()=='certifi_fallback';"
            "import ssl;ctx=ssl.create_default_context();"
            "assert ctx.verify_mode==ssl.CERT_REQUIRED and ctx.check_hostname;"
            "assert install_tls_policy()=='certifi_fallback'")
        env={**os.environ,"PYTHONPATH":str(Path(__file__).resolve().parents[1])}
        run=subprocess.run([sys.executable,"-c",script],env=env,text=True,capture_output=True,timeout=20)
        self.assertEqual(run.returncode,0,run.stderr)

    def test_native_trust_injects_before_http_clients(self):
        script=("from mcptoai_agent.tls_policy import install_tls_policy; "
            "assert install_tls_policy()=='os_truststore'; "
            "import ssl,truststore,urllib.request,httpx,httpx2,websockets; "
            "assert ssl.SSLContext is truststore.SSLContext; "
            "ctx=ssl.create_default_context(); "
            "assert isinstance(ctx,truststore.SSLContext); "
            "assert ctx.verify_mode==ssl.CERT_REQUIRED; "
            "assert ctx.check_hostname; "
            "assert install_tls_policy()=='os_truststore'")
        env={**os.environ,"PYTHONPATH":str(Path(__file__).resolve().parents[1])}
        run=subprocess.run([sys.executable,"-c",script],env=env,text=True,capture_output=True,timeout=20)
        self.assertEqual(run.returncode,0,run.stderr)

if __name__=="__main__":
    unittest.main()
