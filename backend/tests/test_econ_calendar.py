"""财经日历（rev 52）：规则、入库与合并、预案生成与校验、公布后判定、补查、后台循环开关、管理接口。
不发任何外部请求：Narwhal 与 DeepSeek 都打桩。
Economic calendar (rev 52): rules, upsert and merge, preview generation and validation, outcomes,
re-checks, the loop switch and the admin endpoints. No outbound request: both clients are stubbed."""
import json
from datetime import date, datetime, timedelta

import pytest
from fastapi import HTTPException

from app.models import EconPreview, EconRelease, PlatformSetting, User
from app.routers import admin_econ
from app.services.econ import deepseek, fxstreet, loop, matcher, mt5cal, narwhal, previews, rules, store, tradingview

NOW = datetime(2026, 11, 20, 12, 0)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _release(rid, country="USA", at=NOW + timedelta(hours=3), name="Retail sales", family="activity",
             status="scheduled", values=None, **extra):
    r = {"release_id": rid, "revision": 1, "country": country, "series_id": f"{country.lower()}-x", "name": name,
         "family": family, "status": status, "at": _iso(at), "timezone": "America/New_York", "period": "2026-10",
         "values": values if values is not None else []}
    r.update(extra)
    return r


RETAIL = [
    {"measure": "retail_sales_control_group_mom", "unit": "percent", "consensus": "0.4", "previous": "0.5"},
    {"measure": "retail_sales_mom", "unit": "percent", "consensus": "0.2", "previous": "0.8"},
    {"measure": "retail_sales_yoy", "unit": "percent", "consensus": "6.5", "previous": "6.6"},
]

GOOD_CONTENT = {
    "title_zh": "美国10月零售销售", "title_en": "US October retail sales",
    "why_zh": "衡量消费需求的核心数据。", "why_en": "The core gauge of consumer demand.",
    "focus_zh": "看月率。", "focus_en": "Watch the monthly rate.",
    "names_zh": {"retail_sales_mom": "零售销售月率"},
    "scenarios": {
        "above": {"impacts": [{"asset": "USD", "direction": "bullish", "strength": "medium"},
                              {"asset": "XAU", "direction": "bearish", "strength": "weak"}],
                  "reason_zh": "消费强劲，降息预期降温。", "reason_en": "Strong spending cools rate-cut bets."},
        "inline": {"impacts": [{"asset": "USD", "direction": "neutral", "strength": "weak"}],
                   "reason_zh": "符合预期，影响有限。", "reason_en": "In line, limited impact."},
        "below": {"impacts": [{"asset": "USD", "direction": "bearish", "strength": "medium"}],
                  "reason_zh": "消费走弱，降息预期升温。", "reason_en": "Weak spending lifts rate-cut bets."},
    },
}


@pytest.fixture(autouse=True)
def _no_tradingview(monkeypatch):
    # 不发外部请求：TradingView 兜底默认返回空 / no outbound call: the fallback sees no events
    monkeypatch.setattr(tradingview, "fetch_events", lambda *a, **k: [])
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a, **k: [])
    monkeypatch.setattr(mt5cal, "fetch_events", lambda *a, **k: [])
    monkeypatch.setattr(store, "_seed_cache", {})
    loop._last_tv.update(hot=0.0, recent=0.0, old=0.0)


@pytest.fixture
def enabled(db_session, monkeypatch):
    monkeypatch.setattr("app.core.config.settings.NARWHAL_API_KEY", "nw-test")
    monkeypatch.setattr("app.core.config.settings.DEEPSEEK_API_KEY", "ds-test")
    store.save_settings(db_session, {"enabled": True})
    db_session.commit()
    store._status.clear()
    monkeypatch.setattr(store.shared_cache, "get_json", lambda k: None)
    monkeypatch.setattr(store.shared_cache, "set_json", lambda k, v, ttl: None)
    monkeypatch.setattr(loop, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(store, "utcnow", lambda: NOW)
    return db_session


def _stub_llm(monkeypatch, data=None, calls=None):
    def fake(system, user, **kw):
        if calls is not None:
            calls.append(json.loads(user))
        return deepseek.DeepSeekReply(data if data is not None else GOOD_CONTENT, "deepseek-flash", 900, 400)
    monkeypatch.setattr(deepseek, "chat_json", fake)


# ---- rules ----

@pytest.mark.parametrize("actual,consensus,expected", [
    ("0.3", "0.3", "inline"), ("0.4", "0.3", "above"), ("0.2", "0.3", "below"), ("0.30", "0.3", "inline"),
    ("203", "197", "above"), ("197.4", "197", "inline"), ("-43.5", "25", "below"), ("6.3", "20", "below"),
    (None, "0.3", None), ("0.3", None, None), ("abc", "1", None),
])
def test_compare_uses_the_precision_of_the_consensus(actual, consensus, expected):
    assert rules.compare(actual, consensus) == expected


def test_importance_table():
    assert rules.release_importance("USA", "activity", "Retail sales", RETAIL) == rules.HIGH
    assert rules.release_importance("USA", "labour", "Jobless claims",
                                    [{"measure": "initial_claims"}]) == rules.MEDIUM
    assert rules.release_importance("USA", "housing", "Mortgage rates", [{"measure": "mortgage_rate_30y"}]) == rules.LOW
    # 对齐 Forex Factory：欧银非货币会议低，央行讲话橙，美联储纪要红、其它纪要橙
    # Aligned with Forex Factory: ECB non-monetary meeting low, speeches orange, FOMC minutes red
    assert rules.release_importance("EMU", "policy_rate", "Monetary council meeting", []) == rules.LOW
    assert rules.release_importance("GBR", "policy_rate", "Central bank speech", []) == rules.MEDIUM
    assert rules.release_importance("USA", "policy_rate", "Monetary policy minutes", []) == rules.HIGH
    assert rules.release_importance("GBR", "policy_rate", "Monetary policy minutes", []) == rules.MEDIUM
    assert rules.release_importance("GBR", "policy_rate", "Monetary policy vote", []) == rules.HIGH
    # 同一指标按国家分级：瑞士工业产出黄、加拿大 PPI 黄 / per-country: CHF industrial output and CAD PPI are low
    assert rules.release_importance("CHE", "activity", "Industrial production",
                                    [{"measure": "industrial_production_yoy"}]) == rules.LOW
    assert rules.release_importance("CAN", "prices", "Producer prices", [{"measure": "producer_prices_mom"}]) == rules.LOW
    assert rules.release_importance("CAN", "prices", "Consumer prices", [{"measure": "cpi_common_yoy"}]) == rules.MEDIUM
    assert rules.release_importance("USA", "activity", "Futures positioning", []) == rules.NONE
    # 利率决议带数值也是高 / a rate decision with a figure is high
    assert rules.release_importance("AUS", "policy_rate", "Rate decision", [{"measure": "cash_rate"}]) == rules.HIGH


def test_primary_prefers_importance_then_priority():
    p = rules.primary_measure("USA", "activity", RETAIL)
    assert p["measure"] == "retail_sales_mom"
    assert rules.primary_measure("USA", "activity", [{"measure": "retail_sales_mom"}]) is None   # 没预期值 / no consensus


# ---- 入库与合并 / upsert and merge ----

def test_upsert_tracks_new_actuals_and_groups(db_session):
    db = db_session
    stats = store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()
    assert stats["new"] == 1 and stats["newActuals"] == 0
    row = db.get(EconRelease, "r1")
    assert row.importance == rules.HIGH and row.currency == "USD" and row.group_key == "USA|2026-11-20T15:00|retail-sales"
    published = [dict(v, actual="0.6") for v in RETAIL]
    stats = store.upsert_releases(db, [_release("r1", status="published", values=published)], NOW + timedelta(hours=3))
    db.commit()
    assert stats["newActuals"] == 1 and stats["actualGroups"] == ["USA|2026-11-20T15:00|retail-sales"]
    assert db.get(EconRelease, "r1").actual_seen_at == NOW + timedelta(hours=3)
    # 再来一遍不重复计 / a second pass does not count again
    stats = store.upsert_releases(db, [_release("r1", status="published", values=published)], NOW + timedelta(hours=4))
    assert stats["newActuals"] == 0


def test_merged_values_dedupes_overlapping_releases(db_session):
    db = db_session
    store.upsert_releases(db, [
        _release("a", country="AUS", name="Labour force survey", family="labour",
                 values=[{"measure": "unemployment_rate", "unit": "percent", "previous": "4.7"}]),
        _release("b", country="AUS", name="Unemployment", family="labour",
                 values=[{"measure": "unemployment_rate", "unit": "percent", "consensus": "4.7", "previous": "4.7"},
                         {"measure": "participation_rate", "unit": "percent", "consensus": "66.8"}]),
    ], NOW)
    db.commit()
    rows = db.query(EconRelease).all()
    merged = store.merged_values(rows)
    assert [v["measure"] for v in merged] == ["unemployment_rate", "participation_rate"]
    assert merged[0]["consensus"] == "4.7"


def test_merged_values_keeps_actual_from_one_copy_and_consensus_from_another(db_session):
    # 2026-12-04 美国非农：公布值在一条发布，预期值在另一条（仍 pending）/ US payrolls split across releases
    db = db_session
    at = NOW - timedelta(hours=1)
    store.upsert_releases(db, [
        _release("rep", at=at, name="Employment report", family="labour",
                 values=[{"measure": "nonfarm_payrolls_change", "unit": "thousands", "actual": "-6",
                          "previous": "144", "previous_revised_from": "165"}]),
        _release("pay", at=at, name="Payroll employment", family="labour",
                 values=[{"measure": "nonfarm_payrolls_change", "unit": "thousands", "consensus": "90",
                          "previous": "165", "value_status": "pending_capture"}]),
    ], NOW)
    db.commit()
    (v,) = store.merged_values(db.query(EconRelease).all())
    assert v["actual"] == "-6" and v["consensus"] == "90" and v["previous"] == "144"
    assert "value_status" not in v


def test_settings_fall_back_per_field(db_session):
    db = db_session
    db.add(PlatformSetting(key=store.SETTINGS_KEY, value=json.dumps(
        {"enabled": "yes", "countries": ["usa", "GBR", 3], "dailyLlmCap": -1, "previewMinImportance": 3})))
    db.commit()
    cfg = store.get_settings(db)
    assert cfg["enabled"] is False and cfg["countries"] == ["GBR"]
    assert cfg["dailyLlmCap"] == store.SETTINGS_DEFAULTS["dailyLlmCap"] and cfg["previewMinImportance"] == 3


# ---- 预案 / previews ----

def test_generate_ok_and_validated(enabled, monkeypatch):
    db = enabled
    calls = []
    _stub_llm(monkeypatch, calls=calls)
    store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()
    groups = previews.due_groups(db, store.get_settings(db), NOW)
    assert [k for k, _ in groups] == ["USA|2026-11-20T15:00|retail-sales"]
    p = previews.generate(db, *groups[0], NOW)
    db.commit()
    assert p.status == "ok" and p.primary_measure == "retail_sales_mom" and p.tokens_in == 900
    assert json.loads(p.content_json)["scenarios"]["above"]["impacts"][0]["asset"] == "USD"
    sent = calls[0]
    assert sent["primary_figure"] == "retail_sales_mom" and sent["currency"] == "USD" and "XAU" in sent["assets"]
    assert all("actual" not in f for f in sent["figures"])
    assert store.llm_calls_today() == 1
    # 预期值没变就不再写 / unchanged consensus is not rewritten
    assert previews.due_groups(db, store.get_settings(db), NOW) == []
    # 预期值变了要重写 / a changed consensus is
    changed = [dict(v) for v in RETAIL]
    changed[1]["consensus"] = "0.3"
    store.upsert_releases(db, [_release("r1", values=changed)], NOW)
    db.commit()
    assert [k for k, _ in previews.due_groups(db, store.get_settings(db), NOW)] == ["USA|2026-11-20T15:00|retail-sales"]


@pytest.mark.parametrize("mutate", [
    lambda c: c["scenarios"]["above"]["impacts"].__setitem__(0, {"asset": "AAPL", "direction": "bullish",
                                                                    "strength": "medium"}),
    lambda c: c["scenarios"].pop("inline"),
    lambda c: c["scenarios"]["below"].__setitem__("impacts", []),
    lambda c: c["scenarios"]["above"]["impacts"][0].__setitem__("direction", "up"),
])
def test_invalid_model_output_is_stored_as_failed(enabled, monkeypatch, mutate):
    db = enabled
    bad = json.loads(json.dumps(GOOD_CONTENT))
    mutate(bad)
    _stub_llm(monkeypatch, data=bad)
    store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()
    key, rows = previews.due_groups(db, store.get_settings(db), NOW)[0]
    p = previews.generate(db, key, rows, NOW)
    db.commit()
    assert p.status == "failed" and p.content_json is None and p.attempts == 1
    # 失败的最多试 3 次 / failures retry up to 3 times
    for _ in range(2):
        previews.generate(db, key, rows, NOW)
    db.commit()
    assert previews.due_groups(db, store.get_settings(db), NOW) == []


def test_low_importance_gets_no_preview_but_no_consensus_still_does(enabled, monkeypatch):
    # 黄色不写；没有预期值的橙 / 红也写：有前值的对前值比，讲话这类按鹰 / 中 / 鸽写
    # Yellow is skipped; orange/red without a consensus are still written (vs previous, or hawkish/dovish)
    db = enabled
    calls = []
    _stub_llm(monkeypatch, calls=calls)
    store.upsert_releases(db, [
        _release("low", name="Mortgage rates", family="housing",
                 values=[{"measure": "mortgage_rate_30y", "consensus": "6.1"}]),
        _release("nocons", country="GBR", name="Retail sales",
                 values=[{"measure": "retail_sales_mom", "previous": "0.1"}]),
        _release("speech", country="EMU", at=NOW + timedelta(hours=4), name="Central bank speech", family="policy_rate"),
    ], NOW)
    db.commit()
    due = previews.due_groups(db, store.get_settings(db), NOW)
    assert [k for k, _ in due] == ["GBR|2026-11-20T15:00|retail-sales", "EMU|2026-11-20T16:00|central-bank-speech"]
    gbr = previews.generate(db, due[0][0], due[0][1], NOW)
    speech = previews.generate(db, due[1][0], due[1][1], NOW)
    db.commit()
    assert calls[0]["basis"] == "previous" and calls[0]["primary_figure"] == "retail_sales_mom"
    assert calls[1]["basis"] == "none"
    assert json.loads(gbr.content_json)["basis"] == "previous" and json.loads(speech.content_json)["basis"] == "none"
    # 写过就不再写 / cached afterwards
    assert previews.due_groups(db, store.get_settings(db), NOW) == []
    # 公布后对前值判定 / once out, judged against the previous value
    store.upsert_releases(db, [_release("nocons", country="GBR", name="Retail sales", status="published",
                                        values=[{"measure": "retail_sales_mom", "previous": "0.1", "actual": "0.4"}])],
                          NOW + timedelta(hours=4))
    db.commit()
    assert previews.apply_outcomes(db, ["GBR|2026-11-20T15:00|retail-sales", "EMU|2026-11-20T16:00|central-bank-speech"], NOW) == 1
    assert db.query(EconPreview).filter(EconPreview.group_key == "GBR|2026-11-20T15:00|retail-sales").one().outcome == "above"


def test_peak_hours_only_write_soon_groups(enabled):
    db = enabled
    peak = datetime(2026, 11, 20, 7, 0)    # 周五 UTC 07:00 是高峰 / Friday 07:00 UTC is peak
    store.upsert_releases(db, [_release("soon", at=peak + timedelta(hours=2), values=RETAIL),
                               _release("later", country="CAN", at=peak + timedelta(hours=12), values=RETAIL)], peak)
    db.commit()
    keys = [k for k, _ in previews.due_groups(db, store.get_settings(db), peak)]
    assert keys == ["USA|2026-11-20T09:00|retail-sales"]


def test_outcome_is_stamped_without_a_model_call(enabled, monkeypatch):
    db = enabled
    _stub_llm(monkeypatch)
    store.upsert_releases(db, [_release("r1", at=NOW - timedelta(minutes=10), values=RETAIL)], NOW - timedelta(hours=1))
    db.commit()
    rows = db.query(EconRelease).all()
    previews.generate(db, rows[0].group_key, rows, NOW - timedelta(hours=1))
    db.commit()
    monkeypatch.setattr(deepseek, "chat_json", lambda *a, **k: pytest.fail("no model call at release"))
    published = [dict(v, actual=a) for v, a in zip(RETAIL, ("0.6", "0.2", "6.8"))]
    stats = store.upsert_releases(db, [_release("r1", at=NOW - timedelta(minutes=10), status="published",
                                                values=published)], NOW)
    db.commit()
    assert previews.apply_outcomes(db, stats["actualGroups"], NOW) == 1
    db.commit()
    p = db.query(EconPreview).one()
    assert (p.outcome, p.outcome_actual, p.outcome_consensus) == ("inline", "0.2", "0.2")


# ---- 循环 / loop ----

def test_loop_does_nothing_while_switched_off(db_session, monkeypatch):
    monkeypatch.setattr("app.core.config.settings.NARWHAL_API_KEY", "nw-test")
    monkeypatch.setattr(loop, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(store.shared_cache, "set_json", lambda k, v, ttl: None)
    monkeypatch.setattr(narwhal, "fetch_calendar", lambda *a, **k: pytest.fail("no call while off"))
    assert loop.run_once() == {"skipped": True}


def test_loop_without_key_sends_nothing(enabled, monkeypatch):
    monkeypatch.setattr("app.core.config.settings.NARWHAL_API_KEY", "")
    monkeypatch.setattr(narwhal, "fetch_calendar", lambda *a, **k: pytest.fail("no call without a key"))
    assert loop.run_once() == {"skipped": True}


def _fake_fetch(releases_by_call, seen):
    def fake(countries, start, end, **kw):
        seen.append((tuple(countries), start, end))
        res = narwhal.NarwhalResult()
        res.releases = releases_by_call.pop(0) if releases_by_call else []
        res.calls, res.balance = 1, 9.5
        return res
    return fake


def test_full_sync_then_checks_after_release(enabled, monkeypatch):
    db = enabled
    _stub_llm(monkeypatch)
    at = NOW - timedelta(minutes=3)
    seen = []
    published = [dict(v, actual=a) for v, a in zip(RETAIL, ("0.6", "0.4", "6.8"))]
    monkeypatch.setattr(narwhal, "fetch_calendar", _fake_fetch(
        [[_release("r1", at=at, values=RETAIL)],                           # 整页同步：还没公布 / not out yet
         [_release("r1", at=at, status="published", values=published)]],  # 补查：公布了 / re-check: out
        seen))
    monkeypatch.setattr(loop, "_last_full_sync", 0.0)
    out = loop.run_once()
    assert out["sync"]["seen"] == 1
    assert out["checks"] == {"checked": 1, "calls": 1}
    assert seen[0][1] == NOW.date() - timedelta(days=3) and seen[0][2] == NOW.date() + timedelta(days=7)
    assert seen[1][1] == seen[1][2] == at.date()
    row = db.get(EconRelease, "r1")
    assert row.has_actual and row.check_stage == 0
    assert store.get_status()["balance"] == 9.5


def test_sync_range_fetches_only_the_picked_week(enabled, monkeypatch):
    db = enabled
    seen = []
    monkeypatch.setattr(narwhal, "fetch_calendar", _fake_fetch([[_release("r1", values=RETAIL)]], seen))
    start = date(2026, 11, 8)
    out = loop.sync_range(start, start + timedelta(days=6))
    assert out["sync"]["seen"] == 1 and seen[0][1:] == (start, date(2026, 11, 14))
    assert db.get(EconRelease, "r1") is not None and store.get_status()["balance"] == 9.5


def test_calendar_values_carry_per_row_importance(enabled):
    db = enabled
    store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()
    g = admin_econ.econ_calendar(start=NOW.date(), days=1, minImportance=rules.LOW, db=db, admin=_admin(db))["items"][0]
    imp = {v["measure"]: v["importance"] for v in g["values"]}
    assert imp["retail_sales_mom"] == rules.HIGH and imp["retail_sales_yoy"] == rules.LOW


def test_check_stage_advances_while_actual_is_missing(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(seconds=90)
    store.upsert_releases(db, [_release("r1", at=at, values=RETAIL)], NOW - timedelta(hours=1))
    db.commit()
    seen = []
    monkeypatch.setattr(narwhal, "fetch_calendar", _fake_fetch([[_release("r1", at=at, values=RETAIL)]], seen))
    cfg = store.get_settings(db)
    loop.run_checks(db, cfg, NOW)
    assert db.get(EconRelease, "r1").check_stage == 1
    # 下一档是 +2 分钟，现在才 +1.5，不查 / next stage is +2 min, not due at +1.5
    assert loop.due_checks(db, cfg, NOW) == []
    assert loop.due_checks(db, cfg, NOW + timedelta(minutes=2))[0].id == "r1"


def test_narwhal_error_is_recorded_not_raised(enabled, monkeypatch):
    def boom(*a, **k):
        raise narwhal.NarwhalError("Narwhal 额度已用完 / Narwhal credit exhausted")
    monkeypatch.setattr(narwhal, "fetch_calendar", boom)
    monkeypatch.setattr(loop, "_last_full_sync", 0.0)
    out = loop.run_once()
    assert "exhausted" in out["error"]
    assert "exhausted" in store.get_status()["lastError"]


def test_daily_cap_stops_previews(enabled, monkeypatch):
    db = enabled
    calls = []
    _stub_llm(monkeypatch, calls=calls)
    store.save_settings(db, {"dailyLlmCap": 1})
    store.upsert_releases(db, [_release("r1", values=RETAIL),
                               _release("r2", country="CAN", values=RETAIL)], NOW)
    db.commit()
    assert loop.run_previews(db, store.get_settings(db), NOW) == 1
    assert len(calls) == 1


# ---- 管理接口 / admin endpoints ----

def _admin(db):
    u = User(email="admin@t.co", password_hash="x", api_token="tok-admin", role="admin")
    db.add(u)
    db.commit()
    return u


def test_admin_calendar_groups_and_filters(enabled, monkeypatch):
    db = enabled
    _stub_llm(monkeypatch)
    store.upsert_releases(db, [
        _release("r1", values=RETAIL),
        _release("r2", name="Business inventories", values=[{"measure": "business_inventories_mom", "consensus": "0.1"}]),
        _release("low", country="GBR", at=NOW + timedelta(hours=5), name="House prices", family="housing",
                 values=[{"measure": "house_price_asking_mom"}]),
    ], NOW)
    db.commit()
    loop.run_previews(db, store.get_settings(db), NOW)
    admin = _admin(db)
    out = admin_econ.econ_calendar(start=NOW.date(), days=2, minImportance=rules.MEDIUM, db=db, admin=admin)
    assert [g["key"] for g in out["items"]] == ["USA|2026-11-20T15:00|retail-sales"]
    g = out["items"][0]
    # 同一时刻的库存是另一份报告，单独成组（黄色，被筛掉）/ inventories at the same moment is its own (low) group
    assert g["importance"] == rules.HIGH and len(g["releases"]) == 1 and g["primaryMeasure"] == "retail_sales_mom"
    assert g["preview"]["status"] == "ok" and g["preview"]["content"]["title_zh"] == "美国10月零售销售"
    assert g["outcome"] is None
    everything = admin_econ.econ_calendar(start=NOW.date(), days=2, minImportance=rules.LOW, db=db, admin=admin)
    assert len(everything["items"]) == 3


def test_admin_settings_audit_and_validation(db_session):
    db = db_session
    admin = _admin(db)
    out = admin_econ.econ_save_settings(admin_econ.EconSettingsIn(enabled=True, countries=["usa", " gbr "]), db, admin)
    assert out["enabled"] is True and out["countries"] == ["USA", "GBR"]
    with pytest.raises(HTTPException):
        admin_econ.econ_save_settings(admin_econ.EconSettingsIn(countries=["  "]), db, admin)
    from app.models import AdminAuditLog
    assert db.query(AdminAuditLog).filter(AdminAuditLog.field == "setting:econ_calendar").count() == 1


def test_admin_router_requires_admin():
    from app.services.deps import require_admin
    assert any(d.dependency is require_admin for d in admin_econ.router.dependencies)


# ---- 用户端只读接口 / the read-only user endpoint ----

def test_user_calendar_hides_admin_details_and_obeys_the_switch(enabled, monkeypatch):
    from app.routers import econ
    from app.services.deps import get_current_user
    db = enabled
    _stub_llm(monkeypatch)
    monkeypatch.setattr(store, "utcnow", lambda: NOW)
    econ.clear_cache()
    store.upsert_releases(db, [
        _release("r1", values=RETAIL),
        _release("bad", at=NOW + timedelta(hours=4), name="Durable goods", values=[{"measure": "durable_goods_mom", "consensus": "0.5"}]),
    ], NOW)
    db.commit()
    loop.run_previews(db, store.get_settings(db), NOW)
    # 其中一份当作写失败的 / pretend one of them failed
    bad_key = next(r.group_key for r in db.query(EconRelease).all() if r.id == "bad")
    bad = db.query(EconPreview).filter(EconPreview.group_key == bad_key).first()
    if bad is None:
        bad = EconPreview(group_key=bad_key, country="USA", at=NOW + timedelta(hours=4))
        db.add(bad)
    bad.status, bad.error = "failed", "boom"
    user = User(email="u@t.co", password_hash="x", api_token="tok-u")
    db.add(user)
    db.commit()

    out = econ.econ_calendar(start=NOW.date(), days=2, minImportance=rules.LOW, db=db, user=user)
    assert out["public"] is True
    by_key = {g["key"]: g for g in out["items"]}
    ok = by_key["USA|2026-11-20T15:00|retail-sales"]
    # 只带正文：没有模型名、token、失败原因、发布 id / text only, no model, tokens, error or release ids
    assert set(ok["preview"]) == {"status", "content"} and ok["preview"]["content"]["title_zh"]
    assert set(ok["releases"][0]) == {"name", "period"}
    assert by_key[bad_key]["preview"] is None
    # 60 秒内同样的参数走缓存 / the same parameters within 60s come from the cache
    assert econ.econ_calendar(start=NOW.date(), days=2, minImportance=rules.LOW, db=db, user=user) is out

    store.save_settings(db, {"public": False})
    db.commit()
    econ.clear_cache()
    closed = econ.econ_calendar(start=NOW.date(), days=2, minImportance=rules.LOW, db=db, user=user)
    assert closed["public"] is False and closed["items"] == []
    with pytest.raises(HTTPException):
        econ.econ_calendar(start=NOW.date() + timedelta(days=400), days=2, minImportance=rules.LOW, db=db, user=user)
    # 要登录，但不要求管理员 / needs a login, not an admin
    route = next(r for r in econ.router.routes if r.path == "/econ/calendar")
    assert any(d.call is get_current_user for d in route.dependant.dependencies)


# ---- 手动整周生成 + 周五写下一整周 / admin week job + Friday covers next week ----

def test_week_job_writes_every_due_group_in_range_including_released(enabled, monkeypatch):
    db = enabled
    calls = []
    _stub_llm(monkeypatch, calls=calls)
    past = NOW - timedelta(days=1)
    store.upsert_releases(db, [
        _release("old", at=past, status="published", values=[dict(v, actual="0.1") for v in RETAIL]),
        _release("soon", country="CAN", values=RETAIL),
        _release("far", country="GBR", at=NOW + timedelta(days=20), values=RETAIL),   # 范围外 / out of range
    ], NOW)
    db.commit()
    lo = datetime.combine(NOW.date() - timedelta(days=2), datetime.min.time())
    job = loop.run_week_job(lo, lo + timedelta(days=7))
    assert job["total"] == 2 and job["done"] == 2 and job["running"] is False
    assert store.get_status()["weekJob"]["done"] == 2 and not loop.week_job_running()
    # 再跑一次全部命中缓存 / a second run is all cache hits
    assert loop.run_week_job(lo, lo + timedelta(days=7))["total"] == 0 and len(calls) == 2


def test_auto_loop_yields_while_week_job_runs(enabled, monkeypatch):
    db = enabled
    _stub_llm(monkeypatch)
    store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()
    store.update_status(weekJob={"running": True, "startedAt": NOW.isoformat() + "Z"})
    assert loop.run_previews(db, store.get_settings(db), NOW) == 0
    # 30 分钟还没结束的当作已死 / a job older than 30 min counts as dead
    assert loop.run_previews(db, store.get_settings(db), NOW + timedelta(minutes=31)) == 1


def test_friday_horizon_covers_the_whole_next_week():
    fri = datetime(2026, 11, 20, 12, 0)            # 周五 / Friday
    assert previews.horizon_end(fri) == datetime(2026, 11, 30)   # 下周日 22 日开始，到 28 日周六结束 + 1 天余量
    wed = datetime(2026, 11, 18, 12, 0)
    assert previews.horizon_end(wed) == wed + timedelta(days=7)


def test_status_update_merges_other_workers_fields(monkeypatch):
    from app.services import shared_cache
    store.update_status(llmCalls=5, llmDay="x")
    store._status.clear()     # 模拟另一个 worker：本地副本是空的 / another worker with an empty local copy
    store.update_status(weekJob={"running": False})
    st = store.get_status()
    assert st["llmCalls"] == 5 and st["weekJob"] == {"running": False}


def test_admin_generate_week_rejects_a_second_job(enabled, monkeypatch):
    import asyncio as _asyncio
    monkeypatch.setattr(deepseek, "configured", lambda: True)
    store.update_status(weekJob={"running": True, "startedAt": store.utcnow().isoformat() + "Z"})
    with pytest.raises(HTTPException) as e:
        _asyncio.run(admin_econ.econ_generate_week(start=NOW.date(), days=7, admin=None))
    assert e.value.status_code == 409


# ---- DeepSeek 客户端：截断 / 空回复 / 限流都要重试 / client retries truncation, empty replies, 429 ----

class _Resp:
    def __init__(self, status=200, content="", finish="stop"):
        self.status_code = status
        self._p = {"model": "deepseek-flash", "usage": {"prompt_tokens": 10, "completion_tokens": 5},
                   "choices": [{"finish_reason": finish, "message": {"content": content}}]}
        self.text = ""

    def json(self):
        return self._p


def _script(monkeypatch, responses):
    sent = []

    def fake_post(url, json=None, headers=None, timeout=None):
        sent.append(json)
        return responses.pop(0)
    monkeypatch.setattr(deepseek.httpx, "post", fake_post)
    monkeypatch.setattr(deepseek.time, "sleep", lambda s: None)
    monkeypatch.setattr(deepseek.settings, "DEEPSEEK_API_KEY", "sk-test")
    return sent


def test_deepseek_truncated_reply_retries_with_double_budget(monkeypatch):
    sent = _script(monkeypatch, [_Resp(content="", finish="length"), _Resp(content='{"a": 1}')])
    reply = deepseek.chat_json("sys json", "u")
    assert reply.data == {"a": 1} and reply.tokens_out == 10
    assert sent[0]["max_tokens"] == deepseek.DEFAULT_MAX_TOKENS and sent[1]["max_tokens"] == 2 * deepseek.DEFAULT_MAX_TOKENS


def test_deepseek_empty_rate_limited_and_fenced_replies_recover(monkeypatch):
    _script(monkeypatch, [_Resp(content="   "), _Resp(status=429), _Resp(status=503),
                          _Resp(content='```json\n{"ok": true}\n```')])
    assert deepseek.chat_json("sys json", "u").data == {"ok": True}


def test_deepseek_gives_up_after_all_attempts_and_fails_fast_on_bad_key(monkeypatch):
    _script(monkeypatch, [_Resp(content="") for _ in range(deepseek.ATTEMPTS)])
    with pytest.raises(deepseek.DeepSeekError, match="empty reply"):
        deepseek.chat_json("sys json", "u")
    sent = _script(monkeypatch, [_Resp(status=401)])
    with pytest.raises(deepseek.DeepSeekError, match="key"):
        deepseek.chat_json("sys json", "u")
    assert len(sent) == 1


def test_week_job_retries_groups_that_failed_three_times(enabled, monkeypatch):
    db = enabled
    store.upsert_releases(db, [_release("r1", values=RETAIL)], NOW)
    db.commit()

    def boom(*a, **k):
        raise deepseek.DeepSeekError("empty reply")
    monkeypatch.setattr(deepseek, "chat_json", boom)
    for _ in range(3):
        previews.generate(db, "USA|2026-11-20T15:00|retail-sales", db.query(EconRelease).all(), NOW)
        db.commit()
    assert previews.due_groups(db, store.get_settings(db), NOW) == []   # 自动循环不再试 / auto loop gives up
    _stub_llm(monkeypatch)
    lo = datetime.combine(NOW.date(), datetime.min.time())
    assert loop.run_week_job(lo, lo + timedelta(days=1))["done"] == 1


# ---- 同一时刻按报告分组 / one moment split by report ----

def test_same_moment_splits_by_report_but_merges_split_reports(db_session):
    db = db_session
    store.upsert_releases(db, [
        _release("pce", name="Income and spending", family="prices",
                 values=[{"measure": "core_pce_price_index_mom", "consensus": "0.3"}]),
        _release("pce2", name="Income and spending", family="activity",
                 values=[{"measure": "personal_spending_mom", "consensus": "0.4"}]),
        _release("gdp", name="GDP", family="gdp", values=[{"measure": "gdp_qoq", "consensus": "3.4"}]),
        _release("claims", name="Jobless claims", family="labour", values=[{"measure": "initial_claims", "consensus": "199"}]),
        _release("au1", country="AUS", name="Employment statistics", family="labour",
                 values=[{"measure": "employment_change", "consensus": "25"}]),
        _release("au2", country="AUS", name="Unemployment", family="labour",
                 values=[{"measure": "unemployment_rate", "consensus": "4.7"}]),
        _release("pmi1", country="EMU", name="Manufacturing PMI", family="survey"),
        _release("pmi2", country="EMU", name="Services PMI", family="survey"),
    ], NOW)
    db.commit()
    keys = {r.id: r.group_key for r in db.query(EconRelease).all()}
    t = "2026-11-20T15:00"
    assert keys["pce"] == keys["pce2"] == f"USA|{t}|income-and-spending"
    assert keys["gdp"] == f"USA|{t}|gdp" and keys["claims"] == f"USA|{t}|jobless-claims"
    assert keys["au1"] == keys["au2"] == f"AUS|{t}|labour"
    assert keys["pmi1"] == keys["pmi2"] == f"EMU|{t}|pmi"


def test_manual_actual_survives_sync_until_narwhal_delivers(enabled):
    db = enabled
    at = NOW - timedelta(hours=2)
    pending = [dict(v, value_status="pending_capture") for v in RETAIL]
    store.upsert_releases(db, [_release("r1", at=at, values=pending)], NOW - timedelta(hours=1))
    db.commit()
    admin = _admin(db)
    body = admin_econ.ManualActualIn(releaseId="r1", measure="retail_sales_mom", actual="0.5%")
    g = admin_econ.econ_manual_actual(body, db, admin)
    v = next(x for x in g["values"] if x["measure"] == "retail_sales_mom")
    assert v["actual"] == "0.5" and v["source"] == "manual" and "value_status" not in v and g["status"] == "published"
    row = db.get(EconRelease, "r1")
    assert row.has_actual and row.actual_seen_at == NOW
    # Narwhal 仍没有：手填的保留 / Narwhal still pending: the manual value stays
    store.upsert_releases(db, [_release("r1", at=at, values=pending)], NOW)
    db.commit()
    row = db.get(EconRelease, "r1")
    assert row.has_actual and row.status == "published"
    assert next(x for x in store.values_of(row) if x["measure"] == "retail_sales_mom")["actual"] == "0.5"
    # Narwhal 有了：以它为准 / Narwhal delivers: it wins
    real = [dict(v, actual="0.7") for v in RETAIL]
    store.upsert_releases(db, [_release("r1", at=at, status="published", values=real)], NOW)
    db.commit()
    v = next(x for x in store.values_of(db.get(EconRelease, "r1")) if x["measure"] == "retail_sales_mom")
    assert v["actual"] == "0.7" and "source" not in v


def test_manual_actual_validation_and_clear(enabled):
    db = enabled
    store.upsert_releases(db, [_release("r1", at=NOW + timedelta(hours=1), values=RETAIL),
                               _release("r2", at=NOW - timedelta(hours=1), values=RETAIL)], NOW)
    db.commit()
    admin = _admin(db)
    with pytest.raises(HTTPException) as e:
        admin_econ.econ_manual_actual(admin_econ.ManualActualIn(releaseId="r1", measure="retail_sales_mom", actual="1"), db, admin)
    assert e.value.status_code == 400   # 还没公布 / not out yet
    with pytest.raises(HTTPException):
        admin_econ.econ_manual_actual(admin_econ.ManualActualIn(releaseId="r2", measure="retail_sales_mom", actual="abc"), db, admin)
    with pytest.raises(HTTPException) as e:
        admin_econ.econ_manual_actual(admin_econ.ManualActualIn(releaseId="r2", measure="nope", actual="1"), db, admin)
    assert e.value.status_code == 404
    admin_econ.econ_manual_actual(admin_econ.ManualActualIn(releaseId="r2", measure="retail_sales_mom", actual="1"), db, admin)
    g = admin_econ.econ_manual_actual(admin_econ.ManualActualIn(releaseId="r2", measure="retail_sales_mom", actual=None), db, admin)
    assert g["status"] == "scheduled" and not db.get(EconRelease, "r2").has_actual


ISM = [{"measure": "ism_services_pmi", "unit": "index", "consensus": "54.5", "previous": "54.5", "value_status": "pending_capture"},
       {"measure": "ism_services_new_orders", "unit": "index", "consensus": "55.2", "previous": "55.9", "value_status": "pending_capture"},
       {"measure": "ism_services_prices", "unit": "index", "consensus": "72", "previous": "73", "value_status": "pending_capture"}]


def _tv(title, at, actual, previous, country="US"):
    return tradingview.normalize({"title": title, "country": country, "date": at.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                                  "actual": actual, "previous": previous, "forecast": None})


def _fx(name, at, actual, previous, country="US", revised=None):
    return fxstreet.normalize({"name": name, "countryCode": country, "dateUtc": at.strftime("%Y-%m-%dT%H:%M:%SZ"),
                               "actual": actual, "previous": previous, "revised": revised})


def _m(country, at, value, events, learned=None):
    return matcher.match(country, at, value, events, learned)[0]


def test_tradingview_match_is_strict():
    at = NOW - timedelta(hours=1)
    ev = [_tv("ISM Services PMI", at, 55.8, 54.5), _tv("ISM Services New Orders", at, 61.9, 55.9),
          _tv("S&P Global Services PMI Final", at - timedelta(minutes=15), 52.0, 54.5),
          _tv("ISM Services Prices", at, 68.5, 73000)]
    assert _m("USA", at, ISM[0], ev) == "55.8"
    assert _m("USA", at, ISM[1], ev) == "61.9"
    assert _m("USA", at, ISM[2], ev) is None          # 量级不同 / different scale
    assert _m("CAN", at, ISM[0], ev) is None          # 国家不同 / other country
    assert _m("USA", at + timedelta(minutes=30), ISM[0], ev) is None   # 时间不同 / other time
    # 没前值可比：名字完全一致且是指数才收 / no previous: only an exact name on an index
    assert _m("USA", at, {"measure": "ism_services_pmi", "unit": "index"}, ev) == "55.8"
    assert _m("USA", at, {"measure": "ism_services_pmi", "unit": "usd"}, ev) is None


def test_tradingview_fallback_fills_and_narwhal_wins_later(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(hours=1)
    store.upsert_releases(db, [_release("ism", at=at, name="ISM services PMI", values=ISM)], at)
    db.commit()
    asked = []
    monkeypatch.setattr(tradingview, "fetch_events",
                        lambda lo, hi, countries: asked.append(countries) or
                        [_tv("ISM Services PMI", at, 55.8, 54.5), _tv("ISM Services New Orders", at, 61.9, 55.9)])
    out = loop.run_tradingview(db, store.get_settings(db), NOW)
    assert out["filled"] == 2 and asked == [["USA"]]
    row = db.get(EconRelease, "ism")
    vals = {v["measure"]: v for v in store.values_of(row)}
    assert row.has_actual and row.status == "published"
    assert vals["ism_services_pmi"]["actual"] == "55.8" and vals["ism_services_pmi"]["source"] == "tradingview"
    assert "actual" not in vals["ism_services_prices"]
    # 节流：一分钟内不再查 / throttled within a minute
    assert loop.run_tradingview(db, store.get_settings(db), NOW) == {"filled": 0}
    # Narwhal 还是没值：保留 / Narwhal still pending: kept
    store.upsert_releases(db, [_release("ism", at=at, name="ISM services PMI", values=ISM)], NOW)
    db.commit()
    assert {v["measure"]: v for v in store.values_of(db.get(EconRelease, "ism"))}["ism_services_pmi"]["actual"] == "55.8"
    # Narwhal 有了：以它为准 / Narwhal delivers: it wins
    real = [dict({k: x for k, x in v.items() if k != "value_status"}, actual="55.9") for v in ISM]
    store.upsert_releases(db, [_release("ism", at=at, name="ISM services PMI", status="published", values=real)], NOW)
    db.commit()
    v = {v["measure"]: v for v in store.values_of(db.get(EconRelease, "ism"))}["ism_services_pmi"]
    assert v["actual"] == "55.9" and "source" not in v


def test_tradingview_error_does_not_break_the_pass(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(hours=1)
    store.upsert_releases(db, [_release("ism", at=at, name="ISM services PMI", values=ISM)], at)
    db.commit()

    def boom(*a, **k):
        raise tradingview.TradingViewError("down")
    monkeypatch.setattr(tradingview, "fetch_events", boom)
    assert loop.run_tradingview(db, store.get_settings(db), NOW)["filled"] == 0


def test_tradingview_tolerates_a_revised_previous_on_an_exact_name():
    at = NOW - timedelta(minutes=5)
    nfp = {"measure": "nonfarm_payrolls_change", "unit": "thousands", "consensus": "90", "previous": "165"}
    ev = [_tv("Nonfarm Payrolls Change", at, -6, 144)]
    assert _m("USA", at, nfp, ev) == "-6"
    # 名字不完全一致时不容忍 / no tolerance for a fuzzy name
    assert _m("USA", at, nfp, [_tv("Nonfarm Payrolls Private Change", at, -6, 144)]) is None


def test_tradingview_fills_missing_figures_in_a_partly_published_row(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(minutes=5)
    vals = [{"measure": "unemployment_rate", "unit": "percent", "previous": "4.1", "actual": "4.0"},
            {"measure": "nonfarm_payrolls_change", "unit": "thousands", "consensus": "90", "previous": "165"}]
    store.upsert_releases(db, [_release("emp", at=at, name="Employment report", family="labour",
                                        status="published", values=vals)], NOW)
    db.commit()
    monkeypatch.setattr(tradingview, "fetch_events", lambda *a: [_tv("Nonfarm Payrolls Change", at, -6, 144)])
    assert loop.run_tradingview(db, store.get_settings(db), NOW)["filled"] == 1
    v = {x["measure"]: x for x in store.values_of(db.get(EconRelease, "emp"))}
    assert v["nonfarm_payrolls_change"]["actual"] == "-6" and v["unemployment_rate"]["actual"] == "4.0"


def test_loop_is_hot_around_a_release_until_figures_land(enabled):
    db = enabled
    cfg = store.get_settings(db)
    store.upsert_releases(db, [_release("r1", at=NOW + timedelta(seconds=30), values=RETAIL)], NOW)
    db.commit()
    assert loop.is_hot(db, cfg, NOW)                                   # 马上公布 / imminent
    assert not loop.is_hot(db, cfg, NOW - timedelta(minutes=5))        # 还早 / not yet
    later = NOW + timedelta(minutes=3)
    assert loop.is_hot(db, cfg, later)                                 # 刚公布、没值 / just out, missing
    store.upsert_releases(db, [_release("r1", at=NOW + timedelta(seconds=30), status="published",
                                        values=[dict(v, actual="0.6") for v in RETAIL])], later)
    db.commit()
    assert not loop.is_hot(db, cfg, later)                             # 有值了 / landed
    assert not loop.is_hot(db, cfg, NOW + timedelta(minutes=20))


def test_tradingview_previous_breaks_a_name_tie_and_prel_or_years_do_not_block():
    # 2026-12-04 实测：Ivey PMI 与 Ivey PMI s.a 名字归一后相同，靠前值区分；密歇根带 Prel、5 Year
    at = NOW - timedelta(minutes=5)
    ev = [_tv("Ivey PMI", at, 52, 56.4, country="CA"), _tv("Ivey PMI s.a", at, 55.8, 58.3, country="CA"),
          _tv("Michigan Consumer Sentiment Prel", at, 55.7, 51),
          _tv("Michigan Inflation Expectations Prel", at, 3.5, 4.3),
          _tv("Michigan 5 Year Inflation Expectations Prel", at, 3.2, 3.4)]
    assert _m("CAN", at, {"measure": "ivey_pmi", "unit": "index", "previous": "58.3"}, ev) == "55.8"
    assert _m("CAN", at, {"measure": "ivey_pmi_nsa", "unit": "index", "previous": "56.4"}, ev) == "52"
    assert _m("USA", at, {"measure": "consumer_sentiment_michigan", "unit": "balance",
                                         "previous": "51.5"}, ev) == "55.7"
    assert _m("USA", at, {"measure": "inflation_expectations_5y", "unit": "percent",
                                         "previous": "3.5"}, ev) == "3.2"
    # 百分比前值差 0.6 个点，不像修正，拒收 / 0.6 points apart is not a revision
    assert _m("USA", at, {"measure": "inflation_expectations_1y", "unit": "percent",
                                         "previous": "3.7"}, ev) is None
    # 同名两条、前值都对不上：拿不准 / same names, neither previous agrees: ambiguous
    assert _m("CAN", at, {"measure": "ivey_pmi", "unit": "index", "previous": "40"}, ev) is None


# ---- 兜底：FXStreet + 学到的对应表 + 未补清单（2026-12-05）/ fallback: FXStreet, learned map, unfilled list ----

PMI = [{"measure": "services_pmi", "unit": "index", "previous": "52.4", "value_status": "pending_capture"}]


def test_fxstreet_fills_what_tradingview_lacks_and_one_source_down_is_fine(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(hours=1)
    store.upsert_releases(db, [_release("pmi", at=at, name="S&P Global services PMI", values=PMI)], at)
    db.commit()

    def boom(*a, **k):
        raise tradingview.TradingViewError("down")
    monkeypatch.setattr(tradingview, "fetch_events", boom)
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a: [_fx("S&P Global Services PMI", at, 54.1, 52.4)])
    assert loop.run_fallback(db, store.get_settings(db), NOW)["filled"] == 1
    v = store.values_of(db.get(EconRelease, "pmi"))[0]
    assert v["actual"] == "54.1" and v["source"] == "fxstreet"
    assert store.get_status()["fallbackErrors"] == {"tv": "down"}


def test_sources_must_agree_and_revised_previous_counts():
    at = NOW - timedelta(minutes=5)
    value = {"measure": "services_pmi", "unit": "index", "previous": "52.6"}
    fx = _fx("S&P Global Services PMI", at, 54.1, 52.4, revised=52.6)
    assert _m("USA", at, value, [fx]) == "54.1"
    assert matcher.match("USA", at, value, [fx, _tv("S&P Global Services PMI", at, 54.1, 52.6)])[1] == "agree"
    assert matcher.match("USA", at, value, [fx, _tv("S&P Global Services PMI", at, 53.0, 52.6)])[:2] == (None, "conflict")


def test_learned_mapping_is_built_from_narwhal_and_used_later(enabled, monkeypatch):
    db = enabled
    old = NOW - timedelta(days=1)
    odd = [{"measure": "core_inflation_gauge", "unit": "percent", "previous": "2.0", "actual": "2.1"}]
    store.upsert_releases(db, [_release("a", at=old, name="Odd gauge", status="published", values=odd)], NOW)
    new_at = NOW - timedelta(minutes=30)
    pend = [{"measure": "core_inflation_gauge", "unit": "percent", "previous": "2.1", "value_status": "pending_capture"}]
    store.upsert_releases(db, [_release("b", at=new_at, name="Odd gauge", values=pend)], NOW)
    db.commit()
    # 来源标题和我们的名字只沾一点边：按名字补不上，靠学到的 / title barely resembles ours: only learning helps
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a: [_fx("Trimmed Mean Inflation Gauge", old, 2.1, 2.0),
                                                              _fx("Trimmed Mean Inflation Gauge", new_at, 2.3, 2.1)])
    assert _m("USA", new_at, pend[0], [_fx("Trimmed Mean Inflation Gauge", new_at, 2.3, 2.1)]) is None
    out = loop.run_fallback(db, store.get_settings(db), NOW)
    assert out["filled"] == 1
    assert store.live_learned(db) == {"USA|core_inflation_gauge": ["fx|gauge inflation mean trimmed"]}
    assert store.values_of(db.get(EconRelease, "b"))[0]["actual"] == "2.3"


def test_generic_measure_learned_against_many_titles_is_not_trusted():
    at = NOW - timedelta(minutes=5)
    learned = {"USA|bid_to_cover": ["tv|4 auction bid bill cover week", "tv|7y auction bid cover note",
                                    "tv|6 auction bid bill cover month"]}
    ev = [_tv("4-Week Bill Auction Bid to Cover", at, 2.9, None)]
    assert _m("USA", at, {"measure": "bid_to_cover", "unit": "ratio"}, ev, learned) is None


def test_unfilled_list_reports_medium_figures_with_reason(enabled):
    db = enabled
    at = NOW - timedelta(hours=1)
    store.upsert_releases(db, [_release("ism", at=at, name="ISM services PMI", values=ISM)], at)
    db.commit()
    row = db.get(EconRelease, "ism")
    out = loop.run_fallback(db, store.get_settings(db), NOW)
    unfilled = store.get_status()["fallbackUnfilled"]
    assert row.importance >= rules.MEDIUM
    assert out["unfilled"] == len(ISM) and {u["reason"] for u in unfilled} == {"no_event"}
    assert unfilled[0]["id"] == "ism"


# ---- 央行利率决议的名字对应（2026-12-10：SNB 决议两个兜底来源都有值却没填上）----
# Central-bank rate decisions: our policy_rate vs "SNB Interest Rate Decision" (both sources had 0%, nothing filled)

def test_policy_rate_matches_rate_decision_titles():
    from app.services.econ import matcher
    at = datetime(2026, 12, 10, 8, 30)
    evs = [matcher.make_event("tv", "SNB Interest Rate Decision", "CHE", at, "0", "0"),
           matcher.make_event("fx", "SNB Interest Rate Decision", "CHE", at, "0", "0"),
           matcher.make_event("fx", "SNB Monetary Policy Assessment", "CHE", at, None, None)]
    v = {"measure": "policy_rate", "unit": "percent", "previous": "0"}
    assert matcher.match("CHE", at, v, evs) == ("0", "agree", ["fx", "tv"])
    assert sorted(matcher.learn("CHE", at, {**v, "actual": "0"}, evs)) == ["fx|decision interest snb", "tv|decision interest snb"]
    au = [matcher.make_event("tv", "RBA Cash Rate", "AUS", at, "4.6", "4.85")]
    assert matcher.match("AUS", at, {"measure": "cash_rate", "unit": "percent", "previous": "4.85"}, au)[0] == "4.6"
    assert matcher.match("AUS", at, {"measure": "policy_rate", "unit": "percent", "previous": "4.85"}, au)[0] == "4.6"


def test_policy_tokens_keep_other_rates_apart():
    from app.services.econ import matcher
    assert matcher.tokens("deposit_facility_rate") == {"deposit", "facility"}
    assert "policy" not in matcher.tokens("ECB Deposit Facility Rate")
    assert "policy" not in matcher.tokens("Unemployment Rate")
    assert "policy" not in matcher.tokens("Mortgage Rate")
    assert "policy" not in matcher.tokens("30-Year Mortgage Interest Rate")
    assert "policy" not in matcher.tokens("RBA Interest Rate Statement")
    at = datetime(2026, 12, 17, 13, 15)
    evs = [matcher.make_event("tv", "ECB Interest Rate Decision", "EMU", at, "2.15", "2.15"),
           matcher.make_event("tv", "ECB Deposit Facility Rate", "EMU", at, "2.5", "2.5")]
    assert matcher.match("EMU", at, {"measure": "deposit_facility_rate", "unit": "percent", "previous": "2.5"}, evs)[0] == "2.5"


# ---- 2026-12-10 重放审计里兜底补错的真实案例 / real wrong fills found by the replay audit ----

def test_qualifier_words_never_ignored():
    from app.services.econ import matcher
    at = datetime(2026, 11, 25, 13, 30)
    gdp = [matcher.make_event("tv", "GDP Sales QoQ 2nd Est", "USA", at, "2.6", "2.2"),
           matcher.make_event("tv", "GDP Growth Rate QoQ 2nd Est", "USA", at, "4.3", "1.5")]
    # 前值碰巧和「GDP Sales」一样也不能收；真正的 GDP 前值对不上 → 宁可不填
    assert matcher.match("USA", at, {"measure": "gdp_qoq", "unit": "percent", "previous": "2.2"}, gdp)[0] is None
    assert matcher.match("USA", at, {"measure": "gdp_qoq", "unit": "percent", "previous": "1.5"}, gdp)[0] == "4.3"
    au = [matcher.make_event("tv", "GDP Final Consumption QoQ", "AUS", at, "0.6", "0.5")]
    assert matcher.match("AUS", at, {"measure": "gdp_consumption_qoq", "unit": "percent", "previous": "0.5"}, au)[0] is None
    assert matcher.match("AUS", at, {"measure": "gdp_final_consumption_qoq", "unit": "percent", "previous": "0.5"}, au)[0] == "0.6"
    tk = [matcher.make_event("tv", "Tokyo Core CPI YoY", "JPN", at, "2.9", "2.6"),
          matcher.make_event("tv", "Tokyo CPI Ex Food and Energy YoY", "JPN", at, "2.5", "2.6")]
    assert matcher.match("JPN", at, {"measure": "core_core_cpi_yoy", "unit": "percent", "previous": "2.6"}, tk)[0] is None
    jp = [matcher.make_event("fx", "National CPI ex Fresh Food (YoY)", "JPN", at, "2.2", "2.1"),
          matcher.make_event("tv", "Inflation Rate YoY", "JPN", at, "2.3", "2.1"),
          matcher.make_event("tv", "Inflation Rate MoM", "JPN", at, "0.5", "0.4")]
    assert matcher.match("JPN", at, {"measure": "cpi_yoy", "unit": "percent", "previous": "2.1"}, jp)[0] == "2.3"
    assert matcher.match("JPN", at, {"measure": "cpi_mom", "unit": "percent", "previous": "0.4"}, jp)[0] == "0.5"
    rs = [matcher.make_event("tv", "Real Personal Spending MoM", "USA", at, "0.0", "0.1"),
          matcher.make_event("tv", "Personal Spending MoM", "USA", at, "0.3", "0.6")]
    assert matcher.match("USA", at, {"measure": "personal_spending_mom", "unit": "percent", "previous": "0.6"}, rs)[0] == "0.3"


def test_learned_keys_keep_original_tokenisation():
    from app.services.econ import matcher
    assert matcher.title_key("Inflation Rate YoY") == "inflation yoy"
    assert matcher.title_key("SNB Interest Rate Decision") == "decision interest snb"
    assert matcher.title_key("GDP Growth Rate QoQ") == "gdp growth qoq"


def test_thousands_vs_millions_rescaled_only_when_previous_confirms():
    from app.services.econ import matcher
    at = datetime(2026, 12, 1, 15, 0)
    ev = [matcher.make_event("tv", "JOLTs Job Openings", "USA", at, "7.739", "7.525"),
          matcher.make_event("fx", "JOLTS Job Openings", "USA", at, "7.739", "7.523", "7.525")]
    v = {"measure": "job_openings", "unit": "thousands", "previous": "7525"}
    assert matcher.match("USA", at, v, ev)[:2] == ("7739", "agree")
    # 前值换算后也对不上 → 不换算、不填 / previous doesn't match at any scale → nothing
    assert matcher.match("USA", at, {**v, "previous": "6100"}, ev)[0] is None
    # 百分比不换算 / percentages are never rescaled
    pct = [matcher.make_event("tv", "Inflation Rate YoY", "USA", at, "0.003", "0.0025")]
    assert matcher.match("USA", at, {"measure": "cpi_yoy", "unit": "percent", "previous": "2.5"}, pct)[0] is None


# ---- 纠正 Narwhal 旧值（2026-12-10）/ correcting stale Narwhal figures ----

def _mich(at, actual="51"):
    return [{"measure": "consumer_sentiment_michigan", "unit": "index", "previous": "48", "actual": actual},
            {"measure": "inflation_expectations_1y", "unit": "percent", "previous": "4.7", "actual": "4.3"}]


def test_stale_narwhal_corrected_when_two_sources_agree_and_kept_across_syncs(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(hours=2)
    store.upsert_releases(db, [_release("m", at=at, name="Consumer confidence", status="published", values=_mich(at))], NOW)
    db.commit()
    monkeypatch.setattr(tradingview, "fetch_events", lambda *a: [_tv("Michigan Consumer Sentiment Final", at, 51.5, 48.0),
                                                                 _tv("Michigan Inflation Expectations Final", at, 3.7, 4.7)])
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a: [_fx("Michigan Consumer Sentiment Index", at, 51.5, 51.0)])
    loop.run_fallback(db, store.get_settings(db), NOW, force=True)
    vals = {v["measure"]: v for v in store.values_of(db.get(EconRelease, "m"))}
    assert vals["consumer_sentiment_michigan"]["actual"] == "51.5"
    assert vals["consumer_sentiment_michigan"]["corrected_from"] == "51"
    assert vals["inflation_expectations_1y"]["actual"] == "4.3"        # 只有一个来源 → 不改 / one source only
    # Narwhal 下次同步还是 51 → 保留纠正；Narwhal 自己改了 → 以它为准
    store.upsert_releases(db, [_release("m", at=at, name="Consumer confidence", status="published", values=_mich(at))], NOW)
    db.commit()
    assert store.values_of(db.get(EconRelease, "m"))[0]["actual"] == "51.5"
    store.upsert_releases(db, [_release("m", at=at, name="Consumer confidence", status="published", values=_mich(at, "51.6"))], NOW)
    db.commit()
    v0 = store.values_of(db.get(EconRelease, "m"))[0]
    assert v0["actual"] == "51.6" and not v0.get("source")


def test_old_rows_never_corrected(enabled, monkeypatch):
    db = enabled
    at = NOW - timedelta(hours=30)
    store.upsert_releases(db, [_release("o", at=at, name="Consumer confidence", status="published", values=_mich(at))], NOW)
    db.commit()
    monkeypatch.setattr(tradingview, "fetch_events", lambda *a: [_tv("Michigan Consumer Sentiment Final", at, 51.5, 48.0)])
    monkeypatch.setattr(fxstreet, "fetch_events", lambda *a: [_fx("Michigan Consumer Sentiment Index", at, 51.5, 48.0)])
    loop.run_fallback(db, store.get_settings(db), NOW, force=True)
    assert store.values_of(db.get(EconRelease, "o"))[0]["actual"] == "51"
