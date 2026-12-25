"""审计 2026-12-01 杂项修复的回归用例。/ Regression tests for the 2026-12-01 audit misc fixes.

推送地址归属、行情/信号密钥拆分、行情数据校验、画线品种与总量、分享页限流、漏斗去重、行情请求体上限。
Push endpoint ownership, feed/signal secret split, feed validation, drawing symbol + total cap,
share page rate limit, funnel dedupe, feed body budget.
"""
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.core import admission
from app.core.config import feed_token, settings, signal_webhook_token
from app.main import app
from app.models import PushSubscription, User
from app.routers import chart, chart_drawings as cd, share
from app.routers.notifications import PushSubscribeIn, push_subscribe
from app.services import quotes_store, shared_state

P = "/api"
REAL_P256DH = "B" + "C" * 86
REAL_AUTH = "A" * 22
ENDPOINT = "https://web.push.apple.com/QGx-shared-device"


@pytest.fixture(autouse=True)
def _clean_dedupe_and_jumps():
    def _clear():
        mem = shared_state._memory
        keys = mem.keys(shared_state.PREFIX + "funnel_dedupe:")
        if keys:
            mem.delete(*keys)
        chart._last_mid.clear()
        chart._jump_rejects.clear()
    _clear()
    yield
    _clear()


# ── 1. 推送地址只属于最后注册的账号 / endpoint belongs to the last registrant ──
def _user(db, email):
    u = User(email=email, password_hash="x", api_token=f"tok-{email}", plan="PRO")
    db.add(u)
    db.commit()
    return u


def test_endpoint_moves_to_the_latest_account(db_session):
    a, b = _user(db_session, "a@example.com"), _user(db_session, "b@example.com")
    body = PushSubscribeIn(endpoint=ENDPOINT, keys={"p256dh": REAL_P256DH, "auth": REAL_AUTH})
    push_subscribe(body, db=db_session, current_user=a)
    push_subscribe(body, db=db_session, current_user=b)
    owners = [r.user_id for r in db_session.query(PushSubscription).filter(PushSubscription.endpoint == ENDPOINT)]
    assert owners == [b.id]


# ── 2. 密钥拆分与回落 / secret split with fallback ──
def test_tokens_fall_back_to_ea_token(monkeypatch):
    from app.routers import webhook
    monkeypatch.setattr(settings, "EA_TOKEN", "ea")
    monkeypatch.setattr(settings, "FEED_TOKEN", "")
    monkeypatch.setattr(settings, "SIGNAL_WEBHOOK_TOKEN", "")
    assert feed_token() == "ea" and signal_webhook_token() == "ea"
    assert chart._valid_ea_token("ea")
    monkeypatch.setattr(settings, "FEED_TOKEN", "feed")
    monkeypatch.setattr(settings, "SIGNAL_WEBHOOK_TOKEN", "sig")
    assert chart._valid_ea_token("feed") and not chart._valid_ea_token("ea")
    assert signal_webhook_token() == "sig"
    assert webhook._valid_trend_secret("feed") and not webhook._valid_trend_secret("ea")


# ── 2. 行情数据校验 / feed validation ──
def test_bar_validation():
    ok = {"t": 1, "o": 2.0, "h": 3.0, "l": 1.0, "c": 2.5, "v": 0}
    assert chart._bar_ok(ok)
    assert not chart._bar_ok({**ok, "h": 2.2})          # high < close
    assert not chart._bar_ok({**ok, "l": 2.1})          # low > open
    assert not chart._bar_ok({**ok, "o": 0.0})
    assert not chart._bar_ok({**ok, "c": float("inf")})
    assert not chart._bar_ok({**ok, "v": float("nan")})


def test_feed_symbol_format_and_allowlist(monkeypatch):
    assert chart._feed_symbol_ok("XAUUSD") and chart._feed_symbol_ok("US30#")
    assert not chart._feed_symbol_ok("X AU") and not chart._feed_symbol_ok("<SCRIPT>")
    monkeypatch.setattr(settings, "FEED_SYMBOLS", "XAUUSD, eurusd")
    assert chart._feed_symbol_ok("EURUSD") and not chart._feed_symbol_ok("GBPUSD")


def test_quote_and_series_model_limits():
    for bad in (0, -1, float("nan"), float("inf")):
        with pytest.raises(ValidationError):
            chart.FeedQuote(symbol="XAUUSD", bid=bad, ask=1.0)
    with pytest.raises(ValidationError):
        chart.FeedRequest(mode="tick", series=[{"symbol": "X", "interval": "1"}] * (chart.FEED_MAX_SERIES + 1))
    bar = {"t": 1, "o": 1, "h": 1, "l": 1, "c": 1}
    with pytest.raises(ValidationError):
        chart.FeedSeries(symbol="X", interval="1", bars=[bar] * (chart.FEED_MAX_BARS + 1))


def test_quote_jump_dropped_then_accepted_after_streak():
    assert chart._quote_jump_ok("XAUUSD", 2000, 2000.5)
    assert chart._quote_jump_ok("XAUUSD", 2100, 2100.5)          # 5%: fine
    for _ in range(chart.FEED_QUOTE_JUMP_ACCEPT_AFTER - 1):
        assert not chart._quote_jump_ok("XAUUSD", 4000, 4000.5)  # +90%: dropped
    assert chart._quote_jump_ok("XAUUSD", 4000, 4000.5)          # persistent level: accepted
    assert chart._quote_jump_ok("XAUUSD", 4001, 4001.5)


def test_feed_quotes_endpoint_skips_bad_symbols(monkeypatch):
    monkeypatch.setattr(settings, "EA_TOKEN", "ea")
    monkeypatch.setattr(settings, "FEED_TOKEN", "")
    seen = []

    async def _upd(items):
        seen.extend(items)
        return []
    monkeypatch.setattr(quotes_store, "update_async", _upd)
    r = TestClient(app).post(
        f"{P}/feed/quotes", headers={"X-EA-Token": "ea"},
        json={"data": [{"symbol": "xauusd", "bid": 1.0, "ask": 1.1}, {"symbol": "bad sym", "bid": 1, "ask": 1}]},
    )
    assert r.status_code == 200
    assert [q["symbol"] for q in seen] == ["XAUUSD"]


# ── 3. 画线 / drawings ──
def test_drawings_unknown_symbol_and_total_cap(db_session, monkeypatch):
    monkeypatch.setattr(quotes_store, "get_all", lambda: [{"symbol": "XAUUSD"}])
    assert cd.is_known_symbol(db_session, "XAUUSD.m")
    assert cd.is_known_symbol(db_session, "USOIL")            # alias spelling
    assert not cd.is_known_symbol(db_session, "ZZZZZZ")
    monkeypatch.setattr(quotes_store, "get_all", lambda: [])
    assert cd.is_known_symbol(db_session, "ZZZZZZ")           # cold start fails open

    u = _user(db_session, "draw@example.com")
    monkeypatch.setattr(cd, "DRAWINGS_MAX_TOTAL_BYTES", 100)
    cd.save_drawings(db_session, u.id, "AAA", "x" * 60, 1)
    with pytest.raises(HTTPException) as e:
        cd.save_drawings(db_session, u.id, "BBB", "y" * 60, 1)
    assert e.value.status_code == 413
    cd.save_drawings(db_session, u.id, "AAA", "z" * 90, 1)     # overwriting own row: only others count


# ── 5. 分享页限流 / share page rate limit ──
def test_share_html_page_is_rate_limited():
    assert "app.routers.share.share_image_page" in share.limiter._route_limits


# ── 6. 漏斗去重 / funnel dedupe ──
def test_preview_funnel_counts_once_per_ip(db_session, monkeypatch):
    from app.routers import public_preview
    from app.services.deps import get_db
    calls = []
    monkeypatch.setattr(public_preview, "record_event", lambda db, m, s: calls.append((m, s)))
    monkeypatch.setattr(public_preview, "_require_enabled", lambda db: None)
    monkeypatch.setattr(public_preview.limiter, "enabled", False)
    app.dependency_overrides[get_db] = lambda: db_session
    try:
        c = TestClient(app)
        for _ in range(3):
            assert c.post(f"{P}/public/preview/event", json={"mode": "preview", "step": "view"}).status_code == 204
        c.post(f"{P}/public/preview/event", json={"mode": "preview", "step": "gate"})
    finally:
        app.dependency_overrides.pop(get_db, None)
    assert calls == [("preview", "view"), ("preview", "gate")]


# ── 7. 行情请求体上限 / feed body budget ──
def test_feed_budget_is_its_own_tier():
    assert admission.body_budget(f"{P}/feed/candles") == settings.REQUEST_BODY_FEED_MAX_BYTES == 8 * 1024 * 1024
    assert admission.body_budget(f"{P}/bridge/trade-history") == settings.REQUEST_BODY_BULK_MAX_BYTES
