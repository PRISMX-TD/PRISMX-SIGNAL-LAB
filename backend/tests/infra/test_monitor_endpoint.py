"""监控专用只读接口 /api/monitor/system（routers/monitor.py，2026-12-28）。

覆盖 Rex 定的几条：
- 只认 X-Monitor-Key：没配 / 钥匙不对 / 没带 / 只带 JWT（哪怕管理员）一律 404；配两把时两把都能用。
- 鉴权不查数据库、不碰 Redis；数据库坏了、Redis 坏了，接口照样 200，把对应的灯标成 down，不超时、不 500。
- 只返回灯：没有用户数、账号、地址、报错原文。
- 只有 GET，限流 30/分钟。
Monitoring endpoint: key-only auth, survives a broken DB / Redis, lights only, GET only, 30/min.
"""
import hashlib
import threading
import time

import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from app.core.config import settings
from app.core.database import get_db
from app.core.rate_limit import limiter
from app.core.security import create_access_token
from app.models import User
from app.routers import monitor
from app.services import gateway_client, quotes_store, shared_state, system_status

KEY_A = "test-monitor-key-A-0123456789abcdef"
KEY_B = "test-monitor-key-B-fedcba9876543210"


def _sha(k: str) -> str:
    return hashlib.sha256(k.encode()).hexdigest()


TOP_KEYS = {"overall", "components", "gateway", "feedNewestAgoSec", "checkedAt"}
COMPONENT_KEYS = {"backend", "database", "redis", "feed", "signals", "loops"}
GATEWAY_KEYS = {"level", "online", "mt5Connected", "dealerActive"}


class _NoDb:
    """任何人碰数据库就炸 / blows up on any DB use."""

    pool = None

    def connect(self):
        raise RuntimeError("db gone: secret-host.example:5432 password=hunter2")

    def __call__(self, *a, **kw):
        raise RuntimeError("db gone")


@pytest.fixture(autouse=True)
def _env(monkeypatch, tmp_path):
    shared_state.reset_for_tests()
    monkeypatch.setattr(shared_state, "enabled", lambda: False)
    limiter.reset()
    monkeypatch.setattr(settings, "MONITOR_KEY_SHA256S", f"{_sha(KEY_A)}, {_sha(KEY_B).upper()}")

    # 健康的数据库（文件库：collect 在线程池里查库）/ a healthy file-backed DB
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.core.database import Base

    engine = create_engine(f"sqlite:///{tmp_path / 'mon.db'}", connect_args={"check_same_thread": False})
    Base.metadata.create_all(engine)
    monkeypatch.setattr(system_status, "engine", engine)
    monkeypatch.setattr(system_status, "SessionLocal", sessionmaker(bind=engine))
    monkeypatch.setattr(quotes_store, "get_feed_state", lambda: [("XAUUSD", time.time() - 2, False)])
    now = time.time()
    probe = {"at": now - 3, "ok": True, "online": True, "detail": "192.0.2.9 refused", "monitorRunning": True,
             "body": {"ok": True, "mt5Connected": True, "dealerActive": True,
                      "readChannels": 2, "readChannelsConnected": 2}}
    monkeypatch.setattr(gateway_client, "last_probe", lambda: probe)
    yield engine
    limiter.reset()
    shared_state.reset_for_tests()
    engine.dispose()


@pytest.fixture()
def client():
    from app import main as app_main

    def _no_db():
        raise AssertionError("monitor endpoint must not open a DB session")

    app_main.app.dependency_overrides[get_db] = _no_db
    try:
        yield TestClient(app_main.app, raise_server_exceptions=False)
    finally:
        app_main.app.dependency_overrides.pop(get_db, None)


def _get(client, key=KEY_A, **headers):
    h = dict(headers)
    if key is not None:
        h["X-Monitor-Key"] = key
    return client.get("/api/monitor/system", headers=h)


def _assert_shape(body):
    assert set(body) == TOP_KEYS
    assert set(body["components"]) == COMPONENT_KEYS
    assert set(body["gateway"]) == GATEWAY_KEYS
    assert body["checkedAt"].endswith("+00:00")


# ───────────────────────────────────────────── 鉴权 / auth
def test_route_is_get_only_and_rate_limited():
    app = FastAPI()
    app.include_router(monitor.router, prefix="/api")
    routes = [r for r in app.routes if isinstance(r, APIRoute)]
    assert [r.path for r in routes] == ["/api/monitor/system"]
    assert routes[0].methods == {"GET"}
    # 鉴权依赖本身没有任何子依赖（没有 get_db、没有当前用户）/ auth has no sub-dependencies
    deps = routes[0].dependant.dependencies
    assert [d.call for d in deps] == [monitor.require_monitor_key]
    assert deps[0].dependencies == []


def test_no_keys_configured_is_404_even_with_a_key(client, monkeypatch):
    monkeypatch.setattr(settings, "MONITOR_KEY_SHA256S", "")
    assert _get(client).status_code == 404
    monkeypatch.setattr(settings, "MONITOR_KEY_SHA256S", " , not-a-digest ,")
    assert _get(client).status_code == 404


def test_missing_or_wrong_key_is_404(client):
    assert _get(client, key=None).status_code == 404
    assert _get(client, key="nope").status_code == 404
    assert _get(client, key=_sha(KEY_A)).status_code == 404      # 指纹本身不是钥匙 / digest ≠ key


def test_both_keys_work(client):
    for k in (KEY_A, KEY_B):
        r = _get(client, key=k)
        assert r.status_code == 200, k
        _assert_shape(r.json())


def test_one_key_can_be_revoked_alone(client, monkeypatch):
    monkeypatch.setattr(settings, "MONITOR_KEY_SHA256S", _sha(KEY_B))
    assert _get(client, key=KEY_A).status_code == 404
    assert _get(client, key=KEY_B).status_code == 200


def test_jwt_alone_is_not_enough(client, _env):
    from sqlalchemy.orm import sessionmaker

    db = sessionmaker(bind=_env)()
    admin = User(email="boss@x.com", api_token="tok_boss", role="admin", password_hash="x")
    db.add(admin)
    db.commit()
    jwt = {"Authorization": "Bearer " + create_access_token(admin.id, admin.token_version or 0)}
    assert _get(client, key=None, **jwt).status_code == 404
    db.close()


def test_cs_diag_key_is_not_accepted(client, monkeypatch):
    cs_key = "cs-diag-only-key-000000000000000"
    monkeypatch.setattr(settings, "CS_DIAG_KEY_SHA256", _sha(cs_key))
    assert _get(client, key=cs_key).status_code == 404
    assert _get(client, key=None, **{"X-CS-Diag-Key": cs_key}).status_code == 404


def test_write_methods_rejected(client):
    for m in ("post", "put", "patch", "delete"):
        r = getattr(client, m)("/api/monitor/system", headers={"X-Monitor-Key": KEY_A})
        assert r.status_code in (404, 405), m


def test_rate_limit_30_per_minute(client):
    codes = [_get(client).status_code for _ in range(31)]
    assert codes[:30] == [200] * 30
    assert codes[30] == 429


# ───────────────────────────────────────────── 内容 / payload
def test_healthy_payload_is_lights_only(client):
    r = _get(client)
    assert r.status_code == 200
    body = r.json()
    _assert_shape(body)
    assert body["components"]["database"] == "ok"
    assert body["components"]["redis"] == "idle"
    assert body["components"]["feed"] == "ok"
    assert body["gateway"] == {"level": "ok", "online": True, "mt5Connected": True, "dealerActive": True}
    assert isinstance(body["feedNewestAgoSec"], int) and 0 <= body["feedNewestAgoSec"] <= 10
    text = r.text
    for leak in ("192.0.2.9", "users", "bridges", "gatewayAccounts", "error", "detail", "readChannels"):
        assert leak not in text, leak


def test_gateway_down_and_no_feed(client, monkeypatch):
    probe = {"at": time.time() - 2, "ok": False, "online": False, "detail": "不可达", "monitorRunning": True,
             "body": {"ok": False, "error": "timeout"}}
    monkeypatch.setattr(gateway_client, "last_probe", lambda: probe)
    monkeypatch.setattr(quotes_store, "get_feed_state", lambda: [])
    body = _get(client).json()
    assert body["gateway"] == {"level": "down", "online": False, "mt5Connected": None, "dealerActive": None}
    assert body["components"]["feed"] == "idle"
    assert body["feedNewestAgoSec"] is None
    assert body["overall"] == "down"


def test_stale_feed_is_down(client, monkeypatch):
    monkeypatch.setattr(quotes_store, "get_feed_state", lambda: [("XAUUSD", time.time() - 3600, False)])
    body = _get(client).json()
    assert body["components"]["feed"] == "down"
    assert 3590 <= body["feedNewestAgoSec"] <= 3700


# ───────────────────────────────────────────── 部件坏了 / broken components
def test_broken_database_still_200_and_database_down(client, monkeypatch):
    monkeypatch.setattr(system_status, "engine", _NoDb())
    monkeypatch.setattr(system_status, "SessionLocal", _NoDb())
    t0 = time.monotonic()
    r = _get(client)
    elapsed = time.monotonic() - t0
    assert r.status_code == 200
    body = r.json()
    _assert_shape(body)
    assert body["components"]["database"] == "down"
    assert body["overall"] == "down"
    assert "hunter2" not in r.text and "secret-host" not in r.text and "db gone" not in r.text
    assert elapsed < 5


def test_hanging_database_still_200_within_bound(client, monkeypatch):
    release = threading.Event()

    class Hang:
        pool = None

        def connect(self):
            release.wait(60)
            raise RuntimeError("late")

        def __call__(self, *a, **kw):
            release.wait(60)
            raise RuntimeError("late")

    monkeypatch.setattr(system_status, "engine", Hang())
    monkeypatch.setattr(system_status, "SessionLocal", Hang())
    try:
        t0 = time.monotonic()
        r = _get(client)
        elapsed = time.monotonic() - t0
    finally:
        release.set()
    assert r.status_code == 200
    assert r.json()["components"]["database"] == "down"
    assert elapsed < 20, elapsed     # 每个探测最多 5 秒 / every probe is capped at 5 s


class _BrokenRedis:
    """配了 Redis 但它挂了：任何命令都抛连接错误。/ Redis configured but dead."""

    def __getattr__(self, name):
        def boom(*a, **kw):
            raise ConnectionError("Error 111 connecting to redis-host.internal:6379")
        return boom


def test_broken_redis_still_200_and_redis_down(client, monkeypatch):
    monkeypatch.setattr(shared_state, "enabled", lambda: True)
    shared_state.reset_for_tests(client=_BrokenRedis())
    t0 = time.monotonic()
    r = _get(client)
    elapsed = time.monotonic() - t0
    assert r.status_code == 200
    body = r.json()
    _assert_shape(body)
    assert body["components"]["redis"] == "down"
    assert body["components"]["database"] == "ok"
    assert "redis-host" not in r.text and "6379" not in r.text
    assert elapsed < 10


def test_hanging_redis_still_200_within_bound(client, monkeypatch):
    release = threading.Event()

    class HangRedis:
        def __getattr__(self, name):
            def hang(*a, **kw):
                release.wait(60)
                raise ConnectionError("late")
            return hang

    monkeypatch.setattr(shared_state, "enabled", lambda: True)
    shared_state.reset_for_tests(client=HangRedis())
    try:
        t0 = time.monotonic()
        r = _get(client)
        elapsed = time.monotonic() - t0
    finally:
        release.set()
    assert r.status_code == 200
    assert r.json()["components"]["redis"] == "down"
    assert elapsed < 20, elapsed


def test_auth_works_while_db_and_redis_are_both_dead(client, monkeypatch):
    monkeypatch.setattr(system_status, "engine", _NoDb())
    monkeypatch.setattr(system_status, "SessionLocal", _NoDb())
    monkeypatch.setattr(shared_state, "enabled", lambda: True)
    shared_state.reset_for_tests(client=_BrokenRedis())
    assert _get(client, key="wrong").status_code == 404
    r = _get(client, key=KEY_B)
    assert r.status_code == 200
    c = r.json()["components"]
    assert c["database"] == "down" and c["redis"] == "down"
