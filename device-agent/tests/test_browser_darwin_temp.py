"""Fail-closed Darwin confstr regressions, independent of runner OS."""
import ctypes
from unittest.mock import Mock, patch

import pytest

from mcptoai_agent.browser_channel import ChannelRejected, darwin_user_temp_dir


@pytest.mark.parametrize("size", [0, 1, 4097])
def test_confstr_invalid_size_fails_closed(size):
    with patch.object(ctypes, "CDLL", return_value=Mock(confstr=Mock(return_value=size))):
        with pytest.raises(ChannelRejected, match="BROWSER_CHANNEL_UNTRUSTED"):
            darwin_user_temp_dir()


@pytest.mark.parametrize("value,actual", [(b"", 32), (b"/tmp", 32), (b"relative", 32), (b"/valid", 33)])
def test_confstr_invalid_result_fails_closed(value, actual):
    def confstr(name, buffer, size):
        assert name == 65537
        if buffer is None:
            return 32
        buffer.value = value
        return actual

    with patch.object(ctypes, "CDLL", return_value=Mock(confstr=Mock(side_effect=confstr))):
        with pytest.raises(ChannelRejected, match="BROWSER_CHANNEL_UNTRUSTED"):
            darwin_user_temp_dir()
