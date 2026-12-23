"""PVP 指标警报：上一个日 / 周 / 月价值区的「守住 / 收盘穿出 / 触及 POC」。
PVP indicator alerts: respect / closure / POC tap of the previous day, week or month value area.

从前端 frontend/src/components/charts/ind/pvp.ts（照用户的 Pine 脚本移植）搬来，运算顺序一样，数和图上画的
一致；tests/test_chart_alerts.py 用前端算好的数对拍。
Ported from the frontend's ind/pvp.ts (itself a port of the user's Pine script) with the same operation order,
so the numbers match what the chart draws; tests/test_chart_alerts.py checks against the frontend's output.

上一个周期走完就不再变，所以每个（品种、设置、周期）只在换周期时取一次数、算一次（引擎里缓存）。
A finished period no longer changes, so each (symbol, settings, period) is loaded and computed once per period
(cached in the engine).
"""
from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Callable

DAY = 86400
_SEC = {"1": 60, "5": 300, "15": 900, "60": 3600, "240": 14400, "D": DAY}
_NATIVE = {60: "1", 300: "5", 900: "15", 3600: "60", 14400: "240"}
RES = {"m1": 60, "m3": 180, "m5": 300, "m15": 900, "m30": 1800, "h1": 3600, "h4": 14400}
RES_OPTS = ("auto", *RES, "resChart")
EVENTS = ("Respect", "Closure", "Tap")
PLOTS = tuple(p + e for p in "dwm" for e in EVENTS)
MAX_ROWS = 500
SUB = 4


def plan(res: str, light: bool, interval: str) -> tuple[str, int | None, str | None]:
    """同前端 pvpPlan：(主要小周期, 3 / 30 分钟要合成的秒数, 更早历史用的大一级)。
    As pvpPlan: (main timeframe, seconds to fold 3m / 30m into, coarser timeframe for older history)."""
    chart = _SEC.get(interval, 900)
    auto = chart if chart <= 60 else 60 if chart <= 900 else 300 if chart <= 3600 else 900 if chart <= 14400 else 3600
    want = chart if res == "resChart" else RES.get(res, auto)
    fold = None
    if light or want >= chart:
        if interval == "D":
            return "D", None, None
        sec = chart
    elif want in _NATIVE:
        sec = want
    else:
        sec, fold = (60 if want == 180 else 900), want
    up = next((s for s in (900, 3600, 14400) if s > sec), None)
    return _NATIVE[sec], fold, _NATIVE[up] if up else None


# ───────── 周期 / periods ─────────

def period_key(per: str, offset: Callable[[float], int]) -> Callable[[float], int]:
    """券商时间的日 / 周 / 月编号，同前端 periods.ts。/ broker day / week / month number, as periods.ts."""
    def day(t: float) -> int:
        return int((t + offset(t)) // DAY)

    def month(t: float) -> int:
        d = datetime.fromtimestamp(day(t) * DAY, timezone.utc)
        return d.year * 12 + d.month - 1
    if per == "d":
        return day
    if per == "w":
        return lambda t: (day(t) + 3) // 7
    return month


# 要往回看多久：上一个周期 + 再前一个（细格的大小由它的高低定）；日线多留几天跨周末和假期
# How far back to look: the previous period plus the one before (its range sets the lattice); days span weekends and holidays
LOOKBACK = {"d": 8 * DAY, "w": 22 * DAY, "m": 94 * DAY}


def main_from(t: float, code: str) -> float:
    """主要小周期最早取到哪（同前端 capOf）；再早的用大一级。/ how far back the main timeframe goes (as capOf); older history uses the coarser one."""
    sec = _SEC[code]
    return math.floor((t - (12000 if sec < 900 else 17280) * sec) / DAY) * DAY


# ───────── 分布 / the profile ─────────

def _grid(hi: float, lo: float, ticks: bool, row_size: int, tick: float) -> tuple[int, float, float]:
    rng = max(hi - lo, tick)
    n = min(row_size, MAX_ROWS)
    step = rng / n
    base = lo
    if ticks:
        step = row_size * tick
        base = math.floor(lo / step) * step
        n = max(1, math.ceil((hi - base) / step))
        if n > MAX_ROWS:
            n = MAX_ROWS
            base = lo
            step = rng / n
    return n, step, base


def value_area(tot: list[float], poc: int, target: float) -> tuple[int, int]:
    n = len(tot)
    lo = hi = poc
    acc = tot[poc]
    while acc < target and (lo > 0 or hi < n - 1):
        above = tot[hi + 1] + (tot[hi + 2] if hi < n - 2 else 0) if hi < n - 1 else -1
        below = tot[lo - 1] + (tot[lo - 2] if lo > 1 else 0) if lo > 0 else -1
        if above >= below:
            hi = min(n - 1, hi + 2)
            acc += above
        else:
            lo = max(0, lo - 2)
            acc += below
    return lo, hi


def profile(units: list[dict], hi: float, lo: float, g: float | None, ticks: bool, row_size: int, tick: float, va_pct: float) -> tuple[float, float, float]:
    """(POC, VAH, VAL)。/ (POC, VAH, VAL)."""
    n, step, base = _grid(hi, lo, ticks, row_size, tick)
    gg = step / SUB if g is None or g <= 0 else g
    if (hi - lo) / gg > 60000:
        gg = (hi - lo) / 60000
    m0 = math.floor(lo / gg + 1e-9)
    nf = math.floor(hi / gg + 1e-9) - m0 + 1
    du = [0.0] * (nf + 1)
    dd = [0.0] * (nf + 1)
    for b in units:
        v = b["v"] or 0
        if not v > 0:
            continue
        i0 = max(0, min(nf - 1, math.floor(b["l"] / gg + 1e-9) - m0))
        i1 = max(i0, min(nf - 1, math.floor(b["h"] / gg + 1e-9) - m0))
        unit = v / (i1 - i0 + 1)
        u = unit * (1 if b["c"] > b["o"] else 0 if b["c"] < b["o"] else 0.5)
        d = unit - u
        du[i0] += u
        du[i1 + 1] -= u
        dd[i0] += d
        dd[i1 + 1] -= d
    up = [0.0] * n
    dn = [0.0] * n
    ru = rd = 0.0
    for i in range(nf):
        ru += du[i]
        rd += dd[i]
        r = max(0, min(n - 1, math.floor(((m0 + i + 0.5) * gg - base) / step + 1e-9)))
        if ru > 0:
            up[r] += ru
        if rd > 0:
            dn[r] += rd
    tot = [a + b for a, b in zip(up, dn)]
    total = 0.0
    best = -1.0
    poc = 0
    for i, t in enumerate(tot):
        total += t
        if t >= best * (1 - 1e-9):
            best = max(best, t)
            poc = i
    lo2, hi2 = value_area(tot, poc, (total * va_pct) / 100)
    return base + (poc + 0.5) * step, base + (hi2 + 1) * step, base + lo2 * step


def fold(bars: list[dict], sec: int) -> list[dict]:
    """3 / 30 分钟：由 1 / 15 分钟合成。/ 3m / 30m folded from 1m / 15m."""
    out: list[dict] = []
    cur = None
    for b in bars:
        k = b["t"] // sec
        if k != cur:
            cur = k
            out.append(dict(b))
            continue
        g = out[-1]
        g["h"] = max(g["h"], b["h"])
        g["l"] = min(g["l"], b["l"])
        g["c"] = b["c"]
        g["v"] = (g["v"] or 0) + (b["v"] or 0)
    return out


def levels(main: list[dict], older: list[dict], fold_sec: int | None, key: Callable[[float], int], now_key: int, inputs: dict, tick: float) -> tuple[float, float, float] | None:
    """now_key 之前最近一个走完周期的 (POC, VAH, VAL)；没有数据给 None。
    (POC, VAH, VAL) of the latest finished period before now_key; None without data."""
    first = main[0]["t"] if main else math.inf
    units = [b for b in older if b["t"] < first] + (fold(main, fold_sec) if fold_sec else main)
    groups: list[tuple[int, list[dict]]] = []
    for b in units:
        k = key(b["t"])
        if k >= now_key:
            break
        if not groups or groups[-1][0] != k:
            groups.append((k, []))
        groups[-1][1].append(b)
    if not groups:
        return None
    ticks, rows = inputs["rowLayout"] == "ticks", inputs["pvRows"]
    g = None
    if len(groups) > 1:
        q = groups[-2][1]
        g = _grid(max(b["h"] for b in q), min(b["l"] for b in q), ticks, rows, tick)[1] / SUB
    p = groups[-1][1]
    return profile(p, max(b["h"] for b in p), min(b["l"] for b in p), g, ticks, rows, tick, inputs["vaPct"])


def event(plot: str, bar: dict, lv: tuple[float, float, float] | None) -> bool:
    """这根收盘的 K 线是否命中（脚本末尾的三个公式）。/ whether this closed bar hits (the three formulas at the script's end)."""
    if lv is None:
        return False
    poc, vh, vl = lv
    h, low, c = bar["h"], bar["l"], bar["c"]
    what = plot[1:]
    if what == "Respect":
        return (low <= vl and c > vl) or (h >= vh and c < vh)
    if what == "Closure":
        return (low <= vl <= h and c < vl) or (low <= vh <= h and c > vh)
    return low <= poc <= h
