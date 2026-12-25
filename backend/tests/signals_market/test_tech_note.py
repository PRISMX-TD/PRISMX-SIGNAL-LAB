"""技术评级 AI 解读：状态 → 固定文案、入库缓存、输出检查。/ Tech-rating AI note: caching and output checks."""
import json
from datetime import datetime, timedelta, timezone

import pytest

from app.models import ChartTechNote
from app.services import tech_note
from app.services.econ import deepseek

GOOD = {"zh": "整体偏空，均线强烈偏空，振荡指标中性。", "en": "Overall bearish: moving averages are bearish, oscillators are neutral.",
        "ja": "総合は弱気で、移動平均線は弱気、オシレーターは中立です。", "th": "ภาพรวมขาลง เส้นค่าเฉลี่ยเคลื่อนที่ขาลง ออสซิลเลเตอร์เป็นกลาง",
        "vi": "Tổng thể giảm: đường trung bình động giảm, chỉ báo dao động trung tính."}


class _Reply:
    def __init__(self, data):
        self.data = data
        self.model = "test-model"


@pytest.fixture()
def db(db_session):
    tech_note._failed_at.clear()
    tech_note._inflight.clear()
    tech_note._day_count = 0
    return db_session


def _patch(monkeypatch, data, calls):
    monkeypatch.setattr(deepseek, "configured", lambda: True)

    def fake(system, user, **kw):
        calls.append((json.loads(user), kw))
        if isinstance(data, Exception):
            raise data
        return _Reply(data)

    monkeypatch.setattr(deepseek, "chat_json", fake)


def test_generates_once_then_serves_the_stored_text(db, monkeypatch):
    calls = []
    _patch(monkeypatch, GOOD, calls)
    a = tech_note.get_note(db, 1, 0, 2, 1, 1)
    b = tech_note.get_note(db, 1, 0, 2, 1, 1)
    assert a == GOOD and b == GOOD
    assert len(calls) == 1
    facts, kw = calls[0]
    assert facts == {"overall": "sell", "movingAverages": "strong_sell", "oscillators": "neutral",
                     "rsiZone": "neutral", "trendStrength": "strong"}
    assert kw["temperature"] == 0.0
    assert db.get(ChartTechNote, tech_note.signature(1, 0, 2, 1, 1)).model == "test-model"


def test_no_key_returns_none_without_calling(db, monkeypatch):
    monkeypatch.setattr(deepseek, "configured", lambda: False)
    assert tech_note.get_note(db, 2, 2, 2, 1, 0) is None


@pytest.mark.parametrize("bad", [
    {**GOOD, "zh": "均线偏空，RSI 为 28。"},            # 数字 / digits
    {**GOOD, "en": "We recommend selling now."},        # 给意见 / advice
    {**GOOD, "zh": "建议逢高卖出。"},
    {**GOOD, "zh": "空" * 80},                          # 太长 / too long
    {k: v for k, v in GOOD.items() if k != "vi"},       # 缺语言 / missing language
    {**GOOD, "ja": ""},
    {**GOOD, "zh": "整体偏多，MA 偏多，振荡指标偏多。"},                      # 没用固定叫法 / not the fixed term
    {**GOOD, "vi": "Tổng thể tăng: đường trung bình tăng, dao động kế tăng."},
    {**GOOD, "zh": "整体偏多，均线偏多，振荡指标偏多，两者不一致。"},          # 同向却说分歧 / same side called a disagreement
    {**GOOD, "en": "Overall bullish: moving averages and oscillators are bullish but mixed."},
])
def test_rejects_bad_output_and_backs_off(db, monkeypatch, bad):
    calls = []
    _patch(monkeypatch, bad, calls)
    assert tech_note.get_note(db, 3, 3, 3, 1, 0) is None
    assert tech_note.get_note(db, 3, 3, 3, 1, 0) is None
    assert len(calls) == 1          # 十分钟内不重试 / no retry inside the back-off
    assert db.get(ChartTechNote, tech_note.signature(3, 3, 3, 1, 0)) is None


def test_disagreement_wording_only_when_the_groups_are_opposed(db):
    said = {**GOOD, "zh": "整体偏空，均线强烈偏空，振荡指标偏多，两者方向相反。",
            "en": "Overall bearish: moving averages are strongly bearish, oscillators are bullish, and they point in opposite directions."}
    assert tech_note.clean(said, 0, 3) == said          # 一组偏空一组偏多 / opposite sides
    assert tech_note.clean(said, 3, 0) == said
    assert tech_note.clean(said, 0, 2) is None          # 一组只是中性 / one group merely neutral
    assert tech_note.clean(said, 4, 3) is None          # 同向 / same side
    assert tech_note.clean(GOOD, 0, 2) == GOOD
    assert tech_note.signature(1, 0, 2, 1, 1).startswith(f"v{tech_note.PROMPT_VER}:")


def test_expired_row_is_rewritten_but_kept_when_the_rewrite_fails(db, monkeypatch):
    sig = tech_note.signature(4, 4, 3, 2, 1)
    old = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=tech_note.TTL_DAYS + 1)
    db.add(ChartTechNote(sig=sig, texts_json=json.dumps(GOOD), model="m", prompt_ver=tech_note.PROMPT_VER, created_at=old))
    db.commit()
    calls = []
    _patch(monkeypatch, deepseek.DeepSeekError("down"), calls)
    assert tech_note.get_note(db, 4, 4, 3, 2, 1) == GOOD
    tech_note._failed_at.clear()
    newer = {**GOOD, "zh": "均线与振荡指标一致偏多，趋势较强。"}
    _patch(monkeypatch, newer, calls)
    assert tech_note.get_note(db, 4, 4, 3, 2, 1) == newer


def test_daily_cap(db, monkeypatch):
    calls = []
    _patch(monkeypatch, GOOD, calls)
    monkeypatch.setattr(tech_note, "DAILY_CAP", 1)
    assert tech_note.get_note(db, 0, 0, 0, 0, 0) == GOOD
    assert tech_note.get_note(db, 0, 0, 0, 0, 1) is None
    assert len(calls) == 1


def test_endpoint(monkeypatch):
    # 普通 def 接口跑在线程池里：内存库要用 StaticPool 才是同一个连接
    # The sync endpoint runs in the thread pool, so the in-memory database needs StaticPool
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from app.core.database import Base

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autoflush=False)()
    tech_note._failed_at.clear()
    tech_note._day_count = 0
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.core.database import get_db
    from app.routers import chart_market as cm
    from app.services.deps import get_current_user_id_light

    calls = []
    _patch(monkeypatch, GOOD, calls)
    app = FastAPI()
    app.include_router(cm.router, prefix="/api")
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user_id_light] = lambda: "u1"
    c = TestClient(app)
    ok = {"overall": 1, "ma": 0, "osc": 2, "rsi": 1, "adx": 1}
    r = c.get("/api/chart/tech-note", params=ok)
    assert r.status_code == 200
    assert r.json() == {"sig": tech_note.signature(1, 0, 2, 1, 1), "texts": GOOD}
    assert c.get("/api/chart/tech-note", params={**ok, "overall": 9}).status_code == 422
    assert c.get("/api/chart/tech-note", params={**ok, "rsi": 3}).status_code == 422
    db.close()
    engine.dispose()
