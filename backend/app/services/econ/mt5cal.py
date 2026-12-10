"""公布值的第三个来源（2026-12-10）：MT5 终端自带的经济日历（MetaQuotes），由行情 EA 推上来。

为什么要它：Narwhal 经常几十分钟到几小时才给公布值，TradingView / FXStreet 是靠轮询公开接口补的。
MT5 终端里的日历由 MetaQuotes 实时推送，公布后通常几秒就有值。行情 EA（ea/PRISMX_MarketFeed.mq5，1.06 起）
每秒用 CalendarValueLast 检查一次本地日历库的变化，有变化就推到 POST /api/econ/feed：

- mode=change：变化推送。带公布值的，接口里当场匹配补值（loop.fill_now），不等后台循环。
- mode=snapshot：每 15 分钟推一次 3 天前 ~ 1 天后的全部数值，给后台循环的兜底轮次和「学对应关系」用。

收到的事件按 MT5 的 value id 存进 shared_cache（多 worker 共用，后台循环只在领导 worker 上跑）。
匹配沿用 econ/matcher.py：学到的对应关系优先，按名字匹配时要求前值一致——宁可漏不可错。

数值口径：EA 发的是 MT5 界面上显示的数（actual_value / 10^6），另带 mult（10 的几次方：K=3、M=6、B=9、T=12）。
Narwhal 有的指标按「千」记（非农 -6），有的按原值记（初请 192000），所以 mult > 0 时多给乘回去 / 除下去的两份副本
（key 加 ~xN / ~dN，学到的对应关系能分清是哪一份），匹配前 pick_scale 按前值挑最接近的一份。

Third actuals source: the MT5 terminal's built-in calendar (MetaQuotes), pushed by the market-feed EA.
Figures usually land in the terminal seconds after release. "change" pushes are matched on the spot;
"snapshot" pushes feed the loop's fallback passes and mapping learning. Stored per MT5 value id in
shared_cache. Values arrive as displayed (raw / 1e6) plus a power-of-ten multiplier; scaled copies are
added when it is non-zero (Narwhal keeps some measures in thousands, others in units) and pick_scale
keeps the copy whose previous is nearest ours.
"""
import logging
import threading
from datetime import datetime, timedelta, timezone

from app.services import shared_cache
from app.services.econ import matcher

logger = logging.getLogger("prismx.econ")

SRC = "mt"
CACHE_KEY = "econ:mt5:events"
CACHE_TTL = 5 * 86400
KEEP_BEFORE = timedelta(days=4)
KEEP_AFTER = timedelta(days=8)
MAX_EVENTS = 5000

# MT5 日历的国家代码（两位，欧元区 EU）→ 我们的三位码 / MT5 country codes → ours
COUNTRY = {"US": "USA", "EU": "EMU", "DE": "DEU", "FR": "FRA", "IT": "ITA", "ES": "ESP", "GB": "GBR",
           "JP": "JPN", "CA": "CAN", "AU": "AUS", "NZ": "NZL", "CH": "CHE", "CN": "CHN"}
MULTS = (0, 3, 6, 9, 12)

_lock = threading.Lock()


class MT5CalendarError(Exception):
    pass


def _at(ts) -> datetime | None:
    try:
        return datetime.fromtimestamp(int(ts), timezone.utc).replace(tzinfo=None)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _scaled(x, power: int):
    v = matcher.num(x)
    return None if v is None else v * (10.0 ** power)


# 名字用 MT5 的 event_code（英文、与终端界面语言无关），不用 name：终端是中文界面时 name 是中文，
# 匹配器的分词只认英文，会一个都对不上（2026-12-10 上线后实测）。几个长写法换成 Narwhal 用的短写法。
# Titles come from MT5's event_code (English, independent of the terminal language), not name: on a
# Chinese terminal name is Chinese and the tokenizer matches nothing (seen live on 2026-12-10).
_CODE_SYN = (("gross-domestic-product", "gdp"), ("consumer-price-index", "cpi"), ("producer-price-index", "ppi"),
             ("interest-rate-decision", "policy-rate-decision"), ("cash-rate-decision", "policy-rate-decision"))


def title_of(raw: dict) -> str:
    code = str(raw.get("code") or "").strip().lower()
    if not code:
        return str(raw.get("name") or "")
    for a, b in _CODE_SYN:
        code = code.replace(a, b)
    return code.replace("-", " ")


def normalize(raw: dict) -> list[dict]:
    """一条 EA 推来的数值 → matcher 事件。mult > 0 时三份（按显示、乘回去、除下去），标题相同、key 不同
    （key 带 ~xN / ~dN，学到的对应关系能分清是哪一份）；匹配前用 pick_scale 每条只留一份。
    国家不认识、时间不对的返回空。
    One pushed value → matcher events. With mult > 0 there are three copies (as displayed, scaled up,
    scaled down) sharing the title but not the key; pick_scale keeps one per value before matching.
    Unknown country or bad time → none."""
    country = COUNTRY.get(str(raw.get("country") or "").upper())
    at = _at(raw.get("time"))
    if country is None or at is None:
        return []
    name = title_of(raw)
    vid = str(raw.get("id") or "")
    base = matcher.make_event(SRC, name, country, at, raw.get("actual"), raw.get("prev"), raw.get("revised"))
    base.update(mtid=vid, scale=0)
    out = [base]
    mult = raw.get("mult") or 0
    if mult in MULTS and mult > 0:
        for tag, k in ((f"x{mult}", mult), (f"d{mult}", -mult)):
            e = matcher.make_event(SRC, name, country, at, _scaled(raw.get("actual"), k),
                                   _scaled(raw.get("prev"), k), _scaled(raw.get("revised"), k))
            e.update(key=f"{e['key']} ~{tag}", mtid=vid, scale=k)
            out.append(e)
    return out


def pick_scale(events: list[dict], value: dict, learned_keys=()) -> list[dict]:
    """每条 MT5 数值只留一份量级：学到过的那份优先；否则前值和我们的前值最接近的那份；都没有就按显示的。
    其它来源的事件原样保留。
    Keep one scale per MT5 value: a learned copy first, else the one whose previous is nearest ours,
    else the displayed one. Other sources pass through untouched."""
    learned = set(learned_keys or ())
    ours = matcher.num(value.get("previous"))
    out: list[dict] = []
    groups: dict[str, list[dict]] = {}
    for e in events:
        if e.get("src") == SRC and e.get("mtid"):
            groups.setdefault(e["mtid"], []).append(e)
        else:
            out.append(e)
    for copies in groups.values():
        hit = [e for e in copies if f"{SRC}|{e['key']}" in learned]
        if len(hit) == 1:
            out.append(hit[0])
            continue
        prevs = [(e, e["revised"] if e["revised"] is not None else e["previous"]) for e in copies]
        prevs = [(e, p) for e, p in prevs if p is not None]
        if ours is not None and prevs:
            out.append(min(prevs, key=lambda t: abs(t[1] - ours))[0])
        else:
            out.append(next(e for e in copies if e.get("scale") == 0))
    return out


def _load() -> dict[str, dict]:
    data = shared_cache.get_json(CACHE_KEY)
    return data if isinstance(data, dict) else {}


def _changed(old: dict | None, new: dict) -> bool:
    if old is None:
        return True
    return any(old.get(k) != new.get(k) for k in ("actual", "prev", "revised", "time"))


def ingest(items: list[dict], now: datetime) -> list[dict]:
    """把 EA 推来的数值并进共享缓存，返回「这次新出现或变了、且带公布值」的原始条目。
    Merge pushed values into the shared cache; returns raw items that are new/changed and carry an actual."""
    fresh: list[dict] = []
    with _lock:
        data = _load()
        for raw in items:
            vid = str(raw.get("id") or "")
            if not vid:
                continue
            if raw.get("actual") is not None and _changed(data.get(vid), raw):
                fresh.append(raw)
            data[vid] = raw
        lo, hi = now - KEEP_BEFORE, now + KEEP_AFTER
        kept = {k: v for k, v in data.items() if (a := _at(v.get("time"))) is not None and lo <= a <= hi}
        if len(kept) > MAX_EVENTS:
            newest = sorted(kept.items(), key=lambda kv: int(kv[1].get("time") or 0))[-MAX_EVENTS:]
            kept = dict(newest)
        shared_cache.set_json(CACHE_KEY, kept, CACHE_TTL)
    return fresh


def events_from(items: list[dict], countries: list[str] | None = None) -> list[dict]:
    out: list[dict] = []
    for raw in items:
        for e in normalize(raw):
            if countries is None or e["country"] in countries:
                out.append(e)
    return out


def fetch_events(start: datetime, end: datetime, countries: list[str]) -> list[dict]:
    """[start, end] 内这些国家的事件（来自 EA 推送的缓存，不发网络请求）。EA 没在推时就是空表。
    Events in [start, end] for these countries, from the pushed cache (no network). Empty if the EA is silent."""
    wanted = set(countries)
    return [e for e in events_from(list(_load().values()), list(wanted)) if start <= e["at"] <= end]
