"""到期那一刻的持仓怎么读、怎么估值：比赛结束和周榜 / 月榜到期共用。
Reading and valuing the positions still open at a period's end: competitions and standing boards."""
import logging
import math
from datetime import datetime, timezone

log = logging.getLogger("gamification")


def _aware(dt: datetime) -> datetime:
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _row_pnl(rows, login, losses_only: bool) -> dict[str, float]:
    """缓存持仓行 -> {仓位号: 浮动盈亏}，只收本 login、结构正常、盈亏是有限数的行。

    缓存行来自 POST /api/bridge/positions，元素类型、字段类型全由客户端决定：以前这里
    直接 r.get() / float()，一行 1 或 profit 为 "x" 就抛异常，整轮所有参赛者的快照都
    存不下；"nan" 则变成 NaN 分数（2026-10-26 审计）。坏行一律跳过。
    losses_only：不可核验的来源（桥接，用户自己电脑上报）只记浮亏、浮盈按 0——
    结束时拖着不平的亏损单照样计入，伪造的浮盈加不了分。
    Cached rows -> {ticket: floating P/L}, keeping only well-formed rows for this login
    with a finite numeric profit; bad rows are skipped instead of failing the whole
    capture. losses_only caps unverifiable (bridge-reported) values at 0."""
    out: dict[str, float] = {}
    for r in rows or []:
        if not isinstance(r, dict) or str(r.get("login")) != str(login):
            continue
        ticket, profit = r.get("ticket"), r.get("profit")
        if isinstance(ticket, bool) or not isinstance(ticket, (int, str)) or not str(ticket).strip():
            continue
        if profit is None:
            profit = 0.0
        if isinstance(profit, bool) or not isinstance(profit, (int, float)):
            continue
        profit = float(profit)
        if not math.isfinite(profit):
            continue
        out[str(ticket).strip()] = min(profit, 0.0) if losses_only else profit
    return out


def _gateway_pnl(rows) -> dict[str, float]:
    """网关 /positions 的行 -> {仓位号: 浮动盈亏}；读不懂或非有限的行跳过。
    Gateway rows -> {ticket: floating P/L}, skipping unreadable / non-finite ones."""
    out: dict[str, float] = {}
    for r in rows or []:
        try:
            ticket = int(r.ticket)
            profit = float(r.profit or 0.0)
        except (AttributeError, TypeError, ValueError):
            continue
        if math.isfinite(profit):
            out[str(ticket)] = profit
    return out


async def _cached_pnl(uid, login) -> tuple[dict[str, float], bool]:
    """该用户最近推上来的持仓缓存 -> 本 login 的 {仓位号: 浮动盈亏}，按来源区分可信度：
    网关那一路（服务端直接从券商读到的）照收；桥接那一路是用户自己的程序上报的，可以
    随便写，只记浮亏（见 _row_pnl）。同一仓位两路都有时以网关为准。
    以前读的是两路拼在一起、不带来源的合并列表，伪造一行 profit 就能把结束时还开着的
    平台单估成任意浮盈（2026-10-26 审计）。
    The user's cached positions for this login, trusted by source: the gateway slice
    (read server-side from the broker) as-is, the bridge slice (posted by the user's
    own client) losses-only; the gateway wins on overlap. This used to read the merged,
    source-less list, so one forged row could value an open platform position at any profit.
    第二个返回值：网关那一路有没有这个账号的行。/ Second value: whether the gateway slice had rows."""
    from starlette.concurrency import run_in_threadpool
    from app.services.connection_manager import manager
    # 合并列表不带来源，整体按不可核验处理（只记浮亏）；再单独取网关那一路，按原值覆盖。
    # The merged list carries no source, so all of it is losses-only; the gateway slice,
    # read separately, then overrides with its real values.
    try:
        merged = await manager.get_positions_shared_async(uid)
    except Exception:  # noqa: BLE001 — 缓存读不到就走账户级兜底 / fall through
        merged = []
    pnl = _row_pnl(merged if isinstance(merged, list) else [], login, losses_only=True)
    try:
        by_source = await run_in_threadpool(manager._shared_by_source, "positions", uid)
    except Exception:  # noqa: BLE001 — 来源分不清就全按不可核验处理 / unknown provenance
        log.warning("end capture: per-source position cache unreadable for %s", uid, exc_info=True)
        by_source = None
    gw_rows = by_source.get("gateway") if isinstance(by_source, dict) else None
    trusted = _row_pnl(gw_rows, login, losses_only=False) if isinstance(gw_rows, list) else {}
    pnl.update(trusted)
    return pnl, bool(trusted)


async def _last_known(uid, login, source, balance, equity) -> tuple[dict, dict]:
    """读不到账户时的兜底：最后已知的持仓缓存；再没有就记账户级浮亏（见上）。
    Fallback for an unreadable account: last known cached positions, else the
    account-level floating loss."""
    got, trusted = await _cached_pnl(uid, login)
    extra = {"lastKnown": True}
    if not trusted and isinstance(balance, (int, float)) and isinstance(equity, (int, float)):
        floating = float(equity) - float(balance)
        # 直连账号的 净值 - 余额 是券商给的：缓存里只有桥接自报的行、亏得又比它少，就不认那几行
        # （塞一行「盈亏 0」的假持仓以前能让这个兜底不触发）。
        # A gateway row's equity - balance comes from the broker. If only self-reported rows are
        # cached and they show a smaller loss, drop them: one fake zero-P/L row used to be
        # enough to switch this fallback off.
        if math.isfinite(floating) and floating < 0 and (
                not got or (source == "gateway" and sum(got.values()) > floating)):
            got = {}
            extra["acctFloating"] = round(floating, 2)
    return got, extra


async def read_open_pnl(uid, login, source, readable: bool, balance, equity) -> tuple[dict | None, dict]:
    """读一个账户此刻的持仓：({仓位号: 浮动盈亏}, 附加标记)；第一个值是 None = 这次没读到，下一轮再试。
    比赛结束（competitions.capture_end_positions）和周榜 / 月榜到期（boards.open_losses）共用。
    直连账号问网关，桥接账号只能用最近推上来的缓存；账号读不到就退回最后已知数据（_last_known）。
    One account's open positions right now: ({ticket: floating P/L}, extra flags); None = not read,
    retry next tick. Shared by the competition end capture and the standing boards' period end."""
    from app.services import gateway_client as gw
    if not readable:
        return await _last_known(uid, login, source, balance, equity)
    if source != "gateway":
        pnl, _trusted = await _cached_pnl(uid, login)
        return pnl, {}
    try:
        rows, err = await gw.get_positions(int(login))
    except Exception:  # noqa: BLE001
        return None, {}
    if err:
        return None, {}
    pnl = _gateway_pnl(rows)
    if pnl:
        return pnl, {}
    # 空列表不一定是空仓：网关对「组未开放」的账号同样回 ok + 空列表（/account 则回 404）。拿
    # /account 复核——读不到，或净值与余额对不上（还有浮动盈亏）的，按读不到处理，走最后已知
    # 数据，免得结束时的亏损单被当成「没有持仓」。
    # An empty list isn't proof of flat: the gateway answers ok + [] for a login whose group isn't
    # enabled (and 404 on /account). Cross-check /account; unreadable or still carrying floating
    # P/L → last known data.
    try:
        acc = await gw.get_account(int(login))
    except Exception:  # noqa: BLE001
        acc = None
    try:
        fl_now = (float(acc.equity) - float(acc.balance)) if acc is not None else None
    except (AttributeError, TypeError, ValueError):
        fl_now = None
    if fl_now is None or not math.isfinite(fl_now) or abs(fl_now) > 0.005:
        return await _last_known(uid, login, source, balance, equity)
    return pnl, {}


def value_open_positions(orders, legs_map, login, floating: dict[str, float], acct_floating: float | None,
                         ends_at: datetime, capture_at: datetime) -> list[tuple]:
    """到期时还没平完的平台单各值多少：[(仓位号, 开仓单, 盈亏)]。
    盈亏 = 到期前已平掉的部分 + 到期到拍照之间平掉的部分 + 拍照时的浮动盈亏。到期前已整仓平掉的
    不在这里；拍照时不在持仓里、到期后也没有平仓腿的（没触发的挂单等）跳过。
    acct_floating：账户到期时读不到、也没有最近持仓缓存时记下的账户级浮亏，由没平完的平台单平摊
    ——否则它们会按「到期时没持仓」丢掉，解绑就能把拖着不平的亏损单甩出成绩。只记浮亏，不记浮盈
    （账户级数字含平台外持仓，不能拿它加分）。
    What each platform position still open at the end is worth: realised parts plus floating P/L at
    capture. Fully closed in time → not here; neither held at capture nor closed since (untriggered
    pendings) → skipped. acct_floating is the account-level floating loss stored when the account was
    unreadable and nothing was cached; open platform positions share it, so unbinding can't shed a
    held loser. Losses only: that figure includes off-platform positions."""
    from app.services.trade_performance import position_id_of
    from .stats import _VOL_EPS
    by_pid = {}
    for o in orders:
        pid = position_id_of(o)
        if pid and pid not in by_pid:
            by_pid[pid] = o
    out = []
    unvalued = []                                   # 没平完、快照里也没有的 / open, not in the snapshot
    for pid, o in by_pid.items():
        legs = legs_map.get((login, pid), [])
        before = [l for l in legs if _aware(l.closed_at) < ends_at]
        if before and sum(l.close_volume or 0 for l in before) + _VOL_EPS >= (o.volume or 0):
            continue                                # 到期前已整仓平掉 / fully closed in time
        late = [l for l in legs if ends_at <= _aware(l.closed_at) <= capture_at]
        fl = floating.get(str(pid))
        if fl is None and not late:
            unvalued.append((pid, o, before))
            continue                                # 到期时并不持有 / not held at the end
        out.append((pid, o, sum(l.profit or 0 for l in before + late) + (fl or 0.0)))
    if acct_floating is not None and unvalued:
        share = acct_floating / len(unvalued)
        out.extend((pid, o, sum(l.profit or 0 for l in before) + share) for pid, o, before in unvalued)
    return out
