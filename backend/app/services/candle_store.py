"""K 线历史落库：只保存已经走完（收盘）的 K 线，供策略回测/长期回看使用。

与 `chart_store.py`（内存，图表画图用，重启即空）完全独立、互不依赖——
这里落库的是"走完的"K 线，`chart_store` 里既有走完的也有正在形成中的那根。

Persists only closed (finished) candles for backtesting/longer lookback.
Fully independent of `chart_store.py` (in-memory, powers the live chart,
cleared on restart) — this module stores finished bars only; `chart_store`
also holds the still-forming bar.
"""
import asyncio
import bisect
import json
import logging
import threading
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from math import gcd

from sqlalchemy.exc import IntegrityError
from starlette.concurrency import run_in_threadpool

from app.core.database import SessionLocal
from app.models import Candle, CandleEval
from app.services import shared_cache, shared_state
from app.services.activity_log import prune_expired as prune_expired_activity
from app.services.page_stats import prune_visitor_days, purge_admin_visitors
from app.services.settings_store import get_candle_settings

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
WEEKEND_OPEN_HOUR_UTC = 21   # 夏令时周日开盘钟点 / Sunday open hour under US DST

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


# 每天扫一次即可,K 线不是分秒必争的时效数据 / once a day is plenty; candles aren't latency-sensitive
RETENTION_SWEEP_INTERVAL_SECONDS = 24 * 60 * 60

# 首轮清扫延后一点再开始,让 uvicorn 先 bind 端口。清扫单轮要一分多钟,顶在启动
# 路径上会让 nginx 全程 502;延后多久不重要,清掉的都是过期数据,不差这几秒。
# Delay the first sweep so uvicorn binds the port first. A pass takes over a
# minute, and sitting on the startup path makes nginx serve 502s the whole time;
# the exact delay doesn't matter since only stale data is being removed.
RETENTION_SWEEP_STARTUP_DELAY_SECONDS = 30


# 判定"重放副本"时,拿新 bar 与最近这么长时间内的已存 bar 比对。
#
# 早先这里是"最近 8 根"的滑动窗口,已被生产数据证伪:休市期间喂价端不只在两三个
# 模板之间交替,还会把**整段行情原样平移**——实测把 04:00–06:00 那 24 根 5 分钟线
# 搬到 06:00–08:00,每一根的原件都在 24 根之前。滑动窗口每接受一根就把它推进基线、
# 挤掉最老的一根,原件早被挤出去了,于是整段一根都拦不住。把窗口调大不是办法:已
# 验证放宽到 32 根会开始误判 4 小时线上跨越数月的偶然重合。
#
# 改成按时间跨度取基线。选 26 小时的依据:重放的原件一定来自"收盘前的真实行情",
# 而收盘时刻与当前时刻的距离在周末最长也就一天出头(周五收盘到周日重放的高峰),
# 26 小时能覆盖到收盘前那一段,又不会长到把几天前的行情拉进来比。
# 与"整段平移"正交:平移的偏移量是小时级(实测 2 小时),原件必然还在这个跨度内。
#
# Baseline for replay detection is now a time span, not a bar count.
#
# The previous "last 8 bars" sliding window was disproved by production data:
# while the market is closed the feed doesn't only alternate between a couple of
# templates, it also **replays whole stretches verbatim** — observed shifting the
# 24 five-minute bars of 04:00–06:00 onto 06:00–08:00, putting every original 24
# bars back. A sliding window pushes each accepted bar onto the baseline and
# evicts the oldest, so the originals were long gone and not one of them was
# caught. Enlarging the window isn't the fix: widening to 32 was verified to
# start misjudging coincidental matches months apart on the 4-hour series.
#
# 26 hours is chosen because a replay's original always comes from the real
# session before the close, and the distance from that close is at most a bit
# over a day (Friday close through the peak of weekend replaying). It reaches
# back past the close without dragging in days-old prices. This is orthogonal to
# the whole-stretch shifting: those offsets are hours (2h observed), so the
# original stays well inside the span.
#
# 26 小时只够覆盖普通周末。节假日连休(圣诞、元旦,或市场突然放假)会把休市拉长到
# 两三天甚至更久,那时重放的原件落在 26 小时之外,判定会和当初的滑动窗口一样整段
# 失效——已用 12 月场景实测确认:周三收盘、周五重放,间隔 48 小时,24 根副本里 23
# 根被照单全收。
#
# 但不能简单把常量调到 100 小时:跨度越长,基线里塞进的历史行情越多,4 小时线上
# 跨越数日的偶然重合就会开始被误判成副本(把窗口从 8 根放宽到 32 根时已经观察到
# 这个失效模式)。所以按周期分档:短周期(1/5/15 分钟)一天就有几百根,靠"根数"就足
# 以区分真伪,跨度可以给得很长而不担心误判;长周期(240 分钟、日线)本身根数稀少,
# 跨度必须收紧,否则会拿几周前的行情来比。
#
# 26 hours only covers an ordinary weekend. Holiday closures (Christmas, New
# Year, or a market that suddenly shuts) stretch the gap to two or three days or
# more, putting the replay's original outside the span — at which point the check
# fails wholesale exactly as the old sliding window did. Verified against a
# December scenario: a Wednesday close replayed on Friday, 48 hours apart, had 23
# of 24 copies accepted.
#
# Simply raising the constant to ~100 hours isn't safe either: a longer span pulls
# more history into the baseline, and coincidental matches days apart on the
# 4-hour series start being misjudged as copies (the same failure mode observed
# when widening the window from 8 to 32 bars). So the span is tiered by interval:
# short intervals (1/5/15m) have hundreds of bars per day, so sheer bar count
# distinguishes real from fake and the span can be generous; long intervals (240m,
# daily) are inherently sparse and need a tighter span or they'd be compared
# against weeks-old prices.
REPLAY_LOOKBACK_SECONDS = 26 * 60 * 60

# 按周期定制的基线跨度。未列出的周期回落到 REPLAY_LOOKBACK_SECONDS。
#
# 短周期给到 5 天:足以覆盖"周五收盘 → 下周三还在重放"这种极端长假,而 1 分钟线 5
# 天也就 7200 根,量化到小数第六位的五字段全等在真实行情里几乎不可能碰巧发生。
# 240 分钟线维持 26 小时不变:它一天只有 6 根,跨度放长最容易误伤——之前正是在这个
# 周期上验证出跨月偶然重合的误判。日线同理保持最短。
#
# Per-interval baseline spans; intervals not listed fall back to the constant.
#
# Short intervals get 5 days: enough for "Friday close still being replayed the
# following Wednesday", and 5 days of M1 is only ~7200 bars, where an exact
# five-field match quantised to six decimals essentially cannot occur by chance in
# real data. The 4-hour series stays at 26 hours: with only 6 bars a day it's the
# most vulnerable to a long span — it's the very series on which months-apart
# coincidental matches were observed. Daily stays tight for the same reason.
REPLAY_LOOKBACK_SECONDS_BY_INTERVAL: dict[str, int] = {
    "1": 5 * 24 * 60 * 60,
    "5": 5 * 24 * 60 * 60,
    "15": 5 * 24 * 60 * 60,
    "60": 3 * 24 * 60 * 60,
    "240": 26 * 60 * 60,
    "D": 26 * 60 * 60,
}

# 基线的行数上限,纯粹是防御性的内存/查询开销上限,不参与判定语义。
#
# 这个上限必须大于最长跨度实际会取到的行数,否则它会**悄悄**变成真正的窗口:查询按
# 时间倒序取,一旦被截断,跨度里最早的那些行(正是长假重放要比对的原件)会被丢掉,
# 判定退化成"最近 N 根"——也就是最初那个已被生产证伪的失效模式,而且没有任何报错。
# 1 分钟线 5 天 = 7200 根,给到 12000 留出余量。
#
# A defensive cap on baseline rows (memory/query cost only, no semantic role).
#
# It must exceed the row count the longest span actually reaches, or it silently
# becomes the real window: the query orders by time descending, so truncation drops
# the oldest rows in the span — precisely the originals a holiday replay needs to
# be compared against — degenerating the check into "last N bars", the very failure
# mode production already disproved, with no error to show for it. Five days of M1
# is 7200 bars, so 12000 leaves headroom.
REPLAY_BASELINE_MAX_ROWS = 12000

# OHLC 比较的精度:价格量化到小数第几位算"同一个报价"。价格是 Float 列,经过 JSON
# 与 float 往返后同一个报价可能有末位误差,精确相等会漏判;而外汇报五位小数,量化到
# 第六位远细于最小价位变动,不会把两个真正不同的价格合并成一个。
# 判定实现见 _replay_key():量化后进 set 做哈希查找,不再逐根比浮点差值。
# Precision for OHLC matching: the decimal place at which two prices count as the
# same quote. Prices are Float columns and a JSON/float round trip can leave
# last-bit error, so exact equality would miss matches; FX quotes to five
# decimals, and rounding at the sixth is far finer than the minimum tick, so two
# genuinely different prices are never merged.
# See _replay_key() for the implementation: quantised keys go into a set for hash
# lookup rather than per-bar float-difference comparisons.
_PRICE_DECIMALS = 6


# 喂价端换算 UTC 时可能用到的最细时区粒度(秒)。现实中券商时区偏移只有整小时或
# 半小时(GMT+5:30 这类),EA 侧的 BrokerUtcOffset() 也正是按这个粒度量化的。
# The finest timezone granularity a feed may use when converting to UTC. Real
# broker offsets are only ever whole or half hours (GMT+5:30 and friends), and the
# EA's BrokerUtcOffset() quantises to exactly this granularity.
_TIMEZONE_QUANTUM_SECONDS = 1800


def _grid_seconds(interval_seconds: int) -> int:
    """这个周期的时间戳必须对齐到的网格(秒)——不管喂价端在哪个时区都成立的那个。

    不能直接用 interval_seconds 本身。分钟级周期(1/5/15 分钟)确实对齐到 UTC 整点
    网格,因为它们的长度整除半小时:喂价端减掉一个整数倍的半小时偏移后,网格位置不
    变。但 1 小时/4 小时/日线不是——它们对齐的是**券商当地的整点/午夜**,而券商可能
    在半小时时区(GMT+5:30),此时一根真实的小时线换算成 UTC 后就落在 :30 上。按
    interval_seconds 判会把这类券商的全部长周期 bar 误杀。

    取 gcd(周期长度, 半小时)得到"任何时区偏移下都必然成立"的最细网格:
      1 分钟 → 60、5 分钟 → 300、15 分钟 → 900、1 小时/4 小时/日线 → 1800。
    这个粒度足以抓住本次要防的错位(整分钟级),又不会误判任何合法时区。
    代价是 1 分钟线上的整分钟错位无法用网格判出来(60 秒的平移把网格映射回自身),
    这是这个判据的固有盲区,不是取值保守——没有外部信息可以区分。

    The grid (in seconds) this interval's timestamps must sit on, chosen so it
    holds regardless of the feed's timezone.

    interval_seconds itself won't do. Minute-level intervals (1/5/15m) genuinely
    align to the UTC grid because their length divides the half hour: subtracting a
    whole number of half-hour offsets leaves the grid position unchanged. H1/H4/D
    do not — they align to the *broker's local* hour/midnight, and a broker in a
    half-hour zone (GMT+5:30) produces a genuine hourly bar that lands on :30 once
    converted to UTC. Testing against interval_seconds would reject every
    long-interval bar from such a broker.

    gcd(interval, half hour) gives the finest grid that must hold under any
    timezone offset: 60 / 300 / 900 for 1/5/15m, 1800 for H1/H4/D. That's fine
    enough to catch the whole-minute misalignment this gate targets without
    misjudging any legitimate zone.
    The cost is that a whole-minute shift on the 1-minute series can't be detected
    this way (a 60s shift maps that grid onto itself). That's an inherent blind spot
    of the predicate rather than a conservative choice — no external information
    exists to distinguish the two.
    """
    return gcd(interval_seconds, _TIMEZONE_QUANTUM_SECONDS)


def _replay_key(bar: dict) -> tuple:
    """把一根 bar 的 OHLCV 压成可哈希的指纹,用于 O(1) 判重。

    价格量化到 _PRICE_DECIMALS 位小数:黄金报两位小数、外汇五位,量化到第六位不会把
    两个真正不同的报价合并,也能吸收 JSON/float 往返的末位误差。
    原来逐根线性比对在基线只有 8 根时无所谓,改成按时间跨度取基线后可达上千根(短
    周期放宽到 5 天后上限是 12000 根),一批又有几十根,再线性扫就是几十万次浮点比较;
    指纹入 set 后判定与基线大小无关——这也是能把跨度放宽到覆盖长假的前提。

    Collapses a bar's OHLCV into a hashable fingerprint for O(1) matching.

    Prices are quantised to _PRICE_DECIMALS: gold quotes to 2 decimals and FX to
    5, so rounding at the 6th never merges two genuinely different quotes, while
    still absorbing JSON/float round-trip error. The previous per-bar linear scan
    was fine against an 8-row baseline, but with a 26-hour span the baseline
    reaches thousands of rows and a batch carries dozens — a linear scan would
    mean tens of thousands of float comparisons. With fingerprints in a set the
    check no longer depends on baseline size.
    """
    return (
        round(bar["o"], _PRICE_DECIMALS),
        round(bar["h"], _PRICE_DECIMALS),
        round(bar["l"], _PRICE_DECIMALS),
        round(bar["c"], _PRICE_DECIMALS),
        bar.get("v", 0),
    )


# "价格停滞"判定:连续这么多根 bar 的收盘价完全不变,就认为该品种已经休市。
#
# 为什么需要这条:节假日、以及"突如其来"的临时休市(券商单方面停某个品种、突发事件
# 导致市场关闭)都不在任何固定日历里,按日期判一定会漏。而所有休市场景有一个共同的、
# 可直接观测的特征——真实成交停止后,报价不再变化。判这个特征不需要知道"今天是什么
# 节日",也不需要按年维护任何表,新品种上线、券商换规则都自动适用。
#
# 阈值取 6 根的依据:真实行情里连续 6 根收盘价完全相同(量化到小数第六位)需要极低的
# 流动性,在主要品种上不会发生;而只要 6 根就能在休市后很快收敛,不至于放进去太多。
# 取太小(比如 2~3 根)会误伤亚洲时段的清淡盘,那时确实可能连续两三根几乎不动。
#
# 与另外两道闸门正交:周末闸门按固定日期判、重放判定要求与历史某根全等,而这条只看
# "价格有没有在动",既不需要日历也不要求副本与历史重合——EA 若生成全新的、缓慢漂移
# 的伪造数据,前两道都拦不住,这条能拦住其中最常见的一类(报价冻结)。
#
# Stall detection: this many consecutive bars with an unchanged close means the
# symbol's market is treated as shut.
#
# Why this is needed: holidays and *sudden* closures (a broker unilaterally halting
# a symbol, an event shutting the market) appear in no fixed calendar, so any
# date-based rule will miss them. Every closure does share one directly observable
# trait, though — once real trading stops, the quote stops changing. Detecting that
# requires no knowledge of which holiday it is and no yearly upkeep, and it applies
# automatically to newly listed symbols and changed broker rules.
#
# The threshold of 6 comes from real data needing extraordinarily thin liquidity to
# print 6 consecutive identical closes (quantised to six decimals), which doesn't
# happen on major symbols, while still converging quickly after a close. A smaller
# value (2–3) would misfire during quiet Asian hours, where two or three nearly
# static bars genuinely occur.
#
# Orthogonal to the other two gates: the weekend gate judges by fixed dates and the
# replay check demands an exact match against history, whereas this one only asks
# whether the price is moving — no calendar, no need for the copy to coincide with
# history. If the EA produced wholly novel, slowly drifting fabrications the first
# two would miss them; this catches the most common such class (a frozen quote).
STALLED_CLOSE_BARS = 6

# M1 例外放宽到 10 根(2026-11-27):清淡时段(节假日晚上)的外汇 M1 会出现 1 跳一根、
# 连续 6~7 根收盘价不变的真实行情——与 MC 逐根对比时 EURUSD 有 4 根这样被当成休市
# 丢掉。M1 一根才 1 分钟,阈值 10 意味着真正休市时最多漏进 9 分钟的冻结 bar,剩下的
# 仍由周末窗口与重放判定兜住。其它周期保持 6。
# M1 is relaxed to 10 (2026-11-27): thin FX hours (holiday evenings) genuinely print
# 6–7 consecutive one-tick M1 bars with an unchanged close — the MC comparison found 4
# such EURUSD bars dropped as "closed". At one minute per bar, 10 lets at most 9 minutes
# of frozen bars through a real closure; other intervals keep 6.
STALLED_CLOSE_BARS_BY_INTERVAL = {"1": 10}


def _stalled_tail_length(
    bars: list[dict], previous_closes: list[float], threshold: int = STALLED_CLOSE_BARS,
) -> int:
    """返回这批 bar 末尾有多少根处于"价格停滞"状态,应当作休市数据丢弃。

    丢的是**尾段**而不是头段:停滞一旦确认,从确认那根起往后全部是休市数据。头几根
    (凑够阈值之前的那些)反而必须放行,原因见下面循环处的注释。

    previous_closes 是库里已存的、紧邻这批之前的收盘价(时间升序)。必须带上它:休市
    后的第一批 bar 自身可能只有两三根,单看批内凑不满阈值,要接上库里那段才能判出
    "已经连续 N 根不动了"。

    完全平坦的 bar(h == l)不豁免:这里判的正是"价格不动",而平坦恰恰是休市冻结报价
    最典型的形态——_is_replayed_duplicate() 豁免平坦 bar 是因为它没有可被复制的内部
    结构、无法作为"副本"的证据,与这里的判据无关,两者不冲突。

    How many bars at the end of this batch are stalled and should be dropped as
    closed-market data.

    The **tail** is dropped, not the head: once a stall is confirmed, that bar and
    everything after it is closed-market data. The leading bars (those before the
    threshold is reached) must instead be let through; see the comment at the loop.

    previous_closes are the stored closes immediately preceding this batch (ascending
    order). They're required because the first batch after a close may itself hold
    only two or three bars — too few to reach the threshold on their own — and needs
    the stored tail to establish that the price has been static for N bars.

    Perfectly flat bars (h == l) are not exempt here: a static price is exactly what
    this checks, and flatness is the classic shape of a frozen quote.
    _is_replayed_duplicate() exempts flat bars because they carry no copyable
    internal structure and so can't evidence a *copy* — a different question, so the
    two rules don't conflict.
    """
    if not bars:
        return 0
    # 用与重放判定相同的量化精度,避免 JSON/float 往返的末位误差被当成"价格在动"。
    # Same quantisation as the replay check, so JSON/float round-trip error in the
    # last bit isn't mistaken for the price moving.
    prior = [round(c, _PRICE_DECIMALS) for c in previous_closes]
    batch = [round(b["c"], _PRICE_DECIMALS) for b in bars]

    # 把库里那段和本批接成一条连续序列,索引 offset 之后才是本批。这样"连续多少根不
    # 动"就是一次普通的游程统计,不必区分"来自库里"还是"来自批内"。
    # Splice the stored tail onto the batch as one continuous series, with the batch
    # starting at index `offset`. The "how many consecutive static bars" question is
    # then a plain run-length count, with no need to distinguish stored from batch.
    series = prior + batch
    offset = len(prior)

    # 从批次第一根往后走,累计"当前价格已经连续多少根没变"。
    #
    # 达到阈值之后的每一根都判为休市数据。阈值之内的前几根**必须放行**:休市刚发生的
    # 那一刻,"价格连续 3 根没动"与"亚洲时段清淡盘"在数据上无法区分,此时丢弃就会误伤
    # 真实行情。代价是每次休市会漏进阈值-1 根冻结 bar,这是这个判据的固有下限——它换来
    # 的是不需要任何日历、对突发休市同样有效。剩下那几根若与历史全等,还有重放判定兜。
    #
    # Walk forward from the batch's first bar, tracking how many consecutive bars the
    # current price has held.
    #
    # Every bar past the threshold is judged closed-market data. The first few within
    # the threshold **must be let through**: at the moment a closure begins, "the price
    # hasn't moved for 3 bars" is indistinguishable from a thin Asian session, and
    # dropping then would discard real data. The cost is that each closure admits
    # threshold-1 frozen bars — the inherent floor of this approach, in exchange for
    # needing no calendar and working on unscheduled closures. Any of those remaining
    # bars that exactly match history are still caught by the replay check.
    run = 1
    for i in range(1, offset + len(batch)):
        run = run + 1 if series[i] == series[i - 1] else 1
        if i < offset:
            continue
        if run >= threshold:
            # 一旦确认停滞,这一根及其之后全部丢弃。不再检查是否"恢复波动":冻结价格之后
            # 若又开始变动,那是喂价端在伪造行情,而不是市场重开——市场重开会先有真实成交,
            # 表现为价格跳变,而跳变后的那批 bar 会以新批次进来,届时游程从 1 重新起算,
            # 自然放行。
            # Once a stall is confirmed, this bar and everything after it is dropped. No
            # check for "movement resumed": a price that starts varying after a freeze is
            # the feed fabricating data, not the market reopening — a genuine reopen
            # begins with real trades, i.e. a price jump, and those bars arrive in a later
            # batch where the run restarts at 1 and passes naturally.
            return len(batch) - (i - offset)
    return 0


def _stalled_run_indices(
    bars: list[dict], previous_closes: list[float], threshold: int = STALLED_CLOSE_BARS,
) -> set[int]:
    """历史回填用：只标出处于停滞游程里的那几根（游程第 threshold 根起），价格一动就恢复放行。

    为什么历史批次不能沿用「丢尾段」（2026-11-27）：一次历史回填一批 2000 根，直接来自
    MT5 / MC 服务器，不是实时喂价端。USDCHF 在每天 22:00 UTC 换日前后会有 10 多分钟收盘
    价不动，按丢尾段规则这一批停滞点之后的 1000 多根真实 bar 全部被扔掉——回填 4 个新
    外汇时 USDCHF 的 M1 少了近四分之一。实时路径每次只推几根，下一批价格一动游程就从 1
    重来，本来就是「只丢停滞那一段」；这里让大批次得到与小批次相同的结果。
    For history seeding (2026-11-27): mark only the bars inside a stalled run (from the
    threshold-th on) and resume once the price moves. A history batch is 2000 bars straight
    from MT5/MC; USDCHF holds its close for 10+ minutes around the 22:00 UTC rollover, and
    the tail rule then discarded the remaining 1000+ real bars of the batch — nearly a
    quarter of the seeded USDCHF M1. The live path pushes a few bars at a time, so its run
    already restarts in the next batch; this gives a large batch the same outcome.
    """
    prior = [round(c, _PRICE_DECIMALS) for c in previous_closes]
    series = prior + [round(b["c"], _PRICE_DECIMALS) for b in bars]
    offset = len(prior)
    dropped: set[int] = set()
    run = 1
    for i in range(1, len(series)):
        run = run + 1 if series[i] == series[i - 1] else 1
        if i >= offset and run >= threshold:
            dropped.add(i - offset)
    return dropped


def _is_replayed_duplicate(bar: dict, recent: set[tuple]) -> bool:
    """判断一根 bar 是不是喂价端重放的旧 bar 副本(休市期间的伪造 K 线)。

    休市之后 EA 仍然连着 MT5、仍然按周期推 bar,但推的不是冻结报价,而是把收盘前
    真实 bar 的 **o/h/l/c/v 五个字段整根复制**,只换上新的时间戳。实测有两种形态:

    形态一,少数模板来回交替(XAUUSD/15,2026-07-24 周五收盘后):

        20:30 o=4053.36 h=4055.70 l=4051.30 c=4055.12 v=1002   ← 真实
        20:45 o=4055.12 h=4055.77 l=4051.82 c=4052.66 v=795    ← 真实
        21:00 o=4055.12 h=4055.77 l=4051.82 c=4052.66 v=795    ← 20:45 的副本
        22:45 o=4053.36 h=4055.70 l=4051.30 c=4055.12 v=1002   ← 20:30 的副本
        (一直交替到周一开盘)

    形态二,整段行情原样平移(XAUUSD/5,2026-08-01 周六),偏移固定 2 小时:

        06:00 = 04:00 的副本
        06:05 = 04:05 的副本
        ...   (连续 24 根,一根不差)
        07:55 = 05:55 的副本

    形态二是"最近 8 根"滑动窗口失效的原因——每根的原件都在 24 根之前,而窗口每
    接受一根就挤掉最老的一根,原件早已不在基线里。所以基线按时间跨度取
    (REPLAY_LOOKBACK_SECONDS),不按根数。

    这些 bar 时间上确实"已收盘",能通过收盘判定,但它们不是行情。落库后:
      ① 回测图上休市段被一长串来回重复的蜡烛填满(两个模板一涨一跌,于是呈现为
         红绿相间的平带),真实的周末跳空被抹平;
      ② 更要紧的是回测被污染:同一段价格被反复喂给指标,BOLL 这类基于标准差的
         指标在这里收缩、均线被拉平,一到周一开盘必然触发穿越,凭空造出入场
         信号,胜率与信号数因此失真。

    判定用"整根 OHLCV 与近期某根完全相同",不去猜交易时段:时段表要处理各品种
    时段、夏令时、逐年变化的节假日和 broker 差异,维护成本高且猜错窗口会删掉真
    实 bar(不可逆)。而五个字段(两位小数的价格 + 上千的成交量)同时逐一相同,在
    真实行情里实际上不会发生,是个可直接验证的特征。

    注意不能只比价格:真实行情里相邻 bar 的 OHLC 偶然接近是可能的,但连 volume
    都一模一样才是"整根复制"的铁证,所以 volume 必须参与比较。

    Detects a bar that is a replayed copy of an older one (a fabricated bar
    pushed while the market is closed).

    After the close the EA stays connected to MT5 and keeps pushing bars on
    schedule — but not frozen quotes. It copies **all five o/h/l/c/v fields**
    of the last few real bars verbatim, stamps them with new timestamps, and
    cycles between two or three templates. Observed on XAUUSD/15 after the
    2026-07-24 Friday close (see the table above).

    These bars have genuinely "closed" in time terms and pass the closed check,
    but they aren't market data. Once stored:
      ① the backtest chart fills the closed session with a long run of
         repeating candles (the two templates being one up and one down, which
         renders as the red/green flat band), erasing the real weekend gap;
      ② more importantly the backtest is corrupted: the same stretch of price
         is fed to the indicators over and over, so stddev-based ones like
         Bollinger contract and moving averages flatten, making a cross at the
         Monday open inevitable — fabricated entry signals that skew win rate
         and signal counts.

    The predicate is "the whole OHLCV matches a recent bar" rather than a
    guess at trading sessions: a session calendar has to handle per-symbol
    hours, DST, yearly-changing holidays and broker differences, and guessing
    the window wrong deletes real bars (irreversible). Five fields matching
    exactly (two-decimal prices plus four-digit volume) effectively cannot
    happen in live data, which makes it a directly verifiable signal.

    Volume must take part in the comparison: neighbouring real bars can happen
    to have similar OHLC, but an identical volume as well is what proves the
    bar is a verbatim copy.

    完全平坦的 bar(h == l,即整根没有任何高低差)不参与判定,直接放行。这种 bar 没
    有"可被复制的内部结构",连续出现只说明该周期内价格确实没动过(极低流动性、或
    合成/测试数据),不是重放的证据;把它们也当副本删掉会误伤真实的平盘行情。生产
    上观察到的重放副本都带着真实的高低差(rng 3~8 美元),不受这条豁免影响。

    Perfectly flat bars (h == l, i.e. no intrabar range at all) are exempt and
    always pass. Such a bar has no internal structure that could be copied, so a
    run of them only means the price genuinely didn't move in that period (very
    thin liquidity, or synthetic/test data) — that isn't evidence of replay, and
    dropping them would discard real flat markets. The replays observed in
    production all carry a real high/low range (3–8 dollars), so this exemption
    doesn't weaken the fix.

    跳动数很少的 bar(v < REPLAY_MIN_TICK_VOLUME)同理豁免(2026-11-27):清淡时段
    外汇 M1 常见 2~3 跳、高低差一个点的 bar,同一价位附近几小时内会自然出现一模一样
    的 OHLCV——与 MC 逐根对比时,感恩节晚上 EURUSD 就这样被误删了 15 根真实 bar。
    指纹里的 volume 只有一位数时已不足以证明"整根复制";生产上见过的重放副本 volume
    都在数百到上千。
    Bars with very few ticks (v < REPLAY_MIN_TICK_VOLUME) are exempt for the same
    reason (2026-11-27): in thin hours FX M1 prints 2–3-tick, one-point-range bars that
    naturally repeat the exact OHLCV within hours — the MC comparison found 15 real
    EURUSD bars wrongly dropped on Thanksgiving evening. A single-digit volume can't
    prove a verbatim copy; production replays carried volumes in the hundreds.
    """
    if bar["h"] == bar["l"]:
        return False
    if (bar.get("v") or 0) < REPLAY_MIN_TICK_VOLUME:
        return False
    return _replay_key(bar) in recent


REPLAY_MIN_TICK_VOLUME = 10


# ---- 内存窗口 / in-memory window -----------------------------------------------------

def _window_span_seconds(interval: str) -> int:
    """该周期的内存窗口跨度：最长回看 + WINDOW_EXTRA_BARS 根。
    Window span for an interval: the lookback plus WINDOW_EXTRA_BARS bars."""
    seconds = INTERVAL_SECONDS.get(interval, 60)
    lookback = REPLAY_LOOKBACK_SECONDS_BY_INTERVAL.get(interval, REPLAY_LOOKBACK_SECONDS)
    return lookback + WINDOW_EXTRA_BARS * seconds


class _SeriesWindow:
    """一个 (品种, 周期) 最近一段已落库 bar 的内存镜像。

    三个索引各答一个问题：`ts`（升序时间戳）答"哪些 t 已存在 / 紧邻某时刻之前的
    几根是谁"；`rows`（t → 收盘价与指纹）答前序收盘价；`t_by_key` 答"这个 OHLCV
    指纹在哪些时刻出现过"，重放判定只需看其中有没有落在 [floor - lookback, floor) 的。
    `covered_from` 之后与库一致；之前的问题一律回答 None，让调用方回库。

    A mirror of a series' recently persisted bars. `ts` answers existence and
    "the n bars right before t", `rows` the preceding closes, `t_by_key`
    "when did this fingerprint occur" (replay = any occurrence inside
    [floor - lookback, floor)). Exact from `covered_from` on; anything earlier
    returns None so the caller falls back to the database.
    """

    __slots__ = ("lock", "ts", "rows", "t_by_key", "covered_from", "synced_ver", "synced_at")

    def __init__(self) -> None:
        # 上次从库同步"别的 worker 写的行"时读到的序列版本号与时刻（多 worker 才用）。
        # Series version and monotonic time of the last sync of other workers' rows.
        self.synced_ver: str | None = None
        self.synced_at = float("-inf")
        self.lock = threading.RLock()
        self.ts: list[int] = []
        self.rows: dict[int, tuple[float, tuple]] = {}      # t -> (close, 指纹 / fingerprint)
        self.t_by_key: dict[tuple, set[int]] = {}
        self.covered_from: int | None = None

    def add(self, t: int, o: float, h: float, l: float, c: float, v) -> None:
        if t in self.rows:
            return
        key = _replay_key({"o": o, "h": h, "l": l, "c": c, "v": v})
        bisect.insort(self.ts, t)
        self.rows[t] = (c, key)
        self.t_by_key.setdefault(key, set()).add(t)

    def replace(self, t: int, o: float, h: float, l: float, c: float, v) -> None:
        """改写已有一行的值（persist 纠正已存 bar 时用）。/ Rewrite an existing row's values."""
        old = self.rows.get(t)
        if old is not None:
            hits = self.t_by_key.get(old[1])
            if hits is not None:
                hits.discard(t)
                if not hits:
                    del self.t_by_key[old[1]]
            del self.rows[t]
            self.ts.remove(t)
        self.add(t, o, h, l, c, v)

    def has_t(self, t: int) -> bool:
        with self.lock:
            return t in self.rows

    def evict_below(self, cutoff: int) -> None:
        """丢掉 cutoff 之前的行并把一致性下界抬到 cutoff。
        Drop rows before cutoff and raise the consistency floor to it."""
        if self.covered_from is not None and cutoff <= self.covered_from:
            return
        idx = bisect.bisect_left(self.ts, cutoff)
        for t in self.ts[:idx]:
            _c, key = self.rows.pop(t)
            hits = self.t_by_key.get(key)
            if hits is not None:
                hits.discard(t)
                if not hits:
                    del self.t_by_key[key]
        del self.ts[:idx]
        self.covered_from = cutoff if self.covered_from is None else max(self.covered_from, cutoff)

    def previous_closes(self, before_t: int, n: int) -> list[float] | None:
        """紧邻 before_t 之前的 n 个收盘价（升序）。内存里不足 n 根、或 before_t 早于
        一致性下界时返回 None——库里可能还有更早的行，交给调用方查。
        The n closes right before before_t, ascending; None when memory can't be
        sure it holds all of them."""
        with self.lock:
            if self.covered_from is None or before_t < self.covered_from:
                return None
            idx = bisect.bisect_left(self.ts, before_t)
            if idx < n:
                return None
            return [self.rows[t][0] for t in self.ts[idx - n:idx]]

    def baseline(self, floor: int, lookback: int, max_rows: int):
        """[floor - lookback, floor) 这段的指纹视图；区间起点早于一致性下界时返回 None。
        A fingerprint view over [floor - lookback, floor); None if the window can't cover it."""
        lo = floor - lookback
        with self.lock:
            if self.covered_from is None or lo < self.covered_from:
                return None
            hi_idx = bisect.bisect_left(self.ts, floor)
            lo_idx = bisect.bisect_left(self.ts, lo)
            # 与查库的 LIMIT 同义：只看 floor 之前最近的 max_rows 根。
            # Same as the query's LIMIT: only the max_rows most recent bars before floor.
            if hi_idx - lo_idx > max_rows:
                lo = self.ts[hi_idx - max_rows]
        return _BaselineView(self, lo, floor)


class _BaselineView:
    """把窗口的一段时间区间伪装成指纹集合：`key in view` 问"这个指纹在区间内出现过吗"，
    `add` 记本批已接受的 bar（批内连锁判定），不写回窗口。
    A time slice of the window posing as a fingerprint set for _is_replayed_duplicate:
    membership asks whether the fingerprint occurred inside the slice; `add` records
    bars accepted earlier in this batch without touching the window."""

    __slots__ = ("_win", "_lo", "_hi", "_extra")

    def __init__(self, win: _SeriesWindow, lo: int, hi: int) -> None:
        self._win, self._lo, self._hi = win, lo, hi
        self._extra: set[tuple] = set()

    def __contains__(self, key) -> bool:
        if key in self._extra:
            return True
        with self._win.lock:
            hits = self._win.t_by_key.get(key)
            return bool(hits) and any(self._lo <= t < self._hi for t in hits)

    def add(self, key) -> None:
        self._extra.add(key)


_windows: dict[tuple[str, str], _SeriesWindow] = {}
_windows_lock = threading.Lock()


def reset_windows_for_tests() -> None:
    """清空全部内存窗口（测试用：每个用例一套库，窗口也得跟着换）。
    Drop every window; tests use a fresh database per case and must reset this too."""
    with _windows_lock:
        _windows.clear()
    _version_cache.clear()

# ---- 跨 worker 的序列版本号 / cross-worker series versions ----------------------------
# 多 worker 时窗口只镜像本进程写过的行，别的 worker 落的行要回库补。以前每次 _window()
# 都回库查一次（42 个序列 × 每 3 秒 × 2 次），绝大多数 tick 其实没有新收盘 bar。
# 现在每个 (品种, 周期) 在 Redis 里有一个版本号：谁真正落了新行谁 bump，读窗口的一方
# 只有看到版本号变了才回库。规则宁多查不算错：读不到版本号（Redis 出错）、窗口从没同步
# 过、或距上次回库超过 _RESYNC_MAX_AGE_SECONDS，一律回库。bump 失败也只记日志，
# 兜底靠那个最长间隔。
# With several workers a window only mirrors rows this process wrote; rows other
# workers stored must be pulled from the DB. That used to happen on every _window()
# call although most ticks carry no new closed bar. Each (symbol, interval) now has
# a Redis version: writers bump it after really inserting, readers hit the DB only
# when it moved. Errs on the side of querying: an unreadable version, a never-synced
# window, or one older than _RESYNC_MAX_AGE_SECONDS always re-queries; a failed bump
# only logs and the max age covers it.
_RESYNC_MAX_AGE_SECONDS = 60.0
# 版本号在本进程再缓存这么久（秒）：同一请求里 filter 与 persist 各调一次 _window，
# EA 两次推送相隔 3 秒，1 秒的滞后不影响正确性。测试里改成 0。
# Local cache of a version (seconds); the two _window calls in one request share it.
_VERSION_LOCAL_TTL_SECONDS = 1.0
_version_cache: dict[tuple[str, str], tuple[str, float]] = {}


def _version_key(symbol: str, interval: str) -> str:
    return f"{shared_cache.CACHE_PREFIX}ver:candle:{symbol}:{interval}"


def _series_version(symbol: str, interval: str) -> str | None:
    """读序列版本号；Redis 出错返回 None（调用方据此回库）。
    Read the series version; None on any Redis error (caller then re-queries)."""
    key = (symbol, interval)
    now = time.monotonic()
    hit = _version_cache.get(key)
    if hit is not None and now - hit[1] < _VERSION_LOCAL_TTL_SECONDS:
        return hit[0]
    try:
        value = shared_state.kv_get(_version_key(symbol, interval)) or "0"
    except Exception:  # noqa: BLE001 —— 读不到就当版本未知 / unknown version
        logger.debug("candle series version read failed: %s/%s", symbol, interval, exc_info=True)
        _version_cache.pop(key, None)
        return None
    _version_cache[key] = (value, now)
    return value


def _bump_series_version(symbol: str, interval: str) -> None:
    """落了新行之后（commit 之后）换一个随机版本号。失败只记日志。
    Write a fresh random version after new rows are committed; failures only log."""
    if not shared_state.enabled():
        return
    token = uuid.uuid4().hex
    try:
        shared_state.kv_set(_version_key(symbol, interval), token, ttl=400 * 24 * 3600)
    except Exception:  # noqa: BLE001
        logger.warning("candle series version bump failed: %s/%s（其它 worker 将在 %ds 内按时间兜底回库）",
                       symbol, interval, int(_RESYNC_MAX_AGE_SECONDS), exc_info=True)
        _version_cache.pop((symbol, interval), None)
        return
    _version_cache[(symbol, interval)] = (token, time.monotonic())


def _window(db, symbol: str, interval: str) -> _SeriesWindow:
    """取该序列的内存窗口，首次使用时从库加载最近一段；配了 REDIS_URL 时顺带拉取
    别的 worker 落下的更新的行。每次调用都把一致性下界推进到 now - span 并丢弃更早的行。
    Fetch the window, loading the recent span from the database on first use; with
    REDIS_URL also pull rows newer than the in-memory tail written by other workers.
    Each call advances the consistency floor to now - span and evicts older rows."""
    key = (symbol, interval)
    with _windows_lock:
        win = _windows.get(key)
        if win is None:
            win = _SeriesWindow()
            _windows[key] = win
    span = _window_span_seconds(interval)
    now = int(time.time())
    with win.lock:
        # 版本号必须在回库之前读（写方先 commit 再 bump，先读的版本号只会更旧、不会漏行）。
        # Read the version before querying: writers commit first and bump second, so an
        # earlier read can only be older, never miss rows.
        ver = _series_version(symbol, interval) if shared_state.enabled() else None
        if win.covered_from is None:
            start = now - span
            rows = (
                db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
                .filter(Candle.symbol == symbol, Candle.interval == interval, Candle.t >= start)
                .order_by(Candle.t.asc())
                .all()
            )
            win.covered_from = start
            for r in rows:
                win.add(*r)
            logger.info("candle window loaded: %s/%s %d bar(s) since %d", symbol, interval, len(rows), start)
            win.synced_ver, win.synced_at = ver, time.monotonic()
        elif shared_state.enabled() and (
            ver is None
            or ver != win.synced_ver
            or time.monotonic() - win.synced_at > _RESYNC_MAX_AGE_SECONDS
        ):
            top = win.ts[-1] if win.ts else win.covered_from - 1
            rows = (
                db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
                .filter(Candle.symbol == symbol, Candle.interval == interval, Candle.t > top)
                .order_by(Candle.t.asc())
                .all()
            )
            for r in rows:
                win.add(*r)
            win.synced_ver, win.synced_at = ver, time.monotonic()
        win.evict_below(now - span)
    return win


def _evict_interval_below(interval: str, cutoff: int) -> None:
    """保留期清扫删了库里的行之后，让所有该周期的窗口同步丢掉它们。
    After the retention sweep deletes rows, drop them from every window of that interval."""
    with _windows_lock:
        wins = [w for (_s, i), w in _windows.items() if i == interval]
    for w in wins:
        with w.lock:
            if w.covered_from is not None:
                w.evict_below(cutoff)


def filter_tradeable_bars(
    db, symbol: str, interval: str, bars: list[dict],
    include_forming: bool = False,
    resume_after_stall: bool = False,
) -> list[dict]:
    """把 `bars` 过成"确实是真实交易时段产生的"那一部分,按时间升序返回。

    四道闸门都在这里:周期网格(按时间戳自身的合法性)、周末窗口(按时间)、价格停滞
    (按行为)、重放副本(按内容)。网格那道必须最先跑,后面三道都以"时间戳可信"为前提。
    persist_closed_bars() 拿它的结果写库;routers/chart.py 拿它的结果更新内存缓存,
    两条路径因此看到完全一致的过滤结果。

    **闸门必须集中在这一个函数里**,不能让调用方各自过滤。之前内存缓存那条路就是
    直接用了未过滤的原始 bars,结果库里被正确拦掉的伪造 K 线照样出现在前端图表上
    ——同一份数据经过两套不同的判断,是这类漏洞的根源。任何新增的数据出口都应该
    调这个函数,而不是自己重写判断。

    `include_forming=True` 时保留最后那根仍在形成中的 bar(其余闸门照常生效)。内存
    缓存要用这个:图表最右侧那根跳动的蜡烛正是它,全过滤掉的话日线图上"今天"会整根
    消失、分钟图的最新一根永远慢一个周期。数据库不能用——库里只存已收盘的 bar,存进
    未收盘的会让回测把一根没走完的 bar 当成事实。
    注意:休市判定仍然照常作用于这根,所以休市期间它依然会被拦掉,不会漏出伪造蜡烛。

    Filter `bars` down to those genuinely produced by a live session, in ascending
    time order.

    With `include_forming=True` the final still-forming bar is kept (all other gates
    still apply). The in-memory cache needs this: that bar *is* the live rightmost
    candle, and dropping it would make "today" vanish from a daily chart and leave
    minute charts permanently one interval behind. The database must not use it —
    it stores only closed bars, and persisting an unfinished one would let backtests
    treat a partial bar as fact.
    Note the closure gates still apply to this bar, so during a closure it is still
    rejected and no fabricated candle leaks through.

    All four gates live here: the interval grid (the timestamp's own validity), the
    weekend window (by time), the stalled price (by behaviour) and replayed copies
    (by content). The grid gate must run first — the other three all presume a
    trustworthy timestamp. persist_closed_bars() writes the result to the database
    and routers/chart.py feeds the same result into the in-memory cache, so both
    paths see identical filtering.

    **The gates must stay centralised in this one function** rather than being
    reapplied by each caller. The in-memory cache path previously used the raw,
    unfiltered bars, so fabricated candles correctly rejected from the database
    still reached the frontend chart — one dataset judged by two different code
    paths is the root of that class of bug. Any new data outlet should call this
    function instead of reimplementing the checks.
    """
    seconds = INTERVAL_SECONDS.get(interval)
    if seconds is None or not bars:
        return []

    # 第零道闸门:时间戳必须落在这个周期的网格上,不在的直接拒收。
    #
    # 放在所有闸门最前面,因为后面每一道都以"时间戳可信"为前提:收盘判定要拿 t+周期
    # 跟当前时间比、周末闸门要按 t 换算星期与钟点、停滞判定要沿时间轴数游程。喂错位
    # 的时间戳喂给它们,它们不会报错,只会静静地算错——正是这个模块反复吃过亏的那类
    # 失败。
    #
    # 拦的是这个:喂价端把整批 bar 的时间戳平移了非整周期的量(实测 EA 的
    # BrokerUtcOffset() 曾因整数除法向下截断,在 tick 滞后 1 秒时把偏移少算 60 秒,
    # 于是 10:30 那根 15 分钟线带着 10:31 的时间戳发过来)。这种 bar 落在网格之外,
    # 内存缓存把它当成一根全新的 bar 追加、库里 (symbol,interval,t) 唯一约束也认为
    # 它是新行,于是图表上多出一根 10:31 的蜡烛;更糟的是它还会顶掉之后那根正确的
    # 10:30——两者 OHLCV 完全相同,正确的那根会被重放闸门当成副本丢弃,于是错位的
    # 时间戳永久留在库里。
    #
    # 已经在 EA 侧修掉了根因(改用 TimeTradeServer + 四舍五入到半小时),这道闸门是
    # 独立的兜底:喂价端是部署在用户机器上的、我们无法保证版本的组件,任何一个跑着
    # 旧版 EA 的用户、或将来任何新喂价器的类似算错,都不该再污染库和图表。
    #
    # Gate zero: timestamps must sit on this interval's grid; off-grid bars are
    # rejected outright.
    #
    # First of all the gates, because every later one presumes the timestamp is
    # trustworthy: the closed check compares t+interval against now, the weekend gate
    # derives a weekday and hour from t, and the stall check counts a run along the
    # time axis. Fed a misaligned timestamp none of them raise — they quietly compute
    # the wrong answer, the exact failure class this module has been bitten by
    # repeatedly.
    #
    # What it catches: a feed shifting a whole batch by a non-interval amount. The
    # EA's BrokerUtcOffset() did this via truncating integer division — with a tick
    # lagging one second it subtracted 60 seconds too little, so the 10:30 bar of a
    # 15-minute series arrived stamped 10:31. Such a bar lands off-grid, the
    # in-memory cache appends it as a brand-new bar and the database's
    # (symbol, interval, t) uniqueness accepts it as a new row, so the chart grows a
    # stray 10:31 candle. Worse, it then displaces the correct 10:30 bar: the two
    # share identical OHLCV, so the real one is discarded as a replay and the
    # misaligned timestamp stays in the database permanently.
    #
    # The root cause is fixed EA-side (TimeTradeServer plus rounding to the half
    # hour); this gate is the independent backstop. The feed runs on user machines at
    # a version we can't guarantee, and neither a user still on an old EA build nor
    # any future feeder making a similar arithmetic slip should be able to pollute
    # the database and the chart again.
    grid = _grid_seconds(seconds)
    aligned = [b for b in bars if b["t"] % grid == 0]
    misaligned_count = len(bars) - len(aligned)
    if misaligned_count:
        # 这个必须是 warning:与周末/停滞/重放不同,错位的时间戳**永远**意味着喂价端
        # 算错了,没有任何正常场景会产生它。静默丢弃会让一个跑着旧版 EA 的部署始终少
        # 数据而没人知道——这个模块上一次的静默故障持续了三天。
        # Warning level, unlike the weekend/stall/replay gates: a misaligned timestamp
        # *always* means the feed miscomputed, with no legitimate scenario producing
        # one. Dropping it silently would leave a deployment on an old EA build quietly
        # short of data — this module's last silent failure ran for three days.
        example = next(b["t"] for b in bars if b["t"] % grid != 0)
        logger.warning(
            "filter_tradeable_bars: %s/%s rejected %d bar(s) whose timestamp is off "
            "the %ds grid (e.g. t=%d, %+ds off; the feed converted its clock to UTC "
            "with a non-whole-interval offset — check the EA's BrokerUtcOffset and "
            "that it's running the current build)",
            symbol, interval, misaligned_count, grid, example, example % grid,
        )
    if not aligned:
        return []
    bars = aligned

    now = datetime.now(timezone.utc).timestamp()
    # 一根 bar 满足下面任一条件就算"已收盘"：
    # ① 绝对时钟判定——bar 的收盘时刻早于等于服务器当前时间(常规情况下这条
    #    就够了)；
    # ② 相对判定——同一批里存在时间戳比它更晚的 bar,说明喂价端已经开始形成
    #    更新的一根,这一根必然已经走完,不管喂价端的时钟跟服务器时钟是否对
    #    得上都成立(tick 模式固定推最新 2 根、backfill 模式最后一根才是仍在
    #    形成中的,前面的都有"更晚的邻居"作证)。
    # 加②是为了在喂价端(EA/其运行机器)时钟跑偏、且两边时钟都不方便/不允许
    # 改动时依然能正确判定——真实事故:EA 时钟超前约 11 小时,MT5 服务器时间
    # 改不了、本地系统时间本身是对的也不该为了这个去改,①在这种情况下永远
    # 为假,1 分钟线永远插不进数据库。②不依赖任何一边的绝对时钟,天然免疫
    # 这类偏差。
    # A bar counts as "closed" if EITHER: ① the absolute-clock check — its
    # close time is at or before the server's current time (sufficient under
    # normal conditions); OR ② the relative check — this batch also contains
    # a bar with a strictly later timestamp, proving the feed has already
    # started forming a newer bar, so this one must be finished regardless of
    # whether the feed's clock agrees with the server's (tick mode always
    # sends the latest 2 bars; in backfill mode only the very last bar is
    # still forming — every earlier one has a "later neighbor" vouching for it).
    # ② exists so a skewed feed clock (EA / its host machine) doesn't
    # permanently block persistence in situations where neither clock can
    # reasonably be changed — a real incident had the EA clock running ~11h
    # fast, with the broker's server time not being user-adjustable and the
    # local system clock already correct and not something to touch just for
    # this. ① would stay permanently false in that case; ② doesn't depend on
    # either side's absolute clock, so it's immune to this class of skew.
    latest_t = max(b["t"] for b in bars)
    # ②的门槛是"更晚的邻居至少跨过一个完整周期",不是单纯"存在更晚的邻居"。
    #
    # 原先只要 b["t"] < latest_t 就算收盘,而 tick 模式固定推最新 2 根:这 2 根里
    # 较早的那根其实仍在形成中,却因为有个只晚一个周期、自己也没收盘的邻居就被
    # 放行入库。配合 persist_closed_bars() 的"已存在就跳过",库里那根被永久定格
    # 在形成初期的半成品上——实测 XAUUSD 20:55 那根 5 分钟线锁死在 C=4055.14,
    # 而它后 4 分钟真实跌到 4043.82,存下来的收盘价比自己后来的真实最低价还高。
    #
    # 要求邻居跨过一个完整周期,才真正证明这一根已经走完。同时保留了②抗时钟偏移
    # 的初衷:EA 时钟偏移 11 小时时,backfill 批次里每根都有远超一个周期的更晚邻
    # 居,判定照旧成立。
    #
    # ② requires the later neighbour to be at least one full interval ahead, not
    # merely later. The old `b["t"] < latest_t` admitted the earlier of the two
    # bars that tick mode always sends, which is itself still forming; combined
    # with persist_closed_bars() skipping timestamps that already exist, the row
    # got frozen at that half-formed snapshot (observed: XAUUSD 20:55 M5 stuck at
    # C=4055.14 while price went on to 4043.82 within the same bar, leaving a
    # stored close above the bar's own later low). Demanding a full interval of
    # separation proves the bar actually finished, while keeping ②'s clock-skew
    # immunity: with an 11h-fast EA clock every backfill bar still has a
    # neighbour far more than one interval ahead.
    # include_forming 只放宽"是否收盘"这一条,后面三道休市闸门对它一视同仁。
    # include_forming relaxes only the closed-or-not test; the three closure gates
    # below still apply to it exactly as they do to every other bar.
    closed = [
        b for b in bars
        if include_forming or b["t"] + seconds <= now or b["t"] + seconds <= latest_t
    ]

    if not closed:
        # 有了②(相对判定)之后,这条分支只在批次里连"更晚的邻居"都找不到时才
        # 会走到——也就是这批实际上只有一根独一无二的时间戳,且它本身还没到
        # 绝对时钟的收盘门槛(单根 tick 的极端情况;正常 tick/backfill 批次都有
        # 至少 2 根,不会触发这里)。比引入②之前更少见,但一旦出现仍然值得关注,
        # 打一行 WARNING 方便第一时间在日志里发现——之前一次真实事故里,喂价端
        # 时钟跑偏导致的类似状态安安静静持续了三天才被发现。
        # With ② (the relative check) in place, this branch is only reached
        # when the batch doesn't even have a "later neighbor" to fall back on
        # — i.e. it's effectively a single unique timestamp that also misses
        # the absolute-clock threshold (an edge case; normal tick/backfill
        # batches always have at least 2 bars and won't hit this). Rarer than
        # before ② existed, but still worth flagging — a real incident once
        # had a feed-clock-skew situation like this persist silently for three
        # days before anyone noticed; this WARNING surfaces it immediately.
        latest_gap_hours = (max(b["t"] for b in bars) - now) / 3600
        logger.warning(
            "filter_tradeable_bars: %s/%s got %d bar(s) but none are closed yet "
            "(latest bar is %.1fh ahead of server time; positive means the feed's "
            "clock is running fast — check the EA/feeder's time source if this recurs)",
            symbol, interval, len(bars), latest_gap_hours,
        )
        return []

    # 第一道休市闸门:周末休市期间的 bar 一律不收(BTCUSD 等 7x24 品种豁免)。
    #
    # 这一层与下面的重放判定是**两道独立的闸门**,故意都保留:
    #   · 周末闸门按时间判定,不看内容。哪怕 EA 推来的是全新的、不重复任何历史的
    #     伪造数据,只要落在休市窗口内就拦住。这是"周末绝对不该有数据"这条业务
    #     事实的直接表达,不依赖对伪造手法的任何假设。
    #   · 重放判定按内容判定,不看时间。它覆盖周末之外的场景:节假日休市、EA 断线
    #     重连后重放缓存、盘中喂价异常。
    # 单靠重放判定不够——它的前提是"副本必须与某根真实 bar 完全相同",而这是关于
    # 伪造手法的假设,生产上已经被推翻过一次(整段平移穿过了滑动窗口)。周末闸门不
    # 做这种假设,所以放在前面。
    #
    # First gate: reject bars stamped inside the weekend close (7x24 symbols like
    # BTCUSD are exempt).
    #
    # This and the replay check below are **two independent gates**, both kept on
    # purpose:
    #   · The weekend gate judges by time, ignoring content. Even wholly novel
    #     fabricated data that duplicates nothing is rejected if it lands in the
    #     closed window. It states the business fact "there is no weekend data"
    #     directly, without assuming anything about how the fabrication looks.
    #   · The replay check judges by content, ignoring time. It covers what the
    #     weekend gate can't: holiday closures, a reconnecting EA flushing its
    #     cache, mid-session feed glitches.
    # The replay check alone isn't enough — it presumes a copy matches some real
    # bar exactly, an assumption about the fabrication's shape that production has
    # already falsified once (whole-stretch shifting slipped past the sliding
    # window). The weekend gate makes no such assumption, so it goes first.
    in_session = [b for b in closed if not _is_market_closed(b["t"], symbol)]
    closed_market_count = len(closed) - len(in_session)
    if closed_market_count:
        # 周末拦下数据是预期行为,记 info 而非 warning:每个周末都会出现,升到
        # warning 会让真正的异常被噪音埋掉(这个模块已经吃过一次这种亏)。
        # Rejecting weekend bars is expected, so info rather than warning: it
        # happens every weekend and escalating would bury genuine anomalies in
        # noise (a lesson this module has already learned once).
        logger.info(
            "filter_tradeable_bars: %s/%s rejected %d bar(s) stamped inside the "
            "weekend close (market shut; only 7x24 symbols may report then)",
            symbol, interval, closed_market_count,
        )
    closed = in_session
    if not closed:
        return []

    # 第二道休市闸门:价格停滞即视为休市,丢掉这批末尾连续不动的那一段。
    #
    # 这道专门补节假日和"突如其来"的临时休市——它们不在任何固定日历里,周末闸门按日期
    # 判必然漏掉。判据是所有休市共有的、可直接观测的特征:报价不再变化。理由与阈值取
    # 值见 _stalled_tail_length() 与 STALLED_CLOSE_BARS。
    #
    # 需要库里紧邻这批之前的收盘价:休市后第一批可能只有两三根,单看批内凑不满阈值。
    # 多取几根(阈值的两倍)是因为游程可能跨过批次边界继续往前延伸。
    #
    # Second gate: a static price means the market is shut, so drop the stalled run at
    # the tail of this batch.
    #
    # This covers holidays and *sudden* closures, which appear in no fixed calendar and
    # which the date-based weekend gate necessarily misses. The signal is the one trait
    # every closure shares and that can be observed directly: the quote stops moving.
    # See _stalled_tail_length() and STALLED_CLOSE_BARS for the reasoning.
    #
    # The stored closes immediately preceding this batch are needed because the first
    # batch after a close may hold only two or three bars, too few to reach the
    # threshold alone. Twice the threshold is fetched since the run can extend back
    # past the batch boundary.
    #
    # 必须显式按时间排序:停滞判定要沿时间轴数游程,丢弃的也是"末尾"那一段,两者都以升序
    # 为前提。而这批 bar 的顺序完全取决于喂价端怎么发,上游没有任何地方排过序——顺序若乱,
    # 判定不会报错,只会静静地算错,这正是这个模块反复吃过亏的那类失败。
    #
    # Sorting is explicit and required: the stall check counts a run along the time axis
    # and drops the *tail*, both of which assume ascending order. The batch's order is
    # whatever the feed sent, and nothing upstream sorts it — out-of-order input wouldn't
    # raise, it would quietly compute the wrong answer, the very failure class this module
    # has been bitten by repeatedly.
    closed.sort(key=lambda b: b["t"])
    earliest_t = min(b["t"] for b in closed)

    # 前序收盘价先问内存窗口：它按 earliest_t 精确切片,prior 与本批之间没有时间空隙,
    # 游程统计拿到的 series 与查库一字不差。窗口答不了（earliest_t 早于一致性下界、
    # 或窗口里不足 12 根）才回库——这条查询曾一天跑 260 万次。
    # Ask the in-memory window first: it slices exactly at earliest_t, so `prior`
    # joins the batch with no gap and the run-length count sees the same series the
    # query would return. Only when the window can't answer (earliest_t predates its
    # consistency floor, or it holds fewer than 12 bars) do we query — a read that
    # used to run 2.6 million times a day.
    win = _window(db, symbol, interval)
    stall_threshold = STALLED_CLOSE_BARS_BY_INTERVAL.get(interval, STALLED_CLOSE_BARS)
    previous_closes = win.previous_closes(earliest_t, stall_threshold * 2)
    if previous_closes is None:
        previous_closes = [
            r[0]
            for r in db.query(Candle.c)
            .filter(
                Candle.symbol == symbol,
                Candle.interval == interval,
                Candle.t < earliest_t,
            )
            .order_by(Candle.t.desc())
            .limit(stall_threshold * 2)
            .all()
        ][::-1]  # 查询是倒序,反转回时间升序 / query is descending; restore ascending order
    if resume_after_stall:
        drop = _stalled_run_indices(closed, previous_closes, stall_threshold)
        stalled_count = len(drop)
    else:
        stalled_count = _stalled_tail_length(closed, previous_closes, stall_threshold)
    if stalled_count:
        # 与周末闸门同理记 info:节假日休市是预期行为,不是故障。
        # info for the same reason as the weekend gate: a holiday closure is expected
        # behaviour, not a fault.
        logger.info(
            "filter_tradeable_bars: %s/%s rejected %d bar(s) with a stalled price "
            "(close unchanged for %d+ bars, indicating the market is shut — "
            "holiday or unscheduled closure)",
            symbol, interval, stalled_count, stall_threshold,
        )
        closed = (
            [b for i, b in enumerate(closed) if i not in drop]
            if resume_after_stall else closed[:-stalled_count]
        )
        if not closed:
            return []

    # 休市期间喂价端重放的旧 bar 副本在这里丢掉,理由见 _is_replayed_duplicate()。
    #
    # 放在上面那条 WARNING 之后而不是之前:两个判断诊断的是两件不同的事。"一根都
    # 没收盘"指向喂价端时钟异常,而"收盘了但全是重放副本"是周末的正常现象;若先
    # 过滤再判空,每个周末批次都会打出那条 clock-skew WARNING,把一条本该罕见的
    # 告警变成噪音,真出时钟问题时反而看不见了。
    #
    # 比对基准取库里已存的最近若干根:休市第一根副本要跟收盘前的真实 bar 比才能
    # 认出来,而那根真实 bar 只在库里。基准里再把本批已接受的 bar 追加进去,让同
    # 一批内部也能连锁判定——backfill 一次可能送来整个周末,若只跟库里比,批内互
    # 为副本的那些会全部漏掉。
    #
    # 丢弃要留痕:正常交易时段本不该出现这类 bar,一旦成批出现说明喂价端有问题
    # (比如断线后重放缓存),静默丢弃会让这种故障无声无息——上面那条 WARNING 就是
    # 为同一类"安静地出错"而存在的(那次真实事故静默持续了三天)。常态量记在
    # debug,整批都是副本时才升到 info,避免周末稳态运行刷屏。
    #
    # Drop bars the feed replayed while the market was closed; see
    # _is_replayed_duplicate() for why.
    #
    # Placed after the WARNING above rather than before it: the two checks
    # diagnose different things. "nothing closed" points at a feed clock
    # problem, whereas "closed but all replays" is simply what a weekend looks
    # like. Filtering first would fire that clock-skew WARNING on every weekend
    # batch, turning a should-be-rare alert into noise that hides the real thing
    # when it happens.
    #
    # The comparison baseline is the most recent stored bars: recognising the
    # first replay of a close requires comparing it against the last real bar,
    # which only exists in the database. Accepted bars from this batch are
    # appended to that baseline so matches can chain within the batch too — a
    # backfill can deliver a whole weekend at once, and comparing only against
    # stored rows would miss every bar that is a copy of another bar in the same
    # batch.
    #
    # Dropping is logged on purpose: these shouldn't occur during a live
    # session, so a sudden run of them means something is wrong upstream (e.g.
    # the feed replaying its cache after a disconnect), and silent dropping
    # would hide that — the WARNING above exists for the same class of "fails
    # quietly" bug (that real incident went unnoticed for three days).
    # Steady-state counts go to debug, escalating to info only when the whole
    # batch is a replay, so weekends don't flood the logs.
    #
    # 时间下界以"这批里最早那根"为锚往前推,而不是以服务器当前时间往前推:backfill
    # 可能送来几天前的历史,按当前时间取基线的话那批 bar 的原件根本不在基线里,判定
    # 会对整批失效。以批次自身的时间为锚,补历史和实时推送都成立。
    #
    # The lower bound is measured back from the earliest bar in this batch, not
    # from the server's current time: a backfill can carry history from days ago,
    # and anchoring on "now" would leave those bars' originals outside the
    # baseline entirely, making the check useless for that batch. Anchoring on the
    # batch's own time works for both backfill and live pushes.
    lookback = REPLAY_LOOKBACK_SECONDS_BY_INTERVAL.get(interval, REPLAY_LOOKBACK_SECONDS)
    batch_floor = min(b["t"] for b in closed)
    baseline_floor = batch_floor - lookback
    # 基线必须排除时间戳落在本批之内的行,否则 bar 会跟"自己上一次推送时存进去的
    # 那一行"比对,被判成自己的副本。
    #
    # tick 模式每隔几秒重复推同样的最新几根:第一次通过闸门后落库,之后每一次推送
    # 的同一根都能在基线里找到 t 完全相同、OHLCV 完全相同的自己,于是永久判为重放
    # 副本被丢弃。实测 XAUUSD/5 replay_dropped=3/3、chart_store 拿不到任何 bar,
    # 前端图表停在旧数据上不再更新(2026-08-05)。
    #
    # 判据的语义本来就是"与**更早的**某根相同",上界取本批最早那根即可:同一时间戳
    # 的行是这根 bar 自己的历史版本,不是它复制的原件。真正的重放副本原件必然更早,
    # 不受影响;批内互为副本的情况仍由下面循环里往 baseline 追加已接受 bar 来覆盖。
    #
    # The baseline must exclude rows whose timestamps fall inside this batch, or a
    # bar gets compared against the row it wrote itself on a previous push and is
    # judged a copy of itself.
    #
    # tick mode re-sends the same latest bars every few seconds: once the first
    # push passes the gates and persists, every later push finds itself in the
    # baseline at the identical t with identical OHLCV, so it is dropped as a
    # replay forever. Observed as XAUUSD/5 replay_dropped=3/3 with chart_store
    # receiving nothing, freezing the frontend chart on stale data (2026-08-05).
    #
    # The predicate always meant "identical to an *earlier* bar", so the upper
    # bound is this batch's earliest timestamp: a row at the same timestamp is this
    # bar's own earlier version, not an original it copied. Genuine replays have
    # strictly older originals and are unaffected; copies within one batch are
    # still caught by appending accepted bars to the baseline in the loop below.
    # 基线先问内存窗口：按 [baseline_floor, batch_floor) 在内存里切区间，实时批与
    # 回填批各用各的起点,再没有缓存可被交替作废（这正是 09-07 起 Egress 翻三倍的
    # 机制,见模块头注释）。区间起点早于窗口一致性下界时回库,查询原样保留。
    # The in-memory window answers first, sliced at [baseline_floor, batch_floor):
    # live and backfill batches each get their own floor, so there is no cache left
    # for their alternation to invalidate (the mechanism behind the 3x egress jump
    # from 09-07, see the module header). Floors older than the window's consistency
    # floor fall back to the unchanged query.
    baseline = win.baseline(batch_floor, lookback, REPLAY_BASELINE_MAX_ROWS)
    if baseline is None:
        baseline = {
            _replay_key({"o": r[0], "h": r[1], "l": r[2], "c": r[3], "v": r[4]})
            for r in db.query(Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
            .filter(
                Candle.symbol == symbol,
                Candle.interval == interval,
                Candle.t >= baseline_floor,
                Candle.t < batch_floor,
            )
            .order_by(Candle.t.desc())
            .limit(REPLAY_BASELINE_MAX_ROWS)
            .all()
        }
    accepted: list[dict] = []
    replay_count = 0
    for b in closed:
        if _is_replayed_duplicate(b, baseline):
            replay_count += 1
            continue
        accepted.append(b)
        # 平坦 bar(h == l)豁免判定,不该进基线,否则会把后续真实的平盘行情误判成副本。
        # Flat bars (h == l) are exempt from the check and must stay out of the
        # baseline, or later genuine flat bars would be misjudged as copies.
        if b["h"] != b["l"]:
            baseline.add(_replay_key(b))
    if replay_count:
        logger.log(
            logging.INFO if not accepted else logging.DEBUG,
            "filter_tradeable_bars: %s/%s skipped %d replayed bar(s) (OHLCV identical "
            "to a recent bar — expected while the market is closed; if this appears "
            "during a live session, check the feed)",
            symbol, interval, replay_count,
        )
    return accepted


def filter_tradeable_bars_both(
    db, symbol: str, interval: str, bars: list[dict],
) -> tuple[list[dict], list[dict]]:
    """一次过滤同时产出「含形成中」与「仅已收盘」两份结果，返回 (cacheable, tradeable)。

    routers/chart.py 两份都要：内存缓存要保留最右侧那根跳动的蜡烛
    （include_forming=True），数据库只能存已收盘的。原先分两次调用
    filter_tradeable_bars()，而闸门里那两次查库（前序收盘价、重放基线）与
    include_forming 无关——等于每次喂价都白查一遍。tick 模式每秒推一次，
    这一次白查是 Egress 的主要来源之一。

    include_forming 只放宽"是否收盘"这一条判定，后面三道休市闸门对两份数据
    完全一致。所以做法是：先按 include_forming=True 过一遍拿到 cacheable，
    再从中筛掉仍在形成的那根得到 tradeable——闸门只跑一次，语义与分两次调用
    完全等价。

    Filter once, yield both the with-forming and closed-only lists as
    (cacheable, tradeable). routers/chart.py needs both: the in-memory cache
    keeps the live rightmost candle while the database stores closed bars only.
    This used to be two filter_tradeable_bars() calls, but the two queries
    inside the gates (preceding closes, replay baseline) don't depend on
    include_forming — so one of them was pure waste on every single push, and
    tick mode pushes every second, making it a top egress source.

    include_forming relaxes only the closed-or-not test; all three closure gates
    treat both lists identically. Hence: run the gates once with
    include_forming=True to get cacheable, then drop the still-forming bar from
    that result to get tradeable — semantically identical to two calls.
    """
    cacheable = filter_tradeable_bars(db, symbol, interval, bars, include_forming=True)
    if not cacheable:
        return [], []
    seconds = INTERVAL_SECONDS.get(interval)
    if seconds is None:
        return cacheable, []
    # 与 filter_tradeable_bars 里 include_forming=False 那条判定逐字一致：
    # 绝对时钟收盘，或同批存在跨过一个完整周期的更晚邻居。
    # Byte-for-byte the same test as include_forming=False upstream: absolute
    # clock close, or a later neighbour in this batch a full interval ahead.
    now = datetime.now(timezone.utc).timestamp()
    latest_t = max(b["t"] for b in cacheable)
    tradeable = [
        b for b in cacheable
        if b["t"] + seconds <= now or b["t"] + seconds <= latest_t
    ]
    return cacheable, tradeable


def _queue_evaluation(db, symbol: str, interval: str, new_ts: list[int]) -> None:
    """登记待评估（不提交，跟着 K 线一起提交）。库里已有更晚的一根 = 补空洞，只判定不开仓。
    Queue an evaluation (committed with the bars). A later stored bar means a gap fill: resolve only."""
    newer = (
        db.query(Candle.t)
        .filter(Candle.symbol == symbol, Candle.interval == interval, Candle.t > new_ts[-1])
        .first()
    )
    db.add(CandleEval(symbol=symbol, interval=interval, new_ts=json.dumps(new_ts),
                      entry_ok=newer is None, stored_at=time.time()))


def persist_closed_bars(
    db, symbol: str, interval: str, bars: list[dict],
    prefiltered: list[dict] | None = None,
    resume_after_stall: bool = False,
    queue_eval: bool = False,
) -> list[int]:
    """把 `bars` 里通过休市闸门的部分写入数据库;已存在的(symbol, interval, t)若值有变化就改写成新值。

    过滤逻辑全部在 filter_tradeable_bars() 里,这里只负责落库。
    **返回本次新写入那些 bar 的时间戳列表(升序)**,不是行数——调用方要按"这一批
    到底哪几根是新的"去驱动策略判定,只给个数会在一批补进多根时分不清是哪几根,
    而拿"最新 N 根"去猜在补空洞的批次里会把早就判过的老 bar 重复计入 bars_held。
    需要行数的地方取 len() 即可。

    `prefiltered` 给已经调过 filter_tradeable_bars() 的调用方复用结果用(routers/chart.py
    要拿同一份结果去更新内存缓存)。过滤过程本身要查两次库(取前序收盘价、取重放基准),
    重复过滤等于白查一遍,而且两次调用之间若有并发写入,两条路径还可能得出不同结果。
    不传则内部自行过滤。

    Persist the subset of `bars` that clears the closure gates; rows already
    present for (symbol, interval, t) are rewritten when the values changed. All filtering lives in
    filter_tradeable_bars(); this function only writes.
    Returns the ascending timestamps of the rows newly inserted by this call (not a
    count): callers drive strategy resolution off "which bars are new", and a bare
    count forces them to guess "the latest N", which double-counts bars_held when a
    batch fills a gap. Use len() where only the count matters.

    `prefiltered` lets a caller that already called filter_tradeable_bars() reuse the
    result (routers/chart.py needs the same list to update the in-memory cache).
    Filtering issues two queries of its own (preceding closes, replay baseline), so
    redoing it is wasted work — and with a concurrent write between the two calls the
    two paths could even disagree. Omit it to filter internally.

    `queue_eval`：同一个事务里给新 K 线写一行待评估标记（candle_evals），只有实时喂价传 True。
    `queue_eval`: also write a pending-evaluation row in the same transaction; live feed only.
    """
    # resume_after_stall：历史回填（mode=history）传 True，见 _stalled_run_indices。
    # resume_after_stall: True for history seeding (mode=history); see _stalled_run_indices.
    closed = prefiltered if prefiltered is not None else filter_tradeable_bars(
        db, symbol, interval, bars, resume_after_stall=resume_after_stall,
    )
    if not closed:
        return []

    def _existing_in_db(ts: list[int]) -> dict[int, tuple]:
        """t → 已存那根的指纹（见 _replay_key）。/ t → fingerprint of the stored row."""
        return {
            row[0]: _replay_key({"o": row[1], "h": row[2], "l": row[3], "c": row[4], "v": row[5]})
            for row in db.query(Candle.t, Candle.o, Candle.h, Candle.l, Candle.c, Candle.v)
            .filter(
                Candle.symbol == symbol,
                Candle.interval == interval,
                Candle.t.in_(ts),
            )
            .all()
        }

    def _insert_missing(existing: set[int]) -> list[dict]:
        new_bars = [b for b in closed if b["t"] not in existing]
        for b in new_bars:
            db.add(
                Candle(
                    symbol=symbol, interval=interval, t=b["t"],
                    o=b["o"], h=b["h"], l=b["l"], c=b["c"], v=b.get("v", 0),
                )
            )
        if new_bars:
            if queue_eval:
                _queue_evaluation(db, symbol, interval, sorted(b["t"] for b in new_bars))
            db.commit()
        return new_bars

    # 去重先问内存窗口：一致性下界之后的时间戳,内存知道有没有;更早的（一次性历史
    # 回填）仍回库查。窗口只镜像本进程写过的行,多 worker 时别的进程可能已经落了同一
    # 根——撞唯一约束就回滚、全部回库重查一遍再补,结果与从前逐字节相同。
    # Dedup asks the window first: timestamps past its consistency floor are known
    # locally, older ones (one-off history seeding) still go to the database. The
    # window only mirrors this process's writes, so with several workers another one
    # may already hold a bar — on a unique-constraint hit, roll back, re-check every
    # timestamp against the database and insert the rest; the outcome is unchanged.
    win = _window(db, symbol, interval)
    ts = [b["t"] for b in closed]
    below = [t for t in ts if t < win.covered_from]
    existing = _existing_in_db(below) if below else {}
    with win.lock:
        for t in ts:
            if t >= win.covered_from and t in win.rows:
                existing[t] = win.rows[t][1]
    try:
        new_bars = _insert_missing(set(existing))
    except IntegrityError:
        db.rollback()
        logger.info(
            "persist_closed_bars: %s/%s hit the unique constraint (another writer); "
            "re-checking against the database", symbol, interval,
        )
        existing = _existing_in_db(ts)
        new_bars = _insert_missing(set(existing))

    # 已存在、但这次带来的值不一样的 bar：以新值为准改写（2026-11-27）。
    # 以前是"先写者赢"：tick 模式在一根 bar 刚走完的那几秒就把它判为已收盘落库，此时
    # 最后一两个报价可能还没进来；之后每分钟的 backfill 会带着 MT5 上的最终值再推一遍，
    # 却因为"已存在"被跳过。与 MC 逐根对比时约 1.5% 的 M1 收盘价差一跳就是这样来的。
    # 喂价端推的始终是 MT5 自己的 K 线，越晚推的越接近终值，所以直接以新值覆盖。
    # 只改变化了的行：稳态下一根都不会命中，不额外写库；返回值仍只含新插入的时间戳
    # （策略判定只关心"新 bar"，改值不该重复触发）。
    # Existing bars that arrive with different values are rewritten (2026-11-27).
    # It used to be first-writer-wins: tick mode judges a bar closed seconds after it
    # ends, possibly before its last quotes landed; the per-minute backfill then resent
    # MT5's final values and was skipped as "already stored" — the source of the ~1.5%
    # of M1 closes off by one tick in the MC comparison. The feed always sends MT5's
    # own bars and later pushes are closer to final, so the new values win. Only changed
    # rows are touched (none in steady state); the return value still lists only newly
    # inserted timestamps, since strategy resolution must not re-fire on a correction.
    inserted_ts = {b["t"] for b in new_bars}
    changed = [
        b for b in closed
        if b["t"] in existing and b["t"] not in inserted_ts and _replay_key(b) != existing[b["t"]]
    ]
    for b in changed:
        db.query(Candle).filter(
            Candle.symbol == symbol, Candle.interval == interval, Candle.t == b["t"],
        ).update(
            {"o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"], "v": b.get("v", 0)},
            synchronize_session=False,
        )
    if changed:
        db.commit()
        logger.debug("persist_closed_bars: %s/%s corrected %d stored bar(s)", symbol, interval, len(changed))

    with win.lock:
        for b in new_bars:
            if b["t"] >= win.covered_from:
                win.add(b["t"], b["o"], b["h"], b["l"], b["c"], b.get("v", 0))
        for b in changed:
            if b["t"] >= win.covered_from:
                win.replace(b["t"], b["o"], b["h"], b["l"], b["c"], b.get("v", 0))
    if new_bars or changed:
        _bump_series_version(symbol, interval)   # commit 已完成，通知别的 worker 回库 / after commit
    inserted = sorted(inserted_ts)
    return inserted


def cleanup_old_m1(db, retention_days: int) -> int:
    """删掉超过保留天数的 1 分钟线,其余周期不动。返回删除行数。
    Delete 1-minute candles past the retention window; other intervals are
    untouched. Returns the number of rows deleted."""
    cutoff = datetime.now(timezone.utc).timestamp() - retention_days * 86400
    deleted = (
        db.query(Candle)
        .filter(Candle.interval == "1", Candle.t < cutoff)
        .delete(synchronize_session=False)
    )
    if deleted:
        db.commit()
        # 内存窗口是库的镜像,库里删了内存也得丢,否则去重会以为这些 t 还在。
        # The window mirrors the table: rows deleted here must leave memory too, or
        # the dedup would still consider those timestamps present.
        _evict_interval_below("1", int(cutoff))
    return deleted


def _run_retention_sweep() -> None:
    """执行一轮保留期清扫(同步,由 candle_retention_sweep_loop 放到线程池里跑)。
    Run one retention sweep (synchronous; the loop dispatches it to a thread)."""
    db = SessionLocal()
    try:
        cfg = get_candle_settings(db)
        deleted = cleanup_old_m1(db, int(cfg["m1_retention_days"]))
        if deleted:
            logger.info("candle_retention_sweep_loop: deleted %d expired 1m candle(s)", deleted)
        # 顺带清页面统计的去重标记：同样是每天一次的保留期清理，
        # 为一张小表另开一个后台任务不值得（VPS 是 2 核单进程）。
        # Also prune page-stat dedup markers: same daily retention job,
        # not worth a separate background task for one small table.
        pruned = prune_visitor_days(db)
        if pruned:
            logger.info("candle_retention_sweep_loop: pruned %d expired visitor marker(s)", pruned)
        purged = purge_admin_visitors(db)
        if purged:
            logger.info("candle_retention_sweep_loop: purged %d admin visitor marker(s)", purged)
        # 操作日志（activity_events）过了保留期的行，同样搭这趟每日清扫（理由同上）。放在
        # 最后并单独兜住：它出错不该连累上面的 K 线与统计清理，也不该让这一轮整体报错。
        # Expired activity-log rows ride the same daily sweep (same reasoning). Last
        # and separately guarded, so a failure here neither undoes the candle / stats
        # cleanup above nor fails the whole pass.
        try:
            pruned_events = prune_expired_activity(db)
            if pruned_events:
                logger.info("candle_retention_sweep_loop: pruned %d expired activity event(s)", pruned_events)
        except Exception:
            db.rollback()
            logger.warning("candle_retention_sweep_loop: activity_events 清理失败", exc_info=True)
    finally:
        db.close()


async def candle_retention_sweep_loop(
    startup_delay: float = RETENTION_SWEEP_STARTUP_DELAY_SECONDS,
) -> None:
    """每天清理一次过期的 1 分钟线。
    Daily sweep that trims expired 1-minute candles.

    清扫走线程池并延后首轮,不挡启动:这里全是同步 DB 调用,生产库还是远端
    Supabase,每条都带网络往返。曾经同步跑在事件循环上,首轮把 uvicorn 的 bind
    端口一起堵住 83.7 秒(nginx 全程 502),之后每天再冻住所有请求一次。清扫都不
    紧急,让端口先起来。
    The sweep runs in a thread and delays its first pass so it never blocks
    startup: the body is all synchronous DB calls, and production talks to a
    remote Supabase instance, so each one carries a network round trip. Running it
    on the event loop once held up uvicorn's port bind for 83.7s (nginx serving
    502s throughout) and then froze every request once a day. None of this is
    urgent, so the port comes up first.

    startup_delay 可覆盖,便于测试里立即跑首轮。
    startup_delay is overridable so tests can run the first pass immediately.
    """
    if startup_delay:
        await asyncio.sleep(startup_delay)
    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    while True:
        loop_health.beat("candle_retention")
        try:
            await run_in_threadpool(_run_retention_sweep)
        except Exception:
            logger.exception("candle_retention_sweep_loop error")
        await asyncio.sleep(RETENTION_SWEEP_INTERVAL_SECONDS)
