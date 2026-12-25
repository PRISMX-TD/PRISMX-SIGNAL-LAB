"""重复、停滞 K 线的判定 / replayed and stalled bar rules"""
from math import gcd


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


# 重推同一根 K 线时，新旧价格最多差多少（比例）/ how far a re-pushed bar may differ from the stored one
REWRITE_MAX_DEVIATION = 0.1


def _too_far(bar: dict, stored: tuple) -> bool:
    """开高低收有一项和已存的差超过 REWRITE_MAX_DEVIATION。stored 是 _replay_key 的结果。
    Any OHLC value further than REWRITE_MAX_DEVIATION from the stored fingerprint."""
    return any(abs(bar[k] - old) > REWRITE_MAX_DEVIATION * abs(old) for k, old in zip("ohlc", stored))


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
