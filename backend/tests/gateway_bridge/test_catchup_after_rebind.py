"""断开过的账号绑回来：先补扫断开期间的成交、刷新余额，再撤掉「待补」标记（榜单据此恢复排名）。
外加：平仓时开仓早已滑出窗口的单，补读开仓手续费。真跑 gateway_positions_loop。
Catching up after a re-bind, and reading back to the opening deal for its commission."""
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import app.routers.gateway as gw
from app.models import ClosedTrade, MT5Account, Order
from app.services.gateway_binding import REASON_USER_REMOVED, reopen
from app.services.gateway_client import AccountRsp, DealRsp
from test_gateway_loop_isolation import FAST_LOGIN, FAST_USER, _run_loop_until, harness  # noqa: F401

NOW = datetime.now(timezone.utc)


def _deal(ticket, pos, entry, ago_seconds, profit=0.0, commission=0.0):
    return DealRsp(ticket=ticket, position_id=pos, symbol="X", action=entry, entry=entry, volume=1.0, price=1.0,
                   profit=profit, commission=commission, storage=0.0, time=int(time.time() - ago_seconds),
                   comment="PRISMX")


def _serve(monkeypatch, deals, *, fail_first=0, account=True):
    """假网关：按窗口返回成交，记下每次的窗口长度。"""
    spans, failures = [], [fail_first]

    async def get_deals(login, start, to, timeout=None):
        if str(login) != FAST_LOGIN:
            return [], ""
        spans.append(time.time() - start)
        if failures[0]:
            failures[0] -= 1
            return [], "timeout"
        return [d for d in deals if d.time >= start], ""

    async def get_account(login, timeout=None):
        return AccountRsp(True, int(login), "n", "g", 100, 777.0, 777.0, 0.0, 777.0) if account else None

    monkeypatch.setattr(gw, "gw_get_deals", get_deals)
    monkeypatch.setattr(gw, "gw_get_account", get_account)
    return spans


def _row(db):
    db.expire_all()
    return db.query(MT5Account).filter_by(user_id=FAST_USER).one()


def _position(db, pos, opened):
    db.add(Order(user_id=FAST_USER, client_order_id=f"c{pos}", symbol="X", side="BUY", volume=1.0, status="FILLED",
                 action="ORDER", mt5_login=FAST_LOGIN, mt5_ticket=pos, mt5_position=pos, trade_mode=2,
                 created_at=opened))
    db.commit()


def test_reopen_keeps_the_earliest_gap():
    early, late = NOW - timedelta(days=9), (NOW - timedelta(days=1)).replace(tzinfo=None)
    row = SimpleNamespace(source="gateway", revoked_at=late, revoked_reason=REASON_USER_REMOVED, catchup_from=early)
    reopen(row)
    assert row.revoked_at is None and row.revoked_reason is None and row.catchup_from == early
    bridge = SimpleNamespace(source="bridge", revoked_at=late, revoked_reason="x", catchup_from=None)
    reopen(bridge)
    assert bridge.revoked_at is None and bridge.catchup_from is None
    linked = SimpleNamespace(source="gateway", revoked_at=None, revoked_reason=None, catchup_from=None)
    reopen(linked)                                                     # 没断开过：不用补
    assert linked.catchup_from is None


def test_gap_longer_than_a_week_is_scanned_then_cleared(harness, monkeypatch):  # noqa: F811
    db = gw.SessionLocal()
    _position(db, 50, NOW - timedelta(days=20))
    _row(db).catchup_from = NOW - timedelta(days=12); db.commit()
    spans = _serve(monkeypatch, [_deal(1, 50, 0, 20 * 86400), _deal(2, 50, 1, 10 * 86400, profit=-600.0)])
    _run_loop_until(lambda: _row(db).catchup_from is None)
    assert _row(db).catchup_from is None and _row(db).balance == 777.0
    assert max(spans) >= 12 * 86400
    assert db.query(ClosedTrade).filter_by(position_ticket=50).one().profit == -600.0


def test_marker_stays_until_deals_and_balance_were_read(harness, monkeypatch):  # noqa: F811
    db = gw.SessionLocal()
    _row(db).catchup_from = NOW - timedelta(days=2); db.commit()
    spans = _serve(monkeypatch, [], account=False)                     # 余额读不到
    _run_loop_until(lambda: False, timeout=1.0)
    assert spans and _row(db).catchup_from is not None
    _serve(monkeypatch, [], fail_first=10 ** 6)                        # 成交读不到
    _run_loop_until(lambda: False, timeout=1.0)
    assert _row(db).catchup_from is not None


def test_opening_commission_is_added_to_a_late_close(harness, monkeypatch):  # noqa: F811
    """持仓很久才平：窗口里只有平仓那一笔，往回读到开仓，净盈亏含开仓手续费，且只读一次。"""
    db = gw.SessionLocal()
    _position(db, 60, NOW - timedelta(days=9))
    spans = _serve(monkeypatch, [_deal(1, 60, 0, 9 * 86400, commission=-7.0),
                                 _deal(2, 60, 1, 60, profit=100.0, commission=-3.0)])

    def leg():
        db.expire_all()
        return db.query(ClosedTrade).filter_by(position_ticket=60).first()
    _run_loop_until(lambda: leg() is not None and leg().profit == 90.0)
    assert leg().profit == 90.0 and leg().commission == -10.0 and leg().verified
    assert len([s for s in spans if s > 8 * 86400]) == 1


def test_positions_without_opening():
    ds = [_deal(1, 1, 0, 9), _deal(2, 1, 1, 8), _deal(3, 2, 1, 7), _deal(4, 0, 1, 6)]
    assert gw.positions_without_opening(ds) == {2}
