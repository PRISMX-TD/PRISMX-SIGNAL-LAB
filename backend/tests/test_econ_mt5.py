"""MT5 日历来源（2026-12-10）：行情 EA 把 MT5 终端日历的数值推到 /api/feed/econ，后端当场匹配补公布值。

MT5 calendar source: the feed EA pushes the terminal's calendar values; the backend fills actuals on the spot.
"""
import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from app.models import EconRelease
from app.routers import econ as econ_router
from app.services.econ import fxstreet, loop, matcher, mt5cal, store, tradingview

NOW = datetime(2026, 12, 4, 13, 30, 20)
AT = datetime(2026, 12, 4, 13, 30)


def _epoch(dt: datetime) -> int:
    return int(dt.replace(tzinfo=timezone.utc).timestamp())


def _raw(vid, name, actual, prev, mult=0, country="US", at=AT, revised=None):
    return {"id": vid, "name": name, "country": country, "time": _epoch(at), "actual": actual,
            "forecast": None, "prev": prev, "revised": revised, "mult": mult, "importance": 3}


def _release(rid, values, at=AT, name="Employment report", family="labour", country="USA"):
    return {"release_id": rid, "revision": 1, "country": country, "series_id": "usa-x", "name": name,
            "family": family, "status": "scheduled", "at": at.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "timezone": "America/New_York", "period": "2026-11", "values": values}


NFP = [{"measure": "nonfarm_payrolls_change", "unit": "thousands", "consensus": "90", "previous": "165"},
       {"measure": "unemployment_rate", "unit": "percent", "consensus": "4.1", "previous": "4.1"}]
CLAIMS = [{"measure": "initial_claims", "unit": "count", "consensus": "192000", "previous": "181000"}]


@pytest.fixture
def cache(monkeypatch):
    """shared_cache 换成本地字典，mt5cal 与 store 共用。/ shared_cache backed by a local dict."""
    data: dict = {}
    monkeypatch.setattr(mt5cal.shared_cache, "get_json", lambda k: data.get(k))
    monkeypatch.setattr(mt5cal.shared_cache, "set_json", lambda k, v, ttl: data.__setitem__(k, v))
    return data


@pytest.fixture
def enabled(db_session, monkeypatch, cache):
    monkeypatch.setattr("app.core.config.settings.NARWHAL_API_KEY", "nw-test")
    store.save_settings(db_session, {"enabled": True})
    db_session.commit()
    store._status.clear()
    monkeypatch.setattr(store, "_seed_cache", {})
    monkeypatch.setattr(store, "utcnow", lambda: NOW)
    monkeypatch.setattr(tradingview, "fetch_events", lambda *a, **k: [])
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a, **k: [])
    monkeypatch.setattr(econ_router, "SessionLocal", lambda: _NoClose(db_session))

    async def inline(fn, *args):   # 测试库是按线程的内存 SQLite，别换线程 / per-thread in-memory SQLite
        return fn(*args)
    monkeypatch.setattr(econ_router, "run_in_threadpool", inline)
    loop._last_tv.update(hot=0.0, recent=0.0, old=0.0)
    return db_session


class _NoClose:
    """端点里会 close()，测试里别把共用的会话关掉。/ The endpoint closes its session; keep the shared one."""

    def __init__(self, db):
        self._db = db

    def __getattr__(self, name):
        return getattr(self._db, name)

    def close(self):
        pass


def _values(db, rid):
    return {v["measure"]: v for v in store.values_of(db.get(EconRelease, rid))}


def test_title_comes_from_the_english_event_code_not_the_localised_name():
    raw = {**_raw(1, "国内生产总值季率 q/q", 0.4, 0.4), "code": "gross-domestic-product-qq"}
    assert mt5cal.normalize(raw)[0]["title"] == "gdp qq"
    gdp = {"measure": "gdp_qoq", "unit": "percent", "consensus": "0.4", "previous": "0.4"}
    assert matcher.match("USA", AT, gdp, mt5cal.normalize(raw))[0] == "0.4"
    rate = {**_raw(2, "美联储利率决议", 4.25, 4.0), "code": "fed-interest-rate-decision"}
    pr = {"measure": "policy_rate", "unit": "percent", "consensus": "4.25", "previous": "4"}
    assert matcher.match("USA", AT, pr, mt5cal.normalize(rate))[0] == "4.25"
    assert mt5cal.title_of(_raw(3, "Some Name", 1, 1)) == "Some Name"   # 没有 code 才用 name / name only without code


def test_normalize_adds_scaled_copies_and_drops_unknown_countries():
    ev = mt5cal.normalize(_raw(1, "Initial Jobless Claims", 192, 181, mult=3))
    assert [(e["title"], e["actual"], e["previous"], e["country"]) for e in ev] == [
        ("Initial Jobless Claims", 192.0, 181.0, "USA"),
        ("Initial Jobless Claims", 192000.0, 181000.0, "USA"),
        ("Initial Jobless Claims", 0.192, 0.181, "USA")]
    assert len({e["key"] for e in ev}) == 3                        # 学到的对应关系分得清 / distinct learned keys
    assert len(mt5cal.normalize(_raw(5, "CPI y/y", 3.7, 3.7))) == 1  # 没有倍数就一份 / no multiplier, one copy
    assert mt5cal.normalize(_raw(2, "CPI y/y", 3.7, 3.7, country="EU"))[0]["country"] == "EMU"
    assert mt5cal.normalize(_raw(3, "CPI y/y", 1.0, 1.0, country="BR")) == []
    assert mt5cal.normalize({**_raw(4, "x", 1, 1), "time": "bad"}) == []


def test_pick_scale_prefers_learned_then_nearest_previous():
    ev = mt5cal.normalize(_raw(1, "Initial Jobless Claims", 192, 181, mult=3))
    assert [e["actual"] for e in mt5cal.pick_scale(ev, CLAIMS[0])] == [192000.0]
    assert [e["actual"] for e in mt5cal.pick_scale(ev, {"measure": "initial_claims"})] == [192.0]
    learned = [f"mt|{ev[2]['key']}"]
    assert [e["actual"] for e in mt5cal.pick_scale(ev, CLAIMS[0], learned)] == [0.192]
    other = matcher.make_event("tv", "Initial Jobless Claims", "USA", AT, 192000, 181000)
    assert other in mt5cal.pick_scale(ev + [other], CLAIMS[0])


def test_ingest_returns_only_new_or_changed_actuals_and_prunes_old(cache):
    first = [_raw(1, "Nonfarm Payrolls", -6, 144, mult=3), _raw(2, "Unemployment Rate", None, 4.1)]
    assert [r["id"] for r in mt5cal.ingest(first, NOW)] == [1]
    assert mt5cal.ingest(first, NOW) == []                       # 同样的再推一次 / identical re-push
    assert [r["id"] for r in mt5cal.ingest([_raw(2, "Unemployment Rate", 4.2, 4.1)], NOW)] == [2]
    old = _raw(9, "Old", 1, 1, at=NOW - timedelta(days=10))
    mt5cal.ingest([old], NOW)
    assert set(cache[mt5cal.CACHE_KEY]) == {"1", "2"}
    got = mt5cal.fetch_events(AT - timedelta(minutes=1), AT + timedelta(minutes=1), ["USA"])
    assert sorted(e["title"] for e in got) == ["Nonfarm Payrolls"] * 3 + ["Unemployment Rate"]
    assert mt5cal.fetch_events(AT - timedelta(minutes=1), AT + timedelta(minutes=1), ["CAN"]) == []


def _mt(value, raw):
    return matcher.match("USA", AT, value, mt5cal.pick_scale(mt5cal.normalize(raw), value))[0]


def test_matcher_picks_the_scale_whose_previous_agrees():
    assert _mt(NFP[0], _raw(1, "Nonfarm Payrolls", -6, 144, mult=3)) == "-6"                 # 按千 / thousands
    assert _mt(CLAIMS[0], _raw(2, "Initial Jobless Claims", 192, 181, mult=3)) == "192000"   # 按人 / units


def test_raw_figure_that_already_includes_the_multiplier_still_matches():
    # 万一 MT5 给的是 192000（含倍数）而 Narwhal 按千记 / MT5 raw 192000 while Narwhal keeps thousands
    assert _mt(NFP[0], _raw(1, "Nonfarm Payrolls", -6000, 144000, mult=3)) == "-6"


def test_change_push_fills_on_the_spot_and_broadcasts(enabled, monkeypatch):
    db = enabled
    store.upsert_releases(db, [_release("emp", NFP), _release("clm", CLAIMS, name="Jobless claims",
                                                                family="labour_claims")], AT)
    db.commit()
    sent = []

    async def fake_broadcast(msg):
        sent.append(msg)
    monkeypatch.setattr(econ_router.manager, "broadcast_to_clients", fake_broadcast)
    monkeypatch.setattr(econ_router, "feed_token", lambda: "feed-secret")
    before = store.CALENDAR_VERSION.current()
    push = econ_router.EaCalendarPush(mode="change", items=[
        _raw(1, "Nonfarm Payrolls", -6, 144, mult=3), _raw(2, "Unemployment Rate", 4.2, 4.1),
        _raw(3, "Initial Jobless Claims", 192, 181, mult=3)])
    out = asyncio.run(econ_router.econ_feed(push, x_ea_token="feed-secret"))
    assert out["filled"] == 3 and sent == [{"type": "ECON_UPDATE"}]
    v = _values(db, "emp")
    assert v["nonfarm_payrolls_change"]["actual"] == "-6" and v["nonfarm_payrolls_change"]["source"] == "mt5"
    assert v["unemployment_rate"]["actual"] == "4.2"
    assert _values(db, "clm")["initial_claims"]["actual"] == "192000"
    assert db.get(EconRelease, "emp").status == "published"
    assert store.CALENDAR_VERSION.current() != before
    # 同一批再推：没有新值，不再广播 / re-push: nothing new, no broadcast
    out = asyncio.run(econ_router.econ_feed(push, x_ea_token="feed-secret"))
    assert out["filled"] == 0 and len(sent) == 1


def test_push_rejects_a_bad_token_and_snapshot_does_not_fill(enabled, monkeypatch):
    db = enabled
    store.upsert_releases(db, [_release("emp", NFP)], AT)
    db.commit()
    monkeypatch.setattr(econ_router, "feed_token", lambda: "feed-secret")
    push = econ_router.EaCalendarPush(mode="snapshot", items=[_raw(1, "Nonfarm Payrolls", -6, 144, mult=3)])
    with pytest.raises(HTTPException) as e:
        asyncio.run(econ_router.econ_feed(push, x_ea_token="nope"))
    assert e.value.status_code == 401
    out = asyncio.run(econ_router.econ_feed(push, x_ea_token="feed-secret"))
    assert out["filled"] == 0 and "actual" not in _values(db, "emp")["nonfarm_payrolls_change"]
    # 快照进了缓存，后台循环的兜底轮次会用它 / the snapshot feeds the loop's fallback pass
    res = loop.run_fallback(db, store.get_settings(db), NOW + timedelta(minutes=2), force=True)
    assert res["filled"] == 1 and _values(db, "emp")["nonfarm_payrolls_change"]["source"] == "mt5"


def test_wrong_scale_or_mismatched_previous_is_left_empty(enabled):
    db = enabled
    store.upsert_releases(db, [_release("emp", NFP)], AT)
    db.commit()
    # 前值差太多（不是同一个指标）：宁可不填 / previous far off: leave it empty
    out = loop.fill_now(db, [_raw(1, "Nonfarm Payrolls", 250, 40, mult=3)], NOW)
    assert out["filled"] == 0 and "actual" not in _values(db, "emp")["nonfarm_payrolls_change"]


def test_narwhal_still_wins_once_it_publishes(enabled):
    db = enabled
    store.upsert_releases(db, [_release("emp", NFP)], AT)
    db.commit()
    loop.fill_now(db, [_raw(1, "Nonfarm Payrolls", -6, 144, mult=3)], NOW)
    real = [dict(NFP[0], actual="-5"), dict(NFP[1], actual="4.2")]
    store.upsert_releases(db, [dict(_release("emp", real), status="published")], NOW)
    db.commit()
    v = _values(db, "emp")["nonfarm_payrolls_change"]
    assert v["actual"] == "-5" and "source" not in v


def test_user_calendar_cache_expires_when_the_version_moves(enabled, monkeypatch):
    calls = []
    monkeypatch.setattr(econ_router, "list_groups", lambda *a: calls.append(1) or [])
    econ_router.clear_cache()
    econ_router.calendar_payload(enabled, AT.date(), 7, 1)
    econ_router.calendar_payload(enabled, AT.date(), 7, 1)
    assert len(calls) == 1
    store.CALENDAR_VERSION.bump()
    econ_router.calendar_payload(enabled, AT.date(), 7, 1)
    assert len(calls) == 2
