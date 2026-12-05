"""公布值兜底来源：TradingView 公开的财经日历 JSON（2026-12-04）。

Narwhal 偶尔一直 pending_capture 不给公布值（例：2026-12-03 美国 ISM 服务业 PMI）。已过公布时间、还没有公布值
的发布，去 TradingView 的 economic-calendar 接口按「同国家、同时刻、指标名相近」找对应事件，拿它的 actual。
免费、无需密钥。只补公布值，不动预期 / 前值；Narwhal 之后有了值会以 Narwhal 为准（store.KEPT_SOURCES）。

匹配从严，宁可漏不可错：
- 国家一致、时刻相差 ≤ 10 分钟；
- 指标名分词后的重合度 ≥ 0.75，且最佳候选唯一；
- 两边都有前值时，前值要一致（容差 0.5%，也顺带挡住了单位 / 量级不同）；名字完全一致的容忍前值修正（差 ≤ 50%）；
  没有前值可比时，只接受名字完全对上、单位是百分比或指数的。

Fallback source for actuals: TradingView's public economic-calendar JSON. Releases past their time
without an actual are matched by country, time (±10 min) and measure-name similarity; when both sides
carry a previous value it must agree. Strict on purpose: a miss is better than a wrong number.
Blocking; run in a thread pool.
"""
import logging
import re
from datetime import datetime, timedelta, timezone

import httpx

logger = logging.getLogger("prismx.econ")

URL = "https://economic-calendar.tradingview.com/events"
TIMEOUT = httpx.Timeout(20.0, connect=8.0)
HEADERS = {"Origin": "https://www.tradingview.com", "Referer": "https://www.tradingview.com/",
           "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                         "Chrome/131.0 Safari/537.36"}

# Narwhal 三位代码 → TradingView 两位代码 / Narwhal alpha-3 → TradingView alpha-2
COUNTRY = {"USA": "US", "EMU": "EU", "DEU": "DE", "FRA": "FR", "ITA": "IT", "ESP": "ES", "GBR": "GB",
           "JPN": "JP", "CAN": "CA", "AUS": "AU", "NZL": "NZ", "CHE": "CH", "CHN": "CN"}

TIME_TOLERANCE = timedelta(minutes=10)
MIN_SCORE = 0.75
PREV_TOLERANCE = 0.005

_SYN = {"mm": "mom", "yy": "yoy", "qq": "qoq", "n": "services", "mfg": "manufacturing", "idx": "index",
        "unemp": "unemployment", "svcs": "services", "comp": "composite"}
_DROP = {"final", "prelim", "preliminary", "prel", "flash", "advance", "sa", "nsa", "the", "of", "and", "s", "a",
         "r", "index", "rate", "change", "total"}
# 出处词：TradingView 标题里常带（「Michigan …」），我们的指标名没有时不算多出来的词
# Source words TradingView titles carry ("Michigan …"); not counted as extra when our name lacks them
_NOISE = {"michigan", "umich"}


class TradingViewError(Exception):
    pass


def tokens(text: str | None) -> set[str]:
    text = re.sub(r"(\d+)[\s-]*years?\b", r"\1y", (text or "").lower())   # 「5 Year」→ 5y
    words = re.split(r"[^a-z0-9]+", text.replace("m/m", "mm").replace("y/y", "yy")
                     .replace("q/q", "qq").replace("non-manufacturing", "services"))
    out = {_SYN.get(w, w) for w in words if w}
    return {w for w in out if w not in _DROP}


def _num(x) -> float | None:
    if x is None or x == "":
        return None
    try:
        return float(str(x).replace(",", "").rstrip("%"))
    except ValueError:
        return None


def _same(a: float, b: float) -> bool:
    return abs(a - b) <= max(abs(a), abs(b), 1e-9) * PREV_TOLERANCE + 1e-9


# 前值修正容差（2026-12-04 收紧）：相对差 ≤ 20%；百分比类再要求绝对差 ≤ 0.3 个百分点
# Revision tolerance: relative ≤ 20 %; percent figures also within 0.3 points
REVISION_TOLERANCE = 0.2
PERCENT_REVISION_ABS = 0.3


def _revision(a: float, b: float, unit: str | None = None) -> bool:
    diff = abs(a - b)
    if diff > max(abs(a), abs(b)) * REVISION_TOLERANCE + 1e-9:
        return False
    return unit != "percent" or diff <= PERCENT_REVISION_ABS + 1e-9


def _fmt(x: float) -> str:
    s = f"{x:.6f}".rstrip("0").rstrip(".")
    return "0" if s in ("-0", "") else s


def fetch_events(start: datetime, end: datetime, countries: list[str]) -> list[dict]:
    """[start, end] 内这些国家（三位代码）的事件。/ Events in [start, end] for these alpha-3 countries."""
    codes = sorted({COUNTRY[c] for c in countries if c in COUNTRY})
    if not codes:
        return []
    params = {"from": start.strftime("%Y-%m-%dT%H:%M:%S.000Z"), "to": end.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
              "countries": ",".join(codes)}
    try:
        resp = httpx.get(URL, params=params, headers=HEADERS, timeout=TIMEOUT)
    except httpx.HTTPError as exc:
        raise TradingViewError(f"无法连接 TradingView / could not reach TradingView: {exc}") from exc
    if resp.status_code >= 400:
        raise TradingViewError(f"TradingView 返回 {resp.status_code}")
    try:
        data = resp.json()
    except ValueError as exc:
        raise TradingViewError("TradingView 返回的不是 JSON / non-JSON response") from exc
    result = data.get("result") if isinstance(data, dict) else None
    if not isinstance(result, list):
        raise TradingViewError("TradingView 返回格式异常 / unexpected response shape")
    return [e for e in result if isinstance(e, dict)]


def _event_at(e: dict) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(e.get("date")).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt.astimezone(timezone.utc).replace(tzinfo=None) if dt.tzinfo else dt


def match(country: str, at: datetime, value: dict, events: list[dict]) -> str | None:
    """给一项指标找 TradingView 上的公布值，找不到或拿不准返回 None。
    候选：同国家、时刻差 ≤ 10 分钟、有公布值，名字重合度 ≥ 0.75（前值完全一致时放宽到 ≥ 0.5）。
    排序：前值一致的优先，再按重合度、多余词少；最好的两个并列就放弃（例：Ivey PMI 与 Ivey PMI s.a
    名字一样，靠前值 56.4 / 58.3 区分）。采用条件：前值一致；或标题没有多余词、前值只差修正幅度；
    或没前值可比时名字完全一致且是百分比 / 指数。
    The TradingView actual for one figure, or None when there is no confident match. Candidates
    need ≥ 0.75 name overlap (≥ 0.5 when the previous agrees); ranking prefers an agreeing previous,
    then overlap, then fewer extra words; a tie means give up. Accepted when the previous agrees, or
    the title has no extra words and the previous differs only by a plausible revision, or (no
    previous to compare) the name is exact on a percent / index figure."""
    code = COUNTRY.get(country)
    base_want = tokens(value.get("measure"))
    if not code or not base_want:
        return None
    unit = value.get("unit") or ""
    ours_prev = _num(value.get("previous"))
    ranked: list[tuple[tuple, dict]] = []
    for e in events:
        if e.get("country") != code or _num(e.get("actual")) is None:
            continue
        eat = _event_at(e)
        if eat is None or abs(eat - at) > TIME_TOLERANCE:
            continue
        have = tokens(e.get("title"))
        if not have:
            continue
        want = set(base_want)
        # 「1y」：TradingView 一年期标题不写年份 / one-year titles carry no year
        if "1y" in want and not any(re.fullmatch(r"\d+y", w) for w in have):
            want.discard("1y")
        have = have - (_NOISE - want)
        if not want:
            continue
        score = len(want & have) / len(want)
        extra = len(have - want)
        their_prev = _num(e.get("previous"))
        prev_ok = ours_prev is not None and their_prev is not None and _same(ours_prev, their_prev)
        if score < MIN_SCORE and not (prev_ok and score >= 0.5):
            continue
        ranked.append(((prev_ok, score, -extra), {"e": e, "score": score, "extra": extra, "prev_ok": prev_ok,
                                                   "their_prev": their_prev}))
    if not ranked:
        return None
    ranked.sort(key=lambda t: t[0], reverse=True)
    if len(ranked) > 1 and ranked[1][0] == ranked[0][0]:
        return None   # 两个一样好的候选，拿不准 / ambiguous
    best = ranked[0][1]
    clean = best["score"] >= MIN_SCORE and best["extra"] == 0
    their_prev = best["their_prev"]
    if best["prev_ok"]:
        pass
    elif ours_prev is not None and their_prev is not None:
        if not (clean and _revision(ours_prev, their_prev, unit)):
            return None
    elif not (best["score"] == 1.0 and best["extra"] == 0 and unit in ("percent", "index")):
        return None
    return _fmt(float(_num(best["e"].get("actual"))))
