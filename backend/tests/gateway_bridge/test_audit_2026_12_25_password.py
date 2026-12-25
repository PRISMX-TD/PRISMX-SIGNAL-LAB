"""安全审计后续（2026-12-25）：改了 MT5 密码，旧绑定下一笔单就发不出去；「退出所有设备」换掉桥接
钥匙；通知设置不再列出停用策略。/ Follow-ups of the 2026-12-25 audit."""
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.models import MT5Account, NotificationPref, Order, Signal, User
from app.services import gateway_binding as gb
from app.services import gateway_client, gateway_execute, shared_state


@pytest.fixture
def bound(db_session, monkeypatch):
    """一条直连绑定（改密基线 111）+ 可控的网关 /account 与下单。"""
    u = User(email="pw@t.co", api_token="tok_pw"); db_session.add(u); db_session.commit()
    a = MT5Account(user_id=u.id, login="900001", server="s", balance=1000.0, equity=1000.0, trade_mode=2,
                   source="gateway", pass_change_at=111)
    db_session.add(a); db_session.commit()
    shared_state.kv_delete(gb._password_check_key(a.id))
    st = SimpleNamespace(user=u, acct=a, observed=111, reads=0, opened=0, told=[])

    async def account(login, timeout=None):
        st.reads += 1
        if st.observed == "boom":
            raise RuntimeError("gateway down")
        return None if st.observed is None else SimpleNamespace(last_pass_change=st.observed)

    async def opened(*a, **k):
        st.opened += 1
        return gateway_client.TradeRsp(ok=True, retcode="DONE", message="", deal=1, order=1, price=1.0)

    monkeypatch.setattr(gateway_client, "get_account", account)
    monkeypatch.setattr(gateway_execute, "gw_open", opened)
    monkeypatch.setattr(gb, "notify_revoked", lambda *a: st.told.append(a))
    yield st
    shared_state.kv_delete(gb._password_check_key(a.id))


def _send(db, st, n=1):
    o = Order(user_id=st.user.id, client_order_id=f"pw-{n}", symbol="XAUUSD", side="BUY", volume=0.01,
              status="PENDING", action="ORDER", mt5_login="900001")
    db.add(o); db.commit()
    gateway_execute.try_gateway_execute(db, o)
    db.refresh(o)
    return o


def test_changed_password_stops_the_very_next_order(db_session, bound):
    bound.observed = 222
    o = _send(db_session, bound)
    assert o.status == "REJECTED" and "密码已变更" in o.message
    assert bound.opened == 0
    db_session.refresh(bound.acct)
    assert bound.acct.revoked_reason == gb.REASON_PASSWORD_CHANGED
    _send(db_session, bound, 2)                                # 再下一笔：已撤销，不必再问网关
    assert bound.reads == 1 and bound.opened == 0
    for _ in range(50):
        if bound.told:
            break
        import time; time.sleep(0.02)
    assert bound.told == [(bound.user.id, "900001")]           # 只通知一次


def test_unchanged_password_checks_once_then_trades_freely(db_session, bound):
    assert _send(db_session, bound).status == "FILLED"
    assert _send(db_session, bound, 2).status == "FILLED"
    assert bound.reads == 1 and bound.opened == 2


def test_recent_funds_refresh_means_no_extra_read(db_session, bound):
    gb.note_password_checked(bound.acct.id)
    assert _send(db_session, bound).status == "FILLED" and bound.reads == 0


@pytest.mark.parametrize("observed", ["boom", None, 0])
def test_unreadable_or_no_signal_never_blocks_the_order(db_session, bound, observed):
    bound.observed = observed
    assert _send(db_session, bound).status == "FILLED"
    assert _send(db_session, bound, 2).status == "FILLED"
    assert bound.reads == 1                                    # 网关慢时不会每笔都等


def test_binding_without_a_baseline_is_not_read(db_session, bound):
    bound.acct.pass_change_at = None; db_session.commit()
    assert _send(db_session, bound).status == "FILLED" and bound.reads == 0


def test_logout_all_rotates_the_bridge_token(db_session, monkeypatch):
    from app.routers import account
    dropped = []
    monkeypatch.setattr(account, "invalidate_bridge_token_cache", dropped.append)
    u = User(email="out@t.co", api_token="old-hash"); db_session.add(u); db_session.commit()
    before = u.token_version or 0
    account.logout_all.__wrapped__(request=None, db=db_session, current_user=u)
    db_session.refresh(u)
    assert u.api_token != "old-hash" and u.token_version == before + 1 and dropped == ["old-hash"]


def test_notification_strategies_hide_retired_names(db_session):
    from app.routers.notifications import list_indicators
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    for name, days in (("AIFT", 1), ("H1ICM", 20), ("M5PR", 140), ("动能反转", 141)):
        db_session.add(Signal(symbol="XAUUSD", side="BUY", indicator=name, created_at=now - timedelta(days=days)))
    u = User(email="n@t.co", api_token="tok_n"); db_session.add(u); db_session.commit()
    assert set(list_indicators(db=db_session, current_user=u)) == {"AIFT", "H1ICM"}
    db_session.add(NotificationPref(user_id=u.id, selected_categories=json.dumps(["M5PR"]))); db_session.commit()
    assert set(list_indicators(db=db_session, current_user=u)) == {"AIFT", "H1ICM", "M5PR"}
