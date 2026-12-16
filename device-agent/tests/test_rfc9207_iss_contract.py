"""RFC 9207 contract against pinned MCP SDK without requests or tokens."""
import unittest
from types import SimpleNamespace
from mcp.client.auth.oauth2 import validate_authorization_response_iss, OAuthFlowError
from mcptoai_agent.discover_cli import _validated_callback_result

class IssContract(unittest.TestCase):
    def metadata(self, supported=True):
        return SimpleNamespace(issuer="https://mcp.cloudflare.com",authorization_response_iss_parameter_supported=supported)
    def test_valid_issuer(self):
        v=_validated_callback_result({"code":"FAKE","state":"FAKE_STATE","iss":"https://mcp.cloudflare.com"})
        validate_authorization_response_iss(v.iss,self.metadata())
    def test_missing_required_issuer_rejected(self):
        with self.assertRaisesRegex(OAuthFlowError,"missing iss parameter"):
            validate_authorization_response_iss(None,self.metadata())
    def test_invalid_issuer_rejected_before_token_request(self):
        with self.assertRaisesRegex(OAuthFlowError,"iss mismatch"):
            validate_authorization_response_iss("https://wrong.example",self.metadata())
    def test_second_rfc9207_server_linear_issuer_exact(self):
        linear=SimpleNamespace(issuer="https://mcp.linear.app",authorization_response_iss_parameter_supported=True)
        validate_authorization_response_iss("https://mcp.linear.app",linear)
        with self.assertRaisesRegex(OAuthFlowError,"missing iss"):
            validate_authorization_response_iss(None,linear)
        with self.assertRaisesRegex(OAuthFlowError,"iss mismatch"):
            validate_authorization_response_iss("https://mcp.cloudflare.com",linear)

    def test_optional_issuer_for_legacy_server(self):
        validate_authorization_response_iss(None,self.metadata(False))
    def test_issuer_is_exact_string_comparison(self):
        with self.assertRaisesRegex(OAuthFlowError,"iss mismatch"):
            validate_authorization_response_iss("https://mcp.cloudflare.com/",self.metadata())

if __name__=="__main__":
    unittest.main()
