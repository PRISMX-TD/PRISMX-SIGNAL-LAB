"""审计 2026-12-25：客服看工单留记录、有上限；分享图要先验证邮箱；撤下级推荐官不会顺带看到他的客户。
Audit 2026-12-25: agents' ticket views are recorded and capped; share uploads need a verified email;
removing a sub-ambassador doesn't open their customers' reports to the parent."""
import pytest

from app.core import rate_limit
from app.models import SupportAction
from app.routers import tickets
from app.services import support_desk
from tests.support_uploads.test_support_desk import _auth, _quiet, client, db, people  # noqa: F401


def _ticket(client, people):  # noqa: F811
    r = client.post("/api/tickets", json={"title": "help", "category": "account", "body": "hi"},
                    headers=_auth(people["customer"]))
    assert r.status_code == 201, r.text
    return r.json()["id"]


def _views(db):  # noqa: F811
    return db.query(SupportAction).filter(SupportAction.kind == support_desk.ACT_TICKET).count()


def test_opening_a_ticket_is_recorded_once_per_hour(client, db, people):  # noqa: F811
    tid = _ticket(client, people)
    for _ in range(3):
        assert client.get(f"/api/admin/tickets/{tid}", headers=_auth(people["internal"])).status_code == 200
    assert _views(db) == 1
    client.get(f"/api/admin/tickets/{tid}", headers=_auth(people["admin"]))
    assert _views(db) == 1                                        # 管理员不记 / admins aren't recorded


def test_deep_paging_is_refused_for_agents_only(client, db, people):  # noqa: F811
    deep = {"offset": tickets.STAFF_LIST_MAX_OFFSET + 1}
    assert client.get("/api/admin/tickets", params=deep, headers=_auth(people["internal"])).status_code == 400
    assert client.get("/api/admin/tickets", params=deep, headers=_auth(people["admin"])).status_code == 200


def test_bulk_ticket_reading_hits_a_limit(client, db, people, monkeypatch):  # noqa: F811
    tid = _ticket(client, people)
    monkeypatch.setattr(rate_limit.limiter, "enabled", True)
    monkeypatch.setattr(tickets, "STAFF_VIEW_RATES", ("3/minute",))
    codes = [client.get(f"/api/admin/tickets/{tid}", headers=_auth(people["internal"])).status_code for _ in range(5)]
    rate_limit.limiter.reset()
    assert codes == [200, 200, 200, 429, 429]


@pytest.mark.parametrize("verified, status", [(False, 403), (True, 503)])
def test_share_upload_needs_a_verified_email(db_session, monkeypatch, verified, status):
    from datetime import datetime

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.models import User
    from app.routers import share
    from app.services import deps
    monkeypatch.setattr(share, "is_private_configured", lambda: False)      # 过了这关才会 503 / 503 = past the gate
    app = FastAPI()
    app.include_router(share.router, prefix="/api")
    app.dependency_overrides[deps.get_current_user] = lambda: User(
        id="u1", email="a@t.co", email_verified_at=datetime(2026, 1, 1) if verified else None)
    r = TestClient(app).post("/api/share/image", files={"file": ("c.png", b"\x89PNG....", "image/png")})
    assert r.status_code == status


def test_removing_a_sub_ambassador_turns_off_the_parents_report_right(db_session, monkeypatch):
    from app.models import AdminAuditLog, AgentNode, User
    from app.routers.invite import tree
    ids = {}
    for name in ("top", "sub"):
        u = User(email=f"{name}@t.co", password_hash="x", api_token=name)
        db_session.add(u)
        db_session.flush()
        ids[name] = u
    db_session.add(AgentNode(user_id=ids["top"].id, parent_user_id=None, can_view_reports=True))
    db_session.flush()
    db_session.add(AgentNode(user_id=ids["sub"].id, parent_user_id=ids["top"].id))
    db_session.commit()
    monkeypatch.setattr(tree, "notify_ws", lambda *a, **k: None)
    tree.agent_demote(db_session, ids["top"], "sub@t.co")
    db_session.expire_all()
    assert db_session.query(AgentNode).filter(AgentNode.user_id == ids["top"].id).one().can_view_reports is False
    row = db_session.query(AdminAuditLog).filter(AdminAuditLog.field == "agent_report_right").one()
    assert (row.old_value, row.new_value) == ("on", "off")
