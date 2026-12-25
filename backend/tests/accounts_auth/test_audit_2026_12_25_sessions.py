"""审计 2026-12-25：退出登录真的作废、续期有尽头、发信总闸、抢注账号重置密码。
Audit 2026-12-25: logout revokes, renewal ends, mail budget, resetting a pre-registered account."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import jwt
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core import session_revocation
from app.core.config import settings
from app.core.database import Base, get_db
from app.core.security import create_access_token, decode_token_payload, hash_password
from app.models import User, UserIp
from app.routers import account, auth
from app.schemas import ResetPasswordRequest
from app.services import mail_budget
from app.services.password_reset import issue_token


NOW = datetime(2026, 12, 1)


def _user(db, email="s@t.co", **kw):
    kw.setdefault("email_verified_at", datetime.now(timezone.utc))
    u = User(email=email, password_hash=hash_password("pw-123456"), api_token="t_" + email, **kw)
    db.add(u)
    db.commit()
    return u


@pytest.fixture()
def db_session():
    """接口在别的线程里跑，内存库要全程共用一条连接。
    Endpoints run on other threads, so the in-memory database needs one shared connection."""
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine, autoflush=False)()
    yield session
    session.close()
    engine.dispose()


@pytest.fixture()
def http(db_session, monkeypatch):
    app = FastAPI()
    app.state.limiter = auth.limiter
    app.include_router(auth.router, prefix="/api")
    app.include_router(account.router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: db_session
    monkeypatch.setattr(auth.limiter, "enabled", False)
    return TestClient(app)


def _me(http, token):
    return http.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})


def test_logout_revokes_this_session_only(http, db_session):
    u = _user(db_session)
    here, other = create_access_token(u.id, u.token_version or 0), create_access_token(u.id, u.token_version or 0)
    renewed = create_access_token(u.id, u.token_version or 0, renew_from=decode_token_payload(here))
    assert _me(http, here).status_code == 200
    r = http.post("/api/auth/logout", headers={"Authorization": f"Bearer {here}"})
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert _me(http, here).status_code == 401
    assert _me(http, renewed).status_code == 401           # 续期出来的同一会话也作废 / its renewals too
    assert _me(http, other).status_code == 200


def test_tokens_from_before_session_ids_can_be_signed_out(http, db_session):
    u = _user(db_session)
    old = jwt.encode({"sub": u.id, "tv": u.token_version or 0,
                      "exp": datetime.now(timezone.utc) + timedelta(days=29)},
                     settings.JWT_SECRET, algorithm=settings.JWT_ALGORITHM)
    assert _me(http, old).status_code == 200
    http.post("/api/auth/logout", headers={"Authorization": f"Bearer {old}"})
    assert _me(http, old).status_code == 401


@pytest.mark.parametrize("age_days, renewed", [(20, True), (settings.SESSION_MAX_DAYS + 1, False)])
def test_renewal_stops_after_the_maximum_session_age(http, db_session, age_days, renewed):
    from app.services.deps import REFRESHED_TOKEN_HEADER
    u = _user(db_session)
    now = datetime.now(timezone.utc)
    tok = jwt.encode({"sub": u.id, "tv": u.token_version or 0, "sid": "sess", "exp": now + timedelta(hours=1),
                      "lat": int((now - timedelta(days=age_days)).timestamp())},
                     settings.JWT_SECRET, algorithm=settings.JWT_ALGORITHM)
    r = _me(http, tok)
    assert r.status_code == 200
    fresh = r.headers.get(REFRESHED_TOKEN_HEADER)
    assert bool(fresh) is renewed
    if fresh:
        assert decode_token_payload(fresh)["sid"] == "sess"


def test_unreadable_revocation_list_keeps_the_last_one(monkeypatch):
    from app.services import shared_state
    session_revocation.reset_for_tests()
    session_revocation.revoke("k1")

    def boom(*_a):
        raise RuntimeError("redis down")

    monkeypatch.setattr(shared_state, "set_members", boom)
    assert session_revocation.is_revoked("k1") and not session_revocation.is_revoked("k2")


def test_mail_budget_caps_each_kind_separately(monkeypatch):
    monkeypatch.setitem(mail_budget.CAPS, mail_budget.VERIFY, (3, 3600))
    assert [mail_budget.take(mail_budget.VERIFY) for _ in range(4)] == [True, True, True, False]
    assert mail_budget.exhausted(mail_budget.VERIFY)
    assert mail_budget.take(mail_budget.ALERT)


@pytest.mark.parametrize("verified, known_ip, kept", [(False, False, False), (False, True, True), (True, False, True)])
def test_reset_drops_what_a_stranger_filled_in(db_session, verified, known_ip, kept):
    u = _user(db_session, "victim@t.co", phone="+60123456789", plan_note="x",
              email_verified_at=datetime.now(timezone.utc) if verified else None)
    if known_ip:
        db_session.add(UserIp(user_id=u.id, ip="8.8.8.8", first_seen_at=NOW, last_seen_at=NOW))
    raw = issue_token(db_session, u)
    db_session.commit()
    auth.reset_password.__wrapped__(
        request=SimpleNamespace(client=SimpleNamespace(host="8.8.8.8"), headers={}),
        req=ResetPasswordRequest(token=raw, password="a-brand-new-password"), db=db_session)
    db_session.refresh(u)
    assert (u.phone == "+60123456789") is kept
    assert u.email_verified_at is not None
