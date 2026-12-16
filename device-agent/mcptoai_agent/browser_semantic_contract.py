"""S2 semantic argument contract. Not registered until execution gates are ready."""
import re

SEMANTIC_TOOLS = frozenset({"browser_focus", "browser_scroll", "browser_click",
                           "browser_type", "browser_clear", "browser_select"})
_ID = re.compile(r"[a-f0-9]{48}")
_SESSION = re.compile(r"[a-f0-9]{32}")


def valid_semantic_arguments(tool, args):
    if not isinstance(tool, str) or tool not in SEMANTIC_TOOLS or not isinstance(args, dict):
        return False
    base = {"session_id", "revision", "element_id"}
    revision = args.get("revision")
    if not isinstance(args.get("session_id"), str) or not _SESSION.fullmatch(args["session_id"]):
        return False
    if type(revision) not in (int, float) or not 0 <= revision <= 2**53-1 or int(revision) != revision:
        return False
    if tool == "browser_scroll":
        return (set(args) == {"session_id", "revision", "direction", "amount"}
                and args["direction"] in ("up", "down")
                and type(args["amount"]) in (int, float)
                and 1 <= args["amount"] <= 3 and int(args["amount"]) == args["amount"])
    if not isinstance(args.get("element_id"), str) or not _ID.fullmatch(args["element_id"]):
        return False
    if tool in ("browser_focus", "browser_click", "browser_clear"):
        return set(args) == base
    if tool == "browser_select":
        return (set(args) == base | {"option_id"} and isinstance(args.get("option_id"), str)
                and _ID.fullmatch(args["option_id"]) is not None)
    if set(args) != base | {"text"} or not isinstance(args.get("text"), str):
        return False
    value = args["text"]
    try:
        return 0 < len(value.encode("utf-8")) <= 2048 and not any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in value)
    except UnicodeEncodeError:
        return False
