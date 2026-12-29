"""券商记录的出入金 / balance operations recorded by the broker

网关扫成交时顺手把余额类成交（入金、出金、更正、赠金）记到这里，对账拿它补上「两次对账之间
入金又出金」——那种情况余额差是 0，只看余额看不出来（审计 2026-12-25，H4）。
The gateway deal scan notes balance-type deals here; the reconcile uses them to catch money moved in
and back out between two checks, which leaves no balance delta.
"""
import logging
import math
import threading
from datetime import datetime, timedelta, timezone
from typing import NamedTuple

from app.services import shared_state

log = logging.getLogger("gamification")

# MT5 EnDealAction：2 入金 / 出金，5 更正，6 赠金。信用额度（3）不改余额。
# MT5 EnDealAction: 2 balance, 5 correction, 6 bonus. Credit (3) doesn't move the balance.
BALANCE_ACTIONS = frozenset({2, 5, 6})
_KEY = "gami:balance_ops"
KEEP = timedelta(days=40)                       # 覆盖一个自然月 + 宽限 / a month plus grace
_MAX_PER_ACCOUNT = 200
_lock = threading.Lock()
# 本进程已记过的成交号：常规扫描 15 秒一趟、反复读到同一批成交，别每次都去读共享状态。
# Deal ids already noted by this process: regular scans re-read the same deals constantly.
_seen: set[tuple[str, str, int]] = set()


def _tag(user_id: str, login: str) -> str:
    return f"{user_id}:{login}"


def record_balance_ops(user_id: str, login: str, ops, now: datetime | None = None) -> int:
    """记下新的出入金。ops: [(成交号, 时刻(UTC), 金额)]；返回新增条数。出错只告警，不影响扫描。
    Note new balance operations; returns how many were new. Errors are logged, never raised."""
    now = now or datetime.now(timezone.utc)
    fresh = [(int(t), at, float(a)) for t, at, a in ops
             if a and math.isfinite(a) and at >= now - KEEP and (user_id, login, int(t)) not in _seen]
    if not fresh:
        return 0
    added = 0
    try:
        # 只有持有事件租约的那个 worker 在扫成交，进程内一把锁就够。
        # Only the worker holding the event lease scans deals, so a process lock suffices.
        with _lock:
            data = shared_state.kv_get_json(_KEY)
            data = data if isinstance(data, dict) else {}
            mine = data.setdefault(_tag(user_id, login), {})
            for ticket, at, amount in fresh:
                if str(ticket) not in mine:
                    mine[str(ticket)] = [at.isoformat(), amount, now.isoformat()]
                    added += 1
            if added:
                cutoff = (now - KEEP).isoformat()
                for tag in list(data):
                    kept = sorted(((k, v) for k, v in data[tag].items() if v[0] >= cutoff),
                                  key=lambda kv: kv[1][0])[-_MAX_PER_ACCOUNT:]
                    if kept:
                        data[tag] = dict(kept)
                    else:
                        del data[tag]
                shared_state.kv_set_json(_KEY, data, int(KEEP.total_seconds()))
            if len(_seen) > 50_000:
                _seen.clear()
            _seen.update((user_id, login, t) for t, _at, _a in fresh)
    except Exception:  # noqa: BLE001
        log.warning("balance ops not saved for %s", login, exc_info=True)
    return added


class BalanceOp(NamedTuple):
    """券商记的一笔出入金；fresh = 这一轮对账才第一次看到。
    One broker balance operation; fresh = first seen in this reconcile round."""
    ticket: str
    at: datetime
    amount: float
    fresh: bool


def load_balance_ops(seen_after: datetime, seen_upto: datetime) -> dict[tuple[str, str], list[BalanceOp]]:
    """seen_upto 之前看到的全部出入金，按发生时刻升序：{(user_id, login): [BalanceOp]}。
    (seen_after, seen_upto] 之间才看到的标 fresh：按「看到的时刻」判断，成交记录晚到的也不会漏。
    旧的也一起给，对账要拿它判断哪些入金已经记过。
    Every operation seen by then, oldest first. Those first seen inside the window are fresh — keyed
    on when they were seen, so late deals aren't missed. Older ones are included because the
    reconcile needs them to tell what is already booked."""
    try:
        data = shared_state.kv_get_json(_KEY)
    except Exception:  # noqa: BLE001
        log.warning("balance ops unreadable", exc_info=True)
        return {}
    out: dict[tuple[str, str], list[BalanceOp]] = {}
    for tag, items in (data.items() if isinstance(data, dict) else ()):
        uid, _, login = tag.rpartition(":")
        for ticket, (at, amount, seen) in items.items():
            try:
                seen_at = datetime.fromisoformat(seen)
                if seen_at <= seen_upto:
                    out.setdefault((uid, login), []).append(BalanceOp(
                        str(ticket), datetime.fromisoformat(at), float(amount), seen_at > seen_after))
            except (TypeError, ValueError):
                continue
    for ops in out.values():
        ops.sort(key=lambda op: op.at)
    return out
