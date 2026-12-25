"""PRO 专属的三个图表指标：HY（macandle）、SL（shenlong）、KP（kpsq）的计算。
The three PRO-only chart indicators.

公式以前在前端，任何人把网页的 PRO 判断改掉就能用；现在只在这里算，接口见 routers/chart_pro.py，
前端只拿结果画（frontend/src/components/charts/ind/proRemote.ts）。普通均线不是秘密，仍在前端算。
运算顺序与原来的前端代码逐行相同，tests/charts/test_pro_indicators.py 用搬走前算好的结果对拍，改动
前先看那份测试。

The formulas used to ship in the frontend, so patching the page's PRO check unlocked them. They now run
only here; the frontend draws the results. Plain moving averages are no secret and stay client-side.
Operation order matches the original frontend code line by line; the golden test compares against
results recorded before the move.

都是纯计算、不碰数据库；bars 用四列等长数组（时间不参与计算），最后一根视为还没收盘。
Pure maths, no database. Bars come as four equal-length columns (time isn't used); the last is forming.
"""
from __future__ import annotations

from itertools import accumulate
from typing import NamedTuple


class Bars(NamedTuple):
    o: list[float]
    h: list[float]
    l: list[float]  # noqa: E741
    c: list[float]


def _sma(values: list[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    total = 0.0
    for i, v in enumerate(values):
        total += v
        if i >= period:
            total -= values[i - period]
        if i >= period - 1:
            out[i] = total / period
    return out


def ma_candle_signals(b: Bars, n: int, delay: int) -> list[tuple[int, int]]:
    """MA 趋势蜡烛的信号 [(K 线下标, 1 多 / -1 空)]：均线在第 k-delay 根拐头，且第 k 根开收盘都站在
    均线同一侧；与上一个信号同向则跳过。只看已收盘的 K 线。
    Signals: the MA turns at k-delay and bar k opens and closes on the new side, de-duplicated against
    the previous direction. Closed bars only."""
    ma = _sma(b.c, n)
    out: list[tuple[int, int]] = []
    last = 0
    for k in range(len(b.c) - 1):
        j = k - delay
        if j < 2:
            continue
        m0, m1, m2, mk = ma[j], ma[j - 1], ma[j - 2], ma[k]
        if m0 is None or m1 is None or m2 is None or mk is None:
            continue
        up = m0 > m1
        if up == (m1 > m2):
            continue
        s = 0
        if up and b.o[k] > mk and b.c[k] > mk:
            s = 1
        elif not up and b.o[k] < mk and b.c[k] < mk:
            s = -1
        if s == 0 or s == last:
            continue
        last = s
        out.append((k, s))
    return out


def price_decimals(b: Bars) -> int:
    """价格的小数位数（看最近 200 根，最多 5 位）/ price decimals over the last 200 bars, at most 5."""
    d = 0
    for col in b:
        for v in col[-200:]:
            s = repr(float(v))
            if "e" in s:
                s = f"{v:.10f}".rstrip("0")
            frac = s.partition(".")[2]
            if frac and frac != "0":
                d = max(d, min(5, len(frac)))
    return d


def wall_zones(all_bars: Bars, depth: int = 13, dev: int = 8, backstep: int = 5) -> list[tuple[int, float, float, int]]:
    """压力墙 / 支撑墙 [(起点下标, 上沿, 下沿, 1 压力 / -1 支撑)]，按起点升序。只用已收盘的 K 线。
    Resistance / support walls as (start index, top, bottom, 1 / -1), ascending. Closed bars only."""
    point = pow(10, -price_decimals(all_bars))
    n = len(all_bars.c) - 1
    if n <= depth + backstep + 2:
        return []
    # MT4 的倒序（0 = 最近一根已收盘）/ MT4 series order (0 = newest closed)
    O, H, L, C = (col[:n][::-1] for col in all_bars)
    body_lo = [min(x, y) for x, y in zip(O, C)]
    body_hi = [max(x, y) for x, y in zip(O, C)]

    def h_at(i: int) -> float:
        return H[i] if 0 <= i < n else 0

    def l_at(i: int) -> float:
        return L[i] if 0 <= i < n else 0

    lo: list[float] = [0] * n
    hi: list[float] = [0] * n
    count = n - depth
    dev_p = dev * point
    lastlow = lasthigh = 0.0
    for s in range(count, -1, -1):
        val = min(L[s:s + depth])
        if val == lastlow:
            val = 0
        else:
            lastlow = val
            if L[s] - val > dev_p:
                val = 0
            else:
                for k in range(s + 1, min(s + backstep, n - 1) + 1):
                    if lo[k] != 0 and lo[k] > val:
                        lo[k] = 0
        lo[s] = val
        val = max(H[s:s + depth])
        if val == lasthigh:
            val = 0
        else:
            lasthigh = val
            if val - H[s] > dev_p:
                val = 0
            else:
                for k in range(s + 1, min(s + backstep, n - 1) + 1):
                    if hi[k] != 0 and hi[k] < val:
                        hi[k] = 0
        hi[s] = val

    lasthigh = lastlow = -1
    highpos = lowpos = -1
    for s in range(count, -1, -1):
        curlow, curhigh = lo[s], hi[s]
        if curlow == 0 and curhigh == 0:
            continue
        if curhigh != 0:
            if lasthigh > 0:
                if lasthigh < curhigh:
                    hi[highpos] = 0
                else:
                    hi[s] = 0
            if lasthigh < curhigh or lasthigh < 0:
                lasthigh, highpos = curhigh, s
            lastlow = -1
        if curlow != 0:
            if lastlow > 0:
                if lastlow > curlow:
                    lo[lowpos] = 0
                else:
                    lo[s] = 0
            if curlow < lastlow or lastlow < 0:
                lastlow, lowpos = curlow, s
            lasthigh = -1
    for s in range(count, n):
        lo[s] = 0

    # 去掉更高的低点、更低的高点，再剔除被价格重新进入过的
    # Drop higher lows and lower highs, then the zones price has re-entered
    up_cur = last_up = next((v for v in lo if v > 0), 0)
    dn_cur = last_dn = next((v for v in hi if v > 0), 0)
    upbar = dnbar = 0
    for i in range(n):
        if hi[i] >= last_dn:
            last_dn, dnbar = hi[i], i
        else:
            hi[i] = 0
        if hi[i] <= dn_cur and lo[i] > 0:
            hi[i] = 0
        if lo[i] <= last_up and lo[i] > 0:
            last_up, upbar = lo[i], i
        else:
            lo[i] = 0
        if lo[i] > up_cur:
            lo[i] = 0
    low_dn = body_lo[dnbar]
    hi_up = body_hi[upbar]
    for i in range(max(upbar, dnbar), -1, -1):
        if hi[i] > low_dn and hi[i] != last_dn:
            hi[i] = 0
        elif hi[i] > 0:
            low_dn, last_dn = body_lo[i], hi[i]
        if lo[i] <= hi_up and lo[i] > 0 and lo[i] != last_up:
            lo[i] = 0
        elif lo[i] > 0:
            hi_up, last_up = body_hi[i], lo[i]

    out: list[tuple[int, float, float, int]] = []
    for i in range(n):
        start = n - 1 - i
        if hi[i] > 0:
            out.append((start, hi[i], max(body_lo[i], l_at(i - 1), l_at(i + 1)), 1))
        if lo[i] > 0:
            top = body_hi[i]
            if i > 0:
                top = min(top, h_at(i + 1), h_at(i - 1))
            out.append((start, top, lo[i], -1))
    out.sort(key=lambda z: z[0])
    return out


def _xma(values: list[float], n: int) -> list[float]:
    """居中均线，两端按可用根数缩短 / centred mean, window shrunk at both ends."""
    half = n // 2
    size = len(values)
    pre = [0.0, *accumulate(values)]
    out = []
    for i in range(size):
        a = max(0, i - half)
        z = min(size, i + half + 1)
        out.append((pre[z] - pre[a]) / (z - a))
    return out


def shenlong_reach(n: int) -> int:
    """接着算时，第一根要重算的 K 线前面至少要带多少根。
    How many bars must precede the first recomputed one when continuing."""
    return max(2 * (n // 2), 20) + 1


class Shenlong(NamedTuple):
    start: int                       # 下面各列从第几根开始 / index of each column's first value
    lo: list[float]
    hi: list[float]
    sell_line: list[float]
    buy_line: list[float]
    belt_hi: list[float]
    belt_lo: list[float]
    kind: list[int | None]           # 1 涨 / -1 跌 / 0 盘整 / None 无通道
    sig: list[tuple[int, int]]       # 1 多 / -1 空 / 2 平多 / -2 平空


def shenlong(b: Bars, n: int, seed: tuple[float, float] | None = None) -> Shenlong:
    """上下轨、止损线、灰带、通道与信号。原公式用居中均线，最近 n 根会随新 K 线变。

    seed = 接着算：bars 只是最后一小段，seed 是第 shenlong_reach(n)-1 根的灰带上下值，从下一根开始出结果。
    Rails, stop lines, belt, channel and signals; the centred mean repaints the latest n bars.
    With a seed, bars is only a tail: seed holds the belt values at index shenlong_reach(n)-1 and results
    start at the next bar."""
    size = len(b.c)
    r = Shenlong(20 if seed is None else shenlong_reach(n), [], [], [], [], [], [], [], [])
    if (size < 25) if seed is None else (size <= r.start):
        return r
    l1 = _xma(_xma(b.l, n), n)
    h1 = _xma(_xma(b.h, n), n)
    a = 2 / 91

    def lw(col: list[float], k: int) -> float:
        s = 0.0
        for j in range(19):
            s += (20 - j) * col[k - j]
        return (s + col[k - 20]) / 210

    e2, e3 = seed if seed is not None else (None, None)
    for k in range(r.start, size):
        b0, b1 = lw(b.h, k), lw(b.l, k)
        e2 = b0 if e2 is None else a * b0 + (1 - a) * e2
        e3 = b1 if e3 is None else a * b1 + (1 - a) * e3
        w = e2 - e3
        sl0 = e2 + 2 * w
        sl8 = e3 - 2 * w
        lo = 2 * l1[k] - h1[k]
        hi = 2 * h1[k] - l1[k]
        r.lo.append(lo)
        r.hi.append(hi)
        r.sell_line.append(3.9 * (h1[k] - l1[k]) + h1[k])
        r.buy_line.append(l1[k] - 3.9 * (h1[k] - l1[k]))
        r.belt_hi.append(e2)
        r.belt_lo.append(e3)
        up = hi > sl0 and lo > sl8
        dn = hi < sl0 and lo < sl8
        side = hi < sl0 and lo > sl8
        r.kind.append(1 if up else -1 if dn else 0 if side else None)
        if k == 20 and seed is None:
            continue
        p_lo = 2 * l1[k - 1] - h1[k - 1]
        p_hi = 2 * h1[k - 1] - l1[k - 1]
        cross_up = p_lo < b.l[k - 1] and lo > b.l[k]
        cross_dn = b.h[k - 1] < p_hi and b.h[k] > hi
        sig = 0
        buy = cross_up and (up or side)
        sell = cross_dn and (dn or side)
        if buy:
            sig = 1
        if sell:
            sig = -1
        if cross_up and not buy:
            sig = -2
        if cross_dn and not sell:
            sig = 2
        if sig:
            r.sig.append((k, sig))
    return r
