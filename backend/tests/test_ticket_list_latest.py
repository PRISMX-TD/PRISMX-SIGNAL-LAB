"""工单列表只取每张工单最新一条看得见的回复；计数接口与列表同一口径、同一权限。

Ticket lists read only the newest visible reply per ticket; the count endpoint shares the
list's filters and permissions.
"""
from datetime import datetime, timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.database import Base, get_db
from app.core.security import create_access_token
from app.models import Ticket, TicketReply, User
from app.routers import tickets
from app.services.support_view import mask_email

T0 = datetime(2026, 12, 1, 8, 0)


@pytest.fixture()
def env():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autoflush=False)()
    app = FastAPI()
    app.include_router(tickets.router, prefix="/api")
    app.include_router(tickets.admin_router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: db
    yield db, TestClient(app)
    db.close()
    engine.dispose()


def _user(db, email, role="user", tier=None):
    u = User(email=email, api_token="tok_" + email, role=role, nickname=email.split("@")[0])
    if tier:
        u.support_tier = tier
    db.add(u); db.commit()
    return u


def _h(u):
    return {"Authorization": f"Bearer {create_access_token(u.id)}"}


def _ticket(db, owner, i, replies, **kw):
    t = Ticket(user_id=owner.id, title=f"t{i}", category="technical", updated_at=T0 + timedelta(minutes=i), **kw)
    db.add(t); db.flush()
    for j, (author, body, internal) in enumerate(replies):
        db.add(TicketReply(ticket_id=t.id, author_id=author.id, body=body, internal=internal,
                           author_role=author.role, created_at=T0 + timedelta(minutes=j)))
    db.commit()
    return t


def test_preview_is_the_newest_visible_reply(env):
    db, client = env
    owner, admin = _user(db, "owner@t.co"), _user(db, "boss@t.co", "admin")
    out = _user(db, "out@t.co", "support", "outsourced")
    _ticket(db, owner, 1, [(owner, "q", False), (admin, "a", False), (admin, "note", True)])
    _ticket(db, owner, 2, [(owner, "first", False), (owner, "last", False)])
    _ticket(db, owner, 3, [(admin, "only note", True)])
    _ticket(db, owner, 4, [])

    mine = {t["title"]: t["latestReply"] for t in client.get("/api/tickets", headers=_h(owner)).json()}
    assert mine["t1"]["body"] == "a" and mine["t1"]["authorEmail"] == "" and mine["t1"]["authorName"] is None
    assert mine["t2"]["body"] == "last"
    assert mine["t3"] is None and mine["t4"] is None

    seen = client.get("/api/admin/tickets", headers=_h(admin)).json()
    assert [t["title"] for t in seen] == ["t4", "t3", "t2", "t1"]
    seen = {t["title"]: t["latestReply"] for t in seen}
    assert seen["t1"]["body"] == "note" and seen["t1"]["internal"] is True
    assert seen["t1"]["authorEmail"] == "boss@t.co" and seen["t2"]["authorEmail"] == "owner@t.co"

    masked = {t["title"]: t for t in client.get("/api/admin/tickets", headers=_h(out)).json()}
    assert masked["t2"]["userEmail"] == masked["t2"]["latestReply"]["authorEmail"] == mask_email("owner@t.co")


def test_list_reads_one_reply_per_ticket(env):
    db, client = env
    owner, admin = _user(db, "owner@t.co"), _user(db, "boss@t.co", "admin")
    for i in range(20):
        _ticket(db, owner, i, [(owner, f"r{j}", False) for j in range(8)])
    headers = _h(admin)
    db.expunge_all()
    loaded, queries = [], []

    def on_load(target, _ctx):
        loaded.append(target)

    def on_sql(conn, cursor, statement, *a):
        if "ticket" in statement:
            queries.append(statement)

    event.listen(TicketReply, "load", on_load)
    event.listen(db.get_bind(), "before_cursor_execute", on_sql)
    try:
        rows = client.get("/api/admin/tickets", headers=headers).json()
    finally:
        event.remove(TicketReply, "load", on_load)
        event.remove(db.get_bind(), "before_cursor_execute", on_sql)
    assert len(rows) == 20 and all(r["latestReply"]["body"] == "r7" for r in rows)
    assert len(loaded) == 20 and len(queries) == 2


def test_count_matches_the_list_and_keeps_its_guard(env):
    db, client = env
    owner, admin = _user(db, "owner@t.co"), _user(db, "boss@t.co", "admin")
    agent = _user(db, "agent@t.co", "support", "internal")
    for i in range(7):
        _ticket(db, owner, i, [], status=["open", "in_progress", "closed"][i % 3],
                assignee_id=agent.id if i % 2 else None)
    for who in (admin, agent):
        for qs in ("", "?status=active", "?status=closed", "?assignee=none&status=active",
                   "?assignee=me", "?category=technical", "?category=payment"):
            rows = client.get("/api/admin/tickets" + qs, headers=_h(who)).json()
            assert client.get("/api/admin/tickets/count" + qs, headers=_h(who)).json() == {"count": len(rows)}
    assert client.get("/api/admin/tickets/count", headers=_h(owner)).status_code == 403
    assert client.get("/api/admin/tickets/count").status_code in (401, 403)
