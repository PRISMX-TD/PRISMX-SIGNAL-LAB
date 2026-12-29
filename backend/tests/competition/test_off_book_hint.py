"""后台提示「手动反向单」（boards/off_book.py，2026-12-29）：标出平台单赚、手动反向单亏的上榜账户，不改成绩。
Admin hint for losing opposite positions opened by hand; scores never change."""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.models import ClosedTrade, LeaderboardSnapshot, MT5Account, Order, PeriodBaseline, User
from app.services import gateway_client, shared_cache
from app.services.gamification.boards import off_book
from app.services.gamification.boards.off_book import find_offsets, is_suspicious
from app.services.gateway_client import DealRsp, PositionRsp

PK = "2026-W36"
W0 = datetime(2026, 8, 31, tzinfo=timezone.utc)
NOW = W0 + timedelta(days=5)
OFF = 10800


def _t(hours):
    return int((W0 + timedelta(hours=hours)).timestamp()) + OFF


def _pos(pid, side, opened, closed, pnl, volume=1.0, symbol="XAUUSD.s"):
    """一个仓位的成交；opened / closed 是周期开始后的小时数，None = 没有那一笔。"""
    out = []
    if opened is not None:
        out.append(DealRsp(pid * 10, pid, symbol, side, 0, volume, 1.0, 0.0, 0.0, 0.0, _t(opened), ""))
    if closed is not None:
        out.append(DealRsp(pid * 10 + 1, pid, symbol, 1 - side, 1, volume, 1.0, pnl, 0.0, 0.0, _t(closed), ""))
    return out


def _find(deals, platform=(1,), floating=None):
    return find_offsets(deals, set(platform), floating or {}, OFF, W0, W0 + timedelta(days=7), NOW)


def test_manual_loser_against_platform_winner():
    r = _find(_pos(1, 0, 1, 5, 300) + _pos(2, 1, 1, 5, -300))
    assert (r["pairs"], r["gain"], r["scored"]) == (1, 300, 1)
    s = r["samples"][0]
    assert (s["symbol"], s["side"], s["profit"], s["manualProfit"]) == ("XAUUSD", "BUY", 300, -300)
    assert s["openedAt"] == (W0 + timedelta(hours=1)).isoformat()      # 券商墙钟已换回 UTC
    assert is_suspicious(r, 1000) and not is_suspicious(r, 10_000)


@pytest.mark.parametrize("manual", [
    _pos(2, 0, 1, 5, -300),                         # 同方向 / same side
    _pos(2, 1, 1, 5, 300),                          # 手动单也赚 / manual side won
    _pos(2, 1, 5, 9, -300),                         # 平掉之后才开 / no overlap
    _pos(2, 1, 4.99, 9, -300),                      # 只重叠几十秒 / a few seconds
    _pos(2, 1, 1, 5, -300, symbol="EURUSD.s"),      # 别的品种 / another symbol
])
def test_ordinary_manual_trades_are_not_matched(manual):
    assert _find(_pos(1, 0, 1, 5, 300) + manual)["pairs"] == 0


def test_platform_loss_with_manual_win_is_not_matched():
    assert _find(_pos(1, 0, 1, 5, -300) + _pos(2, 1, 1, 5, 300))["pairs"] == 0


def test_one_manual_loss_is_used_once():
    r = _find(_pos(1, 0, 1, 5, 200) + _pos(3, 0, 1, 5, 200) + _pos(2, 1, 1, 5, -250, volume=2.0), platform=(1, 3))
    assert r["gain"] == 250


def test_big_manual_loss_counts_in_proportion_to_volume():
    r = _find(_pos(1, 0, 1, 5, 300, volume=0.1) + _pos(2, 1, 1, 5, -1000, volume=1.0))
    assert r["gain"] == 100


def test_open_manual_loser_uses_floating_pnl():
    deals = _pos(1, 0, 1, 5, 300) + _pos(2, 1, 1, None, 0)
    assert _find(deals)["pairs"] == 0
    r = _find(deals, floating={2: -280.0})
    assert r["gain"] == 280 and r["samples"][0]["manualClosedAt"] is None


def test_only_platform_closes_in_the_period_count():
    assert _find(_pos(1, 0, -30, -20, 300) + _pos(2, 1, -30, -20, -300))["scored"] == 0


def test_position_opened_before_the_window_gets_its_side_from_the_close():
    assert _find(_pos(1, 0, None, 5, 300) + _pos(2, 1, 1, 5, -300))["samples"][0]["side"] == "BUY"


def test_many_tiny_pairs_are_flagged_for_the_win_rate_board():
    deals = []
    for i in range(1, 7):
        deals += _pos(i, 0, i, i + .5, 1) + _pos(100 + i, 1, i, i + .5, -1)
    r = _find(deals, platform=range(1, 7))
    assert r["pairs"] == 6 and is_suspicious(r, 10_000)
    assert not is_suspicious(dict(r, scored=60), 10_000)                # 占比很小就不标


# ---- 整份报告 / the whole report ----
@pytest.fixture
def world(monkeypatch):
    import app.core.database as dbmod
    from sqlalchemy.pool import StaticPool
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    dbmod.Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(dbmod, "SessionLocal", Session)
    shared_cache.clear_for_tests()
    db, deals, calls = Session(), {}, []

    async def get_deals(login, a, b, timeout=0):
        calls.append(login)
        return deals.get(login, ([], ""))

    async def get_positions(login, timeout=0, priority=False):
        return [PositionRsp(2, "XAUUSD.s", "SELL", 1, 1, 1, 0, 0, -400.0, "")], ""

    monkeypatch.setattr(gateway_client, "get_deals", get_deals)
    monkeypatch.setattr(gateway_client, "get_positions", get_positions)

    def add(login, rank, source="gateway", **kw):
        u = User(email=f"ob{login}@t.co", api_token=f"tok_ob{login}"); db.add(u); db.commit()
        db.add(MT5Account(user_id=u.id, login=str(login), server="s", source=source, balance=1000.0, trade_mode=2,
                          server_utc_offset=OFF, **kw))
        db.add(PeriodBaseline(user_id=u.id, mt5_login=str(login), period_key=PK, baseline=1000.0))
        db.add(LeaderboardSnapshot(board="return_pct", period_key=PK, user_id=u.id, mt5_login=str(login), rank=rank,
                                   score=0.3, sample=6))
        db.add(Order(user_id=u.id, client_order_id=f"o{login}", symbol="XAUUSD", side="BUY", volume=1, status="FILLED",
                     action="ORDER", mt5_login=str(login), mt5_ticket=1, mt5_position=1, trade_mode=2))
        db.commit()
        return u

    yield db, add, deals, calls
    db.close(); engine.dispose(); shared_cache.clear_for_tests()


def _report():
    return asyncio.run(off_book.off_book_report(PK, now=NOW))


def test_report_flags_only_the_suspicious_account_and_is_cached(world):
    db, add, deals, calls = world
    bad = add(101, 1); add(102, 2)
    add(103, 3, revoked_at=W0); add(104, 4, source="bridge"); add(105, 5)
    deals[101] = (_pos(1, 0, 1, 5, 300) + _pos(2, 1, 1, None, 0), "")       # 手动单还开着，浮亏 400
    deals[102] = (_pos(1, 0, 1, 5, 300), "")
    deals[105] = ([], "timeout")
    r = _report()
    assert [(f["userId"], f["login"], f["ranks"], f["gain"]) for f in r["flags"]] == [
        (bad.id, "101", {"return_pct": 1}, 300)]
    assert (r["checked"], r["unreadable"]) == (2, 3)
    assert sorted(calls) == [101, 102, 105]                                 # 断开的、桥接的不去读
    assert _report() == r and len(calls) == 3                               # 10 分钟内不重复读券商
    assert {s.score for s in db.query(LeaderboardSnapshot)} == {0.3}        # 成绩没动


def test_trade_booked_without_an_order_row_is_not_manual(world):
    db, add, deals, _ = world
    u = add(101, 1)
    db.add(ClosedTrade(user_id=u.id, mt5_login="101", symbol="XAUUSD", side="SELL", close_volume=1, close_price=1,
                       profit=-300, position_ticket=2, deal_ticket=21, closed_at=W0 + timedelta(hours=5), verified=True))
    db.commit()
    deals[101] = (_pos(1, 0, 1, 5, 300) + _pos(2, 1, 1, 5, -300), "")
    assert _report()["flags"] == []


def test_dead_gateway_is_not_cached(world):
    _db, add, deals, calls = world
    add(101, 1)
    deals[101] = ([], "gateway_down")
    assert _report()["unreadable"] == 1
    _report()
    assert len(calls) == 2


def test_bad_period_is_rejected():
    from app.routers.gamification.admin import admin_leaderboard_off_book
    with pytest.raises(HTTPException):
        asyncio.run(admin_leaderboard_off_book(period="comp:1"))
