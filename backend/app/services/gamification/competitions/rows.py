"""算榜单和选手详情 / computing rows and participant details"""
from collections import defaultdict
from datetime import datetime, timezone

from ..boards import _aware, _resolved_in_period
from app.models import (
    Competition, CompetitionParticipant, LeaderboardSnapshot, MT5Account, PeriodBaseline, User,
)
from .rules import comp_gates, comp_period_key, comp_return_score, track_modes
from .ends import _chunks, _end_valuation, _opened_before
from .flags import _cashflow_flagged, _offplatform_end_exposure, _offplatform_flagged


def _opened_since(resolved: list[tuple], lower: datetime) -> list[tuple]:
    """比赛只算计分起点之后**下单**的仓位：resolved 里 (开仓时刻, 平仓时刻, 盈亏) 按开仓时刻
    过滤，开仓时刻 = 平台订单的下单时间（挂单按挂出时间，赛前挂好、赛中才触发的也不算）。

    以前只看平仓时刻落在比赛期内、开仓多早都行：赛前开好单等浮盈，再报名（报名本金只看
    余额、不含浮盈），赛中一平，赛前赚的那段整笔算进成绩；亏的单则报名前平掉。比赛有奖，
    这个口子必须堵。周期榜不受影响（只有比赛调用这里）。
    Competitions only score positions *ordered* at or after the scoring start: the
    (opened, closed, profit) tuples are filtered on the open instant, which is the platform
    order's creation time (a pending order counts from when it was placed, so one placed
    before the start and triggered later does not count). Previously only the close had to
    fall inside the window, so a player could open before signing up, let it run (the signup
    capital is balance and excludes floating P/L), sign up and close it, banking pre-contest
    gains — and close losers before signing up. The standing boards are unaffected.
    """
    return [r for r in resolved if r[0] is not None and _aware(r[0]) >= lower]


def compute_comp_rows(db, comp: Competition) -> list[dict]:
    """比赛未取消资格的参赛条目 + `period_baselines(comp:<id>)`：按 `boards.
    _resolved_in_period` 的语义计算——有效下界 = max(比赛开赛, 基线 taken_at,
    条目 scoring_from)、上界 = 比赛结束。按 comp.metric 应用门槛（含
    min_baseline_usd），返回 `{userId, login, score, sample}` 未排名行。

    只有参赛条目登记的账户（login）计分——同一用户名下未登记进这场比赛的其它
    账户不得混入（哪怕它恰好也在 period_baselines 里留了同 key 的脏行）。
    """
    from app.services.settings_store import get_gamification_settings
    gset = get_gamification_settings(db)
    # 比赛用的是所选 metric 的完整周期榜规则，默认与 boards.py 同步（同一个
    # board_gates()，两处不会分叉）；本场比赛单独配了门槛时由 comp_gates 覆盖。
    # A competition uses its metric's full board rules, by default in lockstep with
    # boards.py (same board_gates(), so the two can't diverge); comp_gates applies
    # this competition's own overrides on top when it has any.
    gates = comp_gates(comp, gset)
    min_baseline = gates["min_baseline_usd"]
    max_baseline = gates["max_baseline_usd"]
    min_trades_return = gates["min_trades_return"]
    min_trades_winrate = gates["min_trades_winrate"]
    wr_require_profit = gates["winrate_require_profit"]
    period_key = comp_period_key(comp.id)
    starts_at = _aware(comp.starts_at)
    ends_at = _aware(comp.ends_at)

    participants = (db.query(CompetitionParticipant)
                       .filter(CompetitionParticipant.competition_id == comp.id,
                               CompetitionParticipant.disqualified.is_(False)).all())
    # 被管理员封禁的用户不出行（于是也拿不到名次、终审不发勋章），见 boards.excluded_user_ids。
    # 只按封禁滤、不按退榜滤：比赛是报名参加的，退榜管的是周期榜。
    # Disabled users produce no row (so no rank, no settlement badges). Only bans are
    # filtered here; opting out governs the standing boards, competitions are opt-in.
    banned = {r[0] for r in db.query(User.id).filter(
        User.id.in_({p.user_id for p in participants}), User.disabled_at.isnot(None))}
    participants = [p for p in participants if p.user_id not in banned]
    if not participants:
        return []

    baselines = {(b.user_id, b.mt5_login): b for b in
                 db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key)}

    by_user = defaultdict(list)
    for p in participants:
        by_user[p.user_id].append(p)
    modes = track_modes(comp.track)

    rows = []
    for uid, plist in by_user.items():
        logins = set()
        taken = {}
        baseline_by_login = {}
        part_by_login = {}
        for p in plist:
            b = baselines.get((uid, p.mt5_login))
            if b is None:
                continue                            # 未拍基线：不出行
            lower = max(starts_at, _aware(b.taken_at),
                        *([_aware(p.scoring_from)] if p.scoring_from is not None else []))
            taken[p.mt5_login] = lower
            baseline_by_login[p.mt5_login] = b
            part_by_login[p.mt5_login] = p
            logins.add(p.mt5_login)
        if not logins:
            continue
        # modes：按本场赛道取（real 赛只算实盘单、demo 赛只算模拟单）。不传的话
        # _resolved_in_period 默认只认实盘，模拟赛的成交会被整个滤掉。
        # modes: taken from this competition's track (a real competition scores only
        # live fills, a demo one only demo fills). Without it _resolved_in_period
        # defaults to real-only and a demo competition's fills all get filtered out.
        profits_by_login = _resolved_in_period(db, uid, logins, period_key, taken,
                                                bounds=(starts_at, ends_at),
                                                modes=modes)
        for lg in logins:
            b = baseline_by_login[lg]
            # 结束快照里还开着的平台单（只有比赛结束、拍到快照后才有）。
            # Platform positions open at the end (only once ended and captured).
            resolved = _opened_since(
                profits_by_login.get(lg, []) + _end_valuation(db, comp, part_by_login[lg], modes),
                taken[lg])
            profits = [pr for _o, _c, pr in resolved]
            sample = len(profits)
            total = sum(profits)
            if comp.metric == "return_pct":
                # 分母固定为报名本金，出入金不影响（见 comp_return_score）。
                # Fixed signup-capital denominator (see comp_return_score).
                scored = comp_return_score(b, resolved, min_baseline, max_baseline)
                if sample >= min_trades_return and scored is not None:
                    rows.append({"userId": uid, "login": lg,
                                "score": scored[0], "sample": sample})
            elif comp.metric == "win_rate":
                # 盈亏正闸同 boards.py：现在是可配开关 winrate_require_profit（默认关）。
                # Same as boards.py: a principled profit-positive gate,
                # deliberately not a setting.
                if sample >= min_trades_winrate and (total > 0 or not wr_require_profit):
                    wins = sum(1 for pr in profits if pr > 0)
                    rows.append({"userId": uid, "login": lg,
                                "score": wins / sample, "sample": sample})
    return rows


def _load_entry_trades(db, keys: set, modes, score_from: dict) -> tuple[dict, dict]:
    """一次读齐多个条目的开仓单与平仓腿：({(uid, login): [单]}, {(uid, login): {(login, 仓位号): [腿]}})。

    过滤条件与 stats._filled_orders / _legs_by_position 逐条相同，只取用得到的列。平仓腿只读
    score_from（条目 -> 计分起点）里的条目、且开仓不早于起点的仓位：更早开的仓反正会被
    _opened_since 剔除。开仓单不能按时间截：平台外敞口要认出赛前开的平台单。
    Orders and closing legs for many entries at once, with the filters of _filled_orders /
    _legs_by_position and only the needed columns. Legs are read only for entries in
    score_from and positions opened at or after that start (_opened_since drops the rest).
    Orders keep no lower bound: the off-platform check must recognise earlier platform orders.
    """
    from app.models import ClosedTrade, Order
    from app.services.order_payload import OPENED_POSITION
    from app.services.trade_performance import position_id_of
    from ..stats import _finite
    orders, legs = defaultdict(list), defaultdict(lambda: defaultdict(list))
    wanted = set()                                  # (uid, login, 仓位号 / position id)
    for part in _chunks(sorted(keys)):
        for o in (db.query(Order.user_id, Order.mt5_login, Order.volume, Order.created_at,
                           Order.mt5_ticket, Order.mt5_position)
                    .filter(OPENED_POSITION, Order.mt5_ticket.isnot(None),
                            Order.user_id.in_({k[0] for k in part}),
                            Order.mt5_login.in_({k[1] for k in part}),
                            Order.trade_mode.in_(list(modes)))):
            key = (o.user_id, o.mt5_login)
            if key not in keys:
                continue
            orders[key].append(o)
            pid, start = position_id_of(o), score_from.get(key)
            if pid and start is not None and (o.created_at is None or _aware(o.created_at) >= start):
                wanted.add((*key, pid))
    for part in _chunks(sorted(wanted)):
        batch = set(part)
        for l in (db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.position_ticket,
                           ClosedTrade.close_volume, ClosedTrade.profit, ClosedTrade.closed_at)
                    .filter(ClosedTrade.verified.is_(True),
                            ClosedTrade.user_id.in_({k[0] for k in part}),
                            ClosedTrade.mt5_login.in_({k[1] for k in part}),
                            ClosedTrade.position_ticket.in_({k[2] for k in part}))):
            # 用本批的集合判断，跨批撞号的腿才不会读两遍 / check this batch only, so a ticket shared across batches isn't added twice
            if ((l.user_id, l.mt5_login, l.position_ticket) in batch
                    and _finite(l.profit) and _finite(l.close_volume)):
                legs[(l.user_id, l.mt5_login)][(l.mt5_login, l.position_ticket)].append(l)
    return orders, legs


def _resolved_from(orders, legs_map, lower: datetime, end: datetime) -> list[tuple]:
    """boards._resolved_in_period 的内存版（单个条目）：[(开仓, 最后平仓, 盈亏)]。口径必须与它
    一致，由 test_comp_participant_details_batch 逐行对照。
    In-memory twin of boards._resolved_in_period for one entry; the batch test pins them equal."""
    from app.services.trade_performance import position_id_of
    from ..stats import _resolve
    out = []
    for o, profit in _resolve(_opened_before(orders, end), legs_map):
        last_close = _aware(max(l.closed_at for l in legs_map[(o.mt5_login, position_id_of(o))]))
        if lower <= last_close < end:
            out.append((_aware(o.created_at) if o.created_at else None, last_close, profit))
    return out


def participant_details(db, comp: Competition, participants: list) -> dict[str, dict]:
    """管理端参赛名单的逐行明细：participant.id -> {报名时余额、计分起点余额、当前余额 /
    净值、资金进出、计分笔数、实时名次 / 收益、没上榜的原因}。

    与 compute_comp_rows 同一套口径（同一个 _resolved_in_period / return_score /
    门槛），所以这里说的「为什么没上榜」就是计分时真正卡住的那一条。只读，不写库。
    Per-row detail for the admin participant table, computed with exactly the
    scoring path's functions and gates, so the stated reason for being off the
    board is the one that actually applies. Read-only.

    单子与平仓腿整批读，查询数不随人数线性增长。/ Trades are read in bulk, not per entry.

    status：ranked | disqualified | no_baseline | not_started | capital_out_of_range
            | min_trades | pending（够格了，等下一轮快照）
    """
    from app.models import ClosedTrade
    from app.services.settings_store import get_gamification_settings
    if not participants:
        return {}
    gates = comp_gates(comp, get_gamification_settings(db))
    min_baseline, max_baseline = gates["min_baseline_usd"], gates["max_baseline_usd"]
    min_trades = (gates["min_trades_return"] if comp.metric == "return_pct"
                  else gates["min_trades_winrate"])
    period_key = comp_period_key(comp.id)
    starts_at, ends_at = _aware(comp.starts_at), _aware(comp.ends_at)
    now = datetime.now(timezone.utc)

    uids = {p.user_id for p in participants}
    logins = {p.mt5_login for p in participants}
    baselines = {(b.user_id, b.mt5_login): b for b in
                 db.query(PeriodBaseline).filter(PeriodBaseline.period_key == period_key)}
    from app.services.gateway_binding import prefer_gateway
    accounts = prefer_gateway(db.query(MT5Account).filter(MT5Account.user_id.in_(uids),
                                                          MT5Account.login.in_(logins)))
    board = {r.mt5_login: r for r in
             db.query(LeaderboardSnapshot).filter(LeaderboardSnapshot.period_key == period_key)}
    modes = track_modes(comp.track)

    # 每个条目的计分起点（没基线 / 已取消资格的没有）/ scoring start per entry (none without a baseline or when disqualified)
    lowers: dict[tuple, datetime] = {}
    for p in participants:
        b = baselines.get((p.user_id, p.mt5_login))
        if b is not None and not p.disqualified:
            lowers[(p.user_id, p.mt5_login)] = max(
                starts_at, _aware(b.taken_at),
                *([_aware(p.scoring_from)] if p.scoring_from is not None else []))

    # 起点余额只看「报名 ~ 起点」之间的平仓，按全体的时间窗读
    # The balance at the start only needs closes between signup and it: read that window
    started = {k: lo for k, lo in lowers.items() if now >= lo}
    closes = defaultdict(list)                     # (uid, login) -> [(closed_at, profit)]
    if started:
        for uid, lg, closed_at, profit in (
                db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.closed_at,
                         ClosedTrade.profit)
                  .filter(ClosedTrade.user_id.in_({k[0] for k in started}),
                          ClosedTrade.mt5_login.in_({k[1] for k in started}),
                          ClosedTrade.closed_at >= min(_aware(baselines[k].taken_at) for k in started),
                          ClosedTrade.closed_at < max(started.values()))):
            closes[(uid, lg)].append((_aware(closed_at), float(profit or 0.0)))

    scoring = lowers if now >= starts_at else {}
    with_snapshot = {(p.user_id, p.mt5_login) for p in participants
                     if p.end_positions and (p.user_id, p.mt5_login) in baselines}
    orders, legs = {}, {}
    if scoring or with_snapshot:
        orders, legs = _load_entry_trades(db, set(scoring) | with_snapshot, modes, scoring)

    from ..boards import capital_at
    out: dict[str, dict] = {}
    for p in participants:
        key = (p.user_id, p.mt5_login)
        b, acct, snap = baselines.get(key), accounts.get(key), board.get(p.mt5_login)
        d = {
            "balanceAtSignup": float(b.baseline) if b is not None else None,
            "balanceAtScoringStart": None,
            "balance": acct.balance if acct is not None else None,
            "equity": acct.equity if acct is not None else None,
            "accountOnline": bool(acct.online) if acct is not None else None,
            "accountRevoked": bool(acct is None or acct.revoked_at is not None),
            "netCashflow": float(b.adjust or 0.0) if b is not None else None,
            # 资金进出（含平台外交易）超过报名本金的 CASHFLOW_FLAG_FRAC：标黄人工复核。
            # Cash flow (incl. off-platform trading) beyond the flag share: review.
            "cashflowFlagged": (_cashflow_flagged(b)
                                or _offplatform_flagged(b, _offplatform_end_exposure(
                                    db, comp, p, orders.get(key, [])))),
            "endCaptured": p.end_positions is not None,
            "sample": None,
            "minTrades": min_trades,
            "liveRank": snap.rank if snap is not None else None,
            "liveScore": snap.score if snap is not None else None,
            "status": None,
        }
        out[p.id] = d
        if p.disqualified:
            d["status"] = "disqualified"
            continue
        if b is None:
            d["status"] = "no_baseline"
            continue
        lower = lowers[key]
        if now >= lower:
            # 计分起点余额 = 那一刻的本金 + 报名到起点之间已平仓的盈亏。
            # Balance at the scoring start = capital then + P/L closed between signup and it.
            pre = sum(pr for at, pr in closes[key] if _aware(b.taken_at) <= at < lower)
            d["balanceAtScoringStart"] = round(capital_at(b, lower) + pre, 2)
        if now < starts_at:
            d["status"] = "not_started"
            continue
        mine = (orders.get(key, []), legs.get(key, {}))
        resolved = _opened_since(
            _resolved_from(*mine, lower, ends_at) + _end_valuation(db, comp, p, modes, mine),
            lower)
        d["sample"] = len(resolved)
        if snap is not None:
            d["status"] = "ranked"
        elif (comp.metric == "return_pct"
              and comp_return_score(b, resolved, min_baseline, max_baseline) is None):
            d["status"] = "capital_out_of_range"    # 报名本金本身不在门槛内 / signup capital off-gate
        elif len(resolved) < min_trades:
            d["status"] = "min_trades"
        else:
            d["status"] = "pending"                 # 下一轮快照才会出现 / next snapshot
    return out
