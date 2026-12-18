"""0.2.16: unexpected SIGTERM must not be a successful Stop."""
import os
import signal
import subprocess
import sys
from pathlib import Path

from mcptoai_agent.agent_signals import classify_sigterm

def test_unexpected_sigterm_is_nonzero():
    assert classify_sigterm(42, lambda pid: False) == 143

def test_pid_scoped_intent_is_clean():
    assert classify_sigterm(42, lambda pid: pid == 42) == 0
    assert classify_sigterm(43, lambda pid: pid == 42) == 143

def test_real_unexpected_sigterm_exit_status():
    import pytest
    if sys.platform != "darwin":
        pytest.skip("exit 143 is macOS-only; other platforms retain legacy handling")
    child=subprocess.Popen([sys.executable,"-c",(
        "import os,sys,time;"
        "from mcptoai_agent.agent_signals import install_connect_sigterm_handler;"
        "install_connect_sigterm_handler();"
        "print('ready',flush=True);"
        "time.sleep(30)"
    )],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    try:
        assert child.stdout.readline().strip()=="ready"
        child.send_signal(signal.SIGTERM)
        code=child.wait(timeout=8)
        assert code == 143
    finally:
        if child.poll() is None:child.kill();child.wait()


def test_stop_intent_consumed_and_pid_scoped(tmp_path, monkeypatch):
    import json, stat, time
    from mcptoai_agent import agent_stop_intent
    monkeypatch.setattr(agent_stop_intent,"config_dir",lambda:tmp_path)
    marker=tmp_path/"agent-stop-intent.json"
    marker.write_text(json.dumps({"pid":42,"created_at":time.time()}))
    marker.chmod(0o600)
    assert agent_stop_intent.consume_for_pid(43) is False
    # Another connect process must not steal the intended PID's stop marker.
    assert marker.exists()
    marker.write_text(json.dumps({"pid":42,"created_at":time.time()}))
    marker.chmod(0o600)
    if os.name == "nt":
        # The POSIX-owner Stop marker is intentionally not trusted on Windows.
        assert agent_stop_intent.consume_for_pid(42) is False
        assert marker.exists()
        return
    assert agent_stop_intent.consume_for_pid(42) is True
    assert not marker.exists()
    marker.write_text(json.dumps({"pid":42,"created_at":time.time()-100}))
    marker.chmod(0o600)
    assert agent_stop_intent.consume_for_pid(42) is False

def test_real_intentional_sigterm_exit_zero(tmp_path):
    import pytest
    if sys.platform != "darwin":
        pytest.skip("PID-scoped macOS Stop exit path")
    import json, time
    script=(
        "import os,sys,time;from pathlib import Path;"
        "from mcptoai_agent import agent_stop_intent;"
        "agent_stop_intent.config_dir=lambda:Path(sys.argv[1]);"
        "from mcptoai_agent.agent_signals import install_connect_sigterm_handler;"
        "install_connect_sigterm_handler();"
        "print(os.getpid(),flush=True);time.sleep(30)"
    )
    child=subprocess.Popen([sys.executable,"-c",script,str(tmp_path)],stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    try:
        pid=int(child.stdout.readline().strip())
        marker=tmp_path/"agent-stop-intent.json"
        marker.write_text(json.dumps({"pid":pid,"created_at":time.time()}))
        marker.chmod(0o600)
        child.send_signal(signal.SIGTERM)
        assert child.wait(timeout=8)==0
        assert not marker.exists()
    finally:
        if child.poll() is None:child.kill();child.wait()


def test_non_macos_signal_semantics_remain_legacy(monkeypatch):
    from mcptoai_agent import agent_signals
    import pytest
    observed={}
    monkeypatch.setattr(agent_signals.sys,"platform","linux")
    monkeypatch.setattr(agent_signals.signal,"signal",lambda sig, handler:observed.setdefault("handler",handler))
    agent_signals.install_connect_sigterm_handler()
    with pytest.raises(KeyboardInterrupt):
        observed["handler"](signal.SIGTERM,None)
    monkeypatch.setattr(agent_signals.sys,"platform","win32")
    with pytest.raises(KeyboardInterrupt):
        observed["handler"](signal.SIGTERM,None)


def test_platform_specific_sigterm_recovery_contract(monkeypatch):
    from mcptoai_agent import agent_signals
    import pytest
    registered={}
    monkeypatch.setattr(agent_signals.signal,"signal",lambda sig,handler:registered.setdefault("callback",handler))
    monkeypatch.setattr(agent_signals.sys,"platform","darwin")
    monkeypatch.setattr(agent_signals,"classify_sigterm",lambda pid:143)
    agent_signals.install_connect_sigterm_handler()
    with pytest.raises(SystemExit) as raised:
        registered["callback"](signal.SIGTERM,None)
    assert raised.value.code==143
