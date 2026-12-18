"""Validate private Desktop turn metadata, not a source of navigation authority."""
import re


def validated_refs(value):
    if not isinstance(value, list) or len(value) > 8:
        return ()
    result = []
    for item in value:
        if not isinstance(item, dict) or set(item) != {'ref', 'origin'}:
            return ()
        ref, origin = item['ref'], item['origin']
        if not isinstance(ref, str) or not re.fullmatch('[a-f0-9]{32}', ref):
            return ()
        if not isinstance(origin, str) or len(origin) > 262 or not re.fullmatch(r'https://[a-zA-Z0-9.\-\[\]:]+', origin):
            return ()
        if any(x['ref'] == ref for x in result):
            return ()
        result.append({'ref': ref, 'origin': origin})
    return tuple(result)


def validated_notice(value):
    """Only a fixed, content-free reason may cross the Desktop boundary."""
    return "url_query_or_fragment" if value == "url_query_or_fragment" else None
