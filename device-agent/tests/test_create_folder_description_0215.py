"""MCP tool metadata must explain nested paths rather than suggesting siblings."""
import asyncio
from dataclasses import replace

from mcptoai_agent.config import settings
from mcptoai_agent.preflight import validate
from mcptoai_agent.tools.host_tools import build_server


def test_create_folder_explains_nested_relative_path_and_one_approval(tmp_path):
    async def inspect():
        server = build_server(replace(settings, allowed_roots=[tmp_path]))
        tools = await server.list_tools()
        return next(t for t in tools if t.name == 'create_folder')
    tool = asyncio.run(inspect())
    description = tool.description
    assert 'relative_path' in description
    assert 'a/b/c' in description
    assert 'intermediate folders' in description
    assert 'ONE create_folder tool call' in description
    assert 'ONE local approval' in description
    assert 'not separate sibling folders' in description


def test_nested_path_preflight_is_single_call_with_two_missing_folders(tmp_path):
    cfg = replace(settings, allowed_roots=[tmp_path])
    reason, metadata = validate('create_folder', {
        'workspace': str(tmp_path), 'relative_path': 'deneme3/2026',
    }, cfg)
    assert reason is None
    assert metadata['folders_to_create'] == ['deneme3', 'deneme3/2026']
    assert not (tmp_path / 'deneme3').exists()
    assert not (tmp_path / '2026').exists()
