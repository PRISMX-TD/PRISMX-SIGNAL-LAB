"""完整性检查 / flags checks"""
from collections import defaultdict
from datetime import timedelta
from itertools import islice

from ..boards import _aware
from app.models import Competition, CompetitionParticipant, MT5Account, PeriodBaseline, User
from .rules import CASHFLOW_FLAG_FRAC, comp_period_key, track_modes
from .ends import _load_end_positions


# ---- 完整性检查（设计 2026-10-08 §1.14）/ integrity checks ----------------------
# 对冲嫌疑：同一场里两个不同条目，在各自计分起点之后、60 秒内对同一品种下了方向相反
# 的平台单。两人串通各报一个账户互相对冲时，一方必赚——条目上限挡不住这一类（见
# MAX_ENTRIES_DEMO 的说明），只能报出来交给人判断。同一个人的两个条目也算（实盘赛
# 每人可报 3 个）。
# Hedge suspicion: two different entries in one competition placing opposite-side
# platform orders on the same symbol within 60s, after their scoring starts.
HEDGE_WINDOW_SECONDS = 60
# 手数差不多（差在 HEDGE_VOLUME_RATIO 以内）的反向单放宽到半小时：只看 60 秒的话，隔一分钟再下就查不出来。
# Opposite orders of similar size are paired up to 30 minutes apart; with only the 60s window,
# waiting a minute was enough to go unnoticed.
HEDGE_WINDOW_SIMILAR_SECONDS = 1800
HEDGE_VOLUME_RATIO = 0.8
# 终审闸门只看前 N 名：奖金与勋章都在头部，尾部的标记不挡终审。
# The settle gate only looks at the top N, where prizes and badges are.
SETTLE_FLAG_TOP_N = 10


def _cashflow_flagged(b) -> bool:
    """资金进出（含平台外交易）超过报名本金的 CASHFLOW_FLAG_FRAC → 标黄人工复核。
    participant_details 与完整性报告共用，口径只此一份。"""
    if b is None:
        return False
    base = float(b.baseline or 0.0)
    if base <= 0:
        return False
    # 不只看期末净额：入金后又出金、平台外亏了再补钱，净额都回到 0。看期内任一时刻的
    # 偏离峰值，再加上拖久了才被原地冲回的金额（boards._reverse_flows 留下的证据）。
    # Not just the closing net: deposit-then-withdraw or an off-platform loss topped back
    # up both net to 0. Use the peak deviation at any instant plus amounts reversed late.
    from ..boards import late_reversed_total, peak_flow_deviation
    moved = max(abs(float(b.adjust or 0.0)), peak_flow_deviation(b), late_reversed_total(b))
    return moved >= CASHFLOW_FLAG_FRAC * base


def _offplatform_end_exposure(db, comp: Competition, p, orders=None) -> float:
    """结束快照里**不是平台单**的仓位的浮动盈亏绝对值之和。

    对账只看期内已实现的余额，而且比赛结束就停；同一账户里开一张与平台单反向的手动单、
    拖过 ends_at 再平，那条腿的亏损永远进不了资金进出，平台那条腿却照常计分——设计里
    点名要挡的对冲（2026-10-26 审计）。结束快照本来就记下了账户里每一张持仓，这里把
    平台单以外的挑出来，交给 _offplatform_flagged 判断要不要标黄。
    Sum of |floating P/L| over end-snapshot tickets that are not platform positions:
    an opposite manual leg held through ends_at never reaches the reconcile, yet the
    platform leg is scored — the hedge the design names. The end snapshot already
    lists every open ticket; this picks out the non-platform ones.

    orders：批量路径预先读好的开仓单；不传就自己查。/ orders: preloaded by the batch path."""
    snap = _load_end_positions(p)
    if snap is None or not snap[1]:
        return 0.0
    from app.services.trade_performance import position_id_of
    from ..stats import _filled_orders
    if orders is None:
        orders = _filled_orders(db, p.user_id, logins={p.mt5_login}, modes=track_modes(comp.track))
    platform = {str(pid) for pid in (position_id_of(o) for o in orders) if pid}
    return sum(abs(v) for k, v in snap[1].items() if k not in platform)


def _offplatform_flagged(b, exposure: float) -> bool:
    """平台外持仓的浮动盈亏超过报名本金的 CASHFLOW_FLAG_FRAC → 标黄（与资金进出同一个比例）。"""
    if b is None:
        return False
    base = float(b.baseline or 0.0)
    return base > 0 and exposure >= CASHFLOW_FLAG_FRAC * base


def _end_snapshot_missing(comp: Competition, p) -> bool:
    """比赛结束了，却没记到这个条目结束时的持仓：没平的亏损单可能没算进成绩，终审前要人看一眼。
    The competition ended without this entry's closing positions on record, so open losses may be
    missing from the score; someone should look before it is settled."""
    return comp.status == "ended" and p.end_positions is None


def _direction(side) -> int:
    """BUY / BUY_LIMIT / BUY_STOP… → +1；SELL… → -1；其它 0（不参与配对）。"""
    s = (side or "").upper()
    if s.startswith("BUY"):
        return 1
    if s.startswith("SELL"):
        return -1
    return 0


def entry_flags(db, comp: Competition, participants: list) -> dict[str, dict]:
    """逐条目标记：participant.id -> {"kinds": [...], "detail": {...}}（每个条目都有，kinds 可空）。

    cashflowFlagged：同 participant_details。
    accountRevoked：没有未软删的账户行，或主账户行（有 gateway 行取它）已撤销。
    nonGateway：没有未软删的 gateway 行，或同 login 还挂着未软删的非 gateway 行
                （报名闸 §1.11 之前报上的老条目、或报名后又接了桥接）。
    Per-entry flags; every participant gets an entry, kinds may be empty."""
    from app.services.gateway_binding import not_removed
    if not participants:
        return {}
    uids = {p.user_id for p in participants}
    logins = {p.mt5_login for p in participants}
    accts: dict[tuple[str, str], list] = defaultdict(list)
    for a in (db.query(MT5Account)
                .filter(MT5Account.user_id.in_(list(uids)), MT5Account.login.in_(list(logins)),
                        not_removed())):
        accts[(a.user_id, a.login)].append(a)
    baselines = {(b.user_id, b.mt5_login): b for b in
                 db.query(PeriodBaseline).filter(
                     PeriodBaseline.period_key == comp_period_key(comp.id))}
    out: dict[str, dict] = {}
    for p in participants:
        key = (p.user_id, p.mt5_login)
        rows = accts.get(key, [])
        gw = next((a for a in rows if a.source == "gateway"), None)
        primary = gw if gw is not None else (rows[0] if rows else None)
        b = baselines.get(key)
        kinds: list[str] = []
        off = _offplatform_end_exposure(db, comp, p)
        # 结束时还开着的平台外持仓与资金进出同属「平台外交易」，共用同一个标记。
        # Off-platform positions open at the end are off-platform trading too: same flag.
        if _cashflow_flagged(b) or _offplatform_flagged(b, off):
            kinds.append("cashflowFlagged")
        if primary is None or primary.revoked_at is not None:
            kinds.append("accountRevoked")
        if gw is None or any(a.source != "gateway" for a in rows):
            kinds.append("nonGateway")
        if _end_snapshot_missing(comp, p):
            kinds.append("noEndSnapshot")
        out[p.id] = {"kinds": kinds, "detail": {
            "balanceAtSignup": float(b.baseline) if b is not None else None,
            "netCashflow": float(b.adjust or 0.0) if b is not None else None,
            "offPlatformFloating": round(off, 2),
            "sources": sorted({a.source or "" for a in rows}),
            "revokedReason": primary.revoked_reason if primary is not None else None,
            "hedgePairs": 0,
        }}
    return out


def hedge_pairs(db, comp: Competition, participants: list) -> list[dict]:
    """对冲嫌疑配对（见 HEDGE_WINDOW_SECONDS 的说明）。只看平台单（OPENED_POSITION：成交的
    市价单 + 已挂出的挂单），每条订单只认它自己条目的计分起点之后、比赛结束之前的部分。
    同一对条目、同一品种多次撞上只报一行，count 计次数，at 取第一次。
    Hedge-suspect pairs; one row per (entry pair, symbol), counting occurrences."""
    from app.models import Order
    from app.services.order_payload import OPENED_POSITION
    if len(participants) < 2:
        return []
    by_key = {(p.user_id, p.mt5_login): p for p in participants}
    starts_at, ends_at = _aware(comp.starts_at), _aware(comp.ends_at)
    lower = {k: (max(starts_at, _aware(p.scoring_from)) if p.scoring_from is not None
                 else starts_at)
             for k, p in by_key.items()}
    q = (db.query(Order.user_id, Order.mt5_login, Order.symbol, Order.side, Order.created_at, Order.volume)
           .filter(OPENED_POSITION,
                   Order.user_id.in_(list({k[0] for k in by_key})),
                   Order.mt5_login.in_(list({k[1] for k in by_key})),
                   Order.created_at.isnot(None),
                   Order.created_at >= min(lower.values())))
    if ends_at is not None:
        q = q.filter(Order.created_at <= ends_at)
    events = []
    for uid, login, symbol, side, created_at, volume in q:
        key = (uid, login)
        p = by_key.get(key)
        at = _aware(created_at)
        d = _direction(side)
        if p is None or d == 0 or at < lower[key] or (ends_at is not None and at > ends_at):
            continue
        events.append((at, p, (symbol or "").upper(), d, (side or "").upper(), float(volume or 0.0)))
    events.sort(key=lambda e: e[0])
    window = timedelta(seconds=HEDGE_WINDOW_SECONDS)
    similar_window = timedelta(seconds=HEDGE_WINDOW_SIMILAR_SECONDS)
    found: dict[tuple, dict] = {}
    for i, (t1, p1, s1, d1, side1, v1) in enumerate(events):
        for t2, p2, s2, d2, side2, v2 in islice(events, i + 1, None):
            if t2 - t1 > similar_window:
                break
            if p2.id == p1.id or s2 != s1 or d2 != -d1:
                continue
            if t2 - t1 > window and min(v1, v2) < HEDGE_VOLUME_RATIO * max(v1, v2):
                continue
            key = (min(p1.id, p2.id), max(p1.id, p2.id), s1)
            hit = found.get(key)
            if hit is None:
                hit = found[key] = {
                    "a": {"participantId": p1.id, "login": p1.mt5_login, "side": side1},
                    "b": {"participantId": p2.id, "login": p2.mt5_login, "side": side2},
                    "symbol": s1, "at": t1.isoformat(), "count": 0,
                    "sameUser": p1.user_id == p2.user_id,
                }
            hit["count"] += 1
    return sorted(found.values(), key=lambda h: h["at"])


def competition_integrity(db, comp: Competition) -> dict:
    """管理端完整性报告：{flags: [{participantId, login, displayName, kinds, detail}],
    pairs: [{a, b, symbol, at, count, sameUser}]}。只看未取消资格的条目；只读。
    出现在配对里的条目额外带 hedgePair 标记。
    Admin integrity report over non-disqualified entries; read-only."""
    from .. import identity
    participants = (db.query(CompetitionParticipant)
                      .filter(CompetitionParticipant.competition_id == comp.id,
                              CompetitionParticipant.disqualified.is_(False))
                      .order_by(CompetitionParticipant.registered_at.asc()).all())
    if not participants:
        return {"flags": [], "pairs": []}
    flags = entry_flags(db, comp, participants)
    pairs = hedge_pairs(db, comp, participants)
    users = {u.id: u for u in
             db.query(User).filter(User.id.in_(list({p.user_id for p in participants})))}

    def _name(uid: str) -> str:
        u = users.get(uid)
        return identity.display_name(u.nickname if u else None, u.email if u else None)

    by_id = {p.id: p for p in participants}
    for h in pairs:
        for side in ("a", "b"):
            pid = h[side]["participantId"]
            h[side]["displayName"] = _name(by_id[pid].user_id)
            f = flags[pid]
            if "hedgePair" not in f["kinds"]:
                f["kinds"].append("hedgePair")
            f["detail"]["hedgePairs"] += 1
    return {
        "flags": [{"participantId": p.id, "login": p.mt5_login, "displayName": _name(p.user_id),
                   "kinds": flags[p.id]["kinds"], "detail": flags[p.id]["detail"]}
                  for p in participants if flags[p.id]["kinds"]],
        "pairs": pairs,
    }


def top_entry_flags(db, comp: Competition, rows: list[dict],
                    top_n: int = SETTLE_FLAG_TOP_N) -> list[dict]:
    """终审闸门用：已排名 rows（带 rank）里前 top_n 名中带完整性标记的条目
    （competition_integrity 的 flags 子集）。
    For the settle gate: flagged entries among the top_n ranked rows."""
    top = {r["login"] for r in rows if r.get("rank") is not None and r["rank"] <= top_n}
    if not top:
        return []
    return [f for f in competition_integrity(db, comp)["flags"] if f["login"] in top]
