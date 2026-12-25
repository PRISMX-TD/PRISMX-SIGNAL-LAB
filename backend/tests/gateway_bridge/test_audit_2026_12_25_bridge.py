"""审计 2026-12-25：桥接自报数据的核对、直连优先、默认关闭的两个开关。
Audit 2026-12-25: checks on bridge-reported data, gateway precedence, and the two default-off switches."""
from datetime import datetime, timedelta, timezone

import pytest

from app.core.config import Settings, settings
from app.models import Candle, ClosedTrade, MT5Account, Order, PeriodBaseline, User
from app.routers import bridge as bridge_mod
from app.services import closed_trade_store as cts
from app.services import symbol_availability as sa
from app.services.gamification import stats as stats_mod
from app.services.gamification.boards import compute_board_rows, ensure_baselines, reconcile_deposits
from app.services.gamification.periods import period_bounds
from app.services.gateway_binding import mark_removed

UTC = timezone.utc
T_OPEN = datetime(2026, 10, 5, 10, 0, tzinfo=UTC)
T_CLOSE = T_OPEN + timedelta(minutes=30)
PK = "2026-W36"
W0 = datetime(2026, 8, 31, 0, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    cts.reset_plausibility_cache_for_tests()
    sa.reset_cache()
    monkeypatch.setattr(bridge_mod, "get_broker_settings",
                        lambda db: {"broker_lock_enabled": False, "broker_patterns": []})
    yield
    cts.reset_plausibility_cache_for_tests()
    sa.reset_cache()


def _leg(**kw):
    base = dict(login="700001", symbol="XAUUSD.s", side="BUY", closeVolume=0.1, closePrice=2008.0,
                profit=80.0, positionTicket=5001, dealTicket=9001, closedAt=T_CLOSE,
                openTime=T_OPEN, openPrice=2001.0)
    base.update(kw)
    return bridge_mod.BridgeClosedTrade(**base)


def _user(db, email, **kw):
    u = User(email=email, api_token="tok_" + email, **kw)
    db.add(u)
    db.commit()
    return u


def _setup(db, email, n_orders=1):
    t0 = int(T_OPEN.timestamp()) - 60
    for i in range(33):
        db.add(Candle(symbol="XAUUSD", interval="1", t=t0 + 60 * i, o=2001, h=2010, l=2000, c=2002, v=1))
    u = _user(db, email)
    db.add(MT5Account(user_id=u.id, login="700001", server="MakeCapital-Live", source="bridge",
                      trade_mode=2, balance=500.0, equity=500.0, account_currency="USD"))
    for i in range(n_orders):
        db.add(Order(user_id=u.id, client_order_id=f"po{i}", action="ORDER", status="FILLED", symbol="XAUUSD",
                     side="BUY", volume=0.1, mt5_login="700001", mt5_ticket=5001, trade_mode=2,
                     created_at=T_OPEN - timedelta(seconds=5)))
    db.commit()
    return u


def _scored(db, u):
    orders = stats_mod._filled_orders(db, u.id)
    keys = {(o.mt5_login, stats_mod.position_id_of(o)) for o in orders if stats_mod.position_id_of(o)}
    return stats_mod._resolve(orders, stats_mod._legs_by_position(db, u.id, keys))


def _verified(db):
    return db.query(ClosedTrade).filter(ClosedTrade.verified.is_(True)).count()


def _report(db, user, login, balance=500.0):
    out = bridge_mod._report_accounts_db_work(db, user, bridge_mod.BridgePollRequest(
        accounts=[bridge_mod.BridgeAccount(login=login, server="Shadow-Live", balance=balance, equity=balance)],
        fetchCommands=False))
    db.commit()
    return out


# ---- 平仓腿 / closing legs ----

@pytest.mark.parametrize("closed_at", [T_CLOSE, T_OPEN - timedelta(hours=1)])
def test_tiny_lot_legs_are_not_verified(db_session, closed_at):
    u = _setup(db_session, "tiny@t.co")
    tiny = [_leg(closeVolume=1e-9, profit=19.0, dealTicket=20000 + i, closedAt=closed_at) for i in range(50)]
    bridge_mod._trade_history_db_work(db_session, u.id, [_leg()] + tiny)
    assert _verified(db_session) == 1
    assert sum(p for _, p in _scored(db_session, u)) == 80.0


@pytest.mark.parametrize("closed_at", [T_OPEN + timedelta(days=3650), T_OPEN - timedelta(hours=1)])
def test_impossible_close_time_is_not_verified(db_session, closed_at):
    u = _setup(db_session, "time@t.co")
    bridge_mod._trade_history_db_work(db_session, u.id, [_leg(profit=50.0, closedAt=closed_at)])
    assert _verified(db_session) == 0


def test_partial_closes_share_one_profit_cap(db_session):
    """拆成 10 笔、每笔都贴着自己的上限报，合计也不能超过整张单的上限。"""
    u = _setup(db_session, "split@t.co")
    whole = cts.max_plausible_profit(
        db_session, dict(symbol="XAUUSD", closeVolume=0.1, closedAt=T_CLOSE, openTime=T_OPEN), account_currency="USD")
    each = cts.max_plausible_profit(
        db_session, dict(symbol="XAUUSD", closeVolume=0.01, closedAt=T_CLOSE, openTime=T_OPEN), account_currency="USD")
    assert each * 10 > whole
    for i in range(10):
        bridge_mod._trade_history_db_work(
            db_session, u.id, [_leg(closeVolume=0.01, profit=round(each * 0.99, 2), dealTicket=9100 + i)])
    assert sum(p for _, p in _scored(db_session, u)) <= whole


def test_one_position_counts_once_however_many_orders_claim_it(db_session):
    u = _setup(db_session, "dup@t.co", n_orders=10)
    bridge_mod._trade_history_db_work(db_session, u.id, [_leg()])
    resolved = _scored(db_session, u)
    assert len(resolved) == 1 and resolved[0][1] == 80.0


def test_login_that_was_ever_on_the_gateway_takes_no_bridge_legs(db_session):
    db = db_session
    u = _user(db, "gw@t.co", plan="PRO")
    gw = MT5Account(user_id=u.id, login="700002", server="", source="gateway", trade_mode=2, balance=1000.0)
    db.add_all([gw, Order(user_id=u.id, client_order_id="g1", action="ORDER", status="FILLED", symbol="XAUUSD",
                          side="BUY", volume=0.1, mt5_login="700002", mt5_ticket=8001, mt5_position=7001,
                          trade_mode=2, created_at=T_OPEN)])
    db.commit()
    mark_removed(db, gw)                       # 用户自己解绑直连，再拿桥接上报同一个号
    db.commit()
    _report(db, u, "700002")
    bridge_mod._trade_history_db_work(db, u.id, [_leg(login="700002", symbol="XAUUSD", positionTicket=7001)])
    assert _verified(db) == 0


# ---- 同号桥接行不能盖过直连 / a twin bridge row never outranks the gateway ----

def _pos(db, u, login, ticket, profit, opened, closed):
    db.add(Order(user_id=u.id, client_order_id=f"c{login}{ticket}", symbol="X", side="BUY", volume=0.1,
                 status="FILLED", mt5_login=login, mt5_ticket=ticket, trade_mode=2, created_at=opened))
    db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY", close_volume=0.1, close_price=1,
                       profit=profit, position_ticket=ticket, deal_ticket=ticket * 10, closed_at=closed, verified=True))
    db.commit()


def _score(db, login):
    return {r["login"]: r["score"] for r in compute_board_rows(db, PK)["return_pct"]}.get(login)


def test_twin_bridge_row_does_not_hide_a_deposit(db_session):
    db = db_session
    u = _user(db, "twin@t.co", plan="PRO")
    gw = MT5Account(user_id=u.id, login="701001", server="", source="gateway", balance=500.0, trade_mode=2,
                    mt5_group="real\\STD-USD")
    db.add(gw)
    db.commit()
    ensure_baselines(db, PK, W0)
    gw.balance = 50500.0
    db.commit()
    _report(db, u, "701001", 500.0)
    reconcile_deposits(db, PK, now=W0 + timedelta(hours=1))
    b = db.query(PeriodBaseline).filter_by(user_id=u.id, mt5_login="701001").one()
    assert b.adjust == 50000.0


def test_deposit_after_the_last_reconcile_is_still_booked(db_session):
    db = db_session
    start, end = period_bounds(PK)
    u = _user(db, "late@t.co", plan="PRO")
    gw = MT5Account(user_id=u.id, login="702001", server="", source="gateway", balance=500.0, trade_mode=2)
    db.add(gw)
    db.commit()
    ensure_baselines(db, PK, start)
    reconcile_deposits(db, PK, now=end - timedelta(minutes=5))
    gw.balance = 50500.0
    db.commit()
    for t in range(1, 6):
        _pos(db, u, "702001", 900 + t, 1000.0, end - timedelta(minutes=4), end - timedelta(minutes=1))
    gw.balance = 55500.0
    db.commit()
    for s in (1, 300, 3600):
        reconcile_deposits(db, PK, now=end + timedelta(seconds=s))
    score = _score(db, "702001")
    assert score is None or score < 0.2


def test_bridge_rejection_does_not_block_a_symbol_for_gateway_users(db_session):
    db = db_session
    victim, attacker = _user(db, "victim@t.co", plan="PRO"), _user(db, "attacker@t.co")
    group = "demo\\STD-USD"
    db.add(MT5Account(user_id=victim.id, login="700003", server="", source="gateway", trade_mode=0,
                      mt5_group=group, balance=1000.0))
    db.commit()
    _report(db, attacker, "700003")
    db.add(Order(user_id=attacker.id, client_order_id="atk1", action="ORDER", status="PENDING", symbol="XAUUSD",
                 side="BUY", volume=0.01, mt5_login="700003"))
    db.commit()
    bridge_mod._result_db_work(db, attacker.id, bridge_mod.BridgeResultRequest(
        clientOrderId="atk1", success=False, status="REJECTED", message="该账号所在组没有开通 XAUUSD"))
    db.commit()
    sa.reset_cache()
    assert sa.blocked_symbols(db, group) == []


# ---- 默认关闭的开关 / default-off switches ----

def test_both_switches_default_to_off():
    assert Settings.model_fields["BRIDGE_RANKED"].default is False
    assert Settings.model_fields["BRIDGE_SIGNUP_OPEN"].default is False


def test_bridge_accounts_leave_the_boards_when_not_ranked(db_session, monkeypatch):
    db = db_session
    for source, login in (("bridge", "703001"), ("gateway", "703002")):
        u = _user(db, f"{source}@t.co", plan="PRO")
        db.add(MT5Account(user_id=u.id, login=login, server="", source=source, balance=1000.0, trade_mode=2))
        db.commit()
        ensure_baselines(db, PK, W0)
        for t in range(1, 6):
            _pos(db, u, login, int(login[-1]) * 100 + t, 100.0, W0 + timedelta(days=1),
                 W0 + timedelta(days=1, hours=1))
    assert _score(db, "703001") is not None and _score(db, "703002") is not None
    monkeypatch.setattr(settings, "BRIDGE_RANKED", False)
    assert _score(db, "703001") is None and _score(db, "703002") is not None


def test_new_bridge_users_are_refused_but_existing_ones_keep_working(db_session, monkeypatch):
    db = db_session
    old, new = _user(db, "old@t.co"), _user(db, "new@t.co")
    db.add(MT5Account(user_id=old.id, login="704001", server="Shadow-Live", source="bridge", balance=1.0))
    db.commit()
    monkeypatch.setattr(settings, "BRIDGE_SIGNUP_OPEN", False)
    for u, login in ((old, "704001"), (new, "704002")):
        try:
            _report(db, u, login, 777.0)
        except Exception:  # noqa: BLE001 —— 新用户被拒的方式不重要 / how the refusal surfaces is not the point
            db.rollback()
    assert db.query(MT5Account).filter_by(user_id=old.id).one().balance == 777.0
    assert db.query(MT5Account).filter_by(user_id=new.id).count() == 0
