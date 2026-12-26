"""各品种下单情况：口径、后缀合并、失败归类、权限。/ Per-symbol command outcomes."""
from datetime import datetime, timedelta

from app.models import Order, User
from app.routers.admin.common import router
from app.services import order_results
from app.services.deps import require_admin

NOW = datetime(2026, 12, 26, 12)


def _orders(db, rows):
    u = User(email="u@t.co", password_hash="x", api_token="t")
    db.add(u)
    db.flush()
    for i, (symbol, status, message, days_ago) in enumerate(rows):
        db.add(Order(user_id=u.id, client_order_id=str(i), symbol=symbol, side="BUY", volume=0.01,
                     status=status, message=message, created_at=NOW - timedelta(days=days_ago)))
    db.commit()


def test_counts_merge_suffixes_and_skip_old_and_unfinished(db_session):
    _orders(db_session, [
        ("XAUUSD.s", "FILLED", None, 1), ("XAUUSD.p", "PLACED", None, 2), ("XAUUSD", "REJECTED", "MT_RET_REQUEST_NO_MONEY: x", 1),
        ("XAUUSD.s", "PENDING", None, 0), ("XAUUSD.s", "CANCELLED", "用户已撤销", 1),
        ("BTCUSDT", "REJECTED", "[MT_RET_ERR_NOTFOUND: ]该账号所在组(g)没有开通 BTCUSD,无法下单", 1),
        ("BTCUSD.s", "FAILED", "MT_RET_REQUEST_PLACED_UNCONFIRMED: 等待成交回执超时", 1),
        ("EURUSD.s", "REJECTED", "old", 8), ("EURUSD.s", "FILLED", None, 3),
    ])
    d = order_results.collect(db_session, NOW)
    assert (d["days"], d["ok"], d["failed"]) == (7, 3, 3)
    assert [(r["symbol"], r["ok"], r["failed"]) for r in d["symbols"]] == [
        ("BTCUSD", 0, 2), ("XAUUSD", 2, 1), ("EURUSD", 1, 0)]
    assert {r["key"] for r in d["symbols"][0]["reasons"]} == {"SYMBOL_UNAVAILABLE", "PLACED_UNCONFIRMED"}


def test_same_reason_with_different_prices_is_one_line(db_session):
    _orders(db_session, [("XAUUSD.s", "REJECTED", f"MT_RET_REQUEST_INVALID_STOPS: 止损离当前价太近({p})", 1) for p in range(4)])
    assert order_results.collect(db_session, NOW)["symbols"][0]["reasons"] == [{"key": "INVALID_STOPS", "count": 4}]


def test_reason_keys():
    for text, key in {
        "MT_RET_OK: 取价失败,无法下单()": "NO_PRICE", "该品种休市中，预计 12-28 开盘 / Market closed": "MARKET_CLOSED",
        "你的账户类型没有开通 BTCUSD，本次指令未发出。": "SYMBOL_UNAVAILABLE", "交易网关暂时连不上，本次指令未发出": "GATEWAY_DOWN",
        "账号不存在或无法读取": "ACCOUNT_UNREADABLE", "MT_RET_OK": "OTHER", "": "OTHER", None: "OTHER",
    }.items():
        assert order_results.reason_key(text) == key, text


def test_endpoint_is_admin_only():
    route = next(r for r in router.routes if r.path.endswith("/order-results"))
    assert require_admin in {d.call for d in route.dependant.dependencies}
