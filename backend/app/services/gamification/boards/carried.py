"""本期之前开的仓，开仓那一刻账户里有多少钱 / capital behind positions opened before the period

周期榜的本金从本期起始余额算起。上一期用大本金开好仓、期末前把钱提走，新一期的起始余额就很小，
平仓的盈利除以它能放大几十倍（2026-12-29）。所以跨期的仓位还要看开仓那一刻：从当时那一期的记录
推出「如果之后没有出过金，现在的余额该是多少」，和本期的本金取较大的。正常交易的人没有出过金，
两者相等，成绩不变。

A period's capital starts from its opening balance. Opening with large capital and withdrawing just
before the period ends used to leave a tiny denominator for the profit. For carried positions the
balance is also projected from the period they were opened in, as if nothing had been withdrawn
since; the larger figure wins. With no withdrawal the two are equal.
"""
from collections import defaultdict
from datetime import datetime, timedelta

from ..periods import period_bounds
from app.models import ClosedTrade, PeriodBaseline
from .baselines import WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC, _aware
from .flows import capital_at

# 开仓时刻没有任何一期的记录盖得到时：只早于本期起始余额这么久以内的照常算（刚绑定就开仓、起始
# 余额几分钟后才拍），更早的不知道当时有多少本金，不计入。
# No record covers the open: positions this close to the opening snapshot still count (freshly bound
# accounts); for older ones the capital is unknown and they are left out.
UNCOVERED_GRACE = timedelta(hours=1)


def _records(db, users) -> dict[tuple[str, str], list]:
    """这些用户在各期（周、月）的起始余额与出入金，新的在前。/ Standing rows, newest first."""
    out: dict[tuple[str, str], list] = defaultdict(list)
    users = list(users)
    for i in range(0, len(users), 1000):
        for r in db.query(PeriodBaseline.user_id, PeriodBaseline.mt5_login, PeriodBaseline.period_key,
                          PeriodBaseline.baseline, PeriodBaseline.adjust, PeriodBaseline.flows,
                          PeriodBaseline.taken_at).filter(
                PeriodBaseline.user_id.in_(users[i:i + 1000]), ~PeriodBaseline.period_key.like("comp:%")):
            out[(r.user_id, r.mt5_login)].append(r)
    for rows in out.values():
        rows.sort(key=lambda r: _aware(r.taken_at), reverse=True)
    return out


def _covering(rows, opened: datetime):
    """开仓那一刻正在记账的那一期；没有 → None。/ The record in force when the position opened."""
    for r in rows:
        if _aware(r.taken_at) <= opened:
            return r if opened < period_bounds(r.period_key)[1] + UNCOVERED_GRACE else None
    return None


def _realized(db, users, since: datetime, until: datetime) -> dict[tuple[str, str], list]:
    out: dict[tuple[str, str], list] = defaultdict(list)
    users = list(users)
    for i in range(0, len(users), 1000):
        for u, lg, at, p in db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.closed_at,
                                     ClosedTrade.profit).filter(
                ClosedTrade.user_id.in_(users[i:i + 1000]), ClosedTrade.verified.is_(True),
                ClosedTrade.closed_at >= since.replace(tzinfo=None),
                ClosedTrade.closed_at < until.replace(tzinfo=None)):
            out[(u, lg)].append((_aware(at), float(p or 0.0)))
    return out


def with_carried_capital(db, items: dict[tuple[str, str], tuple]) -> dict[tuple[str, str], tuple]:
    """items：(用户, 账号) → (本期基线行, [open_losses.Entry])。返回 (用户, 账号) → (计分的仓位, 各自的
    本金下限)；下限 0 = 照本期本金算，不知道开仓本金的仓位不在里面。
    Returns the entries to score with a capital floor each (0 = the period's own capital applies);
    positions whose capital at open is unknown are dropped."""
    carried = {k for k, (b, entries) in items.items()
               if any(e.opened is not None and e.opened < _aware(b.taken_at) for e in entries)}
    records = _records(db, {u for u, _lg in carried}) if carried else {}
    plan: dict[tuple, list] = {}                    # 每个仓位对应的那一期记录 / covering record per entry
    for k in carried:
        b, entries = items[k]
        plan[k] = [_covering(records.get(k, ()), e.opened)
                   if e.opened is not None and e.opened < _aware(b.taken_at) else None for e in entries]
    used = [r for rows in plan.values() for r in rows if r is not None]
    legs = {}
    if used:
        legs = _realized(db, {k[0] for k, rows in plan.items() if any(rows)},
                         min(_aware(r.taken_at) for r in used),
                         max(_aware(items[k][0].taken_at) for k in plan))
    out = {}
    for k, (b, entries) in items.items():
        if k not in plan:
            out[k] = (entries, [0.0] * len(entries))
            continue
        taken, base = _aware(b.taken_at), float(b.baseline or 0.0)
        kept, floors = [], []
        for e, rec in zip(entries, plan[k]):
            floor = 0.0
            if e.opened is not None and e.opened < taken:
                if rec is not None:
                    since = _aware(rec.taken_at)
                    projected = capital_at(rec, e.opened) + sum(
                        p for at, p in legs.get(k, ()) if since <= at < taken)
                    # 够不到出金门槛的差额是手续费一类的零头，不算。/ Fee-sized gaps are ignored.
                    if projected - base >= max(WITHDRAWAL_MIN_ABS, WITHDRAWAL_MIN_FRAC * projected):
                        floor = projected
                elif e.opened < taken - UNCOVERED_GRACE:
                    continue
                if e.closed < taken:
                    # 期初到拍起始余额之间平掉的：起始余额已含它的盈亏，还原成平仓前的余额。
                    # Closed before the snapshot: the opening balance already includes its P/L.
                    floor = max(floor, base - sum(x.raw for x in entries if e.closed <= x.closed < taken))
            kept.append(e)
            floors.append(floor)
        out[k] = (kept, floors)
    return out
