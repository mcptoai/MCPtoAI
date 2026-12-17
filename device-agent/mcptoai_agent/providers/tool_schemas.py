"""Validate provider-facing tool roots without weakening remote tool contracts."""
import logging
import re

logger = logging.getLogger(__name__)
FORBIDDEN_ROOT = frozenset({"oneOf", "anyOf", "allOf", "enum", "const", "not"})


def schema_error(schema, *, strict=False):
    if not isinstance(schema, dict) or schema.get("type") != "object":
        return "root must be an object"
    if FORBIDDEN_ROOT.intersection(schema):
        return "unsupported root composition"
    properties = schema.get("properties", {})
    required = schema.get("required", [])
    if not isinstance(properties, dict) or not isinstance(required, list):
        return "invalid properties or required"
    if not all(isinstance(key, str) for key in required):
        return "invalid required"
    if len(set(required)) != len(required) or not set(required) <= set(properties):
        return "invalid required"
    if strict and not _strict_object(schema):
        return "invalid strict object"
    return None


def _strict_object(node):
    if not isinstance(node, dict):
        return True
    if node.get("type") == "object" or "properties" in node:
        props = node.get("properties", {})
        required = node.get("required", [])
        if (not isinstance(props, dict) or not isinstance(required, list)
                or not all(isinstance(key, str) for key in required)
                or len(set(required)) != len(required)
                or set(required) != set(props) or node.get("additionalProperties") is not False):
            return False
        if not all(_strict_object(child) for child in props.values()):
            return False
    if "items" in node and not _strict_object(node["items"]):
        return False
    return all(_strict_object(child) for child in node.get("anyOf", []))


def provider_specs(tools, provider, *, strict=False):
    """Skip invalid schemas and log only the tool name and validation reason."""
    result = []
    for tool in tools:
        reason = schema_error(tool.input_schema, strict=strict)
        if reason:
            name = re.sub(r"[^A-Za-z0-9_.-]", "_", str(tool.name))[:64]
            logger.warning("provider_tool_schema_skipped provider=%s tool=%s reason=%s", provider, name, reason)
        else:
            result.append(tool)
    return result
