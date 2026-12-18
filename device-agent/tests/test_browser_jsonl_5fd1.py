"""S1-B gizlilik 5F-D1: özel tarayıcı JSONL sözleşmesi (Python tarafı). Desktop eşiyle aynı vaka dosyası."""
import json
from pathlib import Path

import pytest

from mcptoai_agent.browser_jsonl import build_request, parse_response, valid_request

CASES = json.loads((Path(__file__).parent / "fixtures" / "browser_jsonl_cases.json").read_text())


@pytest.mark.parametrize("case", CASES["requests"], ids=lambda c: c["name"])
def test_request_cases(case):
    assert valid_request(case["obj"]) is case["valid"]


@pytest.mark.parametrize("case", CASES["responses"], ids=lambda c: c["name"])
def test_response_cases(case):
    assert (parse_response(case["obj"]) is not None) is case["valid"]


def test_build_request_refuses_anything_outside_the_contract():
    ok = build_request("0" * 32, "chat", "t" * 24, "browser_snapshot", {"session_id": "a" * 32, "revision": 1})
    assert valid_request(ok)
    for bad in ({"session_id": "a" * 32, "revision": 1, "url": "https://x"}, {"session_id": "a" * 32}):
        with pytest.raises(ValueError):
            build_request("0" * 32, "chat", "t" * 24, "browser_snapshot", bad)


def test_fixture_covers_every_tool_and_both_outcomes():
    from mcptoai_agent.browser_authorization import BROWSER_TOOLS
    valid_tools = {c["obj"]["tool"] for c in CASES["requests"] if c["valid"]}
    assert valid_tools == set(BROWSER_TOOLS)
    assert any(not c["valid"] for c in CASES["requests"]) and any(not c["valid"] for c in CASES["responses"])


def test_invalid_tool_types_are_rejected_without_exception():
    base = {"kind": "browser_request", "v": 1, "request_id": "a" * 32, "session_id": "chat", "turn_id": "b" * 16, "arguments": {}}
    for tool in ([], {}, set(), 1, None, 1.5, b"browser_open"):
        assert valid_request({**base, "tool": tool}) is False
    for junk in ([], None, "x", 1, {"kind": []}, {"kind": "browser_request", "v": 1, "request_id": [], "session_id": {}, "turn_id": [], "tool": [], "arguments": []}):
        assert valid_request(junk) is False
        assert parse_response(junk) is None


def test_response_values_must_be_standard_and_identical_in_both_languages():
    R = "1" * 32
    ok = lambda result: {"type": "browser_response", "v": 1, "request_id": R, "ok": True, "result": result}
    assert parse_response(ok({"t": "metin ✓ \U0001F600", "n": 1.5, "i": 2 ** 53 - 1, "l": [None, True, {"x": []}]})) is not None
    deep = {}
    cur = deep
    for _ in range(40):
        cur["d"] = {}
        cur = cur["d"]
    for bad in ({"x": float("nan")}, {"x": float("inf")}, {"x": -float("inf")}, {"x": 2 ** 53}, {"x": -(2 ** 53)},
                {"x": "\ud800"}, {"\udc00": 1}, {"x": (1, 2)}, {"x": {1, 2}}, {"x": object()}, {1: "int key"}, deep):
        assert parse_response(ok(bad)) is None, repr(bad)[:60]


def test_unsafe_integral_float_response_is_rejected_like_javascript():
    R = "1" * 32
    ok = lambda result: {"type": "browser_response", "v": 1, "request_id": R, "ok": True, "result": result}
    for bad in (9007199254740992.0, -9007199254740992.0, 1e300, -1e300):
        assert parse_response(ok({"x": bad})) is None, bad
    for good in (3.0, -0.0, 0.5, 9007199254740991.0, 1e-300):
        assert parse_response(ok({"x": good})) is not None, good


def test_integral_json_numbers_have_identical_wire_semantics():
    # JS JSON.parse 1 ile 1.0'ı ayırt edemez; Python da aynı değeri aynı şekilde yorumlar.
    base = {"kind": "browser_request", "v": 1, "request_id": "0" * 32, "session_id": "chat", "turn_id": "t" * 24,
            "tool": "browser_snapshot", "arguments": {"session_id": "a" * 32, "revision": 1}}
    for v, rev, expected in ((1.0, 1, True), (1, 1.0, True), (1, 9007199254740992.0, False), (True, 1, False), (1, True, False), (1, 1.5, False)):
        obj = {**base, "v": v, "arguments": {"session_id": "a" * 32, "revision": rev}}
        assert valid_request(json.loads(json.dumps(obj))) is expected, (v, rev)


def test_python_verdicts_match_the_committed_cross_language_parity_corpus():
    # JS tarafı aynı korpusu desktop/src/browser-jsonl-contract-5fd1.test.js'te denetler.
    corpus = json.loads((Path(__file__).parent / "fixtures" / "browser_jsonl_parity.json").read_text())
    mism = []
    for c in corpus["cases"]:
        obj = json.loads(c["line"])
        got = valid_request(obj) if c["kind"] == "req" else parse_response(obj) is not None
        if got is not c["valid"]:
            mism.append(c["line"][:160])
    assert not mism, mism[:5]
    assert {c["valid"] for c in corpus["cases"]} == {True, False}


def _edge_response(result):
    return {"type": "browser_response", "v": 1, "request_id": "1" * 32, "ok": True, "result": result}


def _nest(levels):
    r = 0
    for _ in range(levels):
        r = {"x": r}
    return r


def test_response_depth_boundary_matches_across_languages():
    # Derinlik result'tan ölçülür; JS testi aynı vakaları aynı kurala göre denetler.
    for e in CASES["edges"]["depth"]:
        assert (parse_response(_edge_response(_nest(e["levels"]))) is not None) is e["valid"], e
    assert [e["valid"] for e in CASES["edges"]["depth"]].count(True) >= 1 and not CASES["edges"]["depth"][-1]["valid"]


def test_response_byte_limit_has_identical_wire_semantics():
    # Boyut, JS JSON.stringify çıktısının UTF-8 uzunluğudur (1.0 → "1", 1e-7 → "1e-7").
    from mcptoai_agent.browser_jsonl import MAX_RESPONSE_BYTES, _js_json_len
    for e in CASES["edges"]["size"]:
        obj = _edge_response({"x": "a" * e["len"], "y": e["extra"]})
        assert (parse_response(obj) is not None) is e["valid"], (e["len"], e["extra"])
        assert e["valid"] is (_js_json_len(obj) <= MAX_RESPONSE_BYTES)
    assert {e["valid"] for e in CASES["edges"]["size"]} == {True, False}
