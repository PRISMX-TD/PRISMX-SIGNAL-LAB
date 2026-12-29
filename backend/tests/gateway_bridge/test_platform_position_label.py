"""持仓的「是不是平台单」标签：备注丢了也要按订单表认出来（2026-12-29）。

旧网关改挂单时没带原备注，券商把它清空，挂单触发后的平台仓位被标成「MT5 下单 · 不计入成绩」。

The platform flag on position rows must survive a lost broker comment by falling back to
the orders table.
"""
import asyncio

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core import database
from app.models import Order
from app.services import gateway_snapshot as gs
from app.services.gateway_client import PositionRsp

LOGIN = "600005"


@pytest.fixture
def db():
    """查库在工作线程里跑，内存库必须所有线程共用一条连接。
    Lookups run in a worker thread, so the in-memory DB needs one shared connection."""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    database.Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    yield session
    session.close()
    engine.dispose()


@pytest.fixture
def lookups(db, monkeypatch):
    """查库改走测试库，并数查了几次。/ Route lookups to the test DB and count them."""
    count = []
    factory = sessionmaker(bind=db.get_bind())

    def _open():
        count.append(1)
        return factory()

    monkeypatch.setattr(database, "SessionLocal", _open)
    gs._platform_cache.clear()
    yield count
    gs._platform_cache.clear()


def _order(db, cid, **kw):
    base = dict(user_id="u1", client_order_id=cid, symbol="BTCUSD", side="SELL", volume=0.45,
                mt5_login=LOGIN, status="PLACED", action="PENDING", mt5_ticket=77, mt5_position=77)
    db.add(Order(**{**base, **kw}))
    db.commit()


def _mark(ticket=77, comment="", user="u1", login=LOGIN):
    rows, _ = gs.position_rows(login, [PositionRsp(
        ticket=ticket, symbol="BTCUSD.s", side="SELL", volume=0.45, price_open=1.0,
        price_current=1.0, stop_loss=0.0, take_profit=0.0, profit=0.0, comment=comment)], "")
    asyncio.run(gs.mark_platform_rows(user, rows))
    return rows[0]["platform"]


def test_triggered_pending_with_lost_comment_is_ours(db, lookups):
    _order(db, "co_1")
    assert _mark() is True
    assert _mark() is True
    assert len(lookups) == 1  # 认出来以后不再查库 / cached for good


def test_market_order_matches_position_not_deal_number(db, lookups):
    _order(db, "co_1", action="ORDER", status="FILLED", mt5_ticket=500, mt5_position=88)
    assert _mark(88) is True
    assert _mark(500) is False  # 500 是成交号，不是仓位号 / a deal number, not a position


@pytest.mark.parametrize("kw", [
    {"user_id": "u2"}, {"mt5_login": "600006"}, {"status": "FAILED"},
    {"action": "MODIFY", "status": "FILLED", "ticket": 77, "mt5_position": None},
])
def test_not_ours(db, lookups, kw):
    """别人的单、别的账号、没挂成的单、只是在平台改过的 MT5 单，都不算平台单。"""
    _order(db, "co_1", **kw)
    assert _mark() is False


def test_miss_is_cached_then_rechecked(db, lookups, monkeypatch):
    assert _mark() is False
    _order(db, "co_1")
    assert _mark() is False
    assert len(lookups) == 1
    monkeypatch.setattr(gs, "PLATFORM_MISS_TTL", 0.0)
    gs._platform_cache.clear()
    assert _mark() is True


def test_good_comment_never_hits_db(lookups):
    assert _mark(comment="PRISMX-co_x") is True
    assert not lookups


def test_db_failure_keeps_the_push_alive(lookups, monkeypatch):
    def _boom():
        raise RuntimeError("db down")

    monkeypatch.setattr(database, "SessionLocal", _boom)
    assert _mark() is False
    assert not gs._platform_cache  # 失败不记结论，下次再查 / failures aren't cached


def test_instant_push_carries_corrected_flag(db, lookups, monkeypatch):
    """成交后的即时推送真的用上了补正后的标签。/ The instant push sends the corrected flag."""
    _order(db, "co_1")
    sent = []

    async def _positions(login, timeout=None, priority=False):
        return [PositionRsp(ticket=77, symbol="BTCUSD.s", side="SELL", volume=0.45, price_open=1.0,
                            price_current=1.0, stop_loss=0.0, take_profit=0.0, profit=0.0,
                            comment="")], ""

    async def _account(login, timeout=None):
        return None

    async def _push(user_id, data, source="bridge"):
        sent.append(data)

    monkeypatch.setattr(gs, "gw_get_positions", _positions)
    monkeypatch.setattr(gs, "gw_get_account", _account)
    monkeypatch.setattr(gs.manager, "push_positions", _push)
    assert asyncio.run(gs.push_positions_now("u1", [LOGIN])) is True
    assert sent[0][0]["platform"] is True
