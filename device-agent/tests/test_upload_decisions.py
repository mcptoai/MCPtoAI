import threading
import os
import pytest
import time
from mcptoai_agent import upload_decisions as u


@pytest.mark.skipif(os.name == "nt", reason="POSIX-only headless approval queue")
def test_headless_accept_and_one_shot(tmp_path,monkeypatch):
    monkeypatch.setenv('MCPTOAI_UPLOAD_APPROVAL_DB',str(tmp_path/'approval.sqlite3'))
    tid='00000000-0000-4000-8000-000000000001'
    u.create(tid,'a.pdf',3,str(tmp_path),'a'*64)
    assert len(u.list_pending())==1
    assert u.decide(tid,'accepted')
    assert not u.decide(tid,'denied')
    assert u.consume(tid)=='accepted'
    assert u.consume(tid) is None
    assert not u.list_pending()


@pytest.mark.skipif(os.name == "nt", reason="POSIX-only headless approval queue")
def test_headless_deny_and_timeout(tmp_path,monkeypatch):
    monkeypatch.setenv('MCPTOAI_UPLOAD_APPROVAL_DB',str(tmp_path/'approval.sqlite3'))
    tid='00000000-0000-4000-8000-000000000002'
    u.create(tid,'a.pdf',3,str(tmp_path),'a'*64)
    assert u.decide(tid,'denied')
    assert not u.wait_for_decision(tid)
    assert not u.decide(tid,'accepted')


@pytest.mark.skipif(os.name == "nt", reason="POSIX-only headless approval queue")
def test_headless_cross_thread_cli_decision(tmp_path,monkeypatch):
    monkeypatch.setenv('MCPTOAI_UPLOAD_APPROVAL_DB',str(tmp_path/'approval.sqlite3'))
    tid='00000000-0000-4000-8000-000000000003'
    u.create(tid,'a.pdf',3,str(tmp_path),'a'*64)
    timer=threading.Timer(.1,lambda:u.decide(tid,'accepted'))
    timer.start()
    try:assert u.wait_for_decision(tid)
    finally:timer.join()


@pytest.mark.skipif(os.name != 'nt', reason='Windows unsupported headless approval boundary')
def test_windows_headless_queue_rejects_without_creating_db(tmp_path, monkeypatch):
    db = tmp_path / 'approval.sqlite3'
    monkeypatch.setenv('MCPTOAI_UPLOAD_APPROVAL_DB', str(db))
    tid = '00000000-0000-4000-8000-000000000001'
    for operation in (lambda: u.create(tid, 'a.pdf', 3, str(tmp_path), 'a'*64),
                      u.list_pending, lambda: u.decide(tid, 'accepted'),
                      lambda: u.consume(tid), lambda: u.cancel(tid)):
        with pytest.raises(PermissionError, match='unavailable on Windows'):
            operation()
    assert not db.exists()
