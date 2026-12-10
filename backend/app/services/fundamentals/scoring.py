"""经济数据面的打分规则（2026-12-10）。全部是纯函数，不碰库、不发请求，方便单测和以后调权重。

每个因子给一个 -1 ~ +1 的分（正 = 对这个品种利多），带权重；合成分 = 有数据的因子按权重加权平均
（缺数据的因子不参与，权重按剩下的重新归一），coverage = 有数据的因子占总权重的比例，低于 0.4 就不下结论。
五档：≥ 0.5 明显偏多，≥ 0.15 偏多，≤ -0.15 偏空，≤ -0.5 明显偏空，其余中性。

外汇对 = 基础货币分 - 报价货币分（各看经济数据超预期、央行利率方向、利率高低）；黄金看实际利率、美元、
降息预期、通胀预期、金融压力、地缘新闻热度、持仓；白银 = 黄金那套 + 制造业 PMI + 金银比。

Scoring rules, pure functions. Each factor scores -1..+1 (positive = bullish for the symbol) with a weight;
the composite is the weighted mean over factors that have data (weights renormalised); below 40 % coverage
no verdict is given. Five bands at ±0.15 / ±0.5.
"""
from __future__ import annotations

import math
from datetime import datetime, timedelta

from app.services.econ import rules

STRONG, MILD = 0.5, 0.15
MIN_COVERAGE = 0.4
SURPRISE_DAYS = 45
SURPRISE_HALF_LIFE = 14.0       # 天；超预期按半衰期衰减 / days
POLICY_DAYS = 120
LOOKBACK_OBS = 20               # 日度序列看近 20 个观察值的变化（约一个月）/ ~one month of daily observations

CURRENCY_COUNTRIES = {
    "USD": ["USA"], "EUR": ["EMU", "DEU", "FRA", "ITA", "ESP"], "GBP": ["GBR"], "JPY": ["JPN"],
}
PAIRS = {"EURUSD": ("EUR", "USD"), "GBPUSD": ("GBP", "USD"), "USDJPY": ("USD", "JPY")}
SYMBOLS = ["XAUUSD", "XAGUSD", "EURUSD", "GBPUSD", "USDJPY", "WTI", "BTCUSD"]
UNSUPPORTED = {"WTI", "BTCUSD"}

# 数值越高对本币越不利的指标（失业、申领救济金）/ higher is worse for the currency
_INVERSE_WORDS = ("unemployment", "claims", "claimant", "jobless")
PMI_MEASURES = {"manufacturing_pmi", "ism_manufacturing_pmi", "manufacturing_pmi_official"}

WEIGHTS = {
    "fx": {"surprise": 0.40, "policy": 0.25, "rate_diff": 0.20, "retail": 0.15},
    "gold": {"real_yield": 0.30, "usd": 0.20, "fed_path": 0.15, "stress": 0.10, "geo": 0.10,
             "inflation_exp": 0.05, "cot": 0.05, "retail": 0.05},
    "silver": {"gold_drivers": 0.65, "industry": 0.15, "gsr": 0.10, "cot": 0.05, "retail": 0.05},
}


def clamp(x: float, lo: float = -1.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def _num(x) -> float | None:
    if x is None or x == "" or isinstance(x, bool):
        return None
    try:
        v = float(str(x).replace(",", "").rstrip("%"))
    except ValueError:
        return None
    return v if math.isfinite(v) else None


def _g(d, k):
    """d 为空时返回 None，否则取 d[k]（元组按下标）。/ None-safe lookup."""
    return None if d is None else d[k]


def band(score: float | None) -> str:
    if score is None:
        return "insufficient"
    if score >= STRONG:
        return "strong_bull"
    if score >= MILD:
        return "bull"
    if score <= -STRONG:
        return "strong_bear"
    if score <= -MILD:
        return "bear"
    return "neutral"


def factor(key: str, score: float | None, weight: float, detail: dict | None = None,
           as_of: str | None = None, source: str | None = None) -> dict:
    return {"key": key, "score": None if score is None else round(clamp(score), 3), "weight": weight,
            "detail": detail or {}, "asOf": as_of, "source": source}


def combine(factors: list[dict]) -> dict:
    total = sum(f["weight"] for f in factors)
    have = [f for f in factors if f["score"] is not None]
    w = sum(f["weight"] for f in have)
    coverage = (w / total) if total else 0.0
    if not have or coverage < MIN_COVERAGE:
        return {"score": None, "bias": "insufficient", "coverage": round(coverage, 2)}
    score = sum(f["score"] * f["weight"] for f in have) / w
    return {"score": round(score, 3), "bias": band(score), "coverage": round(coverage, 2)}


# ---- 经济数据（来自财经日历）/ economic data from the calendar ----

def _inverse(measure: str) -> bool:
    return any(w in measure for w in _INVERSE_WORDS)


def surprise(rows: list[dict], countries: list[str], now: datetime, only: set[str] | None = None) -> dict:
    """最近 45 天中高重要度指标「比预期好还是差」，按重要度和新旧加权，-1 ~ +1。
    rows: [{country, at, family, values:[{measure, actual, consensus}]}]。
    Recent medium/high surprises, weighted by importance and recency, -1..+1."""
    since = now - timedelta(days=SURPRISE_DAYS)
    num = den = 0.0
    counts = {"above": 0, "below": 0, "inline": 0}
    for r in rows:
        at = r.get("at")
        if r.get("country") not in countries or at is None or not (since <= at <= now):
            continue
        for v in r.get("values") or []:
            m = str(v.get("measure") or "")
            if only is not None and m not in only:
                continue
            imp = rules.measure_importance(r["country"], r.get("family"), m)
            if imp < rules.MEDIUM or r.get("family") == "policy_rate":
                continue
            cmp = rules.compare(v.get("actual"), v.get("consensus"))
            if cmp is None:
                continue
            counts[cmp] += 1
            s = {"above": 1.0, "below": -1.0, "inline": 0.0}[cmp]
            if _inverse(m):
                s = -s
            w = (2.0 if imp >= rules.HIGH else 1.0) * 0.5 ** ((now - at).total_seconds() / 86400 / SURPRISE_HALF_LIFE)
            num += s * w
            den += w
    n = sum(counts.values())
    return {"score": (num / den) if den else None, "n": n, **counts}


# 每家央行只认「主利率」：欧央行看存款便利利率（不看边际借贷利率）；英国 bank_rate；澳新等 *_cash_rate。
# Only each bank's headline rate: ECB deposit facility (not marginal lending), BoE bank_rate, *_cash_rate.
_POLICY_MEASURES = {"policy_rate", "deposit_facility_rate", "bank_rate"}
POLICY_AHEAD_DAYS = 60


def is_policy_measure(m: str) -> bool:
    return m in _POLICY_MEASURES or m.endswith("_cash_rate")


def policy(rows: list[dict], countries: list[str], now: datetime, fallback_rate: float | None = None) -> dict:
    """最近一次利率决议：加息 +1、降息 -1、不动 0（45 天后影响减半）；另给利率水平。
    近期没有已公布的决议时，利率水平取下一次决议上写的「前值」（即现行利率），再没有就用上次记住的。
    Latest rate decision: hike +1, cut -1, hold 0 (halved after 45 days), plus the level. With no recent
    published decision, the level comes from the next scheduled decision's "previous" (the current rate),
    else from the last remembered level."""
    since = now - timedelta(days=POLICY_DAYS)
    ahead = now + timedelta(days=POLICY_AHEAD_DAYS)
    best: dict | None = None
    upcoming: dict | None = None
    for r in rows:
        at = r.get("at")
        if r.get("country") not in countries or at is None or not (since <= at <= ahead):
            continue
        for v in r.get("values") or []:
            if not is_policy_measure(str(v.get("measure") or "")):
                continue
            a = _num(v.get("actual"))
            if at <= now and a is not None:
                if best is None or at > best["at"]:
                    best = {"at": at, "actual": a, "previous": _num(v.get("previous"))}
            elif at > now and a is None:
                p = _num(v.get("previous"))
                if p is not None and (upcoming is None or at < upcoming["at"]):
                    upcoming = {"at": at, "previous": p}
    if best is None:
        rate = upcoming["previous"] if upcoming else fallback_rate
        return {"score": None, "rate": rate, "rateFrom": "next" if upcoming else ("memory" if rate is not None else None)}
    prev = best["previous"]
    move = 0.0 if prev is None or abs(best["actual"] - prev) < 1e-9 else (1.0 if best["actual"] > prev else -1.0)
    if (now - best["at"]).days > 45:
        move *= 0.5
    return {"score": move, "rate": best["actual"], "previous": prev, "date": best["at"].date().isoformat(),
            "rateFrom": "decision"}


# ---- 时间序列小工具 / series helpers ----

def change(series: list[tuple[str, float]] | None, n: int = LOOKBACK_OBS) -> dict | None:
    """最新值与 n 个观察值之前的差。/ Latest value and its change over n observations."""
    if not series or len(series) < 2:
        return None
    k = min(n, len(series) - 1)
    latest = series[-1]
    return {"value": latest[1], "change": latest[1] - series[-1 - k][1], "asOf": latest[0]}


def latest(series: list[tuple[str, float]] | None) -> tuple[str, float] | None:
    return series[-1] if series else None


def pct_change(closes: list[float] | None, n: int = LOOKBACK_OBS) -> float | None:
    if not closes or len(closes) < 2:
        return None
    k = min(n, len(closes) - 1)
    base = closes[-1 - k]
    return (closes[-1] / base - 1.0) * 100.0 if base else None


def usd_basket(closes: dict[str, list[float]]) -> float | None:
    """自算美元篮子近一个月涨跌（%）：-EURUSD、-GBPUSD、+USDJPY 等权。
    Own dollar basket, ~1-month % change: equal-weight -EURUSD, -GBPUSD, +USDJPY."""
    legs = []
    for sym, sign in (("EURUSD", -1), ("GBPUSD", -1), ("USDJPY", 1)):
        c = pct_change(closes.get(sym))
        if c is not None:
            legs.append(sign * c)
    return sum(legs) / len(legs) if legs else None


def cot_crowding(rows: list[dict] | None) -> dict | None:
    """投机净多占总持仓的比例，在近一年里处于什么分位（0 ~ 1）。越拥挤越反向看空。
    Speculative net long as a share of open interest, as a 1-year percentile; crowded = contrarian bearish."""
    if not rows or len(rows) < 8:
        return None
    ratios = [(r["long"] - r["short"]) / r["oi"] for r in rows if r.get("oi")]
    if len(ratios) < 8:
        return None
    cur = ratios[-1]
    pct = sum(1 for x in ratios if x <= cur) / len(ratios)
    return {"netPct": round(cur * 100, 1), "percentile": round(pct, 2), "asOf": rows[-1]["date"],
            "score": clamp(-(pct - 0.5) / 0.4)}


def retail_contrarian(long_pct: float | None) -> float | None:
    """散户多单比例：越多越反向看空（FXSSI）。/ Retail long %: the more longs, the more contrarian bearish."""
    if long_pct is None:
        return None
    return clamp(-(long_pct - 50.0) / 25.0)


def geo_heat(points: list[tuple[str, float]] | None) -> dict | None:
    """近 7 天冲突事件占比 / 之前 30 天的均值（GDELT）。/ Last-7-day conflict share vs the prior 30 days."""
    if not points or len(points) < 20:
        return None
    vals = [v for _, v in points]
    recent, prior = vals[-7:], vals[-37:-7]
    if not prior or not sum(prior):
        return None
    ratio = (sum(recent) / len(recent)) / (sum(prior) / len(prior))
    # 用的是「冲突事件占比」，平时只在 ±10% 内晃，升 25% 就算满分 / a share, normally within ±10%; +25% = full score
    return {"ratio": round(ratio, 2), "asOf": points[-1][0], "score": clamp((ratio - 1.0) / 0.25)}


def gold_silver_ratio(gold: list[float] | None, silver: list[float] | None) -> dict | None:
    """金银比相对近一年的 z 分数：比值越高，白银相对越便宜（看多白银）。
    Gold/silver ratio z-score over ~1 year: a high ratio means silver is cheap (bullish silver)."""
    if not gold or not silver:
        return None
    n = min(len(gold), len(silver))
    if n < 30:
        return None
    ratios = [g / s for g, s in zip(gold[-n:], silver[-n:]) if s]
    mean = sum(ratios) / len(ratios)
    sd = math.sqrt(sum((x - mean) ** 2 for x in ratios) / len(ratios))
    if sd <= 0:
        return None
    z = (ratios[-1] - mean) / sd
    return {"ratio": round(ratios[-1], 2), "z": round(z, 2), "score": clamp(z / 2.0)}


# ---- 品种 / symbols ----

def _currency(cur: str, rows: list[dict], now: datetime, rates: dict[str, float] | None = None) -> dict:
    countries = CURRENCY_COUNTRIES[cur]
    return {"surprise": surprise(rows, countries, now),
            "policy": policy(rows, countries, now, (rates or {}).get(cur))}


def currency_rates(rows: list[dict], now: datetime, remembered: dict[str, float] | None = None) -> dict[str, float]:
    """每种货币当前的政策利率（取不到的用 remembered）。/ Current policy rate per currency."""
    out = {}
    for cur, countries in CURRENCY_COUNTRIES.items():
        r = policy(rows, countries, now, (remembered or {}).get(cur)).get("rate")
        if r is not None:
            out[cur] = r
    return out


def _diff(a: float | None, b: float | None) -> float | None:
    if a is None and b is None:
        return None
    return ((a or 0.0) - (b or 0.0)) / 2.0


def fx_pair(symbol: str, rows: list[dict], now: datetime, retail_long: float | None,
            rates: dict[str, float] | None = None) -> list[dict]:
    base, quote = PAIRS[symbol]
    w = WEIGHTS["fx"]
    cb, cq = _currency(base, rows, now, rates), _currency(quote, rows, now, rates)
    rb, rq = cb["policy"].get("rate"), cq["policy"].get("rate")
    rate = None if rb is None or rq is None else clamp((rb - rq) / 3.0)
    return [
        factor("surprise", _diff(cb["surprise"]["score"], cq["surprise"]["score"]), w["surprise"],
               {"base": base, "quote": quote, "baseScore": cb["surprise"]["score"], "quoteScore": cq["surprise"]["score"],
                "baseN": cb["surprise"]["n"], "quoteN": cq["surprise"]["n"]}, source="calendar"),
        factor("policy", _diff(cb["policy"]["score"], cq["policy"]["score"]), w["policy"],
               {"base": base, "quote": quote, "baseMove": cb["policy"]["score"], "quoteMove": cq["policy"]["score"],
                "baseDate": cb["policy"].get("date"), "quoteDate": cq["policy"].get("date")}, source="calendar"),
        factor("rate_diff", rate, w["rate_diff"], {"base": base, "quote": quote, "baseRate": rb, "quoteRate": rq},
               source="calendar"),
        factor("retail", retail_contrarian(retail_long), w["retail"], {"longPct": retail_long}, source="fxssi"),
    ]


def gold(fred: dict, closes: dict[str, list[float]], geo, cot_rows, retail_long: float | None) -> list[dict]:
    w = WEIGHTS["gold"]
    ry = change(fred.get("DFII10"))
    ie = change(fred.get("T10YIE"))
    two, upper = latest(fred.get("DGS2")), latest(fred.get("DFEDTARU"))
    stress = latest(fred.get("STLFSI4"))
    usd = usd_basket(closes)
    g = geo_heat(geo)
    cot = cot_crowding(cot_rows)
    spread = None if two is None or upper is None else two[1] - upper[1]
    return [
        factor("real_yield", None if ry is None else -ry["change"] / 0.30, w["real_yield"],
               {"value": _g(ry, "value"), "change": None if ry is None else round(ry["change"], 2)}, _g(ry, "asOf"), "fred"),
        factor("usd", None if usd is None else -usd / 2.0, w["usd"], {"change": None if usd is None else round(usd, 2)},
               source="quotes"),
        factor("fed_path", None if spread is None else -spread / 0.75, w["fed_path"],
               {"twoYear": _g(two, 1), "fedUpper": _g(upper, 1),
                "spread": None if spread is None else round(spread, 2)}, _g(two, 0), "fred"),
        factor("stress", None if stress is None else stress[1] / 1.5, w["stress"], {"value": _g(stress, 1)},
               _g(stress, 0), "fred"),
        factor("geo", _g(g, "score"), w["geo"], {"ratio": _g(g, "ratio")}, _g(g, "asOf"), "gdelt"),
        factor("inflation_exp", None if ie is None else ie["change"] / 0.20, w["inflation_exp"],
               {"value": _g(ie, "value"), "change": None if ie is None else round(ie["change"], 2)}, _g(ie, "asOf"), "fred"),
        factor("cot", _g(cot, "score"), w["cot"], {"netPct": _g(cot, "netPct"),
                                                        "percentile": _g(cot, "percentile")},
               _g(cot, "asOf"), "cftc"),
        factor("retail", retail_contrarian(retail_long), w["retail"], {"longPct": retail_long}, source="fxssi"),
    ]


def silver(gold_score: float | None, rows: list[dict], now: datetime, closes: dict[str, list[float]], cot_rows,
           retail_long: float | None) -> list[dict]:
    w = WEIGHTS["silver"]
    pmi = surprise(rows, ["USA", "CHN", "EMU", "DEU"], now, only=PMI_MEASURES)
    gsr = gold_silver_ratio(closes.get("XAUUSD"), closes.get("XAGUSD"))
    cot = cot_crowding(cot_rows)
    return [
        factor("gold_drivers", gold_score, w["gold_drivers"], {"score": gold_score}),
        factor("industry", pmi["score"], w["industry"], {"n": pmi["n"], "above": pmi["above"], "below": pmi["below"]},
               source="calendar"),
        factor("gsr", _g(gsr, "score"), w["gsr"], {"ratio": _g(gsr, "ratio"), "z": _g(gsr, "z")},
               source="quotes"),
        factor("cot", _g(cot, "score"), w["cot"], {"netPct": _g(cot, "netPct"),
                                                        "percentile": _g(cot, "percentile")},
               _g(cot, "asOf"), "cftc"),
        factor("retail", retail_contrarian(retail_long), w["retail"], {"longPct": retail_long}, source="fxssi"),
    ]


def drivers(factors: list[dict], k: int = 2) -> dict:
    """贡献最大的利多 / 利空因子（分 × 权重）。/ Biggest bullish / bearish contributors."""
    scored = [(f["score"] * f["weight"], f["key"]) for f in factors if f["score"] is not None]
    pos = [key for c, key in sorted(scored, reverse=True) if c > 0.01][:k]
    neg = [key for c, key in sorted(scored) if c < -0.01][:k]
    return {"up": pos, "down": neg}
