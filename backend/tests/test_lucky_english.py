"""幸运轮盘英文名（rev 63）：期名、奖品名、奖品说明、领取提示各有一份可空的英文版。
空 = 没填，非中文界面也显示中文那一份（前端退回）。迁移是纯 ADD COLUMN，存量行不动。
Lucky-wheel English copies (rev 63): round name, prize name, description and claim hint each get a nullable
English version; empty means none (the frontend falls back to the Chinese one). The migration only adds
columns; existing rows are untouched."""
import json
from datetime import timedelta

import pytest
from sqlalchemy import create_engine, inspect, text

import app.core.database as db_mod
from app.models import LuckyDraw, LuckyPrize, LuckyRound, User
from app.routers import lucky_wheel as router
from app.schemas import LuckyPrizeIn, LuckyPrizesIn, LuckyRoundIn, LuckyRoundPatch
from app.services.lucky import common, prizes, rounds, spin

NEW = {"lucky_wheel_rounds": ("name_en",), "lucky_wheel_prizes": ("name_en", "description_en", "claim_hint_en")}


@pytest.fixture
def admin(db_session):
    u = User(email="admin@t.co", password_hash="x", api_token="tok-admin", role="admin")
    db_session.add(u)
    db_session.commit()
    return u


def _create(db, admin, **kw):
    now = common.utcnow()
    return router.admin_create_round(LuckyRoundIn(name="圣诞期", mode="prob", startsAt=now - timedelta(hours=1),
                                                  endsAt=now + timedelta(days=3), **kw), db, admin)


def test_round_english_name_create_update_clear(db_session, admin):
    r = _create(db_session, admin, nameEn="  Christmas round ")
    assert r["nameEn"] == "Christmas round"
    out = router.admin_update_round(r["id"], LuckyRoundPatch(nameEn="Xmas"), db_session, admin)
    assert out["nameEn"] == "Xmas" and out["name"] == "圣诞期"
    out = router.admin_update_round(r["id"], LuckyRoundPatch(name="新名"), db_session, admin)
    assert out["nameEn"] == "Xmas"                                  # 不传 = 不改 / omitted = unchanged
    out = router.admin_update_round(r["id"], LuckyRoundPatch(nameEn=""), db_session, admin)
    assert out["nameEn"] is None                                    # 空串 = 清空 / "" clears
    row = db_session.get(LuckyRound, r["id"])
    assert rounds.public_out(row, common.utcnow())["nameEn"] is None


def test_prize_english_copies_saved_shown_and_snapshotted(db_session, admin):
    r = _create(db_session, admin, nameEn="Xmas")
    out = router.admin_save_prizes(r["id"], LuckyPrizesIn(mode="prob", prizes=[
        LuckyPrizeIn(name="周边 T 恤", nameEn=" Signal Lab T-shirt ", description="限量", descriptionEn="Limited",
                     kind="custom", claimMode="ticket", claimHint="填尺码", claimHintEn="Tell us your size",
                     probPct=10),
        LuckyPrizeIn(name="谢谢参与", kind="none", probPct=90, claimHintEn="ignored"),
    ]), db_session, admin)
    a, b = out["prizes"]
    assert (a["nameEn"], a["descriptionEn"], a["claimHintEn"]) == ("Signal Lab T-shirt", "Limited", "Tell us your size")
    assert (b["nameEn"], b["descriptionEn"], b["claimHintEn"]) == (None, None, None)   # 非 custom 不存提示 / custom only
    p = db_session.get(LuckyPrize, a["id"])
    pub = prizes.public_out(p)
    assert pub["nameEn"] == "Signal Lab T-shirt" and "claimHintEn" not in pub       # 用户端不给领取设置 / not public
    # 抽奖记录按快照显示，期的英文名单独带上 / draws show the snapshot plus the round's English name
    d = LuckyDraw(user_id=admin.id, round_id=r["id"], ticket_id="t", prize_id=p.id,
                  prize_snapshot=prizes.snapshot(p), request_id="req-12345678", fulfillment_status="pending")
    o = spin.draw_out(d, 0, "圣诞期", "Xmas")
    assert o["prize"]["nameEn"] == "Signal Lab T-shirt" and o["prize"]["claimHintEn"] == "Tell us your size"
    assert o["roundName"] == "圣诞期" and o["roundNameEn"] == "Xmas"
    # 旧快照没有这些键也照常 / an old snapshot without the keys still works
    d.prize_snapshot = json.dumps({"id": p.id, "name": "旧"})
    assert spin.draw_out(d, None, "圣诞期")["prize"]["nameEn"] is None


def test_round_english_name_too_long_is_rejected(db_session, admin):
    from fastapi import HTTPException
    r = _create(db_session, admin)
    row = db_session.get(LuckyRound, r["id"])
    with pytest.raises(HTTPException):
        rounds.update_round(db_session, row, None, None, None, common.utcnow(), "x" * 61)


@pytest.fixture()
def rev62_engine(monkeypatch, tmp_path):
    """rev 62 时的库：轮盘两张表没有英文列，里面各有一行，schema_rev = 62。
    A rev-62 database: the two wheel tables lack the English columns and hold a row each."""
    from sqlalchemy.orm import sessionmaker

    from app.core.database import Base
    import app.models  # noqa: F401

    url = "sqlite:///" + str(tmp_path / "rev62.db").replace("\\", "/")
    eng = create_engine(url, connect_args={"check_same_thread": False})
    Base.metadata.create_all(eng)
    with sessionmaker(bind=eng)() as s:
        s.add(User(id="u1", email="u1@t.co", password_hash="x", api_token="tok-u1"))
        s.commit()
    with eng.begin() as conn:
        for t, cols in NEW.items():
            for c in cols:
                conn.execute(text(f"ALTER TABLE {t} DROP COLUMN {c}"))
        conn.execute(text("INSERT INTO lucky_wheel_rounds (id, name, mode, visible, starts_at, ends_at, created_by) "
                          "VALUES ('r1', '一期', 'prob', 1, '2026-12-01', '2026-12-31', 'u1')"))
        conn.execute(text("INSERT INTO lucky_wheel_prizes (id, round_id, sort_order, name, kind, prob_bp, stock_used, "
                          "archived) VALUES ('p1', 'r1', 0, '谢谢参与', 'none', 10000, 0, 0)"))
        conn.execute(text("INSERT INTO platform_settings (id, key, value) VALUES ('s1', 'schema_rev', '62')"))
    monkeypatch.setattr(db_mod, "engine", eng)
    monkeypatch.setattr(db_mod, "SessionLocal", sessionmaker(bind=eng, autocommit=False, autoflush=False))
    try:
        yield eng
    finally:
        eng.dispose()


def test_rev63_adds_columns_and_keeps_rows(rev62_engine):
    assert db_mod.CURRENT_SCHEMA_REV >= 63
    insp = inspect(rev62_engine)
    assert "name_en" not in {c["name"] for c in insp.get_columns("lucky_wheel_rounds")}
    db_mod._migrate_columns()
    insp = inspect(rev62_engine)
    for t, cols in NEW.items():
        assert set(cols) <= {c["name"] for c in insp.get_columns(t)}
    with rev62_engine.connect() as conn:
        assert conn.execute(text("SELECT name, name_en FROM lucky_wheel_rounds")).all() == [("一期", None)]
        assert conn.execute(text("SELECT name, name_en, description_en FROM lucky_wheel_prizes")).all() \
            == [("谢谢参与", None, None)]
        rev = conn.execute(text("SELECT value FROM platform_settings WHERE key = 'schema_rev'")).scalar()
    assert json.loads(rev) == db_mod.CURRENT_SCHEMA_REV
    db_mod._migrate_columns()                                       # 再跑一次不出错 / idempotent
