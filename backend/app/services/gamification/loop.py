"""游戏化循环（设计 §3.3/§4.2 成本约束：threadpool、串行、打点）：每小时的条件/勋章
pass、5 分钟的周期榜、60 秒的比赛榜。

生产可以是多 worker：`main.py` 把这里的三条循环交给 `services/background.py` 的
`BackgroundLoops`，多 worker + `REDIS_URL` 时靠 `lock:background-loops` 这把
Redis 领导锁选主，只有主 worker 真的跑循环。所以「同一趟 pass 被执行多遍」这个
风险是由领导锁挡住的，不是由「生产只有一个进程」挡住的——这份 docstring 早先
写的是后者，已经与部署形态不符（改于 2026-09-19 审计）。

注意这条只管住**循环**：按 HTTP 请求触发的按需刷新（`competitions.
refresh_comp_board`）每个 worker 都会跑，它的节流走 `shared_state`，见那边的说明。

Gamification loops (hourly conditions/badges, 5-minute period boards, 60-second
competitions). Production may run several workers: main.py hands the
loops below to services/background.py's BackgroundLoops, which elects one leader
via the Redis lock `lock:background-loops` when REDIS_URL is set, so only the
leader actually runs them. Duplicate execution is prevented by that leader lock,
not by there being a single process — this docstring used to claim the latter,
which stopped being true once multi-worker deployment landed. Note this covers
the *loops* only; the request-triggered refresh (competitions.refresh_comp_board)
runs on every worker and throttles itself through shared_state.
"""
import asyncio
import logging
import time
from datetime import date, datetime, timedelta, timezone

from app.core.database import CURRENT_SCHEMA_REV, SessionLocal
from app.models import ClosedTrade, MT5Account, Order, User
from sqlalchemy import and_, or_

from app.services import shared_state
from app.services.account_type import SOURCE_SELF, VERIFIED_SOURCES, classify_account_with_source
from app.services.settings_store import get_account_type_settings
from .conditions import judge_and_record_conditions
from .badges import judge_and_award_badges
from .stats import compute_comprehensive_stats, load_trade_data

log = logging.getLogger("gamification")
LOOP_INTERVAL_SECONDS = 3600
SLOW_PASS_WARN_SECONDS = 120
# 增量判定的候选窗口回退量：上一趟 pass 的起点再往前让 10 分钟，抵消"成交落库
# 时刻晚于 closed_at"和两趟 pass 之间的时钟抖动，宁可多判几个人也不漏。
# Slack subtracted from the previous pass's start when picking candidates: covers
# rows persisted slightly after their timestamps and clock jitter between passes.
CANDIDATE_SLACK = timedelta(minutes=10)
# 进程内：上一趟 pass 的起点、最近一次全量 pass 的 UTC 日期。重启后两者为空 →
# 第一趟必然全量，不需要持久化。
# In-process: when the previous pass started and the UTC day of the last full pass.
# Both empty after a restart, so the first pass is always full — nothing to persist.
_last_pass_started_at: datetime | None = None
_last_full_pass_day: date | None = None

# 配了 Redis（多 worker）时两个水位另存一份进 Redis：重启 / 换主后不再必然全量——
# 全量 pass 要读全体用户的全部历史订单，几乎每天部署一次就白跑一趟。键里带
# PASS_LOGIC_REV 与 schema 版本：部署改了判定条件/勋章逻辑时**手工把 PASS_LOGIC_REV
# +1**（或 schema 版本变了），旧水位自然作废，首趟仍走全量，新条件才会对所有人生效；
# 否则新条件只对当小时有变动的人生效，其余要等次日全量。没配 Redis 时（单进程/测试）
# 行为与从前一致：只用进程内变量。Redis 出错一律退回进程内变量（宁可全量）。
# With Redis (multi-worker) the two watermarks are also stored there, so a restart or
# leader change no longer forces a full pass (which reads every user's whole order
# history — nearly one wasted run per deploy). Keys carry PASS_LOGIC_REV and the schema
# revision: bump PASS_LOGIC_REV by hand when a deploy changes the judging rules so the
# old watermark is void and the first pass is full again. Without Redis, behaviour is
# unchanged (process variables only); any Redis error falls back to them (a full pass
# is the safe side).
PASS_LOGIC_REV = "2"
WATERMARK_TTL_SECONDS = 2 * 24 * 3600


def _wm_key(name: str) -> str:
    return f"gami:pass:{PASS_LOGIC_REV}:{CURRENT_SCHEMA_REV}:{name}"


def _load_watermarks() -> tuple[datetime | None, date | None]:
    """(上一趟起点, 最近一次全量日)。Redis 里有就用 Redis 的，否则用进程内变量。"""
    if shared_state.enabled():
        try:
            raw_at = shared_state.kv_get(_wm_key("last_at"))
            raw_day = shared_state.kv_get(_wm_key("full_day"))
            if raw_at:
                at = datetime.fromisoformat(raw_at)
                if at.tzinfo is None:
                    at = at.replace(tzinfo=timezone.utc)
                return at, (date.fromisoformat(raw_day) if raw_day else None)
        except Exception:  # noqa: BLE001 —— 读不到/值坏了：退回进程内，最坏多跑一趟全量
            log.warning("gamification watermark unreadable; using in-process values", exc_info=True)
    return _last_pass_started_at, _last_full_pass_day


def _save_watermarks(started: datetime, full: bool) -> None:
    global _last_pass_started_at, _last_full_pass_day
    _last_pass_started_at = started
    if full:
        _last_full_pass_day = started.date()
    if not shared_state.enabled():
        return
    try:
        shared_state.kv_set(_wm_key("last_at"), started.isoformat(), WATERMARK_TTL_SECONDS)
        if full:
            shared_state.kv_set(_wm_key("full_day"), started.date().isoformat(), WATERMARK_TTL_SECONDS)
    except Exception:  # noqa: BLE001
        log.warning("gamification watermark not saved to shared state", exc_info=True)
# 比赛榜只由这条快循环算（整趟 pass 不再算它，理由见 run_gamification_pass 末尾）。
# 整点那趟 pass 一小时才跑一次，对正在进行的比赛来说太慢——
# 用户平仓后要等最多一小时名次才动。比赛快照只碰 running/ended 的比赛与它们的参赛
# 账户，比整趟 pass（全体用户的条件 + 勋章 + 两张周期榜）轻得多，可以跑得密。
# 没有进行中的比赛时这条循环只花一次 count 查询就睡下，等于不产生负载。
# Competition boards get their own fast loop: the hourly pass is far too slow for a
# live competition (a trader would wait up to an hour to see their rank move). A
# competition snapshot only touches running/ended competitions and their entrants —
# much lighter than a full pass (every user's conditions + badges + both period
# boards) — so it can run often. With no live competition it costs one count query
# per tick and goes back to sleep, i.e. no load at all.
COMP_LOOP_INTERVAL_SECONDS = 60
SLOW_COMP_PASS_WARN_SECONDS = 20
# 周期榜（收益榜/胜率榜的周榜、月榜）同样拆成一条 5 分钟循环：拍基线 + 对账 + 算行 +
# 快照只碰有基线的账户，比整趟 pass 轻得多；每小时才刷一次，平仓后要等最多一小时
# 名次才动。对账越密，入金流水的记账时刻（上一次对账）也离真实入金越近。
# Period boards (weekly/monthly return + win rate) also get their own 5-minute
# loop: baselines + reconcile + rows + snapshot only touch accounts with a
# baseline, far lighter than the full pass, and hourly meant waiting up to an
# hour for a rank to move. Denser reconciles also stamp deposits closer to when
# they really happened.
BOARD_LOOP_INTERVAL_SECONDS = 300
SLOW_BOARD_PASS_WARN_SECONDS = 30


def backfill_account_trade_modes(db) -> int:
    """把还没判定过的账号补上 trade_mode，并用规则重判桥接自报（source=self）的行：
    组名优先（gateway 通道权威），没有组名或组名判不出来时依次按登录号段、服务器
    名兜底（桥接通道，见 classify_account_with_source）。自报实盘但服务器名带
    demo、或号段规则说模拟的，这里每小时改回来。桥接账号实际主要靠 `server_login_rules` 的登录号段
    规则命中——比如 Make Capital 一台服务器混跑模拟与实盘，靠登录号前几位
    区分；`real_server_names` 整服务器白名单默认为空，只在券商真把模拟/
    实盘分到不同服务器时才配置。

    **为什么要放宽到"组名 OR 服务器名非空"**：老版本桥接客户端不上报组名，
    只上报 server——只筛 `mt5_group.isnot(None)` 会把这些账号永远排除在这轮
    回填之外。宽到两者任一非空，剩下靠 classify_account 自己判不出来时返回
    None，行不受影响。

    Backfill accounts still missing trade_mode: group name first (gateway
    channel, authoritative), then login-prefix, then server name as fallback
    when there's no group or the group doesn't classify (bridge channel — see
    classify_account). In practice bridge accounts are driven by the
    server_login_rules login-prefix rules — e.g. Make Capital mixes demo and
    live on one server, told apart by login prefix; the whole-server
    `real_server_names` whitelist defaults to empty and only applies to
    brokers that genuinely segregate demo/live onto separate servers. Widened
    to "group OR server non-null" because older bridge clients report no group
    at all; classify_account still returns None for anything it can't place.
    """
    rows = (db.query(MT5Account)
              .filter(or_(MT5Account.trade_mode.is_(None),
                          MT5Account.trade_mode_source.is_(None),
                          MT5Account.trade_mode_source == SOURCE_SELF),
                      or_(MT5Account.mt5_group.isnot(None),
                          MT5Account.server.isnot(None))).all())
    cfg = get_account_type_settings(db)
    n = 0
    for row in rows:
        tm, src = classify_account_with_source(row.mt5_group, row.server, row.login, cfg)
        if tm is not None:
            # 规则判出来了：没判过的补上；桥接自报的（self / 来源未知）用规则重判——
            # 规则说模拟就改回模拟，说实盘就把来源升级成规则。自报把账号往下降的
            # 情况（规则实盘、自报非实盘）保留，理由同 account_type.apply_self_reported。
            # Rule hit: fill unclassified rows; re-judge self-reported rows — a
            # rule verdict overrides, except a self-reported downgrade is kept.
            downgrade = (row.trade_mode_source == SOURCE_SELF and tm == 2
                         and row.trade_mode is not None and row.trade_mode != 2)
            if not downgrade and (row.trade_mode != tm or row.trade_mode_source != src):
                row.trade_mode = tm
                row.trade_mode_source = src
                n += 1
        elif row.trade_mode is not None and row.trade_mode_source not in VERIFIED_SOURCES \
                and row.trade_mode_source != SOURCE_SELF:
            # 有值但不知道哪来的（rev 15 之前的行）：只能是自报，标上让管理端看得见。
            # Classified but of unknown provenance (pre-rev-15): can only be self-reported.
            row.trade_mode_source = SOURCE_SELF
            n += 1
    if n:
        db.commit()
    return n


def backfill_order_trade_modes(db) -> tuple[int, int]:
    # 挂出成功的挂单同样补章（stamp.is_stampable）：2026-09-24 之前挂单从不打章，
    # 存量那批靠这里补上，否则触发过的实盘挂单永远进不了实盘口径。
    # Placed pending orders are backfilled too (stamp.is_stampable): before
    # 2026-09-24 they were never stamped, and without one a triggered real pending
    # order could never count as real.
    orders = (db.query(Order)
                .filter(or_(Order.status == "FILLED",
                            and_(Order.action == "PENDING", Order.status == "PLACED")),
                        Order.trade_mode.is_(None),
                        Order.mt5_login.isnot(None)).all())
    # 直连行排后面，同号两行时它盖掉桥接自报的那行。/ Gateway rows last, so they win over a bridge twin.
    acct = {(a.user_id, a.login): a.trade_mode for a in
            sorted(db.query(MT5Account).all(), key=lambda a: a.source == "gateway")}
    stamped = sentinel = 0
    for o in orders:
        key = (o.user_id, o.mt5_login)
        if key not in acct:
            o.trade_mode = -1           # 账号行已删：永远无来源，哨兵收敛
            sentinel += 1
        elif acct[key] is not None:
            o.trade_mode = acct[key]
            stamped += 1
        # 账号行在但 trade_mode 仍 NULL：等账号被判定后的下一轮
    if stamped or sentinel:
        db.commit()
    return stamped, sentinel


def select_candidate_users(db, since: datetime | None) -> list[str]:
    """本趟要判定的用户。since=None → 全体（全量 pass）。

    增量 pass 只挑 since 以来"有可能变化"的人：
      · 有新的 FILLED 开仓单（created_at）——笔数/手数/交易日/胜率类条件；
      · 有新落库的平仓腿（created_at，不是 closed_at：回补进来的老成交也算）——
        整仓判定、盈亏类条件、五枚看整仓的勋章；
      · 活跃过（last_active_at，任何已登录请求都会 5 分钟节流地打这一列）——
        改昵称、绑账号、开策略、活跃日连续这些不经过交易表的条件。
    自然月翻页这类"用户什么都没做也会变"的输入，靠每天一趟全量
    pass 兜底（见 run_gamification_pass）；用户自己打开成就页也会即时判定一次。

    Users to judge this pass; None means everyone. An incremental pass takes only
    users who could have changed since `since`: new FILLED orders, newly persisted
    closing legs (created_at, so backfilled old closes count too), or any activity
    (last_active_at covers nickname/bind/strategy/streak). Inputs that move
    without the user doing anything — month rollover — are
    caught by the daily full pass, and by the user opening the achievements page.
    """
    if since is None:
        return [r[0] for r in db.query(User.id).all()]
    ids: set[str] = set()
    ids.update(r[0] for r in db.query(User.id).filter(User.last_active_at >= since))
    ids.update(r[0] for r in db.query(Order.user_id)
                               .filter(Order.status == "FILLED", Order.created_at >= since)
                               .distinct())
    ids.update(r[0] for r in db.query(ClosedTrade.user_id)
                               .filter(ClosedTrade.created_at >= since)
                               .distinct())
    return sorted(ids)


def run_gamification_pass(full: bool | None = None) -> dict:
    """整趟 pass。`full`：None=自动（重启后首趟、或今天还没跑过全量 → 全量；否则
    增量，只判 select_candidate_users 挑出的人）；True/False 强制。

    **为什么要分增量/全量**：原来每小时把全体用户逐个判一遍，每人还要把 365 天
    订单读 7 次以上，是 O(用户数 × 订单数) 的活，用户过百这条循环就跑不完
    （SLOW_PASS_WARN_SECONDS 就是为它预留的告警）。绝大多数用户在任意一小时里
    什么都没变，判了也是白判。每天一趟全量是为了兜住"没人动它也会变"的输入。

    Full vs incremental: the pass used to judge every user every hour, reloading
    each user's year of orders 7+ times — O(users × orders), unworkable past a
    hundred users. Almost nobody changes in a given hour. One full pass a day
    still catches inputs that move on their own (snapshots, month rollover).
    """
    started = datetime.now(timezone.utc)
    last_at, full_day = _load_watermarks()
    if full is None:
        full = last_at is None or full_day != started.date()
    # 显式传 full=False 而进程刚起（还没有上一趟 pass 的起点）时，没有增量的下界
    # 可算——`None - timedelta` 会 TypeError。这种情况下退回全量：本来就是「第一趟
    # 必然全量」的语义，人工/控制台调用不该因为传了个参数就把循环打崩。
    # An explicit full=False on a fresh process has no previous pass to measure
    # from, and `None - timedelta` would raise TypeError. Fall back to a full pass —
    # that's the documented "first pass is always full" behaviour anyway, and a
    # manual call shouldn't be able to crash on an argument.
    if not full and last_at is None:
        full = True
    since = None if full else last_at - CANDIDATE_SLACK
    db = SessionLocal()
    try:
        acc = backfill_account_trade_modes(db)
        stamped, sentinel = backfill_order_trade_modes(db)
        uids = select_candidate_users(db, since)
        conds = badges = 0
        failed = 0
        for uid in uids:
            try:
                # 一次读、处处用：订单+平仓腿读一遍，综合统计算一遍，条件与勋章共用。
                # Load once, judge everything from it.
                data = load_trade_data(db, uid)
                stats = compute_comprehensive_stats(db, uid, data)
                conds += len(judge_and_record_conditions(db, uid, stats))
                badges += len(judge_and_award_badges(db, uid, data))
            except Exception:
                # 单个用户的判定失败不该拖垮整轮——记日志，继续下一个，否则一条
                # 脏数据就能让全体用户当轮判定全部跳过。这里的 rollback 不是在
                # 撤销已生效的写入：_record/award_badge 各自按条 commit（成功一
                # 条落一条，IntegrityError 各自 rollback 后返回 False），加上
                # UserTask/UserBadge 的唯一约束，已提交的部分是幂等的，下一轮
                # 重新判定也不会重复写入。这里的 rollback 只是清掉抛异常那一刻
                # session 里任何未提交的残留，让下一个用户拿到一个干净的事务。
                # One user's judging failure must not sink the whole pass: log
                # and move on, otherwise a single bad row would skip judging for
                # everyone in this pass. The rollback here does not undo work
                # that already took effect: _record/award_badge each commit per
                # record (a success persists immediately; an IntegrityError rolls
                # back and returns False), and the UserTask/UserBadge unique
                # constraints make the committed subset idempotent, so a retry
                # next pass won't double-write. This rollback only clears
                # whatever uncommitted state is left on the session at the point
                # of the exception, so the next user starts from a clean transaction.
                log.exception("gamification pass: user %s judging failed", uid)
                db.rollback()
                failed += 1
        # 周期榜与比赛榜都不在这里算：各有自己的循环（board_loop 5 分钟、
        # competition_loop 60 秒）。两处都算会让 reconcile_deposits 在两个线程里并发
        # 对同一批基线行，同一笔入金可能被记两次，所以每张榜只能有一处对账。
        # Neither period nor competition boards are computed here: each has its own
        # loop (board_loop, competition_loop). Computing them in two places would let
        # reconcile_deposits hit the same baseline rows from two threads and
        # double-count a deposit, so each board is reconciled in exactly one place.
        # 只有整趟跑到这里才推进水位：中途异常抛出去的话，下一趟会以更早的
        # since 重判，宁可重复不可漏判。
        # Advance the watermark only on completion; an exception leaves it, so the
        # next pass re-judges from the earlier point — duplicates are harmless, gaps aren't.
        _save_watermarks(started, full)
        return {"accounts": acc, "stamped": stamped, "sentinel": sentinel,
                "users": len(uids), "full": full,
                "newConditions": conds, "newBadges": badges,
                "failedUsers": failed}
    finally:
        db.close()


def run_competition_pass() -> dict:
    """先按时钟推进比赛状态，再重算比赛榜快照（不碰条件/勋章/周期榜）。推进完仍
    没有进行中或待终审的比赛时直接返回，不开销任何计算——快循环绝大多数时候走
    的就是这条路。

    状态推进必须在「有没有活比赛」这一判之前：一场刚过 starts_at 还挂在 upcoming
    的比赛，在推进之前不算活比赛，若先判就会被这条 return 挡住，永远等不到推进
    （见 competitions.advance_competition_statuses 的说明）。

    Advances competition status by the clock, then recomputes competition board
    snapshots only (no conditions/badges/period boards). The advance has to happen
    *before* the "is anything live" check: a competition still sitting in upcoming
    past its start isn't live yet, so checking first would let this early return
    keep it from ever advancing.
    """
    from app.models import Competition
    from .competitions import advance_competition_statuses, snapshot_competitions
    db = SessionLocal()
    try:
        try:
            advanced = advance_competition_statuses(db, datetime.now(timezone.utc))
        except Exception:
            # 推进失败不该连带把快照也跳过：记日志、回滚残留，本趟按现有状态照常
            # 刷快照，下一趟（60 秒后）再试推进。
            # A failed advance must not skip the snapshot too: log, roll back, and
            # snapshot whatever statuses are current; the next tick retries.
            log.exception("competition status advance failed")
            db.rollback()
            advanced = {"started": 0, "ended": 0}
        live = (db.query(Competition.id)
                  .filter(Competition.status.in_(("running", "ended"))).first())
        if live is None:
            # 走到这里 advanced 必然全零：推成 running 或 ended 的比赛本身就是
            # "live"，有任何推进都不会是 idle。所以空转的返回值保持原样，不掺
            # 三个恒为 0 的键进去。
            # advanced is necessarily all zeros here: anything advanced to running
            # or ended *is* live, so an idle tick advanced nothing. Keep the idle
            # payload unchanged rather than padding it with three constant zeros.
            return {"comps": 0, "rows": 0, "idle": True}
        try:
            return {**snapshot_competitions(db, datetime.now(timezone.utc)), **advanced}
        except Exception:
            # 与整趟 pass 里的处理一致：记日志、回滚未提交的残留，下一轮再来。
            # 快循环失败绝不能把循环本身带崩——名次晚一分钟远好过不再更新。
            # Same handling as inside the full pass: log, roll back whatever is
            # uncommitted, retry next tick. A failure here must never kill the loop:
            # a rank that is one minute stale beats a rank that stops updating.
            log.exception("competition pass failed")
            db.rollback()
            return {"comps": 0, "rows": 0, "error": True}
    finally:
        db.close()


def run_board_pass() -> dict:
    """只刷周期榜快照（boards.snapshot_boards），不碰条件/勋章/比赛。
    Refresh the period-board snapshots only; no conditions, badges or competitions."""
    from .boards import snapshot_boards
    db = SessionLocal()
    try:
        return snapshot_boards(db, datetime.now(timezone.utc))
    except Exception:
        # 与比赛快循环一致：记日志、回滚残留，下一轮再来，绝不把循环带崩。
        # Same as the competition loop: log, roll back, retry next tick.
        log.exception("board pass failed")
        db.rollback()
        return {"periods": 0, "rows": 0, "error": True}
    finally:
        db.close()


async def board_loop(startup_delay: float = 40.0):
    """周期榜循环（默认 5 分钟）/ period-board loop (5 minutes by default)."""
    await asyncio.sleep(startup_delay)      # 首个 await 前零阻塞（main.py:61-70 约束）
    from starlette.concurrency import run_in_threadpool
    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health
    from .boards import capture_open_losses

    while True:
        loop_health.beat("boards")
        try:
            t0 = time.monotonic()
            # 周 / 月刚到期：先记下没平的亏损单，紧接着的重算就能算进去。失败只记日志，下一轮再试。
            # A period just ended: store open losers first so the recompute below counts them.
            try:
                captured = await capture_open_losses()
                if captured:
                    log.info("board end capture: %d row(s)", captured)
            except Exception:
                log.exception("board end capture failed")
            result = await run_in_threadpool(run_board_pass)
            dur = time.monotonic() - t0
            log.info("board pass %.1fs %s", dur, result)
            if dur > SLOW_BOARD_PASS_WARN_SECONDS:
                log.warning("board pass slow: %.1fs", dur)
        except Exception:
            log.exception("board loop failed")
        await asyncio.sleep(BOARD_LOOP_INTERVAL_SECONDS)


async def competition_loop(startup_delay: float = 35.0):
    """比赛榜快循环（默认 60 秒），比赛快照与对账只在这里跑（整趟 pass 不再算）。
    Fast competition-board loop (60s by default) — the only place competition
    snapshots and their reconcile run (the hourly pass no longer does)."""
    await asyncio.sleep(startup_delay)      # 首个 await 前零阻塞（main.py:61-70 约束）
    from starlette.concurrency import run_in_threadpool
    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health
    from .competitions import capture_end_positions

    while True:
        loop_health.beat("competitions")
        try:
            t0 = time.monotonic()
            result = await run_in_threadpool(run_competition_pass)
            # 刚结束的比赛拍结束持仓快照（结束时还开着的平台单按它计入，见
            # competitions.capture_end_positions）。失败只记日志，下一轮重试。
            # Snapshot open positions of just-ended competitions; retried next tick.
            try:
                captured = await capture_end_positions()
                if captured:
                    result = {**result, "endCaptured": captured}
            except Exception:
                log.exception("competition end-position capture failed")
            dur = time.monotonic() - t0
            # 空转（没有进行中的比赛）不打日志，否则一分钟一行把日志刷满。
            # Idle ticks (no live competition) aren't logged, or this would fill the
            # log with one line a minute.
            if not result.get("idle"):
                log.info("competition pass %.1fs %s", dur, result)
            if dur > SLOW_COMP_PASS_WARN_SECONDS:
                log.warning("competition pass slow: %.1fs", dur)
        except Exception:
            log.exception("competition loop failed")
        await asyncio.sleep(COMP_LOOP_INTERVAL_SECONDS)


def _seconds_until_due(now: datetime | None = None) -> float:
    """上一趟（同一套判定规则下，见 _wm_key）离现在不到一小时：还要等多久才轮到下一趟。
    没有水位（规则改了、或没配 Redis 重启后）返回 0，照旧立即跑。
    How long until the next hourly pass is due, given the last pass under the same rules
    (see _wm_key). No watermark (rules changed, or a restart without Redis) → 0."""
    last_at, _ = _load_watermarks()
    if last_at is None:
        return 0.0
    elapsed = ((now or datetime.now(timezone.utc)) - last_at).total_seconds()
    # 夹在 [0, 一个周期]：服务器时钟往回拨时 elapsed 为负，不能等出比一个周期还长的时间。
    # Clamp to [0, one interval]: a clock stepped backwards makes elapsed negative.
    return min(LOOP_INTERVAL_SECONDS, max(0.0, LOOP_INTERVAL_SECONDS - elapsed))


async def gamification_loop(startup_delay: float = 25.0):
    await asyncio.sleep(startup_delay)      # 首个 await 前零阻塞（main.py:61-70 约束）
    from starlette.concurrency import run_in_threadpool
    # 系统状态页的心跳：每轮开头记一次（内部限频）/ status-page heartbeat
    from app.services import loop_health

    # 重启后不急着补一趟：上一趟不到一小时就接着原来的节奏等。2026-10-10 压测里，重启后
    # 25 秒那趟 pass 正撞上用户重连的高峰，一起抢连接池——而看门狗重启恰恰发生在过载时。
    # 判定规则改了（PASS_LOGIC_REV / schema 换了水位键）照旧立即跑。
    # Don't rush a pass after a restart: if the last one ran under an hour ago, keep the
    # hourly rhythm. In the 2026-10-10 load test the pass 25s after a restart landed on
    # the reconnect surge and fought it for the pool — and watchdog restarts happen
    # precisely under overload. Changed rules (new watermark keys) still run at once.
    try:
        wait = await run_in_threadpool(_seconds_until_due)
    except Exception:  # noqa: BLE001 —— 读不到水位就照旧立即跑 / unreadable: run now as before
        wait = 0.0
    if wait > 0:
        log.info("gamification: last pass %.0fs ago, next in %.0fs", LOOP_INTERVAL_SECONDS - wait, wait)
        # 先报一次心跳：等的这段（不到一个周期）系统状态页不会把它当成卡住。
        # Beat first so the status page doesn't read the wait (under one interval) as stuck.
        loop_health.beat("gamification")
        await asyncio.sleep(wait)

    while True:
        loop_health.beat("gamification")
        try:
            t0 = time.monotonic()
            result = await run_in_threadpool(run_gamification_pass)
            dur = time.monotonic() - t0
            log.info("gamification pass %.1fs %s", dur, result)
            if dur > SLOW_PASS_WARN_SECONDS:
                log.warning("gamification pass slow: %.1fs", dur)
        except Exception:
            log.exception("gamification pass failed")
        await asyncio.sleep(LOOP_INTERVAL_SECONDS)
