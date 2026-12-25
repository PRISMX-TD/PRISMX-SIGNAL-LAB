"""PRO 图表指标：搬到后端后结果与原来前端算的一致；不是 PRO 拿不到。
PRO chart indicators: results equal what the frontend used to compute; non-PRO gets nothing."""
import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # noqa: F401
from app.core.database import Base, get_db
from app.models import User
from app.routers import chart_pro
from app.services import deps, pro_indicators as calc, shared_cache

GOLDEN = json.loads((Path(__file__).parent / "pro_indicators_golden.json").read_text(encoding="utf-8"))


def _bars(case) -> calc.Bars:
    return calc.Bars(*([float(v) for v in case[k]] for k in "ohlc"))


@pytest.fixture(params=GOLDEN, ids=lambda c: c["name"])
def case(request):
    return request.param


# ---------------------------------------------------------------- 与原前端对拍 / golden

def test_decimals(case):
    assert pow(10, -calc.price_decimals(_bars(case))) == case["point"]


def test_ma_candle_matches(case):
    want = [(i, s) for i, s in enumerate(case["sig"]) if s is not None]
    assert calc.ma_candle_signals(_bars(case), *case["ma"]) == want


def test_walls_match(case):
    want = [(w["start"], w["top"], w["bottom"], 1 if w["kind"] == "res" else -1) for w in case["walls"]]
    assert want and calc.wall_zones(_bars(case)) == want


def test_shenlong_matches(case):
    r, want = calc.shenlong(_bars(case), case["sl"]), case["shenlong"]
    assert r.start == 20
    for col, key in ((r.lo, "lo"), (r.hi, "hi"), (r.sell_line, "slSellLine"), (r.buy_line, "slBuyLine"), (r.belt_hi, "belt")):
        assert want[key][:20] == [None] * 20
        assert col == want[key][20:]
    assert [max(p) for p in zip(r.belt_hi, r.belt_lo)] == want["beltTop"][20:]
    assert [min(p) for p in zip(r.belt_hi, r.belt_lo)] == want["beltBot"][20:]
    assert r.kind == want["chKind"][20:]
    assert r.sig == [(i, s) for i, s in enumerate(want["sig"]) if s is not None]


@pytest.mark.parametrize("n", [2, 25, 40, 61])
def test_shenlong_tail_equals_the_full_run(n):
    """接着算与整段重算一样：前端盘中只发最后一小段。"""
    b = _bars(GOLDEN[0])
    full = calc.shenlong(b, n)
    size, reach = len(b.c), calc.shenlong_reach(n)
    first = size - 1 - 2 * (n // 2)          # 最后一根变动时最早受影响的那根
    ws = first - reach
    seed = (full.belt_hi[first - 1 - 20], full.belt_lo[first - 1 - 20])
    tail = calc.shenlong(calc.Bars(*(col[ws:] for col in b)), n, seed)
    assert tail.start + ws == first
    for name in ("lo", "hi", "sell_line", "buy_line", "belt_hi", "belt_lo"):
        got, want = getattr(tail, name), getattr(full, name)[first - 20:]
        assert len(got) == len(want) and all(math.isclose(x, y, rel_tol=1e-9) for x, y in zip(got, want))
    assert tail.kind == full.kind[first - 20:]
    assert [(i + ws, s) for i, s in tail.sig] == [x for x in full.sig if x[0] >= first]


def test_too_few_bars_give_nothing():
    b = calc.Bars(*([1.0, 2.0, 3.0] for _ in range(4)))
    assert calc.shenlong(b, 25).lo == [] and calc.wall_zones(b) == [] and calc.ma_candle_signals(b, 2, 1) == []


# ---------------------------------------------------------------- 接口 / endpoint

@pytest.fixture()
def api(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autoflush=False)()
    past = datetime.now(timezone.utc) - timedelta(minutes=1)
    users = {
        "pro": User(email="p@t.co", api_token="a", plan="PRO"),
        "free": User(email="f@t.co", api_token="b", plan="FREE"),
        "expired": User(email="e@t.co", api_token="c", plan="PRO", plan_expires_at=past),
    }
    db.add_all(users.values())
    db.commit()
    shared_cache.clear_for_tests()
    chart_pro.user_limiter.reset()
    app = FastAPI()
    app.state.limiter = chart_pro.user_limiter
    app.include_router(chart_pro.router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: db
    who = {}
    c = TestClient(app)

    def call(name, **body):
        who["id"] = users[name].id
        app.dependency_overrides[deps.get_current_user_id_light] = lambda: who["id"]
        base = {k: GOLDEN[0][k] for k in "ohlc"}
        return c.post("/api/chart/pro-indicators", json={**base, "items": [{"type": "kpsq"}], **body})

    call.db, call.users, call.client, call.app = db, users, c, app
    yield call
    shared_cache.clear_for_tests()
    chart_pro.user_limiter.reset()
    db.close()
    engine.dispose()


def test_pro_gets_all_three_in_order(api):
    r = api("pro", items=[{"type": "shenlong", "period": 25}, {"type": "kpsq"}, {"type": "macandle", "period": 20, "delay": 1}])
    assert r.status_code == 200
    sl, kp, hy = r.json()["items"]
    want = GOLDEN[0]["shenlong"]
    assert sl["start"] == 20 and len(sl["lo"]) == len(want["lo"]) - 20
    assert all(abs(a - b) <= 1e-5 for a, b in zip(sl["lo"], want["lo"][20:]))
    assert len(kp["zones"]) == len(GOLDEN[0]["walls"])
    assert hy["sig"] == [[i, s] for i, s in enumerate(GOLDEN[0]["sig"]) if s is not None]


@pytest.mark.parametrize("who", ["free", "expired"])
def test_non_pro_is_refused(api, who):
    r = api(who)
    assert r.status_code == 403 and "items" not in r.json()


def test_login_required(api):
    api.app.dependency_overrides.pop(deps.get_current_user_id_light, None)
    assert api.client.post("/api/chart/pro-indicators", json={}).status_code == 401


def test_upgrade_works_at_once(api):
    assert api("free").status_code == 403
    api.users["free"].plan = "PRO"
    api.db.commit()
    assert api("free").status_code == 200


@pytest.mark.parametrize("bad", [
    {"o": [1.0]},                                               # 长度不一致
    {k: [] for k in "ohlc"},
    {k: [1.0] * (chart_pro.MAX_BARS + 1) for k in "ohlc"},
    {"items": []},
    {"items": [{"type": "rsi"}]},
    {"items": [{"type": "shenlong", "period": 100000}]},
    {"items": [{"type": "macandle", "period": 20, "delay": -1}]},
])
def test_bad_input_is_422(api, bad):
    assert api("pro", **bad).status_code == 422


def test_big_jobs_are_capped(api):
    big = {k: [float(1 + i % 7) for i in range(chart_pro.BIG_BARS + 1)] for k in "ohlc"}
    assert api("pro", **big).status_code == 200
    held = [chart_pro._big_jobs.acquire(blocking=False) for _ in range(2)]
    try:
        assert held == [True, True]
        assert api("pro", **big).status_code == 503
        assert api("pro").status_code == 200       # 小请求不受影响 / small ones still run
    finally:
        for _ in held:
            chart_pro._big_jobs.release()
    assert api("pro", **big).status_code == 200
