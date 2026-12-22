"""后端延迟这一批（方案 33、36–40）：先回复再推送、等外部服务时不占数据库连接、同一请求内复用查询、
短缓存、常驻推送线程池。
Backend latency batch (plan items 33, 36-40): reply before pushing, no pooled connection held
during outside waits, same-request reuse, short caches and the resident push pool."""
import asyncio
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool

import app.models  # noqa: F401
from app.core.config import settings
from app.core.database import Base, release_connection
from app.models import (
    Announcement, AnnouncementRead, Candle, Competition, MT5Account, Order, Payment, User, UserNotification,
)
from app.routers import bootstrap, chart, competitions, orders, payments, webhook
from app.services import market_hours, push_dispatch
from app.services.strategy import live


@pytest.fixture()
def pooled(tmp_path):
    """真连接池 + 文件库：可跨线程，能数出借出去的连接。
    A real pool over a file DB: usable across threads, and checked-out connections can be counted."""
    engine = create_engine(f"sqlite:///{(tmp_path / 't.db').as_posix()}", poolclass=QueuePool,
                           pool_size=2, max_overflow=0, connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autocommit=False, autoflush=False)()
    yield SimpleNamespace(db=db, engine=engine, held=engine.pool.checkedout)
    db.close()
    engine.dispose()


def _user(db, **kw):
    u = User(email=kw.pop("email", "lat@t.co"), api_token=kw.pop("api_token", "tok_lat"), **kw)
    db.add(u)
    db.commit()
    return u


def _count_sql(engine):
    seen: list[str] = []
    event.listen(engine, "before_cursor_execute", lambda c, cur, stmt, p, ctx, many: seen.append(stmt))
    return seen


# ---- release_connection ----

def test_release_returns_connection_and_keeps_objects_loaded(pooled):
    u = _user(pooled.db)
    assert u.email == "lat@t.co" and pooled.held() == 1
    seen = _count_sql(pooled.engine)
    release_connection(pooled.db)
    assert pooled.held() == 0
    assert u.email == "lat@t.co" and u in pooled.db and seen == []   # 没过期、没游离 / not expired, not detached
    assert pooled.db.expire_on_commit is True
    u.nickname = "n"
    pooled.db.commit()                                               # 会话照常可写 / still usable
    assert pooled.db.query(User).one().nickname == "n"


def test_release_never_commits_pending_changes_and_never_raises(pooled):
    u = _user(pooled.db)
    u.nickname = "unsaved"
    release_connection(pooled.db)
    pooled.db.rollback()
    assert u.nickname is None

    class Broken:
        new = dirty = deleted = ()
        expire_on_commit = True

        def in_transaction(self):
            return True

        def commit(self):
            raise RuntimeError("gone")

        rollback = commit

    release_connection(Broken())


# ---- 33 收线：评估在回复前，推送在回复后 / evaluate before the reply, push after ----

def _feed(*symbols):
    return chart.FeedRequest(mode="tick", series=[
        {"symbol": s, "interval": "60", "bars": []} for s in symbols])


def test_feed_evaluates_before_reply_and_pushes_after(pooled, monkeypatch):
    log: list = []

    async def ingest(req, db, pushes):
        db.query(User).all()
        log.append("evaluated")
        pushes.append(("u1", {}, "t", "b"))

    async def deliver(pushes):
        log.append(("pushed", len(pushes), pooled.held()))

    monkeypatch.setattr(chart, "_valid_ea_token", lambda t: True)
    monkeypatch.setattr(chart, "_ingest_candles", ingest)
    monkeypatch.setattr(chart.strategy_live, "deliver_pushes", deliver)

    async def main():
        bg = BackgroundTasks()
        assert await chart.feed_candles(_feed(), bg, "x", pooled.db) == {"ok": True}
        assert log == ["evaluated"]
        await bg()
    asyncio.run(main())
    assert log[1] == ("pushed", 1, 0)        # 推送时不占连接 / no connection held while pushing


def test_feed_error_still_delivers_committed_pushes(pooled, monkeypatch):
    sent: list = []

    async def ingest(req, db, pushes):
        pushes.append(("u1", {}, "t", "b"))
        raise RuntimeError("second series failed")

    async def deliver(pushes):
        sent.extend(pushes)

    monkeypatch.setattr(chart, "_valid_ea_token", lambda t: True)
    monkeypatch.setattr(chart, "_ingest_candles", ingest)
    monkeypatch.setattr(chart.strategy_live, "deliver_pushes", deliver)
    bg = BackgroundTasks()
    with pytest.raises(RuntimeError):
        asyncio.run(chart.feed_candles(_feed(), bg, "x", pooled.db))
    assert len(sent) == 1 and not bg.tasks


def test_deliver_pushes_bounded_ordered_and_isolated(monkeypatch):
    running = peak = 0
    order: dict[str, list] = {}

    async def ws(user_id, payload):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0.01)
        running -= 1
        if user_id == "u0":
            raise RuntimeError("closed")

    async def push(user_id, kind, title, body):
        order.setdefault(user_id, []).append(title)

    monkeypatch.setattr(live.manager, "push_to_client", ws)
    monkeypatch.setattr(live, "dispatch_event_push_async", push)
    asyncio.run(live.deliver_pushes(
        [(f"u{i}", {}, f"{n}", "b") for n in range(3) for i in range(8)]))
    assert 1 < peak <= live._PUSH_CONCURRENCY
    assert order == {f"u{i}": ["0", "1", "2"] for i in range(8)}


# ---- 40 常驻推送线程池 / resident push pool ----

def test_send_all_sends_each_once_in_order_on_resident_threads(monkeypatch):
    seen, names = [], set()
    lock = threading.Lock()

    def send(sub, *a):
        with lock:
            seen.append(sub)
            names.add(threading.current_thread().name)
        time.sleep(0.002)
        return (sub % 2 == 0, False)

    monkeypatch.setattr(push_dispatch, "_send_guarded", send)
    for _ in range(3):
        seen.clear()
        out = push_dispatch._send_all(list(range(50)), "", "", {}, {})
        assert sorted(seen) == list(range(50))
        assert out == [(i % 2 == 0, False) for i in range(50)]
    pool_threads = {n for n in names if n.startswith("push-send")}
    assert pool_threads and len(pool_threads) <= push_dispatch._SEND_POOL_WORKERS


def test_send_all_progresses_while_pool_is_full(monkeypatch):
    gate = threading.Event()
    busy = [push_dispatch._send_pool.submit(gate.wait, 10) for _ in range(push_dispatch._SEND_POOL_WORKERS)]
    try:
        monkeypatch.setattr(push_dispatch, "_send_guarded", lambda sub, *a: (True, False))
        t0 = time.monotonic()
        assert push_dispatch._send_all([1, 2, 3], "", "", {}, {}) == [(True, False)] * 3
        assert time.monotonic() - t0 < 5
    finally:
        gate.set()
        for f in busy:
            f.result()


def test_signal_fan_out_runs_both_channels_in_parallel(monkeypatch):
    async def main():
        ws_started, push_started = asyncio.Event(), asyncio.Event()

        async def ws(data):
            ws_started.set()
            await asyncio.wait_for(push_started.wait(), 2)
            raise RuntimeError("ws down")                  # 一路失败不影响另一路 / isolated

        async def push(sig):
            push_started.set()
            await asyncio.wait_for(ws_started.wait(), 2)

        monkeypatch.setattr(webhook, "broadcast_signal_new_realtime", ws)
        monkeypatch.setattr(webhook, "dispatch_push_async", push)
        await webhook._fan_out_new_signal({"id": "s"}, None)
        assert ws_started.is_set() and push_started.is_set()
    asyncio.run(main())


# ---- 36 等外部服务时不占连接 / no connection held during outside waits ----

def test_login_and_resend_release_before_background_work(pooled, monkeypatch):
    from app.core.security import hash_password
    from app.routers import auth
    from app.schemas import AuthRequest
    u = _user(pooled.db, password_hash=hash_password("pw-123456"))
    bg = BackgroundTasks()
    req = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"), headers={})
    out = auth.login.__wrapped__(request=req, req=AuthRequest(email="lat@t.co", password="pw-123456"),
                                 background=bg, db=pooled.db)
    assert out.user.email == "lat@t.co" and len(bg.tasks) == 1 and pooled.held() == 0

    bg = BackgroundTasks()
    auth.resend_verification.__wrapped__(request=req, background=bg, user=u, db=pooled.db)
    assert bg.tasks[0].args[0] == "lat@t.co" and pooled.held() == 0


def test_payment_status_wait_holds_no_connection_and_rereads(pooled, monkeypatch):
    u = _user(pooled.db)
    pooled.db.add(Payment(user_id=u.id, nowpayments_payment_id="p1", plan="pro_monthly", amount_usd=1.0,
                          pay_currency="usdttrc20", pay_amount=1.0, pay_address="a", status="PENDING"))
    pooled.db.commit()
    other = sessionmaker(bind=pooled.engine)

    async def np_status(pid):
        assert pooled.held() == 0
        with other() as s:                     # 等待期间 IPN 先把它置为失败 / the IPN lands meanwhile
            s.query(Payment).update({"status": "FAILED"})
            s.commit()
        return {"payment_status": "waiting"}

    monkeypatch.setattr(payments, "np_status", np_status)
    out = asyncio.run(payments.get_payment_status_local("p1", _user=u, db=pooled.db))
    assert out["status"] == "FAILED"           # 不拿等待前的 PENDING 覆盖 / not judged on the pre-wait value


def test_payment_create_and_currencies_hold_no_connection(pooled, monkeypatch):
    u = _user(pooled.db)
    held: list[int] = []

    async def np_create(**kw):
        held.append(pooled.held())
        return {"payment_id": "p2", "pay_amount": 5, "pay_address": "a"}

    async def np_currencies():
        held.append(pooled.held())
        return ["usdttrc20"]

    monkeypatch.setattr(payments, "np_create", np_create)
    monkeypatch.setattr(payments, "np_currencies", np_currencies)
    monkeypatch.setattr(payments, "_currency_cache", None)
    create = payments.create_payment_order
    while hasattr(create, "__wrapped__"):
        create = create.__wrapped__
    body = payments.CreatePaymentRequest(plan="pro_monthly", pay_currency="usdttrc20")
    out = asyncio.run(create(body=body, request=None, _user=u, db=pooled.db))
    assert out["payment_id"] == "p2" and pooled.db.query(Payment).count() == 1
    assert asyncio.run(payments.get_payment_currencies(_user=u, db=pooled.db)) == {"currencies": ["usdttrc20"]}
    assert held == [0, 0]


def test_place_order_releases_before_gateway_wait_only_on_cache_miss(pooled, monkeypatch):
    u = _user(pooled.db)
    pooled.db.add(MT5Account(user_id=u.id, login="7", server="s", source="bridge", equity=1000.0,
                             online=True, last_heartbeat=datetime.now(timezone.utc)))
    pooled.db.commit()
    held: list[int] = []

    def closed(symbol, login=None):
        held.append(pooled.held())
        return market_hours.MarketStatus(symbol, False, "gateway", None, time.monotonic())

    monkeypatch.setattr(settings, "MARKET_HOURS_GATE", True)
    monkeypatch.setattr(market_hours, "market_status", closed)
    place = orders.place_order
    while hasattr(place, "__wrapped__"):
        place = place.__wrapped__
    from app.schemas import OrderRequest
    req = OrderRequest(clientOrderId="c-lat-1", symbol="XAUUSD", side="BUY", volume=0.01, mt5Login="7")
    market_hours.clear_cache()
    try:
        with pytest.raises(HTTPException):
            place(request=None, req=req, user=u, db=pooled.db)
        market_hours._cache[market_hours.broker_symbol("XAUUSD")] = closed("XAUUSD")
        held.pop()
        with pytest.raises(HTTPException):
            place(request=None, req=req, user=u, db=pooled.db)
    finally:
        market_hours.clear_cache()
    assert held == [0, 1]
    assert pooled.db.query(Order).count() == 0


def test_market_status_holds_no_connection_and_stays_off_loop(pooled, monkeypatch):
    u = _user(pooled.db)
    pooled.db.add(MT5Account(user_id=u.id, login="8", server="s", source="gateway"))
    pooled.db.commit()
    assert u.id
    real, threads = orders._gateway_login_for_status, []

    def lookup(db, uid):
        threads.append(threading.current_thread())
        return real(db, uid)

    async def status(symbol, login=None):
        assert login == 8 and pooled.held() == 0
        return market_hours.MarketStatus(symbol, True, "gateway", None, 0.0)

    monkeypatch.setattr(orders, "_gateway_login_for_status", lookup)
    monkeypatch.setattr(orders.market_hours, "market_status_async", status)
    assert asyncio.run(orders.order_market_status("xauusd", user=u, db=pooled.db))["open"] is True
    assert threads and threads[0] is not threading.main_thread()


# ---- 38 webhook 限流不在事件循环上 / webhook limiter off the loop ----

def test_webhook_gate_runs_off_the_loop(monkeypatch):
    threads = []

    def gate(*a):
        threads.append(threading.current_thread())
        raise HTTPException(status_code=401, detail="no")

    monkeypatch.setattr(webhook, "_signal_gate", gate)
    payload = webhook.TradingViewSignal(secret="x", symbol="XAUUSD", side="BUY")
    for fn in (webhook.tradingview_webhook, webhook.mt5_signal_webhook):
        with pytest.raises(HTTPException):
            asyncio.run(fn(None, payload, BackgroundTasks()))
    assert len(threads) == 2 and threading.main_thread() not in threads


# ---- 39 短缓存 / short caches ----

def test_history_cache_hit_runs_no_query(pooled, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.core.database import get_db
    from app.core.security import create_access_token
    from app.services import deps

    u = _user(pooled.db)
    pooled.db.add(Candle(symbol="XAUUSD", interval="60", t=3600, o=1, h=1, l=1, c=1, v=1))
    pooled.db.commit()
    make = sessionmaker(bind=pooled.engine, autocommit=False, autoflush=False)
    monkeypatch.setattr(deps, "SessionLocal", make)

    def _db():
        s = make()
        try:
            yield s
        finally:
            s.close()

    app_ = FastAPI()
    app_.include_router(chart.router)
    app_.dependency_overrides[get_db] = _db
    path = next(r.path for r in chart.router.routes if r.path.endswith("/chart/history"))
    hdr = {"Authorization": f"Bearer {create_access_token(u.id, u.token_version or 0)}"}
    q = {"symbol": "XAUUSD", "interval": "60", "limit": chart.CHART_HISTORY_FIRST_PAGE}
    with TestClient(app_) as c:
        first = c.get(path, params=q, headers=hdr)
        assert first.status_code == 200 and first.json()["bars"]
        seen = _count_sql(pooled.engine)
        assert c.get(path, params=q, headers=hdr).json() == first.json() and seen == []
        assert c.get(path, params=q).status_code == 401
        # 停用立刻生效，不受缓存影响 / disabling takes effect at once
        u.disabled_at = datetime.now(timezone.utc)
        pooled.db.commit()
        assert c.get(path, params=q, headers=hdr).status_code == 403


def test_competition_list_cached_and_dropped_on_admin_edit(db_session):
    admin = _user(db_session, role="admin")
    now = datetime.now(timezone.utc)
    comp = Competition(name="A", metric="win_rate", enrollment="signup", status="upcoming",
                       starts_at=now + timedelta(days=1), ends_at=now + timedelta(days=2))
    db_session.add(comp)
    db_session.commit()

    def names():
        return [c["name"] for c in competitions.list_competitions.__wrapped__(
            request=None, db=db_session, user=admin)["upcoming"]]

    assert names() == ["A"]
    comp.name = "B"
    db_session.commit()
    assert names() == ["A"]                    # 绕过接口的改动等 TTL / a write outside the API waits for the TTL
    competitions.admin_delete_competition(comp.id, db=db_session, admin=admin)
    assert names() == []


# ---- 37 首屏：同一请求内复用 / first screen: reuse within one request ----

def test_bootstrap_reuses_rows_within_the_request(db_session, monkeypatch):
    u = _user(db_session)
    now = datetime.now(timezone.utc)
    db_session.add_all([
        MT5Account(user_id=u.id, login="1", server="s", balance=1.0),
        MT5Account(user_id=u.id, login="2", server="s", source="gateway",
                   revoked_reason="user_removed", revoked_at=now),
        UserNotification(user_id=u.id, kind="k", text="a"),
        UserNotification(user_id=u.id, kind="k", text="b", read_at=now),
        Order(user_id=u.id, client_order_id="c1", symbol="XAUUSD", side="BUY", volume=0.1, status="FILLED"),
    ])
    db_session.commit()
    uid = u.id
    seen = _count_sql(db_session.get_bind())
    shared = bootstrap._Shared(uid, db_session)
    out, failed = bootstrap._sync_sections(u, db_session, shared)
    ex = bootstrap._extra_sections(u, db_session, shared)
    assert failed == [] and len(ex) == 9

    def hits(text):
        return sum(1 for s in seen if text in " ".join(s.split()).lower())

    assert hits("from mt5_accounts") == 1
    assert hits("from announcement_reads") == 1
    assert hits("from user_notifications") == 1
    assert not [s for s in seen if "count(" in s.lower() and "from orders" in s.lower()]   # 不再数一遍 / no count
    assert [a["login"] for a in out["accounts"]["accounts"]] == ["1"]      # 软删的不出现 / removed stays hidden
    assert [a["login"] for a in ex["/auth/me"]["mt5Accounts"]] == ["1"]
    assert ex["/notifications/feed?limit=20"]["unreadCount"] == 1
    assert ex["/orders"]["total"] == 1


def test_full_pages_still_count_everything(db_session):
    from app.routers import notifications
    u = _user(db_session)
    for i in range(5):
        db_session.add(UserNotification(user_id=u.id, kind="k", text=str(i)))
        db_session.add(Order(user_id=u.id, client_order_id=f"c{i}", symbol="XAUUSD", side="BUY",
                             volume=0.1, status="FILLED"))
    db_session.commit()

    def page(limit, offset):
        out = orders.list_orders(limit=limit, offset=offset, since=None, until=None, login=None,
                                 user=u, db=db_session)
        return len(out["orders"]), out["total"]

    assert [page(3, 0), page(5, 0), page(3, 3), page(3, 9), page(9, 0)] == [(3, 5), (5, 5), (2, 5), (0, 5), (5, 5)]
    for limit in (3, 5, 9):
        assert notifications.notification_feed(limit=limit, db=db_session, current_user=u).unreadCount == 5


def test_popup_ignores_mark_all_read(db_session):
    from app.routers import announcements
    u = _user(db_session)
    a = Announcement(title_zh="t", title_en="t", published=True, popup=True, cover_image_url="/x.png",
                     published_at=datetime.now(timezone.utc))
    db_session.add(a)
    db_session.commit()
    r = AnnouncementRead(announcement_id=a.id, user_id=u.id, source="read_all")
    db_session.add(r)
    db_session.commit()
    assert announcements.get_popup_announcement(db=db_session, user=u).id == a.id
    r.source = "open"
    db_session.commit()
    assert announcements.get_popup_announcement(db=db_session, user=u) is None
