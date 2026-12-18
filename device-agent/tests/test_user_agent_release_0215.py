from pathlib import Path
import tomllib
import httpx
from mcptoai_agent.user_agent import AGENT_USER_AGENT
from mcptoai_agent.mcp_streamable_compat import create_mcp_http_client


def test_user_agent_matches_declared_agent_package_version():
    version=tomllib.loads((Path(__file__).parents[1]/"pyproject.toml").read_text())["project"]["version"]
    assert AGENT_USER_AGENT==f"MCPtoAI-Agent/{version}"


def test_outbound_http_client_uses_custom_header():
    with httpx.Client(headers={"User-Agent":AGENT_USER_AGENT}) as client:
        assert client.headers["user-agent"]==AGENT_USER_AGENT
