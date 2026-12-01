"""技术评级的 AI 一句话解读（rev 59）。

要解决的是「AI 每次说得不一样」：这里不把行情数字发给模型，只发**评级状态**——总评、均线、振荡
三个档位（各 5 档）、RSI 区间（超卖 / 中间 / 超买）、趋势强弱（ADX 是否 ≥ 25），一共 750 种。
每种状态只生成一次，五种语言一起写进 chart_tech_notes；之后所有品种、所有用户遇到同一种状态都读
同一行，文字完全不变。过了保存期（TTL_DAYS）或提示词版本（PROMPT_VER）变了才重写；重写失败时
继续用旧的。

输出的限制（任何一条不满足就整条作废，前端退回规则生成的句子）：
- 五种语言都要有，每种只能是一句话，长度有上限；
- 不许出现数字（发出去的事实里本来就没有数字，出现了就是编的）；
- 不许出现「建议 / 推荐 / 保证」这类给操作意见的词；
- 必须用每种语言固定的叫法称呼「均线」和「振荡指标」（TERMS，和界面上的标签一致）；
- 只有均线和振荡指标一组偏多、一组偏空时才许说「方向相反」；其中一组只是中性时出现
  「不一致 / 分歧 / 矛盾」这类词就作废（v2 起，v1 把「一组中性」也写成了分歧）。

没配 DEEPSEEK_API_KEY、当天生成次数用完、或请求失败时返回 None；失败的状态十分钟内不再重试。

AI one-liner for a technical-rating state. The model never sees market numbers, only the discrete
state (overall / MA / oscillator bands, RSI zone, trend strength — 750 states). Each state is written
once, in five languages, into chart_tech_notes and then served verbatim to every symbol and user until
the row expires or PROMPT_VER changes; a failed rewrite keeps the old text. Replies are rejected
unless every language is present, one sentence, within the length cap, digit-free, free of
advice wording, uses the fixed per-language names for the two groups (TERMS), and mentions a
disagreement only when one group is on the buy side and the other on the sell side. Returns None without a key, past the daily cap, or on failure (10-minute back-off).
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
PROMPT_VER = 4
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

# 两组指标在每种语言里的固定叫法（和界面标签一致），文案里必须出现。小写比较。
# Fixed per-language names of the two groups (same as the UI labels); a note must contain both. Lower-case.
TERMS = {
    "zh": ("均线", "振荡指标"),
    "en": ("moving averages", "oscillators"),
    "ja": ("移動平均線", "オシレーター"),
    "th": ("เส้นค่าเฉลี่ยเคลื่อนที่", "ออสซิลเลเตอร์"),
    "vi": ("đường trung bình động", "chỉ báo dao động"),
}

# 「两组打架」的说法：只有一组偏多、一组偏空时才许出现。小写比较。
# Disagreement wording, allowed only when the two groups sit on opposite sides. Lower-case.
DISAGREE = (
    "不一致", "分歧", "矛盾", "背离", "相反", "相左", "冲突", "打架",
    "disagree", "conflict", "diverg", "contradict", "opposite", "at odds", "mixed",
    "一致していま", "一致しな", "対立", "乖離", "食い違", "逆方向", "相反",
    "ขัดแย้ง", "สวนทาง", "ไม่สอดคล้อง", "ตรงข้าม", "ตรงกันข้าม",
    "mâu thuẫn", "trái chiều", "trái ngược", "ngược chiều", "bất đồng", "phân kỳ", "không đồng",
)

_SYSTEM = (
    "You describe the current state of a technical-rating gauge inside a trading app, in ONE short sentence. "
    "You are given only category labels, never numbers: the overall rating, the moving-averages rating, "
    "the oscillators rating (each one of strong_sell, sell, neutral, buy, strong_buy), the RSI zone "
    "(oversold, neutral, overbought) and the trend strength from ADX (strong, weak_or_ranging). "
    "Describe, do not advise. Build the sentence from these parts, in this order, skipping a part when its "
    "condition is not met: (1) the overall rating; (2) the moving-averages rating; (3) the oscillators rating; "
    "(4) ONLY when one of the two groups is buy or strong_buy and the other is sell or strong_sell, that the two "
    "groups point in opposite directions; (5) the RSI zone, ONLY when it is oversold or overbought; "
    "(6) that the trend is strong, ONLY when trendStrength is strong. "
    "A neutral group is not a disagreement: when either group is neutral, state it as neutral and never use "
    "words such as disagree, diverge, conflict, mixed or contradict. Never mention a weak trend or a neutral RSI. "
    "Use ONLY the fixed wording below, the same every time, and no synonyms. "
    "zh: 整体 / 均线 / 振荡指标; strong_buy 强烈偏多, buy 偏多, neutral 中性, sell 偏空, strong_sell 强烈偏空; "
    "opposite directions 方向相反; RSI 处于超买区 / RSI 处于超卖区; strong trend 趋势较强. "
    "en (always this exact shape: Overall <rating>: moving averages are <rating>, oscillators are <rating>, "
    "then any further parts, with a comma between parts and the word and before the last part; never write "
    "Overall is, never drop are): overall / moving averages / oscillators; strongly bullish, bullish, neutral, "
    "bearish, strongly bearish; "
    "the two groups point in opposite directions; RSI is overbought / RSI is oversold; the trend is strong. "
    "ja (ONE sentence: only the final clause takes the polite です・ます ending, earlier clauses are joined with "
    "で or 、 and never end in です or ます): 総合 / 移動平均線 / オシレーター; 強い強気, 強気, 中立, 弱気, 強い弱気; "
    "両者は逆方向 (as the final clause 両者は逆方向です); RSI は買われすぎ / RSI は売られすぎ; トレンドは強い (final clause トレンドは強いです). "
    "th: ภาพรวม / เส้นค่าเฉลี่ยเคลื่อนที่ / ออสซิลเลเตอร์; ขาขึ้นแรง, ขาขึ้น, เป็นกลาง, ขาลง, ขาลงแรง; "
    "ชี้สวนทางกัน; RSI อยู่ในโซน Overbought / RSI อยู่ในโซน Oversold; แนวโน้มแข็งแรง. "
    "vi: tổng thể / đường trung bình động / chỉ báo dao động; tăng mạnh, tăng, trung tính, giảm, giảm mạnh; "
    "trái chiều nhau; RSI ở vùng quá mua / RSI ở vùng quá bán; xu hướng mạnh. "
    "Never tell the reader to buy, sell, enter, hold or wait. No predictions, no prices, no digits at all, "
    "no symbol names, no emojis, no line breaks, no quotation marks. Exactly one sentence per language, "
    "at most 40 Chinese characters for zh and at most 25 words for the others. "
    "Write it in five languages: zh (Simplified Chinese), en (English), ja (Japanese), th (Thai), vi (Vietnamese). "
    "Reply with one json object and nothing else, exactly these five string keys. Example for overall sell, "
    "moving averages strong_sell, oscillators neutral, RSI neutral, trend strong: "
    '{"zh": "整体偏空，均线强烈偏空，振荡指标中性，趋势较强。", '
    '"en": "Overall bearish: moving averages are strongly bearish, oscillators are neutral, and the trend is strong.", '
    '"ja": "総合は弱気で、移動平均線は強い弱気、オシレーターは中立、トレンドは強いです。", '
    '"th": "ภาพรวมขาลง เส้นค่าเฉลี่ยเคลื่อนที่ขาลงแรง ออสซิลเลเตอร์เป็นกลาง และแนวโน้มแข็งแรง", '
    '"vi": "Tổng thể giảm: đường trung bình động giảm mạnh, chỉ báo dao động trung tính và xu hướng mạnh."}'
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


def opposed(ma: int, osc: int) -> bool:
    """均线和振荡指标是否一组偏多、一组偏空。/ Whether the two groups sit on opposite sides."""
    return (ma < 2 < osc) or (osc < 2 < ma)


def clean(data: object, ma: int = 2, osc: int = 2) -> dict | None:
    """检查模型回复；合格返回五语字典，否则 None。/ Validate a reply; five-language dict or None."""
    may_disagree = opposed(ma, osc)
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
        if not all(term in low for term in TERMS[lang]):
            return None
        if not may_disagree and any(w in low for w in DISAGREE):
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
    out = clean(reply.data, ma, osc)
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
        # 审计 2026-12-01：调 DeepSeek 可能要好几秒，先结束这次只读事务，把连接还给连接池，
        # 别让一个慢请求一直占着数据库连接（池子小，几个并发就能把别的接口卡住）。写库时会重新取连接。
        # Audit 2026-12-01: the DeepSeek call can take seconds; end the read-only transaction first
        # so the pooled connection goes back instead of being held across the LLM call (the pool is
        # small). The write below checks a connection out again.
        db.rollback()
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
