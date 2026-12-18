"""Desktop (Node) ve Agent (Python) aynı settings.json'a ortak kilit protokolüyle yazar.

Gerçek iki dil, gerçek ayrı süreçler: hiçbir anahtar kaybolmaz; bir dilin bıraktığı ölü kilidi diğeri
devralır; yaşayan sahibin kilidini diğer dil çalmaz. Node yoksa test başarısız olur (CI'da Node kuruludur).
"""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
from mcptoai_core import user_settings as u

ROOT = Path(__file__).resolve().parents[2]
NODE_MODULE = ROOT / "desktop" / "src" / "user-settings.js"
NODE = shutil.which("node")


def _node(script, *args, timeout=60):
    if not NODE:
        pytest.fail("node is required for the cross-language settings contract")
    return subprocess.run([NODE, "-e", f"const us=require({json.dumps(str(NODE_MODULE))});" + script, *args],
                          capture_output=True, text=True, timeout=timeout)


def test_node_and_python_concurrent_writers_lose_nothing(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text('{"original": true}')
    node = subprocess.Popen([NODE or "node", "-e",
                             f"const us=require({json.dumps(str(NODE_MODULE))});"
                             "for(let i=0;i<20;i++)us.updateSettings(process.argv[1],()=>({['node'+i]:i}));",
                             str(path)], stderr=subprocess.PIPE, text=True)
    py = subprocess.Popen([sys.executable, "-c",
                           "import sys; from mcptoai_core.user_settings import update_user_settings as w\n"
                           "for i in range(20): w(sys.argv[1], {f'py{i}': i})", str(path)],
                          stderr=subprocess.PIPE, text=True, env={**os.environ})
    assert node.wait(timeout=120) == 0, node.stderr.read()
    assert py.wait(timeout=120) == 0, py.stderr.read()
    data = json.loads(path.read_text())
    assert data == {"original": True, **{f"node{i}": i for i in range(20)}, **{f"py{i}": i for i in range(20)}}
    assert not path.with_name("settings.json.lock").exists()


def test_python_recovers_a_dead_node_lock_and_node_recovers_a_dead_python_lock(tmp_path):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    # Node süreci kilit kaydını kendi biçimiyle yazar ve kilidi bırakmadan çıkar (çökme).
    r = _node("const fs=require('fs');const crypto=require('crypto');"
              "const rec={pid:process.pid,utc:new Date().toISOString(),token:crypto.randomBytes(16).toString('hex'),"
              "start:us.processIdentity(process.pid).start};fs.writeFileSync(process.argv[1],JSON.stringify(rec));",
              str(lock))
    assert r.returncode == 0, r.stderr
    assert u.update_user_settings(path, {"py": 1}) == {"py": 1}
    # Python süreci kendi kaydını yazıp çıkar; Node devralır.
    subprocess.run([sys.executable, "-c",
                    "import json,os,sys,uuid; from mcptoai_core import user_settings as u\n"
                    "s=u._process_identity(os.getpid())[1]\n"
                    "open(sys.argv[1],'w').write(json.dumps({'pid':os.getpid(),'utc':'x','token':uuid.uuid4().hex,'start':s}))",
                    str(lock)], check=True)
    r = _node("process.stdout.write(JSON.stringify(us.updateSettings(process.argv[1],()=>({node:1}))));", str(path))
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout) == {"py": 1, "node": 1}


def test_node_does_not_steal_a_live_python_lock(tmp_path):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    start = u._process_identity(os.getpid())[1]
    record = json.dumps({"pid": os.getpid(), "utc": "2000-01-01T00:00:00Z", "token": "livepython", "start": start})
    lock.write_text(record)
    r = _node("try{us.updateSettings(process.argv[1],()=>({a:1}),{timeoutMs:300});process.exit(3)}"
              "catch(e){process.stdout.write(e.message)}", str(path))
    assert r.stdout == "settings_lock_timeout", r.stdout + r.stderr
    assert lock.read_text() == record


def test_both_languages_produce_the_same_start_identity():
    r = _node("process.stdout.write(String(us.processIdentity(Number(process.argv[1])).start));", str(os.getpid()))
    assert r.returncode == 0, r.stderr
    assert r.stdout == u._process_identity(os.getpid())[1]


def test_node_takes_over_a_lock_python_marked_released(tmp_path):
    path = tmp_path / "settings.json"
    lock = path.with_name("settings.json.lock")
    # Yaşayan Python süreci adına "bırakıldı" kaydı: Node devralmalı.
    lock.write_text(json.dumps({"pid": os.getpid(), "token": "pyreleased", "released": True}))
    r = _node("process.stdout.write(JSON.stringify(us.updateSettings(process.argv[1],()=>({node:1}),{timeoutMs:3000})));", str(path))
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout) == {"node": 1}
    assert not lock.exists()
