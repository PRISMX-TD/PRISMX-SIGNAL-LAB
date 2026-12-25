"""券商那边已经不存在的直连账号：确认后停止轮询、提示重新绑定；误判与误恢复都要挡住。
Direct-connect logins gone at the broker: marked after confirmation, never on weak
evidence, and never restored onto a reused number."""
import json

import pytest

from app.models import ActivityEvent, MT5Account
from app.routers import gateway as gw
from app.services import gateway_binding as gb
from app.services import gateway_missing as gm
from app.services.gateway_client import AccountRsp
from tests.gateway_bridge.test_gateway_loop_isolation import (  # noqa: F401 (harness 是 fixture)
    FAST_LOGIN, FAST_USER, SLOW_LOGIN, _run_loop_until, _serialize_sessions, harness,
)

GONE = {"ok": True, "exists": False, "retcode": gm.NOT_FOUND}


def _fail_until(t, login, end, step=60.0, healthy=("ok",)):
    """从 0 到 end 每 step 秒失败一次，其它账号照常读得到。返回最后一刻。"""
    now = 0.0
    while now <= end:
        for h in healthy:
            t.found(h, now)
        t.missing(login, now)
        now += step
    return now - step


def test_due_only_after_a_long_unbroken_streak():
    t = gm.MissingTracker()
    assert not t.due("1", _fail_until(t, "1", gm.MISSING_AFTER - 60))
    t = gm.MissingTracker()
    now = _fail_until(t, "1", gm.MISSING_AFTER)
    assert t.due("1", now)
    assert not t.due("1", now + 1), "确认要限频"
    later = now + gm.CONFIRM_RETRY
    assert not t.due("1", later), "其他账号没有新鲜的成功读数"
    t.found("ok", later)
    assert t.due("1", later)


def test_one_success_or_a_gap_restarts_the_clock():
    t = gm.MissingTracker()
    now = _fail_until(t, "1", gm.MISSING_AFTER)
    t.found("1", now)
    t.missing("1", now + 1)
    assert not t.due("1", now + 1)

    t = gm.MissingTracker()
    t.missing("1", 0.0)
    late = gm.MISSING_AFTER + gm.STREAK_GAP
    t.missing("1", late)
    t.found("ok", late)
    assert not t.due("1", late)


def test_never_due_when_nobody_else_can_be_read():
    t = gm.MissingTracker()
    assert not t.due("1", _fail_until(t, "1", gm.MISSING_AFTER, healthy=()))


def test_never_due_when_a_whole_group_disappears():
    t = gm.MissingTracker()
    gone = [str(i) for i in range(gm.MASS_MIN + 1)]
    for lg in gone:
        now = _fail_until(t, lg, gm.MISSING_AFTER)
    assert t.mass_failure(now)
    assert not any(t.due(lg, now) for lg in gone)


def test_failure_log_is_rate_limited():
    t = gm.MissingTracker()
    assert t.should_log("1", 0.0) and not t.should_log("1", 15.0)
    assert t.should_log("1", gm.LOG_EVERY)


@pytest.mark.parametrize("diag", [
    None, {}, {"ok": False, "error": "timeout", "status": 0},
    {"ok": False, "error": gm.NOT_FOUND, "status": 404},
    {"ok": True, "exists": True, "allowed": False},
    {"ok": True, "exists": False, "retcode": "MT_RET_ERR_CONNECTION"},
])
def test_inconclusive_answers_do_not_confirm(diag):
    assert not gm.confirmed_missing(diag)


def test_explicit_not_found_confirms():
    assert gm.confirmed_missing(GONE)


def _row(db, **kw):
    row = MT5Account(user_id="u1", login="601144", server="", source="gateway", **kw)
    db.add(row)
    db.commit()
    return row


def test_restored_only_when_password_time_is_unchanged(db_session):
    row = _row(db_session, pass_change_at=100)
    gb.revoke(db_session, row, gb.REASON_ACCOUNT_NOT_FOUND)
    assert gb.is_revoked(row)
    assert not gb.restore_found(db_session, row, 200), "号码可能已发给别人"
    assert not gb.restore_found(db_session, row, 0)
    assert gb.restore_found(db_session, row, 100)
    assert not gb.is_revoked(row) and row.revoked_reason is None


def test_not_restored_without_a_baseline_or_for_other_reasons(db_session):
    row = _row(db_session)
    gb.revoke(db_session, row, gb.REASON_ACCOUNT_NOT_FOUND)
    assert not gb.restore_found(db_session, row, 100)
    row.pass_change_at = 100
    row.revoked_reason = gb.REASON_PASSWORD_CHANGED
    assert not gb.restore_found(db_session, row, 100)
    row.revoked_reason = gb.REASON_USER_REMOVED
    assert not gb.restore_found(db_session, row, 100)


def test_password_revocation_after_a_restore_is_still_logged(db_session):
    row = _row(db_session, pass_change_at=100)
    gb.revoke(db_session, row, gb.REASON_ACCOUNT_NOT_FOUND)
    gb.restore_found(db_session, row, 100)
    gb.revoke(db_session, row, gb.REASON_PASSWORD_CHANGED)
    reasons = [json.loads(r.data)["reason"] for r in db_session.query(ActivityEvent).filter_by(kind="mt5.revoked")]
    assert sorted(reasons) == [gb.REASON_ACCOUNT_NOT_FOUND, gb.REASON_PASSWORD_CHANGED]


# ---- 整条循环 / through the real loop ----

def _state(login):
    db = gw.SessionLocal()
    try:
        r = db.query(MT5Account).filter_by(login=login).one()
        return r.revoked_at, r.revoked_reason
    finally:
        db.close()


def _acc(login, changed=0):
    return AccountRsp(ok=True, login=login, name="n", group="", leverage=1, balance=1.0,
                      equity=1.0, margin=0.0, margin_free=1.0, last_pass_change=changed)


@pytest.fixture()
def one_gone(harness, monkeypatch):  # noqa: F811
    """FAST 在券商那边没了，SLOW 正常。时间门槛压到几乎为零。"""
    _serialize_sessions(monkeypatch)
    rec = {"diag": GONE, "asked": 0, "told": []}

    async def account(login, timeout=None):
        return None if str(login) == FAST_LOGIN else _acc(login)

    async def diag(login, timeout=None):
        rec["asked"] += 1
        return rec["diag"]

    monkeypatch.setattr(gw, "gw_get_account", account)
    monkeypatch.setattr(gw, "gw_get_diag_account", diag)
    monkeypatch.setattr(gw, "_notify_revoked", lambda *a: rec["told"].append(a))
    monkeypatch.setattr(gw, "GATEWAY_ACCOUNT_REFRESH_INTERVAL", 0.05)
    monkeypatch.setattr(gw, "GATEWAY_ACCOUNTS_CACHE_SECONDS", 0.0)
    monkeypatch.setattr(gm, "MISSING_AFTER", 0.2)
    monkeypatch.setattr(gm, "CONFIRM_RETRY", 0.2)
    return rec


def test_loop_marks_the_account_and_tells_the_user_once(one_gone):
    _run_loop_until(lambda: bool(one_gone["told"]))
    assert one_gone["told"] == [(FAST_USER, FAST_LOGIN, gb.REASON_ACCOUNT_NOT_FOUND)]
    assert _state(FAST_LOGIN)[1] == gb.REASON_ACCOUNT_NOT_FOUND
    assert _state(SLOW_LOGIN) == (None, None)
    assert one_gone["asked"] == 1


def test_loop_keeps_polling_when_the_broker_is_not_explicit(one_gone):
    one_gone["diag"] = {"ok": False, "error": "timeout", "status": 0}
    _run_loop_until(lambda: one_gone["asked"] >= 2)
    assert one_gone["asked"] >= 2 and not one_gone["told"]
    assert _state(FAST_LOGIN) == (None, None)


def test_loop_restores_an_account_that_comes_back(harness, monkeypatch):  # noqa: F811
    # done() 每 20ms 查一次库，循环同时在工作线程里写：共用一条 SQLite 连接，不串行化会偶发撞车。
    # done() polls the DB while a worker thread writes on the same SQLite connection.
    _serialize_sessions(monkeypatch)
    db = gw.SessionLocal()
    r = db.query(MT5Account).filter_by(login=FAST_LOGIN).one()
    r.pass_change_at = 100
    gb.revoke(db, r, gb.REASON_ACCOUNT_NOT_FOUND)
    db.close()

    async def account(login, timeout=None):
        return _acc(login, 100)

    monkeypatch.setattr(gw, "gw_get_account", account)
    _run_loop_until(lambda: _state(FAST_LOGIN) == (None, None))
    assert _state(FAST_LOGIN) == (None, None)


def test_notification_wording(monkeypatch):
    from app.services import push_dispatch
    sent = []
    monkeypatch.setattr(push_dispatch, "dispatch_event_push", lambda *a: sent.append(a[3]))
    gw._notify_revoked("u", "1", gb.REASON_ACCOUNT_NOT_FOUND)
    gw._notify_revoked("u", "1")
    assert "重新绑定" in sent[0] and "密码已变更" in sent[1]
