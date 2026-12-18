"""Consistent versioned outbound User-Agent for the release Agent.

The project version is canonical in package metadata (pyproject.toml); never
hardcode a historical release string in connection headers.
"""
from . import __version__

AGENT_USER_AGENT = f"MCPtoAI-Agent/{__version__}"
