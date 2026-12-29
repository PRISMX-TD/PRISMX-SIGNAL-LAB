"""周榜 / 月榜到期时还没平的亏损单要算进成绩，且不重复扣（boards/open_losses.py）。
Losers still open at a period's end count on the standing boards, once."""
import asyncio
import json
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.models import ClosedTrade, MT5Account, Order, PeriodBaseline, User
from app.services.gamification.boards import capture_open_losses, compute_board_rows
from app.services.settings_store import invalidate_gamification_cache, save_gamification_settings

UTC = timezone.utc
W1, W2, W3 = "2026-W36", "2026-W37", "2026-W38"
T1 = datetime(2026, 8, 31, tzinfo=UTC)
T2, T3 = T1 + timedelta(days=7), T1 + timedelta(days=14)
SOON = timedelta(minutes=5)


@pytest.fixture
def db(monkeypatch):
    import app.core.database as dbmod
    from app.core.database import Base
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(dbmod, "SessionLocal", Session)
    s = Session()
    invalidate_gamification_cache()
    save_gamification_settings(s, {"min_trades_return": 1, "min_trades_winrate": 1, "min_baseline_usd": 100})
    s.commit(); invalidate_gamification_cache()
    yield s
    s.close(); engine.dispose(); invalidate_gamification_cache()


@pytest.fixture
def gateway(monkeypatch):
    """by_login[login] = {仓位号: 浮盈亏}；None = 读失败。记下读了哪些账号。"""
    from types import SimpleNamespace
    from app.services import gateway_client
    by_login, calls = {}, []

    async def positions(login, timeout=None):
        calls.append(str(login))
        rows = by_login.get(str(login), {})
        if rows is None:
            return [], "timeout"
        return [SimpleNamespace(ticket=t, profit=p) for t, p in rows.items()], ""

    async def account(login, timeout=None):
        return SimpleNamespace(equity=1000.0, balance=1000.0)

    monkeypatch.setattr(gateway_client, "get_positions", positions)
    monkeypatch.setattr(gateway_client, "get_account", account)
    by_login["calls"] = calls
    return by_login


def _user(db, login="900001", keys=(W1, W2, W3), source="gateway"):
    u = User(email=f"{login}@t.co", api_token="tok_" + login); db.add(u); db.commit()
    db.add(MT5Account(user_id=u.id, login=login, server="s", balance=1000.0, equity=1000.0,
                      trade_mode=2, source=source))
    for k, t in ((W1, T1), (W2, T2), (W3, T3)):
        if k in keys:
            db.add(PeriodBaseline(user_id=u.id, mt5_login=login, period_key=k, baseline=1000.0, taken_at=t))
    db.commit()
    return u


def _open(db, u, ticket, at=T1 + timedelta(hours=1), login="900001", vol=0.1):
    db.add(Order(user_id=u.id, client_order_id=f"o{login}{ticket}", symbol="X", side="BUY", volume=vol,
                 status="FILLED", action="ORDER", mt5_login=login, mt5_ticket=ticket, trade_mode=2,
                 created_at=at))
    db.commit()


def _close(db, u, ticket, profit, at, login="900001", vol=0.1, deal=None):
    db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY", close_volume=vol, close_price=1,
                       profit=profit, position_ticket=ticket, deal_ticket=deal or ticket * 10,
                       closed_at=at, verified=True))
    db.commit()


def _capture(at):
    return asyncio.run(capture_open_losses(now=at))


def _ret(db, key):
    db.expire_all()
    r = compute_board_rows(db, key)["return_pct"]
    return (round(r[0]["score"], 6), r[0]["sample"]) if r else None


def _wr(db, key):
    db.expire_all()
    r = compute_board_rows(db, key)["win_rate"]
    return (round(r[0]["score"], 6), r[0]["sample"]) if r else None


def _stored(db, key):
    db.expire_all()
    raw = db.query(PeriodBaseline.open_losses).filter(PeriodBaseline.period_key == key).scalar()
    return json.loads(raw)["pos"] if raw else None


def test_open_loser_counts_and_is_not_charged_again_when_closed(db, gateway):
    u = _user(db)
    _open(db, u, 1); _close(db, u, 1, 50.0, T1 + timedelta(hours=3))
    _open(db, u, 2)
    assert _ret(db, W1) == (0.05, 1) and _wr(db, W1) == (1.0, 1)      # 期内照旧只看已平仓
    gateway["900001"] = {2: -300.0}
    assert _capture(T2 + SOON) == 1
    assert _ret(db, W1) == (-0.25, 2)                                  # +50 − 300
    assert _wr(db, W1) == (0.5, 2)
    # 下周平在 −320：只补计多亏的 20，胜率不再算第二笔输
    _close(db, u, 2, -320.0, T2 + timedelta(days=1))
    assert _ret(db, W2) == (-0.02, 1)
    assert _wr(db, W2) is None


def test_booked_loser_closing_in_profit_gives_the_loss_back(db, gateway):
    u = _user(db)
    _open(db, u, 1)
    gateway["900001"] = {1: -100.0}
    _capture(T2 + SOON)
    _close(db, u, 1, 40.0, T2 + timedelta(days=1))
    assert _ret(db, W1) == (-0.1, 1)
    assert _ret(db, W2) == (0.14, 1)                                   # 两周合计 = 真实盈亏 +40
    assert _wr(db, W2) == (1.0, 1)


def test_loser_held_over_several_weeks_books_only_the_further_drop(db, gateway):
    u = _user(db)
    _open(db, u, 1)
    gateway["900001"] = {1: -100.0}
    _capture(T2 + SOON)
    gateway["900001"] = {1: -60.0}                                     # 回了一点：不再扣，也不提前还
    _capture(T3 + SOON)
    assert _stored(db, W2)["1"]["c"] == 0 and _stored(db, W2)["1"]["b"] == -100
    assert _ret(db, W2) is None and _wr(db, W2) is None
    _close(db, u, 1, -60.0, T3 + timedelta(days=1))
    assert _ret(db, W3) == (0.04, 1)                                   # −0.1 + 0.04 = 真实的 −60
    assert _wr(db, W3) is None


def test_further_drop_is_booked_and_a_missed_week_keeps_the_carry(db, gateway):
    u = _user(db)
    _open(db, u, 1)
    gateway["900001"] = {1: -100.0}
    _capture(T2 + SOON)
    # W37 没拍到；W38 内平仓仍然只算多亏的部分
    _close(db, u, 1, -150.0, T3 + timedelta(days=1))
    assert _ret(db, W3) == (-0.05, 1)


def test_open_winner_and_foreign_position_do_not_count(db, gateway):
    u = _user(db)
    _open(db, u, 1)
    gateway["900001"] = {1: 500.0, 777: -900.0}                        # 777 不是平台开的单
    _capture(T2 + SOON)
    assert _stored(db, W1) == {} and _ret(db, W1) is None


def test_partial_close_and_close_right_after_the_end(db, gateway):
    u = _user(db)
    _open(db, u, 1, vol=0.2); _close(db, u, 1, 30.0, T1 + timedelta(days=1), vol=0.1)
    _open(db, u, 2); _close(db, u, 2, -80.0, T2 + timedelta(minutes=1))  # 到期一过就平，躲不掉
    gateway["900001"] = {1: -130.0}
    _capture(T2 + SOON)
    assert _ret(db, W1) == (-0.18, 2)                                  # (30−130) + (−80)
    assert _ret(db, W2) == (0.0, 1)                                    # 已计入，不再扣


def test_window_retry_and_no_needless_reads(db, gateway):
    u = _user(db)
    _open(db, u, 1)
    idle = _user(db, "900002", keys=(W1,))
    _open(db, idle, 5, login="900002"); _close(db, idle, 5, 1.0, T1 + timedelta(days=1), login="900002")
    gateway["900001"] = None
    assert _capture(T2 + timedelta(seconds=30)) == 0 and gateway["calls"] == []   # 还没到时候
    assert _capture(T2 + SOON) == 1                                    # 只有不用问网关的那个落库
    assert gateway["calls"] == ["900001"]
    gateway["900001"] = {1: -10.0}
    assert _capture(T2 + timedelta(minutes=10)) == 1                   # 下一轮重试
    assert _capture(T2 + timedelta(minutes=15)) == 0                   # 拍过的不再动
    assert gateway["calls"] == ["900001", "900001"]
    db.query(PeriodBaseline).update({PeriodBaseline.open_losses: None}); db.commit()
    assert _capture(T2 + timedelta(hours=7)) == 0                      # 太晚：不拍


def test_unlinked_at_the_end_is_waited_for_then_voided(db, gateway):
    """到期时没连着：先不记也不排名，回来了照常补记；一直没回来记 void，这一期不排名，之前已计入的
    亏损照旧往后传。"""
    u = _user(db)
    _open(db, u, 1); _open(db, u, 2)
    _close(db, u, 2, 100.0, T1 + timedelta(hours=5))
    a = db.query(MT5Account).one()
    a.revoked_at = T2 - timedelta(hours=1); db.commit()
    gateway["900001"] = {1: -300.0}
    assert _capture(T2 + SOON) == 0 and gateway["calls"] == [] and _ret(db, W1) is None
    a.revoked_at = None; db.commit()                                   # 两小时后回来
    assert _capture(T2 + timedelta(hours=2)) == 1 and _ret(db, W1) == (-0.2, 2)
    # 下一期到期时又没连着，一直没回来 / unlinked again at the next end, never back
    a.revoked_at = T3 - timedelta(hours=1); db.commit()
    assert _capture(T3 + timedelta(hours=5)) == 0
    _capture(T3 + timedelta(hours=5, minutes=40))
    a.revoked_at = None; db.commit()
    assert _ret(db, W2) is None and _capture(T3 + timedelta(hours=5, minutes=45)) == 0
    # 第三期平仓：只扣 W1 之后又多亏的 / the third period is charged only the drop since W1
    _close(db, u, 1, -350.0, T3 + timedelta(hours=9))
    assert _ret(db, W3) == (round(-50 / 1100, 6), 1)                  # 本金含 W1 赚的 100


def test_hedge_held_over_the_end_nets_out(db, gateway):
    """一多一空跨期：合起来没亏就不扣；净亏多少扣多少，从亏得最多的单开始。"""
    u = _user(db)
    for t in (1, 2, 3):
        _open(db, u, t)
    gateway["900001"] = {1: 400.0, 2: -300.0, 3: -200.0}
    _capture(T2 + SOON)
    assert _ret(db, W1) == (-0.1, 1)                                   # 净亏 100，记在 2 号单
    for t, p in ((1, 400.0), (2, -300.0), (3, -200.0)):
        _close(db, u, t, p, T2 + timedelta(hours=2))
    assert _ret(db, W2) == (0.0, 3)                                    # 两期合计 -100，与实际一致


def test_flat_hedge_gains_nothing_in_either_period(db, gateway):
    u = _user(db)
    _open(db, u, 1); _open(db, u, 2)
    gateway["900001"] = {1: 1000.0, 2: -1000.0}
    _capture(T2 + SOON)
    _close(db, u, 1, 1000.0, T2 + timedelta(hours=2)); _close(db, u, 2, -1000.0, T2 + timedelta(hours=2))
    assert _ret(db, W1) is None and _ret(db, W2) == (0.0, 2)


def test_opted_out_and_bridge_accounts_are_left_alone(db, gateway, monkeypatch):
    from app.core.config import settings
    monkeypatch.setattr(settings, "BRIDGE_RANKED", False)
    u = _user(db)
    _open(db, u, 1); u.leaderboard_opt_out = True
    b = _user(db, "900003", source="bridge")
    _open(db, b, 9, login="900003")
    db.commit()
    assert _capture(T2 + SOON) == 0 and gateway["calls"] == []


def test_week_and_month_ending_together_read_the_account_once(db, gateway):
    u = _user(db, keys=())
    end = datetime(2026, 6, 1, tzinfo=UTC)                             # 周一，也是月初
    for k in ("2026-W22", "2026-05"):
        db.add(PeriodBaseline(user_id=u.id, mt5_login="900001", period_key=k, baseline=1000.0,
                              taken_at=end - timedelta(days=5)))
    db.commit()
    _open(db, u, 1, at=end - timedelta(days=1))
    gateway["900001"] = {1: -50.0}
    assert _capture(end + SOON) == 2 and gateway["calls"] == ["900001"]
    assert _ret(db, "2026-W22") == _ret(db, "2026-05") == (-0.05, 1)


def test_board_loop_captures_before_the_recompute(monkeypatch):
    from app.services.gamification import boards, loop
    seen = []

    async def cap():
        seen.append("capture"); return 0

    async def stop(_s):
        if len(seen) >= 2:
            raise asyncio.CancelledError
    monkeypatch.setattr(boards, "capture_open_losses", cap)
    monkeypatch.setattr(loop, "run_board_pass", lambda: seen.append("pass") or {})
    monkeypatch.setattr(loop.asyncio, "sleep", stop)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(loop.board_loop(0))
    assert seen == ["capture", "pass"]


def test_share_card_month_matches_the_board(db, gateway):
    from app.routers.gamification.share import gamification_share_month
    u = _user(db, keys=())
    db.add(PeriodBaseline(user_id=u.id, mt5_login="900001", period_key="2026-08", baseline=1000.0,
                          taken_at=T1 - timedelta(days=20)))
    db.commit()
    at = T1 - timedelta(days=5)
    _open(db, u, 1, at=at); _close(db, u, 1, 50.0, at + timedelta(hours=1))
    _open(db, u, 2, at=at)
    gateway["900001"] = {2: -200.0}
    _capture(datetime(2026, 9, 1, tzinfo=UTC) + SOON)
    out = gamification_share_month.__wrapped__(request=None, login="900001", month="2026-08", db=db, user=u)
    assert round(out["returnPct"], 6) == -15.0 == round(_ret(db, "2026-08")[0] * 100, 6)
    assert (out["total"], out["trades"], out["wins"]) == (50.0, 1, 1)
