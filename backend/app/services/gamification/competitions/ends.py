"""收盘时的持仓和浮动盈亏 / positions and floating P&L at the end"""
import json
import math
from datetime import datetime

from ..boards import _aware
from app.models import Competition


def _load_end_positions(p) -> tuple[datetime, dict[str, float]] | None:
    """参赛条目的结束持仓快照：(拍照时刻, {仓位号: 浮动盈亏})；没拍到 / 坏数据 -> None。"""
    raw = getattr(p, "end_positions", None)
    if not raw:
        return None
    try:
        snap = json.loads(raw)
        at = _aware(datetime.fromisoformat(snap["at"]))
        pnl = {str(k): float(v) for k, v in (snap.get("pnl") or {}).items()}
    except (ValueError, TypeError, KeyError, AttributeError):
        return None
    # 非有限值（NaN / Infinity）一律丢掉：加进成绩就是 NaN 分数。/ Drop non-finite values.
    return at, {k: v for k, v in pnl.items() if math.isfinite(v)}


def _load_end_account_floating(p) -> float | None:
    """结束快照里的账户级浮动盈亏兜底（只在账户读不到、也没有最近持仓缓存时记，且只记
    浮亏）；没有 -> None。/ The account-level floating-loss fallback stored with an end
    snapshot taken while the account was unreadable; None when absent."""
    raw = getattr(p, "end_positions", None)
    if not raw:
        return None
    try:
        v = json.loads(raw).get("acctFloating")
        v = float(v) if v is not None else None
    except (ValueError, TypeError, AttributeError):
        return None
    return v if v is not None and math.isfinite(v) and v < 0 else None


def _end_valuation(db, comp: Competition, p, modes, loaded=None) -> list[tuple]:
    """比赛结束时还没平完的平台单，按结束快照计入：返回 [(开仓时刻, ends_at, 盈亏)]。

    盈亏 = 结束前已平掉的部分 + 结束到拍照之间平掉的部分 + 拍照时的浮动盈亏。结束前
    已整仓平掉的仓位不在这里（_resolved_in_period 已经算过）；拍照时不在持仓里、结束后
    也没有平仓腿的（没触发的挂单等）跳过。没有快照 -> 空（还没拍到，下一轮再来）。

    这条补的是两个洞：① 亏损单拖着不平就永远不计入；② 结束时还开着、之后才平的单
    以前整笔丢失（只认最后一腿落在 ends_at 之前）。
    Platform positions still open at the end, valued from the end snapshot:
    realised parts + floating P/L at capture. Closes two holes: holding a loser open
    to keep it off the score, and positions open at the end being dropped forever.

    loaded：批量路径预先读好的 (开仓单, 平仓腿)，见 _load_entry_trades；不传就自己查。
    loaded: (orders, legs) already read by the batch path; queried here when omitted.
    """
    from app.services.trade_performance import position_id_of
    from ..stats import _VOL_EPS, _filled_orders, _legs_by_position
    snap = _load_end_positions(p)
    if snap is None:
        return []
    capture_at, floating = snap
    acct_floating = _load_end_account_floating(p)
    ends_at = _aware(comp.ends_at)
    by_pid = {}
    if loaded is None:
        orders = _filled_orders(db, p.user_id, logins={p.mt5_login}, modes=modes, before=ends_at)
    else:
        orders = _opened_before(loaded[0], ends_at)
    for o in orders:
        pid = position_id_of(o)
        if pid and pid not in by_pid:
            by_pid[pid] = o
    legs_map = (_legs_by_position(db, p.user_id, {(p.mt5_login, pid) for pid in by_pid})
                if loaded is None else loaded[1])
    out = []
    unvalued = []                                   # 没平完、快照里也没有的 / open, not in the snapshot
    for pid, o in by_pid.items():
        legs = legs_map.get((p.mt5_login, pid), [])
        before = [l for l in legs if _aware(l.closed_at) < ends_at]
        if before and sum(l.close_volume or 0 for l in before) + _VOL_EPS >= (o.volume or 0):
            continue                                # 结束前已整仓平掉 / fully closed in time
        late = [l for l in legs if ends_at <= _aware(l.closed_at) <= capture_at]
        fl = floating.get(str(pid))
        if fl is None and not late:
            unvalued.append((o, before))
            continue                                # 结束时并不持有 / not held at the end
        value = sum(l.profit or 0 for l in before + late) + (fl or 0.0)
        out.append((_aware(o.created_at) if o.created_at else ends_at, ends_at, value))
    # 账户在结束时读不到（解绑 / 撤销）且没有最近持仓缓存：拍照时按账户最后已知的
    # 净值 - 余额记了一笔浮亏。没平完的平台单平摊这笔浮亏计入——以前它们直接按
    # 「结束时没持仓」丢掉，解绑就能把拖着不平的亏损单甩出成绩。只记浮亏，不记浮盈
    # （账户级数字含平台外持仓，不能拿它加分）。
    # Unreadable at the end with no cached positions: the capture stored the account's
    # last known floating loss (equity - balance). Open platform positions share it
    # instead of being dropped as "not held" — unbinding used to shed held losers.
    # Losses only: the account-level figure includes off-platform positions.
    if acct_floating is not None and unvalued:
        share = acct_floating / len(unvalued)
        for o, before in unvalued:
            value = sum(l.profit or 0 for l in before) + share
            out.append((_aware(o.created_at) if o.created_at else ends_at, ends_at, value))
    return out


# IN 列表每批多少个 / how many values go into one IN list
_IN_CHUNK = 1000


def _chunks(items):
    items = list(items)
    for i in range(0, len(items), _IN_CHUNK):
        yield items[i:i + _IN_CHUNK]


def _opened_before(orders, end: datetime) -> list:
    """与 stats._filled_orders(before=end) 同义。/ Same rule as _filled_orders(before=end)."""
    return [o for o in orders if o.created_at is None or _aware(o.created_at) < end]
