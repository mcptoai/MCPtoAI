from mcptoai_agent.browser_turn_refs import validated_refs


def test_private_reference_metadata():
    item = {'ref': 'a'*32, 'origin': 'https://example.com'}
    assert validated_refs([item]) == (item,)
    for invalid in ([{**item, 'url':'https://example.com/private'}], [item,item], [{**item,'origin':'https://example.com/?secret=1'}], [{**item,'ref':'arbitrary'}], [item]*9, None):
        assert validated_refs(invalid) == ()


def test_notice_is_fixed_and_never_contains_url_data():
    from mcptoai_agent.browser_turn_refs import validated_notice
    assert validated_notice("url_query_or_fragment") == "url_query_or_fragment"
    assert validated_notice("https://example.com/?token=secret") is None


def test_navigation_diagnostics_do_not_log_values(caplog):
    import asyncio
    import logging
    from types import SimpleNamespace
    from mcptoai_agent.agent import AgentSession
    from mcptoai_agent.browser_authorization import BrowserBoundaryError

    session = object.__new__(AgentSession)
    session._browser_turn_refs = ()
    session.browser_model_permission_epoch = lambda: 1

    async def denied(*args, **kwargs):
        raise BrowserBoundaryError("browser_navigation_denied")

    session._local_browser_invoke = denied
    call = SimpleNamespace(name="browser_navigate", arguments={
        "origin_root": "https://secret.example", "session_id": "CANARY"})
    with caplog.at_level(logging.INFO, logger="mcptoai.agent"):
        message, failed = asyncio.run(session._run_local_browser(call, 1))
    assert failed and "full HTTPS address" in message and "origin" not in message
    assert "field=origin_root reason=browser_navigation_denied" in caplog.text
    assert "secret.example" not in caplog.text and "CANARY" not in caplog.text
    caplog.clear()
    call.arguments = {"session_id": "CANARY"}
    with caplog.at_level(logging.INFO, logger="mcptoai.agent"):
        message, failed = asyncio.run(session._run_local_browser(call, 1))
    assert failed and "full HTTPS address" in message
    assert "field=none reason=browser_navigation_denied" in caplog.text
    assert "CANARY" not in caplog.text
