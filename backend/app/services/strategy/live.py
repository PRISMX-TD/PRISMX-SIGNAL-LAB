"""实时评估：一根 K 线收盘时，对盯着这个 (品种, 周期) 的所有启用策略求值。

相对旧 evaluate_new_candle 的四处结构变化：

1. 候选来自 strategy_watch 联 enabled 的一次索引查询，不再是"全表 enabled 再
   应用层过滤"——候选集不随平台策略总数增长。
2. 同一次评估内共享指标计算（memo），N 条策略用同一组指标参数只算一次。
3. 判定与开仓彻底分离：判定对全部 PENDING 无条件执行（见 resolution.py），
   一次一单只决定"能不能开新仓"。
4. 一次评估只提交一次，推送在提交之后：旧实现每条策略 commit 两次，且推送
   夹在 commit 之间，推送失败会让已落库的信号与已发出的通知不一致。

Live evaluation: when a bar closes, evaluate every enabled strategy watching
that (symbol, interval). Four structural changes from the old
evaluate_new_candle: candidates come from one indexed strategy_watch join
instead of "load all enabled and filter in Python" (so the candidate set no
longer grows with the platform's strategy count); indicator results are shared
within an evaluation via a memo; resolution is fully decoupled from entry (it
runs unconditionally for every PENDING row, and one-trade-at-a-time only governs
whether a new position may open); and one evaluation commits once, with pushes
after the commit — the old code committed twice per strategy with the push
sandwiched between, so a failed push left the stored signal and the sent
notification out of step.
"""
import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone

from app.core.database import SessionLocal
from app.models import Candle, StrategySignal, StrategyWatch, User, UserStrategy
from app.services.connection_manager import manager
from app.services.plans import is_plan_expired
from app.services.push_dispatch import EVENT_STRATEGY_SIGNAL, dispatch_event_push_async
from app.services.settings_store import get_strategy_settings
from app.services.strategy import costs as ct
from app.services.strategy.backtest import ExitSpec, exit_prices
from app.services.strategy.conditions import evaluate_conditions
from app.services.strategy.resolution import resolve_strategy_signals

logger = logging.getLogger("prismx.strategy_live")

# 历史窗口深度：要盖住最大指标周期（慢线 300）的预热期。
# Lookback depth: must cover the largest indicator warm-up (slow MA up to 300).
LIVE_LOOKBACK_BARS = 400

# 时段过滤的时区：与前端展示、用户心里的"几点"一致（UTC+8）。
# Session-filter timezone, matching the frontend and the user's sense of "what
# hour it is" (UTC+8).
SESSION_TZ = timezone(timedelta(hours=8))


def session_allows(session_filter: str | None, bar_t: int) -> bool:
    """这根 K 线的开盘时间是否落在允许的交易时段内。

    区间是左闭右开的整小时集合：9-17 表示 9..16，22-4（startHour > endHour）
    表示跨零点的 22,23,0,1,2,3。判定用的是 K 线开盘时间。

    脏数据一律放行而不是屏蔽：静默屏蔽所有信号是最难排查的"策略不出信号"，
    而放行只是回到"没有时段限制"这个默认状态。

    Whether this bar's open time falls inside the allowed session. The window is
    a half-open set of whole hours: 9-17 means 9..16, and 22-4
    (startHour > endHour) crosses midnight as 22,23,0,1,2,3. Malformed data
    allows everything rather than blocking: silently muting every signal is
    the hardest kind of "my strategy never fires" to diagnose, while allowing
    just falls back to the no-restriction default.
    """
    if not session_filter:
        return True
    try:
        cfg = json.loads(session_filter)
        start = int(cfg["startHour"])
        end = int(cfg["endHour"])
    except (ValueError, TypeError, KeyError):
        return True
    if not (0 <= start <= 23 and 0 <= end <= 23) or start == end:
        return True
    hour = datetime.fromtimestamp(bar_t, tz=SESSION_TZ).hour
    if start < end:
        return start <= hour < end
    # 跨零点：22-04 表示 22,23,0,1,2,3 / crosses midnight
    return hour >= start or hour < end


def cooldown_blocks(db, strat, now: datetime) -> bool:
    """距上一条信号不足冷却分钟数则拦下。
    Block when less than the cooldown's minutes have passed since the last signal."""
    minutes = strat.cooldown_minutes
    if not minutes:
        return False
    last = (
        db.query(StrategySignal.created_at)
        .filter(StrategySignal.strategy_id == strat.id)
        .order_by(StrategySignal.created_at.desc())
        .first()
    )
    if last is None or last[0] is None:
        return False
    created = last[0]
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return (now - created) < timedelta(minutes=minutes)


def daily_cap_reached(db, strat, now: datetime) -> bool:
    """当天（UTC+8 自然日）已触发数达到上限则拦下。用与时段过滤同一个时区，
    否则"每天 3 条"会在用户眼里的下午忽然重置。
    Block once the day's signal count hits the cap. Uses the same timezone as the
    session filter; otherwise "3 per day" would reset midway through the user's
    afternoon."""
    cap = strat.daily_signal_cap
    if not cap:
        return False
    local_now = now.astimezone(SESSION_TZ)
    day_start = local_now.replace(hour=0, minute=0, second=0, microsecond=0)
    count = (
        db.query(StrategySignal)
        .filter(
            StrategySignal.strategy_id == strat.id,
            StrategySignal.created_at >= day_start.astimezone(timezone.utc).replace(tzinfo=None),
        )
        .count()
    )
    return count >= cap


def _load_bars(db, symbol: str, interval: str, limit: int = LIVE_LOOKBACK_BARS) -> list[dict]:
    rows = (
        db.query(Candle)
        .filter(Candle.symbol == symbol, Candle.interval == interval)
        .order_by(Candle.t.desc())
        .limit(limit)
        .all()
    )
    return [{"t": r.t, "o": r.o, "h": r.h, "l": r.l, "c": r.c, "v": r.v} for r in reversed(rows)]


def _has_pending(db, strategy_id: str) -> bool:
    return (
        db.query(StrategySignal)
        .filter(StrategySignal.strategy_id == strategy_id, StrategySignal.result == "PENDING")
        .first()
        is not None
    )


def _evaluate_sync(symbol: str, interval: str, new_ts: list[int] | None = None) -> list[tuple]:
    """同步评估段：判定 + 开仓 + 一次提交，返回待推送列表。

    与推送分开是为了让整段阻塞工作能整体丢进线程池，同时把 async 的推送留在
    事件循环上（见 evaluate_new_candle）。

    The synchronous half: resolution, entries and one commit, returning the
    pushes to send. Kept separate so the whole blocking stretch can go to a
    thread pool while the async pushes stay on the event loop (see
    evaluate_new_candle).
    """
    db = SessionLocal()
    pushes: list[tuple[str, dict, str, str]] = []
    try:
        # 预检：如果既没有启用策略、又没有 PENDING 信号要判定，整个评估可以跳过，
        # 避免从 Supabase 读 400 根 K 线的网络往返（生产库是远端 Postgres）。
        # 候选策略这里就直接完整加载（它本来后面就要用），空集时只多花一次
        # PENDING 计数查询；绝大多数 (品种, 周期) 组合下两者都空（只有 2 个月活
        # 用户），因此常态下用两次廉价的元数据查询换掉一次 400 行的蜡烛读取。
        # Pre-check: if there are neither enabled strategies nor PENDING signals
        # to resolve, skip the whole evaluation, avoiding a network round trip to
        # Supabase for 400 candle rows (production talks to a remote Postgres).
        # Candidates are loaded in full here (they're needed below anyway); when
        # empty we only pay one extra PENDING count. Most (symbol, interval)
        # combos have nothing in either table (2 MAU), so the common path trades
        # two cheap metadata queries for one 400-row candle read.
        # 被管理员停用的账号，其策略不再触发新信号（也就不会推送）；已有 PENDING
        # 信号的判定不受影响（下面的 resolve 与候选无关）。恢复后下一根 K 线照常。
        # Strategies of admin-disabled accounts fire no new signals (hence no
        # push); resolution of existing PENDING signals is unaffected (it doesn't
        # depend on candidates). Re-enabling resumes from the next bar.
        candidates = (
            db.query(UserStrategy)
            .join(StrategyWatch, StrategyWatch.strategy_id == UserStrategy.id)
            .join(User, User.id == UserStrategy.user_id)
            .filter(
                StrategyWatch.symbol == symbol,
                StrategyWatch.interval == interval,
                UserStrategy.enabled.is_(True),
                User.disabled_at.is_(None),
            )
            .add_columns(User.plan, User.plan_expires_at)
            .all()
        )
        # PRO 专属（管理后台默认开启）时，只有有效 PRO 的策略继续出新信号（2026-10-26 审计）：
        # 降级 / 到期并不会自动停用策略，原来 FREE 用户的旧策略照样每根 K 线出信号、走 WS 推送。
        # 看到期时间而不只看 plan 列：过期但还没被清扫改写的行也算失效。策略本身不动，续费后
        # 下一根 K 线自动恢复；已有 PENDING 信号的判定不受影响（与候选无关）。
        # With the PRO-only gate on (the admin default), only strategies of an effective
        # PRO keep firing (2026-10-26 audit): a downgrade or expiry doesn't disable
        # strategies, so a FREE user's old strategy kept firing every bar over WS.
        # Expiry is read, not just the plan column, so an expired-but-unswept row counts
        # as lapsed. The strategy itself is untouched and resumes on the next bar after
        # renewal; resolution of existing PENDING signals is unaffected.
        if get_strategy_settings(db)["pro_only"]:
            now = datetime.now(timezone.utc)
            candidates = [
                s for s, plan, expires_at in candidates
                if plan == "PRO" and not is_plan_expired(plan, expires_at, now)
            ]
        else:
            candidates = [s for s, _plan, _expires_at in candidates]
        if not candidates:
            has_pending = (
                db.query(StrategySignal)
                .filter(
                    StrategySignal.symbol == symbol,
                    StrategySignal.interval == interval,
                    StrategySignal.result == "PENDING",
                )
                .limit(1)
                .count()
                > 0
            )
            if not has_pending:
                return pushes

        bars = _load_bars(db, symbol, interval)
        if len(bars) < 5:
            return pushes
        last_bar = bars[-1]

        # 判定先做，且与是否有候选策略无关：已触发的信号必须继续被追踪，即便
        # 其策略此后被停用。
        # Resolution runs first and regardless of candidates: already-fired
        # signals must keep being tracked even if their strategy was disabled
        # since.
        #
        # **本批每一根新收盘 K 线各判一次**，不是只判最新那根。一次喂价可以补进
        # 多根（EA 断线重连后的 backfill 就是），只拿 bars[-1] 判会有三个后果：
        # 中间那些 bar 的 TP/SL 命中被整段漏判；bars_held 一批只加 1，超时出场
        # 因此系统性延后；而且三者都不报错，只是数字悄悄不对。
        # 按 new_ts（本批真正新写入的那些时间戳）取，而不是"最新 N 根"——补空洞
        # 的批次里后者会把早就判过的老 bar 重复计入 bars_held，反而提前 TIMEOUT。
        # new_ts 为 None 时退回旧行为（只判最新一根），供测试与其它调用方使用。
        #
        # Resolve once per bar newly closed in this batch, not just the latest.
        # One feed can add several (an EA reconnect backfill does), and using only
        # bars[-1] silently drops intermediate TP/SL hits and under-counts
        # bars_held, delaying timeout exits. Driven by new_ts — the timestamps
        # actually inserted — rather than "the last N bars", which would
        # double-count bars_held when a batch fills a gap.
        if new_ts:
            fresh = set(new_ts)
            resolve_bars = [b for b in bars if b["t"] in fresh]
        else:
            resolve_bars = [last_bar]
        for i, rb in enumerate(resolve_bars):
            if i:
                # 上一根刚判出结果的信号必须先 flush，否则下一根的 PENDING 查询
                # 还会把它捞回来（SessionLocal 是 autoflush=False，改动没落到库里，
                # 而 SQL 的 result='PENDING' 仍然命中那一行），于是 bars_held 多加
                # 一次、甚至被重新判定一遍。单根的老路径不受影响。
                # Flush between bars: with autoflush off, a signal resolved on the
                # previous bar would still match the next bar's PENDING query and
                # get counted — and re-resolved — a second time.
                db.flush()
            resolve_strategy_signals(db, symbol, interval, rb)

        if not candidates:
            db.commit()
            return pushes

        # 开仓只在最新那根上判，哪怕本批补进了多根。策略信号的语义是"现在按这个
        # 价位进场"，给几十分钟前的历史 bar 补发信号既会用过时的入场价，又会给
        # 用户推一串过期通知——这正是 history 模式刻意不触发本函数的同一个理由。
        # 若本批新写入的都是空洞里的老 bar（最新那根不是新的），那就只判定、不开仓。
        # Entries are only evaluated on the newest bar even when several arrived.
        # Back-filling signals onto bars from an hour ago would use stale entry
        # prices and push a burst of expired notifications — the same reason the
        # history feed mode deliberately skips this function altogether.
        if new_ts and last_bar["t"] not in fresh:
            db.commit()
            return pushes

        now = datetime.now(timezone.utc)
        memo: dict = {}

        for strat in candidates:
            try:
                if strat.last_signal_bar_t == last_bar["t"]:
                    continue
                if not session_allows(strat.session_filter, last_bar["t"]):
                    continue
                if strat.one_trade_at_a_time and _has_pending(db, strat.id):
                    continue
                if cooldown_blocks(db, strat, now) or daily_cap_reached(db, strat, now):
                    continue

                rules = json.loads(strat.rules or "{}")
                side = evaluate_conditions(bars, rules, memo=memo)[-1]
                if side is None:
                    continue

                costs = ct.symbol_costs(db, symbol)
                entry_price = ct.round_price(ct.entry_fill(side, last_bar["c"], costs))
                spec = ExitSpec(
                    sl_method=strat.stop_loss_method,
                    sl_value=strat.stop_loss_value,
                    tp_method=strat.take_profit_method,
                    tp_value=strat.take_profit_value,
                    timeout_bars=strat.exit_timeout_bars,
                )
                atr_value = None
                if "atr" in (spec.sl_method, spec.tp_method):
                    from app.services.strategy import indicators as ind

                    atr_value = ind.atr(
                        [b["h"] for b in bars], [b["l"] for b in bars], [b["c"] for b in bars], 14
                    )[-1]
                    if atr_value is None:
                        continue
                sl, tp = exit_prices(side, entry_price, symbol, spec, atr_value)

                sig = StrategySignal(
                    strategy_id=strat.id, user_id=strat.user_id, symbol=symbol,
                    interval=interval, side=side, entry=entry_price,
                    stop_loss=sl, take_profit=tp, bar_t=last_bar["t"],
                )
                db.add(sig)
                strat.last_signal_bar_t = last_bar["t"]
                db.flush()
                pushes.append((
                    strat.user_id,
                    {
                        "type": "STRATEGY_SIGNAL",
                        "data": {
                            "id": sig.id, "strategyId": strat.id, "symbol": symbol,
                            "interval": interval, "side": side, "entry": entry_price,
                            "stopLoss": sl, "takeProfit": tp,
                            "createdAt": sig.created_at.isoformat() if sig.created_at else None,
                        },
                    },
                    f"我的策略信号 {symbol}",
                    f"{side} · {strat.name or strat.template}",
                ))
            except Exception:
                # 单条策略的脏数据/坏规则不该拖垮同组合下的其他策略。
                # One strategy's dirty data or broken rules mustn't take down the
                # others on this combo.
                logger.exception("evaluate_new_candle: strategy %s failed", strat.id)

        # 一次评估只提交一次：把 N 条策略的信号与游标更新合成一个事务，减少
        # 写放大，也避免中途异常留下"信号已写、游标未更新"的半状态。
        # One commit per evaluation: the N strategies' signals and cursor updates
        # form a single transaction, cutting write amplification and preventing a
        # mid-loop failure from leaving "signal written, cursor not" behind.
        db.commit()
    finally:
        db.close()
    return pushes


# 推送同时进行的用户数上限。每条推送要短暂借一条数据库连接（查偏好与订阅），别开大。
# Users notified at once. Each notification briefly borrows a DB connection, so keep it small.
_PUSH_CONCURRENCY = 4


async def evaluate_new_candle(
    symbol: str, interval: str, new_ts: list[int] | None = None
) -> list[tuple]:
    """某 (品种, 周期) 刚有 K 线收盘时调用。评估与提交在返回前做完；返回待推送列表，交给
    deliver_pushes（喂价接口在回复 EA 之后再发，不让 EA 陪着等）。

    评估刻意**不**挪到回复之后：已落库的 K 线再收到一次也不算「新收盘」，而「已落库、未评估」
    没有任何持久标记，进程这时重启就会永久漏判。/ Evaluation deliberately stays before the reply:
    a stored bar never counts as new again and nothing durable marks "stored but not evaluated",
    so a restart in between would lose it. Returns the pushes for deliver_pushes to send afterwards.

    `new_ts` 是本批真正新写入库的那些 bar 时间戳（persist_closed_bars 的返回值）。
    判定会对其中每一根各跑一次；开仓仍只在最新那根上判。省略则退回"只判最新一根"。

    同步段走 run_in_threadpool——整段工作是同步 SQLAlchemy 查询 + 纯 Python
    指标循环，留在事件循环里会拖住 WebSocket 推送与桥接轮询（生产是 2 核单
    进程）。推送段必须留在事件循环上，所以线程池边界画在函数内部而不是调用点。

    Called when a bar closes for a (symbol, interval). The synchronous half runs
    through run_in_threadpool: it's all blocking SQLAlchemy plus a pure-Python
    indicator loop, and leaving it on the event loop stalls the WebSocket pushes
    and bridge polling it shares (production is 2 cores, single process). The
    push half has to stay on the event loop, so the thread-pool boundary sits
    inside this function rather than at the call site.
    """
    from starlette.concurrency import run_in_threadpool

    return await run_in_threadpool(_evaluate_sync, symbol, interval, new_ts)


async def deliver_pushes(pushes: list[tuple]) -> None:
    """发送 evaluate_new_candle 返回的推送：不同用户并行（有上限），同一用户按原顺序。

    推送在提交之后：推送失败不该回滚已落库的信号（用户仍能在列表里看到它）；一个人的推送
    失败或很慢，也不影响别人。

    Send the pushes from evaluate_new_candle: users in parallel (bounded), each user's own pushes
    in order. This runs after the commit, so a failed push never rolls back a stored signal, and
    one slow or failing user doesn't hold up the others.
    """
    by_user: dict[str, list[tuple]] = {}
    for item in pushes:
        by_user.setdefault(item[0], []).append(item)
    slots = asyncio.Semaphore(_PUSH_CONCURRENCY)

    async def _deliver_to_user(items: list[tuple]) -> None:
        async with slots:
            for user_id, payload, title, body in items:
                try:
                    await manager.push_to_client(user_id, payload)
                except Exception:
                    logger.exception("deliver_pushes: websocket push failed for user %s", user_id)
                try:
                    await dispatch_event_push_async(user_id, EVENT_STRATEGY_SIGNAL, title, body)
                except Exception:
                    logger.exception("deliver_pushes: notification push failed for user %s", user_id)

    await asyncio.gather(*(_deliver_to_user(items) for items in by_user.values()))
