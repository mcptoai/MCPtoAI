"""S1-B 5F-D1: Python ↔ JS JSONL sözleşme eşlik korpusu üreticisi (sabit tohum, tekrarlanabilir).

    python tests/browser_jsonl_parity_gen.py   # fixtures/browser_jsonl_parity.json'ı yeniden yazar

Her vaka tel üzerindeki JSON satırını ve Python kararını taşır. test_browser_jsonl_5fd1.py Python
kararlarının hâlâ geçerli olduğunu, desktop/src/browser-jsonl-contract-5fd1.test.js ise JS'in aynı
kararı verdiğini denetler: iki doğrulayıcıdan biri tek başına değişirse CI kırılır."""
import json
import random
from pathlib import Path

SEED = 20261204
S = "a" * 32
TOOLS = ["browser_open", "browser_navigate", "browser_snapshot", "browser_read_text", "browser_tabs",
         "browser_request_takeover", "browser_close"]
SCALARS = [None, True, False, 0, 1, -1, 1.0, -0.0, 0.5, 2 ** 53 - 1, 2 ** 53, -(2 ** 53), 9007199254740992.0, 1e300,
           1e-300, "x", "", "a" * 32, "e" * 48, "A" * 32, "https://example.com", "https://Example.com", "chat", "\ud800",
           "\U0001F600", "a b", "t" * 24, "t" * 15, "chrome", "msedge", "firefox", "list", "select", "__proto__", "0" * 32]
KEYS = ["session_id", "revision", "tab_id", "action", "channel", "user_url_ref", "link_id", "origin_root", "x", "__proto__", "\ud800"]
BASE = {"browser_open": {"channel": "chrome"}, "browser_navigate": {"session_id": S, "revision": 1, "link_id": "e" * 48},
        "browser_tabs": {"action": "select", "session_id": S, "revision": 1, "tab_id": "c" * 32}, "browser_close": {"session_id": S}}


def generate(n_req=900, n_res=600):
    from mcptoai_agent.browser_jsonl import parse_response, valid_request
    rnd = random.Random(SEED)

    def val(d=0):
        k = rnd.random()
        if d > 3 or k < 0.6:
            return rnd.choice(SCALARS)
        if k < 0.8:
            return [val(d + 1) for _ in range(rnd.randint(0, 3))]
        return {rnd.choice(KEYS): val(d + 1) for _ in range(rnd.randint(0, 4))}
    cases = []
    while len([c for c in cases if c["kind"] == "req"]) < n_req:
        tool = rnd.choice(TOOLS)
        args = dict(BASE.get(tool, {"session_id": S, "revision": 1}))
        obj = {"kind": "browser_request", "v": 1, "request_id": "0" * 32, "session_id": "chat-1", "turn_id": "t" * 24,
               "tool": tool, "arguments": args}
        for _ in range(rnd.randint(0, 2)):
            if rnd.random() < 0.5:
                obj[rnd.choice(list(obj) + ["extra"])] = val()
            elif args and rnd.random() < 0.3:
                del args[rnd.choice(list(args))]
            else:
                args[rnd.choice(list(args) + ["x", "origin_root", "user_url_ref"])] = val()
        line = json.dumps(obj)
        cases.append({"kind": "req", "line": line, "valid": valid_request(json.loads(line))})
    while len([c for c in cases if c["kind"] == "res"]) < n_res:
        line = json.dumps({"type": "browser_response", "v": 1, "request_id": "1" * 32, "ok": True, "result": {"r": val()}})
        cases.append({"kind": "res", "line": line, "valid": parse_response(json.loads(line)) is not None})
    return cases


if __name__ == "__main__":
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    out = Path(__file__).parent / "fixtures" / "browser_jsonl_parity.json"
    out.write_text(json.dumps({"seed": SEED, "cases": generate()}, separators=(",", ":")))
    print(out)
