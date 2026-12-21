"""手动策略（rev 61）：上限按套餐、名字不重复、归档不占名额、标签按仓位存、下单时按 clientOrderId 存后补单号。
Manual strategies (rev 61): plan limits, unique names, archived ones free a slot, tags keyed by position,
order-time tags stored by clientOrderId and resolved once the order has a ticket."""
import pytest
from fastapi import HTTPException

from app.models import ManualStrategyTag, Order, User
from app.routers import manual_strategies as ms

C = ms.COLORS


def _user(db, uid, plan="FREE"):
    u = User(id=uid, email=f"{uid}@t.local", api_token=f"tok-{uid}", plan=plan)
    db.add(u)
    db.commit()
    return u


def _mk(db, u, name, color=C[0], rules=None):
    return ms.create_manual_strategy(ms.StrategyIn(name=name, color=color, rules=rules), user=u, db=db)


def test_free_limit_and_archive_frees_a_slot(db_session):
    u = _user(db_session, "u1")
    a = _mk(db_session, u, "突破回踩")
    _mk(db_session, u, "数据反转")
    with pytest.raises(HTTPException) as e:
        _mk(db_session, u, "亚盘区间")
    assert e.value.status_code == 403 and e.value.detail == "limit_reached"
    ms.update_manual_strategy(a["id"], ms.StrategyPatch(archived=True), user=u, db=db_session)
    _mk(db_session, u, "亚盘区间")
    # 名额满了不能恢复 / cannot unarchive while full
    with pytest.raises(HTTPException):
        ms.update_manual_strategy(a["id"], ms.StrategyPatch(archived=False), user=u, db=db_session)


def test_pro_limit_is_twenty(db_session):
    u = _user(db_session, "u2", plan="PRO")
    for i in range(20):
        _mk(db_session, u, f"s{i}")
    with pytest.raises(HTTPException):
        _mk(db_session, u, "s20")


def test_names_unique_including_archived_and_case(db_session):
    u = _user(db_session, "u3", plan="PRO")
    a = _mk(db_session, u, "Breakout")
    ms.update_manual_strategy(a["id"], ms.StrategyPatch(archived=True), user=u, db=db_session)
    with pytest.raises(HTTPException) as e:
        _mk(db_session, u, "  breakout ")
    assert e.value.status_code == 409


def test_validation(db_session):
    u = _user(db_session, "u4")
    with pytest.raises(HTTPException):
        _mk(db_session, u, "x", color="#8b5cf6")  # 紫色不在可选里 / violet is not offered
    with pytest.raises(HTTPException):
        _mk(db_session, u, "一二三四五六七八九十一二三四五六七")  # 17 字 / 17 chars
    with pytest.raises(HTTPException):
        _mk(db_session, u, "y", rules="x" * 301)


def test_position_tag_set_change_clear(db_session):
    u = _user(db_session, "u5")
    a = _mk(db_session, u, "A")
    b = _mk(db_session, u, "B", color=C[1])
    ms.set_position_tag(ms.TagIn(mt5Login="1001", ticket=555, strategyId=a["id"]), user=u, db=db_session)
    ms.set_position_tag(ms.TagIn(mt5Login="1001", ticket=555, strategyId=b["id"]), user=u, db=db_session)
    out = ms.list_manual_strategies(user=u, db=db_session)
    assert out["tags"] == [{"login": "1001", "ticket": 555, "strategyId": b["id"]}]
    ms.set_position_tag(ms.TagIn(mt5Login="1001", ticket=555, strategyId=None), user=u, db=db_session)
    assert ms.list_manual_strategies(user=u, db=db_session)["tags"] == []


def test_cannot_tag_with_someone_elses_strategy(db_session):
    u = _user(db_session, "u6")
    v = _user(db_session, "u7")
    a = _mk(db_session, u, "A")
    with pytest.raises(HTTPException) as e:
        ms.set_position_tag(ms.TagIn(mt5Login="1", ticket=1, strategyId=a["id"]), user=v, db=db_session)
    assert e.value.status_code == 404


def test_order_tag_resolves_when_ticket_arrives_and_dies_with_failed_order(db_session):
    u = _user(db_session, "u8")
    a = _mk(db_session, u, "A")
    o = Order(user_id=u.id, client_order_id="c1", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="2002", status="PENDING")
    bad = Order(user_id=u.id, client_order_id="c2", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="2002", status="PENDING")
    db_session.add_all([o, bad])
    db_session.commit()
    ms.set_order_tag(ms.OrderTagIn(clientOrderId="c1", strategyId=a["id"]), user=u, db=db_session)
    ms.set_order_tag(ms.OrderTagIn(clientOrderId="c2", strategyId=a["id"]), user=u, db=db_session)
    assert ms.list_manual_strategies(user=u, db=db_session)["tags"] == []
    o.status, o.ticket = "FILLED", 987654321012
    bad.status = "REJECTED"
    db_session.commit()
    out = ms.list_manual_strategies(user=u, db=db_session)
    assert out["tags"] == [{"login": "2002", "ticket": 987654321012, "strategyId": a["id"]}]
    assert db_session.query(ManualStrategyTag).filter_by(client_order_id="c2").count() == 0


def test_delete_removes_tags(db_session):
    u = _user(db_session, "u9")
    a = _mk(db_session, u, "A")
    ms.set_position_tag(ms.TagIn(mt5Login="1", ticket=9, strategyId=a["id"]), user=u, db=db_session)
    r = ms.delete_manual_strategy(a["id"], user=u, db=db_session)
    assert r["untagged"] == 1
    assert db_session.query(ManualStrategyTag).count() == 0


def test_archived_strategy_cannot_tag_new_order(db_session):
    u = _user(db_session, "u10")
    a = _mk(db_session, u, "A")
    ms.update_manual_strategy(a["id"], ms.StrategyPatch(archived=True), user=u, db=db_session)
    with pytest.raises(HTTPException):
        ms.set_order_tag(ms.OrderTagIn(clientOrderId="c9", strategyId=a["id"]), user=u, db=db_session)


def test_list_returns_automated_tickets_so_the_rest_counts_as_manual(db_session):
    u = _user(db_session, "u11")
    other = _user(db_session, "u12")
    db_session.add_all([
        Order(user_id=u.id, client_order_id="s1", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="3003", status="FILLED", ticket=111, source="STRATEGY"),
        Order(user_id=u.id, client_order_id="m1", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="3003", status="FILLED", ticket=222),
        Order(user_id=u.id, client_order_id="s2", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="3003", status="PENDING", source="STRATEGY"),
        Order(user_id=other.id, client_order_id="o1", symbol="XAUUSD", side="BUY", volume=0.1, mt5_login="4004", status="FILLED", ticket=333, source="STRATEGY"),
    ])
    db_session.commit()
    out = ms.list_manual_strategies(user=u, db=db_session)
    assert out["auto"] == [{"login": "3003", "ticket": 111}]
