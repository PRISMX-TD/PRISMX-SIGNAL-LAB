"""券商迟迟不回话时：请求 8 秒内答复、后台接着等、结果出来补上（2026-12-26 下单提速）。

用真实的事件循环（另一条线程）跑，网关用替身；库用文件 SQLite，后台收尾才看得到同一份数据。
When the broker is slow: the request answers early, the background keeps waiting, and the outcome
is stored and pushed later. Runs on a real loop in another thread with a stubbed gateway.
"""
import asyncio
import threading
import time

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.models import MT5Account, Order, User
from app.services import gateway_client
from app.services import gateway_execute as gx

LOGIN = "601155"
FILL = {"ok": True, "retcode": "MT_RET_REQUEST_DONE", "deal": 11, "order": 22, "position": 22, "price": 2000.0}
UNCONFIRMED = {"ok": False, "retcode": gx.PLACED_UNCONFIRMED, "message": "等待成交回执超时"}


@pytest.fixture()
def env(tmp_path, monkeypatch):
    import app.core.database as database
    from app.services.connection_manager import manager

    engine = create_engine(f"sqlite:///{tmp_path}/t.db", connect_args={"check_same_thread": False})
    database.Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", Session)

    loop = asyncio.new_event_loop()
    thread = threading.Thread(target=loop.run_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(gateway_client, "_main_loop", loop)

    class E:
        calls: list = []
        pushed: list = []
        delay = 0.0
        answers: list = []
        verdicts: list = []

    e = E()
    e.calls, e.pushed, e.answers, e.verdicts, e.Session = [], [], [], [], Session

    async def post(path, body, timeout=None):
        e.calls.append((path, body.get("clientOrderId")))
        if e.delay:
            await asyncio.sleep(e.delay)
        return dict(e.answers.pop(0) if len(e.answers) > 1 else e.answers[0])

    async def push(user_id, payload):
        if payload.get("type") == "ORDER_UPDATE":
            e.pushed.append(payload)

    async def verdict(login, cid, action, timeout=8.0):
        return e.verdicts.pop(0) if len(e.verdicts) > 1 else (e.verdicts[0] if e.verdicts else None)

    async def no_positions(*a, **k):
        return None

    import app.services.gateway_snapshot as snap
    monkeypatch.setattr(gateway_client, "_post", post)
    monkeypatch.setattr(manager, "push_to_client", push)
    monkeypatch.setattr(gx, "gw_trade_result", verdict)
    monkeypatch.setattr(gx, "VERDICT_DELAYS", (0.05,) * 6)
    monkeypatch.setattr(snap, "push_positions_now", no_positions)
    db = Session()
    db.add(User(id="u1", email="a@t.co", api_token="tok_a"))
    db.add(MT5Account(user_id="u1", login=LOGIN, server="", source="gateway", trade_mode=2))
    db.commit()
    e.db = db
    yield e
    db.close()

    async def drain():
        others = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
        for t in others:
            t.cancel()
        await asyncio.gather(*others, return_exceptions=True)
        await loop.shutdown_default_executor()

    asyncio.run_coroutine_threadsafe(drain(), loop).result(5)
    loop.call_soon_threadsafe(loop.stop)
    thread.join(5)
    loop.close()
    engine.dispose()


def _order(e, action="ORDER", cid="co_slow"):
    o = Order(user_id="u1", mt5_login=LOGIN, action=action, symbol="XAUUSD", side="BUY",
              volume=0.1, status="PENDING", client_order_id=cid, ticket=22 if action == "CLOSE" else None)
    e.db.add(o)
    e.db.commit()
    return o


def _wait(e, oid, status, seconds=5.0):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with e.Session() as s:
            row = s.get(Order, oid)
            if row.status == status:
                return row
        time.sleep(0.02)
    raise AssertionError(f"still {row.status}")


def test_fast_answer_is_returned_directly(env):
    env.answers = [FILL]
    o = _order(env)
    payload = gx.try_gateway_execute(env.db, o, reply_within=2.0)
    assert o.status == "FILLED" and payload["data"]["status"] == "FILLED"
    assert len(env.calls) == 1


def test_slow_fill_answers_pending_then_lands(env):
    """慢单：先回 PENDING（不是失败），成交后自动补上并推送；只向网关发过一次。"""
    env.answers, env.delay = [FILL], 0.6
    o = _order(env)
    t0 = time.monotonic()
    payload = gx.try_gateway_execute(env.db, o, reply_within=0.15)
    assert time.monotonic() - t0 < 0.5
    assert o.status == "PENDING" and payload["data"]["status"] == "PENDING"
    assert gx.user_open_inflight("u1") == 1             # 名额还占着 / the slot is still held
    row = _wait(env, o.id, "FILLED")
    assert row.mt5_position == 22 and row.trade_mode == 2
    time.sleep(0.1)
    assert gx.user_open_inflight("u1") == 0
    assert [p["data"]["status"] for p in env.pushed] == ["FILLED"]
    assert len(env.calls) == 1


def test_slow_order_cannot_be_cancelled_meanwhile(env):
    """转到后台的单已经发出去了：撤销必须被拒。/ Already sent: a cancel is refused."""
    from fastapi import HTTPException

    from app.routers.orders import cancel_order

    env.answers, env.delay = [FILL], 0.5
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=0.05)
    with env.Session() as s, pytest.raises(HTTPException) as err:
        cancel_order.__wrapped__(request=None, order_id=o.id, user=s.get(User, "u1"), db=s)
    assert err.value.status_code == 409
    _wait(env, o.id, "FILLED")


def test_slow_then_transport_timeout_reasks_with_same_id(env):
    env.answers = [{"ok": False, "error": "timeout", "message": "x"}, dict(FILL, replayed=True)]
    env.delay = 0.2
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=0.05)
    _wait(env, o.id, "FILLED")
    assert env.calls == [("/trade/open", "co_slow")] * 2


def test_slow_failure_in_background_is_failed_not_stuck(env, monkeypatch):
    async def boom(path, body, timeout=None):
        await asyncio.sleep(0.2)
        raise RuntimeError("bad json")

    monkeypatch.setattr(gateway_client, "_post", boom)
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=0.05)
    assert _wait(env, o.id, "FAILED").message == gx.EXECUTION_ERROR_MESSAGE
    time.sleep(0.05)
    assert gx.user_open_inflight("u1") == 0


def test_without_reply_within_the_caller_waits(env):
    """一键平仓 / 自动仓管本来就在后台：照旧等到底。/ Background batches still wait it out."""
    env.answers, env.delay = [FILL], 0.3
    o = _order(env, "CLOSE")
    gx.try_gateway_execute(env.db, o)
    assert o.status == "FILLED"


@pytest.mark.parametrize("action", ["ORDER", "CLOSE"])
def test_unknown_is_corrected_to_filled(env, action):
    env.answers = [UNCONFIRMED]
    env.verdicts = [
        {"ok": True, "status": "done", "tradeOk": False, "retcode": gx.PLACED_UNCONFIRMED},
        dict(FILL, status="done", tradeOk=True),
    ]
    o = _order(env, action)
    gx.try_gateway_execute(env.db, o, reply_within=2.0)
    assert o.status == "FAILED"                        # 当场先说结果未知 / unknown at first
    row = _wait(env, o.id, "FILLED")
    assert row.filled_price == 2000.0
    time.sleep(0.05)
    assert env.pushed[-1]["data"]["status"] == "FILLED"


def test_unknown_is_settled_as_not_executed(env):
    env.answers = [UNCONFIRMED]
    env.verdicts = [{"ok": True, "status": "done", "tradeOk": False, "retcode": "MT_RET_REQUEST_REJECT"}]
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=2.0)
    assert _wait(env, o.id, "REJECTED").message == gx.NOT_FILLED_MESSAGE


@pytest.mark.parametrize("verdict", [
    None,
    {"ok": True, "status": "in_progress"},
    {"ok": True, "status": "not_found"},
    {"ok": True, "status": "done", "tradeOk": False, "retcode": "exception"},
    {"ok": True, "status": "done", "tradeOk": False, "retcode": "MT_RET_REQUEST_TIMEOUT"},
])
def test_no_verdict_stays_unknown(env, verdict):
    """没有结论就一直是「结果未知」，绝不猜成「没成交」。/ Never guess "not executed"."""
    env.answers, env.verdicts = [UNCONFIRMED], [verdict]
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=2.0)
    time.sleep(0.6)
    with env.Session() as s:
        assert s.get(Order, o.id).status == "FAILED"


def test_a_plain_rejection_is_not_followed(env, monkeypatch):
    env.answers = [{"ok": False, "retcode": "MT_RET_REQUEST_REJECT", "message": "no money"}]
    started = []
    monkeypatch.setattr(gx, "_submit", lambda coro, what: (coro.close(), started.append(what)))
    o = _order(env)
    gx.try_gateway_execute(env.db, o, reply_within=2.0)
    assert o.status == "REJECTED" and started == []


def test_route_does_not_push_a_pending_frame(env, monkeypatch):
    """还在等的单，路由不推 PENDING：可能反而排在后台那帧成交之后。"""
    import app.routers.orders as orders

    sent = []
    monkeypatch.setattr(orders, "submit_to_main_loop", lambda coro, what: (coro.close(), sent.append(what)))
    o = _order(env)
    orders._push_gateway_payload(o, {"order": {}})
    orders._refresh_pending_after(env.db, o, [LOGIN])
    assert sent == []
    o.status = "FILLED"
    orders._push_gateway_payload(o, {"order": {}})
    assert sent == ["ORDER_UPDATE"]


def test_warm_up_answers_without_login():
    from fastapi.testclient import TestClient

    from app.main import app

    client = TestClient(app)
    for path in ("", "/close", "/modify"):
        r = client.options(f"/api/orders{path}")
        assert (r.status_code, r.content) == (204, b"")
    pre = client.options("/api/orders/close", headers={
        "Origin": "https://www.prismxsignallab.com", "Access-Control-Request-Method": "OPTIONS",
        "Access-Control-Request-Headers": "authorization,content-type"})
    assert pre.status_code == 200 and "POST" in pre.headers["access-control-allow-methods"]
