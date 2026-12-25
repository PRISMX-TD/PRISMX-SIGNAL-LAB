"""CS AI 只读诊断接口（routers/cs_diag.py，2026-12-07）。

覆盖 Rex 定的几条铁律：
- 白名单制：整组只有 GET；没配钥匙 / 钥匙不对 / 只带 JWT（哪怕是管理员）一律 404。
- 只看普通用户：管理员、客服账号当作不存在。
- 不泄露：没有电话、完整邮箱、密码哈希、api_token；工作人员对用户的操作不出现在时间线里。
- broker-check 的四种结论（查不到 / 组未开放 / 被锁定 / 正常）与旧网关、网关不可达。
CS AI read-only diagnostics: GET-only, key-only auth, regular users only, no leaks.
"""
import hashlib
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.core.database import Base, get_db
from app.core.security import create_access_token
from app.models import ActivityEvent, ClosedTrade, MT5Account, Order, User
from app.routers import cs_diag

KEY = "test-cs-diag-key-0123456789abcdef"
HDR = {"X-CS-Diag-Key": KEY, "X-CS-Asker": "ou_tester"}


def _now():
    return datetime.now(timezone.utc).replace(tzinfo=None)


@pytest.fixture()
def db():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False)()
    try:
        yield session
    finally:
        session.close()
        engine.dispose()


@pytest.fixture(autouse=True)
def _key(monkeypatch):
    monkeypatch.setattr(settings, "CS_DIAG_KEY_SHA256", hashlib.sha256(KEY.encode()).hexdigest())
    monkeypatch.setattr(cs_diag, "is_mt5_verify_login_locked", lambda login: False)


@pytest.fixture()
def client(db):
    from app import main as app_main

    app_main.app.dependency_overrides[get_db] = lambda: db
    try:
        yield TestClient(app_main.app)
    finally:
        app_main.app.dependency_overrides.pop(get_db, None)


def _user(db, email, role="user", **kw) -> User:
    u = User(email=email, api_token="tok_" + email, role=role, password_hash="hash_" + email, **kw)
    db.add(u)
    db.commit()
    return u


@pytest.fixture()
def people(db):
    admin = _user(db, "boss@x.com", role="admin")
    staff = _user(db, "cs@x.com", role="support", support_tier="internal")
    cust = _user(db, "someone@example.com", phone="+60123456789", nickname="Rex", plan="PRO",
                 email_verified_at=_now(), bridge_version="2.3.1")
    db.add(MT5Account(user_id=cust.id, login="12345678", server="", source="gateway",
                      mt5_group="real\\MC-A", trade_mode=2, balance=1000.0, equity=990.0,
                      online=True, last_heartbeat=_now()))
    db.add(MT5Account(user_id=staff.id, login="99990000", server="", source="gateway", trade_mode=0))
    db.commit()
    return {"admin": admin, "staff": staff, "cust": cust}


# ─────────────────────────────────────────────────────────────────────────────
# 白名单制与鉴权 / whitelist and auth
# ─────────────────────────────────────────────────────────────────────────────
def test_every_route_is_get_only():
    app = FastAPI()
    app.include_router(cs_diag.router, prefix="/api")
    routes = [r for r in app.routes if isinstance(r, APIRoute)]
    assert routes, "router has no routes"
    for r in routes:
        assert r.methods == {"GET"}, f"{r.path} allows {r.methods}"


def test_disabled_when_no_key_configured(client, people, monkeypatch):
    monkeypatch.setattr(settings, "CS_DIAG_KEY_SHA256", "")
    assert client.get("/api/cs-diag/lookup", params={"q": "someone@example.com"}, headers=HDR).status_code == 404


def test_wrong_or_missing_key_is_404(client, people):
    assert client.get("/api/cs-diag/system").status_code == 404
    bad = {"X-CS-Diag-Key": "nope"}
    assert client.get("/api/cs-diag/lookup", params={"q": "someone@example.com"}, headers=bad).status_code == 404


def test_admin_jwt_alone_is_not_enough(client, people):
    admin = people["admin"]
    jwt = {"Authorization": "Bearer " + create_access_token(admin.id, admin.token_version or 0)}
    r = client.get(f"/api/cs-diag/users/{people['cust'].id}", headers=jwt)
    assert r.status_code == 404


def test_write_methods_rejected(client, people):
    uid = people["cust"].id
    for path in (f"/api/cs-diag/users/{uid}", "/api/cs-diag/accounts/12345678/positions"):
        for m in ("post", "put", "patch", "delete"):
            r = getattr(client, m)(path, headers=HDR)
            assert r.status_code in (404, 405), (m, path, r.status_code)


# ─────────────────────────────────────────────────────────────────────────────
# 查人与可见范围 / lookup and visibility
# ─────────────────────────────────────────────────────────────────────────────
def test_lookup_by_email_login_and_id(client, people):
    cust = people["cust"]
    for q in ("SOMEONE@example.com", "12345678", cust.id):
        r = client.get("/api/cs-diag/lookup", params={"q": q}, headers=HDR)
        assert r.status_code == 200
        res = r.json()["results"]
        assert [x["userId"] for x in res] == [cust.id], q
        assert res[0]["email"] == "so***@example.com"


def test_staff_accounts_are_invisible(client, people):
    for q in ("boss@x.com", "cs@x.com", "99990000", people["admin"].id):
        r = client.get("/api/cs-diag/lookup", params={"q": q}, headers=HDR)
        assert r.json()["results"] == [], q
    assert client.get(f"/api/cs-diag/users/{people['staff'].id}", headers=HDR).status_code == 404
    assert client.get("/api/cs-diag/accounts/99990000", headers=HDR).json()["bindings"] == []


def test_user_detail_never_leaks_secrets(client, people, monkeypatch):
    monkeypatch.setattr(cs_diag.deps, "is_account_online", lambda row: True)
    r = client.get(f"/api/cs-diag/users/{people['cust'].id}", headers=HDR)
    assert r.status_code == 200
    body = r.json()
    text = json.dumps(body)
    for secret in ("someone@example.com", "+60123456789", "123456789", "hash_", "tok_"):
        assert secret not in text, secret
    acc = body["accounts"][0]
    assert acc["login"] == "12345678"
    assert acc["group"] == "real\\MC-A"
    assert acc["type"] == "real" and acc["online"] is True
    assert body["user"]["bridgeVersion"] == "2.3.1"


# ─────────────────────────────────────────────────────────────────────────────
# broker-check / 网关诊断
# ─────────────────────────────────────────────────────────────────────────────
def _gw(monkeypatch, payload):
    async def fake(login, timeout=0):
        return payload

    monkeypatch.setattr(cs_diag.gateway_client, "get_diag_account", fake)
    monkeypatch.setattr(cs_diag.gateway_client, "run_on_main_loop", lambda coro, timeout: _run(coro))


def _run(coro):
    import asyncio

    return asyncio.run(coro)


def test_broker_check_not_whitelisted(client, people, monkeypatch):
    _gw(monkeypatch, {"ok": True, "exists": True, "group": "real\\NEW-B", "allowed": False})
    body = client.get("/api/cs-diag/accounts/55556666/broker-check", headers=HDR).json()
    assert body["existsAtBroker"] is True and body["visibleToGateway"] is True and body["groupWhitelisted"] is False
    assert "白名单" in body["verdict"] and "real\\NEW-B" in body["verdict"]


def test_broker_check_not_found(client, people, monkeypatch):
    _gw(monkeypatch, {"ok": True, "exists": False})
    body = client.get("/api/cs-diag/accounts/55556666/broker-check", headers=HDR).json()
    assert body["visibleToGateway"] is False and body["existsAtBroker"] is None and body["group"] is None
    assert "不等于账号不存在" in body["verdict"] and "Signal Lab 的组" in body["verdict"]


def test_broker_check_locked_and_ok(client, people, monkeypatch):
    _gw(monkeypatch, {"ok": True, "exists": True, "group": "real\\MC-A", "allowed": True})
    body = client.get("/api/cs-diag/accounts/12345678/broker-check", headers=HDR).json()
    assert body["groupWhitelisted"] is True and "主密码" in body["verdict"]
    monkeypatch.setattr(cs_diag, "is_mt5_verify_login_locked", lambda login: True)
    body = client.get("/api/cs-diag/accounts/12345678/broker-check", headers=HDR).json()
    assert body["bindLockedByFailures"] is True and "锁定" in body["verdict"]


def test_broker_check_old_gateway_and_unreachable(client, people, monkeypatch):
    _gw(monkeypatch, {"ok": False, "error": "not_found", "status": 404})
    assert "没升级" in client.get("/api/cs-diag/accounts/12345678/broker-check", headers=HDR).json()["verdict"]
    _gw(monkeypatch, {"ok": False, "error": "request_failed", "status": 0})
    body = client.get("/api/cs-diag/accounts/12345678/broker-check", headers=HDR).json()
    assert body["gatewayReachable"] is False and "连不上" in body["verdict"]


def test_bad_login_format(client, people):
    assert client.get("/api/cs-diag/accounts/abc/broker-check", headers=HDR).status_code == 400


def test_positions_only_for_bound_gateway_accounts(client, people, monkeypatch):
    called = []

    async def fake_pos(login, timeout=0, priority=False):
        called.append(login)
        return [], ""

    monkeypatch.setattr(cs_diag.gateway_client, "get_positions", fake_pos)
    monkeypatch.setattr(cs_diag.gateway_client, "run_on_main_loop", lambda coro, timeout: _run(coro))
    assert client.get("/api/cs-diag/accounts/55556666/positions", headers=HDR).status_code == 404
    assert client.get("/api/cs-diag/accounts/99990000/positions", headers=HDR).status_code == 404  # staff
    assert client.get("/api/cs-diag/accounts/12345678/positions", headers=HDR).status_code == 200
    assert called == [12345678]


# ─────────────────────────────────────────────────────────────────────────────
# 订单、平仓、时间线 / orders, trades, activity
# ─────────────────────────────────────────────────────────────────────────────
def test_orders_trades_and_activity(client, db, people):
    cust = people["cust"]
    db.add(Order(user_id=cust.id, client_order_id="c1", action="open", symbol="XAUUSD", side="buy", volume=0.1,
                 status="failed", message="Market closed", mt5_login="12345678", created_at=_now()))
    db.add(Order(user_id=cust.id, client_order_id="c2", action="open", symbol="EURUSD", side="buy", volume=0.1,
                 status="filled", mt5_login="12345678", created_at=_now() - timedelta(days=40)))
    db.add(ClosedTrade(user_id=cust.id, mt5_login="12345678", symbol="XAUUSD", side="buy",
                       close_volume=0.1, close_price=2000.0, profit=-50.0, reason="sl",
                       position_ticket=1, deal_ticket=2, closed_at=_now()))
    db.add(ActivityEvent(kind="mt5.revoked", actor_type="system", user_id=cust.id, mt5_login="12345678",
                         data=json.dumps({"reason": "password_changed"}), created_at=_now()))
    db.add(ActivityEvent(kind="support.view_customer", actor_type="support", actor_id=people["staff"].id,
                         user_id=cust.id, created_at=_now()))
    db.commit()

    orders = client.get(f"/api/cs-diag/users/{cust.id}/orders", headers=HDR).json()["orders"]
    assert [o["symbol"] for o in orders] == ["XAUUSD"]  # 40 天前那笔不在默认 7 天里
    assert orders[0]["message"] == "Market closed"

    trades = client.get(f"/api/cs-diag/users/{cust.id}/trades", headers=HDR).json()["trades"]
    assert trades[0]["reason"] == "sl" and trades[0]["profit"] == -50.0

    events = client.get(f"/api/cs-diag/users/{cust.id}/activity", headers=HDR).json()["events"]
    assert [e["kind"] for e in events] == ["mt5.revoked"]  # 客服的查看记录不出现

    assert client.get(f"/api/cs-diag/users/{cust.id}/orders", params={"days": 999}, headers=HDR).status_code == 422


def test_every_call_is_audited(client, people, caplog):
    import logging

    with caplog.at_level(logging.INFO, logger="prismx.cs_diag"):
        client.get("/api/cs-diag/lookup", params={"q": "someone@example.com"}, headers=HDR)
    lines = [r.getMessage() for r in caplog.records if r.name == "prismx.cs_diag"]
    assert any('"asker": "ou_tester"' in m and '"endpoint": "lookup"' in m for m in lines)
    assert not any("someone@example.com" in m for m in lines)  # 查询词（邮箱）不进日志


# ─────────────────────────────────────────────────────────────────────────────
# 改密码时间（BigInteger，券商服务器时间 epoch）/ pass_change_at regression
# 2026-12-25：pass_change_at 是整数，_iso 把它当 datetime 取 .tzinfo → 账号详情与用户详情 500。
# ─────────────────────────────────────────────────────────────────────────────
def _server_epoch(*args):
    """券商服务器时钟读数 → pass_change_at 里存的整数 / broker wall clock → stored epoch."""
    return int(datetime(*args, tzinfo=timezone.utc).timestamp())


def test_password_changed_epoch_does_not_500(client, db, people):
    acc = db.query(MT5Account).filter(MT5Account.login == "12345678").one()
    acc.pass_change_at = _server_epoch(2026, 12, 20, 10, 0)  # 冬令时 GMT+2 → UTC 08:00
    acc.server_utc_offset = 10800  # 夏天学到的陈旧快照，不应被采用 / stale summer snapshot, ignored
    db.commit()
    for url in ("/api/cs-diag/accounts/12345678", f"/api/cs-diag/users/{people['cust'].id}"):
        r = client.get(url, headers=HDR)
        assert r.status_code == 200, (url, r.text)
        body = r.json()
        a = body["bindings"][0]["account"] if "bindings" in body else body["accounts"][0]
        assert a["passwordChangedAt"] == "2026-12-20T08:00:00+00:00"
        assert a["passwordChangedServerTime"] == "2026-12-20T10:00:00"


@pytest.mark.parametrize("wall, utc", [
    ((2026, 7, 1, 12, 0), "2026-07-01T09:00:00+00:00"),   # 夏令时 GMT+3
    ((2026, 1, 15, 12, 0), "2026-01-15T10:00:00+00:00"),  # 冬令时 GMT+2
    ((2026, 3, 9, 12, 0), "2026-03-09T09:00:00+00:00"),   # 美国 3/8 已切夏令时（欧洲还没切）
    ((2026, 11, 2, 12, 0), "2026-11-02T10:00:00+00:00"),  # 美国 11/1 已切回冬令时
])
def test_broker_epoch_follows_us_dst(wall, utc):
    assert cs_diag._broker_epoch_to_utc(_server_epoch(*wall)).isoformat() == utc


def test_password_changed_zero_means_not_provided(client, db, people):
    acc = db.query(MT5Account).filter(MT5Account.login == "12345678").one()
    acc.pass_change_at = 0
    db.commit()
    a = client.get("/api/cs-diag/accounts/12345678", headers=HDR).json()["bindings"][0]["account"]
    assert a["passwordChangedAt"] is None and a["passwordChangedServerTime"] is None


def test_iso_tolerates_non_datetime():
    assert cs_diag._iso(0) == "1970-01-01T00:00:00+00:00"
    assert cs_diag._iso("garbage") is None


# 2026-12-25：直连账号 online 列永远 False；CS AI 要按 is_account_online（网关可达 + 未撤销）判
def test_gateway_online_follows_gateway_not_column(client, db, people, monkeypatch):
    from app.services import gateway_client

    acc = db.query(MT5Account).filter(MT5Account.login == "12345678").one()
    acc.online = False
    db.commit()

    def view():
        r = client.get("/api/cs-diag/accounts/12345678", headers=HDR)
        assert r.status_code == 200, r.text
        return r.json()["bindings"][0]["account"]

    def lookup_online():
        r = client.get("/api/cs-diag/lookup", params={"q": "12345678"}, headers=HDR)
        return r.json()["results"][0]["accounts"][0]["online"]

    monkeypatch.setattr(gateway_client, "is_gateway_online", lambda: True)
    assert view()["online"] is True and lookup_online() is True
    acc.revoked_at, acc.revoked_reason = _now(), "password_changed"
    db.commit()
    assert view()["online"] is False and lookup_online() is False
    acc.revoked_at = acc.revoked_reason = None
    db.commit()
    monkeypatch.setattr(gateway_client, "is_gateway_online", lambda: False)
    assert view()["online"] is False
