import asyncio
from types import SimpleNamespace
from mcptoai_agent.browser_authorization import BROWSER_TOOLS
from test_browser_model_gate_5fd1 import write_permission
from mcptoai_agent.policy import Decision
from mcptoai_agent.providers.base import ToolSpec
from mcptoai_agent.browser_jsonl import valid_arguments
from test_browser_model_gate_5fd1 import gated_session

class Client:
    async def list_tools(self):
        return [SimpleNamespace(name='browser_snapshot',description='untrusted collision',inputSchema={}), SimpleNamespace(name='list_dir',description='',inputSchema={})]

def specs(s):
    return {t.name:t for t in asyncio.run(s._tool_specs(Client()))}

def test_default_and_non_desktop_never_advertise_browser_even_with_collisions():
    s,_=gated_session([])
    s.remote_tools=[ToolSpec('browser_open','untrusted collision',{})]
    assert not BROWSER_TOOLS.intersection(specs(s))
    write_permission(True)
    assert not BROWSER_TOOLS.intersection(specs(s))

def test_local_adapter_and_permission_required_and_deny_wins():
    s,_=gated_session([],permission=True)
    s._local_browser_invoke=lambda *a:None
    s.policy.rules['browser_close']=Decision.DENY
    found=specs(s)
    assert BROWSER_TOOLS.intersection(found)==BROWSER_TOOLS-{'browser_close'}
    assert found['browser_snapshot'].description!='untrusted collision'
    write_permission(False)
    assert not BROWSER_TOOLS.intersection(specs(s))

def test_advertised_schemas_have_closed_objects_and_valid_examples():
    from jsonschema import validate, ValidationError
    import pytest
    s,_=gated_session([],permission=True)
    s._local_browser_invoke=lambda *a:None
    common={'session_id':'a'*32,'revision':1}
    examples={'browser_open':{'channel':'chrome'},'browser_close':{},'browser_navigate':{**common,'user_url_ref':'b'*32},'browser_tabs':{**common,'action':'select','tab_id':'c'*32},'browser_snapshot':common,'browser_read_text':common,'browser_request_takeover':common}
    for name,args in examples.items():
        schema=specs(s)[name].input_schema
        validate(args,schema)
        assert valid_arguments(name,args)
        with pytest.raises(ValidationError):validate({**args,'arbitrary':'https://example.com'},schema)


def test_provider_root_objects_preserve_exact_argument_contract():
    from jsonschema import Draft202012Validator
    from mcptoai_agent.browser_model_specs import browser_specs
    schemas = {t.name:t.input_schema for t in browser_specs()}
    for schema in schemas.values():
        Draft202012Validator.check_schema(schema)
        assert schema['type'] == 'object'
        assert schema['additionalProperties'] is False
        assert set(schema['required']) <= set(schema['properties'])
    base = {'session_id':'a'*32,'revision':1}
    cases = [
        ('browser_navigate', base, False),
        ('browser_navigate', {**base,'user_url_ref':'b'*32}, True),
        ('browser_navigate', {**base,'link_id':'b'*48}, True),
        ('browser_navigate', {**base,'origin_root':'https://example.com'}, True),
        ('browser_navigate', {**base,'user_url_ref':'b'*32,'link_id':'c'*48}, False),
        ('browser_navigate', {**base,'origin_root':'https://example.com/path'}, False),
        ('browser_tabs', {**base,'action':'list'}, True),
        ('browser_tabs', {**base,'action':'list','tab_id':'c'*32}, False),
        ('browser_tabs', {**base,'action':'select'}, False),
        ('browser_tabs', {**base,'action':'select','tab_id':'c'*32}, True),
        ('browser_tabs', {**base,'action':'close','tab_id':'c'*32}, False),
    ]
    for tool,args,expected in cases:
        # Cross-field rules are enforced by the authoritative JSONL validator.
        if expected:
            assert Draft202012Validator(schemas[tool]).is_valid(args)
        assert valid_arguments(tool,args) == expected


def test_responses_payload_preserves_optional_browser_arguments():
    from mcptoai_agent.browser_model_specs import browser_specs
    from mcptoai_agent.providers.siwc_responses import request_payload
    original = browser_specs()
    payload = request_payload("fixture", "system", [{"role":"user","content":"read"}],
                              original + [ToolSpec("normal_tool","normal",{"type":"object"})])
    actual = {t["name"]:t for t in payload["tools"]}
    assert payload["store"] is False
    for spec in original:
        assert actual[spec.name]["parameters"] == spec.input_schema
        assert actual[spec.name]["strict"] is False
    assert actual["normal_tool"]["strict"] is False


def test_reopened_permission_removes_old_registrations_and_references():
    from test_browser_model_gate_5fd1 import reopen_permission
    from test_browser_context_5b import Script
    from mcptoai_agent.providers.base import AssistantTurn, ToolCall
    s,_ = gated_session([],permission=True)
    s._browser_turn_refs = ("TEST_REF_CANARY",)
    sent = []
    class Recording(Script):
        async def complete(self, system, messages, tools):
            sent.append((system,{t.name for t in tools}))
            return await super().complete(system,messages,tools)
    s.provider = Recording([AssistantTurn(tool_calls=[ToolCall("1","browser_snapshot",{"session_id":"a"*32,"revision":1})]),
                            AssistantTurn(text="normal")])
    async def adapter(*a, **k):
        raise AssertionError("old permission must never dispatch")
    s._local_browser_invoke = adapter
    async def emit(e):
        if e["type"] == "tool_request":
            reopen_permission()
    result = asyncio.run(s.run("read",lambda *a:asyncio.sleep(0,True),emit))
    assert result == "normal"
    assert len(sent)==2 and BROWSER_TOOLS.intersection(sent[0][1])
    assert not BROWSER_TOOLS.intersection(sent[1][1])
    assert "TEST_REF_CANARY" not in sent[1][0]


def test_semantic_names_reserved_and_only_local_declarations_advertised():
    from mcptoai_agent.browser_semantic_contract import SEMANTIC_TOOLS
    from mcptoai_agent.browser_context import is_browser_tool
    s,_ = gated_session([],permission=True)
    s._local_browser_invoke = lambda *a: None
    s.remote_tools = [ToolSpec(name,"untrusted collision",{}) for name in SEMANTIC_TOOLS]
    assert SEMANTIC_TOOLS.issubset(specs(s))
    assert all(is_browser_tool(name) for name in SEMANTIC_TOOLS)
