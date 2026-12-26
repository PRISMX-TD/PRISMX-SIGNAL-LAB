"""桥接总开关 BRIDGE_ENABLED（2026-12-26 起线上关着）。
关着时：桥接程序的接口全部 503 且不查库、没人领得到令牌；网页共用的账户接口照常。
The bridge master switch (off in production): every bridge-program endpoint answers 503 without a
DB lookup and nobody gets a token, while the account endpoints the web shares keep working."""
import pytest
from fastapi import FastAPI
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import Settings, settings
from app.core.database import Base, get_db
from app.core.security import hash_api_token
from app.models import MT5Account, User
from app.routers import bridge, ea
from app.services.deps import get_current_user, require_verified_email

RAW = "raw-bridge-token-switch-test"
# 网页自己用的，不属于桥接程序 / used by the web app itself, not by the bridge program
WEB_ROUTES = {
    ("GET", "/bridge/version-status"), ("GET", "/bridge/accounts"),
    ("DELETE", "/bridge/accounts/{login}"), ("POST", "/bridge/accounts/suffix"),
}
PROGRAM_ROUTES = sorted(
    (m, r.path) for r in bridge.router.routes if isinstance(r, APIRoute) for m in r.methods
    if (m, r.path) not in WEB_ROUTES
)


@pytest.fixture
def db_session():
    """接口在别的线程里跑，内存库要全程共用一条连接。
    Endpoints run on other threads, so the in-memory database needs one shared connection."""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False)()
    yield session
    session.close()
    engine.dispose()


@pytest.fixture
def client(db_session, monkeypatch):
    user = User(email="sw@t.co", password_hash="x", plan="PRO", api_token=hash_api_token(RAW))
    db_session.add(user)
    db_session.commit()
    db_session.add(MT5Account(user_id=user.id, login="705001", server="Shadow-Live", source="bridge"))
    db_session.commit()
    app = FastAPI()
    app.include_router(bridge.router)
    app.include_router(ea.router)
    app.dependency_overrides[get_db] = lambda: db_session
    app.dependency_overrides[get_current_user] = lambda: user
    app.dependency_overrides[require_verified_email] = lambda: user
    monkeypatch.setattr(settings, "BRIDGE_ENABLED", False)
    return TestClient(app)


def test_the_switch_is_off_by_default():
    assert Settings.model_fields["BRIDGE_ENABLED"].default is False


def test_the_program_routes_are_the_five_known_ones():
    # 新加桥接接口时这里会红：确认它也受开关管 / a new bridge route must be covered by the switch too
    assert [p for _, p in PROGRAM_ROUTES] == [
        "/bridge/poll", "/bridge/positions", "/bridge/quotes", "/bridge/result", "/bridge/trade-history"]


@pytest.mark.parametrize("method,path", PROGRAM_ROUTES)
@pytest.mark.parametrize("token", [RAW, "made-up", None])
def test_program_routes_are_closed_without_a_db_lookup(client, monkeypatch, method, path, token):
    def _no_lookup(*a, **k):
        raise AssertionError("token lookup while the bridge is off")
    monkeypatch.setattr(bridge, "_authenticate_cached", _no_lookup)
    res = client.request(method, path, json={}, headers={"X-API-Token": token} if token else {})
    assert res.status_code == 503
    assert "桥接暂停使用" in res.json()["detail"]
    assert res.headers["retry-after"] == "300"


def test_nobody_gets_a_token_even_with_bridge_history(client, db_session):
    before = db_session.query(User).filter_by(email="sw@t.co").one().api_token
    assert client.post("/ea/token/reset").status_code == 403
    db_session.expire_all()
    assert db_session.query(User).filter_by(email="sw@t.co").one().api_token == before


def test_shared_account_endpoints_keep_working(client):
    listed = client.get("/bridge/accounts")
    assert listed.status_code == 200
    assert [a["login"] for a in listed.json()["accounts"]] == ["705001"]
    assert client.delete("/bridge/accounts/705001", params={"server": "Shadow-Live"}).status_code == 200
    assert client.get("/bridge/accounts").json()["accounts"] == []


def test_turning_the_switch_back_on_restores_the_bridge(client, monkeypatch):
    monkeypatch.setattr(settings, "BRIDGE_ENABLED", True)
    assert client.post("/bridge/poll", json={}, headers={"X-API-Token": "made-up"}).status_code in (401, 422)
    assert client.post("/bridge/poll", json={"accounts": []}, headers={"X-API-Token": RAW}).status_code == 200
