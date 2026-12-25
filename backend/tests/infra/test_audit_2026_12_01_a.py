"""审计 2026-12-01（A 组）：客服不能操作其他员工账号、终审并发保护、找回密码令牌原子单用、
停用账号不能登录、改密码旧密码错误走登录锁定。

Audit 2026-12-01 (group A): support can't act on other staff accounts, settlement
concurrency guard, atomic single-use reset tokens, disabled accounts can't log in,
wrong old password on change-password feeds the login lockout.
"""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import update

from app.core import rate_limit
from app.core.config import settings
from app.core.security import hash_password
from app.models import Competition, CompetitionParticipant, PasswordResetToken, Ticket, User
from app.routers import auth as auth_mod
from app.routers import support
from app.routers.competitions import admin_patch_participant
from app.schemas import AuthRequest, CompetitionParticipantPatchIn
from app.services import shared_state
from app.services.deps import staff_ctx_for
from app.services.gamification.competitions import settle_competition
from app.services.password_reset import consume_token, issue_token

UTC = timezone.utc
PASSWORD = "correct-horse-1"


@pytest.fixture(autouse=True)
def _clean_state(monkeypatch):
    monkeypatch.setattr(settings, "REDIS_URL", "")
    monkeypatch.setattr(settings, "RATE_LIMIT_STORAGE_URI", "")
    shared_state.reset_for_tests()
    yield
    shared_state.reset_for_tests()


def _user(db, email, role="user", **kw):
    u = User(email=email, api_token="tok_" + email, role=role, **kw)
    db.add(u); db.commit(); return u


class _Req:
    def __init__(self, host="203.0.113.9"):
        self.client = type("C", (), {"host": host})()


class _Bg:
    def __init__(self):
        self.tasks = []

    def add_task(self, fn, *a, **k):
        self.tasks.append(fn)


# ---------- 1. 客服 vs 员工账号 / support vs staff accounts ----------

def test_support_cannot_see_staff_who_filed_a_ticket(db_session):
    agent = _user(db_session, "agent@t.co", role="support", support_tier="internal")
    other_staff = _user(db_session, "peer@t.co", role="support")
    admin = _user(db_session, "boss@t.co", role="admin")
    customer = _user(db_session, "cust@t.co")
    for u in (other_staff, admin, customer):
        db_session.add(Ticket(user_id=u.id, title="help", category="account"))
    db_session.commit()
    ctx = staff_ctx_for(agent)
    for target in (other_staff, admin):
        with pytest.raises(HTTPException) as exc:
            support._visible_user(db_session, ctx, target.id)
        assert exc.value.status_code == 404
    # 普通提交人照常可见；admin 仍能看任何人 / customers still visible; admins see all
    assert support._visible_user(db_session, ctx, customer.id)[0].id == customer.id
    assert support._visible_user(db_session, staff_ctx_for(admin), other_staff.id)[0].id == other_staff.id


# ---------- 2/3. 终审并发 / settlement concurrency ----------

def _ended_comp(db):
    ends = datetime(2026, 9, 1, tzinfo=UTC)
    c = Competition(name="C", metric="return_pct", enrollment="signup", status="ended",
                    track="real", starts_at=ends - timedelta(days=7), ends_at=ends, min_trades=1)
    db.add(c); db.commit(); return c


def test_second_settle_with_stale_object_is_rejected(db_session):
    admin = _user(db_session, "adm@t.co", role="admin")
    comp = _ended_comp(db_session)
    now = comp.ends_at.replace(tzinfo=UTC) + timedelta(hours=25)
    settle_competition(db_session, comp, admin.id, now=now)
    # 模拟并发的另一方：手里那份 comp 还停在 ended（陈旧读）/ stale copy still says "ended"
    stale = Competition(id=comp.id, status="ended", ends_at=comp.ends_at)
    with pytest.raises(HTTPException) as exc:
        settle_competition(db_session, stale, admin.id, now=now)
    assert exc.value.status_code == 400
    assert db_session.get(Competition, comp.id).status == "settled"


def test_disqualify_after_settle_rejected(db_session):
    admin = _user(db_session, "adm2@t.co", role="admin")
    u = _user(db_session, "p@t.co")
    comp = _ended_comp(db_session)
    p = CompetitionParticipant(competition_id=comp.id, user_id=u.id, mt5_login="A")
    db_session.add(p); db_session.commit()
    settle_competition(db_session, comp, admin.id,
                       now=comp.ends_at.replace(tzinfo=UTC) + timedelta(hours=25))
    with pytest.raises(HTTPException) as exc:
        admin_patch_participant(comp.id, p.id, CompetitionParticipantPatchIn(disqualified=True),
                                db=db_session, admin=admin)
    assert exc.value.status_code == 400
    db_session.refresh(p)
    assert not p.disqualified


# ---------- 4. 找回密码令牌原子单用 / atomic single-use reset token ----------

def test_reset_token_single_use_even_when_raced(db_session):
    u = _user(db_session, "r@t.co")
    raw = issue_token(db_session, u); db_session.commit()
    row = db_session.query(PasswordResetToken).one()
    assert row.used_at is None
    # 并发的另一请求已经用掉，但本 session 里的对象还显示未用 / another request won the race
    db_session.execute(update(PasswordResetToken).where(PasswordResetToken.id == row.id)
                       .values(used_at=datetime.now(UTC)),
                       execution_options={"synchronize_session": False})
    assert row.used_at is None
    assert consume_token(db_session, raw) is None


def test_reset_token_consumed_once(db_session):
    u = _user(db_session, "r2@t.co")
    raw = issue_token(db_session, u); db_session.commit()
    assert consume_token(db_session, raw).id == u.id
    db_session.commit()
    assert consume_token(db_session, raw) is None


# ---------- 6. 停用账号不能密码登录 / disabled account login ----------

def test_disabled_user_password_login_403_no_event(db_session):
    _user(db_session, "dis@t.co", password_hash=hash_password(PASSWORD),
          disabled_at=datetime(2026, 11, 1), disabled_reason="spam")
    bg = _Bg()
    with pytest.raises(HTTPException) as exc:
        auth_mod.login.__wrapped__(request=_Req(), req=AuthRequest(email="dis@t.co", password=PASSWORD),
                                   background=bg, db=db_session)
    assert exc.value.status_code == 403 and "spam" in exc.value.detail
    assert bg.tasks == []
    # 密码错时仍是 401，不泄露停用状态 / wrong password still 401
    with pytest.raises(HTTPException) as exc:
        auth_mod.login.__wrapped__(request=_Req(), req=AuthRequest(email="dis@t.co", password="wrong-pass-1"),
                                   background=bg, db=db_session)
    assert exc.value.status_code == 401


# ---------- 7. 改密码旧密码错误走登录锁定 / change-password lockout ----------

def test_change_password_wrong_old_password_locks_out(db_session):
    from app.routers.account import ChangePasswordRequest, change_password
    u = _user(db_session, "cp@t.co", password_hash=hash_password(PASSWORD))
    max_attempts, _ = rate_limit._POLICIES["login"]

    def _call(old):
        return change_password.__wrapped__(
            request=_Req(), body=ChangePasswordRequest(old_password=old, new_password="new-password-9"),
            background=_Bg(), db=db_session, current_user=u)

    codes = []
    for _ in range(max_attempts + 1):
        with pytest.raises(HTTPException) as exc:
            _call("wrong-old-1")
        codes.append(exc.value.status_code)
    assert codes[0] == 403 and codes[-1] == 429
    # 锁定期间连正确的旧密码也拒 / even the right password is refused while locked
    with pytest.raises(HTTPException) as exc:
        _call(PASSWORD)
    assert exc.value.status_code == 429
