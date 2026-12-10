"""周小结的 AI 点评（2026-12-10）。每周一给上周有实盘平仓的用户写一段，存进 persona_week_comments。

- 只写已经结束的那一周（周一到周日，UTC）；本周还在变，不写。
- 和月报点评同一条 DeepSeek 链路、同样的隐私口径：只发匿名汇总数字（上周成绩、标签次数、做得最多的
  品种、最好和最差那天的盈亏、开仓时的行情，以及前一周的成绩做对比），不发账号、昵称、单号、日期。
- 后台开关 persona_week_ai 默认关；没配 DEEPSEEK_API_KEY 时也不写。写失败记 failed，不重试。

Weekly digest AI comment: written every Monday for last week's active users, stored per user and week.
Same DeepSeek client and privacy rules as the monthly comment (anonymous aggregates only).
"""
from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta

from app.core.config import settings
from app.models import Order, PersonaWeekComment
from app.services.econ import deepseek
from app.services.persona import engine, regime
from app.services.persona.ai_comment import GLOSSARY, LANGS
from app.services.persona.positions import load_positions

logger = logging.getLogger("prismx.persona.ai")

_SYSTEM = (
    "You write a very short comment on LAST WEEK's results of a retail trader inside a trading app. "
    "The trader reads it during the current week, so always call it 'last week' (zh 上周, ja 先週, "
    "th สัปดาห์ที่แล้ว, vi tuần trước), never 'this week'. "
    "You get anonymous aggregate numbers for last week ('week') and the week before it ('previousWeek'). "
    "Write like a frank, friendly coach: 2 or 3 short sentences, name the one thing that stood out most "
    "last week (good or bad) and one concrete habit to try this week, each tied to a number you were given. "
    "'byMarketAtEntry' tells whether trades were opened with the trend ('with'), against it ('against') "
    "or in a range ('range'); 'nodata' means unknown, ignore it. "
    + GLOSSARY +
    "No investment advice, no market predictions, no symbols to buy or sell, no promises of profit, "
    "no emojis, no headings, no lists. Do not invent numbers. "
    "Return the same comment in five languages: zh (Simplified Chinese, plain everyday wording), "
    "en (English), ja (Japanese), th (Thai), vi (Vietnamese). "
    "Reply with one json object and nothing else, exactly these five string keys, for example: "
    '{"zh": "……", "en": "...", "ja": "...", "th": "...", "vi": "..."}'
)

_ROW = ("key", "trades", "wins", "profit")


def facts(digest: dict, prev: dict | None, regime_rows: list[dict]) -> dict:
    """发给模型的匿名事实（不含日期）。/ Anonymous facts sent to the model (no dates)."""
    top = digest.get("topSymbol")
    day = lambda d: round(d["profit"], 2) if d else None  # noqa: E731
    return {
        "week": digest.get("summary"),
        "tags": {k: v for k, v in (digest.get("tags") or {}).items() if v},
        "topSymbol": {k: top[k] for k in _ROW} if top else None,
        "bestDayProfit": day(digest.get("bestDay")),
        "worstDayProfit": day(digest.get("worstDay")),
        "byMarketAtEntry": [{k: r[k] for k in _ROW} for r in regime_rows],
        "previousWeek": (prev or {}).get("summary"),
    }


def generate(f: dict) -> tuple[dict | None, str]:
    model = settings.DEEPSEEK_MODEL
    if not deepseek.configured():
        return None, model
    try:
        reply = deepseek.chat_json(_SYSTEM, json.dumps(f, ensure_ascii=False), temperature=0.5)
    except deepseek.DeepSeekError as e:
        logger.warning("week comment failed: %s", e)
        return None, model
    data = reply.data
    out = {lang: (data.get(lang) if isinstance(data.get(lang), str) else "").strip()[:600] for lang in LANGS}
    if not all(out.values()):
        logger.warning("week comment missing languages: %s", [k for k, v in out.items() if not v])
        return None, reply.model
    return out, reply.model


def candidate_users(db, start: datetime, end: datetime) -> list[str]:
    """上周可能有实盘平仓的人：开仓窗口内下过实盘单的。/ Users with real orders that could close last week."""
    from app.services.gamification.stats import REAL
    from app.services.persona.positions import OPEN_LOOKBACK_DAYS
    since = (start - timedelta(days=OPEN_LOOKBACK_DAYS)).replace(tzinfo=None)
    ids = {u for (u,) in db.query(Order.user_id).filter(
        Order.trade_mode == REAL, Order.created_at >= since, Order.created_at < end.replace(tzinfo=None),
    ).distinct().all()}
    return sorted(i for i in ids if i)


def write_user(db, user_id: str, start: datetime) -> PersonaWeekComment:
    """给一个人写上周（start 起 7 天）的点评，存一行。/ Write and store one user's comment for that week."""
    end = start + timedelta(days=7)
    window = load_positions(db, user_id, end - timedelta(days=engine.WINDOW_DAYS), end)
    tags = engine.trade_tags(window)
    digest = engine.week_digest(window, tags, start, end)
    row = PersonaWeekComment(user_id=user_id, week_start=start.date().isoformat())
    if not digest["summary"]["trades"]:
        row.ai_status = "empty"
    else:
        prev = engine.week_digest(window, tags, start - timedelta(days=7), start)
        week_ps = [p for p in window if not p.unrealized and start <= p.close_at < end]
        try:
            with db.begin_nested():
                rows = engine.breakdowns(week_ps, regime.position_regimes(db, week_ps)).get("regime") or []
        except Exception:  # noqa: BLE001 —— 行情算不出就不带 / regime is optional
            logger.exception("week regime failed")
            rows = []
        comment, model = generate(facts(digest, prev if prev["summary"]["trades"] else None, rows))
        row.ai_model = model
        row.ai_status = "ok" if comment else "failed"
        row.comment_json = json.dumps(comment, ensure_ascii=False) if comment else None
    db.add(row)
    db.commit()
    return row


def comments_for(db, user_id: str, week_starts: list[str]) -> dict:
    """{week_start: {lang: text}}，只给写成功的。/ Stored comments that succeeded."""
    rows = (db.query(PersonaWeekComment)
              .filter(PersonaWeekComment.user_id == user_id, PersonaWeekComment.week_start.in_(week_starts),
                      PersonaWeekComment.ai_status == "ok")
              .all())
    out = {}
    for r in rows:
        try:
            out[r.week_start] = json.loads(r.comment_json or "null")
        except ValueError:
            continue
    return {k: v for k, v in out.items() if isinstance(v, dict)}
