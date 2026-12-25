"""客服台「标记已发放」：转盘奖品只能标一次，标过的再点 400，别人的记录 404。
Support desk "mark delivered": a wheel prize can be marked once; a second click is 400, someone
else's draw is 404."""
import json

from app.models import AdminAuditLog, LuckyDraw, UserNotification

from tests.support_uploads.test_support_desk import (  # noqa: F401  fixtures
    _assign, _auth, _quiet, client, db, people,
)


def _draw(db, user, status="submitted", rid="d-1"):
    d = LuckyDraw(user_id=user.id, round_id="r-1", ticket_id=f"t-{rid}", prize_id="p-1",
                  prize_snapshot=json.dumps({"name": "20USDT", "kind": "custom", "claimMode": "ticket"}),
                  request_id=rid, fulfillment_status=status)
    db.add(d)
    db.commit()
    return d


def test_staff_marks_delivered_once(client, db, people, monkeypatch):
    import app.services.lucky.claims as cl
    monkeypatch.setattr(cl, "push_handled", lambda *a, **k: None)
    c, staff = people["customer"], people["internal"]
    _assign(db, people["admin"], staff, c)
    d = _draw(db, c)
    h = _auth(staff)

    card = client.get(f"/api/support/users/{c.id}", headers=h).json()
    lucky = [i for i in card["activity"] if i["kind"] == "lucky"]
    assert lucky and lucky[0]["id"] == d.id

    url = f"/api/support/users/{c.id}/lucky/{d.id}/deliver"
    assert client.post(url, json={}, headers=h).status_code == 200
    db.refresh(d)
    assert d.fulfillment_status == "delivered" and d.handled_by == staff.id
    assert db.query(UserNotification).filter(UserNotification.user_id == c.id,
                                             UserNotification.ref_id == d.id).count() == 1
    assert db.query(AdminAuditLog).filter(AdminAuditLog.field == "lucky:deliver").count() == 1
    # 再点一次不会重复发放 / a second click does not deliver twice
    assert client.post(url, json={}, headers=h).status_code == 400


def test_deliver_rejects_other_users_draw(client, db, people):
    c, staff = people["customer"], people["internal"]
    _assign(db, people["admin"], staff, c)
    other = _draw(db, people["outsourced"], rid="d-x")
    r = client.post(f"/api/support/users/{c.id}/lucky/{other.id}/deliver", json={}, headers=_auth(staff))
    assert r.status_code == 404
    db.refresh(other)
    assert other.fulfillment_status == "submitted"
