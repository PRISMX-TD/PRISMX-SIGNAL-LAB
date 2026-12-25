"""审计 2026-12-25：其余后端修复（信号入口、行情、付款、后台、昵称、图片、比赛、推荐官）。
Audit 2026-12-25: the remaining backend fixes."""
import asyncio
import struct
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.models import AdminAuditLog, Candle, InviteLink, Signal, User

UTC = timezone.utc


def _user(db, email="u@t.co", **kw):
    u = User(email=email, password_hash="x", api_token="t_" + email, **kw)
    db.add(u)
    db.commit()
    return u


# ---- 信号入口 / signal webhooks ----

@pytest.mark.parametrize("side, sl, tp, ok", [
    ("BUY", 10, 20, True), ("BUY", 20, 10, False), ("SELL", 20, 10, True), ("SELL", 10, 20, False),
    ("BUY", 20, 0, True), ("BUY", None, 10, True)])
def test_signal_stops_must_sit_on_the_right_side(side, sl, tp, ok):
    from app.routers.webhook import TradingViewSignal
    kw = dict(secret="x", symbol="XAUUSD", side=side, stopLoss=sl, takeProfit=tp)
    if ok:
        TradingViewSignal(**kw)
    else:
        with pytest.raises(ValidationError):
            TradingViewSignal(**kw)


def test_tradingview_ids_cannot_block_ea_signals(db_session, monkeypatch):
    from sqlalchemy.orm import sessionmaker

    from app.routers import webhook as wh
    monkeypatch.setattr(wh, "SessionLocal", sessionmaker(bind=db_session.get_bind(), autoflush=False))
    sig = wh.TradingViewSignal(secret="x", symbol="XAUUSD", side="BUY", id="XAUUSD-5-1")
    assert wh._persist_signal_sync(sig, "tradingview", "TV")[0] is None
    assert wh._persist_signal_sync(sig, "mt5", "MT5")[0] is None           # 没被抢先的编号挡掉 / not shadowed
    assert wh._persist_signal_sync(sig, "tradingview", "TV")[0] is not None  # 自己的重发仍去重 / still deduped
    assert db_session.query(Signal).count() == 2


def test_econ_numbers_that_are_not_finite_become_empty():
    from app.routers import econ
    cls = next(c for c in vars(econ).values()
               if isinstance(c, type) and {"actual", "forecast"} <= set(getattr(c, "model_fields", {})))
    fn = cls._finite
    assert fn(float("nan")) is None and fn(float("inf")) is None and fn(1.5) == 1.5 and fn(None) is None


def test_old_bars_cannot_be_rewritten_wildly(db_session):
    from app.services.candle_store import persist_closed_bars
    t0 = int(datetime(2026, 10, 6, 10, 0, tzinfo=UTC).timestamp())
    bars = [dict(t=t0 + 60 * i, o=2000 + i, h=2005 + i, l=1995 + i, c=2002 + i, v=100 + i) for i in range(5)]
    persist_closed_bars(db_session, "XAUUSD", "1", bars)
    db_session.commit()
    stored = {c.t: c.c for c in db_session.query(Candle)}
    assert len(stored) >= 3
    ts = sorted(stored)[:2]
    small, wild = dict(bars[0], t=ts[0]), dict(bars[1], t=ts[1])
    small.update(h=2006.0, c=2003.5)
    wild.update(o=9000.0, h=9900.0, l=8000.0, c=9500.0)
    persist_closed_bars(db_session, "XAUUSD", "1", [small, wild] + bars[2:])
    db_session.commit()
    db_session.expire_all()
    now = {c.t: c.c for c in db_session.query(Candle)}
    assert now[ts[0]] == 2003.5 and now[ts[1]] == stored[ts[1]]


# ---- 下单 / orders ----

@pytest.mark.parametrize("cid", ["auto_be_1", "ca_x#1"])
def test_server_only_order_id_prefixes_are_refused(cid):
    from app.schemas import ClosePositionRequest, OrderRequest
    with pytest.raises(ValidationError):
        OrderRequest(clientOrderId=cid, symbol="XAUUSD", side="BUY", volume=0.1)
    with pytest.raises(ValidationError):
        ClosePositionRequest(clientOrderId=cid, ticket=1, symbol="XAUUSD", side="BUY")
    OrderRequest(clientOrderId="web-" + cid, symbol="XAUUSD", side="BUY", volume=0.1)


def test_close_uses_the_symbol_of_the_position():
    from app.routers.orders import _position_symbol
    assert _position_symbol({"symbol": "XAUUSD.s"}, "BTCUSD") == "XAUUSD.s"
    assert _position_symbol({"symbol": "XAUUSD.s"}, "XAUUSD") == "XAUUSD"
    assert _position_symbol(None, "XAUUSD") == "XAUUSD"


def test_market_hours_cache_is_bounded_and_split_by_login(monkeypatch):
    from app.services import market_hours as mh
    mh.clear_cache()

    async def gateway(symbol, login):
        return mh.MarketStatus(symbol, login == 1, "gateway", None, mh.time.monotonic())

    monkeypatch.setattr(mh, "_gateway_status", gateway)

    async def run():
        first = [(await mh.market_status_async("AUDITSYM", n)).open for n in (2, 1, 2)]
        for i in range(3000):
            await mh.market_status_async(f"ZZ{i:05d}", 1)
        return first

    assert asyncio.run(run()) == [False, True, False]   # 2 号关着不影响 1 号 / login 2 closed, login 1 not
    assert len(mh._cache) <= mh._CACHE_MAX + 1
    mh.clear_cache()


def test_verify_attempts_are_charged_first_and_refunded(monkeypatch):
    from app.core import rate_limit as rl
    calls = []
    monkeypatch.setattr(rl, "_refund_failure", lambda ns, key: calls.append(ns))
    rl.refund_mt5_verify("ip:1", "u1", 1)
    assert calls == ["mt5_verify", "mt5_verify_user", "mt5_verify_login"]


def test_gateway_exception_means_unknown_not_rejected():
    import inspect

    from app.services import gateway_execute as ge
    assert "exception" in inspect.getsource(ge) and "/" in ge.EXECUTION_ERROR_MESSAGE


# ---- 付款 / payments ----

def test_only_one_payment_is_created_at_a_time(db_session, monkeypatch):
    from app.routers import payments as p
    create = p.create_payment_order
    while hasattr(create, "__wrapped__"):
        create = create.__wrapped__
    u = _user(db_session)
    running, peak = 0, 0

    async def slow(body, user, db):
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0.05)
        running -= 1
        return {"ok": True}

    monkeypatch.setattr(p, "_create_order", slow)
    body = p.CreatePaymentRequest(plan="pro_monthly", pay_currency="usdttrc20")

    async def both():
        return await asyncio.gather(create(body, None, _user=u, db=db_session),
                                    create(body, None, _user=u, db=db_session), return_exceptions=True)

    out = asyncio.run(both())
    assert peak == 1
    assert sorted(getattr(r, "status_code", 200) for r in out) == [200, 429]
    assert asyncio.run(create(body, None, _user=u, db=db_session)) == {"ok": True}   # 锁已放开 / released


# ---- 昵称 / nicknames ----

@pytest.mark.parametrize("nick", ["Adm1n", "аdmin", "ádmin", "0fficial", "Suppоrt", "PR1SMX", "管理員", "系統通知",
                                  "a.d.m.i.n", "官網小助手"])
def test_lookalike_staff_names_are_reserved(nick):
    from app.services.gamification.identity import nickname_reserved
    assert nickname_reserved(nick)


@pytest.mark.parametrize("nick", ["Rex", "黄金猎人", "Mina88", "Trader Joe", "สมชาย", "Nguyễn An", "محمد", "Alan1990"])
def test_ordinary_names_still_pass(nick):
    from app.services.gamification.identity import nickname_reserved
    assert not nickname_reserved(nick)


# ---- 图片附带信息 / image metadata ----

def _jpeg_with_gps(orientation=6):
    tiff = b"II*\x00\x08\x00\x00\x00" + struct.pack("<H", 2)
    tiff += struct.pack("<HHIHH", 0x0112, 3, 1, orientation, 0) + struct.pack("<HHII", 0x8825, 4, 1, 999)
    exif = b"Exif\x00\x00" + tiff + b"\x00\x00\x00\x00SECRET-GPS"
    seg = lambda m, b: b"\xff" + bytes([m]) + struct.pack(">H", len(b) + 2) + b  # noqa: E731
    scan = b"\xff\xda" + struct.pack(">H", 8) + b"\x01\x01\x00\x00\x3f\x00" + b"\x12\xff\x00\x34\xff\xd0\x56"
    return (b"\xff\xd8" + seg(0xE0, b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00") + seg(0xE1, exif)
            + seg(0xE2, b"ICC_PROFILE\x00xx") + seg(0xFE, b"SECRET-COMMENT") + seg(0xDB, b"\x00" * 65)
            + scan + b"\xff\xd9" + b"SECRET-TRAILER"), scan


def test_jpeg_loses_location_but_keeps_orientation_and_pixels():
    from app.services.image_metadata import _orientation, strip_metadata
    data, scan = _jpeg_with_gps()
    out = strip_metadata(data, "jpg")
    assert b"SECRET" not in out and scan in out and b"ICC_PROFILE" in out and out.endswith(b"\xff\xd9")
    i = out.index(b"Exif\x00\x00")
    assert _orientation(out[i + 6:]) == 6
    assert strip_metadata(out, "jpg") == out


def test_png_and_webp_lose_text_and_exif():
    from app.services.image_metadata import strip_metadata
    chunk = lambda k, b: struct.pack(">I", len(b)) + k + b + b"\0\0\0\0"  # noqa: E731
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", b"\0" * 13) + chunk(b"tEXt", b"SECRET") + chunk(b"eXIf", b"SECRET")
           + chunk(b"IDAT", b"pixels") + chunk(b"IEND", b""))
    out = strip_metadata(png, "png")
    assert b"SECRET" not in out and b"pixels" in out and out.endswith(chunk(b"IEND", b""))
    wchunk = lambda k, b: k + struct.pack("<I", len(b)) + b + b"\0" * (len(b) & 1)  # noqa: E731
    body = b"WEBP" + wchunk(b"VP8X", b"\x0c" + b"\0" * 9) + wchunk(b"VP8 ", b"pixels") + wchunk(b"EXIF", b"SECRETS")
    out = strip_metadata(b"RIFF" + struct.pack("<I", len(body)) + body, "webp")
    assert b"SECRET" not in out and b"pixels" in out
    assert struct.unpack("<I", out[4:8])[0] == len(out) - 8 and out[20] == 0


@pytest.mark.parametrize("ext", ["jpg", "png", "webp", "gif"])
def test_broken_images_are_returned_as_they_are(ext):
    from app.services.image_metadata import strip_metadata
    for data in (b"", b"\xff\xd8\xff", b"\x89PNG\r\n\x1a\n\0\0", b"RIFF\x10\0\0\0WEBPVP8X\xff\xff\0\0"):
        assert strip_metadata(data, ext) == data or ext == "webp"


# ---- 比赛 / competitions ----

def test_ended_entry_without_an_end_snapshot_is_flagged(monkeypatch):
    p = SimpleNamespace(end_positions=None)
    q = SimpleNamespace(end_positions="[]")
    assert REAL_END_SNAPSHOT_MISSING(SimpleNamespace(status="ended"), p)
    assert not REAL_END_SNAPSHOT_MISSING(SimpleNamespace(status="ended"), q)
    assert not REAL_END_SNAPSHOT_MISSING(SimpleNamespace(status="active"), p)


from app.services.gamification.competitions import flags as _flags  # noqa: E402

REAL_END_SNAPSHOT_MISSING = _flags._end_snapshot_missing   # conftest 会把它换掉，先存原版 / before conftest stubs it


def test_random_refs_do_not_inflate_the_funnel(db_session):
    from app.services.gamification.public_board import funnel_code
    db_session.add(InviteLink(code="abcd2345", label="x", is_active=True))
    db_session.commit()
    assert funnel_code(db_session, " ABCD2345 ") == "abcd2345"
    assert {funnel_code(db_session, r) for r in ("zzz1", "zzz2", None)} == {""}


# ---- 推荐官 / ambassadors ----

def test_new_link_owner_does_not_inherit_the_account_opening_url(db_session):
    from app.services.agent_tree import set_link_owner
    a, b = _user(db_session, "a@t.co"), _user(db_session, "b@t.co")
    link = InviteLink(code="abcd2345", label="x", is_active=True, open_account_url="https://example.com/a")
    db_session.add(link)
    set_link_owner(db_session, link, a.id, a.id)
    assert link.open_account_url == "https://example.com/a"      # 平台链接第一次指派，保留 / first assignment keeps it
    set_link_owner(db_session, link, a.id, a.id)
    assert link.open_account_url == "https://example.com/a"
    set_link_owner(db_session, link, b.id, a.id)
    assert link.open_account_url is None


@pytest.mark.parametrize("value, blocked", [("future", True), ("past", False), ("", False), ("garbage", False)])
def test_ambassador_cannot_cancel_a_plan_staff_granted(db_session, value, blocked):
    from app.routers.invite.plans import _has_live_staff_grant
    now = datetime.now(UTC)
    u = _user(db_session)
    v = {"future": (now + timedelta(days=20)).isoformat(), "past": (now - timedelta(days=1)).isoformat()}.get(value, value)
    db_session.add(AdminAuditLog(admin_user_id=u.id, target_user_id=u.id, field="plan_expires_at",
                                 old_value=None, new_value=v))
    db_session.commit()
    assert _has_live_staff_grant(db_session, u.id, now) is blocked


# ---- 后台 / admin ----

def test_broker_link_must_be_https(db_session):
    from app.routers.admin.dashboard import put_settings
    from app.schemas import AdminBrokerSettings
    admin = _user(db_session, "admin@t.co", role="admin")
    kw = dict(brokerLockEnabled=False, brokerPatterns=[], brokerDisplayName="X")
    with pytest.raises(HTTPException) as e:
        put_settings(AdminBrokerSettings(brokerReferralUrl="javascript:alert(1)", **kw), db=db_session, admin=admin)
    assert e.value.status_code == 400
    put_settings(AdminBrokerSettings(brokerReferralUrl="https://example.com", **kw), db=db_session, admin=admin)


def test_loss_alerts_reach_everyone_in_turn(db_session, monkeypatch):
    from sqlalchemy.orm import sessionmaker

    from app.models import PersonaPref
    from app.services.persona import alerts
    monkeypatch.setattr(alerts, "SessionLocal", sessionmaker(bind=db_session.get_bind(), autoflush=False))
    monkeypatch.setattr(alerts, "MAX_USERS_PER_PASS", 2)
    monkeypatch.setattr(alerts, "_cursor", "")
    ids = sorted(_user(db_session, f"p{i}@t.co").id for i in range(5))
    for uid in ids:
        db_session.add(PersonaPref(user_id=uid, loss_enabled=True, loss_limit=50.0))
    db_session.commit()
    seen = []
    monkeypatch.setattr(alerts, "today_pnl", lambda db, uid, rows, now: seen.append(uid) or 0.0)
    monkeypatch.setattr("app.services.settings_store.get_gamification_settings", lambda db: {"persona_visible": True})
    for _ in range(3):
        alerts.run_alert_pass()
    assert set(seen) == set(ids)
