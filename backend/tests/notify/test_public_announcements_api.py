"""公开公告详情（2026-12-07）：公告链接转发给未登录的人也能直接打开。
已发布的能读、草稿与不存在是同一个 404；不带任何用户、不写已读。
Public announcement detail: published ones are readable without login, drafts and unknown
ids get the same 404, and nothing per-user (read state) is written."""
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.models import Announcement, AnnouncementRead
from app.routers import announcements
from app.services.deps import get_db

NOT_FOUND = {"detail": "公告不存在 / announcement not found"}


def _ann(db, published=True, **kw):
    a = Announcement(title_zh="11月收益率月榜", title_en="November board", summary_zh="摘要",
                     blocks="[]", published=published,
                     published_at=datetime(2026, 12, 1, tzinfo=timezone.utc) if published else None, **kw)
    db.add(a)
    db.commit()
    return a


def _client(db):
    db.connection()
    app = FastAPI()
    app.state.limiter = announcements.limiter
    app.include_router(announcements.public_router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: db
    return TestClient(app, raise_server_exceptions=False)


def test_published_readable_without_authorization(db_session):
    a = _ann(db_session)
    res = _client(db_session).get(f"/api/public/announcements/{a.id}")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["id"] == a.id and body["titleZh"] == "11月收益率月榜"
    # 没有用户就不该落已读行 / no user, so no read row
    assert db_session.query(AnnouncementRead).count() == 0


def test_draft_and_unknown_are_the_same_404(db_session):
    draft = _ann(db_session, published=False)
    client = _client(db_session)
    for ann_id in (draft.id, "00000000-0000-4000-8000-000000000000"):
        res = client.get(f"/api/public/announcements/{ann_id}")
        assert res.status_code == 404
        assert res.json() == NOT_FOUND
