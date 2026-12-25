"""经济数据面（2026-12-10）：打分规则、只给管理员看的开关、用测试库整体算一遍。"""
import json
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.models import Candle, EconRelease, PlatformSetting
from app.routers import fundamentals as router
from app.services import shared_cache
from app.services.deps import get_current_user
from app.services.fundamentals import scoring, service, sources

NOW = datetime(2026, 12, 10, 12, 0)


def _row(country, days_ago, measure, actual, consensus=None, previous=None, family="prices"):
    return {"country": country, "at": NOW - timedelta(days=days_ago), "family": family,
            "values": [{"measure": measure, "actual": actual, "consensus": consensus, "previous": previous}]}


# ---- 打分 / scoring ----

def test_band_edges():
    assert scoring.band(None) == "insufficient"
    assert scoring.band(0.5) == "strong_bull"
    assert scoring.band(0.2) == "bull"
    assert scoring.band(0.1) == "neutral"
    assert scoring.band(-0.2) == "bear"
    assert scoring.band(-0.9) == "strong_bear"


def test_combine_renormalises_and_needs_coverage():
    fs = [scoring.factor("a", 1.0, 0.5), scoring.factor("b", None, 0.5)]
    out = scoring.combine(fs)
    assert out["score"] == 1.0 and out["coverage"] == 0.5 and out["bias"] == "strong_bull"
    thin = [scoring.factor("a", 1.0, 0.3), scoring.factor("b", None, 0.7)]
    assert scoring.combine(thin)["bias"] == "insufficient"


def test_surprise_direction_and_inverse_measures():
    rows = [_row("USA", 2, "cpi_yoy", "3.2", "3.0"),                       # 高于预期 = 利多美元
            _row("USA", 3, "unemployment_rate", "4.6", "4.4", family="labour")]   # 失业率高于预期 = 利空
    s = scoring.surprise(rows, ["USA"], NOW)
    assert s["n"] == 2 and abs(s["score"]) < 0.2   # 一好一坏，接近 0 / one good, one bad
    good = scoring.surprise(rows[:1], ["USA"], NOW)
    assert good["score"] == 1.0
    bad = scoring.surprise(rows[1:], ["USA"], NOW)
    assert bad["score"] == -1.0


def test_surprise_ignores_old_and_other_countries():
    rows = [_row("USA", 60, "cpi_yoy", "3.2", "3.0"), _row("JPN", 1, "cpi_yoy", "3.2", "3.0")]
    assert scoring.surprise(rows, ["USA"], NOW)["score"] is None


def test_policy_hike_cut_hold():
    hike = [_row("USA", 5, "policy_rate", "4.75", previous="4.50", family="policy_rate")]
    cut = [_row("USA", 5, "policy_rate", "4.25", previous="4.50", family="policy_rate")]
    hold = [_row("USA", 5, "policy_rate", "4.50", previous="4.50", family="policy_rate")]
    assert scoring.policy(hike, ["USA"], NOW)["score"] == 1.0
    assert scoring.policy(cut, ["USA"], NOW)["score"] == -1.0
    assert scoring.policy(hold, ["USA"], NOW) == {"score": 0.0, "rate": 4.5, "previous": 4.5,
                                                  "date": (NOW - timedelta(days=5)).date().isoformat(), "rateFrom": "decision"}
    old = [_row("USA", 70, "policy_rate", "4.75", previous="4.50", family="policy_rate")]
    assert scoring.policy(old, ["USA"], NOW)["score"] == 0.5


def test_fx_pair_is_base_minus_quote():
    rows = [_row("EMU", 2, "cpi_yoy", "2.5", "2.2"), _row("USA", 2, "cpi_yoy", "2.8", "3.0"),
            _row("EMU", 10, "policy_rate", "2.0", previous="2.0", family="policy_rate"),
            _row("USA", 10, "policy_rate", "4.5", previous="4.5", family="policy_rate")]
    fs = scoring.fx_pair("EURUSD", rows, NOW, retail_long=70.0)
    by = {f["key"]: f for f in fs}
    assert by["surprise"]["score"] == 1.0            # 欧元好、美元差 / EUR beat, USD missed
    assert by["policy"]["score"] == 0.0
    assert by["rate_diff"]["score"] < 0             # 美元利率更高 / USD pays more
    assert by["retail"]["score"] == -0.8            # 散户 70% 做多 → 反向偏空 / crowded long
    # USDJPY 方向反过来 / inverted pair
    by2 = {f["key"]: f for f in scoring.fx_pair("USDJPY", rows, NOW, None)}
    assert by2["surprise"]["score"] < 0 and by2["retail"]["score"] is None


def test_gold_real_yield_falling_is_bullish():
    days = [f"2026-11-{d:02d}" for d in range(1, 26)]
    fred = {
        "DFII10": [(d, 2.0 - i * 0.02) for i, d in enumerate(days)],   # 实际利率一个月降约 0.4
        "DGS2": [(days[-1], 4.0)], "DFEDTARU": [(days[-1], 4.5)],       # 2 年期比政策利率低 → 押降息
        "STLFSI4": [(days[-1], -0.45)],
        "T10YIE": [(d, 2.1) for d in days],
    }
    closes = {"EURUSD": [1.0] * 10 + [1.02] * 20, "GBPUSD": [1.25] * 30, "USDJPY": [150.0] * 30}
    fs = scoring.gold(fred, closes, None, None, None)
    by = {f["key"]: f for f in fs}
    assert by["real_yield"]["score"] == 1.0
    assert by["fed_path"]["score"] > 0.6
    assert by["stress"]["score"] < 0
    assert by["usd"]["score"] > 0                    # 美元篮子走弱 / dollar basket down
    assert by["geo"]["score"] is None and by["cot"]["score"] is None
    total = scoring.combine(fs)
    assert total["bias"] in ("bull", "strong_bull") and total["coverage"] >= 0.8
    assert scoring.drivers(fs)["up"][0] == "real_yield"


def test_cot_crowding_and_geo_heat_and_gsr():
    rows = [{"date": f"2026-{1 + i // 4:02d}-{1 + i % 4:02d}", "oi": 100.0, "long": 50.0 + i, "short": 20.0}
            for i in range(40)]
    c = scoring.cot_crowding(rows)
    assert c["percentile"] == 1.0 and c["score"] < -1 + 1e-9   # 历史最拥挤 → 反向偏空 / most crowded
    geo = [(f"d{i}", 1.0) for i in range(30)] + [(f"e{i}", 1.6) for i in range(7)]
    assert scoring.geo_heat(geo)["score"] == 1.0
    gsr = scoring.gold_silver_ratio([80.0] * 40 + [90.0], [1.0] * 41)
    assert gsr["score"] > 0                              # 比值偏高 → 白银便宜 / silver cheap
    assert scoring.gold_silver_ratio([80.0] * 5, [1.0] * 5) is None


# ---- 权限 / access ----

def test_reading_still_requires_a_login():
    # 2.0 起不再按 public 开关挡人，但必须登录（普通用户能打开见下面 first_open 那条）
    # The public switch no longer gates, but a login is still required
    paths = {r.path: [d.call for d in r.dependant.dependencies] for r in router.router.routes}
    assert set(paths) == {"/fundamentals"}
    assert all(get_current_user in calls for calls in paths.values())


def test_settings_ignore_junk(db_session):
    assert service.get_settings(db_session) == {"public": False}
    service.save_settings(db_session, {"public": "yes"})
    assert service.get_settings(db_session) == {"public": False}


# ---- 整体 / end to end ----

@pytest.fixture
def mem_cache(monkeypatch):
    store = {}
    monkeypatch.setattr(shared_cache, "get_json", lambda k: store.get(k))
    monkeypatch.setattr(shared_cache, "set_json", lambda k, v, ttl: store.__setitem__(k, json.loads(json.dumps(v))))
    return store


def test_compute_end_to_end(db_session, monkeypatch, mem_cache):
    db_session.add(EconRelease(id="r1", country="USA", name="CPI", family="prices", status="published",
                               at=NOW - timedelta(days=3), group_key="g1", has_actual=True,
                               values_json=json.dumps([{"measure": "cpi_yoy", "actual": "3.2", "consensus": "3.0"}])))
    db_session.add(EconRelease(id="r2", country="EMU", name="HICP", family="prices", status="published",
                               at=NOW - timedelta(days=3), group_key="g2", has_actual=True,
                               values_json=json.dumps([{"measure": "hicp_yoy", "actual": "2.0", "consensus": "2.2"}])))
    for i in range(40):
        for sym, px in (("XAUUSD", 4000 + i), ("XAGUSD", 50.0), ("EURUSD", 1.10), ("GBPUSD", 1.3), ("USDJPY", 150.0)):
            db_session.add(Candle(symbol=sym, interval="D", t=1_760_000_000 + i * 86400, o=px, h=px, l=px, c=px, v=0))
    db_session.commit()
    monkeypatch.setattr(service.sentiment_store, "get_sentiment", lambda: {"sentiment": {"EURUSD": {"longPct": 40}}})
    src = {"fred": {"DFII10": [("2026-12-01", 2.0), ("2026-12-09", 1.8)]}, "cot": {}, "geo": None}
    out = service.compute(db_session, NOW, src)
    by = {s["symbol"]: s for s in out["symbols"]}
    assert by["WTI"]["status"] == "unsupported" and by["BTCUSD"]["status"] == "unsupported"
    eu = by["EURUSD"]
    assert eu["status"] == "ok" and eu["bias"] in ("bear", "strong_bear")   # 欧元差、美元好 / EUR miss, USD beat
    assert "surprise" in eu["drivers"]["down"]
    assert by["XAUUSD"]["factors"][0]["key"] == "real_yield"
    assert out["sourceStatus"]["fred"] == "2026-12-09"
    assert any(c["key"] == "gdelt" for c in out["credits"])
    service.save_history(db_session, out)
    db_session.commit()
    row = db_session.query(PlatformSetting).filter(PlatformSetting.key == service.HISTORY_KEY).one()
    assert json.loads(row.value)["2026-12-10"]["EURUSD"][1] == eu["bias"]


def test_cached_source_keeps_last_good_copy(mem_cache, monkeypatch):
    calls = []
    assert service._cached("k", 3600, lambda: calls.append(1) or {"a": 1}) == {"a": 1}
    assert service._cached("k", 3600, lambda: calls.append(1) or {"a": 2}) == {"a": 1}   # 还新鲜 / still fresh
    assert service._cached("k", 3600, lambda: None, force=True) == {"a": 1}           # 取不到沿用 / keep on failure
    assert len(calls) == 1


def test_get_endpoint_admin_computes_on_first_open(db_session, monkeypatch, mem_cache):
    monkeypatch.setattr(service, "run_once", lambda force=False: {"updatedAt": "x", "symbols": []})
    out = router.get_fundamentals(SimpleNamespace(role="admin"), db_session)
    assert out["ready"] is True and out["public"] is False
    # 2026-12-21 起对所有登录用户开放：普通用户也能打开，只是不会替大家当场算（还没算好时 ready 为假）
    # open to every signed-in user since 2026-12-21: a user gets in but never triggers the first compute
    monkeypatch.setattr(service, "latest", lambda: None)
    out = router.get_fundamentals(SimpleNamespace(role="user"), db_session)
    assert out["ready"] is False


# ---- 免费数据源的解析 / source parsing (2026-12-10: CFTC zips, GDELT raw files) ----

COT_TXT = ('"Market and Exchange Names","As of Date in Form YYMMDD","As of Date in Form YYYY-MM-DD",'
           '"CFTC Contract Market Code","Open Interest (All)","Noncommercial Positions-Long (All)",'
           '"Noncommercial Positions-Short (All)"\n'
           '"GOLD - COMMODITY EXCHANGE INC.",261201,2026-12-01,088691,  349733,  205002,   53764\n'
           '"SILVER - COMMODITY EXCHANGE INC.",261201,2026-12-01,084691,  150000,   60000,   20000\n'
           '"WHEAT",261201,2026-12-01,001602,  1,  1,   1\n')


def test_parse_cot_annual():
    out = sources.parse_cot_annual(COT_TXT, {"088691", "084691"})
    assert out["088691"] == [{"date": "2026-12-01", "oi": 349733.0, "long": 205002.0, "short": 53764.0}]
    assert out["084691"][0]["long"] == 60000.0


def test_cftc_cot_all_merges_two_years(monkeypatch):
    def fake(year, codes):
        if year == 2025:
            return {"088691": [{"date": "2025-12-30", "oi": 1.0, "long": 1.0, "short": 0.0}], "084691": []}
        return sources.parse_cot_annual(COT_TXT, codes)
    monkeypatch.setattr(sources, "_cot_year", fake)
    out = sources.cftc_cot_all(datetime(2026, 12, 10).date())
    assert [r["date"] for r in out["XAUUSD"]] == ["2025-12-30", "2026-12-01"]
    assert len(out["XAGUSD"]) == 1
    monkeypatch.setattr(sources, "_cot_year", lambda year, codes: None)
    assert sources.cftc_cot_all(datetime(2026, 12, 10).date()) is None


def _gdelt_line(quad):
    cols = ["x"] * 61
    cols[29] = str(quad)
    return "\t".join(cols)


def test_count_conflict():
    text = "\n".join([_gdelt_line(4), _gdelt_line(1), _gdelt_line(4), _gdelt_line(3), "short\tline"])
    assert sources.count_conflict(text) == (2, 4)
    assert sources.count_conflict("") is None


def test_geo_backfill_and_series(db_session, monkeypatch):
    now = datetime(2026, 12, 10, 12, 40)
    wanted = service.geo_wanted(now)
    assert wanted[0] == "20261210120000" and len(wanted) == 5 + 8 * (service.GEO_DAYS - 1)
    calls = []

    def fake_slot(stamp):
        calls.append(stamp)
        if stamp.endswith("030000"):
            return None                               # 缺文件 → 记 [0, 0] 不再重试 / missing file
        return (20, 100) if stamp >= "20261204" else (10, 100)
    monkeypatch.setattr(service.sources, "gdelt_slot", fake_slot)
    first = service.update_geo(db_session, now, budget=100)
    db_session.commit()
    assert first["fetched"] == 100
    rest = service.update_geo(db_session, now, budget=1000)
    db_session.commit()
    assert rest["fetched"] == len(wanted) - 100 and rest["have"] == len(wanted)
    assert service.update_geo(db_session, now)["fetched"] == 0      # 都取过了 / nothing left
    assert len(calls) == len(wanted)
    series = service.geo_series(db_session)
    assert series[-1] == ("2026-12-10", 20.0) and series[0][1] == 10.0
    heat = scoring.geo_heat(series)
    assert heat["ratio"] > 1.5 and heat["score"] == 1.0


def test_policy_uses_headline_rate_and_next_decision_level():
    later = NOW + timedelta(days=7)
    rows = [{"country": "EMU", "at": later, "family": "policy_rate",
             "values": [{"measure": "deposit_facility_rate", "actual": None, "previous": "2.5"},
                        {"measure": "marginal_lending_rate", "actual": None, "previous": "2.9"}]},
            {"country": "GBR", "at": later, "family": "policy_rate",
             "values": [{"measure": "policy_rate", "actual": None, "previous": "4"}]},
            {"country": "USA", "at": NOW - timedelta(days=1), "family": "policy_rate",
             "values": [{"measure": "policy_rate", "actual": "4.25", "previous": "4"}]},
            {"country": "USA", "at": NOW - timedelta(days=1), "family": "policy_rate",
             "values": [{"measure": "federal_funds_rate_median", "actual": "9", "previous": "1"}]}]
    eur = scoring.policy(rows, ["EMU"], NOW)
    assert eur == {"score": None, "rate": 2.5, "rateFrom": "next"}         # 存款利率，不是 2.9 / deposit, not 2.9
    us = scoring.policy(rows, ["USA"], NOW)
    assert us["score"] == 1.0 and us["rate"] == 4.25                         # 点阵图中值不算 / dot plot ignored
    assert scoring.policy(rows, ["JPN"], NOW, fallback_rate=0.75)["rate"] == 0.75
    rates = scoring.currency_rates(rows, NOW, {"JPY": 0.75})
    assert rates == {"USD": 4.25, "EUR": 2.5, "GBP": 4.0, "JPY": 0.75}
    by = {f["key"]: f for f in scoring.fx_pair("USDJPY", rows, NOW, None, rates)}
    assert by["rate_diff"]["score"] == 1.0 and by["policy"]["score"] == 0.5


def test_compute_remembers_rates(db_session, monkeypatch, mem_cache):
    db_session.add(EconRelease(id="b1", country="GBR", name="Policy rate decision", family="policy_rate",
                               status="scheduled", at=NOW + timedelta(days=7), group_key="b1",
                               values_json=json.dumps([{"measure": "policy_rate", "previous": "4"}])))
    db_session.commit()
    monkeypatch.setattr(service.sentiment_store, "get_sentiment", lambda: {})
    service.compute(db_session, NOW, {"fred": {}, "cot": {}, "geo": None})
    db_session.commit()
    assert service._load_json_setting(db_session, service.RATES_KEY)["GBP"][0] == 4.0
    db_session.query(EconRelease).delete()
    db_session.commit()
    out = service.compute(db_session, NOW, {"fred": {}, "cot": {}, "geo": None})
    gb = next(s for s in out["symbols"] if s["symbol"] == "GBPUSD")
    assert next(f for f in gb["factors"] if f["key"] == "rate_diff")["detail"]["baseRate"] == 4.0
