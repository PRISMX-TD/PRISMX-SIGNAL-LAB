"""策略列表带上每人策略数上限（maxStrategies），前端一打开策略页就能显示「已建 / 上限」。

The strategy list carries the per-user cap (maxStrategies), so the strategies page
can show "count / cap" up front instead of learning it from a refused create.
"""
from app.models import User
from app.routers import strategies as r


def _user(db, uid="cap-user"):
    u = User(id=uid, email=f"{uid}@t.local", api_token=f"tok-{uid}", plan="PRO")
    db.add(u)
    db.commit()
    return u


def test_list_carries_default_cap(db_session):
    out = r.list_strategies(db=db_session, user=_user(db_session))
    assert out["strategies"] == []
    assert out["maxStrategies"] == 3


def test_list_follows_admin_setting(db_session, monkeypatch):
    monkeypatch.setattr(r, "get_strategy_settings", lambda db: {"max_strategies_per_user": 7, "pro_only": True})
    out = r.list_strategies(db=db_session, user=_user(db_session))
    assert out["maxStrategies"] == 7
