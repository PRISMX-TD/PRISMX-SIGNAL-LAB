"""技术评级的 AI 一句话解读（rev 59）。

要解决的是「AI 每次说得不一样」：这里不把行情数字发给模型，只发**评级状态**——总评、均线、振荡
三个档位（各 5 档）、RSI 区间（超卖 / 中间 / 超买）、趋势强弱（ADX 是否 ≥ 25），一共 750 种。
每种状态只生成一次，五种语言一起写进 chart_tech_notes；之后所有品种、所有用户遇到同一种状态都读
同一行，文字完全不变。过了保存期（TTL_DAYS）或提示词版本（PROMPT_VER）变了才重写；重写失败时
继续用旧的。

输出的限制（任何一条不满足就整条作废，前端退回规则生成的句子）：
- 五种语言都要有，每种只能是一句话，长度有上限；
- 不许出现数字（发出去的事实里本来就没有数字，出现了就是编的）；
- 不许出现「建议 / 推荐 / 保证」这类给操作意见的词。

没配 DEEPSEEK_API_KEY、当天生成次数用完、或请求失败时返回 None；失败的状态十分钟内不再重试。

AI one-liner for a technical-rating state. The model never sees market numbers, only the discrete
state (overall / MA / oscillator bands, RSI zone, trend strength — 750 states). Each state is written
once, in five languages, into chart_tech_notes and then served verbatim to every symbol and user until
the row expires or PROMPT_VER changes; a failed rewrite keeps the old text. Replies are rejected
unless every language is present, one sentence, within the length cap, digit-free and free of
advice wording. Returns None without a key, past the daily cap, or on failure (10-minute back-off).
"""
from __future__ import annotations

import json
import logging
import threading
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models import ChartTechNote
from app.services.econ import deepseek

logger = logging.getLogger("prismx.tech_note")

LANGS = ("zh", "en", "ja", "th", "vi")
PROMPT_VER = 1
TTL_DAYS = 30
# 每个 worker 每天最多新写多少条（全部状态也就 750 条）/ new notes per worker per day
DAILY_CAP = 300
FAIL_BACKOFF_SECONDS = 600
MAX_LEN = {"zh": 70, "ja": 90, "en": 200, "th": 200, "vi": 200}

BANDS = ("strong_sell", "sell", "neutral", "buy", "strong_buy")
RSI_ZONES = ("oversold", "neutral", "overbought")
TREND = ("weak_or_ranging", "strong")

# 不许出现的词（给操作意见 / 打包票）。小写比较。/ Advice or promise wording, compared lower-case.
BANNED = (
    "建议", "推荐", "保证", "必涨", "必跌", "稳赚", "应该买", "应该卖", "可以买", "可以卖", "抄底", "入场", "进场",
    "recommend", "should buy", "should sell", "guarantee", "advice", "you should",
    "おすすめ", "推奨", "保証", "買うべき", "売るべき",
    "แนะนำ", "รับประกัน", "ควรซื้อ", "ควรขาย",
    "khuyến nghị", "khuyên", "đảm bảo", "nên mua", "nên bán",
)

_SYSTEM = (
    "You describe the current state of a technical-rating gauge inside a trading app, in ONE short sentence. "
    "You are given only category labels, never numbers: the overall rating, the moving-averages rating, "
    "the oscillators rating (each one of strong_sell, sell, neutral, buy, strong_buy), the RSI zone "
    "(oversold, neutral, overbought) and the trend strength from ADX (strong, weak_or_ranging). "
    "Rules: describe, do not advise. Say what the moving averages and the oscillators lean towards, and add "
    "the RSI zone or the trend strength only when it is not neutral / not weak. Point out when the two groups "
    "disagree. Use the words bullish / bearish / neutral style wording (偏多 / 偏空 / 中性 in Chinese). "
    "Never tell the reader to buy, sell, enter, hold or wait. No predictions, no prices, no digits at all, "
    "no symbol names, no emojis, no line breaks, no quotation marks. Exactly one sentence per language, "
    "at most 40 Chinese characters for zh and at most 25 words for the others. "
    "Write it in five languages: zh (Simplified Chinese), en (English), ja (Japanese), th (Thai), vi (Vietnamese). "
    "Reply with one json object and nothing else, exactly these five string keys, for example: "
    '{"zh": "均线整体偏空，振荡指标中性，下跌趋势较强。", "en": "...", "ja": "...", "th": "...", "vi": "..."}'
)

_lock = threading.Lock()
_inflight: dict[str, threading.Lock] = {}
_failed_at: dict[str, float] = {}
_day = ""
_day_count = 0


def signature(overall: int, ma: int, osc: int, rsi: int, adx: int) -> str:
    return f"v{PROMPT_VER}:{overall}{ma}{osc}{rsi}{adx}"


def facts(overall: int, ma: int, osc: int, rsi: int, adx: int) -> dict:
    return {
        "overall": BANDS[overall],
        "movingAverages": BANDS[ma],
        "oscillators": BANDS[osc],
        "rsiZone": RSI_ZONES[rsi],
        "trendStrength": TREND[adx],
    }


def clean(data: object) -> dict | None:
    """检查模型回复；合格返回五语字典，否则 None。/ Validate a reply; five-language dict or None."""
    if not isinstance(data, dict):
        return None
    out: dict[str, str] = {}
    for lang in LANGS:
        v = data.get(lang)
        if not isinstance(v, str):
            return None
        text = " ".join(v.split()).strip().strip("\"'“”「」")
        if not text or len(text) > MAX_LEN[lang]:
            return None
        if any(ch.isdigit() for ch in text):
            return None
        low = text.lower()
        if any(w in low for w in BANNED):
            return None
        out[lang] = text
    return out


def _fresh(row: ChartTechNote, now: datetime) -> bool:
    if row.prompt_ver != PROMPT_VER:
        return False
    created = row.created_at
    if created is None:
        return False
    if created.tzinfo is not None:
        created = created.astimezone(timezone.utc).replace(tzinfo=None)
    return now - created < timedelta(days=TTL_DAYS)


def _texts(row: ChartTechNote) -> dict | None:
    try:
        data = json.loads(row.texts_json)
    except (TypeError, ValueError):
        return None
    if not isinstance(data, dict) or not all(isinstance(data.get(k), str) and data.get(k) for k in LANGS):
        return None
    return {k: data[k] for k in LANGS}


def _take_budget() -> bool:
    global _day, _day_count
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    with _lock:
        if today != _day:
            _day, _day_count = today, 0
        if _day_count >= DAILY_CAP:
            return False
        _day_count += 1
        return True


def _generate(overall: int, ma: int, osc: int, rsi: int, adx: int) -> tuple[dict | None, str]:
    model = settings.DEEPSEEK_MODEL
    try:
        reply = deepseek.chat_json(
            _SYSTEM, json.dumps(facts(overall, ma, osc, rsi, adx)), max_tokens=600, temperature=0.0,
        )
    except deepseek.DeepSeekError as e:
        logger.warning("tech note failed: %s", e)
        return None, model
    out = clean(reply.data)
    if out is None:
        logger.warning("tech note rejected by output checks: %s", str(reply.data)[:300])
    return out, reply.model


def get_note(db: Session, overall: int, ma: int, osc: int, rsi: int, adx: int) -> dict | None:
    """这种状态的五语解读；没有且生成不了时返回 None。/ The state's note in five languages, or None."""
    sig = signature(overall, ma, osc, rsi, adx)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    row = db.get(ChartTechNote, sig)
    old = _texts(row) if row is not None else None
    if row is not None and old is not None and _fresh(row, now):
        return old
    if not deepseek.configured():
        return old
    with _lock:
        if time.time() - _failed_at.get(sig, 0) < FAIL_BACKOFF_SECONDS:
            return old
        gate = _inflight.setdefault(sig, threading.Lock())
    # 同一种状态同时只生成一次；别的请求先拿旧的（没有就 None，前端有规则句子兜底）
    # One generation per state at a time; other requests take the old text (or None — the client has a fallback)
    if not gate.acquire(blocking=False):
        return old
    try:
        if not _take_budget():
            return old
        texts, model = _generate(overall, ma, osc, rsi, adx)
        if texts is None:
            with _lock:
                _failed_at[sig] = time.time()
            return old
        payload = json.dumps(texts, ensure_ascii=False)
        try:
            if row is None:
                db.add(ChartTechNote(sig=sig, texts_json=payload, model=model, prompt_ver=PROMPT_VER, created_at=now))
            else:
                row.texts_json, row.model, row.prompt_ver, row.created_at = payload, model, PROMPT_VER, now
            db.commit()
        except IntegrityError:
            # 另一个 worker 先写进去了：用它的，保证大家看到同一句 / another worker won: serve its text
            db.rollback()
            other = db.get(ChartTechNote, sig)
            return (_texts(other) if other is not None else None) or texts
        return texts
    finally:
        gate.release()
        with _lock:
            _inflight.pop(sig, None)
