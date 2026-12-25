"""周小结 AI 点评：周一写上周、开关关着不写、没平仓不调模型、只发匿名数字、报告里挂上点评。
Weekly digest AI comment: written Monday for last week, gated by the switch, anonymous facts only."""
import json
from datetime import datetime, timedelta, timezone

from app.core.config import settings
from app.models import PersonaWeekComment
from app.services.econ import deepseek
from app.services.persona import ai_comment, service, week_ai
from test_persona import _admin_settings, _trade, _user  # noqa: F401

UTC = timezone.utc
MON = datetime(2026, 11, 30, tzinfo=UTC)          # 周一 / a Monday
LAST = MON - timedelta(days=7)
FULL = {lang: f"week {lang}" for lang in ai_comment.LANGS}


def _week_of_trades(db, u, start, base, n=6):
    for i in range(n):
        _trade(db, u, base + i, start + timedelta(days=i % 4, hours=2 + i), profit=12.0 if i % 2 else -5.0)
    db.commit()


def _fake_deepseek(monkeypatch, seen):
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", "k")

    def fake(system, user, **kw):
        seen.append((system, user))
        return deepseek.DeepSeekReply(FULL, "deepseek-flash", 10, 20)

    monkeypatch.setattr(deepseek, "chat_json", fake)


def _loop(db_session, monkeypatch):
    from app.services.persona import loop
    monkeypatch.setattr(loop, "SessionLocal", lambda: db_session)
    monkeypatch.setattr(db_session, "close", lambda: None)
    return loop


def test_pass_off_by_default_and_waits_until_monday_0030(db_session, monkeypatch):
    loop = _loop(db_session, monkeypatch)
    assert loop.run_week_pass(MON + timedelta(hours=1))["off"]
    _admin_settings(db_session, persona_week_ai=True)
    assert loop.run_week_pass(MON + timedelta(minutes=10))["waiting"]


def test_pass_writes_last_week_once(db_session, monkeypatch):
    loop = _loop(db_session, monkeypatch)
    seen = []
    _fake_deepseek(monkeypatch, seen)
    _admin_settings(db_session, persona_week_ai=True)
    active = _user(db_session, "w1@t.co", "tok_w1", nickname="secret-nick")
    idle = _user(db_session, "w2@t.co", "tok_w2")
    _week_of_trades(db_session, active, LAST + timedelta(hours=1), 7000)
    _week_of_trades(db_session, active, LAST - timedelta(days=6), 7100)      # 前一周，用来对比 / week before
    _week_of_trades(db_session, idle, LAST - timedelta(days=6), 7200)        # 上周没平仓 / nothing last week

    res = loop.run_week_pass(MON + timedelta(hours=1))
    assert res == {"week": "2026-11-23", "written": 1, "done": True}
    rows = {r.user_id: r for r in db_session.query(PersonaWeekComment).all()}
    assert rows[active.id].ai_status == "ok" and json.loads(rows[active.id].comment_json) == FULL
    assert rows[idle.id].ai_status == "empty" and rows[idle.id].comment_json is None
    assert len(seen) == 1                                                    # 没平仓的人不调模型
    sent = json.loads(seen[0][1])
    assert sent["week"]["trades"] == 6 and sent["previousWeek"]["trades"] == 6
    assert "byMarketAtEntry" in sent
    for secret in (active.id, "w1@t.co", "secret-nick", "2026-11"):
        assert secret not in seen[0][1]
    # 第二轮：水位已记，不再写 / second pass: watermark set, nothing new
    assert loop.run_week_pass(MON + timedelta(hours=2))["done"]
    assert len(seen) == 1


def test_failed_reply_is_stored_as_failed(db_session, monkeypatch):
    monkeypatch.setattr(settings, "DEEPSEEK_API_KEY", "k")
    monkeypatch.setattr(deepseek, "chat_json", lambda *a, **k: deepseek.DeepSeekReply({"zh": "只有中文"}, "m", 1, 1))
    u = _user(db_session, "w3@t.co", "tok_w3")
    _week_of_trades(db_session, u, LAST + timedelta(hours=1), 7300)
    row = week_ai.write_user(db_session, u.id, LAST)
    assert row.ai_status == "failed" and row.comment_json is None


def test_live_report_shows_comment_on_last_week_only(db_session, monkeypatch):
    seen = []
    _fake_deepseek(monkeypatch, seen)
    u = _user(db_session, "w4@t.co", "tok_w4")
    _week_of_trades(db_session, u, LAST + timedelta(hours=1), 7400)
    _week_of_trades(db_session, u, MON + timedelta(hours=1), 7500, n=3)
    week_ai.write_user(db_session, u.id, LAST)
    rep = service.report_for(db_session, u.id, "2026-12", MON + timedelta(days=2))
    by_start = {w["start"]: w for w in rep["weeks"]}
    assert by_start["2026-11-23"]["comment"] == FULL
    assert by_start["2026-11-30"]["comment"] is None


def test_prompt_says_last_week_and_uses_app_labels():
    """模型曾把上周说成「本周」、把盘整写成「区间单」：提示词里写死叫法。
    The model once said 'this week' and invented a label for range; the prompt pins both."""
    for text in (week_ai._SYSTEM,):
        assert "上周" in text and "never 'this week'" in text
    for text in (week_ai._SYSTEM, ai_comment._SYSTEM):
        assert "盘整" in text and "提前跑" in text and "Never turn a statistic" in text
