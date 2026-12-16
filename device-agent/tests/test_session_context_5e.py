"""S1-B gizlilik 5E (E05 ve türevi): sohbet kimliği tam eşleşmesi ve model değişiminde tarayıcı
bağlamının yeni oturuma taşınmaması. Gerçek AgentSession + gerçek inherit_model_context."""
import json

from mcptoai_agent.browser_context import MARK
from mcptoai_agent.session_context import inherit_model_context
from test_browser_context_5b import session as make_session, run, snap
from mcptoai_agent.providers.base import AssistantTurn


def _relay_tag(s, sid, provider="openai"):
    s.activity_session_id = sid
    s.activity_provider = provider
    return s


def test_prefix_colliding_conversation_is_never_inherited():
    other, _, _ = make_session([AssistantTurn(text="x")])
    other.history = [{"role": "user", "content": "CANARY_OTHER_CONVERSATION"}]
    _relay_tag(other, "review:openai:x")
    new, _, _ = make_session([AssistantTurn(text="x")])
    sessions = {"review:openai:x:openai:small:fp": other}
    assert not inherit_model_context(new, sessions, {}, session_key="review:openai:large:fp", sid="review", provider="openai", fingerprint="fp")
    assert "CANARY" not in json.dumps(new.history)
    # Pozitif kontrol: aynı sohbetin önceki modeli devralınır.
    same, _, _ = make_session([AssistantTurn(text="x")])
    same.history = [{"role": "user", "content": "same conversation"}]
    _relay_tag(same, "review")
    sessions["review:openai:small:fp"] = same
    assert inherit_model_context(new, sessions, {}, session_key="review:openai:large:fp", sid="review", provider="openai", fingerprint="fp")
    assert new.history == same.history


def test_model_switch_does_not_carry_browser_content_into_an_unguarded_session():
    prior, _, _ = make_session([snap(), AssistantTurn(text="The page says CANARY")])
    run(prior)
    assert prior.browser_context.active is True and "CANARY_PAGE_TEXT" in json.dumps(prior.history, default=str)
    _relay_tag(prior, "sid")
    new, _, _ = make_session([AssistantTurn(text="x")])
    assert inherit_model_context(new, {"sid:openai:small:fp": prior}, {}, session_key="sid:openai:large:fp", sid="sid", provider="openai", fingerprint="fp")
    assert "CANARY" not in json.dumps(new.history, default=str)
    assert all(m.get(MARK) for m in new.history if m.get("role") == "tool")
    # Önceki oturumun RAM bağlamı bu işlemle değişmez (kendi yaşam döngüsü ayrı).
    assert "CANARY_PAGE_TEXT" in json.dumps(prior.history, default=str)
    # Araç çağrısı/sonuç eşleşmesi korunur (yetim tool_use yok).
    ids = {c.id for m in new.history if m.get("role") == "assistant" for c in (m.get("tool_calls") or [])}
    assert all(m["tool_call_id"] in ids for m in new.history if m.get("role") == "tool")


def _history_with_repeated_provider_ids():
    from mcptoai_agent.providers.base import ToolCall
    return [
        {"role": "user", "content": "read the page", MARK: True},
        {"role": "assistant", "content": "", "tool_calls": [ToolCall("same", "browser_snapshot", {"session_id": "s", "revision": 1})], MARK: True},
        {"role": "tool", "tool_call_id": "same", "name": "browser_snapshot", "content": "CANARY_PAGE_TEXT", "is_error": False, MARK: True},
        {"role": "assistant", "content": "CANARY_SUMMARY", MARK: True},
        {"role": "user", "content": "list my folder"},
        {"role": "assistant", "content": "", "tool_calls": [ToolCall("same", "list_dir", {"path": "/tmp"})]},
        {"role": "tool", "tool_call_id": "same", "name": "list_dir", "content": "a.txt", "is_error": False},
        {"role": "assistant", "content": "a.txt is there"},
    ]


def test_invalidate_scopes_call_id_remap_to_its_own_tool_call_group():
    # E06: sağlayıcı aynı çağrı kimliğini farklı turlarda yeniden kullanabilir.
    from mcptoai_agent.browser_context import BrowserContextGuard
    h = _history_with_repeated_provider_ids()
    BrowserContextGuard().invalidate(h, "user_cleared")
    assert "CANARY" not in json.dumps(h, default=str)
    browser_call, browser_result = h[1]["tool_calls"][0], h[2]
    assert browser_call.id != "same" and browser_result["tool_call_id"] == browser_call.id
    normal_call, normal_result = h[5]["tool_calls"][0], h[6]
    assert normal_call.id == "same" and normal_result["tool_call_id"] == "same"
    assert normal_call.name == "list_dir" and normal_call.arguments == {"path": "/tmp"}
    assert normal_result["content"] == "a.txt" and normal_result["name"] == "list_dir" and not normal_result.get(MARK)
    assert h[7]["content"] == "a.txt is there"


def test_model_switch_with_repeated_provider_ids_keeps_pairing_and_prior_ram():
    prior, _, _ = make_session([AssistantTurn(text="x")])
    prior.history = _history_with_repeated_provider_ids()
    _relay_tag(prior, "sid")
    new, _, _ = make_session([AssistantTurn(text="x")])
    assert inherit_model_context(new, {"sid:openai:small:fp": prior}, {}, session_key="sid:openai:large:fp", sid="sid", provider="openai", fingerprint="fp")
    assert "CANARY" not in json.dumps(new.history, default=str)
    assert new.history[6]["tool_call_id"] == new.history[5]["tool_calls"][0].id == "same"
    assert new.history[2]["tool_call_id"] == new.history[1]["tool_calls"][0].id != "same"
    assert new.history[6]["content"] == "a.txt"
    assert prior.history == _history_with_repeated_provider_ids(), "the previous session's RAM history is unchanged"
