"""收盘时的持仓和浮动盈亏 / positions and floating P&L at the end"""
import json
import math
from datetime import datetime

from ..boards import _aware
from ..end_snapshot import value_open_positions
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


def _end_is_last_known(p) -> bool:
    """结束快照不是当场读到的，是账户读不到时用最后已知数据代替的。
    The end snapshot is last-known data, taken while the account was unreadable."""
    try:
        return bool(json.loads(p.end_positions or "{}").get("lastKnown"))
    except (ValueError, TypeError, AttributeError):
        return False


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
    from ..stats import _filled_orders, _legs_by_position
    snap = _load_end_positions(p)
    if snap is None:
        return []
    capture_at, floating = snap
    acct_floating = _load_end_account_floating(p)
    ends_at = _aware(comp.ends_at)
    if loaded is None:
        orders = _filled_orders(db, p.user_id, logins={p.mt5_login}, modes=modes, before=ends_at)
        legs_map = _legs_by_position(db, p.user_id, {
            (p.mt5_login, pid) for o in orders if (pid := position_id_of(o))})
    else:
        orders, legs_map = _opened_before(loaded[0], ends_at), loaded[1]
    return [(_aware(o.created_at) if o.created_at else ends_at, ends_at, value)
            for _pid, o, value in value_open_positions(orders, legs_map, p.mt5_login, floating,
                                                       acct_floating, ends_at, capture_at)]


# IN 列表每批多少个 / how many values go into one IN list
_IN_CHUNK = 1000


def _chunks(items):
    items = list(items)
    for i in range(0, len(items), _IN_CHUNK):
        yield items[i:i + _IN_CHUNK]


def _opened_before(orders, end: datetime) -> list:
    """与 stats._filled_orders(before=end) 同义。/ Same rule as _filled_orders(before=end)."""
    return [o for o in orders if o.created_at is None or _aware(o.created_at) < end]
