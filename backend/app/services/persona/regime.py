"""开仓那一刻是趋势还是盘整：回头拿 K 线表（candles）算，不在下单时记录。

规则（2026-12-09 定）：
- 周期按持仓时长挑：不到 40 分钟看 M5，40 分钟到 1 天看 H1，超过 1 天看 H4。
- 只用开仓前已经收完的 K 线，不偷看开仓之后。
- 均线斜率：EMA20 最近 5 根走了多远 ÷ ATR(14)。
- 布林带宽：BB(20, 2) 的相对宽度，在它前 100 根里排第几百分位。
- 趋势 = 斜率 ≥ 0.5 且带宽 ≥ 中位数；盘整 = 斜率 < 0.25 且带宽 ≤ 第 40 百分位；其余「不明确」。
- K 线不够、品种对不上、最后一根太旧，都算「不明确」。

Trend or range at the moment a position opened, computed after the fact from the candles table.
Timeframe by hold time (M5 / H1 / H4); only bars closed before the open are used. Slope = EMA20
move over 5 bars / ATR14; width = BB(20,2) relative width as a percentile of the prior 100.
Trend: slope >= 0.5 and width >= median. Range: slope < 0.25 and width <= 40th pct. Else unclear.
"""
from __future__ import annotations

import bisect
import math
from collections import defaultdict
from datetime import timezone

from app.models import Candle
from app.services.symbol_availability import canonical_symbol

REGIMES = ("trend", "range", "unclear")

# (持仓上限秒数, candles.interval, 每根秒数) / (hold upper bound, interval, bar seconds)
TIMEFRAMES = ((2400, "5", 300), (86400, "60", 3600), (float("inf"), "240", 14400))

EMA_LEN = 20
SLOPE_BARS = 5
ATR_LEN = 14
BB_LEN = 20
BB_K = 2.0
WIDTH_LOOKBACK = 100
TREND_SLOPE = 0.5
RANGE_SLOPE = 0.25
TREND_WIDTH_PCT = 0.5
RANGE_WIDTH_PCT = 0.4
MIN_BARS = BB_LEN + WIDTH_LOOKBACK + 5
LOAD_BARS = 220                  # 每笔往前读几根（含周末空档的余量另算）/ bars read before each open
STALE_SECONDS = 4 * 86400        # 最后一根比开仓早这么多就不算（跨周末够用）/ last bar older than this → unclear


def timeframe_for(hold_seconds: float) -> tuple[str, int]:
    for limit, interval, sec in TIMEFRAMES:
        if hold_seconds < limit:
            return interval, sec
    return TIMEFRAMES[-1][1], TIMEFRAMES[-1][2]


def _epoch(dt) -> int:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


class Series:
    """一个品种一个周期的 K 线，指标一次算好，按时间二分查。/ One symbol+interval, indicators precomputed."""

    def __init__(self, bars: list[tuple[int, float, float, float]], bar_seconds: int):
        # bars: (t, h, l, c)，按 t 升序 / ascending by t
        self.close_t = [t + bar_seconds for t, _, _, _ in bars]
        n = len(bars)
        closes = [b[3] for b in bars]
        self.ema: list[float | None] = [None] * n
        self.atr: list[float | None] = [None] * n
        self.width: list[float | None] = [None] * n
        if n >= EMA_LEN:
            e = sum(closes[:EMA_LEN]) / EMA_LEN
            self.ema[EMA_LEN - 1] = e
            a = 2.0 / (EMA_LEN + 1)
            for i in range(EMA_LEN, n):
                e = a * closes[i] + (1 - a) * e
                self.ema[i] = e
        trs = []
        for i, (_, h, l, c) in enumerate(bars):
            pc = closes[i - 1] if i else c
            trs.append(max(h - l, abs(h - pc), abs(l - pc)))
            if i >= ATR_LEN:
                self.atr[i] = sum(trs[i - ATR_LEN + 1:i + 1]) / ATR_LEN
        for i in range(BB_LEN - 1, n):
            win = closes[i - BB_LEN + 1:i + 1]
            m = sum(win) / BB_LEN
            if m <= 0:
                continue
            sd = math.sqrt(sum((x - m) ** 2 for x in win) / BB_LEN)
            self.width[i] = 2 * BB_K * sd / m

    def classify(self, open_ts: int) -> str:
        # 最后一根在开仓前收完的 K 线 / last bar closed at or before the open
        i = bisect.bisect_right(self.close_t, open_ts) - 1
        if i < MIN_BARS - 1 or open_ts - self.close_t[i] > STALE_SECONDS:
            return "unclear"
        ema_now, ema_then, atr, w = self.ema[i], self.ema[i - SLOPE_BARS], self.atr[i], self.width[i]
        if None in (ema_now, ema_then, atr, w) or not atr:
            return "unclear"
        slope = abs(ema_now - ema_then) / atr
        prior = [x for x in self.width[i - WIDTH_LOOKBACK:i + 1] if x is not None]
        if len(prior) < WIDTH_LOOKBACK // 2:
            return "unclear"
        pct = sum(1 for x in prior if x <= w) / len(prior)
        if slope >= TREND_SLOPE and pct >= TREND_WIDTH_PCT:
            return "trend"
        if slope < RANGE_SLOPE and pct <= RANGE_WIDTH_PCT:
            return "range"
        return "unclear"


def _load(db, symbol: str, interval: str, bar_seconds: int, t_from: int, t_to: int) -> Series:
    rows = (db.query(Candle.t, Candle.h, Candle.l, Candle.c)
              .filter(Candle.symbol == symbol, Candle.interval == interval,
                      Candle.t >= t_from, Candle.t <= t_to)
              .order_by(Candle.t.asc())
              .all())
    return Series([(int(t), float(h), float(l), float(c)) for t, h, l, c in rows], bar_seconds)


def position_regimes(db, positions) -> dict:
    """{(login, ticket): 'trend' | 'range' | 'unclear'}；每个品种 + 周期只查一次库。
    One query per symbol + timeframe."""
    groups: dict = defaultdict(list)
    for p in positions:
        interval, sec = timeframe_for(p.hold_seconds)
        groups[(canonical_symbol(p.symbol), interval, sec)].append(p)
    out: dict = {}
    for (sym, interval, sec), ps in groups.items():
        opens = [_epoch(p.open_at) for p in ps]
        # 周末、假期会让 K 线比时间稀，按 3 倍时间往前读 / gaps make bars sparser than time: read 3x back
        series = _load(db, sym, interval, sec, min(opens) - 3 * LOAD_BARS * sec, max(opens)) if sym else None
        for p, ts in zip(ps, opens):
            out[(p.login, p.ticket)] = series.classify(ts) if series and series.close_t else "unclear"
    return out
