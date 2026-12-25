"""过滤和落库 / filtering and persisting"""
import json
import logging
import time
from datetime import datetime, timezone

from sqlalchemy.exc import IntegrityError

from app.models import Candle, CandleEval
from .calendar import INTERVAL_SECONDS, _is_market_closed, logger
from .rules import (
    REPLAY_BASELINE_MAX_ROWS, REPLAY_LOOKBACK_SECONDS, REPLAY_LOOKBACK_SECONDS_BY_INTERVAL,
    STALLED_CLOSE_BARS, STALLED_CLOSE_BARS_BY_INTERVAL, _grid_seconds, _is_replayed_duplicate,
    REWRITE_MAX_DEVIATION, _replay_key, _stalled_run_indices, _stalled_tail_length, _too_far,
)
from .windows import _bump_series_version, _window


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
    # 改写只用来补最后一两跳的小差。差得离谱的不收：行情密钥一旦外泄，不能拿它把历史 K 线和
    # 策略胜率整段改掉（审计 2026-12-25，L2）。真要重灌历史，先删掉那段再推。
    # Rewrites exist to fix the last tick or two. Wildly different values are refused, so a leaked
    # feed secret can't rewrite price history. To reseed a range for real, delete it first.
    wild = [b for b in changed if _too_far(b, existing[b["t"]])]
    if wild:
        changed = [b for b in changed if not _too_far(b, existing[b["t"]])]
        logger.warning("persist_closed_bars: %s/%s refused to rewrite %d bar(s) by more than %d%%",
                       symbol, interval, len(wild), REWRITE_MAX_DEVIATION * 100)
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
