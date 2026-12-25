"""节假日休市（2026-12-26）：报价停住 15 分钟就标休市、不收开仓，平仓照常。

圣诞那天券商的 MT5 没填假日，网关仍答「能交易」，单子按停住的旧价成交；行情 EA 也一直报开市。
钉住：停够时间才算、行情一动立刻放开、行情 EA 断了不误拦、平仓 / 改单 / 撤单不受影响、可以关掉。

Holiday closures: a price frozen for 15 minutes reads as closed and refuses new positions while
closes still pass. Pins the threshold, the instant release, no false block when the feed is down,
manage actions passing, and the off switch.
"""
import asyncio
import time

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.routers import chart_market
from app.services import market_hours, quotes_store, shared_state
from tests.infra.test_multi_worker_state import FakeRedis


@pytest.fixture(params=["memory", "redis"])
def clock(request, monkeypatch):
    """可以拨快的时钟，内存与 Redis 两条路各跑一遍 / a movable clock, over both backends."""
    monkeypatch.setattr(settings, "RATE_LIMIT_STORAGE_URI", "")
    monkeypatch.setattr(settings, "QUOTE_STALL_SEC", 900)
    for d in (quotes_store._quotes, quotes_store._updated_at, quotes_store._moved_at):
        d.clear()
    if request.param == "redis":
        monkeypatch.setattr(settings, "REDIS_URL", "redis://fake")
        shared_state.reset_for_tests(FakeRedis())
    else:
        monkeypatch.setattr(settings, "REDIS_URL", "")
        shared_state.reset_for_tests()
    now = [time.time()]
    monkeypatch.setattr(quotes_store.time, "time", lambda: now[0])
    yield now
    shared_state.reset_for_tests()
    for d in (quotes_store._quotes, quotes_store._updated_at, quotes_store._moved_at):
        d.clear()


def _push(bid=3638.28, sym="XAUUSD", closed=False):
    return quotes_store.update([{"symbol": sym, "bid": bid, "ask": bid + 0.17, "digits": 2, "closed": closed}])


def _shown_closed(sym="XAUUSD"):
    return next(q for q in quotes_store.get_all() if q["symbol"] == sym)["closed"]


def _in_session(monkeypatch, trade_mode=4):
    async def sessions(symbol, login=None, **_kw):
        return {"ok": True, "openNow": True, "nextOpenUtc": 0, "tradeMode": trade_mode}
    monkeypatch.setattr(market_hours.gateway_client, "get_symbol_sessions", sessions)
    monkeypatch.setattr(settings, "MARKET_HOURS_GATE", True)
    # 同步版平时经主循环跑；测试里直接跑协程 / run the coroutine directly instead of on the main loop
    monkeypatch.setattr(market_hours.gateway_client, "run_on_main_loop", lambda coro, timeout=None: asyncio.run(coro))


def test_frozen_price_turns_closed_once_and_reopens_on_the_first_tick(clock):
    assert len(_push()) == 1
    clock[0] += 899
    assert _push() == [] and _shown_closed() is False and quotes_store.is_stalled("XAUUSD") is False
    clock[0] += 1
    changed = _push()
    assert [q["closed"] for q in changed] == [True]      # 只广播一次翻转 / the flip is broadcast once
    assert _push() == [] and _shown_closed() is True
    assert quotes_store.is_stalled("XAUUSD") is True
    assert quotes_store.is_stalled("xauusd.s") is True   # 带券商后缀也认得 / broker suffix
    changed = _push(3640.0)
    assert [q["closed"] for q in changed] == [False]
    assert quotes_store.is_stalled("XAUUSD") is False


def test_symbols_are_judged_separately(clock):
    _push(), _push(48575.7, "BTCUSD")
    clock[0] += 1000
    _push(), _push(48600.0, "BTCUSD")
    assert quotes_store.is_stalled("XAUUSD") is True
    assert quotes_store.is_stalled("BTCUSD") is False


def test_unknown_or_dead_feed_never_blocks(clock):
    assert quotes_store.is_stalled("NOPE") is False
    _push()
    clock[0] += 5000                                     # EA 断了：没有新推送 / the feed itself died
    assert quotes_store.is_stalled("XAUUSD") is False


def test_switch_off(clock, monkeypatch):
    monkeypatch.setattr(settings, "QUOTE_STALL_SEC", 0)
    _push()
    clock[0] += 5000
    assert _push() == [] and _shown_closed() is False
    assert quotes_store.is_stalled("XAUUSD") is False


def test_new_orders_refused_but_closes_pass(clock, monkeypatch):
    _in_session(monkeypatch)
    _push()
    market_hours.assert_market_open("XAUUSD", 1001)
    clock[0] += 901
    _push()
    with pytest.raises(HTTPException) as exc:
        market_hours.assert_market_open("XAUUSD", 1001)
    assert exc.value.status_code == 409
    assert "平仓" in exc.value.detail and " / " in exc.value.detail
    market_hours.assert_market_open_for_manage("XAUUSD.s", 1001)
    assert market_hours.closed_for_manage("XAUUSD", 1001) is None
    st = asyncio.run(market_hours.market_status_async("XAUUSD", 1001))
    assert market_hours.serialize(st) == {"symbol": "XAUUSD", "open": False, "source": "stale", "nextOpenAt": None}
    # 行情一动立刻能下，不等 30 秒缓存 / the first tick reopens at once, not after the 30s cache
    _push(3641.0)
    market_hours.assert_market_open("XAUUSD", 1001)


def test_a_real_session_close_still_blocks_closes(clock, monkeypatch):
    """周末照旧：交易时段本来就关着时，平仓也拦（发出去会挂成 request adding）。"""
    _in_session(monkeypatch)

    async def shut(symbol, login=None, **_kw):
        return {"ok": True, "openNow": False, "nextOpenUtc": 0, "tradeMode": 4}
    monkeypatch.setattr(market_hours.gateway_client, "get_symbol_sessions", shut)
    _push()
    clock[0] += 901
    _push()
    with pytest.raises(HTTPException):
        market_hours.assert_market_open_for_manage("XAUUSD", 1001)


def test_failed_read_does_not_block(clock, monkeypatch):
    def boom(_symbol):
        raise RuntimeError("redis down")
    monkeypatch.setattr(quotes_store, "is_stalled", boom)
    assert asyncio.run(quotes_store.is_stalled_async("XAUUSD")) is False


def test_chart_session_panel_follows_the_gate(clock):
    out = {"symbol": "XAUUSD", "known": True, "openNow": True}
    _push()
    assert asyncio.run(chart_market._sessions_with_stall(out, "XAUUSD"))["openNow"] is True
    clock[0] += 901
    _push()
    assert asyncio.run(chart_market._sessions_with_stall(out, "XAUUSD"))["openNow"] is False
    assert out["openNow"] is True                        # 不改缓存里那份 / the cached copy is untouched
