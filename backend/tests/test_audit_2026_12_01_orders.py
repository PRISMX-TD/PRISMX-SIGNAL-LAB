"""2026-12-01 审计：订单引擎的并发竞态（M1–M3、L1–L3、schemas）。

每个用例都用「第二个会话在读与写之间提交一个结果」来模拟真实并发：
  · M1  超时清扫 / list_orders 作废不得覆盖刚落库的结果；网关核实结果落库也是条件写；
        同一批被两路同时清扫时只有一路「改到」（只推一次）。
  · M2  桥接取指令原子领取：被另一条轮询领走 / 已有结果的不再下发；作废同样是条件写。
  · M3  撤单是条件 UPDATE（PENDING 且未下发）；网关执行前「标已下发」也是条件写，
        撤单先赢就不发网关。
  · L1  单笔 /close 遇到在途的一键平仓子指令 → 409；SQLite 下锁助手是空操作。
  · L2  汇总推过之后结果被更正（FAILED→FILLED）再推一条「结果更正」，不变则不重复。
  · L3  写回时看到 CANCELLED 记 ERROR（仍按券商真实结果写入）。
  · schemas  volume 拒绝 NaN / Infinity。

文件库：两个会话要看到彼此的提交，内存库每个连接都是空库。

Audit 2026-12-01: order-engine races. Each case commits a competing result from a
second session between read and write. File-backed SQLite so both sessions share it.
"""
import logging
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.database import Base
import app.models  # noqa: F401  —— 注册模型 / registers the tables
from app.models import MT5Account, Order, User
from app.services import close_all, gateway_client
from app.services import gateway_execute as gx
from app.services import order_payload

GW_LOGIN = "601144"
BR_LOGIN = "80412337"


@pytest.fixture()
def engine(tmp_path):
    url = "sqlite:///" + str(tmp_path / "audit_orders.db").replace("\\", "/")
    eng = create_engine(url, connect_args={"check_same_thread": False})
    Base.metadata.create_all(eng)
    yield eng
    eng.dispose()


@pytest.fixture()
def Session(engine):
    return sessionmaker(bind=engine, autocommit=False, autoflush=False)


@pytest.fixture()
def db(Session):
    s = Session()
    s.add(User(id="u1", email="u1@t.co", api_token="tok_u1"))
    s.add(MT5Account(user_id="u1", login=GW_LOGIN, server="", source="gateway", trade_mode="STANDARD"))
    s.add(MT5Account(user_id="u1", login=BR_LOGIN, server="", source="bridge"))
    s.commit()
    yield s
    s.close()


@pytest.fixture(autouse=True)
def _fresh_shared_state():
    from app.services import shared_state
    shared_state.reset_for_tests()
    yield
    shared_state.reset_for_tests()


def _order(db, coid, *, login=BR_LOGIN, action="ORDER", stale=False, **kw) -> Order:
    created = datetime.now(timezone.utc) - (timedelta(hours=1) if stale else timedelta(seconds=1))
    o = Order(user_id="u1", client_order_id=coid, action=action, symbol="XAUUSD", side="BUY",
              volume=0.1, status=kw.pop("status", "PENDING"), mt5_login=login,
              created_at=created, **kw)
    db.add(o)
    db.commit()
    return o


def _set(Session, order_id, **values):
    """第二个会话里提交一次改动（模拟并发的回执 / 轮询 / 撤单）。
    Commit a change from a second session (a concurrent receipt / poll / cancel)."""
    other = Session()
    try:
        other.query(Order).filter(Order.id == order_id).update(values, synchronize_session=False)
        other.commit()
    finally:
        other.close()


def _read(Session, order_id) -> Order:
    other = Session()
    try:
        return other.get(Order, order_id)
    finally:
        other.close()


# ─────────────────────────── M1 超时作废 / stale voiding ───────────────────────────

def test_m1_void_does_not_overwrite_a_fill_committed_in_between(db, Session):
    from app.routers import orders as orders_router

    o = _order(db, "c-race", stale=True)
    stale = [o]  # 已读进内存的 PENDING / loaded as PENDING
    _set(Session, o.id, status="FILLED", filled_price=2001.0, message="")

    changed = orders_router._void_stale_orders(db, stale)
    db.commit()

    assert changed == []  # 没改到就不推送 / nothing changed, nothing pushed
    row = _read(Session, o.id)
    assert row.status == "FILLED" and row.filled_price == 2001.0


def test_m1_gateway_settlement_is_conditional(db, Session, monkeypatch):
    """问网关期间回执已落了成交：网关记录不得再覆写，也不算本次改动。"""
    from app.routers import orders as orders_router

    o = _order(db, "c-gw", login=GW_LOGIN, stale=True)

    async def fake_result(login, client_order_id, action, timeout=8.0):
        # 网络等待期间：另一路把它落成了成交（价格 1999）
        _set(Session, o.id, status="FILLED", filled_price=1999.0)
        return {"ok": True, "status": "done", "tradeOk": False,
                "retcode": "MT_RET_REQUEST_REJECT", "message": "late"}

    monkeypatch.setattr(orders_router, "gw_trade_result", fake_result)
    changed = orders_router._void_stale_orders(db, [o])
    db.commit()

    assert changed == []
    row = _read(Session, o.id)
    assert row.status == "FILLED" and row.filled_price == 1999.0


def test_m1_two_sweeps_only_one_changes(db, Session):
    """list_orders 与后台清扫同时作废同一批：只有一路改到，另一路不再推送 / 不再发汇总。"""
    from app.routers import orders as orders_router

    o = _order(db, "c-twice", stale=True)
    other = Session()
    try:
        o2 = other.get(Order, o.id)
        first = orders_router._void_stale_orders(db, [o])
        db.commit()
        second = orders_router._void_stale_orders(other, [o2])
        other.commit()
    finally:
        other.close()
    assert len(first) == 1 and second == []
    assert _read(Session, o.id).status == "FAILED"


def test_m1_list_orders_void_keeps_fresh_fill(db, Session, monkeypatch):
    from app.routers import orders as orders_router

    o = _order(db, "c-list", stale=True)
    real = order_payload.conditional_order_update

    def racing(dbs, order, values, *extra):
        _set(Session, order.id, status="FILLED")
        return real(dbs, order, values, *extra)

    monkeypatch.setattr(order_payload, "conditional_order_update", racing)
    out = orders_router.list_orders(user=db.get(User, "u1"), db=db)
    assert [r.status for r in out["orders"]] == ["FILLED"]


# ─────────────────────────── M2 桥接领取 / bridge claim ───────────────────────────

def _fetch(db):
    from app.routers import bridge
    return bridge._fetch_commands_db_work(db, db.get(User, "u1"), {BR_LOGIN}, {}, set())


def test_m2_command_claimed_by_another_poll_is_not_delivered(db, Session, monkeypatch):
    from app.routers import bridge

    o = _order(db, "c-claim")
    real = bridge.conditional_order_update

    def racing(dbs, order, values, *extra):
        # 另一条轮询刚领走它 / the other poll claimed it a moment ago
        _set(Session, order.id, delivered=True, delivered_at=datetime.now(timezone.utc))
        return real(dbs, order, values, *extra)

    monkeypatch.setattr(bridge, "conditional_order_update", racing)
    commands, voided = _fetch(db)
    assert commands == [] and voided == []


def test_m2_command_settled_in_between_is_not_delivered(db, Session, monkeypatch):
    from app.routers import bridge

    o = _order(db, "c-settled")
    real = bridge.conditional_order_update

    def racing(dbs, order, values, *extra):
        _set(Session, order.id, status="CANCELLED")
        return real(dbs, order, values, *extra)

    monkeypatch.setattr(bridge, "conditional_order_update", racing)
    commands, _ = _fetch(db)
    assert commands == []
    row = _read(Session, o.id)
    assert row.status == "CANCELLED" and not row.delivered


def test_m2_two_polls_deliver_once(db, Session):
    o = _order(db, "c-once")
    first, _ = _fetch(db)
    other = Session()
    try:
        second, _ = _fetch(other)
    finally:
        other.close()
    assert [c["clientOrderId"] for c in first] == ["c-once"] and second == []
    assert _read(Session, o.id).delivered


def test_m2_redelivers_after_ack_window(db, Session):
    from app.core.config import settings

    old = datetime.now(timezone.utc) - timedelta(seconds=settings.ORDER_ACK_TIMEOUT_SECONDS + 5)
    _order(db, "c-redeliver", delivered=True, delivered_at=old)
    commands, _ = _fetch(db)
    assert [c["clientOrderId"] for c in commands] == ["c-redeliver"]


def test_m2_stale_void_is_conditional(db, Session, monkeypatch):
    from app.routers import bridge

    o = _order(db, "c-stale-br", stale=True)
    real = bridge.void_stale_order_if_pending

    def racing(dbs, order, gateway=False):
        _set(Session, order.id, status="FILLED")
        return real(dbs, order, gateway=gateway)

    monkeypatch.setattr(bridge, "void_stale_order_if_pending", racing)
    commands, voided = _fetch(db)
    assert commands == [] and voided == []
    assert _read(Session, o.id).status == "FILLED"


# ─────────────────────────── M3 撤单 / cancel ───────────────────────────

def _cancel(db, order_id):
    from app.routers.orders import cancel_order
    return cancel_order.__wrapped__(request=None, order_id=order_id, user=db.get(User, "u1"), db=db)


def test_m3_cancel_loses_to_a_delivery_committed_in_between(db, Session, monkeypatch):
    o = _order(db, "c-cxl")
    real = order_payload.conditional_order_update

    def racing(dbs, order, values, *extra):
        _set(Session, order.id, delivered=True, delivered_at=datetime.now(timezone.utc))
        return real(dbs, order, values, *extra)

    monkeypatch.setattr(order_payload, "conditional_order_update", racing)
    with pytest.raises(HTTPException) as e:
        _cancel(db, o.id)
    assert e.value.status_code == 409
    assert _read(Session, o.id).status == "PENDING"


def test_m3_cancel_loses_to_a_fill_committed_in_between(db, Session, monkeypatch):
    o = _order(db, "c-cxl-fill")
    real = order_payload.conditional_order_update

    def racing(dbs, order, values, *extra):
        _set(Session, order.id, status="FILLED")
        return real(dbs, order, values, *extra)

    monkeypatch.setattr(order_payload, "conditional_order_update", racing)
    with pytest.raises(HTTPException) as e:
        _cancel(db, o.id)
    assert e.value.status_code == 409
    assert _read(Session, o.id).status == "FILLED"


def test_m3_plain_cancel_still_works(db, Session):
    o = _order(db, "c-cxl-ok")
    out = _cancel(db, o.id)
    assert out.status == "CANCELLED"
    assert _read(Session, o.id).status == "CANCELLED"


def _stub_gateway(monkeypatch, calls, response=None):
    async def post(path, body, timeout=None):
        calls.append(path)
        return dict(response or {"ok": True, "retcode": "MT_RET_REQUEST_DONE", "deal": 1,
                                 "order": 2, "position": 2, "price": 2000.0})

    monkeypatch.setattr(gateway_client, "_post", post)
    monkeypatch.setattr(gateway_client, "_main_loop", None)


def test_m3_gateway_not_called_when_cancel_won_before_execution(db, Session, monkeypatch):
    """/orders/close 等没在落库时标「已下发」的路径：撤单先提交，执行方就不能再发网关。"""
    calls = []
    _stub_gateway(monkeypatch, calls)
    o = _order(db, "c-gw-cxl", login=GW_LOGIN, action="CLOSE", ticket=555)
    _set(Session, o.id, status="CANCELLED", message="用户已撤销 / Cancelled by user")

    payload = gx.try_gateway_execute(db, o)

    assert calls == []
    assert payload is not None and payload["data"]["status"] == "CANCELLED"
    row = _read(Session, o.id)
    assert row.status == "CANCELLED" and not row.delivered


def test_m3_cancel_after_gateway_claim_is_409(db, Session, monkeypatch):
    """执行方先标好「已下发」，撤单就只能 409。"""
    o = _order(db, "c-gw-claimed", login=GW_LOGIN, action="CLOSE", ticket=556)
    other = Session()
    try:
        o2 = other.get(Order, o.id)
        assert order_payload.conditional_order_update(
            other, o2, {"delivered": True, "delivered_at": datetime.now(timezone.utc)})
        other.commit()
    finally:
        other.close()
    with pytest.raises(HTTPException) as e:
        _cancel(db, o.id)
    assert e.value.status_code == 409


# ─────────────────────────── L1 一键平仓串行 / close-all serialisation ───────────────────────────

def test_l1_lock_helper_is_noop_on_sqlite(db):
    close_all.lock_user_closes(db, "u1")  # 不抛、不发 SQL 锁 / no error on SQLite


def test_l1_single_close_refused_while_close_all_child_in_flight(db, Session, monkeypatch):
    from app.core import rate_limit
    import app.routers.orders as orders

    monkeypatch.setattr(rate_limit.limiter, "enabled", False)
    monkeypatch.setattr(orders, "_try_gateway_execute", lambda _db, _o, **_kw: None)
    _batch, created, _ = close_all.queue(
        db, "u1", "co_l1", GW_LOGIN,
        [{"ticket": 777, "login": GW_LOGIN, "symbol": "XAUUSD", "side": "BUY"}],
    )
    assert len(created) == 1

    req = orders.ClosePositionRequest(mt5Login=GW_LOGIN, ticket=777, symbol="XAUUSD",
                                      side="BUY", volume=0, clientOrderId="co_single")
    with pytest.raises(HTTPException) as e:
        orders.close_position(request=None, req=req, user=db.get(User, "u1"), db=db)
    assert e.value.status_code == 409
    # 别的仓位不受影响 / another ticket is unaffected
    req2 = orders.ClosePositionRequest(mt5Login=GW_LOGIN, ticket=778, symbol="XAUUSD",
                                       side="BUY", volume=0, clientOrderId="co_single2")
    orders.close_position(request=None, req=req2, user=db.get(User, "u1"), db=db)
    # 子指令有结果之后，单笔平仓放行 / allowed once the child resolved
    _set(Session, created[0].id, status="FAILED")
    req3 = orders.ClosePositionRequest(mt5Login=GW_LOGIN, ticket=777, symbol="XAUUSD",
                                       side="BUY", volume=0, clientOrderId="co_single3")
    orders.close_position(request=None, req=req3, user=db.get(User, "u1"), db=db)


# ─────────────────────────── L2 汇总更正 / summary correction ───────────────────────────

def test_l2_correction_push_when_filled_count_changes(db, Session, monkeypatch):
    sent = []
    monkeypatch.setattr(
        "app.services.push_dispatch.dispatch_event_push",
        lambda user_id, event, title, body: sent.append((event, title, body)),
    )
    batch, created, _ = close_all.queue(
        db, "u1", "co_l2", None,
        [{"ticket": 1, "login": BR_LOGIN, "symbol": "XAUUSD", "side": "BUY"},
         {"ticket": 2, "login": BR_LOGIN, "symbol": "XAUUSD", "side": "BUY"}],
    )
    _set(Session, created[0].id, status="FILLED")
    _set(Session, created[1].id, status="FAILED")
    db.expire_all()
    close_all.push_summary_if_done(db, "u1", batch)
    close_all.push_summary_if_done(db, "u1", batch)  # 不变：不重复 / unchanged: once
    assert len(sent) == 1 and "未全部完成" in sent[0][1]

    _set(Session, created[1].id, status="FILLED")  # 更正 FAILED → FILLED
    db.expire_all()
    close_all.push_summary_if_done(db, "u1", batch)
    close_all.push_summary_if_done(db, "u1", batch)
    assert len(sent) == 2
    event, title, body = sent[1]
    assert "更正" in title and event == "order_filled"
    assert "已平 1 笔" in body and "已平 2 笔" in body


# ─────────────────────────── L3 写回 / write-back ───────────────────────────

def test_l3_cancelled_at_write_back_logs_error_and_records_real_result(db, Session, monkeypatch, caplog):
    o = _order(db, "c-l3", login=GW_LOGIN)

    async def post(path, body, timeout=None):
        # 只有「下发之后」撤单才可能赢（超时规则），这里直接改库模拟
        _set(Session, o.id, status="CANCELLED")
        return {"ok": True, "retcode": "MT_RET_REQUEST_DONE", "deal": 1, "order": 2,
                "position": 2, "price": 2000.0}

    monkeypatch.setattr(gateway_client, "_post", post)
    monkeypatch.setattr(gateway_client, "_main_loop", None)
    with caplog.at_level(logging.ERROR, logger=gx.logger.name):
        gx.try_gateway_execute(db, o)
    assert any("已被撤销" in r.getMessage() for r in caplog.records if r.levelno >= logging.ERROR)
    assert _read(Session, o.id).status == "FILLED"


# ─────────────────────────── schemas ───────────────────────────

@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_schema_volume_rejects_nan_and_inf(bad):
    from app.schemas import ClosePositionRequest, OrderRequest

    with pytest.raises(ValidationError):
        OrderRequest(symbol="XAUUSD", side="BUY", volume=bad, clientOrderId="c1")
    with pytest.raises(ValidationError):
        ClosePositionRequest(clientOrderId="c1", ticket=1, symbol="XAUUSD", side="BUY", volume=bad)
