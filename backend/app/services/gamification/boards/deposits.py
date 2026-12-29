"""入金对账 / deposit reconciliation"""
import math
from datetime import datetime, timedelta, timezone

from ..periods import period_bounds
from app.models import MT5Account, PeriodBaseline
from app.services import shared_state
from app.services.gateway_binding import is_removed, prefer_gateway
from .baselines import RECONCILE_TOLERANCE, WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC, _aware, log, unlinked
from .broker_ops import load_balance_ops
from .flows import _append_flow, _dump_flow_items, _flow_items, _realized_legs_bulk
from .open_losses import captured_at


# ---- 入金流水记在「上一次对账」时刻 / deposits are stamped at the previous check ----
#
# 对账是周期性的（周期榜 5 分钟、比赛 60 秒；2026-09-28 之前周期榜每小时一次），入金
# 只能在「上一次对账之后、这一次之前」的某个时刻发生。原来流水记在「这一次」——两次
# 对账之间开仓平仓的单子，按时间取本金时入金还不存在：
# 余额归零后入金再交易的账户，这些单子本金 = 0，整行不入榜（2026-09-28 实例：
# 周一 06:04 起交易，06:57 才记上入金）。改成入金记在区间的**最早**一端：区间里
# 的单子本金按入金后算，只会被摊薄，放大不了，与「持仓当中入金按钱多的那一刻算」
# 同一个保守方向。出金反过来记在最晚一端（仍是「这一次」）：区间里的单子按出金前
# 的大本金算，同样放大不了。桥接晚报平仓那种「先出后入」的一对流水，入金的记账
# 时刻正好等于出金那一轮，两条仍在同一时刻相抵。
# 上一次对账的时刻按 period key 存在 shared_state（有 Redis 跨进程/重启可见）；
# 取不到（首轮、内存后端重启后）退回「这一次往前一个对账周期」，并且不早于基线
# 拍照时刻。
#
# Reconcile runs periodically, so a deposit happened somewhere between the previous
# check and this one. Stamping it at *this* check left positions traded in that
# window with capital from before the deposit — zero for an account refilled from
# empty, which drops the whole row. Deposits now take the window's earliest end
# (window positions can only be diluted, never inflated); withdrawals keep the
# latest end for the same reason. The previous check time lives in shared_state
# per period key; when missing, fall back to one loop interval back, never
# earlier than the baseline snapshot.
RECONCILE_MARK_TTL_SECONDS = 45 * 24 * 3600     # 覆盖一个自然月 + 重算窗 / a month + grace
# 取不到上一次对账时刻时往前退一小时：远宽于 5 分钟的周期，重启/停机的空档也盖得住；
# 往前退只会把区间里的单子摊薄，不会放大。
# Fallback when no mark exists: an hour, far wider than the 5-minute cadence so a
# restart gap is covered; stamping earlier can only dilute, never inflate.
DEPOSIT_FALLBACK_LOOKBACK = timedelta(hours=1)


# 周期 / 比赛结束后还继续对账多久（审计 2026-12-25，H4）。以前一到结束时刻就停，最后一次对账到
# 结束之间的入金永远不入账：结束前几分钟入 5 万、下大单、赚 5000，收益率仍按 500 本金算。
# 结束后这段时间里只补记「发生在结束之前」的入金（按上一次对账时刻记账），结束后的出入金不记。
# How long reconciling continues past the end. It used to stop at the end, so a deposit made
# between the last check and the end was never booked. Only flows stamped before the end are
# recorded in this window; money moved afterwards is ignored.
RECONCILE_GRACE = timedelta(minutes=30)


# 比赛结束后这么久以内，余额少掉的钱仍记一笔：最后一分钟在 MT5 里平掉的对冲亏损单只能从这里看出来。
# 只影响标黄，不影响成绩。
# In competitions a drop seen this soon after the end is still booked: a manual hedge leg closed at a
# loss in the final minute shows up nowhere else. Affects the flag only, never the score.
CLOSING_DROP_WINDOW = timedelta(minutes=5)


def _reconcile_mark_key(period_key: str) -> str:
    return f"gami:reconciled_at:{period_key}"


def _last_reconciled_at(period_key: str) -> datetime | None:
    try:
        raw = shared_state.kv_get(_reconcile_mark_key(period_key))
        return _aware(datetime.fromisoformat(raw)) if raw else None
    except Exception:
        # Redis 不可用 / 值损坏：当作没有记录，走回退，不让对账失败
        log.warning("reconcile mark unreadable for %s", period_key, exc_info=True)
        return None


def _mark_reconciled(period_key: str, now: datetime) -> None:
    try:
        shared_state.kv_set(_reconcile_mark_key(period_key), _aware(now).isoformat(),
                            RECONCILE_MARK_TTL_SECONDS)
    except Exception:
        log.warning("reconcile mark not saved for %s", period_key, exc_info=True)


# 没连着的账号这一轮没法对账，记下它最后一次对上账的时刻。回来后断开期间的入金从那一刻起算，不是从
# 「上一轮」起算——上一轮并没有看它（2026-12-29）。
# Accounts skipped while unlinked: remember when each was last reconciled. Once back, money that came
# in meanwhile is dated from then, not from the previous round, which never looked at the account.
def _skipped_key(period_key: str) -> str:
    return f"gami:reconcile_skipped:{period_key}"


def _load_skipped(period_key: str) -> dict[str, str]:
    try:
        data = shared_state.kv_get_json(_skipped_key(period_key))
        return data if isinstance(data, dict) else {}
    except Exception:
        log.warning("reconcile skip list unreadable for %s", period_key, exc_info=True)
        return {}


def _save_skipped(period_key: str, data: dict[str, str]) -> None:
    try:
        shared_state.kv_set_json(_skipped_key(period_key), data, RECONCILE_MARK_TTL_SECONDS)
    except Exception:
        log.warning("reconcile skip list not saved for %s", period_key, exc_info=True)


def _last_check(mark: datetime | None, rows, now: datetime) -> datetime:
    """上一次对账的时刻：Redis 里的标记与数据库流水里最近一次记账时刻，取较晚的。
    每台后端的 Redis 是各自的：切到备用机、再切回来时，标记可能停在几天前（2026-12-29），新入金
    会被记到几天前、那几天的单全被摊薄。流水的记账时刻（元数据 at）在数据库里，两台都看得到。
    标记完全没有时仍以一小时为限（见 DEPOSIT_FALLBACK_LOOKBACK）。
    Later of the Redis mark and the newest recording time found in the flows. Each backend has its own
    Redis, so after a failover the mark can be days old and would backdate new deposits; recording
    times live in the shared database. With no mark at all the one-hour fallback still applies."""
    seen = [mark if mark is not None else now - DEPOSIT_FALLBACK_LOOKBACK]
    for row in rows:
        for _t, _a, meta in _flow_items(row):
            try:
                at = _aware(datetime.fromisoformat(meta["at"])) if meta and meta.get("at") else None
            except (TypeError, ValueError):
                continue
            if at is not None and at < now:
                seen.append(at)
    return max(seen)


def _deposit_at(row, prev_check: datetime | None, now: datetime) -> datetime:
    """入金流水的记账时刻：上一次对账（取不到则 now − 一个周期），不早于基线拍照、不晚于 now。"""
    at = prev_check if prev_check is not None else now - DEPOSIT_FALLBACK_LOOKBACK
    if row.taken_at is not None:
        at = max(at, _aware(row.taken_at))
    return min(at, now)


# 比赛里，拖过这么久才被冲回的流水不再当成错拍，冲回的金额留作资金进出的证据（标黄）。
# 网关账户的余额与平仓行最多差一两个轮询周期；比赛对账 60 秒一趟，15 分钟足够宽。
# In competitions, a flow reversed later than this is no longer taken for a timing
# artifact: the reversed amount is kept as cash-flow evidence (flagged). Gateway balance
# and close rows drift by a poll or two; the contest reconcile runs every 60 s.
FLOW_ARTIFACT_WINDOW = timedelta(minutes=15)


def _realized_upto(legs, t: datetime) -> float:
    return sum(p for c, p in legs if c <= t)


def _realized_between(legs, lo: datetime, hi: datetime) -> float:
    return sum(p for c, p in legs if lo <= c <= hi)


def _reversible(meta: dict | None, amount: float, legs, sign: float, confirmed: float = 0.0) -> float:
    """这条流水最多还能原地冲回多少（≥0）。

    能冲回的只有「平仓行与余额错拍」解释得了的部分，两种错拍：
    · 平仓行先到、余额没跟上：记账那一轮里新平掉的单子的盈亏正好与流水反向，记账时已经
      算进 e；
    · 余额先到、平仓行晚到：之后补进来的、平仓时刻不晚于记账时刻的单子盈亏（现在算的
      _realized_upto(at) − 记账时的 r）与流水同向。
    除此之外的部分是真实的资金进出（或平台外交易），不能原地抹掉——以前只封顶净 adjust，
    「入金 → 用大本金交易 → 出金」会把入金整笔冲掉，期间的单按基线算本金，收益率按
    入金 / 基线 倍放大；比赛的资金进出标记也随之消失（2026-10-26 审计）。
    没有元数据的流水（2026-10-26 之前记的，或暂存的元数据丢了）不原地冲回：最坏多记一条
    反向流水，不会放大收益率。
    How much of this flow may still be reversed in place: only the part a close-row /
    balance timing artifact explains — rows that arrived before the balance (e, fixed
    when recorded) or rows that arrived after it but closed by the recording time
    (realized up to `at` now minus `r` then). Anything else is real cash flow and must
    not be erased retroactively. Flows without metadata (pre-2026-10-26, or metadata
    lost) are not reversed: at worst an extra opposite flow, never an inflated return.

    confirmed：券商出入金记录证实了的金额，那是真钱，不冲（2026-12-29）。亏完马上补钱时，
    同一轮的亏损平仓恰好「解释得了」这笔入金，以前几天后余额一降就把它抹掉了。
    confirmed: the amount backed by the broker's records — real money, never reversed. A top-up
    right after a loss is "explained" by that loss and used to be erased days later."""
    if meta is None:
        return 0.0
    try:
        at = _aware(datetime.fromisoformat(meta["at"]))
        r, e = float(meta.get("r") or 0.0), float(meta.get("e") or 0.0)
    except (KeyError, TypeError, ValueError):
        return 0.0
    moved = _realized_upto(legs, at) - r
    late_rows = max(0.0, moved if sign > 0 else -moved)
    return min(max(0.0, e) + late_rows, max(0.0, abs(amount) - confirmed))


def _reverse_flows(row, delta: float, legs=(), now: datetime | None = None,
                   keep_evidence: bool = False, ops=()) -> float:
    """先拿这次差额冲回方向相反、尚未抵消的流水，返回冲掉的部分（与 delta 同号）。
    delta < 0 冲最近的入金、delta > 0 冲最近的出金，从后往前、改原流水金额（不另记
    一条反向流水），冲减额封顶同方向的净 adjust——所以本金不会被冲过基线；每条流水
    再封顶它自己能用错拍解释的部分（_reversible），真实的资金进出不会被冲掉。

    这类成对流水几乎都是假的：余额与平仓行到达先后不一致（gateway 离线用户的平仓行
    即时入库、余额却要等他上线才刷新；在线时也有十几秒的错拍），差额先被记成入金 /
    出金，对上后再反向记一笔。以前反向那笔另记流水，两笔之间留下一段本金不对的窗口；
    小额的反向差额还够不到出金门槛、整笔冲不掉。限额比赛（本金必须正好 N）里，任何
    一笔仓位落在这样的窗口里整行就掉榜（2026-10-06：100461 的 +101.9、100462 的
    +2722 窗口、100456 的 +0.16）。原地冲回 = 那笔流水从未发生，窗口一起消失。
    2026-10-26 起只冲错拍解释得了的部分：真实的入金后又出金不再被并掉（那会把期间的
    单按基线算本金、放大收益率，也会抹掉比赛的资金进出标记）。
    keep_evidence（比赛）：拖过 FLOW_ARTIFACT_WINDOW 才冲回的部分记进那条流水的 late，
    冲成 0 的流水也留着，资金进出的标记据此不消失。
    Offsets this round's gap against the most recent opposite, still-outstanding
    flows first, editing them in place (newest first), capped at the net adjust on
    that side and, per flow, at what a balance / close-row timing artifact explains
    (_reversible), so a real deposit-then-withdrawal is never merged away. Returns the
    part absorbed (same sign as delta). With keep_evidence (competitions), amounts
    reversed later than FLOW_ARTIFACT_WINDOW are kept on the flow as `late`."""
    if delta < 0:
        cap = min(-delta, max(row.adjust or 0.0, 0.0))
        sign = 1.0                                   # 冲入金 / unwind deposits
    else:
        cap = min(delta, max(-(row.adjust or 0.0), 0.0))
        sign = -1.0                                  # 冲出金 / unwind withdrawals
    if cap <= RECONCILE_TOLERANCE:
        return 0.0
    items = _flow_items(row)
    confirmed = _match_ops(items, ops, sign)[1]
    left = cap
    for i in range(len(items) - 1, -1, -1):
        if left <= RECONCILE_TOLERANCE:
            break
        at, a, meta = items[i]
        if a * sign <= 0:
            continue
        take = min(abs(a), left, _reversible(meta, a, legs, sign, confirmed[i]))
        if take <= RECONCILE_TOLERANCE:
            continue
        meta = dict(meta) if meta else None
        if meta is not None:
            # 先用掉记账时的 e，剩下的挪 r，同一笔晚到的盈亏不会被重复用来冲回。
            # Spend e first, then shift r, so the same late rows can't be reused.
            used_e = min(max(0.0, float(meta.get("e") or 0.0)), take)
            meta["e"] = float(meta.get("e") or 0.0) - used_e
            meta["r"] = float(meta.get("r") or 0.0) + sign * (take - used_e)
        if keep_evidence and now is not None:
            rec_at = at
            if meta is not None and meta.get("at"):
                try:
                    rec_at = _aware(datetime.fromisoformat(meta["at"]))
                except (TypeError, ValueError):
                    pass
            if _aware(now) - rec_at > FLOW_ARTIFACT_WINDOW:
                meta = meta if meta is not None else {}
                meta["late"] = float(meta.get("late") or 0.0) + take
        items[i] = (at, a - sign * take, meta)
        left -= take
    done = cap - left
    if done <= RECONCILE_TOLERANCE:
        return 0.0
    row.flows = _dump_flow_items([
        (t, a, m) for t, a, m in items
        if abs(a) > RECONCILE_TOLERANCE or (m and float(m.get("late") or 0.0) > RECONCILE_TOLERANCE)])
    row.adjust -= sign * done
    return -sign * done


# 流水的元数据和流水一起当场写进数据库。以前先在 Redis 里暂存一轮，恰好那几分钟换后端就丢了：
# 不知道这笔是哪一轮记的，回扫时对不上券商记录，又补记一遍（2026-12-29）。
# Metadata is written with the flow itself. It used to wait a round in Redis; a failover in those
# minutes lost it, the flow no longer matched the broker's record, and a rescan booked it again.
def _flow_meta(legs, at: datetime, window_start: datetime, amount: float) -> dict:
    """新流水的对账元数据（见 _flow_items / _reversible）：记账时刻、那一刻平仓时刻不晚于
    它的已实现盈亏、这一轮的起点（w，对券商出入金记录用）、以及这一轮里新平掉的单子能解释的
    金额（平仓行先到、余额没跟上）。
    Reconcile metadata for a new flow: when it was recorded, realized P/L closed by then,
    and how much this round's fresh closes explain (rows ahead of the balance)."""
    moved = _realized_between(legs, window_start, at)
    explained = min(abs(amount), max(0.0, -moved if amount > 0 else moved))
    return {"at": _aware(at).isoformat(), "w": _aware(window_start).isoformat(),
            "r": _realized_upto(legs, at), "e": explained}


# ---- 两次对账之间入金又出金 / money in and back out between two checks ----
#
# 余额差是 0，只能靠券商的出入金记录看出来（审计 2026-12-25，H4）。成对记一笔入、一笔出：净额
# 不变，期间的单按入金后的本金算，比赛据此标黄。
# 成交记录常常晚到：用户重新上线、后端重启、切到备用后端，首扫都回看 7 天。所以（2026-12-29）：
# · 出金记在券商记录的时刻，不记在「发现」的时刻——隔几天才扫到时，中间的单会全按虚高的本金算，
#   亏损也被摊薄（12 月有账户的一笔入金挂了两天）；
# · 流水带上成交号（元数据 op），再扫到同一笔不会记第二遍。只靠 Redis 里的时间标记不够：备用
#   后端的 Redis 是空的，演练那次就把同一笔记了两遍。
# Nets to zero in the balance, so only the broker's records show it. Booked as an in / out pair.
# Records often arrive late (reconnects, restarts and a standby backend all rescan 7 days), so the
# out leg carries the broker's time, not the discovery time, and each leg carries its deal ticket so
# a rescan can't book it twice — the Redis marks alone don't survive a switch to the standby.

# 券商时刻与我们的对账时刻允许差这么多。/ Slack between broker and reconcile clocks.
OP_CLOCK_SLACK = timedelta(seconds=60)
# 入金发生在更早的对账之前、券商也没有对应出金（平台外亏掉了）：之后的对账已看不到这笔钱，
# 只算它在账户里待了两个对账周期。
# A deposit older than the previous check with no matching withdrawal (lost off-platform): later
# checks already didn't see the money, so it counts for two reconcile intervals only.
MASKED_HOLD = timedelta(minutes=10)


def _floor(capital: float) -> float:
    """差额够多少才算出金 / the smallest drop that counts as a withdrawal"""
    return max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC * capital)


def _op_ticket(meta: dict | None) -> str | None:
    """补记流水上的券商成交号；普通流水返回 None。/ Deal ticket on a pair leg, else None."""
    return str(meta["op"]) if meta and meta.get("op") is not None else None


def _flow_window(at: datetime, meta: dict | None, amount: float) -> tuple[datetime, datetime]:
    """按余额差记的流水对应的真实资金进出落在哪段时间里（两次对账之间）。
    The interval between checks in which the cash behind a balance-delta flow moved."""
    seen = start = None
    try:
        seen = _aware(datetime.fromisoformat(meta["at"])) if meta and meta.get("at") else None
        start = _aware(datetime.fromisoformat(meta["w"])) if meta and meta.get("w") else None
    except (TypeError, ValueError):
        pass
    if amount > 0:                      # 入金记在上一次对账 / stamped at the previous check
        return at, seen or at + DEPOSIT_FALLBACK_LOOKBACK
    return start or at - DEPOSIT_FALLBACK_LOOKBACK, seen or at


def _match_ops(items, ops, sign: float) -> tuple[dict[str, float], list[float]]:
    """把已记的流水与券商同方向的出入金对上。
    返回 (每笔出入金还没记到的金额, 每条流水有券商记录证实的金额)。先对时间段吻合的，入金剩下的
    再对更早的（余额可能晚几轮才跟上）；后者只说明那笔钱记过了，不算证实。
    Match booked flows to the broker's operations of one sign. Returns what is still unbooked per
    operation, and how much of each flow the broker confirms. Matching windows go first; leftover
    deposits then cover older operations (the balance can lag), which marks them booked, not confirmed."""
    side = [op for op in ops if op.amount * sign > 0]
    left = {op.ticket: abs(op.amount) for op in side}
    confirmed = [0.0] * len(items)
    spare: list[tuple[datetime, float]] = []
    # 带成交号的先扣：否则时间段相邻的普通流水会先占掉它们的额度，自己那笔反而像没记过。
    # Ticketed legs first, or a neighbouring plain flow uses up their amount and leaves its own
    # operation looking unbooked.
    for _at, amount, meta in items:
        ticket = _op_ticket(meta)
        if amount * sign > 0 and ticket in left:
            left[ticket] = max(0.0, left[ticket] - abs(amount))
    for i, (at, amount, meta) in enumerate(items):
        if amount * sign <= 0 or _op_ticket(meta) is not None:
            continue
        rest = abs(amount)
        # 2026-12-29 以前补记的入金没有成交号，但时刻与券商那笔完全相同，金额可能合并了后面几笔。
        # Pairs booked before 2026-12-29 carry no ticket, but share the operation's exact time; the
        # amount may merge several later deposits.
        legacy = meta is None and sign > 0 and any(op.at == at for op in side)
        lo, hi = (at, datetime.max.replace(tzinfo=timezone.utc)) if legacy else _flow_window(at, meta, amount)
        # 出金从最近的对起：没有 w 的旧流水只知道大概的起点。
        # Withdrawals match newest first: older flows without w only know a rough start.
        for op in side if sign > 0 else reversed(side):
            if rest <= RECONCILE_TOLERANCE:
                break
            if (op.at >= lo if legacy else lo - OP_CLOCK_SLACK < op.at <= hi + OP_CLOCK_SLACK):
                take = min(rest, left[op.ticket])
                left[op.ticket] -= take
                rest -= take
                confirmed[i] += take
        # 出金不往更早的对：那只会占掉别的出金，害补记的入金配不上真实的转出时刻。
        # Withdrawals don't fall back to older operations: that would use up someone else's exit time.
        if sign > 0 and rest > RECONCILE_TOLERANCE and not legacy:
            spare.append((hi, rest))
    for hi, rest in spare:
        for op in reversed(side):
            if rest <= RECONCILE_TOLERANCE:
                break
            if op.at <= hi + OP_CLOCK_SLACK:
                take = min(rest, left[op.ticket])
                left[op.ticket] -= take
                rest -= take
    return left, confirmed


def _broker_deposit_at(row, ops, start: datetime, upto: datetime, delta: float) -> datetime | None:
    """这笔入金差额在券商记录里是哪一刻的：(start, upto] 之间还没记过的入金里最早那笔（提前
    OP_CLOCK_SLACK 留余地）。券商记录盖不住（还没扫到、或是平台外盈利）→ None。
    When the broker says this deposit happened: the earliest unbooked deposit in (start, upto], minus
    the clock slack. None when the records don't cover the amount."""
    left, _ = _match_ops(_flow_items(row), ops, 1.0)
    hit = [op for op in ops if op.amount > 0 and start < op.at <= upto and left[op.ticket] > RECONCILE_TOLERANCE]
    if not hit or sum(left[op.ticket] for op in hit) < delta - RECONCILE_TOLERANCE:
        return None
    return max(start, hit[0].at - OP_CLOCK_SLACK)


def _within_period(row, ops, delta: float, start: datetime, end: datetime) -> tuple[float, bool]:
    """结束之后对账：把期后的出入金从差额里拿掉，返回 (期内的差额, 券商记录是否盖得住)。盖得住的就按
    它记；盖不住时只往 0 的方向改——余额可能还没跟上那几笔期后的出入金，不能反过来多记。
    Past the end: strip later cash moves from the delta. Trusted fully when the broker's in-period
    deposits cover it; otherwise it may only shrink, since the balance may lag those later moves."""
    rest = delta - sum(op.amount for op in ops if op.at >= end)
    if rest > RECONCILE_TOLERANCE and _broker_deposit_at(row, ops, start, end, rest) is not None:
        return rest, True
    return (min(delta, rest, key=abs) if delta * rest > 0 else 0.0), False


def _early_withdrawals(row, ops, start: datetime) -> list:
    """期初到拍起始余额之间（平时几分钟）的出金，还没记过的。这段时间平掉的单也算进本期，起始余额却
    已经少了这笔钱：成对记一进一出，让提走之前的单按提走前的本金算。
    Withdrawals between the period start and the opening snapshot, not yet booked. Closes in that gap
    count, but the snapshot no longer includes the money; an in / out pair restores it until it left."""
    if row.taken_at is None:
        return []
    booked = {_op_ticket(m) for _t, _a, m in _flow_items(row)}
    due = [op for op in ops if op.amount < 0 and start <= op.at < _aware(row.taken_at) and op.ticket not in booked]
    floor = max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC * row.baseline)
    return due if -sum(op.amount for op in due) >= floor else []


def _masked_pairs(row, ops, prev_check: datetime, now: datetime, end: datetime,
                  small_too: bool = False) -> list[tuple]:
    """余额差看不出来的入金，每笔给出 (入金时刻, 出金时刻, 金额, 入金成交号, 出金成交号)。
    在这一轮的余额差记完之后调用。记没记过只看流水，不看这笔是不是刚看到的（断开又连上的账号，成交
    可能在没对账的那一轮就看到了）。相隔不超过 MASKED_HOLD 的合在一起比门槛，够不到的忽略（拆成小笔躲
    不掉，隔很久的零头也不会凑成一笔）；small_too（比赛）：不看门槛，小额来回也留下痕迹给标黄用。
    Deposits the balance never showed, each as (in, out, amount, deposit ticket, withdrawal ticket).
    Called after this round's delta is booked; the flows alone say what is booked, not when an operation
    was first seen. Those within MASKED_HOLD of each other are weighed against the threshold together, so
    splitting doesn't help. small_too (competitions): no threshold, small round trips leave a trace."""
    lower = _aware(row.taken_at) if row.taken_at is not None else None
    ops = [op for op in ops if lower is None or op.at >= lower]
    deposits = [op for op in ops if op.amount > 0 and op.at < min(end, now + OP_CLOCK_SLACK)]
    if not deposits:
        return []
    items = _flow_items(row)
    unbooked, _ = _match_ops(items, ops, 1.0)
    floor = 0.0 if small_too else _floor(row.baseline + (row.adjust or 0.0))
    groups: list[list] = []
    for op in deposits:
        if unbooked[op.ticket] <= RECONCILE_TOLERANCE:
            continue
        if groups and op.at - groups[-1][-1].at <= MASKED_HOLD:
            groups[-1].append(op)
        else:
            groups.append([op])
    due = [op for g in groups if sum(unbooked[op.ticket] for op in g) >= floor for op in g]
    if not due:
        return []
    gone, _ = _match_ops(items, ops, -1.0)
    pairs = []
    for op in due:
        rest = unbooked[op.ticket]
        # 先找紧跟着的出金，再找紧挨在前面的（同一轮里先出后入、抵成了一个差额，这种本金没多过，
        # 出金记在入金那一刻），最后才是隔得久的。
        # The withdrawals right after it first, then the ones just before it (netted into one delta in
        # the same round: capital never rose, so the pair is instantaneous), and distant ones last.
        outs = [w for w in ops if w.amount < 0]
        near = [w for w in outs if op.at <= w.at and (op.at > prev_check or w.at <= op.at + MASKED_HOLD)]
        before = [w for w in outs if op.at - MASKED_HOLD <= w.at < op.at]
        far = [w for w in outs if w.at > op.at + MASKED_HOLD and w not in near]
        for w in near + before[::-1] + far:
            if rest <= RECONCILE_TOLERANCE:
                break
            # 隔得久的出金，一笔盖得住剩下的全部才认；否则多半是别的钱。
            # A much later withdrawal counts only if it covers all that's left; else it's other money.
            if gone[w.ticket] <= RECONCILE_TOLERANCE or (w in far and gone[w.ticket] < rest - RECONCILE_TOLERANCE):
                continue
            take = min(rest, gone[w.ticket])
            gone[w.ticket] -= take
            rest -= take
            pairs.append((min(op.at, now), min(max(w.at, op.at), now), take, op.ticket, w.ticket))
        if rest > RECONCILE_TOLERANCE:
            out_at = now if op.at > prev_check else min(now, op.at + MASKED_HOLD)
            pairs.append((min(op.at, now), out_at, rest, op.ticket, None))
    return pairs


def reconcile_deposits(db, period_key: str, now: datetime = None,
                        bounds: tuple[datetime, datetime] | None = None) -> int:
    """对每条基线，若账号行仍在且 balance 非 NULL：
    delta = balance − (baseline + adjust) − realized_since(taken_at, login)；
    delta > RECONCILE_TOLERANCE → 入金：adjust += delta，记一条流水；
    −delta ≥ max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC × 当前本金) → 出金：
    adjust += delta（负数），记一条流水；够不到门槛的小额负差（手续费、隔夜利息）
    忽略；账号行已不在（解绑）→ 冻结不动，不报错。
    以上判断之前，差额先冲回方向相反的未抵消流水（_reverse_flows，原地改、封顶
    净 adjust 与错拍解释得了的部分）：桥接晚报的平仓单先被看成一笔出金，下一轮余额对上后把那笔出金
    原地冲掉，而不是再记一笔等额入金——中间不留本金不对的窗口。
    流水带时间，计分时按每笔仓位开/平仓时刻各取本金（见 capital_at）。

    结束后只在 RECONCILE_GRACE 内继续对账，补上最后一次对账到结束之间的入金：已实现盈亏
    算到「现在」（账户还在正常交易），记账时刻不早于结束的流水一律不记，所以期后的交易和
    出入金进不了这个周期。过了这段时间就冻结，48h 重算窗只重算榜单快照。

    `now` 可注入（默认取系统当前 UTC 时间），供调用方传入统一的时钟基准——
    Task 5 的 `snapshot_boards(db, now)` 会把它接的 now 原样透传到这里，保证
    一趟批处理里「现在」只有一个含义；测试也借此固定成确定性时间，不受真实
    时钟推移影响。

    `bounds` 可选：显式传 (start, end) 时跳过 `period_bounds(period_key)` 解析——
    比赛 key（`comp:<id>`）不是 `period_bounds` 能解析的自然周/月格式，调用方
    （Task 2 的比赛快照）传比赛的 (starts_at, ends_at) 走这条路；默认 None 时
    行为与 Phase 2 完全一致（周期榜调用路径零变化）。
    """
    start, end = bounds if bounds is not None else period_bounds(period_key)
    now = now if now is not None else datetime.now(timezone.utc)
    closing = now >= end
    # 比赛的资金进出只靠标黄把关，拖久了才冲回的流水留作证据（见 _reverse_flows）。
    # Competitions rely on the cash-flow flag, so late reversals are kept as evidence.
    comp = period_key.startswith("comp:")
    all_rows = db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key).all()
    # 过了宽限期就冻结。例外：到期时没连着、后来才回来的账号（期末持仓也是那时才补记的），只补券商
    # 有记录的期内入金。/ Frozen after the grace, except accounts that came back late (their end
    # capture is late too): only in-period deposits the broker confirms are still booked for them.
    late = now >= end + RECONCILE_GRACE
    if late:
        all_rows = [r for r in all_rows if not comp and (captured_at(r) or end) >= end + RECONCILE_GRACE]
        if not all_rows:
            return 0
    # 非有限的余额（NaN / Infinity）当作读不到，冻结不动，免得 NaN 写进 adjust / 流水。
    # A non-finite balance counts as unreadable (frozen), keeping NaN out of adjust / flows.
    # 只取三列：整行（含 id / user_id 两个 UUID 文本）在这里一列都用不上，每分钟一趟
    # 全表读整行是白白的 Egress。/ Three columns only — the full rows were pure egress.
    # 同号有直连行就只认直连行（prefer_gateway）：桥接行的余额是用户自报的，拿它对账能把
    # 入金藏起来。已删除的行余额是旧值，不参与。
    # A login with a gateway row uses only that row: a bridge row's self-reported balance could
    # hide a deposit. Removed or unlinked rows hold a stale balance and are left out.
    accts = prefer_gateway(db.query(
        MT5Account.user_id, MT5Account.login, MT5Account.balance, MT5Account.source,
        MT5Account.revoked_at, MT5Account.revoked_reason, MT5Account.catchup_from))
    acct_map = {k: a.balance for k, a in accts.items()
                if not is_removed(a) and not unlinked(a)
                and a.balance is not None and math.isfinite(a.balance)}
    mark = _last_reconciled_at(period_key)
    adjusted = 0
    baseline_rows = [r for r in all_rows if acct_map.get((r.user_id, r.mt5_login)) is not None]
    # 一次查询，不再每条基线一次。结束后算到现在：余额也是现在的。
    # One query. Past the end, realized runs up to now, matching the current balance.
    legs_by_acct = _realized_legs_bulk(db, baseline_rows, None if closing else end)
    prev_check = _last_check(mark, all_rows, now)
    ops_by_acct = load_balance_ops(now)
    skipped = _load_skipped(period_key)
    seen_tags = {f"{r.user_id}:{r.mt5_login}" for r in baseline_rows}
    waiting = {t: at for t, at in skipped.items() if t not in seen_tags}
    for r in all_rows:
        tag, a = f"{r.user_id}:{r.mt5_login}", accts.get((r.user_id, r.mt5_login))
        if tag not in seen_tags:
            # 断开的时刻在库里，换了后端也看得到 / the unlink time is in the database, shared by both backends
            gone = _aware((a.catchup_from or a.revoked_at) if a is not None else None)
            last = min(prev_check, gone) if gone is not None else prev_check
            waiting[tag] = min(waiting.get(tag) or last.isoformat(), last.isoformat())
    round_check = prev_check
    for row in baseline_rows:
        try:
            back_from = datetime.fromisoformat(skipped[f"{row.user_id}:{row.mt5_login}"])
        except (KeyError, TypeError, ValueError):
            back_from = None
        prev_check = min(round_check, back_from) if back_from is not None else round_check
        balance = acct_map[(row.user_id, row.mt5_login)]      # 解绑/无余额的基线已滤掉：冻结不动
        legs = legs_by_acct[(row.user_id, row.mt5_login)]
        ops = ops_by_acct.get((row.user_id, row.mt5_login), ())
        realized = sum(p for _c, p in legs)
        delta = balance - (row.baseline + row.adjust) - realized
        changed = False
        window_start = _deposit_at(row, prev_check, now)
        if late and back_from is None:
            window_start = _aware(row.taken_at)              # 不知道断开了多久：整期都找 / search it all
        if closing:
            delta, covered = _within_period(row, ops, delta, window_start, end)
            if late and not covered:
                delta = 0.0
        if abs(delta) > RECONCILE_TOLERANCE and not late:
            # 先冲回反向的假流水（见上方说明）/ unwind timing artifacts first
            absorbed = _reverse_flows(row, delta, legs, now, comp, ops)
            if absorbed:
                delta -= absorbed
                changed = True
        denom = row.baseline + row.adjust
        if delta > RECONCILE_TOLERANCE and now - window_start > MASKED_HOLD:
            # 平时间隔几分钟，记在上一次对账就够准；隔得久（停机、换后端、断开过）还那样记，中间的单全被
            # 摊薄，改用券商的时刻。/ The previous check is accurate enough for normal gaps; after a long
            # one (outage, failover, unlinked) it would dilute everything in between: use the broker's.
            window_start = (_broker_deposit_at(row, ops, window_start, min(now, end), delta) or window_start)
        if delta > RECONCILE_TOLERANCE and window_start < end:
            row.adjust += delta                          # 入金：记在上一次对账时刻（见上方说明）
            _append_flow(row, window_start, delta, _flow_meta(legs, now, window_start, delta))
            changed = True
        elif (delta < 0 and (not closing or (comp and now < end + CLOSING_DROP_WINDOW))
              and -delta >= (WITHDRAWAL_MIN_FRAC * row.baseline if comp else _floor(denom))):
            row.adjust += delta                          # 出金：此后仓位的本金减少
            _append_flow(row, min(now, end), delta, _flow_meta(legs, now, window_start, delta))
            changed = True
        # 一进一出成对记，净额不变（见 _masked_pairs）/ booked as an in / out pair; the net stays put
        if not comp:
            for op in _early_withdrawals(row, ops, start):
                _append_flow(row, start, -op.amount, {"op": op.ticket})
                _append_flow(row, op.at, op.amount, {"op": op.ticket})
                changed = True
        for in_at, out_at, amount, in_op, out_op in _masked_pairs(row, ops, prev_check, now, end, comp):
            _append_flow(row, in_at, amount, {"op": in_op})
            _append_flow(row, out_at, -amount, {"op": out_op or in_op})
            changed = True
        adjusted += changed
    if adjusted:
        db.commit()
    if waiting != skipped:
        _save_skipped(period_key, waiting)
    _mark_reconciled(period_key, now)
    return adjusted
