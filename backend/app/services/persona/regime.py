"""开仓那一刻的行情：顺势、逆势、盘整还是不明确。回头拿 K 线表（candles）算，不在下单时记录。

规则（2026-12-10 第二版）：
- 周期按持仓时长挑：不到 40 分钟看 M5，40 分钟到 1 天看 H1，超过 1 天看 H4；大一级周期用来确认
  （M5→H1、H1→H4、H4→D）。
- 只用开仓前已经收完的 K 线，不偷看开仓之后。
- 斜率 = EMA20 最近 10 根走的距离 ÷ ATR(14)；阈值不写死，按这个品种这个周期自己前 300 根的
  斜率排百分位（品种自适应）。
- 带宽 = BB(20, 2) 相对宽度在前 100 根里的百分位。
- 趋势：斜率百分位 ≥ 60%、带宽 ≥ 中位数、最近 10 根里至少 7 根 EMA 朝同一方向走、至少 7 根收盘
  站在 EMA 同一侧，且大一级周期的 EMA 也朝这个方向。
  趋势里跟着方向下单算「顺势」，反着下算「逆势」。
- 盘整：斜率百分位 ≤ 30% 且带宽 ≤ 第 40 百分位。
- 其余，以及 K 线不够、品种对不上、数据太旧，都算「不明确」。

Market regime at entry (with trend / against trend / range / unclear), computed after the fact.
Slope = EMA20 move over 10 bars / ATR14, ranked against the same series' prior 300 slopes (per-symbol
thresholds). Trend also needs 7/10 bars of EMA direction and closes on one side, plus a higher
timeframe EMA pointing the same way. The trade's side then makes it "with" or "against".
"""
from __future__ import annotations

import bisect
import math
from collections import defaultdict
from datetime import timezone

from app.models import Candle
from app.services.symbol_availability import canonical_symbol

REGIMES = ("with", "against", "range", "unclear")

# (持仓上限秒数, 周期, 每根秒数) / (hold upper bound, interval, bar seconds)
TIMEFRAMES = ((2400, "5", 300), (86400, "60", 3600), (float("inf"), "240", 14400))
HIGHER = {"5": ("60", 3600), "60": ("240", 14400), "240": ("D", 86400)}

EMA_LEN = 20
SLOPE_BARS = 10
ATR_LEN = 14
BB_LEN = 20
BB_K = 2.0
WIDTH_LOOKBACK = 100
SLOPE_LOOKBACK = 300
PERSIST_MIN = 7                  # 最近 SLOPE_BARS 根里至少几根同向 / of the last SLOPE_BARS bars
TREND_SLOPE_PCT = 0.6
RANGE_SLOPE_PCT = 0.3
TREND_WIDTH_PCT = 0.5
RANGE_WIDTH_PCT = 0.4
HTF_MIN_SLOPE_PCT = 0.0          # 大周期只要方向一致（2026-12-10 放宽）/ higher TF: direction only
MIN_BARS = EMA_LEN + SLOPE_BARS + 150   # 斜率百分位至少要有 150 个样本 / at least 150 slope samples
LOAD_BARS = EMA_LEN + SLOPE_BARS + SLOPE_LOOKBACK + 20
STALE_BARS = 3                   # 最后一根比开仓早超过 4 天或 3 根大周期就不算 / staleness
STALE_SECONDS = 4 * 86400


def timeframe_for(hold_seconds: float) -> tuple[str, int]:
    for limit, interval, sec in TIMEFRAMES:
        if hold_seconds < limit:
            return interval, sec
    return TIMEFRAMES[-1][1], TIMEFRAMES[-1][2]


def _epoch(dt) -> int:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp())


def _pct(values, x) -> float | None:
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    return sum(1 for v in vals if v <= x) / len(vals)


class Series:
    """一个品种一个周期的 K 线，指标一次算好，按时间二分查。/ One symbol+interval, indicators precomputed."""

    def __init__(self, bars: list[tuple[int, float, float, float]], bar_seconds: int):
        # bars: (t, h, l, c)，按 t 升序 / ascending by t
        self.bar_seconds = bar_seconds
        self.close_t = [t + bar_seconds for t, _, _, _ in bars]
        n = len(bars)
        self.closes = closes = [b[3] for b in bars]
        self.ema: list[float | None] = [None] * n
        self.atr: list[float | None] = [None] * n
        self.width: list[float | None] = [None] * n
        self.slope: list[float | None] = [None] * n      # 带符号 / signed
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
        for i in range(n):
            j = i - SLOPE_BARS
            if j >= 0 and self.ema[i] is not None and self.ema[j] is not None and self.atr[i]:
                self.slope[i] = (self.ema[i] - self.ema[j]) / self.atr[i]

    def _index(self, open_ts: int) -> int | None:
        """最后一根在开仓前收完的 K 线；太旧就不要。/ Last bar closed by the open, unless stale."""
        i = bisect.bisect_right(self.close_t, open_ts) - 1
        if i < 0 or open_ts - self.close_t[i] > max(STALE_SECONDS, STALE_BARS * self.bar_seconds):
            return None
        return i

    def _slope_pct(self, i: int) -> float | None:
        s = self.slope[i]
        if s is None:
            return None
        prior = [abs(x) for x in self.slope[max(0, i - SLOPE_LOOKBACK):i + 1] if x is not None]
        if len(prior) < 150:
            return None
        return _pct(prior, abs(s))

    def direction(self, open_ts: int) -> int:
        """大周期确认用：EMA 朝哪个方向、且不算太平。1 上、-1 下、0 没方向。
        For higher-TF confirmation: 1 up, -1 down, 0 flat / unknown."""
        i = self._index(open_ts)
        if i is None or self.slope[i] is None:
            return 0
        pct = self._slope_pct(i)
        if pct is None or pct < HTF_MIN_SLOPE_PCT:
            return 0
        return 1 if self.slope[i] > 0 else -1

    def classify(self, open_ts: int) -> tuple[str, int]:
        """→ ('trend' | 'range' | 'unclear', 方向 1/-1/0)。/ → (kind, direction)."""
        i = self._index(open_ts)
        if i is None or i < MIN_BARS - 1:
            return "unclear", 0
        s, w = self.slope[i], self.width[i]
        sp = self._slope_pct(i)
        wp = _pct(self.width[i - WIDTH_LOOKBACK:i + 1], w) if w is not None else None
        if s is None or sp is None or wp is None:
            return "unclear", 0
        if sp <= RANGE_SLOPE_PCT and wp <= RANGE_WIDTH_PCT:
            return "range", 0
        if sp < TREND_SLOPE_PCT or wp < TREND_WIDTH_PCT:
            return "unclear", 0
        d = 1 if s > 0 else -1
        lo = i - SLOPE_BARS + 1
        ema_steps = sum(1 for k in range(lo, i + 1)
                        if self.ema[k - 1] is not None and (self.ema[k] - self.ema[k - 1]) * d > 0)
        side_closes = sum(1 for k in range(lo, i + 1) if (self.closes[k] - self.ema[k]) * d > 0)
        if ema_steps < PERSIST_MIN or side_closes < PERSIST_MIN:
            return "unclear", 0
        return "trend", d


def _load(db, symbol: str, interval: str, bar_seconds: int, t_from: int, t_to: int) -> Series:
    rows = (db.query(Candle.t, Candle.h, Candle.l, Candle.c)
              .filter(Candle.symbol == symbol, Candle.interval == interval,
                      Candle.t >= t_from, Candle.t <= t_to)
              .order_by(Candle.t.asc())
              .all())
    return Series([(int(t), float(h), float(l), float(c)) for t, h, l, c in rows], bar_seconds)


def position_regimes(db, positions) -> dict:
    """{(login, ticket): 'with' | 'against' | 'range' | 'unclear'}；每个品种 + 周期只查一次库。
    One query per symbol + timeframe (plus its higher timeframe)."""
    groups: dict = defaultdict(list)
    for p in positions:
        interval, sec = timeframe_for(p.hold_seconds)
        groups[(canonical_symbol(p.symbol), interval, sec)].append(p)
    cache: dict = {}

    def series(sym, interval, sec, opens):
        # 周末、假期会让 K 线比时间稀，按 2 倍时间往前读 / gaps make bars sparser: read 2x back
        key = (sym, interval, min(opens), max(opens))
        if key not in cache:
            cache[key] = _load(db, sym, interval, sec, min(opens) - 2 * LOAD_BARS * sec, max(opens))
        return cache[key]

    out: dict = {}
    for (sym, interval, sec), ps in groups.items():
        opens = [_epoch(p.open_at) for p in ps]
        if not sym:
            for p in ps:
                out[(p.login, p.ticket)] = "unclear"
            continue
        s = series(sym, interval, sec, opens)
        hi_iv, hi_sec = HIGHER[interval]
        hs = None
        for p, ts in zip(ps, opens):
            kind, d = s.classify(ts) if s.close_t else ("unclear", 0)
            if kind == "trend":
                if hs is None:
                    hs = series(sym, hi_iv, hi_sec, opens)
                if not hs.close_t or hs.direction(ts) != d:
                    kind = "unclear"
            if kind == "trend":
                side = 1 if (p.side or "").upper() == "BUY" else -1
                kind = "with" if side == d else "against"
            out[(p.login, p.ticket)] = kind
    return out
