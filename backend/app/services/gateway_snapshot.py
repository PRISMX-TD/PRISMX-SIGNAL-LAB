"""Gateway 账号的「即时持仓快照」：成交 / 开平仓事件之后马上读一次持仓并推给前端。

为什么单独成一个模块（2026-11-11 "成交了，但仓位要等几秒才出现"）：
- 前端持仓表只认 POSITIONS 快照（整表替换），下单回执本身不会让新仓位出现。
- 原来只有两条路把新仓位送到前端：开平仓事件快拍（领导 worker 每 0.25 秒）和 2 秒慢拍。
  网关 2 条查询通道被周期读占满时，事件那次读拿到 read_busy 就整次放弃，只能等慢拍，
  慢拍也可能 read_busy——于是成交后要好几秒才看到仓位，平仓也一样。
- 这里的读带 priority（网关可改走交易连接）且短暂重试；任何 worker 都能跑（处理下单
  请求的那个 worker 直接推，经 Redis 转发到用户的 WS 所在 worker）。
- 推完在共享存储里记下「这次读开始的时刻」。周期慢拍 / 事件快拍在推之前比一下：自己的
  读比它早开始，说明手里的数据可能是成交前的，就不推，免得把刚出现的仓位又盖掉（闪一下）。

Immediate position snapshot for gateway accounts, right after a fill or position event.
The frontend only shows positions from POSITIONS frames; when the gateway's query
channels were saturated the event-driven read got read_busy and was dropped, leaving
the user to wait for a later poll. Reads here are priority reads with a short retry, can
run on any worker, and record their start time so an older periodic read doesn't
overwrite them.
"""

from __future__ import annotations

import asyncio
import logging
import time

from app.core.config import settings
from app.services import shared_state
from app.services.connection_manager import manager
from app.services.gateway_client import get_account as gw_get_account
from app.services.gateway_client import get_positions as gw_get_positions

logger = logging.getLogger("prismx.gateway.router")

# 即时读的重试：网关通道一时忙（或旧网关不认 priority）时最多再等这么几次。
# Retries for the immediate read when the gateway is momentarily busy.
PRIORITY_READ_ATTEMPTS = 5
PRIORITY_READ_RETRY_DELAY = 0.2
# 即时读的超时：比周期读（15 秒）短得多——等太久就失去了"即时"的意义，交给周期读。
# Short timeout: a slow immediate read is no longer immediate; the periodic read takes over.
PRIORITY_READ_TIMEOUT = 5.0

# 「最近一次即时快照的读开始时刻」在共享存储里的保留时长。只需盖过一两拍慢拍。
# How long the last priority read's start time is kept; a couple of slow ticks is enough.
PRIORITY_STAMP_TTL = 15

# 同一用户的即时快照合并：正在跑时再来的请求只记一笔"跑完再来一次"。平仓全部会对
# 每笔单各触发一次，合并后最多两次读。
# Coalesce per user: a request arriving mid-run only asks for one more pass, so a
# close-all of ten positions costs at most two reads.
_inflight: dict[str, bool] = {}


def _stamp_key(user_id: str) -> str:
    return f"gw:prio_pos:{user_id}"


def _pushed_key(user_id: str) -> str:
    return f"gw:pos_pushed:{user_id}"


def record_positions_pushed(user_id: str) -> None:
    """记下「此刻有一帧网关持仓要推出去了」（跨 worker 可见）。见 positions_pushed_after。
    Note that a gateway positions frame is going out now (visible to every worker)."""
    try:
        shared_state.kv_set(_pushed_key(user_id), repr(time.time()), ttl=PRIORITY_STAMP_TTL)
    except Exception:  # noqa: BLE001 — 记不下只是少了防覆盖，不影响推送 / best effort
        logger.debug("持仓推送时间戳写入失败 user=%s", user_id, exc_info=True)


def positions_pushed_after(user_id: str, since: float) -> bool:
    """`since`（墙钟秒）之后，有没有别的一帧网关持仓推出去过。同步函数，异步调用方丢线程池。

    为什么要有这个、而不是只比「读开始的时刻」（priority_read_after）：读开始得早不等于数据
    旧。开平仓事件快拍的读是去券商服务器问的，一来一回 0.15 秒，拿回来的是**它到达服务器
    那一刻**的状态；成交回执里带的持仓却是回执那一刻的本地状态。一键平仓时事件快拍比第一笔
    回执的那一轮还早几毫秒开始读，读回来的却是六笔全平之后的空表——按读开始时刻比，它反而
    显得「更旧」，于是挡不住后面那份过期的「还剩 5 笔」（2026-11-17 线上复测）。所以改问
    一个不会判错的问题：我等资金的这段时间里，有没有别人推过。

    Whether another gateway positions frame went out after `since` (wall clock). Comparing
    read *start* times (priority_read_after) is not enough: a read that starts earlier can
    carry newer data. The position-event snapshot asks the broker's server, a 0.15s round
    trip, and returns the state as of when it reached the server, while the rows attached
    to a trade reply are the local state at reply time. On a close-all the event snapshot
    started a few ms before the first reply's pass yet came back with the empty table that
    followed all six closes; judged by start time it looked older and did not stop the
    stale "five left" behind it. So ask the question that cannot be misjudged: did anyone
    else push while this pass was waiting for funds.
    """
    try:
        raw = shared_state.kv_get(_pushed_key(user_id))
    except Exception:  # noqa: BLE001
        return False
    if not raw:
        return False
    try:
        return float(raw) > since
    except (TypeError, ValueError):
        return False


def record_priority_read(user_id: str, started: float) -> None:
    """即时快照（成交后那一路、开平仓事件快拍）推之前调用：记下这次读的开始时刻（周期读据此
    不推比它早开始的数据），同时记下「此刻有一帧要推出去了」。
    Called by the instant snapshots right before pushing: records the read's start (older
    periodic reads then stay quiet) and that a frame is going out now."""
    try:
        shared_state.kv_set(_stamp_key(user_id), repr(started), ttl=PRIORITY_STAMP_TTL)
    except Exception:  # noqa: BLE001 — 记不下只是少了防覆盖，不影响推送 / best effort
        logger.debug("即时快照时间戳写入失败 user=%s", user_id, exc_info=True)
    record_positions_pushed(user_id)


def claim_periodic_push(user_id: str, read_started: float, changed: bool) -> bool:
    """周期读推之前调用：这份数据能不能推。比最近一次即时快照的读开始得早就不推（手里可能是
    成交前的）。能推、而且这一帧的仓位增减了（changed）时，记一笔「有一帧推出去了」——事件
    订阅不可用时，成交后那一路靠它知道自己手里的持仓已经被盖过。只是浮盈在变的帧不记，
    省一次写，也免得让成交后那一路白白多读一轮。同步函数。
    Called by the periodic read before pushing: False when its read began before the latest
    instant snapshot (the data may predate the fill). When it may push and the set of
    positions changed, it records that a frame went out, which is how the post-fill pass
    learns it has been overtaken while the event subscription is down. Frames that only
    move floating P/L are not recorded."""
    if priority_read_after(user_id, read_started):
        return False
    if changed:
        record_positions_pushed(user_id)
    return True


def priority_read_after(user_id: str, started: float) -> bool:
    """有没有一次即时快照的读开始得比 `started` 晚（墙钟秒）。True 表示调用方手里的
    数据可能比已经推出去的旧，别推。同步函数，异步调用方请丢进线程池。
    Whether a priority snapshot's read began after `started` (wall clock). True means
    the caller's data may predate what was already pushed, so it should not push."""
    try:
        raw = shared_state.kv_get(_stamp_key(user_id))
    except Exception:  # noqa: BLE001
        return False
    if not raw:
        return False
    try:
        return float(raw) > started
    except (TypeError, ValueError):
        return False


def position_rows(login: str, positions, err: str) -> tuple[list[dict], bool]:
    """网关持仓 → 推送用的行（含读失败时的日志），周期读、批量预取、即时读、回执带回的持仓共用一份。
    键名必须与桥接上报一致，见 routers/gateway._read_positions 的说明。
    Gateway positions -> push rows (plus the read-failure log), shared by the periodic read,
    batch prefetch, priority reads and reply positions. Key names must match the bridge
    payload; see routers/gateway._read_positions."""
    if err:
        # read_busy = 网关读通道全忙、主动放弃本次读取，属预期过载信号（gateway_client
        # 已限频告警），沿用上一帧即可，不再每拍一条 warning。
        # read_busy is the gateway declining under load (gateway_client already logs it,
        # rate-limited); the previous frame stands, so no per-tick warning here.
        if err == "read_busy":
            logger.debug("Gateway 持仓读取跳过(read_busy) login=%s", login)
        else:
            logger.warning("Gateway 持仓读取失败 login=%s: %s", login, err)
        return [], False

    # 是否本平台开的仓：这里先按备注前缀判一遍，备注丢了的由 mark_platform_rows 在推送前
    # 查订单表补正。只用于界面标注「MT5 下单 · 不计入成绩」；计分本身按订单表认仓位号，
    # 不看这里。前缀没配时一律当平台单。
    # Whether the platform opened this position: a first pass on the comment prefix;
    # mark_platform_rows corrects lost comments from the orders table before the push.
    # Display only, for the "placed in MT5 · not scored" tag; scoring uses the orders table.
    prefix = (settings.GATEWAY_COMMENT_PREFIX or "").strip().upper()
    rows = []
    for p in positions:
        row = {
            "ticket": p.ticket,
            "platform": (not prefix) or (p.comment or "").upper().startswith(prefix),
            "symbol": p.symbol,
            "side": p.side,
            "volume": p.volume,
            "profit": p.profit,
            "entryPrice": p.price_open,
            "currentPrice": p.price_current,
            "stopLoss": p.stop_loss,
            "takeProfit": p.take_profit,
            "login": login,
            "comment": p.comment,
        }
        # 网关查询通道断线、这批是交易连接本地副本（见 PositionRsp.stale）：前端标「非实时」，
        # 自动仓管跳过。正常时不带这个键，推送内容与以前逐字节相同。
        # The gateway's query channels were down and this came from the trading link's
        # local copy: the page shows "not live" and auto-management skips it. Absent in
        # normal operation, so pushes stay byte-identical to before.
        if getattr(p, "stale", False):
            row["stale"] = True
        # 隔夜利息：网关回了才带，旧网关下推送与以前逐字节相同。/ Swap: only when the gateway sends it.
        swap = getattr(p, "swap", None)
        if swap is not None:
            row["swap"] = swap
        rows.append(row)
    return rows, True


# 「查过订单表，不是平台单」的结论保留多久。是平台单的结论不会变，一直留着。
# How long a "not ours" lookup is kept; an "ours" answer never changes and is kept.
PLATFORM_MISS_TTL = 60.0
_PLATFORM_CACHE_MAX = 20000
# (user_id, login, ticket) -> 到期时刻；None = 是平台单 / expiry, or None when ours
_platform_cache: dict[tuple[str, str, int], float | None] = {}


def _platform_order_tickets(user_id: str, keys: list[tuple[str, int]]) -> set[tuple[str, int]]:
    """订单表里属于该用户的平台仓位 (账号, 仓位号)，判据与计分、自动仓管相同：
    OPENED_POSITION，且只认 mt5_position（mt5_ticket 可能是成交号，会撞号）。
    Positions this user opened through the platform, by the same rule as scoring and
    auto-management. Only mt5_position counts: mt5_ticket may be a deal number."""
    from app.core.database import SessionLocal
    from app.models import Order
    from app.services.order_payload import OPENED_POSITION

    db = SessionLocal()
    try:
        found = (
            db.query(Order.mt5_login, Order.mt5_position)
            .filter(
                Order.user_id == user_id,
                OPENED_POSITION,
                Order.mt5_login.in_({lg for lg, _ in keys}),
                Order.mt5_position.in_({t for _, t in keys}),
            )
            .all()
        )
        return {(str(lg), int(t)) for lg, t in found} & set(keys)
    finally:
        db.close()


async def mark_platform_rows(user_id: str, rows: list[dict]) -> None:
    """备注认不出来的仓位，再按订单表认一次，是平台单就把 platform 改成 True（原地改）。

    备注会丢：旧网关改挂单时没带上原备注，券商就把它清空，挂单触发后的仓位备注是空的，
    于是平台单被标成「MT5 下单」（2026-12-29，踩坑 #433）。推 POSITIONS 之前调用。
    备注正常的仓位不查库；查不到库就维持原判，不影响推送。

    Re-check positions whose comment isn't ours against the orders table, fixing `platform`
    in place. Comments get lost: older gateways dropped them when modifying a pending order.
    Call before pushing POSITIONS. Rows with a good comment never hit the database, and a
    failed lookup leaves the rows as they were."""
    now = time.monotonic()
    todo: dict[tuple[str, int], list[dict]] = {}
    for r in rows:
        if r.get("platform") is not False:
            continue
        key = (str(r.get("login") or ""), int(r.get("ticket") or 0))
        cached = _platform_cache.get((user_id, *key), 0.0)
        if cached is None:
            r["platform"] = True
        elif cached <= now:
            todo.setdefault(key, []).append(r)
    if not todo:
        return
    try:
        ours = await asyncio.to_thread(_platform_order_tickets, user_id, list(todo))
    except Exception:  # noqa: BLE001 — 只影响标签，不能拖住持仓推送 / label only
        logger.warning("按订单表核对平台仓位失败 user=%s", user_id, exc_info=True)
        return
    if len(_platform_cache) + len(todo) > _PLATFORM_CACHE_MAX:
        _platform_cache.clear()
    for key, items in todo.items():
        mine = key in ours
        _platform_cache[(user_id, *key)] = None if mine else now + PLATFORM_MISS_TTL
        if mine:
            for r in items:
                r["platform"] = True


def rows_are_stale(rows: list[dict]) -> bool:
    """这批持仓行里有没有断线兜底读来的（浮盈可能不是最新的）。
    Whether any row came from the outage fallback (profit may lag)."""
    return any(r.get("stale") for r in rows)


async def read_positions_priority(login: str) -> tuple[list[dict], bool]:
    """带 priority、短重试地读一个账号的持仓，转成推送用的行。
    Read one login's positions as a priority read with a short retry."""
    for attempt in range(PRIORITY_READ_ATTEMPTS):
        positions, err = await gw_get_positions(
            int(login), timeout=PRIORITY_READ_TIMEOUT, priority=True
        )
        if not err:
            return position_rows(login, positions, "")
        # 连不上 / 超时：重试也没用，交给周期读。只对"忙"类错误重试。
        # Connection errors won't fix themselves in 200ms; retry only "busy"-type errors.
        if err in ("connect_failed", "timeout"):
            break
        if attempt + 1 < PRIORITY_READ_ATTEMPTS:
            await asyncio.sleep(PRIORITY_READ_RETRY_DELAY)
    logger.info("即时持仓读取未成功，交给周期读 login=%s", login)
    return [], False


# 成交后顺带读资金的超时：读不到就交给慢拍（开平仓事件已让它下一拍就刷资金）。
# Timeout for the post-fill funds read; on failure the slow tick (already told by the
# position event to refresh funds next tick) covers it.
FUNDS_READ_TIMEOUT = 5.0


async def _read_funds(login: str):
    try:
        return await gw_get_account(int(login), timeout=FUNDS_READ_TIMEOUT)
    except Exception:  # noqa: BLE001 — 资金读不到不影响持仓推送 / best effort
        logger.debug("成交后资金读取失败 login=%s", login, exc_info=True)
        return None


def _funds_entry(rsp, rows: list[dict]) -> dict:
    """与慢拍 _note_funds 同一口径：adj = 净值 − 余额 − 这批持仓浮盈之和。
    Same basis as the slow tick's _note_funds."""
    floating = 0.0
    for r in rows:
        v = r.get("profit")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            floating += float(v)
    balance = float(rsp.balance or 0.0)
    equity = float(rsp.equity or 0.0)
    return {
        "balance": round(balance, 2),
        "equity": round(equity, 2),
        "margin": round(float(rsp.margin or 0.0), 2),
        "adj": round(equity - balance - floating, 2),
    }


async def _latest_rows_by_login(user_id: str, logins: list[str]) -> dict[str, list[dict]] | None:
    """已经推出去的最新那份持仓（跨 worker 的共享快照），按账号分好。读不到返回 None。
    The latest snapshot already pushed (shared across workers), grouped by login; None
    when it cannot be read."""
    try:
        rows = await manager.get_positions_shared_async(user_id)
    except Exception:  # noqa: BLE001 — 读不到只是这次不推资金 / only this funds push is lost
        logger.debug("读共享持仓快照失败 user=%s", user_id, exc_info=True)
        return None
    out: dict[str, list[dict]] = {lg: [] for lg in logins}
    for r in rows or []:
        if isinstance(r, dict):
            lg = str(r.get("login") or "")
            if lg in out:
                out[lg].append(r)
    return out


async def _known_rows(login: str, positions) -> tuple[list[dict], bool]:
    """网关回执里已带的持仓，转成与即时读同样的行。/ Reply positions as rows."""
    return position_rows(login, positions, "")


async def push_positions_now(
    user_id: str,
    logins: list[str],
    known: dict | None = None,
    known_since: float | None = None,
) -> bool:
    """读齐该用户全部 gateway 账号的持仓并立即推一帧 POSITIONS。返回是否推了。

    必须读齐再推（整表替换语义），任一账号读不到就不推，交给周期读——与事件快拍同一条规矩。
    Read every gateway login of the user and push one POSITIONS frame at once; any
    failed read cancels the push (whole-table replace), leaving it to the poll.

    推之前再看一眼有没有被别人超过（2026-11-16，11-17 改判据）。持仓是这一轮**开始**时
    的样子（回执里带的，或刚读的），却要等资金读完（0.2~0.3 秒）才推出去。这段时间里另一
    路——领导 worker 的开平仓事件快拍，或周期读——可能已经推了一帧更新的：一键平仓时第一
    笔回执带回「还剩 5 笔」，等它推出去时事件快拍早已推过「0 笔」，页面上持仓数就从 0 闪
    回 5 再回到 0。

    判据是「本轮开始之后有没有别的帧推出去过」（positions_pushed_after），不是比读开始的
    时刻——后者会判错，原因见那个函数的说明。被超过时：这一轮的持仓不推、也不盖时间戳；
    资金照推，浮盈按已经推出去的那份持仓算；然后重新读一轮（只多读这一次），保证最后留在
    页面上的是新读的。重读的那一轮又被超过，就只推资金——说明别的路一直在推，持仓交给它。

    Before pushing, check whether this pass has been overtaken. The rows are as of the
    pass's start (attached to the reply, or just read) yet go out only after the funds
    read (0.2-0.3s). Meanwhile another path — the leader worker's position-event snapshot
    or the periodic read — may have pushed a newer frame: on a close-all the first reply
    carried "five left", and by the time it went out the event snapshot had already
    pushed "none", so the count flickered 0 → 5 → 0.

    The test is "did any other frame go out since this pass started"
    (positions_pushed_after), not a comparison of read start times, which misjudges (see
    that function). When overtaken: the rows are neither pushed nor stamped; funds still
    go out, with floating P/L taken from the snapshot that was pushed; then one fresh pass
    re-reads, so what stays on screen is newly read. If that pass is overtaken too, only
    funds go out: another path is evidently keeping the positions current.

    known_since（2026-11-17）：回执带来的持仓（known）是网关**回执那一刻**的本地状态，比这一轮
    开始得早——中间隔着写回结果、排进主循环，几十毫秒。这段时间里推出去的帧，按本轮开始
    时刻比会漏判，过期的回执持仓就又推出去了。所以有 known 的第一轮从「指令发出的时刻」算起：
    那之后推出去的任何一帧都可能比回执新。判宽了只是多读一轮，判窄了就是闪回。
    known_since (2026-11-17): rows attached to a reply (known) are the gateway's local
    state at reply time, earlier than this pass's start by the write-back and the hop to
    the main loop (tens of ms). A frame pushed in that gap escaped the check and the stale
    reply rows went out after it. So the first pass with known rows counts from when the
    command was sent: any frame pushed after that may be newer than the reply. Erring wide
    costs one extra read; erring narrow is a flicker."""
    if not logins:
        return False
    if user_id in _inflight:
        _inflight[user_id] = True
        return False
    _inflight[user_id] = False
    pushed = False
    # 被超过后只补读一轮：别的路一直在推时，不跟它无休止地抢。
    # One catch-up re-read after being overtaken; never chase a path that keeps pushing.
    reread_left = 1
    try:
        while True:
            reread = False
            started = time.time()
            # 判「有没有被超过」从哪一刻算起：有回执持仓的第一轮从发单时刻算（见上面的说明）。
            # 记给周期读看的时间戳仍用本轮真实的开始时刻：若也往前挪到发单时刻，发单之后、
            # 成交之前开始的周期读（手里是成交前的持仓）就不再被挡住，推出去盖掉新仓位。
            # Where the overtaken check counts from: send time for a first pass with reply
            # rows (see above). The stamp for the periodic read keeps the real pass start:
            # moved back to the send time, a periodic read begun between send and fill (holding
            # pre-fill rows) would no longer be held back and could overwrite the new frame.
            check_from = started
            if known and known_since is not None:
                check_from = min(started, known_since)
            # 持仓与资金一起读：平仓后浮盈一消失，余额要同一时刻跟上，否则净值会先掉
            # 一截、等慢拍刷完资金再弹回来。
            # Positions and funds are read together: once a closed trade's floating P/L
            # disappears the balance must catch up at the same moment, or equity dips
            # until the slow tick refreshes funds.
            # known：网关回执已经带了的账号持仓（只用在第一轮；合并进来的下一轮重新读）。
            # known: positions the gateway reply already carried (first pass only).
            pos_task = asyncio.gather(
                *(
                    _known_rows(lg, known[lg]) if known and lg in known
                    else read_positions_priority(lg)
                    for lg in logins
                ),
                return_exceptions=True,
            )
            known = None
            funds_task = asyncio.gather(*(_read_funds(lg) for lg in logins))
            results, funds_rsps = await asyncio.gather(pos_task, funds_task)
            data: list[dict] = []
            rows_by_login: dict[str, list[dict]] = {}
            complete = True
            for lg, res in zip(logins, results):
                if isinstance(res, BaseException) or not res[1]:
                    complete = False
                    break
                rows_by_login[lg] = res[0]
                data.extend(res[0])
            if complete:
                await mark_platform_rows(user_id, data)
                funds_rows: dict[str, list[dict]] | None = rows_by_login
                if await asyncio.to_thread(positions_pushed_after, user_id, check_from):
                    # 等资金的这段时间里别的路已经推过一帧：手里这份不推（见上面的说明）。
                    # Another path pushed while this pass waited: drop these rows.
                    funds_rows = await _latest_rows_by_login(user_id, logins)
                    if reread_left > 0:
                        reread_left -= 1
                        reread = True
                else:
                    # 先记时间戳再推：推出去之后才记，中间那一下比它旧的周期读还能挤进来。
                    # Stamp before pushing so an older poll can't slip in between.
                    await asyncio.to_thread(record_priority_read, user_id, started)
                    await manager.push_positions(user_id, data, source="gateway")
                    pushed = True
                if funds_rows is not None:
                    funds = {
                        lg: _funds_entry(rsp, funds_rows.get(lg, []))
                        for lg, rsp in zip(logins, funds_rsps)
                        if rsp is not None
                    }
                    if funds:
                        await manager.push_to_client(
                            user_id, {"type": "ACCOUNT_FUNDS", "data": funds}
                        )
            if not reread and not _inflight.get(user_id):
                break
            _inflight[user_id] = False
    finally:
        _inflight.pop(user_id, None)
    return pushed
