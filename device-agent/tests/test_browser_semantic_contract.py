import json
from pathlib import Path
import pytest
from mcptoai_agent.browser_semantic_contract import valid_semantic_arguments

CASES = json.loads((Path(__file__).parent / "fixtures/browser_semantic_cases.json").read_text())

@pytest.mark.parametrize("case", CASES)
def test_semantic_parity(case):
    assert valid_semantic_arguments(case["tool"], case["args"]) is case["valid"]


def test_semantic_transport_and_provider_declarations():
    from mcptoai_agent.browser_jsonl import valid_arguments
    from mcptoai_agent.browser_model_specs import semantic_specs
    from mcptoai_agent.browser_context import BrowserContextGuard
    from jsonschema import Draft202012Validator
    specs = {t.name:t.input_schema for t in semantic_specs()}
    for case in CASES:
        assert valid_arguments(case["tool"],case["args"]) is case["valid"]
        if case["valid"]:
            Draft202012Validator(specs[case["tool"]]).validate(case["args"])
            assert BrowserContextGuard().display_args(case["tool"],case["args"]) == {}
