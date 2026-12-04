"""网关断线兜底读持仓（stale）这条链路：网关回 stale:true → 每个 PositionRsp 标 stale →
推送行带 "stale": True、自动仓管据 rows_are_stale 跳过；正常时行里没有这个键（推送逐字节不变）。

背景：2026-12-04 00:48~01:33 网关的查询通道全部断开，持仓一直读不到，用户打开 App 看到
「暂无持仓」。网关改为在查询通道全断时读交易连接的本地副本，并回 stale:true。

The outage-fallback (stale) chain: the gateway answers stale:true -> every PositionRsp is
marked -> push rows carry "stale": True and auto-management skips them via rows_are_stale;
in normal operation the key is absent so pushes stay byte-identical.
"""
import asyncio

from app.services import gateway_client
from app.services.gateway_client import PositionRsp
from app.services.gateway_snapshot import position_rows, rows_are_stale

_POS = {
    "ticket": 66287192, "symbol": "XAUUSD.s", "side": "SELL", "volume": 0.01,
    "priceOpen": 3748.89, "priceCurrent": 3743.81, "stopLoss": 3780.0, "takeProfit": 3650.0,
    "profit": 5.08, "comment": "PRISMX-co_x",
}


def _fake(monkeypatch, reply: dict):
    async def fake_post(path, body, timeout=None):
        assert path == "/positions"
        return reply

    monkeypatch.setattr(gateway_client, "_post", fake_post)


def test_stale_reply_marks_every_position(monkeypatch):
    _fake(monkeypatch, {"ok": True, "stale": True, "positions": [_POS, dict(_POS, ticket=2)]})
    positions, err = asyncio.run(gateway_client.get_positions(605715))
    assert err == ""
    assert [p.stale for p in positions] == [True, True]


def test_normal_reply_is_not_stale(monkeypatch):
    _fake(monkeypatch, {"ok": True, "positions": [_POS]})
    positions, err = asyncio.run(gateway_client.get_positions(605715))
    assert err == ""
    assert positions[0].stale is False


def test_read_busy_still_fails(monkeypatch):
    """读不到仍是读不到：不能被当成空持仓。/ A failed read stays a failure, never an empty list."""
    _fake(monkeypatch, {"ok": False, "error": "read_busy"})
    positions, err = asyncio.run(gateway_client.get_positions(605715))
    assert positions == []
    assert err == "read_busy"


def _rsp(stale: bool) -> PositionRsp:
    return PositionRsp(
        ticket=1, symbol="XAUUSD.s", side="SELL", volume=0.01, price_open=1.0,
        price_current=1.0, stop_loss=0.0, take_profit=0.0, profit=0.0, comment="", stale=stale,
    )


def test_rows_carry_stale_only_when_set():
    rows, ok = position_rows("605715", [_rsp(False)], "")
    assert ok and "stale" not in rows[0]
    assert rows_are_stale(rows) is False

    rows, ok = position_rows("605715", [_rsp(True)], "")
    assert ok and rows[0]["stale"] is True
    assert rows_are_stale(rows) is True


def test_rows_are_stale_on_mixed_and_empty():
    assert rows_are_stale([]) is False
    assert rows_are_stale([{"ticket": 1}, {"ticket": 2, "stale": True}]) is True
