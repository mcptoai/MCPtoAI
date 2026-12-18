import tempfile
import unittest
import plistlib
from pathlib import Path
from unittest.mock import patch
from mcptoai_agent.browser_managed_policy import windows_policy, mac_policy
from mcptoai_agent.browser_liveness import policy_reply, tag
from mcptoai_agent.browser_channel import ChannelRejected


class Registry:
    HKEY_LOCAL_MACHINE = 1
    HKEY_CURRENT_USER = 2
    KEY_WOW64_64KEY = 256
    KEY_WOW64_32KEY = 512
    KEY_READ = 8

    def __init__(self, opening=None, reading=None):
        self.opening = opening
        self.reading = reading
        self.calls = []
        self.current = None

    def OpenKey(self, hive, path, reserved, access):
        self.current = (hive, path, access)
        self.calls.append(self.current)
        if self.opening:
            self.opening(*self.current)
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def QueryValueEx(self, key, name):
        if self.reading:
            return self.reading(self.current, name)
        raise FileNotFoundError()


class PolicyTests(unittest.TestCase):
    def test_not_found_all_hives_views(self):
        def missing(*_):
            raise FileNotFoundError()
        for channel, vendor in (("chrome", "Google\\Chrome"), ("msedge", "Microsoft\\Edge")):
            reg = Registry(opening=missing)
            self.assertEqual(windows_policy(channel, reg), "absent")
            self.assertEqual(len(reg.calls), 8)
            self.assertEqual({c[0] for c in reg.calls}, {1, 2})
            self.assertEqual({c[2] for c in reg.calls}, {264, 520})
            self.assertTrue(all(vendor in c[1] for c in reg.calls))

    def test_permission_and_other_errors_independent_of_locale(self):
        for exception in (PermissionError, OSError):
            for message in ("Access denied", "Erişim engellendi", "The system cannot find the file specified"):
                def error(*_):
                    raise exception(message)
                self.assertEqual(windows_policy("chrome", Registry(opening=error)), "unknown")
                self.assertEqual(windows_policy("chrome", Registry(reading=error)), "unknown")

    def test_value_present_overrides_unknown(self):
        def opening(hive, *_):
            if hive == 1:
                raise PermissionError("Erişim engellendi")
        def reading(key, name):
            if key[0] == 2 and key[2] == 520 and name == "ProxySettings":
                return ("", 1)
            raise FileNotFoundError("anything")
        self.assertEqual(windows_policy("msedge", Registry(opening, reading)), "detected")

    def test_plist_xml_binary_and_malformed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kwargs = dict(home=root / "home", username="user", managed_root=root)
            f = root / "com.google.Chrome.plist"
            self.assertEqual(mac_policy("chrome", **kwargs), "absent")
            f.write_bytes(b"not plist")
            self.assertEqual(mac_policy("chrome", **kwargs), "unknown")
            for fmt in (plistlib.FMT_XML, plistlib.FMT_BINARY):
                f.write_bytes(plistlib.dumps({"ProxyMode": "direct"}, fmt=fmt))
                self.assertEqual(mac_policy("chrome", **kwargs), "detected")
            f.write_bytes(plistlib.dumps({"Unrelated": True}))
            self.assertEqual(mac_policy("chrome", **kwargs), "absent")


class PolicyWireTests(unittest.IsolatedAsyncioTestCase):
    async def test_fixed_authenticated_request_and_response(self):
        key, challenge = b"a" * 32, "test"
        with patch("mcptoai_agent.browser_liveness.managed_proxy_policy", return_value="detected") as read:
            msg = ["policy", "2", "chrome", tag(key, "policy-query-chrome", challenge, 2)]
            result = await policy_reply(msg, key, challenge, 2)
            self.assertEqual(result, "policy 2 chrome detected " + tag(key, "policy-result-chrome-detected", challenge, 2) + "\n")
            for bad, seq in ((msg, 3), (msg[:2] + ["msedge", msg[3]], 2), (msg[:3] + ["0"*64], 2), (msg[:2] + ["anything", msg[3]], 2)):
                with self.assertRaises(ChannelRejected):
                    await policy_reply(bad, key, challenge, seq)
            read.assert_called_once_with("chrome")
