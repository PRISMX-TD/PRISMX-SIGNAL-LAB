"""参赛名单明细整批取数：结果必须与逐人取数的旧实现逐字段相同，查询数不随人数增长；
外加名单接口的分页 / 搜索 / 状态筛选。

Batched participant details must equal the old per-entry implementation field by field, with a
query count that doesn't grow per entry; plus paging / search / status on the admin list.
"""
import json
import random
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import event

from app.models import (
    ClosedTrade, Competition, CompetitionParticipant, LeaderboardSnapshot, MT5Account, Order,
    PeriodBaseline, User)
from app.routers.competitions import admin_list_participants
from app.services.gamification import competitions as comps
from app.services.gamification.boards import _aware, _resolved_in_period
from app.services.gamification.competitions import (
    _cashflow_flagged, _end_valuation, _offplatform_end_exposure, _offplatform_flagged,
    _opened_since, comp_gates, comp_period_key, comp_return_score, participant_details,
    track_modes)
from app.services.gamification.competitions.flags import _beyond_share, unscored_moves

UTC = timezone.utc
NOW = datetime.now(UTC).replace(microsecond=0)


# 旧实现原样留作对照 / the previous implementation, kept verbatim as the reference
def _reference_details(db, comp: Competition, participants: list) -> dict[str, dict]:
    """管理端参赛名单的逐行明细：participant.id -> {报名时余额、计分起点余额、当前余额 /
    净值、资金进出、计分笔数、实时名次 / 收益、没上榜的原因}。

    与 compute_comp_rows 同一套口径（同一个 _resolved_in_period / return_score /
    门槛），所以这里说的「为什么没上榜」就是计分时真正卡住的那一条。只读，不写库。
    Per-row detail for the admin participant table, computed with exactly the
    scoring path's functions and gates, so the stated reason for being off the
    board is the one that actually applies. Read-only.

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
    accounts = {(a.user_id, a.login): a for a in
                db.query(MT5Account).filter(MT5Account.user_id.in_(uids),
                                            MT5Account.login.in_(logins))}
    board = {r.mt5_login: r for r in
             db.query(LeaderboardSnapshot).filter(LeaderboardSnapshot.period_key == period_key)}
    closes = defaultdict(list)                     # (uid, login) -> [(closed_at, profit)]
    for uid, lg, closed_at, profit in (
            db.query(ClosedTrade.user_id, ClosedTrade.mt5_login, ClosedTrade.closed_at,
                     ClosedTrade.profit)
              .filter(ClosedTrade.user_id.in_(uids), ClosedTrade.mt5_login.in_(logins))):
        closes[(uid, lg)].append((_aware(closed_at), float(profit or 0.0)))

    from app.services.gamification.boards import capital_at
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
                                or _offplatform_flagged(b, _offplatform_end_exposure(db, comp, p))
                                or _beyond_share(b, unscored_moves(db, comp, [p], baselines).get(key, 0.0))),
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
        lower = max(starts_at, _aware(b.taken_at),
                    *([_aware(p.scoring_from)] if p.scoring_from is not None else []))
        if now >= lower:
            # 计分起点余额 = 那一刻的本金 + 报名到起点之间已平仓的盈亏。
            # Balance at the scoring start = capital then + P/L closed between signup and it.
            pre = sum(pr for at, pr in closes[key] if _aware(b.taken_at) <= at < lower)
            d["balanceAtScoringStart"] = round(capital_at(b, lower) + pre, 2)
        if now < starts_at:
            d["status"] = "not_started"
            continue
        modes = track_modes(comp.track)
        resolved = _opened_since(
            _resolved_in_period(db, p.user_id, {p.mt5_login}, period_key,
                                {p.mt5_login: lower}, bounds=(starts_at, ends_at),
                                modes=modes).get(p.mt5_login, [])
            + _end_valuation(db, comp, p, modes),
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


def _seed(db, seed, *, metric="return_pct", track="demo", start=-5, end=-1, n=36, name="c"):
    """随机但可复现的一场比赛：各种条目、单子、平仓腿都有。/ A varied, reproducible competition."""
    rnd = random.Random(seed)
    starts, ends = NOW + timedelta(days=start), NOW + timedelta(days=end)
    comp = Competition(name=name, metric=metric, status="running", track=track, starts_at=starts,
                       ends_at=ends, min_baseline_usd=1000.0, max_baseline_usd=20000.0, min_trades=2)
    db.add(comp); db.flush()
    key, modes = comp_period_key(comp.id), track_modes(track)
    ticket = seed * 1_000_000
    users = []
    for i in range(n):
        # 每三个条目里有一个与上一个同一用户 / every third entry shares the previous user
        if i % 3 != 2:
            u = User(email=f"{name}{seed}_{i}@t.co", api_token=f"tok{name}{seed}_{i}", nickname=f"Nick{i}")
            db.add(u); db.flush(); users.append(u)
        u = users[-1]
        login = f"{seed}{i:03d}"
        if i % 7:
            db.add(MT5Account(user_id=u.id, login=login, server="s", balance=rnd.uniform(500, 9000),
                              equity=rnd.uniform(500, 9000), trade_mode=modes[0], source="gateway",
                              online=bool(i % 2), revoked_at=NOW if i % 5 == 0 else None))
        if i % 9 != 4:
            db.add(PeriodBaseline(user_id=u.id, mt5_login=login, period_key=key,
                                  baseline=rnd.choice([500.0, 5000.0, 10000.0]),
                                  taken_at=starts - timedelta(hours=rnd.randint(-30, 40)),
                                  adjust=rnd.choice([0.0, 0.0, -900.0, 40.0])))
        held = {}
        for _ in range(rnd.randint(0, 9)):
            ticket += 1
            opened = starts + timedelta(hours=rnd.randint(-60, 110))
            pending, gateway = rnd.random() < .3, rnd.random() < .4
            pid = ticket + 500_000 if gateway else ticket
            db.add(Order(user_id=u.id, client_order_id=f"o{ticket}", symbol="X", side="BUY", volume=0.2,
                         action="PENDING" if pending else "ORDER",
                         status=rnd.choice(["PLACED" if pending else "FILLED"] * 5 + ["FAILED"]),
                         mt5_login=login, mt5_ticket=ticket, mt5_position=pid if gateway else None,
                         trade_mode=rnd.choice([modes[0]] * 6 + [2, 0, None]), created_at=opened))
            for leg in range(rnd.choice([0, 1, 1, 2])):
                db.add(ClosedTrade(user_id=u.id, mt5_login=login, symbol="X", side="BUY",
                                   close_volume=rnd.choice([0.1, 0.2]), close_price=1,
                                   profit=round(rnd.uniform(-300, 300), 2), position_ticket=pid,
                                   deal_ticket=ticket * 10 + leg,
                                   closed_at=opened + timedelta(hours=rnd.randint(1, 70)),
                                   verified=rnd.random() < .9))
            if rnd.random() < .4:
                held[str(pid)] = round(rnd.uniform(-200, 200), 2)
        if rnd.random() < .3:
            held["99999999"] = -800.0               # 平台外持仓 / an off-platform position
        snap = {"at": (ends + timedelta(minutes=rnd.randint(1, 600))).isoformat(), "pnl": held}
        if i % 4 == 1:
            snap = {**snap, "pnl": {}, "acctFloating": -120.0}
        db.add(CompetitionParticipant(
            competition_id=comp.id, user_id=u.id, mt5_login=login,
            disqualified=i % 8 == 3, registered_at=starts - timedelta(hours=i // 2),
            scoring_from=starts + timedelta(hours=rnd.randint(-5, 50)) if i % 2 else None,
            end_positions=(None if i % 3 == 0 else "{bad" if i % 11 == 10 else json.dumps(snap))))
        if i % 6 == 0:
            db.add(LeaderboardSnapshot(board=metric, period_key=key, rank=i + 1, user_id=u.id,
                                       mt5_login=login, score=0.01 * i, sample=3))
    db.commit()
    return comp


def _parts(db, comp):
    return (db.query(CompetitionParticipant).filter_by(competition_id=comp.id)
              .order_by(CompetitionParticipant.registered_at, CompetitionParticipant.id).all())


@pytest.mark.parametrize("seed,kw", [
    (1, {}), (2, {"metric": "win_rate"}), (3, {"track": "real"}), (4, {"end": 2}),
    (5, {"start": 2, "end": 6}), (6, {"start": -9, "end": -3})])
def test_batched_details_equal_the_per_entry_ones(db_session, monkeypatch, seed, kw):
    monkeypatch.setattr(comps.ends, "_IN_CHUNK", 7)      # 逼出跨批的情况 / force several chunks
    comp = _seed(db_session, seed, **kw)
    _seed(db_session, seed + 50, name="other")      # 别场的数据不能串进来 / another contest must not leak in
    parts = _parts(db_session, comp)
    want = _reference_details(db_session, comp, parts)
    assert participant_details(db_session, comp, parts) == want
    statuses = {d["status"] for d in want.values()}
    assert "disqualified" in statuses and "no_baseline" in statuses
    if kw.get("start", -5) < 0:
        assert len(statuses) >= 4 and any(d["sample"] for d in want.values())
    assert any(d["cashflowFlagged"] for d in want.values())
    # 只给一页也一样 / a single page gives the same rows
    page = parts[5:12]
    assert participant_details(db_session, comp, page) == {p.id: want[p.id] for p in page}


def _count_queries(db, fn):
    seen = []

    def on(conn, cursor, statement, *a):
        seen.append(statement)

    event.listen(db.get_bind(), "before_cursor_execute", on)
    try:
        fn()
    finally:
        event.remove(db.get_bind(), "before_cursor_execute", on)
    return len(seen)


def test_query_count_does_not_grow_with_entries(db_session):
    small, big = _seed(db_session, 7, n=9), _seed(db_session, 8, n=60)
    sp, bp = _parts(db_session, small), _parts(db_session, big)
    few = _count_queries(db_session, lambda: participant_details(db_session, small, sp))
    many = _count_queries(db_session, lambda: participant_details(db_session, big, bp))
    old = _count_queries(db_session, lambda: _reference_details(db_session, big, bp))
    print(f"queries: 9 entries {few}, 60 entries {many}, 60 entries before {old}")
    assert many <= few + 1 and many <= 10 and old > 100


def test_paging_covers_the_full_list_in_a_stable_order(db_session):
    comp = _seed(db_session, 9)
    full = admin_list_participants(comp.id, db=db_session)
    assert isinstance(full, list) and len(full) == 36
    got = []
    for offset in range(0, 40, 10):
        page = admin_list_participants(comp.id, db=db_session, limit=10, offset=offset)
        assert page["total"] == 36
        got += page["items"]
    assert got == full


def test_search_and_status(db_session):
    comp = _seed(db_session, 10)
    full = admin_list_participants(comp.id, db=db_session)

    def ask(**kw):
        return admin_list_participants(comp.id, db=db_session, **{"limit": 200, **kw})

    assert ask(q="nick1")["items"] == [r for r in full if "nick1" in r["nickname"].lower()]
    assert ask(q=full[4]["login"])["items"] == [full[4]]
    assert ask(q=full[4]["email"].upper())["total"] >= 1
    assert ask(q="%")["total"] == 0                 # 通配符按字面 / wildcards are literal
    assert ask(q="  ")["total"] == len(full)
    for st in {r["status"] for r in full}:
        want = [r for r in full if r["status"] == st]
        assert ask(status=st) == {"total": len(want), "items": want}
        assert ask(status=st, limit=1, offset=1) == {"total": len(want), "items": want[1:2]}


def test_paged_list_still_404s_for_a_missing_competition(db_session):
    with pytest.raises(HTTPException) as exc:
        admin_list_participants("nope", db=db_session, limit=10)
    assert exc.value.status_code == 404
