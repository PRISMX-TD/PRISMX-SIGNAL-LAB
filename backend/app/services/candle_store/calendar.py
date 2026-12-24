"""周期、周末休市 / intervals and the weekend break"""
import logging
from datetime import date, datetime, timedelta, timezone


logger = logging.getLogger("prismx.candle_store")

# 闸门要读库的三样东西——重放基线（回看窗内每根 bar 的 OHLCV 指纹）、前序收盘价
# （本批之前紧邻的 12 个收盘价）、落库去重（哪些时间戳已经存过）——现在都从每个
# (品种, 周期) 的**内存窗口**（_SeriesWindow）回答，不再逐次查 Supabase。
#
# **为什么**：这三条查询是全库 Egress 的绝对大头。2026-08-08 到 09-15 的 38 天里，
# 重放基线一条就读了 27.6 亿行（M1 回看 5 天 = 一次 7200 行 × 5 列 ≈ 480 KB），
# 约占总出站流量 63%；前序收盘价 1.01 亿次、去重 t IN 约 2 亿次。而它们回答的
# 问题只关乎 candles 表里**最近几天**的内容，且这张表在生产里只有本进程一个写入者
# （EA 喂价全部经过 persist_closed_bars）——一份随写入同步维护的内存镜像就能给出
# 与查库逐字节相同的答案。
#
# 09-06（203292a）曾给基线的 60 秒缓存加上「批次起点必须一致」的校验：语义是对的
# （回填批不能拿实时批的基线比），但 EA 每秒的 2 根增量批与每 60 秒的 500 根回填
# 批起点必然不同，交替到来把缓存反复作废，M1 从每分钟最多读一次变成两三次，
# Egress 09-07 起由 3 GB/天跳到 10-14 GB/天（运维手册踩坑 #83）。内存窗口按批次
# 起点在内存里切区间，这条校验自然成立、不再有缓存可被作废。
#
# **精确性边界**：窗口只保证 `covered_from` 之后与库一致。批次起点早于它（一次性
# 历史回填、EA 重连后送来几天前的数据）就退回原来的查库路径，语义一字不改。
# 多 worker（配了 REDIS_URL）时别的进程也在写库，每次读窗口前先拉「比内存最新一根
# 更晚」的行补齐；别的进程往更早处补洞的行会漏掉，这是已接受的取舍——
# 生产是单 worker，去重那一步另有唯一约束兜底（撞了就回库重查）。
#
# The three DB reads inside the gates — the replay baseline (OHLCV fingerprints
# across the lookback window), the preceding closes (12 closes right before the
# batch) and the persist dedup (which timestamps already exist) — are now answered
# from an in-memory window per (symbol, interval) instead of hitting Supabase on
# every push. They were the dominant egress source (the baseline query alone read
# 2.76 billion rows in 38 days, ~63% of all outbound bytes). They only concern the
# last few days of `candles`, and this process is the table's sole writer in
# production, so a mirror maintained alongside the writes gives byte-identical
# answers. The 2026-09-06 floor check on the old 60s cache was semantically right
# but let the EA's alternating tick/backfill batches invalidate it constantly,
# tripling egress from 09-07; slicing the in-memory window by batch floor keeps
# that semantics with nothing left to invalidate. Batches whose floor predates
# `covered_from` fall back to the original queries unchanged. With REDIS_URL set
# (multi-worker), rows newer than the in-memory tail are pulled before each read;
# rows another worker back-fills further in the past are not — an accepted
# trade-off, with the unique constraint as the dedup backstop.

# 窗口比最长回看还要多留这么多根：EA 的 backfill 批一次 500 根，它的 floor 在 500 根
# 之前，基线要从那再往前看一个 lookback。多留 100 根余量。
# The window keeps this many bars beyond the longest lookback: a 500-bar backfill
# batch has its floor 500 bars back and needs one more lookback before that.
WINDOW_EXTRA_BARS = 600

# 各周期的秒数,用于判断一根 K 线是否已经走完(t + 秒数 <= 当前时间)。
# Seconds per interval, used to decide whether a bar has closed (t + seconds <= now).
INTERVAL_SECONDS: dict[str, int] = {
    "1": 60,
    "5": 5 * 60,
    "15": 15 * 60,
    "60": 60 * 60,
    "240": 4 * 60 * 60,
    "D": 24 * 60 * 60,
}

# 7x24 交易、周末照常有真实行情的品种,不受下面的周末闸门约束。
# 判定用"是否以 BTC/ETH 等加密货币计价单位开头"会随新品种上线漏判,所以用显式集合:
# 漏掉一个加密品种只是让它的周末数据被拦(可发现、可修),而错把外汇放进来会让伪造
# 数据重新流进库里(难发现)。宁可保守。
# Symbols that genuinely trade 7x24 and have real weekend data, exempt from the
# weekend gate below. An explicit set rather than a "starts with BTC/ETH" rule,
# which would silently miss newly listed pairs: omitting a crypto symbol merely
# blocks its weekend data (visible and fixable), whereas wrongly admitting an FX
# pair lets fabricated bars back in (hard to notice). Prefer the conservative side.
WEEKEND_TRADING_SYMBOLS: frozenset[str] = frozenset({"BTCUSD", "ETHUSD"})

# 周末休市窗口(UTC):周五 21:00 收盘,周日 21:00 开盘（夏令时；冬令时各晚一小时，见下方 2026-11-27 说明）。
#
# 为什么用固定的 UTC 边界,而不是券商/MT5 的服务器时区:MT5 服务器时区本身是
# GMT+2(冬令时)/GMT+3(夏令时),会随夏令时切换,把它硬编码进来会在换季那周判错。
# 而"周末休市"这件事的物理边界是全球统一的——纽约周五收盘、悉尼周日开盘,对应
# 21:00 UTC 前后,不随任何券商的时区设置改变。喂价端时钟偏差也不影响:时间戳在
# routers/chart.py 的 _correct_future_skew() 里已经纠正成对齐服务器的标准 UTC 秒,
# 到这一层拿到的就是可直接比较的 UTC。
#
# 边界各留一小时余量(收盘用 21:00、开盘用 21:00),覆盖不同券商 20:55–22:05 的
# 细微差异和夏令时那一小时;代价是周五收盘前/周日开盘后最边缘的一小段真实 bar
# 可能被拦掉。这个取舍是刻意的:少存几根边缘 bar 对回测无实质影响,而放进来一段
# 伪造行情会污染指标、凭空造出信号。
#
# 前提:到这一层的时间戳必须是真 UTC。曾经不是——EA 用 TimeGMTOffset()(本地机器
# 偏移)去换算券商服务器时间,时间戳整条平移了两小时,于是这个闸门按错位后的时间
# 判断,拦掉的和放行的都不是原本该拦该放的那些。那是 EA 侧的 bug,不是边界取值的
# 问题,修在 BrokerUtcOffset()。
#
# An hour of margin on each side absorbs the 20:55–22:05 spread across brokers and
# the DST hour. The cost is that the most marginal real bars right before the
# Friday close or right after the Sunday open may be dropped. That trade-off is
# deliberate: a few missing edge bars don't meaningfully affect backtests, whereas
# admitting a stretch of fabricated data corrupts indicators and fabricates signals.
#
# This assumes timestamps reaching this layer are true UTC. They weren't once: the
# EA converted broker server time using TimeGMTOffset() (the local machine's
# offset), shifting the whole axis by two hours, so this gate judged shifted times
# and both admitted and rejected the wrong bars. That was an EA-side bug, not a
# problem with these bounds — fixed in BrokerUtcOffset().
#
# Weekend close window (UTC): Friday 21:00 to Sunday 21:00 under US DST (an hour later in winter; see the 2026-11-27 note below).
#
# Fixed UTC bounds rather than the broker's/MT5's server timezone: that timezone
# is itself GMT+2 (winter) / GMT+3 (summer) and shifts with DST, so hardcoding it
# would misjudge the changeover week. The physical boundary of "the weekend" is
# globally fixed — New York closes Friday, Sydney opens Sunday, both around 21:00
# UTC — independent of any broker's timezone setting. Feed clock skew doesn't
# matter either: timestamps are already corrected to server-aligned UTC seconds by
# _correct_future_skew() in routers/chart.py, so what arrives here is directly
# comparable UTC.
#
# An hour of margin on each side absorbs the 20:55–22:05 spread across brokers and
# the DST hour. The cost is that the most marginal real bars right before the
# Friday close or right after the Sunday open may be dropped. That trade-off is
# deliberate: a few missing edge bars don't meaningfully affect backtests, whereas
# admitting a stretch of fabricated data corrupts indicators and fabricates signals.
_FRIDAY = 4
_SATURDAY = 5
_SUNDAY = 6
WEEKEND_CLOSE_HOUR_UTC = 21  # 夏令时周五收盘钟点 / Friday close hour under US DST

# 2026-11-27 起周末边界跟随美国夏令时：外汇周末的真实边界是纽约 17:00，夏令时是
# 21:00 UTC、冬令时是 22:00 UTC。以前写死 21:00 UTC，冬天每个周五最后一小时的真实
# 行情（MC 服务器上有、收盘在 21:57 UTC 左右）全部被拦掉——与 MC 逐根对比时发现，
# 每周五 M1 少约 57 根、H1 少 1 根。周日开盘同理改为纽约 17:00，冬天 21:00–22:00
# UTC 本来就没有真实行情，以前那一小时放行的只可能是伪造 bar。
#
# Since 2026-11-27 the weekend bounds follow US DST: the real FX weekend boundary is
# 17:00 New York — 21:00 UTC in summer, 22:00 UTC in winter. The old fixed 21:00 UTC
# dropped the last real hour of every winter Friday (MC has bars until ~21:57 UTC);
# a bar-by-bar comparison against MC showed ~57 M1 bars and one H1 bar missing each
# Friday. The Sunday open follows New York 17:00 too: in winter there is no real data
# between 21:00 and 22:00 UTC, so that hour could only ever admit fabricated bars.


def _nth_sunday(year: int, month: int, n: int) -> date:
    first = date(year, month, 1)
    return first + timedelta(days=(6 - first.weekday()) % 7 + 7 * (n - 1))


def _us_dst_on(day: date) -> bool:
    """美国夏令时：3 月第二个周日起，到 11 月第一个周日前（切换发生在当地凌晨 2 点，
    周五/周日 17:00 这个时刻只看日期即可）。
    US DST: from the second Sunday of March up to the first Sunday of November (the
    switch is at 02:00 local, so for a 17:00 boundary the date alone decides)."""
    return _nth_sunday(day.year, 3, 2) <= day < _nth_sunday(day.year, 11, 1)


def weekend_boundary_hour_utc(day: date) -> int:
    """该日纽约 17:00 对应的 UTC 钟点（周五收盘 / 周日开盘都用它）。
    The UTC hour of 17:00 New York on that day (Friday close and Sunday open)."""
    return WEEKEND_CLOSE_HOUR_UTC if _us_dst_on(day) else WEEKEND_CLOSE_HOUR_UTC + 1


def _is_market_closed(t: float, symbol: str) -> bool:
    """判断时间戳 t(标准 UTC 秒)是否落在该品种的休市窗口内。

    只判周末,不判节假日:节假日表要按年、按品种、按券商维护,猜错会拦掉真实行情;
    而周末边界是固定的、可验证的。节假日期间的重放由 _is_replayed_duplicate() 那
    一层兜住——两层各管一段,互不依赖。

    Whether timestamp t (standard UTC seconds) falls in this symbol's closed
    window.

    Weekends only, no holiday calendar: holidays would need per-year, per-symbol,
    per-broker upkeep and a wrong guess drops real bars, whereas the weekend
    boundary is fixed and verifiable. Replays during holidays are caught by the
    _is_replayed_duplicate() layer instead — the two layers cover different ground
    and don't depend on each other.
    """
    if symbol.upper() in WEEKEND_TRADING_SYMBOLS:
        return False
    moment = datetime.fromtimestamp(t, timezone.utc)
    weekday = moment.weekday()
    if weekday == _SATURDAY:
        return True
    if weekday == _FRIDAY:
        return moment.hour >= weekend_boundary_hour_utc(moment.date())
    if weekday == _SUNDAY:
        return moment.hour < weekend_boundary_hour_utc(moment.date())
    return False


# 下单闸门（services/market_hours）在网关不可达时也按这份周末日历判休市，公开一个名字。
# The order gate (services/market_hours) reuses this weekend calendar as its fallback.
is_weekend_closed = _is_market_closed
