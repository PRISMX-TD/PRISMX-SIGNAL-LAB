"""休市以券商为准（2026-12-26）：节假日标休市，开仓、平仓、部分平仓、改单、撤单都不收，和 MT5 一样。

圣诞那天网关没读到券商的假日表，全站显示开市，单子按停住的旧价成交。
The broker's schedule decides: on a holiday symbols read as closed and nothing is accepted, as in MT5.
"""
import asyncio
import time

import pytest
from fastapi import HTTPException

from app.core.config import settings
from app.services import market_hours, quotes_store, shared_state
from tests.infra.test_multi_worker_state import FakeRedis

HOLIDAY = {"ok": True, "openNow": False, "sessionOpen": False, "holiday": True, "tradeMode": 4,
           "nextOpenUtc": 1798236000}
OPEN = {"ok": True, "openNow": True, "sessionOpen": True, "tradeMode": 4, "nextOpenUtc": 0}


def _reset():
    market_hours.clear_cache()
    for d in (quotes_store._quotes, quotes_store._updated_at, quotes_store._session_closed):
        d.clear()


@pytest.fixture
def broker(monkeypatch):
    """假网关：reply 按品种给回包，None = 不可达 / a fake gateway; None means unreachable."""
    replies = {"*": OPEN}

    async def sessions(symbol, login=None, **_kw):
        return replies.get(symbol, replies["*"])
    monkeypatch.setattr(market_hours.gateway_client, "get_symbol_sessions", sessions)
    monkeypatch.setattr(market_hours.gateway_client, "run_on_main_loop",
                        lambda coro, timeout=None: asyncio.run(coro))
    monkeypatch.setattr(settings, "MARKET_HOURS_GATE", True)
    _reset()
    yield replies
    _reset()


@pytest.fixture(params=["memory", "redis"])
def store(request, monkeypatch):
    monkeypatch.setattr(settings, "RATE_LIMIT_STORAGE_URI", "")
    monkeypatch.setattr(settings, "REDIS_URL", "redis://fake" if request.param == "redis" else "")
    shared_state.reset_for_tests(*([FakeRedis()] if request.param == "redis" else []))
    yield request.param
    shared_state.reset_for_tests()


def _push(sym="XAUUSD"):
    return quotes_store.update([{"symbol": sym, "bid": 3638.28, "ask": 3638.45, "digits": 2, "closed": False}])


def _shown(sym="XAUUSD"):
    return next(q for q in quotes_store.get_all() if q["symbol"] == sym)["closed"]


def test_holiday_refuses_opens_and_every_manage_action(broker):
    broker["*"] = HOLIDAY
    for check in (market_hours.assert_market_open, market_hours.assert_market_open_for_manage):
        with pytest.raises(HTTPException) as e:
            check("BTCUSD")
        assert e.value.status_code == 409 and "12-26 06:00" in e.value.detail
    assert market_hours.closed_for_manage("BTCUSD") is not None


def test_close_only_symbol_closes_in_session_but_not_on_a_holiday(broker):
    broker["WTI"] = {**OPEN, "openNow": False, "tradeMode": 3}
    assert market_hours.closed_for_manage("WTI") is None
    with pytest.raises(HTTPException):
        market_hours.assert_market_open("WTI")
    market_hours.clear_cache()
    broker["WTI"] = {**HOLIDAY, "tradeMode": 3}
    assert market_hours.closed_for_manage("WTI") is not None


def test_cached_status_never_outlives_its_minute(broker, monkeypatch):
    minute = [100]
    monkeypatch.setattr(market_hours, "_minute", lambda: minute[0])
    market_hours.assert_market_open("XAUUSD")
    broker["*"] = HOLIDAY
    market_hours.assert_market_open("XAUUSD")     # 同一分钟内用缓存 / cached within the minute
    minute[0] += 1
    with pytest.raises(HTTPException):
        market_hours.assert_market_open("XAUUSD")


def test_label_follows_the_broker_and_clears_on_reopen(broker, store):
    _push(); _push("WTI")
    broker["*"] = HOLIDAY
    broker["WTI"] = {**OPEN, "openNow": False, "tradeMode": 3}   # 只平不是休市 / close-only is not closed
    asyncio.run(market_hours.refresh_closed_labels())
    assert [q["closed"] for q in _push()] == [True] and _shown() is True   # 价格没变也要广播 / broadcast on the flip
    _push("WTI")
    assert _shown("WTI") is False
    broker["*"] = OPEN
    market_hours.clear_cache()
    asyncio.run(market_hours.refresh_closed_labels())
    assert [q["closed"] for q in _push()] == [False] and _shown() is False


def test_label_keeps_its_value_when_the_gateway_does_not_answer(broker, store, monkeypatch):
    monkeypatch.setattr(market_hours, "is_weekend_closed", lambda *_a: False)
    _push()
    broker["*"] = HOLIDAY
    asyncio.run(market_hours.refresh_closed_labels())
    broker["*"] = None
    market_hours.clear_cache()
    assert asyncio.run(market_hours.refresh_closed_labels()) == {}
    _push()
    assert _shown() is True


def test_label_expires_when_nobody_renews_it(broker, monkeypatch):
    monkeypatch.setattr(settings, "REDIS_URL", "")
    monkeypatch.setattr(settings, "RATE_LIMIT_STORAGE_URI", "")
    shared_state.reset_for_tests()
    quotes_store.set_session_closed({"XAUUSD": True})
    _push()
    assert _shown() is True
    late = time.time() + quotes_store.SESSION_CLOSED_TTL + 1
    monkeypatch.setattr(quotes_store.time, "time", lambda: late)
    _push()
    assert _shown() is False
