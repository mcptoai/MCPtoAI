"""G9 checks the serialized provider requests without contacting a service."""
import asyncio
import json
import logging
import os

import httpx
import pytest
from anthropic import AsyncAnthropic
import anthropic._base_client as anthropic_base
from fastmcp import Client
from openai import AsyncOpenAI

from mcptoai_agent.browser_model_specs import browser_specs, semantic_specs
from mcptoai_agent.config import Settings
from mcptoai_agent.providers.anthropic_provider import AnthropicProvider
from mcptoai_agent.providers.base import ToolSpec
from mcptoai_agent.providers.openai_provider import OpenAIProvider
from mcptoai_agent.providers.siwc_responses import request_payload
from mcptoai_agent.providers.siwc_provider import SIWCProvider
from mcptoai_agent.providers.tool_schemas import schema_error
from mcptoai_agent.tools.host_tools import build_server

FORBIDDEN = {"oneOf", "anyOf", "allOf", "enum", "const", "not"}


def assert_schema(schema, strict=False):
    assert isinstance(schema, dict)
    assert schema.get("type") == "object"
    assert not FORBIDDEN.intersection(schema), FORBIDDEN.intersection(schema)
    properties = schema.get("properties", {})
    assert isinstance(properties, dict)
    required = schema.get("required", [])
    assert isinstance(required, list) and len(required) == len(set(required))
    assert set(required) <= set(properties)
    if strict:
        def check(node):
            if not isinstance(node, dict):
                return
            if node.get("type") == "object" or "properties" in node:
                assert node.get("additionalProperties") is False
                assert set(node.get("required", [])) == set(node.get("properties", {}))
                for child in node.get("properties", {}).values():
                    check(child)
            if "items" in node:
                check(node["items"])
            for child in node.get("anyOf", []):
                check(child)
        check(schema)


async def local_specs():
    async with Client(build_server(Settings())) as client:
        return [ToolSpec(t.name, t.description or "", t.input_schema) for t in await client.list_tools()]


def all_specs():
    parked = []
    if os.environ.get("MCPTOAI_G9_TEST_DEVTOOLS") == "1":
        from mcptoai_agent.browser_model_specs import devtools_layer1_specs
        parked = devtools_layer1_specs()
        assert len(parked) == 4
    return asyncio.run(local_specs()) + browser_specs() + semantic_specs() + parked + [
        ToolSpec("remote_valid", "Remote tool", {"type": "object", "properties": {"q": {"type": "string"}}}),
        ToolSpec("remote_invalid", "Remote tool", {"type": "object", "oneOf": [{"required": ["q"]}]})
    ]


@pytest.mark.parametrize("provider", ["openai", "anthropic", "siwc"])
def test_actual_provider_payload(provider, monkeypatch):
    monkeypatch.setattr("mcptoai_agent.provider_guard.ensure_provider_request_allowed", lambda: None)
    captured = []

    wire = getattr(anthropic_base, "httpx2", httpx) if provider == "anthropic" else httpx

    def handler(request):
        captured.append(json.loads(request.content))
        if provider == "openai":
            return wire.Response(200, json={"id": "test", "object": "chat.completion", "created": 0,
                "model": "test", "choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]})
        return wire.Response(200, json={"id": "test", "type": "message", "role": "assistant",
            "model": "test", "content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1}})

    specs = all_specs()
    if provider == "siwc":
        def stream_handler(request):
            captured.append(json.loads(request.content))
            return httpx.Response(200, text='data: {"type":"response.completed"}\n\n',
                                  headers={"content-type": "text/event-stream"})
        async def send_siwc():
            async with httpx.AsyncClient(transport=httpx.MockTransport(stream_handler)) as http:
                await SIWCProvider._request(http, "test", request_payload("test", "system", [{"role": "user", "content": "hi"}], specs))
        asyncio.run(send_siwc())
        assert len(captured) == 1
        payload = captured[0]
    else:
        async def send():
            async with wire.AsyncClient(transport=wire.MockTransport(handler)) as http:
                if provider == "openai":
                    p = OpenAIProvider.__new__(OpenAIProvider)
                    p.base_url = "https://example.invalid/v1"
                    p.client = AsyncOpenAI(api_key="test", base_url=p.base_url, http_client=http, max_retries=0)
                else:
                    p = AnthropicProvider.__new__(AnthropicProvider)
                    p.client = AsyncAnthropic(api_key="test", base_url="https://example.invalid", http_client=http, max_retries=0)
                p.model = "test"
                await p.complete("system", [{"role": "user", "content": "hi"}], specs)
        asyncio.run(send())
        assert len(captured) == 1
        payload = captured[0]
    assert len(payload["tools"]) == len(specs) - 1
    for tool in payload["tools"]:
        if provider == "openai":
            tool = tool["function"]
        schema = tool["input_schema"] if provider == "anthropic" else tool["parameters"]
        try:
            assert_schema(schema, strict=tool.get("strict") is True)
        except AssertionError as exc:
            pytest.fail(f"{provider} {tool['name']}: {exc}")


def test_remote_invalid_schema_is_skipped_and_logged(caplog):
    bad = ToolSpec("remote_bad", "Remote", {"type": "object", "anyOf": [{"required": ["x"]}]})
    good = ToolSpec("remote_good", "Remote", {"type": "object", "properties": {}})
    with caplog.at_level(logging.WARNING):
        payload = request_payload("test", "", [], [bad, good])
    assert [t["name"] for t in payload["tools"]] == ["remote_good"]
    assert "remote_bad" in caplog.text


@pytest.mark.parametrize("keyword,value", [
    ("oneOf", [{}]), ("anyOf", [{}]), ("allOf", [{}]),
    ("enum", [{}]), ("const", {}), ("not", {}),
])
def test_remote_root_constraints_are_rejected_without_rewriting(keyword, value, caplog):
    schema = {"type": "object", keyword: value}
    tool = ToolSpec("remote_bad", "Remote", schema)
    with caplog.at_level(logging.WARNING):
        payload = request_payload("test", "", [], [tool])
    assert "tools" not in payload
    assert schema == {"type": "object", keyword: value}
    assert "remote_bad" in caplog.text


def test_strict_schema_validation():
    good = {"type": "object", "properties": {"x": {"type": "string"}},
            "required": ["x"], "additionalProperties": False}
    assert schema_error(good, strict=True) is None
    assert schema_error({**good, "required": []}, strict=True)
    assert schema_error({**good, "additionalProperties": True}, strict=True)
    nested = {"type": "object", "properties": {"child": {"type": "object"}},
              "required": ["child"], "additionalProperties": False}
    assert schema_error(nested, strict=True)
    assert schema_error({"type": "object", "properties": {"x": {"type": "string"}}}) is None
