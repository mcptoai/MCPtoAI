from mcptoai_agent.browser_turn_refs import validated_refs


def test_private_reference_metadata():
    item = {'ref': 'a'*32, 'origin': 'https://example.com'}
    assert validated_refs([item]) == (item,)
    for invalid in ([{**item, 'url':'https://example.com/private'}], [item,item], [{**item,'origin':'https://example.com/?secret=1'}], [{**item,'ref':'arbitrary'}], [item]*9, None):
        assert validated_refs(invalid) == ()
