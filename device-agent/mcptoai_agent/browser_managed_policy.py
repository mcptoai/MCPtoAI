"""Read-only, locale-independent proxy policy inspection. No child processes."""
import os
import sys
import plistlib
from pathlib import Path

CHANNELS = ("chrome", "msedge")
NAMES = ("ProxySettings", "ProxyMode", "ProxyServer", "ProxyPacUrl", "ProxyBypassList")
STATES = ("absent", "detected", "unknown")


def windows_policy(channel, registry):
    vendor = {"chrome": r"Google\Chrome", "msedge": r"Microsoft\Edge"}[channel]
    unknown = False
    for hive in (registry.HKEY_LOCAL_MACHINE, registry.HKEY_CURRENT_USER):
        for view in (registry.KEY_WOW64_64KEY, registry.KEY_WOW64_32KEY):
            for suffix in ("", r"\Recommended"):
                try:
                    with registry.OpenKey(hive, "Software\\Policies\\" + vendor + suffix,
                                          0, registry.KEY_READ | view) as key:
                        for name in NAMES:
                            try:
                                registry.QueryValueEx(key, name)
                                return "detected"
                            except FileNotFoundError:
                                continue
                            except Exception:
                                unknown = True
                except FileNotFoundError:
                    continue
                except Exception:
                    unknown = True
    return "unknown" if unknown else "absent"


def mac_policy(channel, *, home=None, username=None, managed_root=None):
    domain = {"chrome": "com.google.Chrome", "msedge": "com.microsoft.Edge"}[channel]
    home = Path.home() if home is None else Path(home)
    if username is None:
        import pwd
        username = pwd.getpwuid(os.getuid()).pw_name
    root = Path("/Library/Managed Preferences") if managed_root is None else Path(managed_root)
    files = (root / (domain + ".plist"), root / username / (domain + ".plist"),
             home / "Library/Managed Preferences" / (domain + ".plist"))
    unknown = False
    names = {name.casefold() for name in NAMES}
    for file in files:
        try:
            with file.open("rb") as f:
                data = f.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                unknown = True
                continue
            values = plistlib.loads(data)
            if not isinstance(values, dict):
                unknown = True
                continue
            if any(str(k).casefold() in names for k in values):
                return "detected"
        except FileNotFoundError:
            continue
        except Exception:
            unknown = True
    return "unknown" if unknown else "absent"


def managed_proxy_policy(channel):
    if channel not in CHANNELS:
        return "unknown"
    try:
        if sys.platform == "win32":
            import winreg
            return windows_policy(channel, winreg)
        if sys.platform == "darwin":
            return mac_policy(channel)
    except Exception:
        pass
    return "unknown"
