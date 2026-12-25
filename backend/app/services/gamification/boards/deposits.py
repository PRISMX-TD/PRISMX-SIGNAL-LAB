"""入金对账 / deposit reconciliation"""
import math
from datetime import datetime, timedelta, timezone

from ..periods import period_bounds
from app.models import MT5Account, PeriodBaseline
from app.services import shared_state
from app.services.gateway_binding import is_removed, prefer_gateway
from .baselines import RECONCILE_TOLERANCE, WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC, _aware, log
from .broker_ops import load_balance_ops
from .flows import _append_flow, _dump_flow_items, _flow_items, _realized_legs_bulk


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


def _reversible(meta: dict | None, amount: float, legs, sign: float) -> float:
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
    lost) are not reversed: at worst an extra opposite flow, never an inflated return."""
    if meta is None:
        return 0.0
    try:
        at = _aware(datetime.fromisoformat(meta["at"]))
        r, e = float(meta.get("r") or 0.0), float(meta.get("e") or 0.0)
    except (KeyError, TypeError, ValueError):
        return 0.0
    moved = _realized_upto(legs, at) - r
    late_rows = max(0.0, moved if sign > 0 else -moved)
    return max(0.0, e) + late_rows


def _reverse_flows(row, delta: float, legs=(), now: datetime | None = None,
                   keep_evidence: bool = False) -> float:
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
    left = cap
    for i in range(len(items) - 1, -1, -1):
        if left <= RECONCILE_TOLERANCE:
            break
        at, a, meta = items[i]
        if a * sign <= 0:
            continue
        take = min(abs(a), left, _reversible(meta, a, legs, sign))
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


# 新流水的元数据先暂存在 shared_state，下一轮对账开头再并进那条流水（第三个元素）。
# 不当场写进去，是因为周期榜的流水在记账那一轮仍保持 [时刻, 金额] 两元素的形状（既有
# 测试与排查脚本按这个形状读）；冲回最早也发生在下一轮，那时元数据已经并进去了。
# 暂存丢了（没配 Redis 又恰好重启）→ 这条流水按「不可冲回」处理，只会多记一条反向流水，
# 不会放大收益率。
# A new flow's metadata waits in shared_state and is folded into the entry (third
# element) at the start of the next reconcile, keeping the recording round's two-element
# shape. Reversal can only happen from the next round on, by which time it is folded.
# Lost (no Redis + restart) → the flow is not reversible: an extra opposite flow at worst.
def _pending_meta_key(period_key: str) -> str:
    return f"gami:flowmeta:{period_key}"


def _row_tag(row) -> str:
    return f"{row.user_id}:{row.mt5_login}"


def _flow_tag(at: datetime, amount: float) -> str:
    return f"{_aware(at).isoformat()}|{float(amount)!r}"


def _load_pending_meta(period_key: str) -> dict:
    """整个周期一次读回暂存的元数据：{行: {流水: 元数据}}（每轮一次读，不是每行一次）。"""
    try:
        pending = shared_state.kv_get_json(_pending_meta_key(period_key))
    except Exception:
        log.warning("flow metadata unreadable for %s", period_key, exc_info=True)
        return {}
    return pending if isinstance(pending, dict) else {}


def _save_pending_meta(period_key: str, pending: dict) -> None:
    try:
        if pending:
            shared_state.kv_set_json(_pending_meta_key(period_key), pending,
                                     RECONCILE_MARK_TTL_SECONDS)
        else:
            shared_state.kv_delete(_pending_meta_key(period_key))
    except Exception:
        log.warning("flow metadata not saved for %s", period_key, exc_info=True)


def _fold_pending_meta(row, pending_for_row) -> bool:
    """把暂存的元数据并进对应流水；返回是否改了 row.flows。"""
    if not isinstance(pending_for_row, dict) or not pending_for_row:
        return False
    items = _flow_items(row)
    changed = False
    for i, (t, a, m) in enumerate(items):
        meta = pending_for_row.get(_flow_tag(t, a))
        if m is None and isinstance(meta, dict):
            items[i] = (t, a, meta)
            changed = True
    if changed:
        row.flows = _dump_flow_items(items)
    return changed


def _flow_meta(legs, at: datetime, window_start: datetime, amount: float) -> dict:
    """新流水的对账元数据（见 _flow_items / _reversible）：记账时刻、那一刻平仓时刻不晚于
    它的已实现盈亏、以及这一轮里新平掉的单子能解释的金额（平仓行先到、余额没跟上）。
    Reconcile metadata for a new flow: when it was recorded, realized P/L closed by then,
    and how much this round's fresh closes explain (rows ahead of the balance)."""
    moved = _realized_between(legs, window_start, at)
    explained = min(abs(amount), max(0.0, -moved if amount > 0 else moved))
    return {"at": _aware(at).isoformat(), "r": _realized_upto(legs, at), "e": explained}


def _masked_deposit(row, ops, booked: float, end: datetime) -> tuple[datetime, float] | None:
    """券商记录里有、但余额差看不出来的入金：两次对账之间入金又出金，差额是 0。
    ops 是这一轮新看到的券商出入金 [(时刻, 金额)]；booked 是这一轮刚按余额差记下的入金。
    返回 (最早一笔入金的时刻, 没被记到的金额)，没有则 None。
    Deposits the broker recorded but the balance delta can't show: money in and back out between two
    checks nets to zero. Returns (time of the first such deposit, amount not booked) or None."""
    lower = _aware(row.taken_at) if row.taken_at is not None else None
    ins = [(at, a) for at, a in ops if a > 0 and at < end and (lower is None or at >= lower)]
    if not ins:
        return None
    first = min(at for at, _a in ins)
    # 余额可能比成交记录先到：入金已在前一轮按余额差记过的，不重复记。
    # The balance can arrive before the deal: don't count a deposit an earlier round booked.
    earlier = 0.0
    for _t, a, meta in _flow_items(row):
        if a <= 0 or not meta or not meta.get("at"):
            continue
        try:
            if _aware(datetime.fromisoformat(meta["at"])) >= first:
                earlier += a
        except (TypeError, ValueError):
            continue
    missing = sum(a for _at, a in ins) - booked - earlier
    floor = max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC * (row.baseline + (row.adjust or 0.0)))
    return (first, missing) if missing >= floor else None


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
    _start, end = bounds if bounds is not None else period_bounds(period_key)
    now = now if now is not None else datetime.now(timezone.utc)
    closing = now >= end
    if now >= end + RECONCILE_GRACE:
        return 0    # 已结束周期：冻结不动（重算窗内也不对账）
    # 非有限的余额（NaN / Infinity）当作读不到，冻结不动，免得 NaN 写进 adjust / 流水。
    # A non-finite balance counts as unreadable (frozen), keeping NaN out of adjust / flows.
    # 只取三列：整行（含 id / user_id 两个 UUID 文本）在这里一列都用不上，每分钟一趟
    # 全表读整行是白白的 Egress。/ Three columns only — the full rows were pure egress.
    # 同号有直连行就只认直连行（prefer_gateway）：桥接行的余额是用户自报的，拿它对账能把
    # 入金藏起来。已删除的行余额是旧值，不参与。
    # A login with a gateway row uses only that row: a bridge row's self-reported balance could
    # hide a deposit. Removed rows hold a stale balance and are left out.
    acct_map = {k: a.balance for k, a in prefer_gateway(
                    db.query(MT5Account.user_id, MT5Account.login, MT5Account.balance,
                             MT5Account.source, MT5Account.revoked_reason)).items()
                if not is_removed(a) and a.balance is not None and math.isfinite(a.balance)}
    prev_check = _last_reconciled_at(period_key)
    # 比赛的资金进出只靠标黄把关，拖久了才冲回的流水留作证据（见 _reverse_flows）。
    # Competitions rely on the cash-flow flag, so late reversals are kept as evidence.
    keep_evidence = period_key.startswith("comp:")
    adjusted = 0
    folded = False
    pending = _load_pending_meta(period_key)
    all_rows = db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key).all()
    baseline_rows = [r for r in all_rows if acct_map.get((r.user_id, r.mt5_login)) is not None]
    # 一次查询，不再每条基线一次。结束后算到现在：余额也是现在的。
    # One query. Past the end, realized runs up to now, matching the current balance.
    legs_by_acct = _realized_legs_bulk(db, baseline_rows, None if closing else end)
    ops_by_acct = load_balance_ops(prev_check or now - DEPOSIT_FALLBACK_LOOKBACK, now)
    for row in baseline_rows:
        folded = _fold_pending_meta(row, pending.pop(_row_tag(row), None)) or folded
        balance = acct_map[(row.user_id, row.mt5_login)]      # 解绑/无余额的基线已滤掉：冻结不动
        legs = legs_by_acct[(row.user_id, row.mt5_login)]
        realized = sum(p for _c, p in legs)
        delta = balance - (row.baseline + row.adjust) - realized
        changed = False
        if abs(delta) > RECONCILE_TOLERANCE:
            # 先冲回反向的假流水（见上方说明）/ unwind timing artifacts first
            absorbed = _reverse_flows(row, delta, legs, now, keep_evidence)
            if absorbed:
                delta -= absorbed
                changed = True
        denom = row.baseline + row.adjust
        window_start = _deposit_at(row, prev_check, now)
        booked = 0.0
        if delta > RECONCILE_TOLERANCE and window_start < end:
            booked = delta
            row.adjust += delta                          # 入金：记在上一次对账时刻（见上方说明）
            _append_flow(row, window_start, delta)
            pending.setdefault(_row_tag(row), {})[_flow_tag(window_start, delta)] =                 _flow_meta(legs, now, window_start, delta)
            changed = True
        elif not closing and delta < 0 and -delta >= max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC * denom):
            row.adjust += delta                          # 出金：此后仓位的本金减少
            _append_flow(row, now, delta)
            pending.setdefault(_row_tag(row), {})[_flow_tag(now, delta)] =                 _flow_meta(legs, now, window_start, delta)
            changed = True
        masked = _masked_deposit(row, ops_by_acct.get((row.user_id, row.mt5_login), ()), booked, end)
        if masked is not None:
            # 一进一出成对记：期间的单按入金后的本金算，净额不变，比赛据此标黄。
            # Booked as an in / out pair: positions in between use the larger capital, the net
            # stays put, and competitions flag it.
            at, amount = masked
            _append_flow(row, at, amount)
            _append_flow(row, now, -amount)
            changed = True
        adjusted += changed
    if adjusted or folded:
        db.commit()
    # 剩下的 = 这一轮新记的 + 这一轮没轮到的行（余额暂时读不到）的旧暂存；基线行已不在的丢掉。
    # What's left: this round's new flows plus entries for rows skipped this round;
    # entries for rows no longer in the period are dropped.
    live = {_row_tag(r) for r in all_rows}
    _save_pending_meta(period_key, {k: v for k, v in pending.items() if k in live})
    _mark_reconciled(period_key, now)
    return adjusted
